import type {
  BindingSetId,
  BufferId,
  KernelAssetApi,
  KernelError,
  KernelGraphBufferHandle,
  KernelGraphTextureRef,
  KernelRenderGraphBuilderLike,
  ShaderProgramId,
} from '@forgeax/engine-render-kernel';
import { ok, type Result } from '@forgeax/engine-types';

export const WATER_TILE_SIZE = 8;
/** [dispatchX, dispatchY, dispatchZ, pad, drawVertices, drawInstances, firstVertex, firstInstance] */
export const WATER_TILE_INDIRECT_BYTES = 32;
export const WATER_TILE_COMPUTE_INDIRECT_OFFSET = 0;
export const WATER_TILE_DRAW_INDIRECT_OFFSET = 16;

const GPU_BUF_STORAGE = 0x80;
const GPU_BUF_INDIRECT = 0x100;
const GPU_BUF_COPY_DST = 0x08;

export const WATER_TILE_RESET_WGSL = `
@group(0) @binding(0) var<storage, read_write> indirect: array<u32, 8>;

@compute @workgroup_size(1, 1, 1)
fn reset_water_tiles() {
  indirect[0] = 0u;
  indirect[1] = 1u;
  indirect[2] = 1u;
  indirect[3] = 0u;
  indirect[4] = 6u;
  indirect[5] = 0u;
  indirect[6] = 0u;
  indirect[7] = 0u;
}
`;

function waterTileClassifyWgsl(compact: boolean): string {
  const testPixel = compact
    ? '((textureLoad(gbufferSource, vec2<i32>(pixel), 0).r >> 24u) & 15u) == 10u'
    : '(textureLoad(gbufferSource, vec2<i32>(pixel), 0).g & (1u << 20u)) != 0u';
  return `
@group(0) @binding(0) var gbufferSource: texture_2d<u32>;
@group(0) @binding(1) var<storage, read_write> tileList: array<u32>;
@group(0) @binding(2) var<storage, read_write> indirect: array<atomic<u32>, 8>;

var<workgroup> tileHasWater: atomic<u32>;

@compute @workgroup_size(8, 8, 1)
fn classify_water_tiles(
  @builtin(workgroup_id) groupId: vec3<u32>,
  @builtin(local_invocation_id) localId: vec3<u32>,
  @builtin(local_invocation_index) localIndex: u32,
) {
  if (localIndex == 0u) {
    atomicStore(&tileHasWater, 0u);
  }
  workgroupBarrier();

  let dims = textureDimensions(gbufferSource, 0);
  let pixel = groupId.xy * 8u + localId.xy;
  if (pixel.x < dims.x && pixel.y < dims.y) {
    if (${testPixel}) {
      atomicOr(&tileHasWater, 1u);
    }
  }
  workgroupBarrier();

  if (localIndex == 0u && atomicLoad(&tileHasWater) != 0u) {
    let slot = atomicAdd(&indirect[0], 1u);
    atomicAdd(&indirect[5], 1u);
    tileList[slot] = (groupId.x & 0xffffu) | ((groupId.y & 0xffffu) << 16u);
  }
}
`;
}

export const WATER_TILE_CLASSIFY_COMPACT_WGSL = waterTileClassifyWgsl(true);
export const WATER_TILE_CLASSIFY_FULL_WGSL = waterTileClassifyWgsl(false);

export interface WaterTileClassificationResources {
  readonly tileList: KernelGraphBufferHandle;
  readonly indirect: KernelGraphBufferHandle;
  readonly tilesX: number;
  readonly tilesY: number;
}

export interface WaterTileClassifierOptions {
  /** When `false` (WebGL2), tile classification compute passes are skipped cleanly. */
  readonly supportsCompute?: boolean | undefined;
}

export interface WaterTileClassifierState {
  readonly supportsCompute: boolean;
  ensureShaders(
    compact: boolean,
  ): Result<
    { readonly resetShader: ShaderProgramId; readonly classifyShader: ShaderProgramId },
    KernelError
  >;
  ensureBuffers(
    tileListBytes: number,
  ): Result<{ readonly tileListId: BufferId; readonly indirectId: BufferId }, KernelError>;
  /** Releases persistent tile buffers when water is no longer active (iOS memory trimming). */
  trimRetired(): void;
  dispose(): void;
}

/** Persistent zero-allocation state for UE5 8x8 SingleLayerWater tile classification on `render-kernel`. */
export function createWaterTileClassifierState(
  assets: KernelAssetApi,
  options: WaterTileClassifierOptions = {},
): WaterTileClassifierState {
  const supportsCompute = options.supportsCompute !== false;
  let resetShader: ShaderProgramId | undefined;
  let classifyCompactShader: ShaderProgramId | undefined;
  let classifyFullShader: ShaderProgramId | undefined;
  let tileListId: BufferId | undefined;
  let tileListCapacity = 0;
  let indirectId: BufferId | undefined;
  let usedThisEpoch = false;

  function ensureShaders(compact: boolean) {
    if (resetShader === undefined) {
      const r = assets.registerShaderProgram({
        code: WATER_TILE_RESET_WGSL,
        computeEntryPoint: 'reset_water_tiles',
        layoutFamilyId: 0,
        label: 'water_tile_reset',
      });
      if (!r.ok) return r;
      resetShader = r.value;
    }
    if (compact) {
      if (classifyCompactShader === undefined) {
        const c = assets.registerShaderProgram({
          code: WATER_TILE_CLASSIFY_COMPACT_WGSL,
          computeEntryPoint: 'classify_water_tiles',
          layoutFamilyId: 0,
          label: 'water_tile_classify_compact',
        });
        if (!c.ok) return c;
        classifyCompactShader = c.value;
      }
      return ok({ resetShader, classifyShader: classifyCompactShader });
    }
    if (classifyFullShader === undefined) {
      const c = assets.registerShaderProgram({
        code: WATER_TILE_CLASSIFY_FULL_WGSL,
        computeEntryPoint: 'classify_water_tiles',
        layoutFamilyId: 0,
        label: 'water_tile_classify_full',
      });
      if (!c.ok) return c;
      classifyFullShader = c.value;
    }
    return ok({ resetShader, classifyShader: classifyFullShader });
  }

  function ensureBuffers(tileListBytes: number) {
    usedThisEpoch = true;
    const needed = Math.max(4, tileListBytes);
    if (tileListId === undefined || tileListCapacity < needed) {
      if (tileListId !== undefined) assets.destroyBuffer(tileListId);
      const created = assets.createBuffer({
        size: needed,
        usage: GPU_BUF_STORAGE | GPU_BUF_COPY_DST,
        label: 'water-tile-list',
      });
      if (!created.ok) return created;
      tileListId = created.value;
      tileListCapacity = needed;
    }
    if (indirectId === undefined) {
      const created = assets.createBuffer({
        size: WATER_TILE_INDIRECT_BYTES,
        usage: GPU_BUF_STORAGE | GPU_BUF_INDIRECT | GPU_BUF_COPY_DST,
        label: 'water-tile-indirect',
      });
      if (!created.ok) return created;
      indirectId = created.value;
    }
    return ok({ tileListId, indirectId });
  }

  function trimRetired(): void {
    if (!usedThisEpoch) {
      if (tileListId !== undefined) {
        assets.destroyBuffer(tileListId);
        tileListId = undefined;
        tileListCapacity = 0;
      }
      if (indirectId !== undefined) {
        assets.destroyBuffer(indirectId);
        indirectId = undefined;
      }
    }
    usedThisEpoch = false;
  }

  function dispose(): void {
    if (tileListId !== undefined) {
      assets.destroyBuffer(tileListId);
      tileListId = undefined;
      tileListCapacity = 0;
    }
    if (indirectId !== undefined) {
      assets.destroyBuffer(indirectId);
      indirectId = undefined;
    }
    if (resetShader !== undefined) {
      assets.destroyShaderProgram(resetShader);
      resetShader = undefined;
    }
    if (classifyCompactShader !== undefined) {
      assets.destroyShaderProgram(classifyCompactShader);
      classifyCompactShader = undefined;
    }
    if (classifyFullShader !== undefined) {
      assets.destroyShaderProgram(classifyFullShader);
      classifyFullShader = undefined;
    }
  }

  return { supportsCompute, ensureShaders, ensureBuffers, trimRetired, dispose };
}

export interface WaterTileClassificationInput<Frame = unknown> {
  readonly state: WaterTileClassifierState;
  readonly width: number;
  readonly height: number;
  readonly compact: boolean;
  /** Compact reads GBuffer B (ShadingModel ID 10); Full reads GBuffer A (SLW bit 20). */
  readonly gbufferSource: KernelGraphTextureRef;
  /** When `false` (WebGL2), skips compute tile classification and returns `ok(undefined)`. */
  readonly supportsCompute?: boolean | undefined;
  readonly when?: ((frame: Frame) => boolean) | undefined;
}

/** Classify 8x8 tiles containing SingleLayerWater pixels and emit indirect trace/draw arguments. */
export function addWaterTileClassificationPasses<Frame>(
  graph: KernelRenderGraphBuilderLike<Frame>,
  input: WaterTileClassificationInput<Frame> & { readonly supportsCompute?: true },
): Result<WaterTileClassificationResources, KernelError>;
export function addWaterTileClassificationPasses<Frame>(
  graph: KernelRenderGraphBuilderLike<Frame>,
  input: WaterTileClassificationInput<Frame> & { readonly supportsCompute: false },
): Result<undefined, KernelError>;
export function addWaterTileClassificationPasses<Frame>(
  graph: KernelRenderGraphBuilderLike<Frame>,
  input: WaterTileClassificationInput<Frame>,
): Result<WaterTileClassificationResources | undefined, KernelError>;
export function addWaterTileClassificationPasses<Frame>(
  graph: KernelRenderGraphBuilderLike<Frame>,
  input: WaterTileClassificationInput<Frame>,
): Result<WaterTileClassificationResources | undefined, KernelError> {
  const useCompute = (input.supportsCompute ?? input.state.supportsCompute) !== false;
  if (!useCompute) return ok(undefined);

  const tilesX = Math.max(1, Math.ceil(input.width / WATER_TILE_SIZE));
  const tilesY = Math.max(1, Math.ceil(input.height / WATER_TILE_SIZE));
  const shadersRes = input.state.ensureShaders(input.compact);
  if (!shadersRes.ok) return shadersRes;
  const bufsRes = input.state.ensureBuffers(tilesX * tilesY * Uint32Array.BYTES_PER_ELEMENT);
  if (!bufsRes.ok) return bufsRes;

  const { resetShader, classifyShader } = shadersRes.value;
  const { tileListId, indirectId } = bufsRes.value;

  const tileList = graph.importBuffer('water-tile-list', () => tileListId);
  if (!tileList.ok) return tileList;
  const indirect = graph.importBuffer('water-tile-indirect', () => indirectId);
  if (!indirect.ok) return indirect;

  let resetBg: BindingSetId = 0 as BindingSetId;
  const reset = graph.addComputePass('water-tile-reset', {
    ...(input.when === undefined ? {} : { when: input.when }),
    bufferWrites: [indirect.value],
    prepare: (_frame, res) => {
      resetBg = res.beginBindingSet().bindBuffer(0, res.buffer(indirect.value)).finish();
    },
    encode: (pass) => {
      pass.dispatch(resetShader, resetBg, 0, 0, 1, 1, 1);
    },
  });
  if (!reset.ok) return reset;

  let classifyBg: BindingSetId = 0 as BindingSetId;
  const classify = graph.addComputePass('water-tile-classify', {
    ...(input.when === undefined ? {} : { when: input.when }),
    textureReads: [input.gbufferSource],
    bufferWrites: [tileList.value, indirect.value],
    prepare: (_frame, res) => {
      const b = res.beginBindingSet();
      res.bindTexture(b, 0, input.gbufferSource);
      b.bindBuffer(1, res.buffer(tileList.value));
      b.bindBuffer(2, res.buffer(indirect.value));
      classifyBg = b.finish();
    },
    encode: (pass) => {
      pass.dispatch(classifyShader, classifyBg, 0, 0, tilesX, tilesY, 1);
    },
  });
  if (!classify.ok) return classify;

  return ok({
    tileList: tileList.value,
    indirect: indirect.value,
    tilesX,
    tilesY,
  });
}
