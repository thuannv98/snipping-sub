// Copy onnxruntime-web's WASM files into public/ort so the extension serves them itself.
// Manifest V3 forbids loading code from a CDN, so the default jsDelivr path cannot be used.
import { cpSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'node_modules', 'onnxruntime-web', 'dist');
const dest = join(root, 'public', 'ort');
mkdirSync(dest, { recursive: true });
let n = 0;
for (const f of readdirSync(src)) {
  if (/^ort-wasm-.*\.(wasm|mjs)$/.test(f)) {
    cpSync(join(src, f), join(dest, f));
    n++;
  }
}
console.log(`copy-ort: ${n} file -> public/ort`);
