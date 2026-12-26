import { copyMeshAttribute } from '@forgeax/engine/geometry';
import type { MeshAsset, TextureAsset } from '@forgeax/engine/types';
import { GameConfig } from '../shared/game-config.ts';

/**
 * Rasterize the actual procedural triangles looking vertically down. Rain stops at
 * the uppermost exposed surface, including the pier, roofs, stairs and props.
 */
export function cookRainSurface(meshes: readonly MeshAsset[], options?: { size: number; bounds: readonly number[]; heightMax: number }): TextureAsset {
  const config = GameConfig.environment;
  const size = options?.size ?? config.rain_surface_texture_size;
  const heightMax = options?.heightMax ?? config.rain_surface_height_max_m;
  const [xmin, xmax, zmin, zmax] = (options?.bounds ?? config.rain_surface_bounds) as [number, number, number, number];
  const heights = new Float32Array(size * size);
  const gridX = (x: number) => (x - xmin) * size / (xmax - xmin);
  const gridZ = (z: number) => (z - zmin) * size / (zmax - zmin);

  for (const mesh of meshes) {
    const positions = copyMeshAttribute(mesh, 'position');
    const indices = mesh.indices;
    if (!positions || !indices) continue;
    for (let i = 0; i < indices.length; i += 3) {
      const ai = indices[i]! * 3, bi = indices[i + 1]! * 3, ci = indices[i + 2]! * 3;
      const ay = positions[ai + 1]!, by = positions[bi + 1]!, cy = positions[ci + 1]!;
      if (Math.max(ay, by, cy) <= 0) continue;
      const ax = gridX(positions[ai]!), az = gridZ(positions[ai + 2]!);
      const bx = gridX(positions[bi]!), bz = gridZ(positions[bi + 2]!);
      const cx = gridX(positions[ci]!), cz = gridZ(positions[ci + 2]!);
      const area = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
      if (Math.abs(area) < 1e-8) continue;
      const left = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 0.5));
      const right = Math.min(size - 1, Math.floor(Math.max(ax, bx, cx) - 0.5));
      const top = Math.max(0, Math.ceil(Math.min(az, bz, cz) - 0.5));
      const bottom = Math.min(size - 1, Math.floor(Math.max(az, bz, cz) - 0.5));
      for (let z = top; z <= bottom; z++) for (let x = left; x <= right; x++) {
        const u = ((x + 0.5 - ax) * (cz - az) - (z + 0.5 - az) * (cx - ax)) / area;
        const v = ((bx - ax) * (z + 0.5 - az) - (bz - az) * (x + 0.5 - ax)) / area;
        if (u < 0 || v < 0 || u + v > 1) continue;
        const height = ay + (by - ay) * u + (cy - ay) * v;
        const index = z * size + x;
        heights[index] = Math.max(heights[index]!, height);
      }
    }
  }

  // Pack 16-bit heights into the red/green channels so ordinary linear textures work on all targets.
  const data = new Uint8Array(heights.length * 4);
  heights.forEach((height, i) => {
    const encoded = Math.round(Math.min(1, height / heightMax) * 65535);
    data[i * 4] = encoded >>> 8;
    data[i * 4 + 1] = encoded & 255;
    data[i * 4 + 3] = 255;
  });
  return { kind: 'texture', shape: { viewDimension: '2d', extent: { width: size, height: size } }, format: 'rgba8unorm', colorSpace: 'linear', mips: { kind: 'none' }, data };
}
