import {
  type AssetDecoderContribution,
  AssetError,
  type AssetKind,
  type DeformableTopologyAnnotations,
  err,
  type FleshAsset,
  type FleshPhysics,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import {
  cloneFleshPhysics,
  isValidFleshPhysics,
  normalizeTopologyAnnotations,
} from './deformation-annotations';
import { cross, dot, point, sub, type Vec } from './deformation-math';
import { deformationMeshSignature, extractFiniteDisplayTangentFrame } from './mesh-storage';

export interface BakeFleshOptions extends DeformableTopologyAnnotations {
  readonly physics?: FleshPhysics;
}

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

export function bakeFlesh(
  meshGuid: string,
  mesh: MeshAsset,
  rest: readonly number[],
  tetrahedra: readonly number[],
  options?: BakeFleshOptions,
): Result<FleshAsset, AssetError> {
  const cells = restCells(rest, tetrahedra);
  const display = extractFiniteDisplayTangentFrame(mesh);
  if (!cells || !display)
    return err(invalid('finite display tangent frames and positively oriented tetrahedra'));
  const annotations = normalizeTopologyAnnotations(options, rest.length / 3);
  if (!annotations) return err(invalid('valid flesh pinnedNodes and anchors within control cage'));
  if (options?.physics !== undefined && !isValidFleshPhysics(options.physics))
    return err(invalid('valid flesh physics properties'));
  const { position: positions, normal: normals, tangent: tangents } = display;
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
    kind: 'flesh',
    version: 1,
    meshGuid,
    meshSignature: deformationMeshSignature(mesh),
    rest: [...rest],
    tetrahedra: [...tetrahedra],
    bindings,
    ...annotations,
    ...(options?.physics ? { physics: cloneFleshPhysics(options.physics) } : {}),
  });
}

export const fleshAssetContribution: AssetDecoderContribution<FleshAsset, 'flesh'> = {
  kind: { kind: 'flesh' } as AssetKind<FleshAsset, 'flesh'>,
  consumer: 'tetrahedral mesh deformation',
  decoder: {
    async decode({ envelope }) {
      const a = envelope.payload;
      if (
        a?.kind === 'flesh' &&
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
        ) &&
        normalizeTopologyAnnotations(a, a.rest.length / 3) !== undefined &&
        (a.physics === undefined || isValidFleshPhysics(a.physics))
      )
        return ok(a);
      return err({
        code: 'asset-package-invalid',
        expected: 'valid version 1 tetrahedral binding',
        hint: 'rebake the flesh asset',
        detail: { guid: envelope.guid, reason: 'invalid tetrahedral binding' },
      });
    },
  },
};
