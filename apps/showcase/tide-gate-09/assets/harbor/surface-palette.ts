import type { TextureAsset } from '@forgeax/engine/types';

type PaletteEntry = readonly [string, string, number, number] | readonly [string, string, number, number, number];

// Adjacent fittings share a Standard PBR draw while keeping individual optical properties.
export const surfacePalette: readonly PaletteEntry[] = [
  ['orchid', '#a275ac', 0.55, 0.03],
  ['spindrift', '#91bbba', 0.31, 0.05, 0.11],
  ['porcelain', '#c4c9be', 0.39, 0.15],
  ['verdigris', '#3e696a', 0.43, 0.62],
  ['garden', '#334d3b', 0.91, 0.0],
  ['lantern-glaze', '#51858a', 0.24, 0.39, 0.18],
  ['metal', '#9caeb1', 0.28, 0.74],
  ['rubber', '#273642', 0.54, 0.14],
  ['white', '#c1c8cc', 0.48, 0.21],
  ['bronze', '#bc8857', 0.48, 0.21],
  ['reed', '#889658', 0.59, 0.08],
  ['leaf', '#416c43', 0.51, 0.04],
  ['frond', '#78934b', 0.56, 0.04],
  ['stem', '#596b3c', 0.64, 0.04],
  ['petal', '#9269ae', 0.52, 0.03],
  ['pollen', '#ddbd67', 0.65, 0.04],
  ['optic', '#243c4c', 0.09, 0.65],
  ['tread', '#364048', 0.8, 0.06],
  ['ice', '#aed9ed', 0.48, 0, 1.9],
  ['amber', '#ffac66', 0.48, 0, 1.9],
  ['signal', '#ff4143', 0.48, 0, 1.9],
  ['violet', '#9970ec', 0.48, 0, 1.9],
  ['mint', '#67e0b6', 0.48, 0, 1.15],
];

export const paletteWidth = surfacePalette.length;
export const paletteSamples = new Map<string, number>(
  surfacePalette.map(([name], i) => [name, (i + 0.5) / paletteWidth]),
);

export function paletteTextures(): {
  readonly 'palette/base': TextureAsset;
  readonly 'palette/response': TextureAsset;
  readonly 'palette/emission': TextureAsset;
} {
  const base: number[] = [];
  const response: number[] = [];
  const emission: number[] = [];
  const encode = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
  const decode = (x: number) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  for (const [, hex, roughness, metallic, strength = 0] of surfacePalette) {
    const rgb = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));
    base.push(...rgb, 255);
    response.push(255, Math.round(roughness * 255), Math.round(metallic * 255), 255);
    emission.push(...rgb.map((v) => Math.round(255 * encode((decode(v / 255) * strength) / 1.9))), 255);
  }
  function texture(bytes: number[], srgb: boolean): TextureAsset {
    return {
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: paletteWidth, height: 1 } },
      format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
      colorSpace: srgb ? 'srgb' : 'linear',
      data: new Uint8Array(bytes),
      mips: { kind: 'none' },
    };
  }
  return {
    'palette/base': texture(base, true),
    'palette/response': texture(response, false),
    'palette/emission': texture(emission, true),
  };
}
