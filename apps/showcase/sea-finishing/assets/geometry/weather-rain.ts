import { meshFromInterleaved } from '@forgeax/engine/geometry';
import type { MeshAsset } from '@forgeax/engine/types';
import { GameConfig } from '../shared/game-config.ts';

/** One static mesh of seeded quads. The shader wraps and animates drops on the GPU. */
export function buildRainMesh(): MeshAsset {
  const config = GameConfig.environment;
  const [width, height, depth] = config.rain_volume_m;
  const vertices: number[] = [];
  const indices: number[] = [];
  let randomState = config.rain_seed;
  const random = (): number => {
    randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
    return randomState / 4294967296;
  };
  // Quantized centers let every vertex recover the same seed from its own position and UV.
  const center = (extent: number) => Math.round((random() - 0.5) * extent * 128) / 128;
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]] as const;
  for (let i = 0; i < config.rain_particle_count; i++) {
    const x = center(width!), y = center(height!), z = center(depth!);
    for (const [u, v] of corners) {
      vertices.push(x + (u - 0.5) * config.rain_width_m, y + (v - 0.5) * config.rain_streak_m, z, 0, 0, 1, u, v);
    }
    const base = i * 4;
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return meshFromInterleaved(new Float32Array(vertices), Uint32Array.from(indices)).unwrap();
}
