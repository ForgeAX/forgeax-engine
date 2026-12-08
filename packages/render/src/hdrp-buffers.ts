import {
  CLUSTER_GRID_VIEW_SLOT,
  CLUSTER_INDICES_VIEW_SLOT,
  CLUSTER_LIGHT_VIEW_SLOT,
  CLUSTER_PARAMS_VIEW_SLOT,
} from './environment/bindings';
import { createPrimitiveBindGroup } from './reflection/primitive-bindings';
// Renderer-owned clustered light resources. One immutable bundle keeps the
// producer uploads, graph imports, draw bindings and queue-fenced retirement
// on the same device generation. Storage-capable devices retain the native
// buffers; downlevel devices pack the same records/grid/memberships into one
// RGBA32uint texture. Both transports share the cluster uniform contract.

import type {
  BindGroup,
  BindGroupDescriptor,
  BindGroupLayout,
  BindGroupLayoutDescriptor,
  Buffer,
  RhiCommandEncoder,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { bgBuf, bglBuf, bgView } from './assembly/bgl-helpers';
import { GPU_SHADER_STAGE_COMPUTE } from './gpu-stage';
import { GPU_TEXTURE_USAGE_COPY_SRC } from './gpu-texture-usage';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_STORAGE,
  GPU_BUFFER_USAGE_UNIFORM,
} from './gpu-usage';
import type { StandardClusterReflectedAbi } from './light-buffer-layout';
import { createStandardClusterLayout } from './pipeline/standard-lighting/layout';
import { StandardClusterStorage } from './pipeline/standard-lighting/storage';
import {
  type StandardClusterTextureExtent,
  standardClusterTextureLayout,
} from './pipeline/standard-lighting/texture';
import { DEFAULT_CLUSTER_GRID, LIGHT_INDEX_LIST_CAPACITY } from './pipeline/standard-profile';
import { ClusterTextureTable } from './record/cluster-texture-table';
import { MESH_PER_ENTITY_STRIDE, MESH_UBO_FULL_ARRAY_BYTES } from './record/mesh-ssbo';
import type { RenderSystemRuntime } from './record/render-context';

export { getOrCreateSsaoFallbackTexture } from './ssao-buffers';

/** Bind-group layout used only by the WebGPU cluster membership producer. */
export function createHdrpClusterMembershipBindGroupLayoutDescriptor(): BindGroupLayoutDescriptor {
  return {
    label: 'hdrp-cluster-membership-bgl',
    entries: [
      bglBuf(0, GPU_SHADER_STAGE_COMPUTE, 'storage', false),
      bglBuf(1, GPU_SHADER_STAGE_COMPUTE, 'storage', false),
      bglBuf(2, GPU_SHADER_STAGE_COMPUTE, 'uniform', false),
      bglBuf(3, GPU_SHADER_STAGE_COMPUTE, 'read-only-storage', false),
    ],
  };
}

/** Shared per-renderer ownership for either physical cluster transport. */
interface HdrpResourceBase {
  /** Monotonic identity for a physical Cluster transport allocation bundle. */
  readonly clusterTransportGeneration: number;
  /** Device identity that owns every handle in this bundle. */
  readonly device: RenderSystemRuntime['device'];
  readonly clusterUniformBuffer: Buffer;
  readonly clusterUniformBytes: number;
  readonly directLightSlotBytes: number;
  readonly directLightSlotCapacity: number;
  readonly grid: { readonly x: number; readonly y: number; readonly z: number };
}

interface HdrpStorageBuffers extends HdrpResourceBase {
  readonly membership: StandardClusterStorage;
  readonly kind: 'storage';
  /** The full reflected DirectLightSlot array. */
  readonly lightDataBuffer: Buffer;
  readonly lightDataBytes: number;
  /** cluster_grid SSBO -- gridX*gridY*gridZ * 2 u32, BGL slot 4. */
  readonly clusterGridBuffer: Buffer;
  readonly clusterGridBytes: number;
  /** Complete layout-owned membership capacity, BGL slot 5. */
  readonly lightIndexListBuffer: Buffer;
  readonly lightIndexListBytes: number;
  /** CPU-produced light AABBs consumed by the optional WebGPU membership pass. */
  readonly lightBoundsBuffer: Buffer;
  readonly lightBoundsBytes: number;
}

/** Publication belongs to the physical texture; graph rebuilds cannot preserve stale content. */
export interface AtmosphereTextureContent {
  submittedKey?: string;
  recordedKey?: string;
  recordedEncoder?: RhiCommandEncoder;
}
interface HdrpTextureBuffers extends HdrpResourceBase {
  readonly kind: 'texture';
  readonly texture: Texture;
  readonly view: TextureView;
  readonly layout: ReturnType<typeof standardClusterTextureLayout>;
  readonly table: ClusterTextureTable;
  readonly atmosphereContent: {
    medium: AtmosphereTextureContent;
    aerial: AtmosphereTextureContent;
  };
}

export type HdrpBuffers = HdrpStorageBuffers | HdrpTextureBuffers;

const cache = new WeakMap<RenderSystemRuntime, HdrpBuffers>();
/** Exact current lighting bundle; does not allocate or recover a missing one. */
export function hdrpBuffersCurrent(runtime: RenderSystemRuntime, buffers: HdrpBuffers): boolean {
  return cache.get(runtime) === buffers && buffers.device === runtime.device;
}

let nextClusterTransportGeneration = 1;

function allocateClusterTransportGeneration(): number {
  const generation = nextClusterTransportGeneration;
  nextClusterTransportGeneration += 1;
  return generation;
}

function supportsHdrpResourceSurface(runtime: RenderSystemRuntime): boolean {
  const surface = runtime.device as unknown as {
    readonly createBuffer?: unknown;
    readonly destroyBuffer?: unknown;
  };
  return typeof surface.createBuffer === 'function' && typeof surface.destroyBuffer === 'function';
}

function isReusableHdrpBundle(
  cached: HdrpBuffers,
  reflectedAbi: StandardClusterReflectedAbi,
  grid: { readonly x: number; readonly y: number; readonly z: number },
  extent: StandardClusterTextureExtent | undefined,
): boolean {
  const publicationMatches =
    cached.clusterUniformBytes === reflectedAbi.clusterUniformBytes &&
    cached.directLightSlotBytes === reflectedAbi.directLightSlot.byteSize &&
    cached.directLightSlotCapacity === reflectedAbi.directLightSlot.capacity;
  const requestedCells = grid.x * grid.y * grid.z;
  const cachedCells = cached.grid.x * cached.grid.y * cached.grid.z;
  const extentMatches =
    cached.kind === 'texture' &&
    (cached.layout.atmosphere !== undefined) === (extent?.atmosphere === true);
  return (
    publicationMatches &&
    (cached.kind === 'storage'
      ? requestedCells <= cachedCells
      : requestedCells === cachedCells && extentMatches)
  );
}

/**
 * Lazily allocate the 4 persistent HDRP buffers for `runtime`. Returns the same
 * `HdrpBuffers` object on subsequent calls (per-RenderSystem stable identity).
 *
 * On `device.createBuffer` failure, fires a structured RhiError on the runtime's
 * error registry and returns `null`; HDRP buildGraph treats null as a hard
 * pipeline disable (charter P3 explicit failure).
 *
 * `grid` defaults to `DEFAULT_CLUSTER_GRID` when undefined (matches the M5
 * record-stage default). A smaller grid reuses the existing capacity. When a
 * later install requests a larger grid, this owner allocates a complete new
 * bundle, publishes it atomically, and retires the previous bundle after the
 * device queue fence so graph and bind-group caches never observe a partially
 * replaced resource set.
 */
export function getOrCreateHdrpBuffers(
  runtime: RenderSystemRuntime,
  grid: { x: number; y: number; z: number } = DEFAULT_CLUSTER_GRID,
  extent?: StandardClusterTextureExtent,
): HdrpBuffers | null {
  const reflectedAbi = runtime.standardClusterAbi;
  if (reflectedAbi === undefined) return null;
  // Contract tests and reduced host adapters may advertise storage buffers
  // without implementing the resource-creation surface. Treat that as a
  // capability miss rather than dereferencing an absent method; callers
  // already route `null` through the structured cluster-transport fallback.
  if (!supportsHdrpResourceSurface(runtime)) return null;
  const cached = cache.get(runtime);
  if (
    cached !== undefined &&
    cached.device === runtime.device &&
    isReusableHdrpBundle(cached, reflectedAbi, grid, extent)
  )
    return cached;
  if (!runtime.device.caps.storageBuffer) {
    const textures = createHdrpTextureBuffers(runtime, grid, reflectedAbi, extent);
    if (textures !== null) {
      cache.set(runtime, textures);
      if (cached !== undefined) retireHdrpBuffers(runtime, cached);
    }
    return textures;
  }
  const device = runtime.device;
  const clusterUniformBytes = reflectedAbi.clusterUniformBytes;
  const directLightSlotBytes = reflectedAbi.directLightSlot.byteSize;
  const clusterLayout = createStandardClusterLayout(reflectedAbi.directLightSlot.capacity, grid);
  const lightDataBytes = clusterLayout.lightDataSlotCount * directLightSlotBytes;
  const clusterGridBytes = clusterLayout.clusterGridU32Length * 4;
  const lightIndexListBytes = LIGHT_INDEX_LIST_CAPACITY * 4;
  const lightBoundsBytes = clusterLayout.lightBoundsInt32Length * 4;
  const created: Buffer[] = [];
  const alloc = (label: string, size: number, usage: number): Buffer | null => {
    const res = device.createBuffer({ label, size, usage, mappedAtCreation: false });
    if (!res.ok) {
      runtime.errorRegistry.fire(res.error);
      for (const buffer of created) {
        const destroyed = device.destroyBuffer(buffer);
        if (!destroyed.ok) runtime.errorRegistry.fire(destroyed.error);
      }
      created.length = 0;
      return null;
    }
    created.push(res.value);
    return res.value;
  };
  const storageUsage = GPU_BUFFER_USAGE_STORAGE | GPU_BUFFER_USAGE_COPY_DST;
  const uniformUsage = GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST;
  const allocated: Buffer[] = [];
  for (const [label, size, usage] of [
    ['hdrp-light-data', lightDataBytes, storageUsage],
    ['hdrp-cluster-grid', clusterGridBytes, storageUsage],
    ['hdrp-light-index-list', lightIndexListBytes, storageUsage],
    ['hdrp-cluster-uniform', clusterUniformBytes, uniformUsage],
    ['hdrp-light-bounds', lightBoundsBytes, storageUsage],
  ] as const) {
    const buffer = alloc(label, size, usage);
    if (!buffer) return null;
    allocated.push(buffer);
  }
  const [
    lightDataBuffer,
    clusterGridBuffer,
    lightIndexListBuffer,
    clusterUniformBuffer,
    lightBoundsBuffer,
  ] = allocated as [Buffer, Buffer, Buffer, Buffer, Buffer];

  const buffers: HdrpBuffers = {
    kind: 'storage',
    membership: new StandardClusterStorage(),
    clusterTransportGeneration: allocateClusterTransportGeneration(),
    device,
    lightDataBuffer,
    lightDataBytes,
    clusterGridBuffer,
    clusterGridBytes,
    lightIndexListBuffer,
    lightIndexListBytes,
    clusterUniformBuffer,
    clusterUniformBytes,
    directLightSlotBytes,
    directLightSlotCapacity: reflectedAbi.directLightSlot.capacity,
    lightBoundsBuffer,
    lightBoundsBytes,
    grid: { x: grid.x, y: grid.y, z: grid.z },
  };
  cache.set(runtime, buffers);
  if (cached !== undefined) {
    retireHdrpBuffers(runtime, cached);
  }
  return buffers;
}

function createHdrpTextureBuffers(
  runtime: RenderSystemRuntime,
  grid: { readonly x: number; readonly y: number; readonly z: number },
  reflectedAbi: StandardClusterReflectedAbi,
  extent?: StandardClusterTextureExtent,
): HdrpTextureBuffers | null {
  const device = runtime.device;
  const clusterUniformBytes = reflectedAbi.clusterUniformBytes;
  const layout = standardClusterTextureLayout(
    createStandardClusterLayout(reflectedAbi.directLightSlot.capacity, grid),
    reflectedAbi.directLightSlot.byteSize,
    extent,
  );
  const texture = device.createTexture({
    label: 'standard-cluster-tables',
    size: { width: layout.width, height: layout.height, depthOrArrayLayers: 1 },
    format: 'rgba32uint',
    textureBindingViewDimension: '2d',
    usage: 0x02 | 0x04 | GPU_TEXTURE_USAGE_COPY_SRC | (extent?.atmosphere ? 0x10 : 0),
  });
  if (!texture.ok) {
    runtime.errorRegistry.fire(texture.error);
    return null;
  }
  const failTex = (error: import('@forgeax/engine-rhi').RhiError): null => {
    runtime.errorRegistry.fire(error);
    device.destroyTexture(texture.value);
    return null;
  };
  const view = device.createTextureView(texture.value, { dimension: '2d' });
  if (!view.ok) return failTex(view.error);
  const uniform = device.createBuffer({
    label: 'hdrp-cluster-uniform',
    size: clusterUniformBytes,
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
  });
  if (!uniform.ok) return failTex(uniform.error);
  return {
    kind: 'texture',
    atmosphereContent: { medium: {}, aerial: {} },
    clusterTransportGeneration: allocateClusterTransportGeneration(),
    device,
    texture: texture.value,
    view: view.value,
    layout,
    table: new ClusterTextureTable(layout.width, layout.height, reflectedAbi.directLightSlot),
    clusterUniformBuffer: uniform.value,
    clusterUniformBytes,
    directLightSlotBytes: reflectedAbi.directLightSlot.byteSize,
    directLightSlotCapacity: reflectedAbi.directLightSlot.capacity,
    grid: { ...grid },
  };
}

/**
 * Drop the cached bundle before a device recovery or renderer disposal. The
 * bundle carries the old device identity, so retirement fences that device's
 * queue instead of consulting the replacement runtime device.
 */
export function resetHdrpBuffers(runtime: RenderSystemRuntime): void {
  const cached = cache.get(runtime);
  if (cached === undefined) return;
  cache.delete(runtime);
  retireHdrpBuffers(runtime, cached);
}

function retireHdrpBuffers(runtime: RenderSystemRuntime, buffers: HdrpBuffers): void {
  const device = buffers.device;
  const destroy = (): void => {
    if (buffers.kind === 'texture') {
      const destroyed = device.destroyTexture(buffers.texture);
      if (!destroyed.ok) runtime.errorRegistry.fire(destroyed.error);
    }
    for (const buffer of buffers.kind === 'texture'
      ? [buffers.clusterUniformBuffer]
      : [
          buffers.lightDataBuffer,
          buffers.clusterGridBuffer,
          buffers.lightIndexListBuffer,
          buffers.clusterUniformBuffer,
          buffers.lightBoundsBuffer,
        ]) {
      const result = device.destroyBuffer(buffer);
      if (!result.ok) runtime.errorRegistry.fire(result.error);
    }
  };
  const queue = device.queue as {
    readonly onSubmittedWorkDone?: () => Promise<undefined>;
  };
  if (typeof queue.onSubmittedWorkDone === 'function') {
    queue.onSubmittedWorkDone().then(destroy, destroy);
  } else {
    // Minimal null/test devices may not expose queue fences; they also have no
    // submitted work that can retain the old bundle, so release synchronously.
    destroy();
  }
}

/**
 * Pack the Standard Cluster uniform using offsets and span from WGSL reflection.
 *
 *   [0] gridX  u32 (cast in shader)
 *   [1] gridY  u32
 *   [2] gridZ  u32
 *   [3] lightCount u32: lights binned into the grid (capped by the reflected slot array)
 *   [4] near   f32
 *   [5] far    f32
 *   [6] logFarOverNear  f32
 *   [7] ssaoIntensity   f32   (scope-amend-webgl2-ubo: folded from removed
 *                              dedicated @binding(9) UBO; lighting shader
 *                              reads `cluster_uniform.near_far_log.w`)
 *
 * [8..11] AO base word, width, height and packed row words (u32)
 * [12] direct AO strength (f32; zero unless the selected AO config enables it)
 * [16..19] physical texture address facts
 * [20] grid pair stride in u32 words; [21] count-word offset; [22] screen
 * base word; [23] additional DirectionalLights in slots [lightCount, lightCount + n)
 *
 * Note: u32 values written into a Float32Array view are bit-pattern correct
 * because writeBuffer copies raw bytes; the WGSL `var<uniform>` declares the
 * field as u32 / f32 per its position so the device reinterprets correctly.
 * Use a Uint32Array view for the integer slots to keep the bit pattern intact.
 */
export function packClusterUniform(input: {
  readonly grid: { readonly x: number; readonly y: number; readonly z: number };
  readonly near: number;
  readonly far: number;
  readonly ssaoIntensity?: number;
  readonly lightCount?: number;
  /**
   * Additional DirectionalLights stored after the binned lights. The shader
   * loops them outside the grid.
   */
  readonly directionalLightCount?: number;
  readonly directLightingStrength?: number;
  readonly screen?: { readonly width: number; readonly height: number };
  readonly reflectedAbi: Pick<
    StandardClusterReflectedAbi,
    'clusterUniformBytes' | 'clusterUniformOffsets'
  > & {
    readonly directLightSlot: Pick<
      StandardClusterReflectedAbi['directLightSlot'],
      'vec4Count' | 'capacity'
    >;
  };
  readonly textureAddressing?: {
    readonly width: number;
    readonly gridOffset: number;
    readonly indexOffset: number;
  };
  readonly clusterGridStrideU32: number;
  readonly clusterGridCountWordOffsetU32: number;
}): ArrayBuffer {
  const {
    grid,
    near,
    far,
    ssaoIntensity = 0,
    lightCount = 0,
    directionalLightCount = 0,
    directLightingStrength = 0,
    screen,
    reflectedAbi,
    textureAddressing,
    clusterGridStrideU32,
    clusterGridCountWordOffsetU32,
  } = input;
  const { clusterUniformBytes, clusterUniformOffsets: offsets } = reflectedAbi;
  const buf = new ArrayBuffer(clusterUniformBytes);
  const data = new DataView(buf);
  const writeRow = (
    row: keyof typeof offsets,
    float: boolean,
    values: readonly [number, number, number, number],
  ) => {
    const base = offsets[row];
    for (let i = 0; i < 4; i += 1)
      if (float) data.setFloat32(base + i * 4, values[i] as number, true);
      else data.setUint32(base + i * 4, (values[i] as number) >>> 0, true);
  };
  const slotCapacity = reflectedAbi.directLightSlot.capacity;
  const binnedLights = Math.min(Math.max(lightCount, 0), slotCapacity);
  writeRow('grid', false, [grid.x, grid.y, grid.z, binnedLights]);
  // logFarOverNear: log(far/near) used by the shader for log-z slice mapping;
  // guard against near=0 / far<=near. f32[7] = SSAO intensity (0 = disabled-equivalent).
  writeRow('near_far_log', true, [
    near,
    far,
    near > 0 && far > near ? Math.log(far / near) : 0,
    ssaoIntensity,
  ]);
  writeRow('direct_ao', true, [
    directLightingStrength,
    screen === undefined ? 0 : 1,
    screen?.width ?? 0,
    screen?.height ?? 0,
  ]);
  writeRow('texture', false, [
    reflectedAbi.directLightSlot.vec4Count,
    textureAddressing?.gridOffset ?? 0,
    textureAddressing?.indexOffset ?? 0,
    textureAddressing?.width ?? 0,
  ]);
  writeRow('cluster_layout', false, [
    clusterGridStrideU32,
    clusterGridCountWordOffsetU32,
    0,
    Math.min(Math.max(directionalLightCount, 0), slotCapacity - binnedLights),
  ]);
  return buf;
}

/** Physical Cluster inputs consumed by the selected View layout. */
export type ClusterViewResources =
  | Pick<
      HdrpStorageBuffers,
      | 'kind'
      | 'clusterUniformBuffer'
      | 'lightDataBuffer'
      | 'clusterGridBuffer'
      | 'lightIndexListBuffer'
    >
  | Pick<HdrpTextureBuffers, 'kind' | 'clusterUniformBuffer' | 'view'>;

export function clusterViewBindings(
  hdrpBuffers: ClusterViewResources,
): import('@forgeax/engine-rhi').BindGroupEntry[] {
  return [
    ...(hdrpBuffers.kind === 'texture'
      ? [bgView(CLUSTER_LIGHT_VIEW_SLOT, hdrpBuffers.view)]
      : [
          bgBuf(CLUSTER_LIGHT_VIEW_SLOT, hdrpBuffers.lightDataBuffer),
          bgBuf(CLUSTER_GRID_VIEW_SLOT, hdrpBuffers.clusterGridBuffer),
          bgBuf(CLUSTER_INDICES_VIEW_SLOT, hdrpBuffers.lightIndexListBuffer),
        ]),
    bgBuf(CLUSTER_PARAMS_VIEW_SLOT, hdrpBuffers.clusterUniformBuffer),
  ];
}

export function createHdrpUnifiedBindGroup(
  runtime: RenderSystemRuntime,
  layout: BindGroupLayout,
  meshStorageBuffer: Buffer,
  meshBindingBytes = runtime.device.caps.storageBuffer
    ? MESH_PER_ENTITY_STRIDE
    : MESH_UBO_FULL_ARRAY_BYTES,
  capture?: (group: BindGroup, descriptor: BindGroupDescriptor) => void,
): BindGroup | null {
  const descriptor: BindGroupDescriptor = {
    label: 'scene-mesh-range',
    layout,
    entries: [bgBuf(0, meshStorageBuffer, 0, meshBindingBytes)],
  };
  const result = createPrimitiveBindGroup(runtime.device, descriptor);
  if (!result.ok) {
    runtime.errorRegistry.fire(result.error);
    return null;
  }
  capture?.(result.value, descriptor);
  return result.value;
}

/**
 * Build the compute-only bind group for ordered cluster membership output.
 * Its group is intentionally separate from the fragment group: the same
 * light-index buffer is read-only in the fragment pipeline but read-write in
 * the producer pipeline, which WebGPU represents with different binding
 * types.
 */
export function createHdrpClusterMembershipBindGroup(
  runtime: RenderSystemRuntime,
  hdrpBuffers: HdrpStorageBuffers,
  layout: BindGroupLayout,
): BindGroup | null {
  const result = runtime.device.createBindGroup({
    label: 'hdrp-cluster-membership-bg',
    layout,
    entries: [
      bgBuf(0, hdrpBuffers.clusterGridBuffer),
      bgBuf(1, hdrpBuffers.lightIndexListBuffer),
      bgBuf(2, hdrpBuffers.clusterUniformBuffer),
      bgBuf(3, hdrpBuffers.lightBoundsBuffer),
    ],
  });
  if (!result.ok) {
    runtime.errorRegistry.fire(result.error);
    return null;
  }
  return result.value;
}
