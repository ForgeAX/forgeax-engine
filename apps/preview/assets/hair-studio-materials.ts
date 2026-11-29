import { Materials } from '@forgeax/engine/render';
import type { TextureAsset } from '@forgeax/engine/types';
import { AssetGuid } from '@forgeax/engine/pack/source';
import { STUDIO_PACKAGE_ID, studioMaterialGuid } from '../src/surface-standard-evidence-identity';

const textureKey = 'texture/ponytail-fibers';
const tint = {
  baseColor: [0.17, 0.058, 0.023, 1] as const,
  roughness: 0.32,
  baseColorTexture: AssetGuid.format(AssetGuid.derive(STUDIO_PACKAGE_ID, textureKey)),
  alphaCutoff: 0.48,
};

// U follows the fiber. Gaps separate clusters of strands along the V axis.
function fiberTexture(): TextureAsset {
  const width = 96,
    height = 256;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const u = x / (width - 1),
        v = (y + 0.5) / height;
      const phase = v * 14 + 0.09 * Math.sin(6.28 * (u + v)) + 0.07 * Math.sin(13 * v);
      const strand = 0.5 + 0.5 * Math.cos(phase * 2 * Math.PI);
      const fine = 0.5 + 0.5 * Math.cos(phase * 6 * Math.PI);
      const edge = Math.min(v, 1 - v) * 18;
      const pigment = 0.61 + 0.28 * strand + 0.11 * fine;
      const i = 4 * (x + y * width);
      data.fill(Math.round(255 * pigment), i, i + 3);
      data[i + 3] = Math.round(255 * Math.min(1, edge) * Math.min(1, 3 * strand + 0.18));
    }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'generate' },
    data,
  };
}

export function hairStudioMaterials() {
  return {
    [textureKey]: fiberTexture(),
    'material/studio-hair': Materials.surface({ shadingModel: 'hair', ...tint }),
    'material/studio-hair-base': Materials.surface({
      shadingModel: 'default-lit',
      ...tint,
      anisotropyStrength: 0.9,
      renderState: { cullMode: 'none' },
    }),
    'material/studio-hair-blond': {
      kind: 'material' as const,
      parent: studioMaterialGuid('hair'),
      values: { baseColor: [0.49, 0.28, 0.095, 1] },
    },
    'material/studio-hair-blond-base': {
      kind: 'material' as const,
      parent: studioMaterialGuid('hair-base'),
      values: { baseColor: [0.49, 0.28, 0.095, 1] },
    },
    'material/studio-hair-no-backlit': {
      kind: 'material' as const,
      parent: studioMaterialGuid('hair'),
      values: { backlit: 0 },
    },
    'material/studio-hair-bust': Materials.standard({ baseColor: '#95897e', roughness: 0.83 }),
    'material/studio-hair-tie': Materials.standard({ baseColor: '#252226', roughness: 0.64 }),
  };
}
