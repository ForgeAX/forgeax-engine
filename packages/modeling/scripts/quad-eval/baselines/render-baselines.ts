// Contact sheet per case comparing the baselines: quad network on the top row, scaled-Jacobian heat below.
// Run through vitest (the render test):
//   QB_RENDER_OUT=<dir> npx vitest run scripts/quad-eval/baselines/__tests__/render.test.ts
// Output: <out>/<case>-sheet.png plus per-tool PNGs under <out>/<case>/.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodePng } from '@forgeax/engine-image/png';
import { parseMesh } from '../mesh.ts';
import { evaluate } from '../metrics.ts';
import { blank, pngOf, RENDER_SIZE, renderJacobian, renderWire } from '../raster.ts';
import { BASELINE_CASES, TOOLS } from './config.ts';

const here = dirname(fileURLToPath(import.meta.url));
const GAP = 8;

function composeContactSheet(
  topRow: readonly Uint8Array[],
  bottomRow: readonly Uint8Array[],
): Uint8Array {
  const cols = topRow.length;
  const width = cols * RENDER_SIZE + (cols + 1) * GAP;
  const height = 2 * RENDER_SIZE + 3 * GAP;
  const sheet = new Uint8Array(width * height * 4);
  for (let i = 0; i < sheet.length; i += 4) {
    sheet[i] = 18;
    sheet[i + 1] = 20;
    sheet[i + 2] = 26;
    sheet[i + 3] = 255;
  }
  const rows = [topRow, bottomRow] as const;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] as readonly Uint8Array[];
    const y0 = GAP + r * (RENDER_SIZE + GAP);
    for (let c = 0; c < row.length; c++) {
      const cell = row[c] as Uint8Array;
      const x0 = GAP + c * (RENDER_SIZE + GAP);
      for (let y = 0; y < RENDER_SIZE; y++) {
        const srcOff = y * RENDER_SIZE * 4;
        const dstOff = ((y0 + y) * width + x0) * 4;
        sheet.set(cell.subarray(srcOff, srcOff + RENDER_SIZE * 4), dstOff);
      }
    }
  }
  return encodePng(width, height, sheet);
}

export function renderBaselines(out: string, only?: string): string[] {
  mkdirSync(out, { recursive: true });
  const sheets: string[] = [];
  for (const c of BASELINE_CASES) {
    if (only !== undefined && c.id !== only) continue;
    const network: Uint8Array[] = [];
    const jac: Uint8Array[] = [];
    for (const tool of TOOLS) {
      const file = join(here, 'results', tool, `${c.id}.json`);
      if (!existsSync(file)) {
        const missing = blank([30, 32, 40]);
        network.push(missing);
        jac.push(missing);
        continue;
      }
      const parsed = parseMesh(JSON.parse(readFileSync(file, 'utf8')));
      if (!parsed.ok) throw new Error(`${file}: ${parsed.issue.code}`);
      const ev = evaluate(parsed.mesh);
      const net = renderWire(parsed.mesh);
      const jc = renderJacobian(parsed.mesh, ev.elements);
      network.push(net);
      jac.push(jc);
      const dir = join(out, c.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${tool}-network.png`), pngOf(net));
      writeFileSync(join(dir, `${tool}-jacobian.png`), pngOf(jc));
    }
    const sheetPath = join(out, `${c.id}-sheet.png`);
    writeFileSync(sheetPath, composeContactSheet(network, jac));
    sheets.push(sheetPath);
  }
  return sheets;
}
