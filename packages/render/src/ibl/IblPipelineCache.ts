import { manifestShaderSource, SKY_SH_WGSL } from '@forgeax/engine-shader';
import { prepareSkyShProjection } from './sky-sh';
// IblPipelineCache.ts -- DeviceScope-generation cache for IBL precompute.
//
// Plan-strategy D-1/D-7: cache for 4 GPU passes (equirect->cube /
// irradiance / prefilter / BRDF LUT). M2 provides the cache skeleton;
// M3 (t18/t20) wires real shader math from ibl.wgsl.
//
// The cache is keyed by the renderer-owned DeviceScope generation. Raw device
// handles are inputs to pipeline creation, never cache or lifecycle owners.
//
// Public surface (M3):
//   - getOrCreateIblCache(scope): get or initialize the generation cache
//   - iblCacheSize(): introspection hook
//   - hasIblCache(scope): introspection hook
//   - publishIblProgramDeclarations(scope, programs): admit the generation's manifest rows
//   - createIblPipelines(scope, device, factory, modules): create 4 render pipelines
//   - runIblPrecompute(opts): execute 4 GPU precompute passes (M3 t20)
//
// M3 t20: pipeline slots are filled with real render pipelines loaded from
// ibl.wgsl, replacing the M2 stub undefined slots. The 4 GPU passes are
// executed in the standard order (equirect->cube -> Sky SH -> prefilter
// -> BRDF LUT), with counters set post-execution per AC-04/05/06.

// ─── RHI-owned handles ───────────────────────────────────────────────────────

import {
  createPmremAtlas,
  createPmremPipeline,
  PREFILTER_SIZE,
  pmremLevelCount,
  pmremViewport,
} from './pmrem';

export { PREFILTER_SIZE } from './pmrem';

import { mat4 } from '@forgeax/engine-math';
import {
  type BindGroup,
  type BindGroupEntry,
  type BindGroupLayout,
  type Buffer,
  err,
  ok,
  type RenderPipeline,
  type Result,
  type RhiCommandEncoder,
  type RhiDevice,
  RhiError,
  type RhiRenderPassEncoder,
  type Sampler,
  type ShaderModule,
  type Texture,
  type TextureFormat,
  type TextureView,
} from '@forgeax/engine-rhi';
import type { ManifestEntry } from '@forgeax/engine-types';
import type { DeviceScope } from '../device/device-scope';
import { tryResult, tryResultAsync } from '../gpu-resource';
import { createIblKernelCache, type IblKernelCache } from './kernel-cache';

export {
  createIblKernelCache,
  type IblKernelCache,
} from './kernel-cache';

import {
  bgBuf,
  bglBuf,
  bglSamp,
  bglTex,
  bgSamp,
  bgView,
  createFullscreenRenderPipeline,
} from '../assembly/bgl-helpers';
import { GPU_SHADER_STAGE_FRAGMENT, GPU_SHADER_STAGE_VERTEX } from '../gpu-stage';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT_AND_TEXTURE_BINDING,
} from '../gpu-texture-usage';

/**
 * Shader module factory (async, injected via configureGpuDevice).
 * Mirrors `MipmapShaderModuleFactory` from mipmap-generator.
 */
/**
 * IBL is assembled by the renderer's device owner, so it consumes the full
 * opaque RHI device rather than a structurally-compatible raw/shim split.
 * Keeping the owner as RhiDevice makes the backend boundary explicit: raw
 * GPU handles can only exist inside an RHI implementation or a test readback.
 */
type IblRhiOwner = RhiDevice;

export type IblShaderModuleFactory = (
  device: IblRhiOwner,
  desc: { code: string; label?: string },
) => Promise<Result<ShaderModule, RhiError>>;

interface IblPipelineSet {
  readonly equirectToCubePipeline: RenderPipeline;
  readonly skyShModule: ShaderModule;
  readonly prefilterPipeline: RenderPipeline;
  readonly brdfLutPipeline: RenderPipeline;
}

interface IblPipelineError {
  readonly code: 'ibl-pipeline-create-failed' | 'ibl-shader-module-missing';
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly stage: string; readonly rhiCode?: RhiError['code'] };
}

/**
 * Per-DeviceScope-generation IBL pipeline cache instance.
 *
 * M3.5 (round-2 t52): the 4 pipeline slots are mutable so createIblPipelines
 * can fill them after construction. Completed output textures and views are
 * returned to source residency; this cache never selects a scene image.
 */
export interface IblPipelineCache {
  /** Reusable generation-scoped kernel state; per-probe outputs stay elsewhere. */
  readonly probeKernel: IblKernelCache;
  programs?: IblProgramDeclarations;
  /** Color format shared by all precompute outputs for this device. */
  outputFormat?: TextureFormat;
  /** Equirectangular-to-cubemap pipeline. */
  equirectToCubePipeline?: RenderPipeline;
  /** Sky SH projection shader module. */
  skyShModule?: ShaderModule;
  /** Specular prefilter pipeline. */
  prefilterPipeline?: RenderPipeline;
  /** BRDF integration LUT pipeline. */
  brdfLutPipeline?: RenderPipeline;

  /** Face uniforms BGL (shared across equirect and prefilter). */
  faceUniformsBgl?: BindGroupLayout;
  /** group(1) BGL for the equirect-to-cube pass (texture_2d + sampler). */
  equirectGroup1Bgl?: BindGroupLayout;
  /** group(0) BGL for prefilter (face + prefilter uniforms). */
  prefilterGroup0Bgl?: BindGroupLayout;
  prefilterGroup1Bgl?: BindGroupLayout;

  /** Counter: times irradiance pass has executed. AC-04: == 1 after first cook. */
  irradianceBakeCount: number;
  /** Counter: times prefilter pass has executed. AC-05: == 1 after first cook. */
  prefilterBakeCount: number;
  /** Counter: times BRDF LUT pass has executed. AC-06: == 1 after first cook. */
  brdfLutBakeCount: number;
}

/**
 * Cache ownership follows the renderer's DeviceScope generation. A cache is
 * never recovered by looking up an opaque device handle, so every pipeline and
 * side texture is born under the same lifecycle owner as the rest of the
 * renderer resources.
 */
const scopeCaches: WeakMap<DeviceScope, IblPipelineCache> = new WeakMap();

/**
 * Get or create the current-generation IBL pipeline cache.
 */
export function getOrCreateIblCache(scope: DeviceScope): IblPipelineCache {
  const existing = scopeCaches.get(scope);
  if (existing !== undefined) return existing;

  const cache: IblPipelineCache = {
    probeKernel: createIblKernelCache(scope.generation),
    irradianceBakeCount: 0,
    prefilterBakeCount: 0,
    brdfLutBakeCount: 0,
  };
  scopeCaches.set(scope, cache);
  return cache;
}

/**
 * Check whether a DeviceScope generation has an active cache entry.
 */
export function hasIblCache(scope: DeviceScope): boolean {
  return scopeCaches.has(scope);
}

interface IblProgramDeclarations {
  readonly equirectToCube: ManifestEntry;
  readonly prefilter: ManifestEntry;
  readonly brdfLut: ManifestEntry;
  readonly probeBackground?: ManifestEntry;
}

function readIblProgramDeclarations(scope: DeviceScope): IblProgramDeclarations | undefined {
  for (let owner: DeviceScope | undefined = scope; owner?.isAlive(); owner = owner.parent) {
    const programs = scopeCaches.get(owner)?.programs;
    if (programs !== undefined) return programs;
  }
  return undefined;
}

export function getIblProbeBackgroundSource(scope: DeviceScope) {
  const entry = readIblProgramDeclarations(scope)?.probeBackground;
  return entry === undefined ? undefined : manifestShaderSource(entry);
}

/** Publish the generation's program rows; the first bake resolves the source. */
export function publishIblProgramDeclarations(
  scope: DeviceScope,
  programs: IblProgramDeclarations,
): void {
  getOrCreateIblCache(scope).programs = programs;
}

// ─── Standard cube vertices for cubemap face rendering ───────────────────────
// 36 vertices (6 faces * 2 triangles * 3 vertices), vec3<f32> format.
// Unit cube [-1, 1]^3 centered at origin.
export const CUBEMAP_FACE_VERTICES = new Float32Array([
  // +X face (+1, 0, 0)
  1.0, -1.0, -1.0, 1.0, -1.0, 1.0, 1.0, 1.0, 1.0, 1.0, -1.0, -1.0, 1.0, 1.0, 1.0, 1.0, 1.0, -1.0,
  // -X face (-1, 0, 0)
  -1.0, -1.0, 1.0, -1.0, -1.0, -1.0, -1.0, 1.0, -1.0, -1.0, -1.0, 1.0, -1.0, 1.0, -1.0, -1.0, 1.0,
  1.0,
  // +Y face (0, +1, 0)
  -1.0, 1.0, -1.0, -1.0, 1.0, 1.0, 1.0, 1.0, 1.0, -1.0, 1.0, -1.0, 1.0, 1.0, 1.0, 1.0, 1.0, -1.0,
  // -Y face (0, -1, 0)
  -1.0, -1.0, 1.0, -1.0, -1.0, -1.0, 1.0, -1.0, -1.0, -1.0, -1.0, 1.0, 1.0, -1.0, -1.0, 1.0, -1.0,
  1.0,
  // +Z face (0, 0, +1)
  -1.0, -1.0, 1.0, -1.0, 1.0, 1.0, 1.0, 1.0, 1.0, -1.0, -1.0, 1.0, 1.0, 1.0, 1.0, 1.0, -1.0, 1.0,
  // -Z face (0, 0, -1)
  1.0, -1.0, -1.0, 1.0, 1.0, -1.0, -1.0, 1.0, -1.0, 1.0, -1.0, -1.0, -1.0, 1.0, -1.0, -1.0, -1.0,
  -1.0,
]);

const CAPTURE_FACES: readonly (readonly [[number, number, number], [number, number, number]])[] = [
  [
    [1, 0, 0],
    [0, -1, 0],
  ],
  [
    [-1, 0, 0],
    [0, -1, 0],
  ],
  [
    [0, 1, 0],
    [0, 0, 1],
  ],
  [
    [0, -1, 0],
    [0, 0, -1],
  ],
  [
    [0, 0, 1],
    [0, -1, 0],
  ],
  [
    [0, 0, -1],
    [0, -1, 0],
  ],
];

// 6 capture view-projection matrices (right-handed, from origin).
// Projection Y is negated for WebGPU top-left framebuffer origin.
// Target directions: +X, -X, +Y, -Y, +Z, -Z.
// Up vectors: -Y for X/Z faces, +Z for +Y, -Z for -Y.
export const CAPTURE_VIEW_PROJS = buildCaptureViewProjs();

function buildCaptureViewProjs(): Float32Array[] {
  const proj = mat4.perspectiveReverseZ(mat4.create(), Math.PI / 2, 1, 0.1, 10.0);
  proj[5] = -(proj[5] ?? 0);
  return CAPTURE_FACES.map(([t, u]) =>
    mat4.multiply(mat4.create(), proj, mat4.lookAt(mat4.create(), [0, 0, 0], t, u)),
  );
}

// ─── M3.5 t52: createIblPipelines (4 independent GPURenderPipelines) ─────────

// IBL output texture sizes (plan D-10 SSOT, mirrored in ibl-brdf-lut.wgsl).
const PREFILTER_MIP_LEVELS = pmremLevelCount(PREFILTER_SIZE);
const BRDF_LUT_SIZE = 256;

/** Face (mat4x4f) and prefilter (vec4f) uniforms each own one dynamic-offset-aligned slot. */
export const IBL_UNIFORM_SLOT_STRIDE = 256;
const FACE_UNIFORM_BYTES = 64;
const PREFILTER_UNIFORM_BYTES = 16;

export function prefilterSubpassIndex(mip: number, face: number): number {
  return mip * 6 + face;
}

function iblFaceUniformEntry(buffer: Buffer, face: number): BindGroupEntry {
  return bgBuf(0, buffer, face * IBL_UNIFORM_SLOT_STRIDE, FACE_UNIFORM_BYTES);
}

export function iblPrefilterGroup0Entries(
  prefilterUniforms: Buffer,
  mip: number,
  face: number,
): BindGroupEntry[] {
  return [
    bgBuf(
      1,
      prefilterUniforms,
      prefilterSubpassIndex(mip, face) * IBL_UNIFORM_SLOT_STRIDE,
      PREFILTER_UNIFORM_BYTES,
    ),
  ];
}

function retiredIblPreparation(): RhiError {
  return RhiError.unavailable(
    'IBL pipeline preparation keeps its live device scope',
    'discard retired preparation and retry on the current Renderer',
  );
}

/** Shader preparation may outlive its owner; revalidate before any device layout call. */
async function prepareIblShaderModules(
  scope: DeviceScope,
  device: IblRhiOwner,
  factory: IblShaderModuleFactory,
): Promise<
  Result<
    readonly [ShaderModule, ShaderModule, ShaderModule, ShaderModule],
    RhiError | IblPipelineError
  >
> {
  const programs = readIblProgramDeclarations(scope);
  // Structural fixtures supply a synthetic factory without a manifest.
  const fallbackCode = '@vertex fn vs() -> @builtin(position) vec4<f32> { return vec4<f32>(0.0); }';
  const descriptor = (entry: ManifestEntry | undefined, label: string) =>
    entry === undefined
      ? { code: fallbackCode, label }
      : manifestShaderSource(entry).descriptor(label);
  const results = await Promise.all([
    factory(device, descriptor(programs?.equirectToCube, 'ibl-equirect-to-cube')),
    factory(device, { code: SKY_SH_WGSL, label: 'sky-sh' }),
    factory(device, descriptor(programs?.prefilter, 'ibl-prefilter')),
    factory(device, descriptor(programs?.brdfLut, 'ibl-brdf-lut')),
  ]);
  if (!scope.isAlive()) return err(retiredIblPreparation());
  for (const res of results) if (!res.ok) return res;
  return ok(
    results.map((res) => res.unwrap()) as [ShaderModule, ShaderModule, ShaderModule, ShaderModule],
  );
}

/**
 * Create 4 independent GPURenderPipelines + their shared / per-pass bind
 * group layouts. Pipeline slots are stored on the per-device cache and
 * survive across calls (D-1 startup-once cook).
 *
 * D-9: faceUniforms BGL (@group(0) for equirect/irradiance/prefilter) is
 * a single instance reused across 3 pipelines (binary-compatible).
 * group(1) is per-pipeline: texture_2d for equirect, texture_cube for
 * irradiance + prefilter, none for brdf-lut.
 */
export async function createIblPipelines(
  scope: DeviceScope,
  device: IblRhiOwner,
  factory: IblShaderModuleFactory,
  cubeOutputFormat: TextureFormat = 'rgba16float',
): Promise<Result<IblPipelineSet, RhiError | IblPipelineError>> {
  if (!scope.isAlive()) return err(retiredIblPreparation());
  const cache = getOrCreateIblCache(scope);
  if (
    cache.equirectToCubePipeline !== undefined &&
    cache.skyShModule !== undefined &&
    cache.prefilterPipeline !== undefined &&
    cache.brdfLutPipeline !== undefined
  ) {
    return ok({
      equirectToCubePipeline: cache.equirectToCubePipeline,
      skyShModule: cache.skyShModule,
      prefilterPipeline: cache.prefilterPipeline,
      brdfLutPipeline: cache.brdfLutPipeline,
    });
  }
  cache.outputFormat = cubeOutputFormat;

  const modules = await prepareIblShaderModules(scope, device, factory);
  if (!modules.ok) return modules;
  const [mEq, mIr, mPr, mBr] = modules.value;

  return tryResult<IblPipelineSet, RhiError>((u) => {
    const faceBgl = u(
      device.createBindGroupLayout({
        label: 'ibl-face-uniforms-bgl',
        entries: [bglBuf(0, GPU_SHADER_STAGE_VERTEX)],
      }),
    );
    cache.faceUniformsBgl = faceBgl;
    const equirectGroup1 = u(
      device.createBindGroupLayout({
        label: 'ibl-equirect-group1-bgl',
        entries: [bglTex(0, GPU_SHADER_STAGE_FRAGMENT), bglSamp(1, GPU_SHADER_STAGE_FRAGMENT)],
      }),
    );
    cache.equirectGroup1Bgl = equirectGroup1;
    const equirectLayout = u(
      device.createPipelineLayout({
        label: 'ibl-equirect-pipeline-layout',
        bindGroupLayouts: [faceBgl, equirectGroup1],
      }),
    );
    const brdfLutLayout = u(
      device.createPipelineLayout({ label: 'ibl-brdf-lut-pipeline-layout', bindGroupLayouts: [] }),
    );
    const equirectToCubePipeline = u(
      device.createRenderPipeline({
        label: 'ibl-equirect-to-cube-pipeline',
        layout: equirectLayout,
        vertex: {
          module: mEq,
          entryPoint: 'cubemap_vs',
          buffers: [
            {
              arrayStride: 12,
              attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
            },
          ],
        },
        fragment: {
          module: mEq,
          entryPoint: 'equirectToCube_fs',
          targets: [{ format: cubeOutputFormat }],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
      }),
    );
    cache.equirectToCubePipeline = equirectToCubePipeline;
    cache.skyShModule = mIr;
    const pmrem = u(createPmremPipeline(device, mPr, cubeOutputFormat));
    cache.prefilterPipeline = pmrem.pipeline;
    cache.prefilterGroup0Bgl = pmrem.parametersLayout;
    cache.prefilterGroup1Bgl = pmrem.inputLayout;
    const brdfLutPipeline = u(
      createFullscreenRenderPipeline(device, {
        label: 'ibl-brdf-lut-pipeline',
        layout: brdfLutLayout,
        module: mBr,
        vertexEntry: 'fullscreen_vs',
        fragmentEntry: 'brdfLutBake_fs',
        targets: [{ format: cubeOutputFormat }],
      }),
    );
    cache.brdfLutPipeline = brdfLutPipeline;
    return {
      equirectToCubePipeline,
      skyShModule: mIr,
      prefilterPipeline: pmrem.pipeline,
      brdfLutPipeline,
    };
  });
}

function beginIblColorPass(
  encoder: RhiCommandEncoder,
  label: string,
  view: TextureView,
  loadOp: 'clear' | 'load' = 'clear',
): RhiRenderPassEncoder {
  return encoder.beginRenderPass({
    label,
    colorAttachments: [{ view, clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp, storeOp: 'store' }],
  });
}

// ─── M3.5 t53: runIblPrecompute (4-pass dispatch + queue.submit) ─────────────

/**
 * Options consumed by runIblPrecompute. The caller (the internal
 * GpuResidencyCache equirect-to-cubemap projection) provides the equirect input
 * + cubemap target GPU resources; the face-uniform / prefilter-uniform buffers
 * come from the t55 helpers.
 */
export interface RunIblPrecomputeOptions {
  /** Candidate resources and cancellation belong to this scope. */
  readonly scope: DeviceScope;
  /** Device-wide pipelines remain shared when a source owns a child scope. */
  readonly pipelineScope?: DeviceScope;
  readonly device: IblRhiOwner;
  readonly equirectView?: TextureView;
  readonly cubeView: TextureView;
  readonly cubeFaceViews: ReadonlyArray<TextureView>;
  readonly faceUniformsBuffer: Buffer;
  readonly prefilterUniformsBuffer: Buffer;
  readonly cubeVertexBuffer: Buffer;
}

export interface IblPrecomputeOutput {
  skySh: Buffer;
  prefilterTexture: Texture;
  prefilterView: TextureView;
  prefilterLevelCount: number;
  brdfLutTexture: Texture;
  brdfLutView: TextureView;
}

interface IblPrecomputeError {
  readonly code: 'ibl-precompute-not-dispatched';
  readonly expected: string;
  readonly hint: string;
  readonly detail?: { readonly stage: string; readonly rhiCode?: RhiError['code'] };
}

function yieldToRenderOpportunity(): Promise<void> {
  return new Promise((resolve) => {
    const requestFrame = globalThis.requestAnimationFrame;
    if (typeof requestFrame !== 'function') {
      globalThis.setTimeout(resolve, 0);
      return;
    }

    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) globalThis.clearTimeout(timeout);
      resolve();
    };
    timeout = globalThis.setTimeout(finish, 50);
    try {
      requestFrame.call(globalThis, finish);
    } catch {
      // DedicatedWorkerGlobalScope can expose requestAnimationFrame while its
      // implementation rejects calls. Preserve the event-loop yield there.
      if (timeout !== undefined) globalThis.clearTimeout(timeout);
      timeout = globalThis.setTimeout(finish, 0);
    }
  });
}

/**
 * Execute the 4 IBL precompute passes (equirect-to-cube / Sky SH /
 * prefilter / brdf-lut) as ordered, stage-bounded submissions. Outputs stay
 * candidate-local until the final queue completion fence and generation check
 * pass. Each existing bounded stage retains its submission on the ordered queue.
 *
 * Counter invariant (AC-20, plan D-7 / N-3): the
 * `irradiance/prefilter/brdfLut BakeCount` counters are incremented
 * AFTER queue.submit returns. If submit throws or returns Result.err, the
 * counters stay at 0 -- this is the prime safety guard against the
 * round-1 "counter += 1 as dispatch proxy" anti-pattern.
 *
 * Returns Result.err with code='ibl-precompute-not-dispatched' when the
 * underlying device lacks queue.submit or one of the 4 pipelines was not
 * created (createIblPipelines must run first).
 */
function hasIblPrecomputePipelines(cache: IblPipelineCache): boolean {
  return (
    cache.equirectToCubePipeline !== undefined &&
    cache.skyShModule !== undefined &&
    cache.prefilterPipeline !== undefined &&
    cache.brdfLutPipeline !== undefined
  );
}

export async function runIblPrecompute(
  opts: RunIblPrecomputeOptions,
): Promise<Result<IblPrecomputeOutput, IblPrecomputeError>> {
  const { device, scope } = opts;
  if (!scope.isAlive()) return err(badAlloc('device-scope-generation'));
  const cache = getOrCreateIblCache(opts.pipelineScope ?? scope);
  const outputFormat = cache.outputFormat ?? 'rgba16float';
  const generation = scope.generation;

  if (!hasIblPrecomputePipelines(cache)) {
    return err({
      code: 'ibl-precompute-not-dispatched',
      expected: 'IBL programs created via createIblPipelines',
      hint: 'check IblPipelineCache.createIblPipelines was called before runIblPrecompute; counters must not increment before queue.submit',
      detail: { stage: 'pipeline-cache' },
    });
  }
  const {
    faceUniformsBgl,
    equirectGroup1Bgl,
    prefilterGroup0Bgl,
    prefilterGroup1Bgl,
    equirectToCubePipeline: equirectPipeline,
    skyShModule,
    prefilterPipeline,
    brdfLutPipeline,
  } = cache;
  if (
    !faceUniformsBgl ||
    !equirectGroup1Bgl ||
    !prefilterGroup0Bgl ||
    !prefilterGroup1Bgl ||
    !equirectPipeline ||
    !skyShModule ||
    !prefilterPipeline ||
    !brdfLutPipeline
  )
    return err(badAlloc('ibl-cache-resources'));

  let scratchScope: DeviceScope | undefined;
  let needsRetirementFence = false;
  try {
    return await tryResultAsync<IblPrecomputeOutput, IblPrecomputeError>(async (u) => {
      const rhi = <V>(res: Result<V, RhiError>, stage: string): V =>
        res.ok ? res.value : u(err(badAlloc(stage, res.error)));
      const prefilter = rhi(
        createPmremAtlas(device, 'ibl-prefilter-atlas', PREFILTER_SIZE, outputFormat),
        'prefilter-atlas',
      );
      const prefilterTexture = adoptIblTexture(scope, device, prefilter.texture);
      const scratch = rhi(
        createPmremAtlas(device, 'ibl-prefilter-scratch', PREFILTER_SIZE, outputFormat),
        'prefilter-scratch',
      );
      scratchScope = scope.createChild('ibl-prefilter-scratch');
      adoptIblTexture(scratchScope, device, scratch.texture);

      const brdfLutTexture = adoptIblTexture(
        scope,
        device,
        rhi(
          device.createTexture({
            label: 'ibl-brdf-lut',
            size: { width: BRDF_LUT_SIZE, height: BRDF_LUT_SIZE, depthOrArrayLayers: 1 },
            mipLevelCount: 1,
            sampleCount: 1,
            dimension: '2d',
            format: outputFormat,
            usage:
              GPU_TEXTURE_USAGE_RENDER_ATTACHMENT_AND_TEXTURE_BINDING |
              GPU_TEXTURE_USAGE_COPY_DST |
              GPU_TEXTURE_USAGE_COPY_SRC,
            viewFormats: [],
            textureBindingViewDimension: undefined,
          }),
          'brdf-lut-texture',
        ),
      );
      const brdfLutView = rhi(
        device.createTextureView(brdfLutTexture, { label: 'ibl-brdf-lut-view', dimension: '2d' }),
        'brdf-lut-view',
      );
      // U=repeat because equirect wraps horizontally (atan2 seam at ±π); V=clamp at poles.
      const sampler: Sampler = rhi(
        device.createSampler({
          label: 'ibl-precompute-sampler',
          magFilter: 'linear',
          minFilter: 'linear',
          mipmapFilter: 'linear',
          addressModeU: 'repeat',
          addressModeV: 'clamp-to-edge',
          addressModeW: 'clamp-to-edge',
        }),
        'sampler',
      );
      let encoder: RhiCommandEncoder = rhi(
        device.createCommandEncoder({ label: 'ibl-precompute-encoder-equirect-to-cube' }),
        'encoder-equirect-to-cube',
      );

      const checkAlive = (stage: string) => {
        if (!scope.isAlive() || scope.generation !== generation)
          u(err(badAlloc(`${stage}-device-scope-generation`)));
      };
      const submitStage = async (stage: string, createNextEncoder: boolean) => {
        checkAlive(stage);
        const cmd = rhi(encoder.finish(), `${stage}-finish`);
        rhi(device.queue.submit([cmd]), `${stage}-submit`);
        needsRetirementFence = true;
        // Immutable face/mip uniform slots and same-queue order preserve every
        // dependency. Fence only the final submission before promoting outputs.
        if (!createNextEncoder) {
          try {
            await device.queue.onSubmittedWorkDone();
          } catch {
            u(err(badAlloc(`${stage}-fence`)));
          } finally {
            needsRetirementFence = false;
          }
        }
        checkAlive(stage);
        if (createNextEncoder) {
          encoder = rhi(
            device.createCommandEncoder({ label: `ibl-precompute-encoder-${stage}` }),
            `${stage}-next-encoder`,
          );
        }
      };
      const yieldBetweenBatches = async (stage: string) => {
        await yieldToRenderOpportunity();
        checkAlive(stage);
      };

      if (opts.equirectView !== undefined) {
        const equirectBg: BindGroup = rhi(
          device.createBindGroup({
            label: 'ibl-equirect-bg',
            layout: equirectGroup1Bgl,
            entries: [bgView(0, opts.equirectView), bgSamp(1, sampler)],
          }),
          'equirect-bg',
        );
        // (a) equirect-to-cube: 6 face draws.
        for (let face = 0; face < 6; face++) {
          const cubeFaceView = opts.cubeFaceViews[face];
          if (cubeFaceView === undefined) return u(err(badAlloc('cube-face-view')));
          const pass = beginIblColorPass(encoder, 'ibl-equirect-to-cube', cubeFaceView);
          const faceBg = rhi(
            device.createBindGroup({
              label: `ibl-face-bg-${face}`,
              layout: faceUniformsBgl,
              entries: [iblFaceUniformEntry(opts.faceUniformsBuffer, face)],
            }),
            'face-bg',
          );
          pass.setPipeline(equirectPipeline);
          pass.setBindGroup(0, faceBg);
          pass.setBindGroup(1, equirectBg);
          pass.setVertexBuffer(0, opts.cubeVertexBuffer);
          pass.draw(6, 1, face * 6, 0);
          pass.end();
        }
        await submitStage('equirect-to-cube', true);
        await yieldBetweenBatches('equirect-to-cube');
      }

      let skySh: Buffer;
      const projectionScope = scratchScope.createChild('sky-sh');
      try {
        const projection = prepareSkyShProjection(
          device,
          opts.pipelineScope ?? scope,
          scope,
          projectionScope,
          opts.cubeView,
          sampler,
          opts.equirectView === undefined,
          skyShModule,
        );
        projection.record(encoder);
        skySh = projection.coefficients;
      } catch (error) {
        return u(err(badAlloc('sky-sh', error instanceof RhiError ? error : undefined)));
      }

      // (b) PMREM prefilter: progressive GGX levels into the CubeUV atlas.
      const prefilterInputs = rhi(
        device.createBindGroup({
          label: 'ibl-prefilter-inputs',
          layout: prefilterGroup1Bgl,
          entries: [bgView(0, opts.cubeView), bgSamp(1, sampler), bgView(2, scratch.view)],
        }),
        'prefilter-inputs',
      );
      for (let level = 0; level < PREFILTER_MIP_LEVELS; level++) {
        for (let face = 0; face < 6; face++) {
          const viewport = pmremViewport(PREFILTER_SIZE, level, face);
          const pass = beginIblColorPass(
            encoder,
            'ibl-prefilter',
            prefilter.view,
            level === 0 && face === 0 ? 'clear' : 'load',
          );
          const group = rhi(
            device.createBindGroup({
              label: `ibl-prefilter-${level}-${face}`,
              layout: prefilterGroup0Bgl,
              entries: iblPrefilterGroup0Entries(opts.prefilterUniformsBuffer, level, face),
            }),
            'prefilter-uniforms',
          );
          pass.setPipeline(prefilterPipeline);
          pass.setBindGroup(0, group);
          pass.setBindGroup(1, prefilterInputs);
          pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
          pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
          pass.draw(3);
          pass.end();
          encoder.copyTextureToTexture(
            { texture: prefilterTexture, origin: [viewport.x, viewport.y, 0] },
            { texture: scratch.texture, origin: [viewport.x, viewport.y, 0] },
            { width: viewport.width, height: viewport.height, depthOrArrayLayers: 1 },
          );
          await submitStage(`prefilter-level-${level}-face-${face}`, true);
        }
        await yieldBetweenBatches(`prefilter-level-${level}`);
      }

      // (d) brdf-lut: fullscreen triangle.
      const brdfPass = beginIblColorPass(encoder, 'ibl-brdf-lut', brdfLutView);
      brdfPass.setPipeline(brdfLutPipeline);
      brdfPass.draw(3, 1, 0, 0);
      brdfPass.end();

      // The final stage is fenced before the candidate is promoted.
      await submitStage('brdf-lut', false);

      const promoted: IblPrecomputeOutput = {
        skySh,
        prefilterTexture,
        prefilterView: prefilter.view,
        prefilterLevelCount: PREFILTER_MIP_LEVELS,
        brdfLutTexture,
        brdfLutView,
      };
      // POST-SUBMIT counter increments (AC-20).
      cache.irradianceBakeCount += 1;
      cache.prefilterBakeCount += 1;
      cache.brdfLutBakeCount += 1;
      return promoted;
    });
  } finally {
    const activeScratch = scratchScope;
    if (activeScratch !== undefined) {
      if (needsRetirementFence && scope.isAlive()) {
        void device.queue.onSubmittedWorkDone().then(
          () => activeScratch.retire(),
          () => activeScratch.retire(),
        );
      } else {
        activeScratch.retire();
      }
    }
  }
}

function adoptIblTexture(scope: DeviceScope, device: IblRhiOwner, texture: Texture): Texture {
  scope._adopt('texture', texture, (value) => {
    device.destroyTexture(value);
  });
  return texture;
}

// Local helper -- structured error payload shared across allocation paths.
function badAlloc(stage: string, cause?: RhiError): IblPrecomputeError {
  return {
    code: 'ibl-precompute-not-dispatched',
    expected: `${stage} allocated successfully`,
    hint: `check the RHI Result for ${stage}; counters must not increment before queue.submit`,
    ...(cause === undefined ? {} : { detail: { stage, rhiCode: cause.code } }),
  };
}
