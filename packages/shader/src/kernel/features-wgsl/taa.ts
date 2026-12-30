import { preprocessWgsl } from '../../wgsl-slice-helpers.js';
import { TAA_WGSL_ASSETS } from '../wgsl-slices/taa.js';

export function buildTaaResolveWgsl(msaaDepth: boolean): string {
  return preprocessWgsl(TAA_WGSL_ASSETS['post/taa/depth-dims'], {
    defines: { MSAA_DEPTH: msaaDepth },
  });
}
