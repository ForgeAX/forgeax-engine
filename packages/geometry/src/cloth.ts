import {
  type AssetDecoderContribution,
  AssetError,
  type AssetKind,
  type ClothAsset,
  err,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { cross, dot, point, sub, type Vec } from './deformation-math';
import { deformationMeshSignature } from './deformation-mesh-signature';
import { copyMeshAttribute } from './mesh-storage';

const invalid = (expected: string) =>
  new AssetError({
    code: 'asset-invalid-value',
    expected,
    hint: 'repair the control or display mesh and rebake its cloth binding',
  });

function triangleFrame(rest: ArrayLike<number>, indices: ArrayLike<number>, offset: number) {
  const a = point(rest, Number(indices[offset]) * 3);
  const b = sub(point(rest, Number(indices[offset + 1]) * 3), a);
  const c = sub(point(rest, Number(indices[offset + 2]) * 3), a);
  const n = cross(b, c),
    length = Math.hypot(...n);
  if (!(length > 1e-10)) return undefined;
  const normal: Vec = [n[0] / length, n[1] / length, n[2] / length];
  function project(delta: Vec): Vec {
    return [
      dot(cross(delta, c), normal) / length,
      dot(cross(b, delta), normal) / length,
      dot(delta, normal),
    ];
  }
  return { a, normal, project };
}

function clothFrames(rest: readonly number[], triangles: readonly number[]) {
  if (
    !rest.length ||
    rest.length % 3 ||
    !rest.every(Number.isFinite) ||
    !triangles.length ||
    triangles.length % 3 ||
    !triangles.every((i) => Number.isInteger(i) && i >= 0 && i < rest.length / 3)
  )
    return err(invalid('finite cloth control nodes and valid triangle indices'));
  const frames = [];
  for (let t = 0; t < triangles.length; t += 3) {
    const frame = triangleFrame(rest, triangles, t);
    if (!frame) return err(invalid(`nondegenerate cloth triangle ${t / 3}`));
    const first = frames[0];
    if (
      first &&
      (dot(first.normal, frame.normal) < 1 - 1e-6 ||
        Math.abs(dot(first.normal, sub(frame.a, first.a))) > 1e-5)
    )
      return err(invalid('a coplanar, consistently oriented cloth control surface'));
    frames.push(frame);
  }
  return ok(frames);
}

/** Bake a coplanar, non-overlapping triangular control surface. Edge ties use the first face. */
export function bakeClothSurface(
  meshGuid: string,
  mesh: MeshAsset,
  rest: readonly number[],
  triangles: readonly number[],
): Result<ClothAsset, AssetError> {
  const pos = copyMeshAttribute(mesh, 'position'),
    normals = copyMeshAttribute(mesh, 'normal'),
    tangents = copyMeshAttribute(mesh, 'tangent');
  if (
    !pos ||
    !normals ||
    !tangents ||
    !pos.every(Number.isFinite) ||
    !normals.every(Number.isFinite) ||
    !tangents.every(Number.isFinite)
  )
    return err(invalid('finite display positions and tangent frames'));
  const control = clothFrames(rest, triangles);
  if (!control.ok) return control;
  const frames = control.value;
  const bindings: number[] = [];
  for (let v = 0; v < pos.length / 3; v++) {
    const p = point(pos, v * 3);
    let bound = false;
    for (const [t, frame] of frames.entries()) {
      const [b, c, d] = frame.project(sub(p, frame.a));
      if (Math.abs(d) > 1e-5 || Math.min(b, c, 1 - b - c) < -1e-6) continue;
      if (bound && Math.min(b, c, 1 - b - c) > 1e-6)
        return err(invalid(`unique cloth face for display vertex ${v}`));
      if (bound) continue;
      const n = frame.project(point(normals, v * 3)),
        x = frame.project(point(tangents, v * 4));
      bindings.push(t, b, c, 0, b + n[0], c + n[1], n[2], b + x[0], c + x[1], x[2]);
      bound = true;
    }
    if (!bound) return err(invalid(`control surface containing display vertex ${v}`));
  }
  return ok({
    kind: 'cloth',
    version: 1,
    meshGuid,
    meshSignature: deformationMeshSignature(mesh),
    rest: [...rest],
    triangles: [...triangles],
    bindings,
  });
}

/** Interleaved position and area-weighted unit normal for the GPU's control nodes. */
export function clothNodeFrame(
  asset: ClothAsset,
  positions: ArrayLike<number>,
  vectorStride: 3 | 4 = 3,
): Result<Float32Array, AssetError> {
  if (positions.length !== asset.rest.length)
    return err(invalid('cloth pose matching its rest node count'));
  const nodeStride = vectorStride * 2;
  const result = new Float32Array((positions.length / 3) * nodeStride);
  for (let i = 0; i < positions.length; i += 3) {
    const p = point(positions, i);
    if (!p.every(Number.isFinite)) return err(invalid(`finite cloth node ${i / 3}`));
    result.set(p, (i / 3) * nodeStride);
  }
  for (let t = 0; t < asset.triangles.length; t += 3) {
    const ids = point(asset.triangles, t);
    const a = point(positions, 3 * ids[0]),
      b = point(positions, 3 * ids[1]),
      c = point(positions, 3 * ids[2]);
    const n = cross(sub(b, a), sub(c, a));
    for (const id of ids) {
      const start = id * nodeStride + vectorStride;
      for (let k = 0; k < 3; k++) result[start + k] = Number(result[start + k]) + Number(n[k]);
    }
  }
  for (let i = vectorStride; i < result.length; i += nodeStride) {
    const length = Math.hypot(...point(result, i));
    if (!(length > 1e-10))
      return err(invalid(`usable cloth normal at node ${(i - vectorStride) / nodeStride}`));
    for (let k = 0; k < 3; k++) result[i + k] = Number(result[i + k]) / length;
  }
  return ok(result);
}

export const clothAssetContribution: AssetDecoderContribution<ClothAsset, 'cloth'> = {
  kind: { kind: 'cloth' } as AssetKind<ClothAsset, 'cloth'>,
  consumer: 'cloth surface deformation',
  decoder: {
    async decode({ envelope }) {
      const a = envelope.payload;
      if (
        a?.kind === 'cloth' &&
        a.version === 1 &&
        typeof a.meshGuid === 'string' &&
        /^[0-9a-f]{64}$/.test(a.meshSignature) &&
        Array.isArray(a.rest) &&
        a.rest.length >= 9 &&
        a.rest.length % 3 === 0 &&
        a.rest.every(Number.isFinite) &&
        Array.isArray(a.triangles) &&
        a.triangles.length >= 3 &&
        a.triangles.length % 3 === 0 &&
        a.triangles.every((i) => Number.isInteger(i) && i >= 0 && i < a.rest.length / 3) &&
        Array.isArray(a.bindings) &&
        a.bindings.length > 0 &&
        a.bindings.length % 10 === 0 &&
        a.bindings.every(
          (x, i) =>
            Number.isFinite(x) &&
            (i % 10 !== 0 || (Number.isInteger(x) && x >= 0 && x < a.triangles.length / 3)),
        )
      )
        return ok(a);
      return err({
        code: 'asset-package-invalid',
        expected: 'a valid version 1 triangular cloth binding',
        hint: 'rebake the cloth asset',
        detail: { guid: envelope.guid, reason: 'invalid cloth payload' },
      });
    },
  },
};
