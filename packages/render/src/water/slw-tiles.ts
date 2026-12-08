import type {
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import { ok, type Result } from '@forgeax/engine-types';
import {
  computeBindGroup,
  createComputeStatePreparation,
  resolvedGraphBuffer,
  resolvedGraphView,
} from '../compute-graph-state';
import { GPU_SHADER_STAGE_COMPUTE } from '../gpu-stage';
import { registerScenePipelinePreparation } from '../record/scene-pipeline-preparation';
import type { RenderPipelineFrame } from '../render-pipeline';

export const WATER_TILE_SIZE = 8;
/** [dispatchX, dispatchY, dispatchZ, pad, drawVertices, drawInstances, firstVertex, firstInstance] */
export const WATER_TILE_INDIRECT_BYTES = 32;
export const WATER_TILE_DRAW_INDIRECT_OFFSET = 16;

const WATER_TILE_RESET_WGSL = `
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

const WATER_TILE_CLASSIFY_COMPACT_WGSL = waterTileClassifyWgsl(true);
const WATER_TILE_CLASSIFY_FULL_WGSL = waterTileClassifyWgsl(false);

export interface WaterTileClassificationResources {
  readonly tileList: GraphBuffer;
  readonly indirect: GraphBuffer;
  readonly tilesX: number;
  readonly tilesY: number;
}

/** Classify 8x8 tiles containing SingleLayerWater pixels and emit indirect trace/draw arguments. */
export function addWaterTileClassificationPasses(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: {
    readonly width: number;
    readonly height: number;
    readonly compact: boolean;
    /** Compact reads GBuffer B (ShadingModel ID 10); Full reads GBuffer A (SLW bit 20). */
    readonly gbufferSource: GraphTextureView;
  },
): Result<WaterTileClassificationResources, RenderGraphError> {
  const tilesX = Math.max(1, Math.ceil(input.width / WATER_TILE_SIZE));
  const tilesY = Math.max(1, Math.ceil(input.height / WATER_TILE_SIZE));
  const tileList = graph.createBuffer('water-tile-list', {
    size: tilesX * tilesY * Uint32Array.BYTES_PER_ELEMENT,
  });
  if (!tileList.ok) return tileList;
  const indirect = graph.createBuffer('water-tile-indirect', {
    size: WATER_TILE_INDIRECT_BYTES,
  });
  if (!indirect.ok) return indirect;

  const prepareReset = createComputeStatePreparation(
    () => WATER_TILE_RESET_WGSL,
    'water_tile_reset',
    [{ binding: 0, visibility: GPU_SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } }],
    'reset_water_tiles',
  );
  const classifyWgsl = input.compact
    ? WATER_TILE_CLASSIFY_COMPACT_WGSL
    : WATER_TILE_CLASSIFY_FULL_WGSL;
  const prepareClassify = createComputeStatePreparation(
    () => classifyWgsl,
    input.compact ? 'water_tile_classify_compact' : 'water_tile_classify_full',
    [
      {
        binding: 0,
        visibility: GPU_SHADER_STAGE_COMPUTE,
        texture: { sampleType: 'uint', viewDimension: '2d' },
      },
      { binding: 1, visibility: GPU_SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
      { binding: 2, visibility: GPU_SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
    ],
    'classify_water_tiles',
  );

  registerScenePipelinePreparation(
    graph,
    (frame) => {
      prepareReset(frame);
      prepareClassify(frame);
      return false;
    },
    'utility',
  );

  const reset = graph.addComputePass('water-tile-reset', {
    accesses: [{ resource: indirect.value, usage: 'storage-write' }],
    encode: ({ pass, frame, resources }) => {
      const state = prepareReset(frame);
      if (state === undefined) return;
      pass.setPipeline(state.pipeline);
      pass.setBindGroup(
        0,
        computeBindGroup(frame, state, [
          {
            binding: 0,
            resource: {
              kind: 'buffer',
              value: { buffer: resolvedGraphBuffer(resources, indirect.value) },
            },
          },
        ]),
      );
      pass.dispatchWorkgroups(1, 1, 1);
    },
  });
  if (!reset.ok) return reset;

  const classify = graph.addComputePass('water-tile-classify', {
    accesses: [
      { resource: input.gbufferSource, usage: 'sampled-read' },
      { resource: tileList.value, usage: 'storage-write' },
      { resource: indirect.value, usage: 'storage-write' },
    ],
    encode: ({ pass, frame, resources }) => {
      const state = prepareClassify(frame);
      if (state === undefined) return;
      pass.setPipeline(state.pipeline);
      pass.setBindGroup(
        0,
        computeBindGroup(frame, state, [
          {
            binding: 0,
            resource: {
              kind: 'textureView',
              value: resolvedGraphView(resources, input.gbufferSource),
            },
          },
          {
            binding: 1,
            resource: {
              kind: 'buffer',
              value: { buffer: resolvedGraphBuffer(resources, tileList.value) },
            },
          },
          {
            binding: 2,
            resource: {
              kind: 'buffer',
              value: { buffer: resolvedGraphBuffer(resources, indirect.value) },
            },
          },
        ]),
      );
      pass.dispatchWorkgroups(tilesX, tilesY, 1);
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
