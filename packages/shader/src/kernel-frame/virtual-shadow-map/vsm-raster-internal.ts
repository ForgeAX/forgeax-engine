// Internal VSM raster shader selector (not re-exported from the VSM barrel).

import type { VsmRasterMeshLayoutSpec } from './vsm-controller.js';
import { buildVsmCustomMaskedAdapterWgsl } from './vsm-custom-raster.js';
import {
  buildVsmRasterMaskedWgsl,
  buildVsmRasterOpaqueWgsl,
} from './vsm-raster-projection-wgsl.js';

export function buildVsmRasterShaderCode(spec: VsmRasterMeshLayoutSpec): string {
  const isSkinned = spec.skinned === true && !spec.cluster;
  const skinJointsU32 = isSkinned && spec.skinJointsU32 === true;
  if (spec.customAdapter === true && !spec.cluster) {
    return buildVsmCustomMaskedAdapterWgsl({
      skinned: isSkinned,
      skinJointsU32,
      alphaHash: spec.customAlphaHash,
    });
  }
  return spec.masked
    ? buildVsmRasterMaskedWgsl(isSkinned, skinJointsU32)
    : buildVsmRasterOpaqueWgsl(spec.cluster, isSkinned, skinJointsU32);
}
