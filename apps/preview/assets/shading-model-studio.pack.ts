import { hairStudioMaterials } from './hair-studio-materials';
import { AssetGuid, definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok, type MaterialAsset, type TextureAsset } from '@forgeax/engine/types';
import { STUDIO_PACKAGE_ID } from '../src/surface-standard-evidence-identity';

import { glassStudioMaterials } from './glass-studio-materials';

// Each pair shares its base paint, geometry, lighting and texture inputs.
const studioPaint = { baseColor: [0.27, 0.012, 0.022, 1] as const, metallic: 0.3, roughness: 0.5 };
// The same generated RGBA image supplies the front pigment and the transmission mask.
function leafTexture(): TextureAsset {
  const width = 256,
    height = 512;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const u = Math.abs(((x + 0.5) / width) * 2 - 1),
        v = (y + 0.5) / height;
      const phase = 9 * (v - 0.115 * u - 0.048 * u * u);
      const side = Math.abs(phase - Math.round(phase));
      const vein = Math.max(
        Math.exp(-((u / (0.014 + 0.023 * (1 - v))) ** 2)),
        0.94 * Math.exp(-((side / (0.026 + 0.034 * (1 - u))) ** 2)),
      );
      const pigment = 0.8 + 0.18 * Math.sin(phase * 5 + u * 7) ** 2;
      const i = (y * width + x) * 4;
      data[i] = 95 * pigment + 52 * vein;
      data[i + 1] = 170 * pigment + 38 * vein;
      data[i + 2] = 52 * pigment + 20 * vein;
      data[i + 3] = 245 * (1 - vein);
    }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'none' },
    data,
  };
}
// Orthogonal warp and weft threads share exactly the same pigment in both swatches.
function weaveTexture(): TextureAsset {
  const size = 256,
    data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const warp = Math.floor(x / 4),
        weft = Math.floor(y / 4);
      const across = (warp + weft) % 2 === 0 ? x : y;
      const arc = Math.sin((Math.PI * ((across % 4) + 0.5)) / 4);
      const thread = Math.round(138 + 110 * arc);
      const i = (y * size + x) * 4;
      data[i] = thread;
      data[i + 1] = thread;
      data[i + 2] = thread;
      data[i + 3] = 255;
    }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'generate' },
    data,
  };
}
const veins = AssetGuid.format(AssetGuid.derive(STUDIO_PACKAGE_ID, 'texture/leaf-veins'));
const leaf = {
  baseColor: [0.28, 0.46, 0.12, 1] as const,
  baseColorTexture: veins,
  roughness: 0.78,
  renderState: { cullMode: 'none' as const },
};
const swatch = {
  baseColor: [0.085, 0.004, 0.022, 1] as const,
  roughness: 0.67,
  baseColorTexture: AssetGuid.format(AssetGuid.derive(STUDIO_PACKAGE_ID, 'texture/weave')),
};
const wax = { baseColor: '#e0ac69', roughness: 0.41 };
const jade = { surfaceModule: 'preview::studio_jade', parameters: [], values: {} };
const studioMaterials = {
  'material/studio-wax-base': Materials.surface({ shadingModel: 'default-lit', ...wax }),
  'material/studio-wax': Materials.surface({ shadingModel: 'subsurface', ...wax,
    subsurfaceColor: '#f89145', subsurfaceOpacity: 0.52 }),
  'material/studio-jade-base': Materials.surface({ shadingModel: 'default-lit', ...jade }),
  'material/studio-jade': Materials.surface({ shadingModel: 'subsurface', ...jade,
    subsurfaceColor: '#46b079', subsurfaceOpacity: 0.88 }),
  'material/studio-brass': Materials.surface({ shadingModel: 'default-lit', baseColor: '#b58b42', metallic: 0.72, roughness: 0.32 }),
  'material/studio-wick': Materials.surface({ shadingModel: 'default-lit', baseColor: '#302720', roughness: 0.96 }),
  'material/studio-silk': Materials.surface({ shadingModel: 'default-lit', baseColor: '#8c2820', roughness: 0.78 }),
  'material/studio-leaf-base': Materials.surface({ shadingModel: 'default-lit', ...leaf }),
  'material/studio-two-sided-foliage': Materials.surface({
    shadingModel: 'two-sided-foliage',
    ...leaf,
    diffuseTransmission: 0.72,
    diffuseTransmissionColor: [0.23, 0.62, 0.08],
    diffuseTransmissionTexture: veins,
  }),
  'material/studio-cloth-base': Materials.surface({ shadingModel: 'default-lit', ...swatch }),
  'material/studio-cloth': Materials.surface({
    shadingModel: 'cloth',
    ...swatch,
    sheenColor: [0.9, 0.26, 0.41],
    sheenRoughness: 0.4,
  }),
  'material/studio-cloth-black': Materials.surface({
    shadingModel: 'cloth',
    ...swatch,
    sheenColor: [0, 0, 0],
    sheenRoughness: 0.4,
  }),
  'material/studio-physical-sheen': Materials.standard({
    ...swatch,
    staticSwitches: { sheen: true },
    sheenColor: [0.9, 0.26, 0.41],
    sheenRoughness: 0.4,
  }),
  'material/studio-physical-sheen-black': Materials.standard({
    ...swatch,
    staticSwitches: { sheen: true },
    sheenColor: [0, 0, 0],
    sheenRoughness: 0.4,
  }),
  'material/studio-cloth-zero': Materials.surface({
    shadingModel: 'cloth',
    ...swatch,
    sheenColor: [0.9, 0.26, 0.41],
    sheenRoughness: 0.4,
    clothWeight: 0,
  }),
  'material/studio-cloth-half': Materials.surface({
    shadingModel: 'cloth',
    ...swatch,
    sheenColor: [0.9, 0.26, 0.41],
    sheenRoughness: 0.4,
    clothWeight: 0.5,
  }),
  'material/studio-unlit': Materials.surface({
    shadingModel: 'unlit',
    baseColor: studioPaint.baseColor,
  }),
  'material/studio-default-lit': Materials.surface({ shadingModel: 'default-lit', ...studioPaint }),
  'material/studio-clear-coat': Materials.surface({
    shadingModel: 'clear-coat',
    ...studioPaint,
    clearcoatRoughness: 0.06,
  }),
  'material/studio-striped-coat': Materials.surface({
    shadingModel: 'clear-coat',
    surfaceModule: 'preview::studio_stripes',
    parameters: [],
    values: { clearcoatRoughness: 0.06 },
  }),
  'material/studio-clear-coat-zero': Materials.surface({
    shadingModel: 'clear-coat',
    ...studioPaint,
    clearcoat: 0,
    clearcoatRoughness: 0.06,
  }),
} satisfies Record<string, MaterialAsset>;

export default definePack({
  schemaVersion: '2.0.0',
  packageId: STUDIO_PACKAGE_ID,
  name: 'Shading model studio',
  build: () =>
    ok({
      ...studioMaterials,
      ...glassStudioMaterials,
      ...hairStudioMaterials(),
      'texture/leaf-veins': leafTexture(),
      'texture/weave': weaveTexture(),
    }),
});
