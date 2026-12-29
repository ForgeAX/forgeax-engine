import type { CloudMaterialSource } from '@forgeax/engine/render/authoring';
import { ueCloudRefs } from './identity.ts';
import { ueCloudParameters } from './parameters.ts';

const material = {
  version: 2,
  source: 'simple-volume.wgsl',
  parameters: {
    ...ueCloudParameters,
    // TextureSample_23 and _24 reference a constant texture, outside the instance interface.
    lightningVolume: {
      kind: 'texture', fixed: true, dimension: '3d',
      default: ueCloudRefs.lightning.$asset, colorSpace: 'srgb', mipLevels: 7,
    },
  },
  settings: {
    advanced: true,
    octaves: 2,
    perSamplePhase: false,
    ground: false,
    grayscale: false,
    raymarchShadow: true,
    clampMultiScatteringContribution: true,
    conservative: true,
    overrideAO: true,
    emptySpaceSkipping: false,
  },
} as const satisfies CloudMaterialSource;

export default material;
