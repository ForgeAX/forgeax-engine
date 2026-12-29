import { describe, expect, it } from 'vitest';
import { model, sel } from '../edit/index';

/** Colors of every live face corner, as `r,g,b,a` strings. */
function corners(m: ReturnType<typeof model>): string[] {
  const mesh = m.editMesh;
  const out: string[] = [];
  for (let h = 0; h < mesh.hFace.length; h++) {
    if ((mesh.hFace[h] as number) < 0) continue;
    const c = mesh.corner('color', h);
    if (c !== undefined) out.push([...c].map((v) => Math.round(v * 1000) / 1000).join(','));
  }
  return out;
}

describe('Model.color', () => {
  it('paints the selected faces and leaves every other corner white', () => {
    const m = model();
    m.box({ size: [1, 1, 1] });
    const report = m.attributes(sel.facing('+y', 5), { color: [1, 0, 0] });
    expect(report.error).toBeUndefined();
    const painted = corners(m);
    expect(painted.filter((c) => c === '1,0,0,1')).toHaveLength(4);
    expect(painted.filter((c) => c === '1,1,1,1')).toHaveLength(20);
    m.dispose();
  });

  it('keeps earlier paint when another face is painted, and takes alpha', () => {
    const m = model();
    m.box({ size: [1, 1, 1] });
    m.attributes(sel.facing('+y', 5), { color: [1, 0, 0] });
    m.attributes(sel.facing('-y', 5), { color: [0, 0, 1, 0.5] });
    const painted = corners(m);
    expect(painted.filter((c) => c === '1,0,0,1')).toHaveLength(4);
    expect(painted.filter((c) => c === '0,0,1,0.5')).toHaveLength(4);
    expect(painted.filter((c) => c === '1,1,1,1')).toHaveLength(16);
    m.dispose();
  });

  it('exports one material slot carrying the color attribute', () => {
    const m = model();
    m.box({ size: [1, 1, 1] });
    m.attributes(sel.facing('+y', 5), { color: [1, 0, 0] });
    m.uv.project({ mode: 'box', scale: 1 });
    const mesh = m.toMesh();
    if (!mesh.ok) throw mesh.error;
    expect(mesh.value.mesh.submeshes).toHaveLength(1);
    expect(mesh.value.mesh.attributes.color).toBeDefined();
    m.dispose();
  });

  it('rejects a color outside [0, 1] or of the wrong length', () => {
    for (const bad of [
      [1, 0],
      [1, 0, 2],
      [0, 0, Number.NaN],
    ]) {
      const m = model();
      m.box({ size: [1, 1, 1] });
      const report = m.attributes(sel.all(), { color: bad });
      expect(report.error?.code).toBe('model-invalid-argument');
      m.dispose();
    }
  });
});
