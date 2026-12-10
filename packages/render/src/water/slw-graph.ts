import {
  type BindingSetId,
  COLOR_DOMAIN_LINEAR_HDR,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphBufferHandle,
  type KernelGraphRasterEncoder,
  type KernelGraphTextureHandle,
  type KernelGraphTextureRef,
  type KernelPipelineTargets,
  type KernelRenderFeature,
  type KernelRenderFeatureStage,
  type KernelRenderGraphBuilderLike,
  type KernelSceneSource,
  type KernelStandardPipelineFrame,
  SCENE_SECONDARY_REACTIVITY_EXTRA_KEY,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import { SCENE_VELOCITY_RECONSTRUCTION_WGSL } from '@forgeax/engine-shader';
import { ok, type Result } from '@forgeax/engine-types';
import {
  buildWaterSlwDeferredGbufferShader,
  WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT,
  WATER_MATERIAL_FRAME_LAYOUT,
  type WaterSlwMotionOutputMode,
} from '../kernel/ecs-water-slw';
import {
  addWaterSlwCompositePass,
  createWaterSlwCompositeState,
  type WaterSlwCompositeEnvironment,
  type WaterSlwCompositeState,
} from './slw-composite';
import {
  addWaterTileClassificationPasses,
  createWaterTileClassifierState,
  type WaterTileClassifierOptions,
  type WaterTileClassifierState,
} from './slw-tiles';

export const WATER_SLW_KERNEL_FEATURE = 'kernel.water-slw';
/** Frozen Wave D secondary-reactivity extra key consumed by TSR/TAA. */
const WATER_SECONDARY_REACTIVITY_EXTRA_SLOT = 'secondary-reactivity';

export { WATER_SECONDARY_REACTIVITY_EXTRA_SLOT as WATER_SECONDARY_REACTIVITY_EXTRA_KEY };

const WATER_NO_WATER_COLOR_EXTRA_SLOT = 'water-no-water-color';

export { WATER_NO_WATER_COLOR_EXTRA_SLOT as WATER_NO_WATER_COLOR_EXTRA_KEY };

const WATER_OPAQUE_RAW_DEPTH_EXTRA_SLOT = 'water-opaque-raw-depth';

export { WATER_OPAQUE_RAW_DEPTH_EXTRA_SLOT as WATER_OPAQUE_RAW_DEPTH_EXTRA_KEY };

export interface WaterSlwDeferredGBuffer {
  readonly normal: KernelGraphTextureHandle;
  readonly material: KernelGraphTextureHandle;
  readonly compact: boolean;
}

export interface WaterSlwTemporalReactivity {
  readonly target: KernelGraphTextureHandle;
  readonly width: number;
  readonly height: number;
  readonly format: 'r8unorm';
}

export interface WaterSlwGraphTopology {
  readonly antialias?: string | undefined;
  readonly inlineSsr?: boolean | undefined;
  readonly ssrAdmitted?: boolean | undefined;
  readonly underwater?: boolean | undefined;
  readonly msaa?: boolean | undefined;
  /** When `false` (WebGL2), skips compute tile classification & indirect SSR, using fullscreen non-tiled SLW composite. */
  readonly supportsCompute?: boolean | undefined;
  /** Whether `r32float` color targets are renderable (when `false`, gates `water-no-water-raw-depth` away from `r32float`). */
  readonly r32floatRenderable?: boolean | undefined;
  /** Whether `rgba16float` color targets are renderable when `r32floatRenderable` is `false`. */
  readonly rgba16floatRenderable?: boolean | undefined;
}

export interface WaterSlwGraphState {
  readonly tiles: WaterTileClassifierState;
  readonly composite: WaterSlwCompositeState;
  ensureOpaqueMotionShader(): Result<ShaderProgramId, KernelError>;
  ensureTransmissionReactivityShader(): Result<ShaderProgramId, KernelError>;
  ensureDepthReactivityShader(): Result<ShaderProgramId, KernelError>;
  ensureRawDepthCopyShader(
    msaa: boolean,
    format?: GPUTextureFormat,
  ): Result<ShaderProgramId, KernelError>;
  trimRetired(): void;
  dispose(): void;
}

const OPAQUE_MOTION_WGSL = `${SCENE_VELOCITY_RECONSTRUCTION_WGSL}
struct WaterReactivityVertex { @builtin(position) position: vec4f };
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> WaterReactivityVertex {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return WaterReactivityVertex(vec4f(uv * 2.0 - 1.0, 0.0, 1.0));
}
@group(0) @binding(0) var opaqueVelocity: texture_2d<u32>;
@fragment fn fs_main(in: WaterReactivityVertex) -> @location(0) f32 {
  let motion = textureLoad(opaqueVelocity, vec2i(in.position.xy), 0).r;
  if (motion == 0u) { return 0.0; }
  if (motion == SCENE_VELOCITY_INVALID_MOTION) { return 1.0; }
  let pixels = decodeSceneVelocity(motion) * vec2f(textureDimensions(opaqueVelocity));
  // A subpixel source displacement changes transmitted radiance while the
  // frontmost Water surface keeps its own geometry motion.
  return smoothstep(0.0625, 0.5, length(pixels));
}
`;

const TRANSMISSION_REACTIVITY_WGSL = `
struct WaterReactivityVertex { @builtin(position) position: vec4f };
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> WaterReactivityVertex {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return WaterReactivityVertex(vec4f(uv * 2.0 - 1.0, 0.0, 1.0));
}
@group(0) @binding(0) var opaqueMotion: texture_2d<f32>;
@group(0) @binding(1) var waterSceneDepth: texture_depth_2d;
@group(0) @binding(2) var opaqueRawDepth: texture_2d<f32>;
@fragment fn fs_main(in: WaterReactivityVertex) -> @location(0) f32 {
  let pixel = vec2i(in.position.xy);
  let motion = textureLoad(opaqueMotion, pixel, 0).r;
  if (motion <= 0.0) { return 0.0; }
  let waterDepth = textureLoad(waterSceneDepth, pixel, 0);
  let opaqueDepth = textureLoad(opaqueRawDepth, pixel, 0).r;
  return select(0.0, motion, waterDepth > opaqueDepth);
}
`;

const WATER_DEPTH_REACTIVITY_WGSL = `
struct WaterReactivityVertex { @builtin(position) position: vec4f };
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> WaterReactivityVertex {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return WaterReactivityVertex(vec4f(uv * 2.0 - 1.0, 0.0, 1.0));
}
@group(0) @binding(0) var waterSceneDepth: texture_depth_2d;
@group(0) @binding(1) var opaqueRawDepth: texture_2d<f32>;
@fragment fn fs_main(in: WaterReactivityVertex) -> @location(0) f32 {
  let pixel = vec2i(in.position.xy);
  let waterDepth = textureLoad(waterSceneDepth, pixel, 0);
  let opaqueDepth = textureLoad(opaqueRawDepth, pixel, 0).r;
  return select(0.0, 1.0, waterDepth > opaqueDepth);
}
`;

function rawDepthCopyWgsl(msaa: boolean): string {
  const texType = msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  return `
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
@group(0) @binding(0) var srcDepth: ${texType};
@fragment fn fs_main(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  return vec4f(textureLoad(srcDepth, vec2i(pos.xy), 0), 0.0, 0.0, 1.0);
}
`;
}

export const WATER_SLW_POST_PROCESS_PROGRAMS = Object.freeze([
  { name: 'forgeax.water-opaque-motion', source: OPAQUE_MOTION_WGSL },
  { name: 'forgeax.water-transmission-reactivity', source: TRANSMISSION_REACTIVITY_WGSL },
]);

/** Creates persistent zero-allocation UE5 Single-Layer Water graph state on `render-kernel`. */
export function createWaterSlwGraphState(
  assets: KernelAssetApi,
  options: WaterTileClassifierOptions = {},
): WaterSlwGraphState {
  const tiles = createWaterTileClassifierState(assets, options);
  const composite = createWaterSlwCompositeState(assets);
  let opaqueMotionShader: ShaderProgramId | undefined;
  let reactivityShader: ShaderProgramId | undefined;
  let depthReactivityShader: ShaderProgramId | undefined;
  const rawDepthShaders = new Map<string, ShaderProgramId>();

  function ensureOpaqueMotionShader(): Result<ShaderProgramId, KernelError> {
    if (opaqueMotionShader !== undefined) return ok(opaqueMotionShader);
    const reg = assets.registerShaderProgram({
      code: OPAQUE_MOTION_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['r8unorm'],
      label: 'forgeax.water-opaque-motion',
    });
    if (!reg.ok) return reg;
    opaqueMotionShader = reg.value;
    return ok(opaqueMotionShader);
  }

  function ensureTransmissionReactivityShader(): Result<ShaderProgramId, KernelError> {
    if (reactivityShader !== undefined) return ok(reactivityShader);
    const reg = assets.registerShaderProgram({
      code: TRANSMISSION_REACTIVITY_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['r8unorm'],
      label: 'forgeax.water-transmission-reactivity',
    });
    if (!reg.ok) return reg;
    reactivityShader = reg.value;
    return ok(reactivityShader);
  }

  function ensureDepthReactivityShader(): Result<ShaderProgramId, KernelError> {
    if (depthReactivityShader !== undefined) return ok(depthReactivityShader);
    const reg = assets.registerShaderProgram({
      code: WATER_DEPTH_REACTIVITY_WGSL,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['r8unorm'],
      label: 'forgeax.water-depth-reactivity',
    });
    if (!reg.ok) return reg;
    depthReactivityShader = reg.value;
    return ok(depthReactivityShader);
  }

  function ensureRawDepthCopyShader(
    msaa: boolean,
    format: GPUTextureFormat = 'r32float',
  ): Result<ShaderProgramId, KernelError> {
    const key = `${msaa ? 'msaa' : '1x'}:${format}`;
    const cached = rawDepthShaders.get(key);
    if (cached !== undefined) return ok(cached);
    const reg = assets.registerShaderProgram({
      code: rawDepthCopyWgsl(msaa),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [format],
      label: msaa
        ? `water-no-water-raw-depth.msaa.${format}`
        : `water-no-water-raw-depth.${format}`,
    });
    if (!reg.ok) return reg;
    rawDepthShaders.set(key, reg.value);
    return ok(reg.value);
  }

  function trimRetired(): void {
    tiles.trimRetired();
  }

  function dispose(): void {
    tiles.dispose();
    composite.dispose();
    if (opaqueMotionShader !== undefined) {
      assets.destroyShaderProgram(opaqueMotionShader);
      opaqueMotionShader = undefined;
    }
    if (reactivityShader !== undefined) {
      assets.destroyShaderProgram(reactivityShader);
      reactivityShader = undefined;
    }
    if (depthReactivityShader !== undefined) {
      assets.destroyShaderProgram(depthReactivityShader);
      depthReactivityShader = undefined;
    }
    for (const sid of rawDepthShaders.values()) {
      assets.destroyShaderProgram(sid);
    }
    rawDepthShaders.clear();
  }

  return {
    tiles,
    composite,
    ensureOpaqueMotionShader,
    ensureTransmissionReactivityShader,
    ensureDepthReactivityShader,
    ensureRawDepthCopyShader,
    trimRetired,
    dispose,
  };
}

interface WaterSlwGraphBaseInputs<Frame> {
  readonly graph: KernelRenderGraphBuilderLike<Frame>;
  readonly state: WaterSlwGraphState;
  readonly topology: WaterSlwGraphTopology;
  readonly color: KernelGraphTextureHandle;
  readonly colorFormat: GPUTextureFormat;
  /** Nearest opaque sample supplies refraction; color keeps the average display resolve. */
  readonly refractionColor?: KernelGraphTextureHandle | undefined;
  readonly opaqueRawDepth?: KernelGraphTextureHandle | undefined;
  readonly depth: KernelGraphTextureHandle;
  readonly opaqueTemporal?: KernelGraphTextureHandle | undefined;
  readonly sceneVelocity?: KernelGraphTextureHandle | undefined;
  readonly sceneVelocityFormat?: GPUTextureFormat | undefined;
  readonly environment?: WaterSlwCompositeEnvironment | undefined;
  readonly view: KernelGraphBufferHandle;
  readonly hzb?: KernelGraphTextureRef | undefined;
  readonly extraReads?: readonly KernelGraphTextureRef[] | undefined;
  readonly extraBufferReads?: readonly KernelGraphBufferHandle[] | undefined;
  readonly width: number;
  readonly height: number;
  readonly foamSimulation:
    | { readonly kind: 'no-simulation' }
    | { readonly kind: 'produced'; readonly target: KernelGraphTextureHandle };
  readonly beforeSceneColorCopy?: (() => Result<void, KernelError>) | undefined;
  readonly encodeWaterSurface?:
    | ((pass: KernelGraphRasterEncoder, frame: Frame) => void)
    | undefined;
  readonly addDeferredSsrTrace?: (
    tiles: Readonly<{
      readonly tileList: KernelGraphBufferHandle;
      readonly indirect: KernelGraphBufferHandle;
    }>,
    noWaterColor: KernelGraphTextureHandle,
    opaqueRawDepth: KernelGraphTextureHandle,
  ) => Result<KernelGraphTextureRef | undefined, KernelError>;
  /** Optional pipeline target carrier receiving `water-no-water-color`, `water-opaque-raw-depth`, and `secondary-reactivity`. */
  readonly targets?: KernelPipelineTargets | undefined;
  readonly when?: ((frame: Frame) => boolean) | undefined;
}

/** SingleLayerWater writes directly on Forward or into Deferred GBuffer A/B. */
export type WaterSlwGraphInputs<Frame = unknown> = WaterSlwGraphBaseInputs<Frame> &
  (
    | { readonly forward: true; readonly gbuffer?: undefined }
    | { readonly forward?: false; readonly gbuffer: WaterSlwDeferredGBuffer }
  );

/** Graph identities are immutable; physical generation and completion belong to FrameReceipt. */
export interface WaterSlwGraphResources {
  readonly noWaterColor: KernelGraphTextureHandle;
  readonly opaqueRawDepth: KernelGraphTextureHandle;
  readonly depth: KernelGraphTextureHandle;
  readonly foamSimulation: KernelGraphTextureHandle;
  readonly reflection?: KernelGraphTextureRef | undefined;
  readonly tileList?: KernelGraphBufferHandle | undefined;
  readonly tileIndirect?: KernelGraphBufferHandle | undefined;
  readonly transmissionReactivity?: WaterSlwTemporalReactivity | undefined;
}

function resolveWaterFoamSimulationTarget<Frame>(
  graph: KernelRenderGraphBuilderLike<Frame>,
  foamInput: WaterSlwGraphBaseInputs<Frame>['foamSimulation'],
): Result<KernelGraphTextureHandle, KernelError> {
  if (foamInput.kind === 'produced') return ok(foamInput.target);
  const target = graph.createTexture('water-foam-simulation', {
    format: 'rgba16float',
    width: 1,
    height: 1,
  });
  if (!target.ok) return target;
  const init = graph.addRasterPass('water-foam-no-simulation-initialize', {
    colorAttachments: [
      {
        target: target.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    encode: () => {},
  });
  if (!init.ok) return init;
  return ok(target.value);
}

function resolveWaterRawDepthFormat<Frame>(input: WaterSlwGraphInputs<Frame>): GPUTextureFormat {
  if (input.topology.r32floatRenderable === false) {
    return input.topology.rgba16floatRenderable === false ? 'rgba8unorm' : 'rgba16float';
  }
  if (input.topology.r32floatRenderable === undefined && input.colorFormat === 'rgba8unorm') {
    return 'rgba8unorm';
  }
  return 'r32float';
}

function resolveWaterOpaqueRawDepth<Frame>(
  input: WaterSlwGraphInputs<Frame>,
): Result<KernelGraphTextureHandle, KernelError> {
  if (input.opaqueRawDepth !== undefined) return ok(input.opaqueRawDepth);
  const rawDepthFormat = resolveWaterRawDepthFormat(input);
  const rawDepth = input.graph.createTexture('water-no-water-raw-depth', {
    format: rawDepthFormat,
    width: input.width,
    height: input.height,
  });
  if (!rawDepth.ok) return rawDepth;
  const shaderRes = input.state.ensureRawDepthCopyShader(
    input.topology.msaa === true,
    rawDepthFormat,
  );
  if (!shaderRes.ok) return shaderRes;
  const shaderId = shaderRes.value;
  let bgId: BindingSetId = 0 as BindingSetId;
  const pass = input.graph.addRasterPass('water-no-water-raw-depth', {
    ...(input.when === undefined ? {} : { when: input.when }),
    reads: [input.depth],
    colorAttachments: [
      {
        target: rawDepth.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, input.depth);
      bgId = b.finish();
    },
    encode: (enc) => {
      enc.drawFullscreen(shaderId, bgId);
    },
  });
  if (!pass.ok) return pass;
  return ok(rawDepth.value);
}

function needsWaterTemporalReactivity(antialias: string | undefined): boolean {
  return antialias === 'taa' || antialias === 'tsr';
}

function publishWaterSlwTargetExtras(
  targets: KernelPipelineTargets | undefined,
  noWaterColor: KernelGraphTextureHandle,
  opaqueRawDepth: KernelGraphTextureHandle,
  reactivity: WaterSlwTemporalReactivity | undefined,
): void {
  if (targets?.setExtra === undefined) return;
  targets.setExtra(WATER_NO_WATER_COLOR_EXTRA_SLOT, noWaterColor);
  targets.setExtra(WATER_OPAQUE_RAW_DEPTH_EXTRA_SLOT, opaqueRawDepth);
  if (reactivity !== undefined) {
    targets.setExtra(WATER_SECONDARY_REACTIVITY_EXTRA_SLOT, reactivity.target);
    targets.setExtra(SCENE_SECONDARY_REACTIVITY_EXTRA_KEY, reactivity.target);
  }
}

function addForwardWaterOpaqueMotion<Frame>(
  input: WaterSlwGraphInputs<Frame>,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  if (
    !needsWaterTemporalReactivity(input.topology.antialias) ||
    input.sceneVelocity === undefined ||
    (input.sceneVelocityFormat ?? 'r32uint') !== 'r32uint'
  ) {
    return ok(undefined);
  }
  const output = input.graph.createTexture('water-opaque-motion', {
    format: 'r8unorm',
    width: input.width,
    height: input.height,
  });
  if (!output.ok) return output;
  const shaderRes = input.state.ensureOpaqueMotionShader();
  if (!shaderRes.ok) return shaderRes;
  const shaderId = shaderRes.value;
  const sceneVelocity = input.sceneVelocity;
  let bgId: BindingSetId = 0 as BindingSetId;
  const pass = input.graph.addRasterPass('water-opaque-motion', {
    ...(input.when === undefined ? {} : { when: input.when }),
    reads: [sceneVelocity],
    colorAttachments: [
      {
        target: output.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, sceneVelocity);
      bgId = b.finish();
    },
    encode: (enc) => {
      enc.drawFullscreen(shaderId, bgId);
    },
  });
  return pass.ok ? ok(output.value) : pass;
}

function addForwardWaterTransmissionReactivity<Frame>(
  input: WaterSlwGraphInputs<Frame>,
  opaqueMotion: KernelGraphTextureHandle | undefined,
  opaqueRawDepth: KernelGraphTextureHandle,
): Result<WaterSlwTemporalReactivity | undefined, KernelError> {
  if (opaqueMotion === undefined) return ok(undefined);
  const output = input.graph.createTexture('water-transmission-reactivity', {
    format: 'r8unorm',
    width: input.width,
    height: input.height,
  });
  if (!output.ok) return output;
  const shaderRes = input.state.ensureTransmissionReactivityShader();
  if (!shaderRes.ok) return shaderRes;
  const shaderId = shaderRes.value;
  let bgId: BindingSetId = 0 as BindingSetId;
  const pass = input.graph.addRasterPass('water-transmission-reactivity', {
    ...(input.when === undefined ? {} : { when: input.when }),
    reads: [opaqueMotion, input.depth, opaqueRawDepth],
    colorAttachments: [
      {
        target: output.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, opaqueMotion);
      res.bindTexture(b, 1, input.depth);
      res.bindTexture(b, 2, opaqueRawDepth);
      bgId = b.finish();
    },
    encode: (enc) => {
      enc.drawFullscreen(shaderId, bgId);
    },
  });
  return pass.ok
    ? ok({ target: output.value, width: input.width, height: input.height, format: 'r8unorm' })
    : pass;
}

function addWaterDepthTransmissionReactivity<Frame>(
  input: WaterSlwGraphInputs<Frame>,
  opaqueRawDepth: KernelGraphTextureHandle,
): Result<WaterSlwTemporalReactivity | undefined, KernelError> {
  if (!needsWaterTemporalReactivity(input.topology.antialias)) return ok(undefined);
  const output = input.graph.createTexture('water-transmission-reactivity', {
    format: 'r8unorm',
    width: input.width,
    height: input.height,
  });
  if (!output.ok) return output;
  const shaderRes = input.state.ensureDepthReactivityShader();
  if (!shaderRes.ok) return shaderRes;
  const shaderId = shaderRes.value;
  let bgId: BindingSetId = 0 as BindingSetId;
  const pass = input.graph.addRasterPass('water-transmission-reactivity', {
    ...(input.when === undefined ? {} : { when: input.when }),
    reads: [input.depth, opaqueRawDepth],
    colorAttachments: [
      {
        target: output.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearColor: [0, 0, 0, 1],
      },
    ],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, input.depth);
      res.bindTexture(b, 1, opaqueRawDepth);
      bgId = b.finish();
    },
    encode: (enc) => {
      enc.drawFullscreen(shaderId, bgId);
    },
  });
  return pass.ok
    ? ok({ target: output.value, width: input.width, height: input.height, format: 'r8unorm' })
    : pass;
}

function addDeferredWaterSlwTileAndSsrPasses<Frame>(
  input: WaterSlwGraphInputs<Frame> & {
    readonly forward?: false;
    readonly gbuffer: WaterSlwDeferredGBuffer;
  },
  noWaterColor: KernelGraphTextureHandle,
  opaqueRawDepth: KernelGraphTextureHandle,
  useCompute: boolean,
): Result<
  {
    readonly tileHandles?: Readonly<{
      readonly tileList: KernelGraphBufferHandle;
      readonly indirect: KernelGraphBufferHandle;
    }>;
    readonly reflection?: KernelGraphTextureRef;
  },
  KernelError
> {
  if (!useCompute) return ok({});
  const { graph, width, height, gbuffer } = input;
  const tilesRes = addWaterTileClassificationPasses(graph, {
    state: input.state.tiles,
    width,
    height,
    compact: gbuffer.compact,
    gbufferSource: gbuffer.compact ? gbuffer.material : gbuffer.normal,
    supportsCompute: true,
    when: input.when,
  });
  if (!tilesRes.ok) return tilesRes;
  const tileHandles = { tileList: tilesRes.value.tileList, indirect: tilesRes.value.indirect };

  const reflectionRes =
    input.topology.ssrAdmitted === true && input.addDeferredSsrTrace !== undefined
      ? input.addDeferredSsrTrace(tileHandles, noWaterColor, opaqueRawDepth)
      : ok(undefined);
  if (!reflectionRes.ok) return reflectionRes;
  return ok({
    tileHandles,
    ...(reflectionRes.value === undefined ? {} : { reflection: reflectionRes.value }),
  });
}

function addDeferredWaterSlwPassesInternal<Frame>(
  input: WaterSlwGraphInputs<Frame> & {
    readonly forward?: false;
    readonly gbuffer: WaterSlwDeferredGBuffer;
  },
  noWaterColor: KernelGraphTextureHandle,
  opaqueRawDepth: KernelGraphTextureHandle,
  foamSimulation: KernelGraphTextureHandle,
  baseReads: readonly KernelGraphTextureRef[],
): Result<WaterSlwGraphResources, KernelError> {
  const { graph, color, colorFormat, depth, gbuffer } = input;
  const opaqueMotionRes = addForwardWaterOpaqueMotion(input);
  if (!opaqueMotionRes.ok) return opaqueMotionRes;

  const motion = input.sceneVelocity ?? input.opaqueTemporal;
  const deferredColorAttachments = [
    { target: color, loadOp: 'load' as const, storeOp: 'store' as const },
    { target: gbuffer.normal, loadOp: 'load' as const, storeOp: 'store' as const },
    { target: gbuffer.material, loadOp: 'load' as const, storeOp: 'store' as const },
    ...(motion === undefined
      ? []
      : [{ target: motion, loadOp: 'load' as const, storeOp: 'store' as const }]),
  ];

  const materialPass = graph.addRasterPass('water-slw-inner-color', {
    ...(input.when === undefined ? {} : { when: input.when }),
    reads: baseReads,
    ...(input.extraBufferReads === undefined ? {} : { bufferReads: input.extraBufferReads }),
    colorAttachments: deferredColorAttachments,
    depthAttachment: {
      target: depth,
      loadOp: 'load',
      storeOp: 'store',
    },
    encode: (pass, frame) => {
      input.encodeWaterSurface?.(pass, frame);
    },
  });
  if (!materialPass.ok) return materialPass;

  const useCompute =
    (input.topology.supportsCompute ?? input.state.tiles.supportsCompute) !== false;
  const tiledRes = addDeferredWaterSlwTileAndSsrPasses(
    input,
    noWaterColor,
    opaqueRawDepth,
    useCompute,
  );
  if (!tiledRes.ok) return tiledRes;
  const { tileHandles, reflection } = tiledRes.value;

  if (input.environment !== undefined) {
    const composed = addWaterSlwCompositePass(graph, {
      state: input.state.composite,
      color,
      colorFormat,
      gbufferA: gbuffer.normal,
      gbufferB: gbuffer.material,
      waterDepth: depth,
      opaqueRawDepth,
      view: input.view,
      compact: gbuffer.compact,
      environment: input.environment,
      waterSsr: reflection,
      tiles: tileHandles,
      supportsCompute: useCompute,
      when: input.when,
    });
    if (!composed.ok) return composed;
  }

  const reactivityRes =
    opaqueMotionRes.value !== undefined
      ? addForwardWaterTransmissionReactivity(input, opaqueMotionRes.value, opaqueRawDepth)
      : addWaterDepthTransmissionReactivity(input, opaqueRawDepth);
  if (!reactivityRes.ok) return reactivityRes;

  publishWaterSlwTargetExtras(input.targets, noWaterColor, opaqueRawDepth, reactivityRes.value);

  return ok({
    noWaterColor,
    opaqueRawDepth,
    depth,
    foamSimulation,
    ...(reflection === undefined ? {} : { reflection }),
    ...(tileHandles === undefined
      ? {}
      : { tileList: tileHandles.tileList, tileIndirect: tileHandles.indirect }),
    ...(reactivityRes.value === undefined ? {} : { transmissionReactivity: reactivityRes.value }),
  });
}

/** UE5 Single-Layer Water graph passes on `KernelRenderGraph` (Deferred 8x8 tile-classified + WebGL2 non-tiled + Direct Forward). */
export function addWaterSlwPasses<Frame>(
  input: WaterSlwGraphInputs<Frame>,
): Result<WaterSlwGraphResources, KernelError> {
  const { graph, color, colorFormat, depth, width, height } = input;
  const noWaterColorRes = graph.createTexture('water-no-water-color-hdr', {
    format: colorFormat,
    width,
    height,
    colorDomain: COLOR_DOMAIN_LINEAR_HDR,
  });
  if (!noWaterColorRes.ok) return noWaterColorRes;
  const noWaterColor = noWaterColorRes.value;

  const beforeCopy = input.beforeSceneColorCopy?.();
  if (beforeCopy !== undefined && !beforeCopy.ok) return beforeCopy;

  const copyRes = graph.addCopyTexturePass('water-no-water-color-copy', {
    ...(input.when === undefined ? {} : { when: input.when }),
    source: input.refractionColor ?? color,
    destination: noWaterColor,
    width,
    height,
  });
  if (!copyRes.ok) return copyRes;

  const rawDepthRes = resolveWaterOpaqueRawDepth(input);
  if (!rawDepthRes.ok) return rawDepthRes;
  const opaqueRawDepth = rawDepthRes.value;

  const foamRes = resolveWaterFoamSimulationTarget(graph, input.foamSimulation);
  if (!foamRes.ok) return foamRes;
  const foamSimulation = foamRes.value;

  const baseReads: KernelGraphTextureRef[] = [noWaterColor, opaqueRawDepth, foamSimulation];
  if (input.hzb !== undefined) baseReads.push(input.hzb);
  if (input.extraReads !== undefined) baseReads.push(...input.extraReads);

  if (input.forward === true) {
    // Snapshot opaque velocity before direct Forward Water overwrites scene-velocity.
    const opaqueMotionRes = addForwardWaterOpaqueMotion(input);
    if (!opaqueMotionRes.ok) return opaqueMotionRes;

    const motion = input.sceneVelocity ?? input.opaqueTemporal;
    const colorAttachments = [
      { target: color, loadOp: 'load' as const, storeOp: 'store' as const },
      ...(motion === undefined
        ? []
        : [{ target: motion, loadOp: 'load' as const, storeOp: 'store' as const }]),
    ];

    const shaded = graph.addRasterPass('water-slw-inner-color', {
      ...(input.when === undefined ? {} : { when: input.when }),
      reads: baseReads,
      ...(input.extraBufferReads === undefined ? {} : { bufferReads: input.extraBufferReads }),
      colorAttachments,
      depthAttachment: {
        target: depth,
        loadOp: 'load',
        storeOp: 'store',
      },
      encode: (pass, frame) => {
        input.encodeWaterSurface?.(pass, frame);
      },
    });
    if (!shaded.ok) return shaded;

    const reactivityRes = addForwardWaterTransmissionReactivity(
      input,
      opaqueMotionRes.value,
      opaqueRawDepth,
    );
    if (!reactivityRes.ok) return reactivityRes;

    publishWaterSlwTargetExtras(input.targets, noWaterColor, opaqueRawDepth, reactivityRes.value);

    return ok({
      noWaterColor,
      opaqueRawDepth,
      depth,
      foamSimulation,
      ...(reactivityRes.value === undefined ? {} : { transmissionReactivity: reactivityRes.value }),
    });
  }

  return addDeferredWaterSlwPassesInternal(
    input,
    noWaterColor,
    opaqueRawDepth,
    foamSimulation,
    baseReads,
  );
}

export interface DeferredWaterSlwKernelEntryInput<Frame = KernelStandardPipelineFrame> {
  readonly state: WaterSlwGraphState;
  readonly view: KernelGraphBufferHandle;
  readonly width: number;
  readonly height: number;
  readonly compactGbuffer?: boolean | undefined;
  readonly antialias?: string | undefined;
  readonly ssrAdmitted?: boolean | undefined;
  readonly supportsCompute?: boolean | undefined;
  readonly r32floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly colorFormat?: GPUTextureFormat | undefined;
  readonly environment?: WaterSlwCompositeEnvironment | undefined;
  readonly foamSimulation?:
    | { readonly kind: 'no-simulation' }
    | { readonly kind: 'produced'; readonly target: KernelGraphTextureHandle }
    | undefined;
  readonly extraReads?: readonly KernelGraphTextureRef[] | undefined;
  readonly extraBufferReads?: readonly KernelGraphBufferHandle[] | undefined;
  readonly encodeWaterSurface?:
    | ((pass: KernelGraphRasterEncoder, frame: Frame) => void)
    | undefined;
  readonly addDeferredSsrTrace?: WaterSlwGraphBaseInputs<Frame>['addDeferredSsrTrace'];
  readonly when?: ((frame: Frame) => boolean) | undefined;
}

/**
 * Clean kernel pipeline entry for Phase 2 `standard-graph.ts`: executes Deferred Single-Layer Water
 * directly after `standard-deferred-lighting` and before `standard-transparent`, publishing
 * `water-no-water-color`, `water-opaque-raw-depth`, and `secondary-reactivity` onto `targets.extras`.
 */
export function addDeferredWaterSlwKernelPasses<Frame>(
  graph: KernelRenderGraphBuilderLike<Frame>,
  targets: KernelPipelineTargets,
  input: DeferredWaterSlwKernelEntryInput<Frame>,
): Result<WaterSlwGraphResources | undefined, KernelError> {
  const depth = targets.resolvedDepth ?? targets.sceneDepth;
  const gbufferNormal = targets.extras?.deferredGbufNormalPacked;
  const gbufferMaterial = targets.extras?.deferredGbufSpecular;
  if (depth === undefined || gbufferNormal === undefined || gbufferMaterial === undefined) {
    return ok(undefined);
  }
  const color = targets.currentColor ?? targets.sceneColor;
  const colorFormat = input.colorFormat ?? color.format;
  const compact = input.compactGbuffer ?? gbufferNormal.format === 'r32uint';
  const sceneVelocity =
    targets.extras?.deferredGbufVelocity ??
    targets.extras?.sceneVelocity ??
    targets.extras?.['scene-velocity'] ??
    undefined;
  const opaqueTemporal = targets.extras?.deferredGbufTemporal;

  return addWaterSlwPasses({
    graph,
    state: input.state,
    targets,
    topology: {
      antialias: input.antialias,
      ssrAdmitted: input.ssrAdmitted,
      supportsCompute: input.supportsCompute,
      r32floatRenderable: input.r32floatRenderable,
      rgba16floatRenderable: input.rgba16floatRenderable,
      msaa: false,
    },
    color,
    colorFormat,
    depth,
    gbuffer: { normal: gbufferNormal, material: gbufferMaterial, compact },
    ...(sceneVelocity === undefined ? {} : { sceneVelocity }),
    ...(opaqueTemporal === undefined ? {} : { opaqueTemporal }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    view: input.view,
    width: input.width,
    height: input.height,
    foamSimulation: input.foamSimulation ?? { kind: 'no-simulation' },
    ...(input.extraReads === undefined ? {} : { extraReads: input.extraReads }),
    ...(input.extraBufferReads === undefined ? {} : { extraBufferReads: input.extraBufferReads }),
    ...(input.encodeWaterSurface === undefined
      ? {}
      : { encodeWaterSurface: input.encodeWaterSurface }),
    ...(input.addDeferredSsrTrace === undefined
      ? {}
      : { addDeferredSsrTrace: input.addDeferredSsrTrace }),
    ...(input.when === undefined ? {} : { when: input.when }),
  });
}

export interface WaterSlwKernelFeatureOptions extends WaterTileClassifierOptions {
  readonly name?: string | undefined;
  readonly stage?: KernelRenderFeatureStage | undefined;
  readonly enabled?: boolean | undefined;
  readonly antialias?: string | undefined;
  readonly ssrAdmitted?: boolean | undefined;
  readonly compactGbuffer?: boolean | undefined;
  readonly r32floatRenderable?: boolean | undefined;
  readonly rgba16floatRenderable?: boolean | undefined;
  readonly resolveBindings?:
    | ((
        builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
        targets: KernelPipelineTargets,
      ) => Result<
        Omit<DeferredWaterSlwKernelEntryInput<KernelStandardPipelineFrame>, 'state'> | undefined,
        KernelError
      >)
    | undefined;
}

export interface WaterSlwKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly state: WaterSlwGraphState;
  trimRetired(): void;
  dispose(): void;
}

/** `KernelRenderFeature` wrapper around Deferred SLW for `standard-graph.ts` `'before-medium'` stage. */
export function createWaterSlwKernelFeature(
  assets: KernelAssetApi,
  options: WaterSlwKernelFeatureOptions = {},
): WaterSlwKernelFeatureHandle {
  const state = createWaterSlwGraphState(assets, { supportsCompute: options.supportsCompute });
  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: options.name ?? WATER_SLW_KERNEL_FEATURE,
    stage: options.stage ?? 'before-medium',
    enabled: options.enabled ?? true,
    install(builder, targets) {
      if (options.resolveBindings === undefined) return ok(undefined);
      const resolved = options.resolveBindings(builder, targets);
      if (!resolved.ok) return resolved;
      if (resolved.value === undefined) return ok(undefined);
      const added = addDeferredWaterSlwKernelPasses(builder, targets, {
        ...resolved.value,
        state,
        supportsCompute: resolved.value.supportsCompute ?? options.supportsCompute,
        r32floatRenderable: resolved.value.r32floatRenderable ?? options.r32floatRenderable,
        rgba16floatRenderable:
          resolved.value.rgba16floatRenderable ?? options.rgba16floatRenderable,
        antialias: resolved.value.antialias ?? options.antialias,
        ssrAdmitted: resolved.value.ssrAdmitted ?? options.ssrAdmitted,
        compactGbuffer: resolved.value.compactGbuffer ?? options.compactGbuffer,
      });
      return added.ok ? ok(undefined) : added;
    },
  };
  return {
    feature,
    state,
    trimRetired: () => state.trimRetired(),
    dispose: () => state.dispose(),
  };
}

const WATER_DEFERRED_SLW_GBUFFER_SHADER_SLOT = 'ecs.water:slw-deferred-gbuffer';

export { WATER_DEFERRED_SLW_GBUFFER_SHADER_SLOT as WATER_DEFERRED_SLW_GBUFFER_SHADER_KEY };

/** Registers the authoritative `single-layer-water.wgsl` Deferred SLW GBuffer surface shader on a 4-BGL `KernelSceneSource`. */
export function registerDeferredWaterSlwSurfaceShader(
  source: KernelSceneSource,
  compact: boolean,
  options?: {
    readonly shaderKey?: string | undefined;
    readonly ssrAdmitted?: boolean | undefined;
    readonly motionOutput?: WaterSlwMotionOutputMode | undefined;
    readonly compactFallback?: boolean | undefined;
  },
): Result<void, KernelError> {
  const compactFallback = options?.compactFallback === true;
  const key =
    options?.shaderKey ??
    `${WATER_DEFERRED_SLW_GBUFFER_SHADER_SLOT}:${compact ? 'compact' : 'full'}:${options?.ssrAdmitted === true ? 'ssr' : 'env'}:${options?.motionOutput ?? 'none'}:${compactFallback ? 'fb' : 'ssbo'}`;
  const reg = source.registerCustomShader(
    key,
    buildWaterSlwDeferredGbufferShader(compact, {
      ssrAdmitted: options?.ssrAdmitted,
      motionOutput: options?.motionOutput,
      compactFallback,
    }),
    {
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      blendMode: 'alpha',
      customMaterialLayout: compactFallback
        ? WATER_MATERIAL_COMPACT_FALLBACK_LAYOUT
        : WATER_MATERIAL_FRAME_LAYOUT,
    },
  );
  return reg.ok ? ok(undefined) : reg;
}
