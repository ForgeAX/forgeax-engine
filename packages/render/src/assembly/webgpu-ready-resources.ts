import type {
  Buffer,
  PipelineLayout,
  Result,
  RhiDevice,
  RhiQueue,
  Sampler,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { ok, RhiError } from '@forgeax/engine-rhi';
import { DEFAULT_UNLIT_PARAM_SCHEMA, type ShaderCatalog } from '@forgeax/engine-shader';
import { GPU_TEXTURE_USAGE_RENDER_ATTACHMENT_AND_TEXTURE_BINDING } from '../gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_STORAGE,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../gpu-usage';
import {
  createSkylightFallback,
  type SkylightFallback,
  texelFallbackDescriptor,
  writeTexelFallback,
} from '../ibl/skylight-bind-group';
import type { DeviceScope, RhiErrorListenerRegistry } from '../lifecycle';
import { buildPbrPipelineLayouts, type PbrPipelineLayoutBundle } from '../pbr-pipeline';
import { buildBindGroupLayoutDescriptor } from '../pipeline-spec';
import { MESH_PER_ENTITY_STRIDE, MESH_UBO_FULL_ARRAY_BYTES } from '../record/mesh-ssbo';
import { MATERIAL_UNIFORM_BYTES } from '../record/render-context';
import {
  initializeShadowCasterUniforms,
  SHADOW_CASTER_BUFFER_SIZE,
} from '../record/shadow-caster-uniforms';
import { SHADOW_PARAMS_BYTES, VIEW_UNIFORM_BUFFER_SIZE } from '../record/view-ubo';
import { MATERIAL_PER_ENTITY_STRIDE } from '../render-system';
import { transmissionBackdropAvailable } from './device-feature-admission';
import {
  createMeshSsboGrowController,
  INITIAL_MESH_SSBO_SLOT_COUNT,
  type MeshSsboGrowDevice,
} from './mesh-ssbo-grow';
import { runShimSyncStep } from './renderer-helpers';
import type { ReadyDeviceCapabilities } from './webgpu-ready-shaders';

type CreatePersistentBuffer = RhiDevice['createBuffer'];
type CreatePersistentTexture = RhiDevice['createTexture'];

function shimOrThrow<T>(
  fn: () => Result<T, RhiError>,
  expected: string,
  hint: string,
  code: Parameters<typeof runShimSyncStep>[1] = 'webgpu-runtime-error',
): T {
  const res = runShimSyncStep(fn, code, expected, hint);
  if (!res.ok) throw res.error;
  return res.value;
}

export function createAtmosphereFallbackView(
  device: RhiDevice,
  createPersistentTexture: CreatePersistentTexture,
): TextureView {
  const descriptor = texelFallbackDescriptor('atmosphere-neutral-volume', 'rgba8unorm', '3d');
  const texture = createPersistentTexture(descriptor).unwrap();
  writeTexelFallback(device.queue, texture, descriptor, new Uint8Array(4)).unwrap();
  return device.createTextureView(texture, { dimension: '3d' }).unwrap();
}

export function buildReadyPbrLayouts(
  device: RhiDevice,
  caps: ReadyDeviceCapabilities,
): PbrPipelineLayoutBundle {
  return shimOrThrow(
    () =>
      ok(
        buildPbrPipelineLayouts(device, {
          storageBuffer: caps.storageBuffer,
          extendedLighting: caps.extendedLighting,
          atmosphere: caps.atmosphere,
          projectorAvailable: caps.projector,
          transmissionBackdrop: transmissionBackdropAvailable(
            device.limits.maxSampledTexturesPerShaderStage,
          ),
        }),
      ),
    'buildPbrPipelineLayouts succeeded',
    'check device.limits.maxBindingsPerBindGroup (need >=14) and maxBindGroupsPerPipelineLayout',
  );
}

export function buildUnlitPipelineLayout(
  device: RhiDevice,
  registry: ShaderCatalog,
  storageBuffer: boolean,
  pbrLayouts: PbrPipelineLayoutBundle,
): PipelineLayout {
  const unlitMaterialLayout = device
    .createBindGroupLayout(
      buildBindGroupLayoutDescriptor(
        {
          shader: { id: 'forgeax::default-unlit', passKind: 'forward', variantSet: undefined },
          attachments: { colorFormats: [], depthFormat: undefined, sampleCount: 1 },
          geometry: { topology: 'triangle-list', vertexLayout: {} },
          renderState: undefined,
        },
        {
          kind: 'pbr-material-merged',
          registry,
          materialParamSchema: DEFAULT_UNLIT_PARAM_SCHEMA,
          caps: {
            storageBuffer,
            transmissionBackdrop: transmissionBackdropAvailable(
              device.limits.maxSampledTexturesPerShaderStage,
            ),
          },
        },
      ),
    )
    .unwrap();
  return device
    .createPipelineLayout({
      label: 'unlit-pipeline-layout',
      bindGroupLayouts: [
        pbrLayouts.viewBgl,
        unlitMaterialLayout,
        pbrLayouts.meshArrayBgl,
        pbrLayouts.instancesBgl,
      ],
    })
    .unwrap();
}

const createUniformBuffer = (
  createPersistentBuffer: CreatePersistentBuffer,
  label: string,
  size: number,
  expected: string,
  hint = 'check device.limits.maxUniformBufferBindingSize',
): Buffer =>
  shimOrThrow(
    () =>
      createPersistentBuffer({
        label,
        size,
        usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
        mappedAtCreation: false,
      }),
    expected,
    hint,
  );

export const createViewUniformBuffer = (buf: CreatePersistentBuffer): Buffer =>
  createUniformBuffer(
    buf,
    'pbr-view-ubo',
    VIEW_UNIFORM_BUFFER_SIZE,
    'createBuffer (view ubo) succeeded',
  );

export const createShadowCasterCascadeBuffer = (
  buf: CreatePersistentBuffer,
  queue: RhiQueue,
): Buffer =>
  initializeShadowCasterUniforms(
    queue,
    createUniformBuffer(
      buf,
      'shadow-caster-cascade-ubo',
      SHADOW_CASTER_BUFFER_SIZE,
      'createBuffer (shadow-caster cascade ubo) succeeded',
    ),
  );

export function createReadyMeshSsboController(
  device: RhiDevice,
  scope: DeviceScope,
  errorRegistry: RhiErrorListenerRegistry,
  storageBuffer: boolean,
): ReturnType<typeof createMeshSsboGrowController> {
  const growDevice: MeshSsboGrowDevice = {
    limits: device.limits,
    createBuffer: (descriptor) => device.createBuffer(descriptor).unwrap(),
    destroyBuffer: (buffer) => {
      const result = device.destroyBuffer(buffer);
      if (!result.ok) errorRegistry.fire(result.error);
    },
  };
  const controller = createMeshSsboGrowController({
    device: growDevice,
    scope,
    meshStride: MESH_PER_ENTITY_STRIDE,
    meshBindingSize: storageBuffer ? MESH_PER_ENTITY_STRIDE : MESH_UBO_FULL_ARRAY_BYTES,
    materialBindingSize: MATERIAL_UNIFORM_BYTES,
    uniformPages: !storageBuffer,
    errorRegistry,
    initialSlotCount: INITIAL_MESH_SSBO_SLOT_COUNT,
    materialStride: MATERIAL_PER_ENTITY_STRIDE,
    meshUsage:
      (storageBuffer ? GPU_BUFFER_USAGE_STORAGE : GPU_BUFFER_USAGE_UNIFORM) |
      GPU_BUFFER_USAGE_COPY_DST,
    materialUsage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
  });
  shimOrThrow(
    () => {
      controller.initialBuild();
      return ok(true as const);
    },
    'createBuffer (mesh ssbo + material ubo initial build) succeeded',
    'check device.limits.maxStorageBufferBindingSize / maxUniformBufferBindingSize',
  );
  return controller;
}

export function createIdentityInstanceBuffer(
  createPersistentBuffer: CreatePersistentBuffer,
  queue: RhiDevice['queue'],
  storageBuffer: boolean,
): Buffer {
  const buffer = shimOrThrow(
    () =>
      createPersistentBuffer({
        label: 'pbr-identity-instance-ssbo',
        size: storageBuffer ? 128 : 80 * 128,
        usage:
          (storageBuffer ? GPU_BUFFER_USAGE_STORAGE : GPU_BUFFER_USAGE_UNIFORM) |
          GPU_BUFFER_USAGE_COPY_DST,
        mappedAtCreation: false,
      }),
    'createBuffer (identity instance ssbo) succeeded',
    'check device.limits.maxStorageBufferBindingSize',
  );
  const payload = new Float32Array(storageBuffer ? 32 : 16);
  for (const base of storageBuffer ? [0, 16] : [0]) {
    payload[base] = 1;
    payload[base + 5] = 1;
    payload[base + 10] = 1;
    payload[base + 15] = 1;
  }
  shimOrThrow(
    () => queue.writeBuffer(buffer, 0, payload),
    'queue.writeBuffer (identity instance ssbo) succeeded',
    'verify offset alignment and bounds against buffer.size',
    'queue-write-buffer-out-of-bounds',
  );
  return buffer;
}

export interface ReadySamplers {
  readonly defaultSampler: Sampler;
  readonly surfaceMediumDepthSampler: Sampler;
  readonly shadowSampler: Sampler;
}

export function createReadySamplers(device: RhiDevice): ReadySamplers {
  const sampler = (descriptor: Parameters<RhiDevice['createSampler']>[0], expected: string) =>
    shimOrThrow(
      () => device.createSampler(descriptor),
      expected,
      'check device.limits.maxSamplersPerShaderStage',
    );
  return {
    defaultSampler: sampler(
      {
        label: 'default-sampler',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
      },
      'createSampler (default) succeeded',
    ),
    surfaceMediumDepthSampler: sampler(
      {
        label: 'surface-medium-depth-sampler',
        magFilter: 'nearest',
        minFilter: 'nearest',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      },
      'createSampler (single-layer medium raw depth) succeeded',
    ),
    shadowSampler: sampler(
      {
        label: 'shadow-sampler',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
        compare: 'greater-equal',
      },
      'createSampler (shadow) succeeded',
    ),
  };
}

export function createTexelFallback(
  device: RhiDevice,
  createTexture: CreatePersistentTexture,
  kind: 'white' | 'normal',
  format: Parameters<typeof texelFallbackDescriptor>[1],
  texel: Uint8Array | Uint16Array,
  dimension: '2d' | '2d-array' | '3d' = '2d',
): { texture: Texture; view: TextureView } {
  const layered = dimension !== '2d';
  const layers = dimension === '2d-array' ? 2 : 1;
  const label = layered ? `fallback-${kind}-${dimension}` : `fallback-${kind}`;
  const diagnostic = layered ? label : `fallback ${kind}`;
  const descriptor = texelFallbackDescriptor(
    layered ? label : `${label}-1x1`,
    format,
    dimension,
    layers,
  );
  const texture = shimOrThrow(
    () => createTexture(descriptor),
    `createTexture (${diagnostic}) succeeded`,
    layered
      ? 'check device.limits.maxTextureDimension3D / maxTextureArrayLayers'
      : 'check device.limits.maxTextureDimension2D',
  );
  shimOrThrow(
    () => writeTexelFallback(device.queue, texture, descriptor, texel),
    `queue.writeTexture (${diagnostic}${layered ? '' : ' pixel'}) succeeded`,
    'verify bytesPerRow / rowsPerImage alignment',
    'queue-write-buffer-out-of-bounds',
  );
  const view = shimOrThrow(
    () =>
      device.createTextureView(texture, {
        label: `${label}-view`,
        dimension,
        ...(dimension === '2d-array' ? { baseArrayLayer: 0, arrayLayerCount: layers } : {}),
      }),
    `createTextureView (${diagnostic}) succeeded`,
    kind === 'normal'
      ? 'check fallback normal texture format / usage'
      : 'check fallback texture format / usage',
  );
  return { texture, view };
}

const SHADOW_FALLBACKS = {
  '2d': {
    prefix: 'shadow-fallback',
    resource: 'depth',
    layers: 1,
    limit: 'device.limits.maxTextureDimension2D',
  },
  '2d-array': {
    prefix: 'shadow-array-fallback',
    resource: 'depth',
    layers: 2,
    limit: 'device.limits.maxTextureArrayLayers',
  },
  'cube-array': {
    prefix: 'shadow-atlas-fallback',
    resource: 'cube',
    layers: 6,
    limit: 'device.limits.maxTextureDimension2D and cube-array support',
  },
} as const;

export function createShadowFallbackView(
  device: RhiDevice,
  createTexture: CreatePersistentTexture,
  dimension: keyof typeof SHADOW_FALLBACKS,
): TextureView {
  const { prefix, resource, layers, limit } = SHADOW_FALLBACKS[dimension];
  const diagnostic = prefix.replaceAll('-', ' ');
  const texture = shimOrThrow(
    () =>
      createTexture({
        label: `${prefix}-${resource}-1x1`,
        size: { width: 1, height: 1, depthOrArrayLayers: layers },
        mipLevelCount: 1,
        sampleCount: 1,
        dimension: '2d',
        format: 'depth32float',
        usage: GPU_TEXTURE_USAGE_RENDER_ATTACHMENT_AND_TEXTURE_BINDING,
        viewFormats: [],
        textureBindingViewDimension:
          dimension === '2d' ? undefined : dimension === '2d-array' ? dimension : 'cube',
      }),
    `createTexture (${diagnostic} ${resource}) succeeded`,
    `check ${limit}`,
  );
  const cube = dimension === 'cube-array';
  const viewSuffix = cube ? dimension : resource;
  const view = shimOrThrow(
    () =>
      device.createTextureView(texture, {
        label: `${prefix}-${viewSuffix}-view`,
        dimension,
        ...(layers === 1
          ? {}
          : {
              aspect: 'depth-only',
              baseArrayLayer: 0,
              arrayLayerCount: layers,
              baseMipLevel: 0,
              mipLevelCount: 1,
            }),
      }),
    `createTextureView (${diagnostic} ${viewSuffix}) succeeded`,
    `check ${diagnostic} texture format / usage${cube ? ' / dimension' : ''}`,
  );
  const encoder = device.createCommandEncoder({ label: `${prefix}-clear-encoder` }).unwrap();
  for (let layer = 0; layer < layers; layer++) {
    const layerName = cube ? 'face' : 'layer';
    const attachment =
      layers === 1
        ? view
        : shimOrThrow(
            () =>
              device.createTextureView(texture, {
                label: `${prefix}-${layerName}-${layer}`,
                dimension: '2d',
                aspect: 'depth-only',
                baseArrayLayer: layer,
                arrayLayerCount: 1,
                baseMipLevel: 0,
                mipLevelCount: 1,
              }),
            `createTextureView (${diagnostic} ${layerName} ${layer}) succeeded`,
            `check ${diagnostic} texture format / usage`,
          );
    encoder
      .beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: {
          view: attachment,
          depthClearValue: 0,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
        },
      })
      .end();
  }
  device.queue.submit([encoder.finish().unwrap()]).unwrap();
  return view;
}

export function createShadowParamsBuffer(
  createPersistentBuffer: CreatePersistentBuffer,
  queue: RhiDevice['queue'],
): Buffer {
  const buffer = createUniformBuffer(
    createPersistentBuffer,
    'shadow-params-ubo',
    SHADOW_PARAMS_BYTES,
    'createBuffer (shadow params UBO) succeeded',
    'check device.limits.maxUniformBufferBindingSize (need >= 256)',
  );
  queue.writeBuffer(buffer, 0, new Uint8Array(SHADOW_PARAMS_BYTES)).unwrap();
  return buffer;
}

export function createReadySkylightFallback(
  device: RhiDevice,
  createPersistentBuffer: CreatePersistentBuffer,
  createPersistentTexture: CreatePersistentTexture,
): SkylightFallback {
  const queue = device.queue;
  try {
    return createSkylightFallback(
      {
        createSampler: (d) => device.createSampler(d),
        createTexture: (d) => createPersistentTexture(d),
        createTextureView: (t, d) => device.createTextureView(t, d),
        createBuffer: (d) => createPersistentBuffer(d),
      },
      {
        writeTexture: (dst, data, layout, size) => queue.writeTexture(dst, data, layout, size),
        writeBuffer: (buffer, offset, data) => queue.writeBuffer(buffer, offset, data),
      },
    );
  } catch (caught) {
    if (caught instanceof RhiError) throw caught;
    throw RhiError.runtimeFailure(
      'createSkylightFallback succeeded',
      `verify texture_cube + uniform allocation (cause: ${caught instanceof Error ? caught.message : String(caught)})`,
    );
  }
}
