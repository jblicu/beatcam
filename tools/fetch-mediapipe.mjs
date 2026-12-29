/**
 * Stage the MediaPipe vision runtime and hand model into vendor/mediapipe/.
 *
 * The runtime ships inside the npm package; the model does not, so it is
 * downloaded once. Both are gitignored: together they are over 20 MB, which has
 * no business sitting in git history.
 *
 * Run: npm run fetch:mediapipe
 */

import { cp, mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PKG = join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision');
const OUT = join(ROOT, 'vendor', 'mediapipe');

const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

async function main() {
  if (!await exists(PKG)) {
    console.error('@mediapipe/tasks-vision is not installed. Run npm install first.');
    process.exit(1);
  }

  await mkdir(OUT, { recursive: true });

  // Served as .js on purpose: a module sent as application/octet-stream (which
  // is what many static servers do with .mjs) is silently refused by browsers.
  await cp(join(PKG, 'vision_bundle.mjs'), join(OUT, 'vision_bundle.js'));
  await cp(join(PKG, 'wasm'), join(OUT, 'wasm'), { recursive: true });
  console.log('staged runtime -> vendor/mediapipe/');

  const model = join(OUT, 'hand_landmarker.task');
  if (await exists(model)) {
    console.log('model already present, skipping download');
    return;
  }

  console.log('downloading hand model...');
  const res = await fetch(MODEL_URL);
  if (!res.ok) {
    console.error(`model download failed: HTTP ${res.status}`);
    process.exit(1);
  }
  await writeFile(model, Buffer.from(await res.arrayBuffer()));
  const { size } = await stat(model);
  console.log(`staged model -> vendor/mediapipe/hand_landmarker.task (${size} bytes)`);
}

main();
