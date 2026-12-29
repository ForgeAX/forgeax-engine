import {
  bindAtmosphereTransport,
  FAST_ATLAS_BINDING,
  type KernelGraphAtmosphereBundle,
} from './feature-keys.js';
import type {
  KernelGraphFrameResources,
  KernelGraphTextureHandle,
  KernelGraphTextureRef,
} from './kernel-interfaces.js';
import type { BindingSetId } from './kernel-primitives.js';
import type { KernelStandardPipelineFrame } from './types.js';

export type FastComposition = 'fast' | 'fast-height';

export function fastCompositionEntry(kind: FastComposition, compute: boolean): string {
  if (kind === 'fast-height')
    return compute ? 'atmosphere_fast_height_fs' : 'atmosphere_packed_fast_height_fs';
  return compute ? 'atmosphere_fast_fs' : 'atmosphere_packed_fast_fs';
}

// Decide from the final packed view, after projection, relative origin,
// volume exclusion and opaque ownership have all been resolved.
export function prepareFastComposition(view: Float32Array): FastComposition {
  if (
    (view[289] ?? 0) <= 0 ||
    (view[287] ?? 0) < 0 ||
    view[321] !== 0 ||
    view[230] !== 0 ||
    view[351] !== 0 ||
    (view[322] ?? 0) < 0 ||
    view[324] !== 0
  )
    return 'fast';
  const exponent = -(view[288] ?? 0) * (view[25] ?? 0);
  const density =
    (view[287] ?? 0) * Math.exp(Math.max(-125 * Math.LN2, Math.min(126 * Math.LN2, exponent)));
  if (!Number.isFinite(Math.fround(density))) return 'fast';
  view[325] = density;
  return 'fast-height';
}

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
  const fastLut = atmosphere.supportsCompute ? atmosphere.aerialFast : atmosphere.packedAerialFast;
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
    heightOnly = false,
  ): BindingSetId {
    const lut = heightOnly ? fastLut : undefined;
    if (heightOnly && lut === undefined) return 0 as BindingSetId;
    const b = res.beginBindingSet();
    b.bindUniformSlice(0, slice.offset, slice.length);
    res.bindTexture(b, 1, depthView);
    if (mask) res.bindTexture(b, 9, mask);
    if (lut !== undefined) {
      // This entry has no direct solar lookup. Both volume layouts use linear filtering.
      res.bindTexture(b, 6, atmosphere.distantSkyLight);
      b.bindSampler(7, frame.postSampler);
      res.bindTexture(b, atmosphere.supportsCompute ? 4 : FAST_ATLAS_BINDING, lut);
      return b.finish() as BindingSetId;
    }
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
    fastKind: 'fast' as FastComposition,
    extBg: 0 as BindingSetId,
    scatterBg: 0 as BindingSetId,
    prepare(
      frame: KernelStandardPipelineFrame,
      res: KernelGraphFrameResources,
      view: Float32Array,
      uniform: Uint8Array,
      fast: boolean,
    ) {
      this.fastKind = fast ? prepareFastComposition(view) : 'fast';
      const slice = res.writeUniform(uniform);
      this.scatterBg = bind(frame, res, slice, fast, occ, this.fastKind === 'fast-height');
      // Extinction never samples the mask. Only occluded RGB needs a second layout.
      this.extBg = occ && !fast ? bind(frame, res, slice, false, undefined) : this.scatterBg;
    },
  };
}
