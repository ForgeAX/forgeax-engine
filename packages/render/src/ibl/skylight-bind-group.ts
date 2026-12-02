import {
  DIRECT_DFG_LUT_SIZE,
  directDfgLutBytes,
  STANDARD_PHYSICAL_BINDING_START,
} from '@forgeax/engine-shader';
import { bgBuf, bgSamp, bgView } from '../assembly/bgl-helpers';
import { PLANAR_REFLECTION_UNIFORM_SIZE } from '../record/view-ubo';
import { constantSkySh, SKY_SH_BYTES } from './sky-sh';

// Skylight resources share the Standard material bind group. Solid environments
// use constant radiance cubes and the same GGX DFG data as Three.js r184;
// absence is represented solely by zero intensity in the environment uniform.

import type {
  BindGroupEntry,
  Buffer,
  Result,
  RhiError,
  Sampler,
  SamplerDescriptor,
  Texture,
  TextureDescriptor,
  TextureView,
  TextureViewDescriptor,
} from '@forgeax/engine-rhi';
import { samplerDescriptor } from '../gpu-resource';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';

// The rhi shim enforces bytesPerRow % 256 === 0 uniformly, even for one row.
// Every 1x1 fallback upload pads its texel to this row stride per layer.
export const FALLBACK_BYTES_PER_ROW = 256;

/** `SkylightUniforms` in standard-lighting.wgsl: five vec4 lanes plus the ground lane. */
export const SKYLIGHT_UNIFORM_BYTES = 96;

/**
 * The `ground` lane of `SkylightUniforms`: xyz is the downward diffuse scale
 * (`groundColor * intensity`, matching the sky's `color * intensity`), w = 1
 * enables the hemisphere lerp. An absent or all-zero ground color, or an
 * unavailable diffuse source, writes zeros so shading stays uniform.
 */
export function skylightGroundLane(
  skylight: { readonly groundColor?: readonly number[]; readonly intensity: number } | undefined,
  available: boolean,
): [number, number, number, number] {
  const ground = skylight?.groundColor;
  if (skylight === undefined || !available || ground === undefined || !ground.some((v) => v !== 0))
    return [0, 0, 0, 0];
  const { intensity } = skylight;
  return [
    (ground[0] ?? 0) * intensity,
    (ground[1] ?? 0) * intensity,
    (ground[2] ?? 0) * intensity,
    1,
  ];
}

type TexelFallbackDescriptor = TextureDescriptor & {
  readonly size: { readonly width: 1; readonly height: 1; readonly depthOrArrayLayers: number };
};

/**
 * Descriptor for a sampled 1x1 constant-texel fallback. Cube fallbacks carry
 * six layers; array fallbacks name their layer count.
 */
export function texelFallbackDescriptor(
  label: string,
  format: GPUTextureFormat,
  viewDimension: '2d' | '2d-array' | 'cube' | '3d' = '2d',
  layers = viewDimension === 'cube' ? 6 : 1,
): TexelFallbackDescriptor {
  return {
    label,
    size: { width: 1, height: 1, depthOrArrayLayers: layers },
    mipLevelCount: 1,
    sampleCount: 1,
    dimension: viewDimension === '3d' ? '3d' : '2d',
    format,
    usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
    viewFormats: [],
    textureBindingViewDimension:
      viewDimension === 'cube' || viewDimension === '2d-array' ? viewDimension : undefined,
  };
}

/** Upload `texel` (one texel's bytes) to every layer of a {@link texelFallbackDescriptor} texture. */
export function writeTexelFallback(
  queue: Pick<SkylightQueue, 'writeTexture'>,
  texture: Texture,
  descriptor: TexelFallbackDescriptor,
  texel: Uint8Array | Uint16Array,
): Result<void, RhiError> {
  const layers = descriptor.size.depthOrArrayLayers;
  const bytes = new Uint8Array(texel.buffer, texel.byteOffset, texel.byteLength);
  const data = new Uint8Array(FALLBACK_BYTES_PER_ROW * layers);
  for (let layer = 0; layer < layers; layer += 1) data.set(bytes, layer * FALLBACK_BYTES_PER_ROW);
  return queue.writeTexture(
    { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
    data,
    { offset: 0, bytesPerRow: FALLBACK_BYTES_PER_ROW, rowsPerImage: 1 },
    { width: 1, height: 1, depthOrArrayLayers: layers },
  );
}

// ─── Device shim shapes ──────────────────────────────────────────────────────
//
// We accept a structural subset of RhiDevice so unit tests can pass a
// mocked device without standing up the full RHI surface. The createRenderer
// production path passes a real RhiDevice; both satisfy the interface.

/**
 * Minimal RhiDevice subset used by the skylight fallback helper.
 * Mirrors RhiDevice for the methods touched by this module (charter P4
 * narrowest surface -- avoids dragging the full RhiDevice in for tests).
 */
interface SkylightDevice {
  createSampler(desc: SamplerDescriptor): Result<Sampler, RhiError>;
  createTexture(desc: TextureDescriptor): Result<Texture, RhiError>;
  createTextureView(tex: Texture, desc: TextureViewDescriptor): Result<TextureView, RhiError>;
  createBuffer(desc: {
    label?: string | undefined;
    size: number;
    usage: number;
    mappedAtCreation?: boolean | undefined;
  }): Result<Buffer, RhiError>;
}

/**
 * Minimal queue subset used for fallback resource upload (zero-pixel
 * texture seed + intensity=0 uniform seed).
 */
interface SkylightQueue {
  writeTexture(
    destination: {
      texture: Texture;
      mipLevel?: number;
      origin?: { x: number; y: number; z: number };
    },
    data: ArrayBufferView,
    dataLayout: { offset: number; bytesPerRow: number; rowsPerImage: number },
    size: { width: number; height: number; depthOrArrayLayers: number },
  ): Result<void, RhiError>;
  writeBuffer(
    buffer: Buffer,
    bufferOffset: number,
    data: ArrayBufferView,
  ): Result<void, RhiError> | void;
}

// ─── Public types ───────────────────────────────────────────────────────────

/**
 * Skylight bind group resources (cube + cube + 2D LUT + intensity uniform).
 * The active set comes from the IblPipelineCache precompute path; the
 * fallback set is the 1x1 zero identity bundle below.
 */
export interface SkylightBindGroupResources {
  readonly skySh: Buffer;
  /** Linear sampler for the environment BRDF lookup table. */
  readonly irradianceSampler: Sampler;
  readonly prefilterView: TextureView;
  readonly prefilterSampler: Sampler;
  readonly brdfLutView: TextureView;
  readonly intensityBuffer: Buffer;
}

/**
 * Fallback resource bundle attached to `PipelineState.skylightFallback`.
 * The M4 round-4 recordFrame branch reads this bundle when
 * `skylightCount === 0` and feeds it through
 * `assembleMaterialWithSkylightEntries` so the PBR material BindGroup
 * binds the same 14-entry layout shape with zero data + intensity=0.
 *
 * No stand-alone `bindGroup` field: the round-2 stand-alone Skylight BG
 * is gone (D-5 round-4); the fallback resources flow into the PBR
 * material BG at binding 7..12.
 */
export interface SkylightFallback {
  readonly irradianceTexture: Texture;
  readonly irradianceView: TextureView;
  readonly skySh: Buffer;
  readonly prefilterTexture: Texture;
  readonly prefilterView: TextureView;
  readonly brdfLutTexture: Texture;
  readonly brdfLutView: TextureView;
  readonly sampler: Sampler;
  readonly intensityBuffer: Buffer;
}

/**
 * Project the fallback bundle into material Skylight bindings. Active IBL
 * views replace the three views; the linear-clamp sampler and the per-frame
 * intensity uniform always come from the fallback bundle.
 */
export function skylightBindGroupResources(
  fallback: SkylightFallback,
  views?: { readonly skySh: Buffer; readonly pref: TextureView; readonly brdf: TextureView },
): SkylightBindGroupResources {
  return {
    skySh: views?.skySh ?? fallback.skySh,
    irradianceSampler: fallback.sampler,
    prefilterView: views?.pref ?? fallback.prefilterView,
    prefilterSampler: fallback.sampler,
    brdfLutView: views?.brdf ?? fallback.brdfLutView,
    intensityBuffer: fallback.intensityBuffer,
  };
}

// ─── Pure merger: BindGroupEntry values (assembly site) ─────────────────────

/**
 * Append the 6 Skylight BindGroupEntry resources (binding 7..12) onto the
 * existing PBR material BindGroupEntry values (binding 0..6). The caller
 * passes the result to `device.createBindGroup` as part of the merged
 * material BG.
 *
 * The skylight argument may be the fallback identity bundle (rendered
 * with ambient=0) or the active IblPipelineCache output bundle. Same
 * call site, same layout shape -- charter P4 + F1 (AI users do not need
 * a `if (hasSkylight)` branch when writing demos).
 */
/** Engine-owned material transmission injection resources. */
export interface TransmissionBindGroupResources {
  readonly sampler: Sampler;
  readonly backdropView?: TextureView | null;
}

export interface WaterFluidBindGroupResources {
  readonly fields: TextureView;
  readonly descriptors: Buffer;
}

/** Renderer-owned sampled resources consumed by the single-layer medium. */
export interface SurfaceMediumBindGroupResources {
  readonly planarView: TextureView;
  readonly planarUniform: Buffer;
  readonly planarUniformOffset: number;
  readonly rawDepthSampler: Sampler;
  readonly rawDepthView: TextureView;
  readonly nearestLayerSampler: Sampler;
  readonly nearestLayerView: TextureView;
  readonly nearestDepthSampler: Sampler;
  readonly nearestDepthView: TextureView;
  readonly foamSimulation?: {
    readonly view: TextureView;
    readonly sampler: Sampler;
    readonly heightSampler: Sampler;
  };
}

/** Engine-owned texture injection resources derived from material parameters. */
export interface TextureInjectionResource {
  readonly slot: number;
  readonly sampler: Sampler;
  readonly view: TextureView;
}

// IBL and transmission injection starts are computed from the assembled list length on each push —
// no hardcoded binding literals.

export function assembleMaterialWithSkylightEntries(
  materialEntries: readonly BindGroupEntry[],
  skylight: SkylightBindGroupResources,
  transmission?: TransmissionBindGroupResources | null | undefined,
  textureInjections: readonly TextureInjectionResource[] = [],
  surfaceMedium?: SurfaceMediumBindGroupResources | undefined,
  fluidSimulation?: WaterFluidBindGroupResources | undefined,
): BindGroupEntry[] {
  // IBL injection start = end of the user-region. The user-region IS
  // `materialEntries` (UBO binding 0 + N sampler/texture pairs), so its length
  // is the injection start — was a hardcoded 7, now per-shader (a 4-texture
  // parallax material's user-region is 9 entries, so IBL lands at 9). This
  // mirrors the BGL-side `appendInjection(userRegion, 'ibl')` (D-1 / D-8),
  // which likewise reads `bgl.length`.
  const iblStart = materialEntries.length;
  const result = [...materialEntries, ...materialSkylightEntries(iblStart, skylight)];
  // A null transmission omits the unavailable backdrop slots. Otherwise the
  // existing Skylight resources fill unused slots without changing their ABI.
  // Physical injections below keep their fixed binding numbers in either case.
  const transmissionStart = result.length;
  if (transmission !== null)
    result.push(
      bgSamp(transmissionStart, transmission?.sampler ?? skylight.irradianceSampler),
      bgView(transmissionStart + 1, transmission?.backdropView ?? skylight.brdfLutView),
    );
  if (surfaceMedium !== undefined) {
    const surfaceStart = result.length;
    result.push(
      bgSamp(surfaceStart, surfaceMedium.rawDepthSampler),
      bgView(surfaceStart + 1, surfaceMedium.rawDepthView),
      bgSamp(surfaceStart + 2, surfaceMedium.nearestLayerSampler),
      bgView(surfaceStart + 3, surfaceMedium.nearestLayerView),
      bgSamp(surfaceStart + 4, surfaceMedium.nearestDepthSampler),
      bgView(surfaceStart + 5, surfaceMedium.nearestDepthView),
      bgView(surfaceStart + 6, surfaceMedium.planarView),
      bgBuf(
        surfaceStart + 7,
        surfaceMedium.planarUniform,
        surfaceMedium.planarUniformOffset,
        PLANAR_REFLECTION_UNIFORM_SIZE,
      ),
    );
    if (surfaceMedium.foamSimulation !== undefined) {
      result.push(
        bgSamp(surfaceStart + 8, surfaceMedium.foamSimulation.sampler),
        bgView(surfaceStart + 9, surfaceMedium.foamSimulation.view),
        bgSamp(surfaceStart + 10, surfaceMedium.foamSimulation.heightSampler),
      );
    }
  }
  if (fluidSimulation !== undefined)
    result.push(
      bgView(iblStart + 19, fluidSimulation.fields),
      bgBuf(iblStart + 20, fluidSimulation.descriptors),
    );
  // Standard physical maps occupy fixed bindings starting at STANDARD_PHYSICAL_BINDING_START.  The `slot` value
  // is the canonical index from STANDARD_PHYSICAL_TEXTURE_FIELDS; preserve
  // gaps for omitted authored maps instead of compacting this tail.
  for (let index = 0; index < textureInjections.length; index += 1) {
    const resource = textureInjections[index];
    if (resource === undefined) continue;
    const binding = STANDARD_PHYSICAL_BINDING_START + resource.slot * 2;
    result.push(bgSamp(binding, resource.sampler), bgView(binding + 1, resource.view));
  }
  return result;
}

function unwrapRhi<T>(result: Result<T, RhiError>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

// ─── Fallback constructor (createRenderer wires this into pipelineState) ────

/**
 * Constant white irradiance (E/pi) and prefiltered radiance, with a GGX BRDF
 * table. The per-frame uniform supplies solid Skylight tint/intensity, or zero
 * when Skylight is absent. Image-based IBL replaces the views after its bake.
 * The caller owns the returned resources and their existing retirement path.
 */
export function createSkylightFallback(
  device: SkylightDevice,
  queue: SkylightQueue,
): SkylightFallback {
  // BRDF lookup and the default PMREM use this linear-clamp sampler.
  // A per-draw reflection probe may replace the PMREM sampler.
  const sampler = unwrapRhi(device.createSampler(samplerDescriptor('skylight-fallback-sampler')));

  const createFallback = (descriptor: TexelFallbackDescriptor, texel: Uint16Array): Texture => {
    const texture = unwrapRhi(device.createTexture(descriptor));
    unwrapRhi(writeTexelFallback(queue, texture, descriptor, texel));
    return texture;
  };
  const white = new Uint16Array([0x3c00, 0x3c00, 0x3c00, 0x3c00]);
  const irradianceTexture = createFallback(
    texelFallbackDescriptor('skylight-fallback-irradiance-cube', 'rgba16float', 'cube'),
    white,
  );
  const prefilterTexture = createFallback(
    texelFallbackDescriptor('skylight-fallback-prefilter', 'rgba16float'),
    white,
  );
  const brdfSize = {
    width: DIRECT_DFG_LUT_SIZE,
    height: DIRECT_DFG_LUT_SIZE,
    depthOrArrayLayers: 1,
  };
  const brdfLutTexture = unwrapRhi(
    device.createTexture({
      ...texelFallbackDescriptor('skylight-fallback-brdf-lut', 'rg16float'),
      size: brdfSize,
    }),
  );
  unwrapRhi(
    queue.writeTexture(
      { texture: brdfLutTexture },
      directDfgLutBytes(FALLBACK_BYTES_PER_ROW, 'NdotV'),
      { offset: 0, bytesPerRow: FALLBACK_BYTES_PER_ROW, rowsPerImage: DIRECT_DFG_LUT_SIZE },
      brdfSize,
    ),
  );

  // The 1x1 cube serves background and custom cube fallback consumers.
  const view2d = (texture: Texture, label: string) =>
    unwrapRhi(device.createTextureView(texture, { label, dimension: '2d' }));
  const irradianceView = unwrapRhi(
    device.createTextureView(irradianceTexture, {
      label: 'skylight-fallback-irradiance-cube-view',
      dimension: 'cube',
      arrayLayerCount: 6,
    }),
  );
  const prefilterView = view2d(prefilterTexture, 'skylight-fallback-prefilter-view');
  const brdfLutView = view2d(brdfLutTexture, 'skylight-fallback-brdf-lut-view');

  const createUniform = (label: string, size: number, initial: Float32Array): Buffer => {
    const buf = unwrapRhi(
      device.createBuffer({
        label,
        size,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
      }),
    );
    const uploaded = queue.writeBuffer(buf, 0, initial);
    if (uploaded?.ok === false) throw uploaded.error;
    return buf;
  };
  // The environment payload retains probe diffuse color/rotation, an
  // independent constant diffuse-irradiance lane and the hemisphere ground lane.
  const intensityBuffer = createUniform(
    'skylight-fallback-intensity',
    SKYLIGHT_UNIFORM_BYTES,
    new Float32Array([0, 0, 0, 0, 0, 0, 0, 1]),
  );
  const skySh = createUniform('skylight-fallback-sh', SKY_SH_BYTES, constantSkySh([1, 1, 1]));
  return {
    irradianceTexture,
    irradianceView,
    skySh,
    prefilterTexture,
    prefilterView,
    brdfLutTexture,
    brdfLutView,
    sampler,
    intensityBuffer,
  };
}

function materialSkylightEntries(
  iblStart: number,
  skylight: SkylightBindGroupResources,
): BindGroupEntry[] {
  return [
    bgBuf(iblStart, skylight.skySh, undefined, SKY_SH_BYTES),
    bgSamp(iblStart + 1, skylight.irradianceSampler),
    bgView(iblStart + 2, skylight.prefilterView),
    bgSamp(iblStart + 3, skylight.prefilterSampler),
    bgView(iblStart + 4, skylight.brdfLutView),
    bgBuf(iblStart + 5, skylight.intensityBuffer),
  ];
}

export function assembleLitMaterialEntries(
  materialEntries: readonly BindGroupEntry[],
  skylight: SkylightBindGroupResources,
  userRegionBindingEnd: number,
): BindGroupEntry[] {
  return [...materialEntries, ...materialSkylightEntries(userRegionBindingEnd, skylight)];
}
