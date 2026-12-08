import { Materials } from '@forgeax/engine/render';
import type { MaterialAsset } from '@forgeax/engine/types';

type Tint = readonly [number, number, number];
const glass: Record<string, MaterialAsset> = {};
const keepAlpha = { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } as const;
const alphaBlend = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: keepAlpha,
} as const;

for (const [name, tint, queue] of [
  ['amber', [0.94, 0.4, 0.068], 3030],
  ['teal', [0.075, 0.72, 0.82], 3040],
] as const satisfies readonly (readonly [string, Tint, number])[]) {
  glass[`material/studio-pane-${name}-thin`] = Materials.surface({
    shadingModel: 'thin-translucent',
    transmittanceColor: tint,
    roughness: 0.14,
  });
  glass[`material/studio-pane-${name}-alpha`] = Materials.surface({
    shadingModel: 'default-lit',
    baseColor: [...tint, 0.52],
    roughness: 0.14,
    queue,
    renderState: { depthWriteEnabled: false, cullMode: 'none', blend: alphaBlend },
  });
  glass[`material/studio-pane-${name}-volume`] = Materials.surface({
    shadingModel: 'default-lit',
    baseColor: [...tint, 1],
    roughness: 0.14,
    transmission: 1,
    ior: 1.5,
    thickness: 0,
    queue,
    renderState: { depthWriteEnabled: false, cullMode: 'back' },
  });
}

export const glassStudioMaterials = {
  ...glass,
  'material/studio-pane-frame': Materials.standard({
    baseColor: '#675143',
    metallic: 0.63,
    roughness: 0.32,
  }),
  'material/studio-pane-ceramic': Materials.standard({ baseColor: '#e4e5de', roughness: 0.3 }),
  'material/studio-pane-cobalt': Materials.standard({ baseColor: '#26537e', roughness: 0.24 }),
  'material/studio-pane-tile': Materials.unlit([0.8, 0.77, 0.65, 1]),
  'material/studio-pane-grout': Materials.unlit([0.09, 0.1, 0.11, 1]),
};
