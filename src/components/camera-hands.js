/**
 * Drive the hands from a webcam instead of VR controllers.
 *
 * Enable with ?camera=1 (add &camerahud=1 for a live capture readout).
 *
 * Nothing here touches collision or scoring. Moon Rider's blade component
 * already sweeps triangles between the current and previous frame and derives
 * cut direction with the Z component zeroed, which is exactly what a planar
 * camera input needs. This only writes hand positions; everything downstream is
 * untouched.
 *
 * The one thing a camera needs that a controller does not is latency
 * compensation. Measured on the development machine, a phone in USB webcam mode
 * runs 80 ms photon-to-pixel at 60 fps. A swing covers real distance in that
 * time, so each hand position is extrapolated forward by its own measured
 * velocity before being handed to the blade.
 *
 * Written against Moon Rider's API directly. No code is taken from beat-pose,
 * which is GPL-3.0 and cannot be mixed into this MIT project.
 */

/* global AFRAME, THREE */

const MP_BASE = 'vendor/mediapipe';
const PALM = 9;          // middle finger MCP: steadiest point on an open hand
const HISTORY = 24;
const MAX_EXTRAPOLATION = 0.25;   // normalised units, guards runaway prediction

// Where normalised camera coordinates land, in rig-local metres. Matches the
// volume debug-controller uses, so the blades sit where the game expects them.
const PLAY = { xHalf: 0.55, yMin: 0.95, yMax: 1.95, z: -0.55 };

function param (name) {
  return AFRAME.utils.getUrlParameter(name);
}

/**
 * Load the MediaPipe ES module without routing it through the bundler. Moon
 * Rider builds with webpack 4, which has no webpackIgnore, so a static import
 * would drag the runtime into build.js and break the wasm's own path
 * resolution. A module script tag sidesteps the build entirely.
 */
function loadVision (base) {
  if (window.__mpVision) { return Promise.resolve(window.__mpVision); }
  return new Promise((resolve, reject) => {
    const url = new URL(`${base}/vision_bundle.js`, document.baseURI).href;
    const script = document.createElement('script');
    script.type = 'module';
    script.textContent =
      `import * as mp from ${JSON.stringify(url)};\n` +
      'window.__mpVision = mp;\n' +
      "window.dispatchEvent(new Event('mpvisionready'));";
    window.addEventListener('mpvisionready', () => resolve(window.__mpVision), { once: true });
    script.onerror = () => reject(new Error('could not load the MediaPipe runtime'));
    document.head.appendChild(script);
  });
}

/** Timestamped ring of observations for one hand. */
class HandTrack {
  constructor () {
    this.history = [];
    this.lastSeen = -Infinity;
    this.visible = false;
  }

  push (t, x, y) {
    this.history.push({ t, x, y });
    if (this.history.length > HISTORY) { this.history.shift(); }
    this.lastSeen = t;
    this.visible = true;
  }

  /** Averaged over two frames; a single 16 ms delta is too noisy to trust. */
  velocity () {
    const h = this.history;
    if (h.length < 2) { return { vx: 0, vy: 0 }; }
    const last = h[h.length - 1];
    const ref = h[Math.max(0, h.length - 3)];
    const dt = (last.t - ref.t) / 1000;
    if (dt <= 0.0005) { return { vx: 0, vy: 0 }; }
    return { vx: (last.x - ref.x) / dt, vy: (last.y - ref.y) / dt };
  }

  predict (nowMs, latencyMs) {
    const h = this.history;
    if (!h.length) { return null; }
    const last = h[h.length - 1];
    const vel = this.velocity();
    const ahead = (latencyMs + (nowMs - last.t)) / 1000;

    let dx = vel.vx * ahead;
    let dy = vel.vy * ahead;
    const mag = Math.hypot(dx, dy);
    if (mag > MAX_EXTRAPOLATION) {
      const k = MAX_EXTRAPOLATION / mag;
      dx *= k;
      dy *= k;
    }
    return { x: last.x + dx, y: last.y + dy, rawX: last.x, rawY: last.y };
  }
}

AFRAME.registerSystem('camera-hands', {
  schema: {
    latency: { default: 55 },
    width: { default: 1280 },
    height: { default: 720 },
    fps: { default: 60 }
  },

  init: function () {
    this.enabled = !!param('camera');
    this.ready = false;
    this.error = null;
    this.hands = { left: new HandTrack(), right: new HandTrack() };
    this.swap = !!param('swaphands');
    this.reach = null;

    // perf counters, surfaced by the optional HUD
    this.cameraFrames = 0;
    this.inferenceMs = 0;
    this.frameGapMs = 0;
    this.delegate = '-';
    this.settings = null;

    this._lastTimestamp = 0;
    this._lastFrameAt = 0;

    if (!this.enabled) { return; }

    if (param('latency')) {
      this.data.latency = parseFloat(param('latency'));
    }

    this.start().catch(err => {
      this.error = err.message || String(err);
      console.error('[camera-hands]', err);
      this.setStatus(`camera-hands failed: ${this.error}`);
    });

    if (param('camerahud')) { this.initHud(); }
    this.initCalibrationKey();
  },

  start: async function () {
    this.setStatus('camera-hands: loading runtime...');
    const vision = await loadVision(MP_BASE);

    const fileset = await vision.FilesetResolver.forVisionTasks(
      new URL(`${MP_BASE}/wasm`, document.baseURI).href);

    const modelAssetPath = new URL(
      `${MP_BASE}/hand_landmarker.task`, document.baseURI).href;

    this.setStatus('camera-hands: loading hand model...');
    for (const delegate of ['GPU', 'CPU']) {
      try {
        this.landmarker = await vision.HandLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: modelAssetPath, delegate: delegate },
          runningMode: 'VIDEO',
          numHands: 2,
          minHandDetectionConfidence: 0.5,
          minHandPresenceConfidence: 0.5,
          minTrackingConfidence: 0.5
        });
        this.delegate = delegate;
        break;
      } catch (err) {
        if (delegate === 'CPU') { throw err; }
      }
    }

    this.setStatus('camera-hands: opening camera...');
    await this.openCamera();

    this.ready = true;
    this.setStatus(null);
    this.pump();
  },

  openCamera: async function () {
    const video = document.createElement('video');
    video.setAttribute('playsinline', '');
    video.muted = true;
    video.style.display = 'none';
    document.body.appendChild(video);
    this.video = video;

    // Pick the phone when it is there; it is usually the only 60 fps source.
    let deviceId = '';
    try {
      const wanted = param('cameradevice');
      const cams = (await navigator.mediaDevices.enumerateDevices())
        .filter(d => d.kind === 'videoinput');
      const match = cams.find(d => wanted
        ? d.label.toLowerCase().includes(wanted.toLowerCase())
        : /android|pixel/i.test(d.label));
      if (match) { deviceId = match.deviceId; }
    } catch (err) { /* labels need permission; fall through to the default */ }

    const d = this.data;
    // Relax rather than fail: a hard frameRate.min throws OverconstrainedError
    // on any device that cannot meet it, which helps nobody.
    const attempts = [
      { width: { ideal: d.width }, height: { ideal: d.height }, frameRate: { ideal: d.fps, min: Math.min(30, d.fps) } },
      { width: { ideal: d.width }, height: { ideal: d.height }, frameRate: { ideal: d.fps } },
      { width: { ideal: d.width }, height: { ideal: d.height } },
      {}
    ];

    let lastError = null;
    for (const constraint of attempts) {
      if (deviceId) { constraint.deviceId = { exact: deviceId }; }
      try {
        this.stream = await navigator.mediaDevices.getUserMedia(
          { audio: false, video: constraint });
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        if (err.name !== 'OverconstrainedError' && err.name !== 'NotReadableError') { throw err; }
      }
    }
    if (lastError) { throw lastError; }

    video.srcObject = this.stream;
    await video.play();
    this.settings = this.stream.getVideoTracks()[0].getSettings();
  },

  /** One inference per delivered camera frame, not per display refresh. */
  pump: function () {
    const video = this.video;
    const step = (now) => {
      if (!this.ready) { return; }
      this.cameraFrames++;
      if (this._lastFrameAt) {
        const gap = now - this._lastFrameAt;
        this.frameGapMs = this.frameGapMs ? this.frameGapMs * 0.9 + gap * 0.1 : gap;
      }
      this._lastFrameAt = now;
      this.detect(now);
      if (video.requestVideoFrameCallback) {
        video.requestVideoFrameCallback(step);
      } else {
        requestAnimationFrame(step);
      }
    };
    if (video.requestVideoFrameCallback) {
      video.requestVideoFrameCallback(step);
    } else {
      requestAnimationFrame(step);
    }
  },

  detect: function (nowMs) {
    if (this.video.readyState < 2) { return; }

    let ts = Math.round(nowMs);
    if (ts <= this._lastTimestamp) { ts = this._lastTimestamp + 1; }
    this._lastTimestamp = ts;

    let result;
    const t0 = performance.now();
    try {
      result = this.landmarker.detectForVideo(this.video, ts);
    } catch (err) {
      return;
    }
    const dt = performance.now() - t0;
    this.inferenceMs = this.inferenceMs ? this.inferenceMs * 0.9 + dt * 0.1 : dt;

    const seen = { left: false, right: false };
    const marks = result.landmarks || [];
    const cats = result.handedness || result.handednesses || [];

    for (let i = 0; i < marks.length; i++) {
      const lm = marks[i];
      if (!lm || !lm[PALM]) { continue; }

      const cat = cats[i] && cats[i][0];
      let side = cat && cat.categoryName
        ? cat.categoryName.toLowerCase()
        : (lm[PALM].x < 0.5 ? 'right' : 'left');
      if (side !== 'left' && side !== 'right') { side = 'right'; }
      if (this.swap) { side = side === 'left' ? 'right' : 'left'; }

      if (seen[side]) {
        const other = side === 'left' ? 'right' : 'left';
        if (seen[other]) { continue; }
        side = other;
      }

      // mirror x so the player's physical right hand drives the right blade
      this.hands[side].push(nowMs, 1 - lm[PALM].x, lm[PALM].y);
      seen[side] = true;

      if (this.calibration) { this.sampleCalibration(1 - lm[PALM].x, lm[PALM].y); }
    }

    for (const side of ['left', 'right']) {
      if (!seen[side] && nowMs - this.hands[side].lastSeen > 220) {
        this.hands[side].visible = false;
      }
    }
  },

  /** Latency-compensated position for one hand, in normalised coordinates. */
  sample: function (side, nowMs) {
    const track = this.hands[side];
    if (!this.ready || !track.visible) { return null; }
    return track.predict(nowMs, this.data.latency);
  },

  /** Map normalised coordinates into the rig-local play volume. */
  toRig: function (norm, out) {
    const reach = this.reach;
    let x = norm.x;
    let y = norm.y;
    if (reach) {
      x = (x - reach.x0) / Math.max(1e-3, reach.x1 - reach.x0);
      y = (y - reach.y0) / Math.max(1e-3, reach.y1 - reach.y0);
    }
    out.set(
      (x - 0.5) * 2 * PLAY.xHalf,
      PLAY.yMax - y * (PLAY.yMax - PLAY.yMin),
      PLAY.z);
    return out;
  },

  // ----------------------------------------------------------- calibration

  initCalibrationKey: function () {
    document.addEventListener('keydown', evt => {
      if (evt.key === 'c' && !evt.ctrlKey && !evt.metaKey) { this.beginCalibration(); }
    });
  },

  beginCalibration: function () {
    this.calibration = { until: performance.now() + 6000, x0: 1, x1: 0, y0: 1, y1: 0, n: 0 };
    this.setStatus('Calibrating for 6s: sweep both arms over the area you want to play in.');
    setTimeout(() => this.endCalibration(), 6100);
  },

  sampleCalibration: function (x, y) {
    const c = this.calibration;
    c.x0 = Math.min(c.x0, x); c.x1 = Math.max(c.x1, x);
    c.y0 = Math.min(c.y0, y); c.y1 = Math.max(c.y1, y);
    c.n++;
  },

  endCalibration: function () {
    const c = this.calibration;
    this.calibration = null;
    if (!c || c.n < 30 || c.x1 - c.x0 < 0.15 || c.y1 - c.y0 < 0.12) {
      this.setStatus('Calibration failed: too little hand movement was seen. Press c to retry.');
      return;
    }
    const padX = (c.x1 - c.x0) * 0.08;
    const padY = (c.y1 - c.y0) * 0.08;
    this.reach = { x0: c.x0 + padX, x1: c.x1 - padX, y0: c.y0 + padY, y1: c.y1 - padY };
    this.setStatus(null);
  },

  // ------------------------------------------------------------------ HUD

  initHud: function () {
    const hud = document.createElement('div');
    hud.style.cssText = [
      'position:fixed', 'left:12px', 'bottom:12px', 'z-index:99999',
      'font:11px/1.6 ui-monospace,Consolas,monospace', 'color:#cfd6e4',
      'background:rgba(5,7,11,0.72)', 'border:1px solid rgba(255,255,255,0.08)',
      'border-radius:8px', 'padding:8px 12px', 'white-space:pre',
      'pointer-events:none'
    ].join(';');
    document.body.appendChild(hud);
    this.hud = hud;
    this._hudFrames = 0;
    this._hudAt = performance.now();
  },

  setStatus: function (text) {
    let el = document.getElementById('cameraHandsStatus');
    if (!text) { if (el) { el.remove(); } return; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'cameraHandsStatus';
      el.style.cssText = [
        'position:fixed', 'top:12px', 'left:50%', 'transform:translateX(-50%)',
        'z-index:99999', 'font:13px system-ui,sans-serif', 'color:#fff',
        'background:rgba(5,7,11,0.85)', 'border-radius:8px', 'padding:10px 16px',
        'pointer-events:none', 'max-width:70vw', 'text-align:center'
      ].join(';');
      document.body.appendChild(el);
    }
    el.textContent = text;
  },

  tick: function () {
    if (!this.hud) { return; }
    this._hudFrames++;
    const now = performance.now();
    if (now - this._hudAt < 400) { return; }

    const camFps = (this.cameraFrames - (this._hudCamera || 0)) * 1000 / (now - this._hudAt);
    this._hudCamera = this.cameraFrames;
    this._hudAt = now;
    this._hudFrames = 0;

    const s = this.settings;
    this.hud.textContent =
      `camera    ${camFps.toFixed(1)} fps  ${s ? s.width + 'x' + s.height : '-'}\n` +
      `gap       ${this.frameGapMs.toFixed(1)} ms\n` +
      `inference ${this.inferenceMs.toFixed(2)} ms (${this.delegate})\n` +
      `forward   ${this.data.latency} ms\n` +
      `hands     ${this.hands.left.visible ? 'L' : '-'} ${this.hands.right.visible ? 'R' : '-'}\n` +
      `reach     ${this.reach ? 'calibrated' : 'default (press c)'}`;
  }
});

/**
 * Writes one hand's position every frame. Sits on the same entities the VR
 * controller components use, so the blade, trail and weapon components below it
 * carry on exactly as they do in VR.
 */
AFRAME.registerComponent('camera-hand', {
  schema: {
    hand: { default: 'right', oneOf: ['left', 'right'] }
  },

  init: function () {
    this.sys = this.el.sceneEl.systems['camera-hands'];
    if (!this.sys || !this.sys.enabled) { return; }

    this.target = new THREE.Vector3();
    this.el.object3D.visible = true;

    // Keep the hand on screen with no gamepad attached, and tell the game a
    // controller exists so the blade and raycaster configure themselves. This
    // mirrors what debug-controller does for mouse play.
    this.el.setAttribute('tracked-controls', 'autoHide', false);
    this.el.emit('controllerconnected', { name: 'vive-controls' });
    this.el.setAttribute('controller', 'controllerType', 'vive-controls');

    const laser = this.el.querySelector('.laser');
    if (laser) { laser.object3D.visible = false; }

    // Force the blade visible: its binding expects VR play state.
    const blade = this.el.querySelector('.bladeContainer');
    if (blade) {
      blade.removeAttribute('bind__visible');
      blade.object3D.visible = true;
      blade.object3D.scale.set(1, 1, 1);
    }

    this.el.sceneEl.emit('enter-vr', null, false);
  },

  tick: function () {
    if (!this.sys || !this.sys.enabled || !this.sys.ready) { return; }
    const norm = this.sys.sample(this.data.hand, performance.now());
    if (!norm) { return; }
    this.el.object3D.position.copy(this.sys.toRig(norm, this.target));
  }
});
