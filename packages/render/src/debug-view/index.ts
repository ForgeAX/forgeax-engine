import type {
  GraphResourceResolver,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import {
  type BindGroup,
  type BindGroupEntry,
  type BindGroupLayout,
  type Buffer,
  type RenderPipeline,
  type RhiDevice,
  RhiError,
  type Sampler,
  type Texture,
  type TextureFormat,
  type TextureView,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import { isMultisampleAntialias, isTemporalAntialias } from '../components/camera';
import type { DeviceScope } from '../device/device-scope';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from '../gpu-usage';
import type { _InternalRenderPipelineContext } from '../record/render-context';
import type { RenderPipelineFrame } from '../render-pipeline';
import { supportsStandardDeferred } from '../standard-attachments';
import {
  isViewportOutputMode,
  type ViewportOutputCaveat,
  type ViewportOutputExtension,
  type ViewportOutputLightingOnlyInput,
  type ViewportOutputMode,
  type ViewportOutputResolution,
  type ViewportOutputResolveInput,
  type ViewportOutputTopologyBucket,
  type ViewportOutputVisualizerInput,
} from '../viewport-output-contract';
import {
  VIEWPORT_GBUFFER_VISUALIZER_WGSL,
  VIEWPORT_LIGHTING_ONLY_OVERRIDE_WGSL,
} from './visualizer-wgsl';

const MODE_INDEX: Readonly<Record<Exclude<ViewportOutputMode, 'lit' | 'lighting-only'>, number>> = {
  'base-color': 1,
  'world-normal': 2,
  'geometric-normal': 3,
  metallic: 4,
  roughness: 5,
  'material-ao': 6,
  'screen-ao': 7,
  emissive: 8,
  depth: 9,
  overview: 10,
};

function topologyBucketForMode(mode: ViewportOutputMode): ViewportOutputTopologyBucket | undefined {
  switch (mode) {
    case 'lit':
      return undefined;
    case 'screen-ao':
      return 'surface-with-ao';
    case 'lighting-only':
      return 'lighting-only';
    case 'overview':
      return 'overview';
    default:
      return 'surface-only';
  }
}

interface DebugProgram {
  readonly layout: BindGroupLayout;
  readonly pipeline: RenderPipeline;
  readonly uniformBuffer: Buffer;
  readonly boundViews: TextureView[];
  readonly scratchViews: (TextureView | undefined)[];
  lastBindGroup?: BindGroup;
}

interface VisualizerFallbacks {
  readonly sampler: Sampler;
  readonly dummyU32Texture: Texture;
  readonly dummyU32View: TextureView;
  readonly dummyWhiteTexture: Texture;
  readonly dummyWhiteView: TextureView;
}

interface DebugResources {
  readonly programs: Map<string, DebugProgram>;
  fallbacks?: VisualizerFallbacks;
}

const resourcesByScope = new WeakMap<DeviceScope, DebugResources>();
type ShaderModuleFactoryLike = NonNullable<
  _InternalRenderPipelineContext['runtime']['shaderModuleFactory']
>;

function requireShaderModuleFactory(
  internal: _InternalRenderPipelineContext,
): ShaderModuleFactoryLike {
  const factory =
    internal.runtime.immediateShaderModuleFactory ?? internal.runtime.shaderModuleFactory;
  if (factory === undefined) {
    throw RhiError.unavailable(
      'a shader module factory for viewport debug visualization',
      'construct the renderer through its backend pack',
    );
  }
  return factory;
}

function debugResources(device: RhiDevice, scope: DeviceScope): DebugResources {
  const existing = resourcesByScope.get(scope);
  if (existing) return existing;
  const resources: DebugResources = { programs: new Map() };
  scope._adopt('pipeline', resources, () => {
    for (const program of resources.programs.values()) device.destroyBuffer(program.uniformBuffer);
    if (resources.fallbacks) {
      device.destroyTexture(resources.fallbacks.dummyU32Texture);
      device.destroyTexture(resources.fallbacks.dummyWhiteTexture);
    }
    resourcesByScope.delete(scope);
  });
  resourcesByScope.set(scope, resources);
  return resources;
}

/** Both debug programs read the same four GBuffer inputs in the same order. */
function debugProgram(
  device: RhiDevice,
  factory: ShaderModuleFactoryLike,
  resources: DebugResources,
  sceneFormat: TextureFormat,
  albedoFormat?: TextureFormat,
  specularFormat?: TextureFormat,
): DebugProgram {
  const lighting = albedoFormat !== undefined && specularFormat !== undefined;
  const key = lighting ? `${sceneFormat}:${albedoFormat}:${specularFormat}` : sceneFormat;
  const existing = resources.programs.get(key);
  if (existing) return existing;
  const label = lighting ? 'viewport-debug-lighting-only' : 'viewport-debug-visualizer';
  const size = lighting ? 16 : 48;
  const module = factory
    .createShaderModule({
      label,
      code: lighting ? VIEWPORT_LIGHTING_ONLY_OVERRIDE_WGSL : VIEWPORT_GBUFFER_VISUALIZER_WGSL,
    })
    .unwrap();
  const sampled = (binding: number, sampleType: GPUTextureSampleType) => ({
    binding,
    visibility: 2,
    texture: { sampleType, viewDimension: '2d' as const },
  });
  const layout = device
    .createBindGroupLayout({
      label: `${label}-bgl`,
      entries: [
        { binding: 0, visibility: 2, buffer: { type: 'uniform', minBindingSize: size } },
        sampled(1, 'uint'),
        sampled(2, 'uint'),
        sampled(3, 'uint'),
        sampled(4, 'unfilterable-float'),
        ...(lighting
          ? []
          : [
              sampled(5, 'uint'),
              sampled(6, 'depth'),
              sampled(7, 'float'),
              { binding: 8, visibility: 2, sampler: { type: 'filtering' as const } },
              sampled(9, 'unfilterable-float'),
            ]),
      ],
    })
    .unwrap();
  const pipelineLayout = device
    .createPipelineLayout({ label: `${label}-pl`, bindGroupLayouts: [layout] })
    .unwrap();
  const pipeline = device
    .createRenderPipeline({
      label: `${label}-pso`,
      layout: pipelineLayout,
      vertex: { module, entryPoint: 'vs_main', buffers: [] },
      fragment: {
        module,
        entryPoint: 'fs_main',
        targets: lighting
          ? [{ format: sceneFormat }, { format: albedoFormat }, { format: specularFormat }]
          : [{ format: sceneFormat }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    })
    .unwrap();
  const uniformBuffer = device
    .createBuffer({
      label: `${label}-ubo`,
      size,
      usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    })
    .unwrap();
  const program: DebugProgram = {
    layout,
    pipeline,
    uniformBuffer,
    boundViews: [],
    scratchViews: [],
  };
  resources.programs.set(key, program);
  return program;
}

/** Fallback texels and the filtering sampler are independent of the output format. */
function visualizerFallbacks(device: RhiDevice, resources: DebugResources): VisualizerFallbacks {
  if (resources.fallbacks) return resources.fallbacks;
  const sampler = device
    .createSampler({
      label: 'viewport-debug-visualizer-sampler',
      minFilter: 'linear',
      magFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    })
    .unwrap();
  const size = { width: 1, height: 1, depthOrArrayLayers: 1 };
  const texture = (label: string, format: TextureFormat) =>
    device
      .createTexture({
        label,
        format,
        size,
        usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
      })
      .unwrap();
  const dummyU32Texture = texture('viewport-debug-dummy-u32', 'rg32uint');
  let dummyWhiteTexture: Texture | undefined;
  try {
    const dummyU32View = device.createTextureView(dummyU32Texture, { dimension: '2d' }).unwrap();
    dummyWhiteTexture = texture('viewport-debug-dummy-white', 'rgba8unorm');
    device.queue.writeTexture(
      { texture: dummyWhiteTexture },
      new Uint8Array([255, 255, 255, 255]),
      { bytesPerRow: 256, rowsPerImage: 1 },
      size,
    );
    const dummyWhiteView = device
      .createTextureView(dummyWhiteTexture, { dimension: '2d' })
      .unwrap();
    resources.fallbacks = {
      sampler,
      dummyU32Texture,
      dummyU32View,
      dummyWhiteTexture,
      dummyWhiteView,
    };
    return resources.fallbacks;
  } catch (error) {
    if (dummyWhiteTexture) device.destroyTexture(dummyWhiteTexture);
    device.destroyTexture(dummyU32Texture);
    throw error;
  }
}

const SCRATCH_UBO_BYTES = new ArrayBuffer(48);
const SCRATCH_UBO_U32 = new Uint32Array(SCRATCH_UBO_BYTES);
const SCRATCH_UBO_F32 = new Float32Array(SCRATCH_UBO_BYTES);
const SCRATCH_OVERRIDE_U32 = new Uint32Array(4);

function writeVisualizerUniforms(
  device: RhiDevice,
  uniformBuffer: Buffer,
  internal: _InternalRenderPipelineContext,
  currentMode: ViewportOutputMode,
  input: ViewportOutputVisualizerInput,
): void {
  const modeIndex =
    currentMode === 'lit' || currentMode === 'lighting-only'
      ? MODE_INDEX['base-color']
      : MODE_INDEX[currentMode];
  const flags =
    (input.compact ? 1 : 0) |
    (input.hasScreenAo && input.screenAo !== undefined ? 2 : 0) |
    (input.hasReceiverGeometry && input.receiverGeometry !== undefined ? 4 : 0) |
    (input.hasLitColor && input.emissiveCopy !== undefined ? 8 : 0);

  SCRATCH_UBO_U32[0] = modeIndex;
  SCRATCH_UBO_U32[1] = flags;
  SCRATCH_UBO_U32[2] = Math.max(1, internal.targetW);
  SCRATCH_UBO_U32[3] = Math.max(1, internal.targetH);

  const camera = internal.camera;
  const rawFar = camera?.far ?? 2000;
  const isOrtho = camera?.projection === 'orthographic';
  SCRATCH_UBO_F32[4] = camera?.near ?? 0.1;
  SCRATCH_UBO_F32[5] = Number.isFinite(rawFar) ? rawFar : 2000;
  SCRATCH_UBO_F32[6] = isOrtho ? 1 : 0;
  SCRATCH_UBO_F32[7] = !isOrtho && !Number.isFinite(rawFar) ? 1 : 0;
  SCRATCH_UBO_F32[8] = 0.12;
  SCRATCH_UBO_F32[9] = camera?.exposure ?? 1.0;
  SCRATCH_UBO_F32[10] = 0;
  SCRATCH_UBO_F32[11] = 0;

  device.queue.writeBuffer(uniformBuffer, 0, SCRATCH_UBO_BYTES);
}

/** Commit resolved inputs only after the RHI accepts their complete group. */
function bindViewportViews(
  device: RhiDevice,
  program: DebugProgram,
  resources: GraphResourceResolver,
  inputs: readonly (GraphTextureView | undefined)[],
  fallbacks?: VisualizerFallbacks,
): BindGroup {
  const { boundViews, scratchViews } = program;
  let unchanged = true;
  try {
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      const view =
        input !== undefined
          ? resources.textureView(input).unwrap()
          : i === 4
            ? fallbacks?.dummyU32View
            : i === 6
              ? fallbacks?.dummyWhiteView
              : scratchViews[3];
      if (!view) throw new Error(`Missing viewport debug input at binding ${i + 1}`);
      scratchViews[i] = view;
      if (view !== boundViews[i]) unchanged = false;
    }
    if (unchanged && program.lastBindGroup) return program.lastBindGroup;
    const entries: BindGroupEntry[] = [
      { binding: 0, resource: { kind: 'buffer', value: { buffer: program.uniformBuffer } } },
    ];
    for (const view of scratchViews) {
      if (entries.length === 8 && fallbacks)
        entries.push({ binding: 8, resource: { kind: 'sampler', value: fallbacks.sampler } });
      entries.push({
        binding: entries.length,
        resource: { kind: 'textureView', value: view as TextureView },
      });
    }
    const group = device.createBindGroup({ layout: program.layout, entries }).unwrap();
    for (let i = 0; i < inputs.length; i++) boundViews[i] = scratchViews[i] as TextureView;
    program.lastBindGroup = group;
    return group;
  } finally {
    scratchViews.fill(undefined);
  }
}

/**
 * Create a self-contained viewport debug-visualization extension.
 *
 * When `mode === 'lit'`, no GPU resources or pipelines are created and the
 * renderer runs its unmodified Standard pipeline.
 */
export function createViewportOutputExtension(
  initialMode: ViewportOutputMode = 'lit',
): ViewportOutputExtension {
  let currentMode: ViewportOutputMode = isViewportOutputMode(initialMode) ? initialMode : 'lit';

  return {
    kind: 'viewport-output-extension/1',
    getMode(): ViewportOutputMode {
      return currentMode;
    },
    setMode(mode: ViewportOutputMode): void {
      if (!isViewportOutputMode(mode)) {
        throw new RangeError(`Unsupported viewport output mode: ${String(mode)}`);
      }
      currentMode = mode;
    },
    resolveView(input: ViewportOutputResolveInput): ViewportOutputResolution {
      if (currentMode === 'lit') {
        return {
          enabled: true,
          requestedMode: 'lit',
          effectiveMode: 'lit',
          activePath: 'native',
          caveats: [],
          suspendMsaa: false,
          suspendTemporalAa: false,
        };
      }

      const deferredCapable = supportsStandardDeferred(
        input.deviceCaps,
        input.deviceLimits.maxColorAttachmentBytesPerSample,
      );
      if (!deferredCapable) {
        return {
          enabled: true,
          requestedMode: currentMode,
          effectiveMode: 'lit',
          activePath: 'unavailable',
          unavailableReason: 'device-lacks-gbuffer',
          caveats: [],
          suspendMsaa: false,
          suspendTemporalAa: false,
        };
      }

      const caveats: ViewportOutputCaveat[] = ['forward-only-omitted'];
      const suspendMsaa = isMultisampleAntialias(input.antialias);
      if (suspendMsaa) caveats.push('msaa-suspended-for-gbuffer');
      if (currentMode === 'roughness' || currentMode === 'overview') {
        caveats.push('roughness-includes-specular-aa');
      }
      if (
        (currentMode === 'screen-ao' || currentMode === 'overview') &&
        !input.ambientOcclusionEnabled
      ) {
        caveats.push('screen-ao-disabled');
      }
      if (
        currentMode === 'geometric-normal' &&
        input.compactGbuffer &&
        !input.hasReceiverGeometry
      ) {
        caveats.push('geometric-normal-unavailable-in-compact-gbuffer');
      }

      const suspendTemporalAa = isTemporalAntialias(input.antialias);

      return {
        enabled: true,
        requestedMode: currentMode,
        effectiveMode: currentMode,
        activePath: 'gbuffer-visualizer',
        topologyBucket: topologyBucketForMode(currentMode),
        caveats,
        suspendMsaa,
        suspendTemporalAa,
      };
    },

    addLightingOnlyOverridePass(
      graph: RenderGraphBuilder<RenderPipelineFrame>,
      input: ViewportOutputLightingOnlyInput,
    ): Result<void, RenderGraphError> {
      const views = [
        input.normalRoughness.view,
        input.albedoMetallic.view,
        input.dielectricSpecular.view,
        input.scene.view,
      ];
      const pass = graph.addRasterPass('viewport-debug-lighting-only-override', {
        accesses: [
          { resource: input.normalRoughness.view, usage: 'sampled-read' },
          { resource: input.albedoMetallic.view, usage: 'sampled-read' },
          { resource: input.dielectricSpecular.view, usage: 'sampled-read' },
          { resource: input.scene.view, usage: 'sampled-read' },
          { resource: input.outScene.view, usage: 'color-attachment' },
          { resource: input.outAlbedoMetallic.view, usage: 'color-attachment' },
          { resource: input.outDielectricSpecular.view, usage: 'color-attachment' },
        ],
        colorAttachments: [
          {
            view: input.outScene.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 1],
          },
          {
            view: input.outAlbedoMetallic.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 0],
          },
          {
            view: input.outDielectricSpecular.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 0],
          },
        ],
        encodeDirect(encoder, frame, resources) {
          const internal = frame as _InternalRenderPipelineContext;
          const device = internal.runtime.device;
          const cache = debugProgram(
            device,
            requireShaderModuleFactory(internal),
            debugResources(device, internal.runtime.deviceScope),
            input.outScene.format,
            input.outAlbedoMetallic.format,
            input.outDielectricSpecular.format,
          );
          SCRATCH_OVERRIDE_U32[0] = input.compact ? 1 : 0;
          SCRATCH_OVERRIDE_U32[1] = 0;
          SCRATCH_OVERRIDE_U32[2] = 0;
          SCRATCH_OVERRIDE_U32[3] = 0;
          device.queue.writeBuffer(cache.uniformBuffer, 0, SCRATCH_OVERRIDE_U32);

          const group = bindViewportViews(device, cache, resources, views);
          encoder.setPipeline(cache.pipeline);
          encoder.setBindGroup(0, group);
          encoder.draw(3);
        },
      });
      return pass.ok ? ok(undefined) : pass;
    },

    addVisualizerPass(
      graph: RenderGraphBuilder<RenderPipelineFrame>,
      input: ViewportOutputVisualizerInput,
    ): Result<void, RenderGraphError> {
      const accesses: import('@forgeax/engine-render-graph').GraphAccess[] = [
        { resource: input.normalRoughness.view, usage: 'sampled-read' },
        { resource: input.albedoMetallic.view, usage: 'sampled-read' },
        { resource: input.dielectricSpecular.view, usage: 'sampled-read' },
        { resource: input.sceneColor.view, usage: 'sampled-read' },
        { resource: input.depth, usage: 'sampled-read' },
        { resource: input.output.view, usage: 'color-attachment' },
      ];
      if (input.receiverGeometry !== undefined) {
        accesses.push({ resource: input.receiverGeometry.view, usage: 'sampled-read' });
      }
      if (input.screenAo !== undefined) {
        accesses.push({ resource: input.screenAo.view, usage: 'sampled-read' });
      }
      if (input.emissiveCopy !== undefined) {
        accesses.push({ resource: input.emissiveCopy.view, usage: 'sampled-read' });
      }

      const views = [
        input.normalRoughness.view,
        input.albedoMetallic.view,
        input.dielectricSpecular.view,
        input.sceneColor.view,
        input.receiverGeometry?.view,
        input.depth,
        input.screenAo?.view,
        input.emissiveCopy?.view,
      ];
      const pass = graph.addRasterPass('viewport-debug-visualizer', {
        accesses,
        colorAttachments: [
          {
            view: input.output.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 1],
          },
        ],
        encodeDirect(encoder, frame, resources) {
          const internal = frame as _InternalRenderPipelineContext;
          const device = internal.runtime.device;
          const owned = debugResources(device, internal.runtime.deviceScope);
          const cache = debugProgram(
            device,
            requireShaderModuleFactory(internal),
            owned,
            input.output.format,
          );
          writeVisualizerUniforms(device, cache.uniformBuffer, internal, currentMode, input);
          const fallbacks = visualizerFallbacks(device, owned);
          const bindGroup = bindViewportViews(device, cache, resources, views, fallbacks);
          encoder.setPipeline(cache.pipeline);
          encoder.setBindGroup(0, bindGroup);
          encoder.draw(3);
        },
      });
      return pass.ok ? ok(undefined) : pass;
    },
  };
}
