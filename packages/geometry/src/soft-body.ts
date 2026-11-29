import {
  type AssetDecoderContribution,
  AssetError,
  type AssetKind,
  err,
  type MeshAsset,
  ok,
  type Result,
  type SoftBodyAsset,
} from '@forgeax/engine-types';
import { cross, dot, point, sub, type Vec } from './deformation-math';
import { deformationMeshSignature } from './deformation-mesh-signature';
import { copyMeshAttribute } from './mesh-storage';

function invalid(expected: string) {
  return new AssetError({
    code: 'asset-invalid-value',
    expected,
    hint: 'rebake the embedded display surface with a valid tetrahedral cage',
  });
}

function insideCell(x: number, y: number, z: number) {
  return Math.min(x, y, z, 1 - x - y - z) >= -1e-6;
}

function restCells(rest: readonly number[], tetrahedra: readonly number[]) {
  if (
    rest.length < 12 ||
    rest.length % 3 ||
    !rest.every(Number.isFinite) ||
    !tetrahedra.length ||
    tetrahedra.length % 4 ||
    !tetrahedra.every((id) => Number.isInteger(id) && id >= 0 && id < rest.length / 3)
  )
    return undefined;
  const cells = [];
  for (let i = 0; i < tetrahedra.length; i += 4) {
    const origin = point(rest, Number(tetrahedra[i]) * 3);
    const edge = (j: number) => sub(point(rest, Number(tetrahedra[i + j]) * 3), origin);
    const x = edge(1),
      y = edge(2),
      z = edge(3);
    const r = cross(y, z),
      s = cross(z, x),
      t = cross(x, y);
    const det = dot(x, r);
    if (!(det > 1e-8 * Math.hypot(...x) * Math.hypot(...y) * Math.hypot(...z))) return undefined;
    const coordinates = (v: Vec): Vec => [dot(r, v) / det, dot(s, v) / det, dot(t, v) / det];
    cells.push({ origin, coordinates });
  }
  return cells;
}

export function bakeSoftBody(
  meshGuid: string,
  mesh: MeshAsset,
  rest: readonly number[],
  tetrahedra: readonly number[],
): Result<SoftBodyAsset, AssetError> {
  const cells = restCells(rest, tetrahedra),
    positions = copyMeshAttribute(mesh, 'position'),
    normals = copyMeshAttribute(mesh, 'normal'),
    tangents = copyMeshAttribute(mesh, 'tangent');
  if (
    !cells ||
    !positions ||
    !normals ||
    !tangents ||
    !positions.every(Number.isFinite) ||
    !normals.every(Number.isFinite) ||
    !tangents.every(Number.isFinite)
  )
    return err(invalid('finite display tangent frames and positively oriented tetrahedra'));
  const bindings: number[] = [];
  for (let i = 0; i < positions.length / 3; i++) {
    const p = point(positions, i * 3),
      n = point(normals, i * 3),
      t = point(tangents, i * 4);
    const b = cross(n, t),
      sign = Number(tangents[i * 4 + 3]);
    if (Math.abs(sign) !== 1 || Math.hypot(...b) < 1e-8)
      return err(invalid(`a valid display tangent frame at vertex ${i}`));
    let found = false;
    for (const [index, cell] of cells.entries()) {
      const w = cell.coordinates(sub(p, cell.origin));
      if (!insideCell(...w)) continue;
      bindings.push(
        index,
        ...w,
        ...cell.coordinates(t),
        ...cell.coordinates([b[0] * sign, b[1] * sign, b[2] * sign]),
      );
      found = true;
      break;
    }
    if (!found) return err(invalid(`a containing tetrahedron for vertex ${i}`));
  }
  return ok({
    kind: 'soft-body',
    version: 1,
    meshGuid,
    meshSignature: deformationMeshSignature(mesh),
    rest: [...rest],
    tetrahedra: [...tetrahedra],
    bindings,
  });
}

export const softBodyAssetContribution: AssetDecoderContribution<SoftBodyAsset, 'soft-body'> = {
  kind: { kind: 'soft-body' } as AssetKind<SoftBodyAsset, 'soft-body'>,
  consumer: 'tetrahedral mesh deformation',
  decoder: {
    async decode({ envelope }) {
      const a = envelope.payload;
      if (
        a?.kind === 'soft-body' &&
        a.version === 1 &&
        typeof a.meshGuid === 'string' &&
        /^[0-9a-f]{64}$/.test(a.meshSignature) &&
        Array.isArray(a.rest) &&
        Array.isArray(a.tetrahedra) &&
        restCells(a.rest, a.tetrahedra) &&
        Array.isArray(a.bindings) &&
        a.bindings.length > 0 &&
        a.bindings.length % 10 === 0 &&
        a.bindings.every(
          (v, i) =>
            Number.isFinite(v) &&
            (i % 10 !== 0 ||
              (Number.isInteger(v) &&
                v >= 0 &&
                v < a.tetrahedra.length / 4 &&
                insideCell(
                  Number(a.bindings[i + 1]),
                  Number(a.bindings[i + 2]),
                  Number(a.bindings[i + 3]),
                ))),
        )
      )
        return ok(a);
      return err({
        code: 'asset-package-invalid',
        expected: 'valid version 1 tetrahedral binding',
        hint: 'rebake the soft body',
        detail: { guid: envelope.guid, reason: 'invalid tetrahedral binding' },
      });
    },
  },
};
