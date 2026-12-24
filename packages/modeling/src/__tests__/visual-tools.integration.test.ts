import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodePng } from '@forgeax/engine-image/png';
import { createModelingTools, MODEL_COMPARE_REPORT } from '@forgeax/engine-modeling/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ColorImage } from '../tools/image-metrics';
import { subject } from './visual-fixture';

let root = '';

function png(name: string, image: ColorImage): void {
  const rgba = new Uint8Array(image.width * image.height * 4);
  for (let i = 0; i < image.width * image.height; i++) {
    for (let c = 0; c < 3; c++) {
      rgba[i * 4 + c] = Math.round((image.rgb[i * 3 + c] as number) * 255);
    }
    rgba[i * 4 + 3] = 255;
  }
  writeFileSync(join(root, name), encodePng(image.width, image.height, rgba));
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'visual-tools-'));
  mkdirSync(join(root, 'out'));
  png('ref.png', subject(160, { eye: [0.58, 0.38, 0.06] }));
  png('same.png', subject(224, { eye: [0.58, 0.38, 0.06] }));
  png('other.png', subject(160, { eye: [0.58, 0.38, 0.06], body: [0.5, 0.5, 0.42, 0.18] }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(id: string, args: Record<string, unknown>) {
  const tool = createModelingTools({ projectRoot: root }).find((t) => t.descriptor.id === id);
  if (tool === undefined) throw new Error(id);
  return tool.execute(args as never, {} as never) as Promise<{
    ok: boolean;
    value?: Record<string, unknown>;
    error?: { code: string };
  }>;
}

describe('objective visual tools', () => {
  it('omits judgment-only operations (model.accept, model.converge, model.microscope, model.turntable)', () => {
    const ids = createModelingTools({ projectRoot: root }).map((t) => t.descriptor.id);
    expect(ids).toContain('model.reference');
    expect(ids).toContain('model.compare');
    expect(ids).not.toContain('model.accept');
    expect(ids).not.toContain('model.converge');
    expect(ids).not.toContain('model.microscope');
    expect(ids).not.toContain('model.turntable');
  });

  it('model.compare reads project PNGs, returns objective facts, and writes the sheet under out', async () => {
    const r = await run('model.compare', { reference: 'ref.png', render: 'same.png', out: 'out' });
    expect(r.ok).toBe(true);
    expect(r.value?.schema).toBe(MODEL_COMPARE_REPORT);
    expect(r.value).not.toHaveProperty('pass');
    expect(r.value).not.toHaveProperty('verdict');
    expect(r.value?.silhouetteIoU as number).toBeGreaterThan(0.97);
    expect(r.value?.artifacts).toEqual(['out/compare-sheet.png', 'out/compare-delta-e.png']);
    expect(existsSync(join(root, 'out/compare-sheet.png'))).toBe(true);
  });

  it('model.compare reports lower silhouetteIoU without writing when out is absent', async () => {
    const r = await run('model.compare', { reference: 'ref.png', render: 'other.png' });
    expect(r.ok).toBe(true);
    expect(r.value?.silhouetteIoU as number).toBeLessThan(0.85);
    expect(r.value?.artifacts).toBeUndefined();
  });

  it('refuses paths outside the project root and unreadable files', async () => {
    expect(
      (await run('model.compare', { reference: '../ref.png', render: 'ref.png' })).error?.code,
    ).toBe('tool-invalid-args');
    expect(
      (await run('model.compare', { reference: 'missing.png', render: 'ref.png' })).error?.code,
    ).toBe('tool-invalid-args');
    expect(
      (await run('model.compare', { reference: 'ref.png', render: 'ref.png', out: '../escape' }))
        .error?.code,
    ).toBe('tool-invalid-args');
  });

  it('model.compare validates options', async () => {
    const r = await run('model.compare', { reference: 'ref.png', render: 'ref.png', size: 100 });
    expect(r.error?.code).toBe('tool-invalid-args');
  });
});
