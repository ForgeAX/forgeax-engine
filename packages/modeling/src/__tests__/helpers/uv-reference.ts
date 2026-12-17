import { type CornerChannelName, EDGE_SEAM, type EditMesh } from '../../mesh';
import { joinedCornerEdge } from '../../mesh-topology';

/**
 * Interior hard edges (having every bit in `hardFlags` and not marked seam) where the two
 * sides share `channel` values at both vertices: the UV chart runs across a hard edge.
 */
export function crossedEdges(
  mesh: EditMesh,
  faces: readonly number[],
  channel: CornerChannelName,
  hardFlags: number,
): number {
  const inSet = new Set(faces);
  const joined = joinedCornerEdge(mesh, channel);
  let crossed = 0;
  for (const f of faces) {
    for (const h of mesh.faceHalves(f)) {
      const twin = h ^ 1;
      const g = mesh.hFace[twin] as number;
      if (g < 0 || h > twin || !inSet.has(g)) continue;
      const flags = mesh.eFlags[h >> 1] as number;
      if ((flags & hardFlags) !== hardFlags || (flags & EDGE_SEAM) !== 0) continue;
      if (joined(h)) crossed++;
    }
  }
  return crossed;
}
