import { buildMeshCollision, withMeshAabb } from '@forgeax/engine-geometry';
import type { MeshAsset, MeshCollision } from '@forgeax/engine-types';
import { type Box, emptyBox, growBox, type Mat4, transformPoint } from './scene-bounds';

/** The triangles of one collider that fall in one level-0 cell. */
export interface CollisionPiece {
  readonly x: number;
  readonly z: number;
  /** Mesh with positions and collision only, relative to `origin`. Nothing draws it. */
  readonly mesh: MeshAsset;
  /** World position of the piece's entity: the cell's corner on the ground plane. */
  readonly origin: readonly [number, number, number];
  /** World bounds of the piece's triangles. */
  readonly bounds: Box;
  readonly triangles: number;
}

/**
 * Divides a welded triangle collider among level-0 cells. A triangle goes whole to the cell
 * under its world centroid, so every triangle lands in exactly one piece and none is cut.
 * Pieces are ordered by cell.
 */
export function splitCollision(
  collision: MeshCollision,
  world: Mat4,
  cellSize: number,
): CollisionPiece[] {
  const { positions, indices } = collision;
  const worldPositions = new Float64Array(positions.length);
  const point = [0, 0, 0];
  for (let v = 0; v < positions.length; v += 3) {
    transformPoint(
      world,
      positions[v] as number,
      positions[v + 1] as number,
      positions[v + 2] as number,
      point,
    );
    worldPositions[v] = point[0] as number;
    worldPositions[v + 1] = point[1] as number;
    worldPositions[v + 2] = point[2] as number;
  }
  const groups = new Map<string, { x: number; z: number; triangles: number[] }>();
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const a = (indices[t] as number) * 3;
    const b = (indices[t + 1] as number) * 3;
    const c = (indices[t + 2] as number) * 3;
    const cx =
      ((worldPositions[a] as number) +
        (worldPositions[b] as number) +
        (worldPositions[c] as number)) /
      3;
    const cz =
      ((worldPositions[a + 2] as number) +
        (worldPositions[b + 2] as number) +
        (worldPositions[c + 2] as number)) /
      3;
    const x = Math.floor(cx / cellSize);
    const z = Math.floor(cz / cellSize);
    const id = `${x}_${z}`;
    let group = groups.get(id);
    if (group === undefined) {
      group = { x, z, triangles: [] };
      groups.set(id, group);
    }
    group.triangles.push(t);
  }
  return [...groups.values()]
    .sort((p, q) => p.x - q.x || p.z - q.z)
    .map((group) => {
      const origin: [number, number, number] = [group.x * cellSize, 0, group.z * cellSize];
      const remap = new Map<number, number>();
      const local: number[] = [];
      const triangles: number[] = [];
      const bounds = emptyBox();
      for (const t of group.triangles)
        for (let k = 0; k < 3; k++) {
          const source = indices[t + k] as number;
          let target = remap.get(source);
          if (target === undefined) {
            target = local.length / 3;
            remap.set(source, target);
            const wx = worldPositions[source * 3] as number;
            const wy = worldPositions[source * 3 + 1] as number;
            const wz = worldPositions[source * 3 + 2] as number;
            growBox(bounds, wx, wy, wz);
            local.push(wx - origin[0], wy - origin[1], wz - origin[2]);
          }
          triangles.push(target);
        }
      const position = new Float32Array(local);
      const built = withMeshAabb({
        kind: 'mesh',
        vertices: position,
        attributes: { position },
        indices: new Uint32Array(triangles),
        submeshes: [
          {
            indexOffset: 0,
            indexCount: triangles.length,
            vertexCount: position.length / 3,
            topology: 'triangle-list',
            materialSlot: 0,
          },
        ],
        materialSlots: [{ slotName: 'Collision' }],
      });
      return {
        x: group.x,
        z: group.z,
        mesh: { ...built, collision: buildMeshCollision(built).unwrap() },
        origin,
        bounds,
        triangles: group.triangles.length,
      };
    });
}
