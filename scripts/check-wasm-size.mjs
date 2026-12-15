// SPDX-License-Identifier: GPL-3.0-or-later

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const base = 319_067; // 8a3ecec, docs/web-mvp/PERFORMANCE.md
const allowance = 210 * 1024;
const limit = base + allowance;
const wasm = fileURLToPath(new URL('../packages/viewer/src/wasm/gource_web_bg.wasm', import.meta.url));
// As in build-web.sh, gzip stores the basename. Reading stdin would undercount by 19 bytes.
const raw = statSync(wasm).size;
const gzip = execFileSync('gzip', ['-9c', wasm], { maxBuffer: raw + 65536 }).length;
const png = ['avatars', 'decorations'].map(name => statSync(new URL('../data/' + name + '.png', import.meta.url)).size);
console.log(`gource_web_bg.wasm: ${raw} raw, ${gzip} gzip -9 bytes. Growth over 8a3ecec (${base}): ${gzip - base} bytes. Limit: ${limit} (+210 KiB).`);
console.log(`Standalone PNG bytes: avatars ${png[0]}, decorations ${png[1]}. Cold gzip wasm + PNGs: ${gzip + png[0] + png[1]} bytes.`);
if (gzip > limit) {
  console.error(`Release wasm exceeds the budget by ${gzip - limit} bytes. Inspect embedded data and code growth, then rerun scripts/build-web.sh --release && node scripts/check-wasm-size.mjs`);
  process.exitCode = 1;
}
