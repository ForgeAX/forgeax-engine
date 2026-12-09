import {
  type BindingSetId,
  COLOR_DOMAIN_LINEAR_HDR,
  type KernelAssetApi,
  type KernelError,
  type KernelGraphBufferHandle,
  type KernelGraphRasterEncoder,
  type KernelGraphTextureHandle,
  type KernelGraphTextureRef,
  type KernelRenderGraphBuilderLike,
  type ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import { SCENE_VELOCITY_RECONSTRUCTION_WGSL } from '@forgeax/engine-shader';
import { ok, type Result } from '@forgeax/engine-types';
import {
  addWaterSlwCompositePass,
  createWaterSlwCompositeState,
  type WaterSlwCompositeEnvironment,
  type WaterSlwCompositeState,
} from './slw-composite';
import {
  addWaterTileClassificationPasses,
  createWaterTileClassifierState,
  type WaterTileClassifierState,
} from './slw-tiles';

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
}

export interface WaterSlwGraphState {
  readonly tiles: WaterTileClassifierState;
  readonly composite: WaterSlwCompositeState;
  ensureOpaqueMotionShader(): Result<ShaderProgramId, KernelError>;
  ensureTransmissionReactivityShader(): Result<ShaderProgramId, KernelError>;
  ensureRawDepthCopyShader(msaa: boolean): Result<ShaderProgramId, KernelError>;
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

function rawDepthCopyWgsl(msaa: boolean): string {
  const texType = msaa ? 'texture_depth_multisampled_2d' : 'texture_depth_2d';
  return `
@vertex fn vs_main(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
@group(0) @binding(0) var srcDepth: ${texType};
@fragment fn fs_main(@builtin(position) pos: vec4f) -> @location(0) f32 {
  return textureLoad(srcDepth, vec2i(pos.xy), 0);
}
`;
}

export const WATER_SLW_POST_PROCESS_PROGRAMS = Object.freeze([
  { name: 'forgeax.water-opaque-motion', source: OPAQUE_MOTION_WGSL },
  { name: 'forgeax.water-transmission-reactivity', source: TRANSMISSION_REACTIVITY_WGSL },
]);

/** Creates persistent zero-allocation UE5 Single-Layer Water graph state on `render-kernel`. */
export function createWaterSlwGraphState(assets: KernelAssetApi): WaterSlwGraphState {
  const tiles = createWaterTileClassifierState(assets);
  const composite = createWaterSlwCompositeState(assets);
  let opaqueMotionShader: ShaderProgramId | undefined;
  let reactivityShader: ShaderProgramId | undefined;
  let rawDepthShader1x: ShaderProgramId | undefined;
  let rawDepthShader4x: ShaderProgramId | undefined;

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

  function ensureRawDepthCopyShader(msaa: boolean): Result<ShaderProgramId, KernelError> {
    if (msaa) {
      if (rawDepthShader4x !== undefined) return ok(rawDepthShader4x);
      const reg = assets.registerShaderProgram({
        code: rawDepthCopyWgsl(true),
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['r32float'],
        label: 'water-no-water-raw-depth.msaa',
      });
      if (!reg.ok) return reg;
      rawDepthShader4x = reg.value;
      return ok(rawDepthShader4x);
    }
    if (rawDepthShader1x !== undefined) return ok(rawDepthShader1x);
    const reg = assets.registerShaderProgram({
      code: rawDepthCopyWgsl(false),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: ['r32float'],
      label: 'water-no-water-raw-depth',
    });
    if (!reg.ok) return reg;
    rawDepthShader1x = reg.value;
    return ok(rawDepthShader1x);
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
    if (rawDepthShader1x !== undefined) {
      assets.destroyShaderProgram(rawDepthShader1x);
      rawDepthShader1x = undefined;
    }
    if (rawDepthShader4x !== undefined) {
      assets.destroyShaderProgram(rawDepthShader4x);
      rawDepthShader4x = undefined;
    }
  }

  return {
    tiles,
    composite,
    ensureOpaqueMotionShader,
    ensureTransmissionReactivityShader,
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

function resolveWaterOpaqueRawDepth<Frame>(
  input: WaterSlwGraphInputs<Frame>,
): Result<KernelGraphTextureHandle, KernelError> {
  if (input.opaqueRawDepth !== undefined) return ok(input.opaqueRawDepth);
  const rawDepth = input.graph.createTexture('water-no-water-raw-depth', {
    format: 'r32float',
    width: input.width,
    height: input.height,
  });
  if (!rawDepth.ok) return rawDepth;
  const shaderRes = input.state.ensureRawDepthCopyShader(input.topology.msaa === true);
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

function addForwardWaterOpaqueMotion<Frame>(
  input: WaterSlwGraphInputs<Frame>,
): Result<KernelGraphTextureHandle | undefined, KernelError> {
  if (
    input.topology.antialias !== 'taa' ||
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

/** UE5 Single-Layer Water graph passes on `KernelRenderGraph` (Deferred 8x8 tile-classified + Direct Forward). */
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

    return ok({
      noWaterColor,
      opaqueRawDepth,
      depth,
      foamSimulation,
      ...(reactivityRes.value === undefined ? {} : { transmissionReactivity: reactivityRes.value }),
    });
  }

  // Deferred Single-Layer Water: direct GBuffer writes + 8x8 tile classification + reflection composite.
  const gbuffer = input.gbuffer;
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

  const tilesRes = addWaterTileClassificationPasses(graph, {
    state: input.state.tiles,
    width,
    height,
    compact: gbuffer.compact,
    gbufferSource: gbuffer.compact ? gbuffer.material : gbuffer.normal,
    when: input.when,
  });
  if (!tilesRes.ok) return tilesRes;
  const tileHandles = { tileList: tilesRes.value.tileList, indirect: tilesRes.value.indirect };

  const reflectionRes =
    input.topology.ssrAdmitted === true && input.addDeferredSsrTrace !== undefined
      ? input.addDeferredSsrTrace(tileHandles, noWaterColor, opaqueRawDepth)
      : ok(undefined);
  if (!reflectionRes.ok) return reflectionRes;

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
      waterSsr: reflectionRes.value,
      tiles: tileHandles,
      when: input.when,
    });
    if (!composed.ok) return composed;
  }

  return ok({
    noWaterColor,
    opaqueRawDepth,
    depth,
    foamSimulation,
    ...(reflectionRes.value === undefined ? {} : { reflection: reflectionRes.value }),
    tileList: tilesRes.value.tileList,
    tileIndirect: tilesRes.value.indirect,
  });
}
