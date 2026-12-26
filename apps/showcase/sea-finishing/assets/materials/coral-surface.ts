import type { TextureAsset } from '@forgeax/engine/types';
import { GameConfig } from '../shared/game-config.ts';
import { hash2, smoothstep } from '../shared/island-layout.ts';

/** Tileable calcareous polyp pits and ridges, shared by the colored coral meshes. */
export function cookCoralSurface(): { color: TextureAsset; normal: TextureAsset } {
  const config = GameConfig.seabedEcology;
  const size = config.coral_texture_size;
  const cells = config.coral_polyp_cells;
  const heights = new Float32Array(size * size);
  const color = new Uint8Array(size * size * 4), normal = new Uint8Array(size * size * 4);
  const wrap = (v: number) => ((v % cells) + cells) % cells;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const gx = (x + 0.5) * cells / size, gy = (y + 0.5) * cells / size;
    const ix = Math.floor(gx), iy = Math.floor(gy);
    let first = Infinity, second = Infinity;
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const cx = ix + i, cy = iy + j;
      const dx = gx - cx - (0.18 + hash2(wrap(cx), wrap(cy)) * 0.64);
      const dy = gy - cy - (0.18 + hash2(wrap(cx) + 19, wrap(cy) + 37) * 0.64);
      const d = Math.hypot(dx, dy);
      if (d < first) { second = first; first = d; } else if (d < second) second = d;
    }
    const cup = smoothstep(0.09, 0.35, first);
    const rim = 1 - smoothstep(0.02, 0.18, second - first);
    const value = cup * 0.72 + rim * 0.28;
    const index = y * size + x;
    heights[index] = value;
    const shade = Math.round((1 - config.coral_polyp_color_variation * (1 - value)) * 255);
    color.set([shade, shade, shade, 255], index * 4);
  }
  const h = (x: number, y: number) => heights[((y + size) % size) * size + ((x + size) % size)]!;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const dx = (h(x - 1, y) - h(x + 1, y)) * config.coral_polyp_relief;
    const dy = (h(x, y - 1) - h(x, y + 1)) * config.coral_polyp_relief;
    const len = Math.hypot(dx, dy, 1);
    normal.set([Math.round((dx / len * 0.5 + 0.5) * 255), Math.round((dy / len * 0.5 + 0.5) * 255), Math.round((0.5 / len + 0.5) * 255), 255], (y * size + x) * 4);
  }
  const texture = (data: Uint8Array): TextureAsset => ({
    kind: 'texture', shape: { viewDimension: '2d', extent: { width: size, height: size } },
    colorSpace: 'linear', format: 'rgba8unorm', mips: { kind: 'generate' }, data,
  });
  return { color: texture(color), normal: texture(normal) };
}
