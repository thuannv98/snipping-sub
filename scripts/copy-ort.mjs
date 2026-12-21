// Copy the onnxruntime-web WASM files the extension really loads into public/ort, so the extension serves them itself.
// Manifest V3 forbids loading code from a CDN, so the default jsDelivr path cannot be used.
//
// Only the JSEP pair is needed. The ORT entry we bundle (ort.min.mjs, see wxt.config.ts; the default ort.bundle.min.mjs
// is the same build) names no other variant, and with wasmPaths set it fetches `<wasmPaths>ort-wasm-simd-threaded.jsep.mjs`
// and `.jsep.wasm` for both the WebGPU and the WASM execution provider. Checked at runtime in headless Chromium (C-09):
// OCR init and a recognize on each path requested exactly these two files, and still worked with the other six
// variants deleted. Re-check this list when bumping onnxruntime-web: tests/e2e/extension.spec.ts fails if the built
// offscreen chunk names a variant that is missing here.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ORT_FILES = ['ort-wasm-simd-threaded.jsep.mjs', 'ort-wasm-simd-threaded.jsep.wasm'];

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'node_modules', 'onnxruntime-web', 'dist');
const dest = join(root, 'public', 'ort');

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(dest, { recursive: true });
  // Drop variants an earlier version of this script copied, so an existing checkout shrinks too.
  for (const f of readdirSync(dest)) if (!ORT_FILES.includes(f)) rmSync(join(dest, f));
  for (const f of ORT_FILES) {
    if (!existsSync(join(src, f))) throw new Error(`copy-ort: ${f} not found in onnxruntime-web/dist`);
    cpSync(join(src, f), join(dest, f));
  }
  console.log(`copy-ort: ${ORT_FILES.length} files -> public/ort`);
}
