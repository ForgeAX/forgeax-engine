// Execution-mode equivalence gate: one authored scene, every worker composition, one picture.
// The local composition (no workers) reads the gameplay World directly and is the reference.

import { createApp } from '@forgeax/engine-app/browser';
import { describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { observeReadyPictures } from '../../__tests__/ready-picture-count';
import type { ExecutionWorkersOptions } from '../execution/types';
import localBootstrap from './execution-mode-equivalence.bootstrap';

const SIZE = 256;
const BLOCK = 32;
const SETTLED_PICTURES = 90;

function describeFault(fault: unknown): string {
  const parts: string[] = [];
  let current: unknown = fault;
  for (let depth = 0; depth < 6 && current !== null && typeof current === 'object'; depth++) {
    const record = current as { message?: unknown; detail?: unknown; cause?: unknown };
    parts.push(`${String(record.message)} ${JSON.stringify(record.detail ?? null)?.slice(0, 600)}`);
    current = record.cause ?? (record.detail as { cause?: unknown } | undefined)?.cause;
  }
  return parts.join(' <- ');
}

let kernelsWorkerRan = false;

async function renderScene(workers: ExecutionWorkersOptions): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  canvas.style.width = canvas.style.height = `${SIZE}px`;
  canvas.setAttribute('data-forgeax-render-width-limit', String(SIZE));
  canvas.setAttribute('data-forgeax-render-height-limit', String(SIZE));
  document.body.append(canvas);
  const app = (
    await createApp(
      canvas,
      {
        execution: {
          workers,
          bootstrap: new URL('./execution-mode-equivalence.bootstrap.ts', import.meta.url),
          localBootstrap,
          assetCatalog: { url: 'data:application/json,[]' },
          startupTimeoutMs: 90_000,
        },
      },
      { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href },
    )
  ).unwrap();
  const readyPictures = observeReadyPictures(canvas);
  try {
    app.start().unwrap();
    await expect
      .poll(
        () => {
          const fault = app.execution.report().fault;
          if (fault !== null) throw new Error(`execution fault: ${describeFault(fault)}`);
          return readyPictures.count;
        },
        { timeout: 90_000 },
      )
      .toBeGreaterThanOrEqual(SETTLED_PICTURES);
    expect(app.execution.report().fault).toBeNull();
    kernelsWorkerRan ||= app.execution.report().workers.kernels.enabled;
    const shot = await page.elementLocator(canvas).screenshot({ base64: true });
    const binary = atob(typeof shot === 'string' ? shot : shot.base64);
    const bitmap = await createImageBitmap(
      new Blob([Uint8Array.from(binary, (value) => value.charCodeAt(0))], { type: 'image/png' }),
    );
    const image = new OffscreenCanvas(SIZE, SIZE);
    const context = image.getContext('2d');
    if (context === null) throw new Error('Missing screenshot decoder');
    context.drawImage(bitmap, 0, 0, SIZE, SIZE);
    bitmap.close();
    return context.getImageData(0, 0, SIZE, SIZE).data;
  } finally {
    readyPictures.dispose();
    (await app.dispose()).unwrap();
    canvas.remove();
  }
}

/** Mean absolute channel difference per 32-pixel block, so a lost shadow or light cannot average out. */
function blockDifferences(a: Uint8ClampedArray, b: Uint8ClampedArray): number[] {
  const blocks: number[] = [];
  for (let by = 0; by < SIZE; by += BLOCK) {
    for (let bx = 0; bx < SIZE; bx += BLOCK) {
      let sum = 0;
      for (let y = by; y < by + BLOCK; y++) {
        for (let x = bx; x < bx + BLOCK; x++) {
          const i = (y * SIZE + x) * 4;
          sum +=
            Math.abs((a[i] ?? 0) - (b[i] ?? 0)) +
            Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
            Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0));
        }
      }
      blocks.push(sum / (BLOCK * BLOCK * 3));
    }
  }
  return blocks;
}

describe('execution-mode equivalence', () => {
  it('draws the same authored scene with and without Engine and Render Workers', async () => {
    const local = await renderScene({ engine: false, render: false, kernels: false });
    const variance = blockDifferences(local, new Uint8ClampedArray(local.length)).filter(
      (mean) => mean > 8,
    ).length;
    // The reference itself must show the scene, not a flat frame.
    expect(variance).toBeGreaterThan(8);
    // The red block stands at the centre of the active camera's view; the authored camera
    // faces away from it.
    const centre = (Math.floor(SIZE / 2) * SIZE + Math.floor(SIZE / 2)) * 4;
    expect(
      (local[centre] ?? 0) - Math.max(local[centre + 1] ?? 0, local[centre + 2] ?? 0),
      `centre pixel ${local.slice(centre, centre + 3).join(',')}`,
    ).toBeGreaterThan(40);

    const report: Record<string, { worst: number; mean: number }> = {};
    for (const [name, workers] of [
      ['engine-worker', { engine: true, render: false, kernels: false }],
      ['engine-and-render-workers', { engine: true, render: true, kernels: false }],
      // The Kernels Worker needs a cross-origin isolated page; `auto` selects it when available.
      ['all-workers', { engine: true, render: true, kernels: 'auto' }],
    ] as const) {
      const blocks = blockDifferences(local, await renderScene(workers));
      report[name] = {
        worst: Math.round(Math.max(...blocks) * 10) / 10,
        mean: Math.round((blocks.reduce((sum, value) => sum + value, 0) / blocks.length) * 10) / 10,
      };
    }
    // The Render Worker requires the Engine Worker, so these are all selectable combinations.
    expect(Object.keys(report), JSON.stringify(report)).toHaveLength(3);
    for (const [name, difference] of Object.entries(report)) {
      expect(difference.worst, `${name}: ${JSON.stringify(report)}`).toBeLessThan(12);
      expect(difference.mean, `${name}: ${JSON.stringify(report)}`).toBeLessThan(4);
    }
    expect(kernelsWorkerRan).toBe(globalThis.crossOriginIsolated === true);
  }, 300_000);
});
