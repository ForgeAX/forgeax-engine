import {
  bindAtmosphereTransport,
  type KernelGraphAtmosphereBundle,
} from './features/atmosphere-sky-feature.js';
import type {
  KernelGraphFrameResources,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
} from './kernel-interfaces.js';
import type { BindingSetId } from './kernel-primitives.js';
import type { KernelStandardPipelineFrame } from './types.js';

type CompositionTextures = Pick<
  KernelGraphAtmosphereBundle,
  | 'supportsCompute'
  | 'transmittance'
  | 'multipleScattering'
  | 'distantSkyLight'
  | 'aerialPerspective'
  | 'aerialTransmittance'
  | 'aerialFast'
  | 'packedMedium'
  | 'packedAerial'
  | 'packedAerialFast'
>;

/** Both graph owners use the same compose entry points and binding contract. */
export function createAtmosphereCompositionBindings(
  depthView: KernelGraphTextureRef,
  atmosphere: CompositionTextures,
  occ: KernelGraphTextureHandle | undefined,
) {
  const optional = atmosphere.supportsCompute
    ? [atmosphere.aerialPerspective, atmosphere.aerialTransmittance, atmosphere.aerialFast]
    : [atmosphere.packedMedium, atmosphere.packedAerial, atmosphere.packedAerialFast];
  const reads = [
    depthView,
    atmosphere.transmittance,
    atmosphere.multipleScattering,
    atmosphere.distantSkyLight,
    ...optional.filter((h): h is KernelGraphTextureHandle => h !== undefined),
  ];
  if (occ) reads.push(occ);

  function bind(
    frame: KernelStandardPipelineFrame,
    res: KernelGraphFrameResources,
    slice: ReturnType<KernelGraphFrameResources['writeUniform']>,
    isFast: boolean,
    mask: KernelGraphTextureHandle | undefined,
  ): BindingSetId {
    const b = res.beginBindingSet();
    b.bindUniformSlice(0, slice.offset, slice.length);
    res.bindTexture(b, 1, depthView);
    if (mask) res.bindTexture(b, 9, mask);
    return bindAtmosphereTransport(
      res,
      b,
      frame,
      isFast,
      atmosphere.transmittance,
      atmosphere.multipleScattering,
      atmosphere.distantSkyLight,
      atmosphere.supportsCompute
        ? isFast
          ? atmosphere.aerialFast
          : atmosphere.aerialPerspective
        : undefined,
      atmosphere.aerialTransmittance,
      atmosphere.supportsCompute
        ? undefined
        : isFast
          ? atmosphere.packedAerialFast
          : atmosphere.packedAerial,
    ) as BindingSetId;
  }

  return {
    reads,
    extBg: 0 as BindingSetId,
    scatterBg: 0 as BindingSetId,
    prepare(
      frame: KernelStandardPipelineFrame,
      res: KernelGraphFrameResources,
      uniform: Uint8Array,
      fast: boolean,
    ) {
      const slice = res.writeUniform(uniform);
      this.scatterBg = bind(frame, res, slice, fast, occ);
      // Extinction never samples the mask. Only occluded RGB needs a second layout.
      this.extBg = occ && !fast ? bind(frame, res, slice, false, undefined) : this.scatterBg;
    },
  };
}
