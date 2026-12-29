# Camera hands

Play Moon Rider with a webcam instead of VR controllers.

This fork adds one system and one component (`src/components/camera-hands.js`)
that write the hand entity positions from MediaPipe hand tracking. Nothing else
in the game is modified: collision, cut-direction scoring, beats, menus and
visuals are upstream Moon Rider.

## Why so little code was needed

Moon Rider's `blade.js` already does the hard part. It sweeps triangles between
the current and previous frame's blade tip and handle, tests those against the
beat's bounding box, gates on stroke speed, and averages stroke direction over
three frames. It also zeroes the Z component when deriving cut direction, which
means cut direction is already treated as planar.

That is exactly what a single camera can supply. The depth axis a camera cannot
measure was never load-bearing.

## Setup

```powershell
npm install
npm run fetch:mediapipe     # stages the runtime + hand model into vendor/mediapipe
npm run build
node tools/serve.mjs        # http://127.0.0.1:8790
```

The MediaPipe runtime and the 7.8 MB hand model are gitignored and fetched, not
committed. `npm run build` already carries
`NODE_OPTIONS=--openssl-legacy-provider`, which webpack 4 needs on Node 17+
because OpenSSL 3 removed the md4 hash it uses for bundle hashing.

## Running

Open:

```
http://127.0.0.1:8790/?camera=1&debugvr=true&debug=vive&type=classic&camerahud=1
```

| Parameter | Purpose |
|---|---|
| `camera=1` | Enables camera hands. Without it the fork behaves as stock Moon Rider. |
| `debugvr=true` | Upstream flag that makes the game treat the session as VR, so play is not gated on a headset. |
| `debug=vive&type=classic` | Upstream desktop debug path: keeps the hands visible and draws the blades. |
| `camerahud=1` | Live capture readout: camera fps, frame gap, inference time, hand visibility. |
| `latency=<ms>` | Forward prediction in milliseconds. Default 55. |
| `cameradevice=<substring>` | Pick a camera by label substring. Defaults to anything matching android or pixel. |
| `swaphands=1` | Swap left and right, for when handedness is detected backwards. |

Press **c** to calibrate: sweep both arms over the area you want to play in for
six seconds and the normalised input range is fitted to that box.

## Latency

Measured on the development machine with a Pixel 7 Pro in USB webcam mode:

| | Value |
|---|---|
| Capture | 59.5 fps at 720p and 1080p, 16 ms frame interval |
| Photon-to-pixel | 80.7 ms median (68 best, 94 worst, +-13 ms spread) |
| Hand inference | shown live in the HUD |

A hand swinging at 6 m/s covers roughly 48 cm in 80 ms, so the camera shows the
hand well behind where it physically is. Each hand position is therefore
extrapolated forward by its own measured velocity, averaged over two frames and
clamped to 0.25 normalised units so a tracking glitch cannot fling the blade
across the grid. Tune with `latency=`.

## Camera choice matters more than anything else

A Logi C270 was measured at 15 fps with a 64 ms frame interval, and pinning a
short enough shutter to stop motion blur dropped the image to 6.9/255
brightness. Frame rate and exposure are coupled on that sensor, so it cannot
deliver both a visible image and unblurred fast motion.

A phone in USB webcam mode fixes this. Android 14+ ships
`com.android.DeviceAsWebcam`, so no third-party app is needed:

```powershell
adb shell svc usb setFunctions uvc    # webcam mode (may take a second attempt)
adb shell svc usb setFunctions adb    # back to normal
```

It then enumerates as a standard webcam named "Android Webcam". Use the **back**
camera; only it does 60 fps.

## Known gaps

- Hand identity comes from MediaPipe's handedness label, which can flip when the
  hands cross. Use `swaphands=1`, or expect occasional swaps.
- Only hand position is driven. Rotation stays at the default from the scene
  macro, so the blade is a forward spike rather than something you can angle.
- Punch and ride modes are untested; only classic mode has been exercised.
- Menu interaction still relies on the upstream raycaster, so navigating the
  menus with your hands is unproven.

## Licence

This fork is MIT, like upstream Moon Rider. No code was taken from
[beat-pose](https://github.com/charliegerard/beat-pose), which solves a similar
problem but is GPL-3.0 and cannot be mixed into an MIT project.
