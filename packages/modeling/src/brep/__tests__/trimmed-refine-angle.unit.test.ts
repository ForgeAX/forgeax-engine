import type { Result } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import type { ModelingError } from '../../errors';
import { meshVolume } from '../../geom';
import type { EditMesh } from '../../mesh';
import { booleanSolids } from '../boolean';
import { cylinder } from '../build';
import { measure } from '../measure';
import { type SampledMesh, tessellate, tessellateSampled } from '../tessellate';
import type { Shape } from '../types';
import { boundaryEdges } from './support';
import { obliqueCylinder } from './trim-support';

function must<T>(r: Result<T, ModelingError>): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

/** Annular plate: outer radius 1, coaxial through-hole radius 0.3, thickness 0.4. */
function annularPlate(): Shape {
  const outer = must(cylinder({ radius: 1, height: 0.4 }));
  const hole = must(cylinder({ radius: 0.3, height: 1.0 }));
  return must(booleanSolids(outer, hole, 'difference'));
}

function triangleMinAngle(mesh: EditMesh, verts: readonly number[]): number {
  let min = Math.PI;
  const pts = verts.map((v) => mesh.position(v));
  for (let k = 0; k < 3; k++) {
    const v = pts[k];
    const u = pts[(k + 1) % 3];
    const w = pts[(k + 2) % 3];
    if (!v || !u || !w) continue;
    const ux = u[0] - v[0];
    const uy = u[1] - v[1];
    const uz = u[2] - v[2];
    const wx = w[0] - v[0];
    const wy = w[1] - v[1];
    const wz = w[2] - v[2];
    const den = Math.hypot(ux, uy, uz) * Math.hypot(wx, wy, wz);
    if (den <= 0) return 0;
    const cos = Math.min(1, Math.max(-1, (ux * wx + uy * wy + uz * wz) / den));
    min = Math.min(min, Math.acos(cos));
  }
  return min;
}

/** Stats across all mesh triangles owned by a given B-rep face id. */
function faceTriangleStats(sampled: SampledMesh, shape: Shape, faceId: number) {
  const { mesh, samples, owner } = sampled;
  const boundaryVerts = new Set<number>();
  const face = shape.faces[faceId];
  if (face) {
    for (const loopId of face.loops) {
      const loop = shape.loops[loopId];
      if (!loop) continue;
      for (const coedgeId of loop.coedges) {
        const coedge = shape.coedges[coedgeId];
        if (!coedge) continue;
        const edgeSamples = samples.get(coedge.edge);
        if (edgeSamples) {
          for (const v of edgeSamples) boundaryVerts.add(v);
        }
      }
    }
  }
  const usedVerts = new Set<number>();
  let triCount = 0;
  let minAngle = Math.PI;
  for (const mf of mesh.faces()) {
    if (owner[mf] !== faceId) continue;
    const verts = mesh.faceVertices(mf);
    for (const v of verts) usedVerts.add(v);
    if (verts.length === 3) {
      triCount++;
      minAngle = Math.min(minAngle, triangleMinAngle(mesh, verts));
    }
  }
  let interiorCount = 0;
  for (const v of usedVerts) {
    if (!boundaryVerts.has(v)) interiorCount++;
  }
  return { triCount, minAngle, boundaryVerts, usedVerts, interiorCount };
}

describe('trimmed B-rep face tessellation angle refinement', () => {
  it('tessellates an annular plate with a hole watertight, preserves boundary samples, and refines with angle', () => {
    const plate = annularPlate();
    const exactVol = must(measure(plate)).volume;

    // Planar faces with holes (top and bottom annular caps).
    const capFaces = plate.faces
      .map((f, id) => ({ f, id }))
      .filter(({ f }) => f.loops.length > 1 && plate.surfaces[f.surface]?.kind === 'plane')
      .map(({ id }) => id);
    expect(capFaces.length).toBe(2);

    const coarse = must(tessellateSampled(plate, { angle: Math.PI / 6 }));
    const fine = must(tessellateSampled(plate, { angle: Math.PI / 16 }));

    expect(boundaryEdges(coarse.mesh)).toBe(0);
    expect(boundaryEdges(fine.mesh)).toBe(0);

    for (const capId of capFaces) {
      const cStats = faceTriangleStats(coarse, plate, capId);
      const fStats = faceTriangleStats(fine, plate, capId);

      // Every sampled boundary vertex appears in the cap triangles and stays valid.
      for (const v of fStats.boundaryVerts) expect(fStats.usedVerts.has(v)).toBe(true);
      expect(fStats.triCount).toBeGreaterThan(cStats.triCount);
      // Non-degenerate triangles across the planar annulus (bounded away from slivers).
      expect(cStats.minAngle).toBeGreaterThan((10 * Math.PI) / 180);
      expect(fStats.minAngle).toBeGreaterThan((4 * Math.PI) / 180);
    }

    const coarseErr = Math.abs(meshVolume(coarse.mesh) - exactVol) / exactVol;
    const fineErr = Math.abs(meshVolume(fine.mesh) - exactVol) / exactVol;
    expect(fineErr).toBeLessThan(coarseErr);
    expect(fineErr).toBeLessThan(0.01);
  });

  it('refines a trimmed curved B-rep face via the Rust CDT path as angle and chord tighten', () => {
    const shape = obliqueCylinder(2, 0.6, 1);
    const exactVol = must(measure(shape)).volume;
    const sideFaceId = shape.faces.findIndex((f) => shape.surfaces[f.surface]?.kind === 'cylinder');
    expect(sideFaceId).toBeGreaterThanOrEqual(0);

    const coarse = must(tessellateSampled(shape, { angle: Math.PI / 4 }));
    const fine = must(tessellateSampled(shape, { angle: Math.PI / 16 }));
    const chordMesh = must(tessellate(shape, { angle: Math.PI / 16, chord: 0.01 }));

    expect(boundaryEdges(coarse.mesh)).toBe(0);
    expect(boundaryEdges(fine.mesh)).toBe(0);
    expect(boundaryEdges(chordMesh)).toBe(0);

    const cStats = faceTriangleStats(coarse, shape, sideFaceId);
    const fStats = faceTriangleStats(fine, shape, sideFaceId);

    // Every sampled edge vertex on the trimmed curved face is preserved in its triangulation.
    for (const v of fStats.boundaryVerts) expect(fStats.usedVerts.has(v)).toBe(true);
    // Rust trimmed-face CDT inserts interior refinement points and increases triangle density.
    expect(fStats.interiorCount).toBeGreaterThan(0);
    expect(fStats.triCount).toBeGreaterThan(cStats.triCount);
    expect(cStats.minAngle).toBeGreaterThan((3 * Math.PI) / 180);
    expect(fStats.minAngle).toBeGreaterThan((3 * Math.PI) / 180);

    const coarseErr = Math.abs(meshVolume(coarse.mesh) - exactVol) / exactVol;
    const fineErr = Math.abs(meshVolume(fine.mesh) - exactVol) / exactVol;
    const chordErr = Math.abs(meshVolume(chordMesh) - exactVol) / exactVol;
    expect(fineErr).toBeLessThan(coarseErr);
    expect(chordErr).toBeLessThanOrEqual(fineErr + 1e-9);
    expect(chordErr).toBeLessThan(0.01);
  });
});
