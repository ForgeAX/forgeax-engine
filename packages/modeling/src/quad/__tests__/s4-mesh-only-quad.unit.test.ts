import { model, sel } from '@forgeax/engine-modeling/edit';
import { quadRemesh } from '@forgeax/engine-modeling/quad';
import { createModelingProtocolClient } from '@forgeax/modeling-kernel';
import { describe, expect, it } from 'vitest';

describe('S4 standalone mesh-only quad reconstruction (decoupled from brep)', () => {
  it('exposes compiled rpc.quad. route without rpc.brep. or rpc.font. routes', () => {
    const info = createModelingProtocolClient().info();
    expect(info.rpcRoutes).toContain('rpc.quad.');
    expect(info.rpcRoutes).not.toContain('rpc.brep.');
    expect(info.rpcRoutes).not.toContain('rpc.font.');
  });

  it('recovers planar quads, preserves sharp creases, material slots, tags, and supports bend deformation', () => {
    const m = model();
    try {
      m.box({ size: [2, 0.4, 0.6], segments: [4, 1, 2], label: 'bar', tag: 'frame' });
      m.attributes(sel.extreme('+y'), { material: 'top_cap', tag: 'top' });
      m.attributes(sel.edges.dihedral('>', 60), { sharp: true });
      m.triangulate(sel.all());

      const beforeTriCount = m.inspect().faces;
      const beforeSharp = m.count(sel.edges.sharp());
      expect(beforeSharp).toBeGreaterThan(0);

      const res = quadRemesh(m.editMesh, m.editMesh.faces(), {
        sharpDegrees: 45,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw res.error;

      const quadFaces = res.value.provenance.filter((p) => p.kind === 'quad').length;
      expect(quadFaces).toBeGreaterThan(0);
      expect(res.value.report.quality.quadRatio).toBeGreaterThan(0.5);
      expect(res.value.mesh.faces().length).toBeLessThan(beforeTriCount);

      // Re-import the quad-remeshed mesh, verify preserved tags/materials/sharp edges, and bend
      const bent = model();
      try {
        bent.importMesh(res.value.mesh);
        expect(bent.count(sel.tag('top'))).toBeGreaterThan(0);
        expect(bent.count(sel.tag('frame'))).toBeGreaterThan(0);
        expect(bent.count(sel.material('top_cap'))).toBeGreaterThan(0);
        expect(bent.count(sel.edges.sharp())).toBeGreaterThan(0);

        bent.bend(sel.all(), { axis: 'x', toward: '+y', angle: 35 });
        bent.uv.project({ mode: 'box', scale: 1 });
        expect(bent.poisoned).toBeUndefined();
        const exported = bent.toMesh({ normals: { mode: 'autoSmooth', angle: 45 } });
        expect(exported.ok).toBe(true);
        if (exported.ok) {
          // Bending along +Y increases Y extent compared to flat 0.4 m bar
          const aabb = exported.value.mesh.aabb;
          expect(aabb).toBeDefined();
          if (aabb === undefined) throw new Error('expected exported mesh aabb');
          const yExtent = (aabb[4] as number) - (aabb[1] as number);
          expect(yExtent).toBeGreaterThan(0.45);
        }
      } finally {
        bent.dispose();
      }
    } finally {
      m.dispose();
    }
  });

  it('reconstructs quads on a triangulated holed plate while preserving the through-hole and manifoldness', () => {
    const plate = model();
    try {
      plate.extrudePolygon({
        points: [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ],
        holes: [
          [
            [-0.3, -0.3],
            [0.3, -0.3],
            [0.3, 0.3],
            [-0.3, 0.3],
          ],
        ],
        depth: 0.4,
        label: 'holed_plate',
      });
      plate.triangulate(sel.all());
      const res = quadRemesh(plate.editMesh, plate.editMesh.faces(), {
        sharpDegrees: 45,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) throw res.error;
      const quadFaces = res.value.provenance.filter((p) => p.kind === 'quad').length;
      expect(quadFaces).toBeGreaterThan(0);
      expect(res.value.report.quality.quadRatio).toBeGreaterThan(0.5);

      // Re-import and verify genus-1 hole survives (mesh remains closed and manifold, no hole cap)
      const check = model();
      try {
        check.importMesh(res.value.mesh);
        const validation = check.validate();
        expect(validation.issues.filter((i) => i.severity === 'error')).toEqual([]);
        // Euler characteristic of a genus-1 closed plate is V - E + F = 0
        const stats = check.inspect();
        expect(stats.vertices - stats.edges + stats.faces).toBe(0);
      } finally {
        check.dispose();
      }
    } finally {
      plate.dispose();
    }
  });
});
