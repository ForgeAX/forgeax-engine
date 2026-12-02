import {
  type BindGroup,
  type BindGroupLayout,
  type Buffer,
  type RenderPipeline,
  type Result,
  RhiError,
  type RhiRenderPassEncoder,
  type TextureView,
} from '@forgeax/engine-rhi';
import {
  type MaterialSurfacePassKind,
  ok,
  type PassKind,
  type PrimitiveTopology,
} from '@forgeax/engine-types';
import { waterBodyOwnerKey } from '@forgeax/engine-water';
import { bgBuf, bgView, getOrInit } from '../assembly/bgl-helpers';
import {
  MaterialPipelineRequestCache,
  type MaterialPipelineRequestFacts,
} from '../assembly/material/pipeline-request-cache';
import { meshSsboBufferBinding } from '../assembly/mesh-ssbo-grow';
import type { ViewportHitDraw } from '../assembly/viewport-hit-proxy';
import type { MeshGpuRange } from '../device/gpu-residency';
import { PassMeshVertexBindings } from '../device/mesh-vertex-streams';
import { dynamicCapacity, shouldShrinkCapacity } from '../dynamic-capacity';
import { viewForPipeline } from '../environment/bindings';
import { gpuDrivenSourceDrawItemIndex } from '../extract/gpu-driven';
import { FrameKeyRoster } from '../frame-key-roster';
import { issuedSectionIndex } from '../gpu-driven/source-draw-indices';
import { GpuBuffer } from '../gpu-resource';
import { GPU_SCENE_LAYOUTS } from '../gpu-scene-schema';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_STORAGE,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../gpu-usage';
import type {
  InstanceBufferCacheEntry,
  InstanceBufferCacheKey,
  InstanceBufferChunkKey,
} from '../instance-buffer-cache';
import { type InstanceOrdinalOrder, SAME_INSTANCE_ORDINALS } from '../instance-generations';
import {
  type InstanceCollectionFailureCode,
  type InstanceDirtyRange,
  type InstancePreviousPairing,
  type InstanceSubmissionLane,
  instancePreviousPairing,
  planInstanceUpload,
} from '../instances';
import { materialAlphaMask } from '../material-alpha-mask';
import { type MaterialProgramInputs, waterProgramEntryPoints } from '../material-program-inputs';
import { MATERIAL_RASTER_ALPHA_MASK, ownedMaterialRasterFlags } from '../material-resource';
import {
  createPbrSkinMeshBindGroupEntries,
  isStandardPbrMaterialShader,
  pbrSkinMeshDynamicOffsets,
  projectedStandardMaterialLayout,
  standardPipelineMaterialLayoutIndex,
} from '../pbr-pipeline';
import { materialRasterSource } from '../pipeline-builder';
import { pipelineStripIndexFormat, renderStateHash } from '../pipeline-spec';
import {
  POINTS_LINES_MATERIAL_SHADER_ID,
  type PointsLinesRecordPlan,
} from '../points-lines/record';
import { createPrimitiveBindGroup, primitiveForPipeline } from '../reflection/primitive-bindings';
import type { RenderRecordPhase } from '../render-contract';
import type { RenderPipelineGpuDrivenFilter } from '../render-pipeline';
import type {
  DispatchEntry,
  DispatchList,
  MaterialSnapshot,
  RenderableSnapshot,
} from '../render-system-extract';
import { markPipelinePreparationPending } from '../render-system-presentation';
import type { FrameList } from '../scene/frame-list';
import {
  PROBE_BLEND_RECORD_BYTE_SIZE,
  type ProbeBlendRecord,
  probeBlendRecordOffset,
} from '../scene/probe-blend-record';
import { waterGpuMeshDrawBuffers } from '../water/gpu-mesh-draw';
import { waterMaterialReadsBakedSource } from '../water/material-admission';
import {
  requireWaterMaterialBakedSources,
  waterMaterialBakedSourceBindings,
  waterMaterialFrameDynamicOffsets,
  waterMaterialSystemBindGroup,
} from '../water/wave-material';
import { renderWorldFor } from '../world/render-world';
import type {
  WaterBakedDrawBindingReceipt,
  WaterBakedSourceDrawReceipt,
} from '../world/view-draw-receipt';
import { recordContext } from '../world/view-record-context';
import { cpuInstanceLodDraws } from './cpu-lod';
import {
  drawPositionAt,
  RecordingDrawRow,
  recordingDrawPose,
  recordingDrawReflected,
  recordingDrawRowAt,
  visitDrawPositions,
  visitRecordingDrawRows,
  visitSubmittedDrawRows,
} from './draw-row-pages';
import { createFoldedDrawRecorder, resolveFoldInstanceBuffer } from './fold-instance-buffer';
import { meshBufferBindGroup } from './frame-lighting';
import {
  type DrawRows,
  getOpaqueResourceIdentity,
  instanceCollectionCacheKey,
  type ValidatedRenderable,
} from './frame-snapshot';
import { PassMeshBindGroup, rasterMaterialOffset } from './geometry-bind-offsets';
import {
  createGeometryPipelineRequests,
  drawVertexLayout,
  type GeometryPipelineRequestOptions,
  geometryPipelineRequestContext,
  prepareGeometryPipelineRequests,
  resolveOitDrawEntry,
} from './geometry-pipeline-requests';
import { countDirectGeometry } from './geometry-recording';
import { type RenderableDrawReceipt, selectSubmittedMaterialProgram } from './gpu-draw-receipts';
import {
  type MainPassMaterialBindingResolver,
  type MaterialBindingAddress,
  selectMaterialGroup2,
} from './main-pass-material';
import {
  includeMaterialPass,
  type MaterialHandles,
  MaterialPasses,
  type MaterialPassLookup,
  type MaterialSelectionRows,
  type PreparedGeometryMaterialPasses,
} from './material-pass-groups';
import { materialFromSubmittedSlots, submittedMaterialRow } from './material-pass-selection';
import {
  type FoldDraw,
  getOrCreateFromChain,
  INSTANCE_STORAGE_STRIDE_FLOATS,
  INSTANCE_UBO_FULL_ARRAY_BYTES,
  instanceStoragePairing,
  MAX_UNIFORM_INSTANCES,
  MESH_PER_ENTITY_STRIDE,
  MESH_UBO_FULL_ARRAY_BYTES,
  MeshDrawUploads,
  meshDrawSlot,
  packInstanceStorageRange,
} from './mesh-ssbo';
import { ordinaryMaterialViewGroup } from './ordinary-material-depth';
import { ensureProbeBlendRecordBuffer } from './probe-blend-buffer';
import type { _InternalRenderPipelineContext, MaterialShaderPipelineEntry } from './render-context';
import type { SkinTaskBinding } from './skin-tasks';
import { resolveSpriteInstanceDraws } from './sprite-instance-buffer';
import { selectStandardForwardScreenEntry } from './standard-opaque-entry';
import { submeshRange } from './submesh-range';
import { POINTS_LINES_VIEW_SLOT_STRIDE, writePointsLinesViewUbo } from './view-ubo';

export { effectiveMaterialLayoutIdentity } from '../material-layout-facts';
export {
  authoredTransparentDepthWrite,
  geometryRenderStateForPass,
  isHdrGeometryTarget,
  resolveGeometryMaterialVariantSet,
  variantSetForCoveragePass,
} from './geometry-pipeline-requests';
export { sameOpaqueTemporalDraw } from './material-pass-groups';

const EMPTY_MATERIAL_DRAWS: readonly DispatchEntry[] = Object.freeze([]);
const EMPTY_ORDER = new Uint32Array(0);
const SELECTED = -1;
const unavailable = (expected: string, hint: string) => RhiError.unavailable(expected, hint);
const unwrapRhi = <T>(r: Result<T, RhiError>) => {
  if (!r.ok) throw r.error;
  return r.value;
};

/** Resolve the same physical stream for surface, depth and caster draws. */
export function geometryVertexBuffer(
  runtime: Pick<_InternalRenderPipelineContext['runtime'], 'viewOwner' | 'errorRegistry'>,
  entry: ValidatedRenderable,
) {
  const gpuVertex = entry.source.gpuVertexSource;
  if (!gpuVertex) return entry.mesh.vertexBuffer.handle;
  const output = runtime.viewOwner?.preparedResolver.gpuWork.resolveNamedBuffer(
    gpuVertex.feature,
    gpuVertex.resource,
  );
  if (!output || output.size < entry.mesh.vboBytes || (output.physicalUsage & 32) === 0) {
    runtime.errorRegistry.fire(
      unavailable(
        'current feature vertex output matches the actual MeshAsset layout and extent',
        'prepare the declared storage/vertex buffer through the native RenderFeature before rendering this mesh',
      ),
    );
    return undefined;
  }
  return output.buffer;
}

/** One active geometry pass borrows this workspace for its alternate recording order. */
export class GeometryDrawOrder {
  private readonly remaining = new FrameKeyRoster<number, number>((source) => source);
  private positions = EMPTY_ORDER;
  private count = 0;
  private peak = 0;
  private frame = -1;

  admitPass(frame: number, rows: number): void {
    if (frame !== this.frame) {
      if (shouldShrinkCapacity(Math.max(this.peak, rows), this.positions.length)) {
        this.positions = EMPTY_ORDER;
        this.remaining.reset();
      }
      this.peak = 0;
      this.frame = frame;
    }
    this.peak = Math.max(this.peak, rows);
  }

  private readonly index = (source: number, position: number) => {
    if (!this.remaining.replace(source, position)) this.remaining.add(source, position);
  };

  prepare(
    rows: DrawRows,
    passes: Pick<MaterialPassLookup, 'size' | 'keys'>,
  ): GeometryDrawOrder | undefined {
    this.count = 0;
    if (passes.size === rows.length) {
      let ordinal = 0;
      for (const key of passes.keys()) {
        if (drawPositionAt(rows, ordinal) !== key) break;
        ordinal++;
      }
      if (ordinal === rows.length) return undefined;
    }
    if (this.positions.length < rows.length)
      this.positions = new Uint32Array(dynamicCapacity(rows.length));
    const { remaining, positions } = this;
    try {
      visitDrawPositions(rows, this.index);
      for (const key of passes.keys()) {
        const position = remaining.get(key);
        if (position === undefined || position === SELECTED) continue;
        positions[this.count++] = position;
        remaining.replace(key, SELECTED);
      }
      for (let i = 0; i < remaining.size; i++) {
        const position = remaining.versionAt(i);
        if (position !== SELECTED) positions[this.count++] = position;
      }
    } finally {
      remaining.clear();
    }
    return this;
  }

  at(index: number): number {
    return index < this.count ? (this.positions[index] as number) : index;
  }
}

export type GeometryInstanceDraw = {
  readonly instanceBuffer: Buffer;
  readonly instanceBindGroup: BindGroup;
  readonly probeBuffer?: Buffer;
  /** -1 means the no-probe layout and therefore no dynamic offset. */
  readonly probeOffset: number;
  readonly dynamicOffsets?: readonly number[];
  readonly instanceCount: number;
  readonly firstInstanceOrdinal?: number;
  readonly firstInstance?: number;
  readonly lodLevel?: number;
  readonly range?: MeshGpuRange;
  readonly surfaceFrameBase?: number;
  readonly surfaceMemberIds?: readonly string[];
};

type GeometryBindingState = {
  pipeline: RenderPipeline | null;
  instancesBuffer: Buffer | null;
  instanceBindGroup: BindGroup | null;
  readonly instanceOffsets: number[];
};

type GeometryRecordProfileSegment = 'material-bind-groups' | 'pipeline-selection' | 'draw-submit';

function gpuDrivenDrawIndicesBySubmesh(
  source: RenderableSnapshot,
  mesh: ValidatedRenderable['mesh'],
  indices: (number | undefined)[],
) {
  const draws = source.gpuDrivenDraws;
  if (!draws?.length) return undefined;
  indices.length = 0;
  let hasStable = false;
  // Indexed loops: entries() tuples allocated per draw for every renderable.
  for (let i = 0; i < draws.length; i++) {
    const idx = draws[i]?.drawItemIndex;
    if (idx === undefined) continue;
    hasStable = true;
    if (mesh.submeshes[idx] !== undefined && Number.isInteger(idx) && idx >= 0) indices[idx] = i;
  }
  if (hasStable) return indices;
  // Legacy snapshots predating drawItemIndex are matched by their compact
  // geometry facts. New extracted snapshots never take this path.
  let nonIndexedFirst = 0;
  let drawCursor = 0;
  for (let i = 0; i < mesh.submeshes.length; i++) {
    const sm = mesh.submeshes[i];
    if (!sm) continue;
    const first = mesh.indexed ? sm.indexOffset : nonIndexedFirst;
    const count = mesh.indexed ? sm.indexCount : sm.vertexCount;
    if (!mesh.indexed) nonIndexedFirst += sm.vertexCount;
    const draw = draws[drawCursor];
    if (
      draw &&
      draw.first === first &&
      draw.count === count &&
      draw.materialSlot === sm.materialSlot &&
      draw.topology === sm.topology
    ) {
      indices[i] = drawCursor++;
    }
  }
  return indices;
}

export function recordIblPipelineBinding(
  c: _InternalRenderPipelineContext,
  material: MaterialSnapshot,
  pipeline: RenderPipeline,
  materialGroup: BindGroup,
  layoutIndex?: number,
  raster?: MaterialShaderPipelineEntry['rasterMaterialLayout'],
): void {
  const observation = c.frameState.iblBindings;
  if (observation === undefined || !isStandardPbrMaterialShader(material.materialShaderId)) return;
  const shader = material.materialShaderId ?? 'forgeax::default-standard-pbr';
  const selectedRaster = raster?.shader === shader ? raster : undefined;
  const materialBgl =
    selectedRaster?.layout ??
    projectedStandardMaterialLayout(
      c.pipelineState.materialBindGroupLayout,
      layoutIndex ?? standardPipelineMaterialLayoutIndex(pipeline),
    ) ??
    c.runtime.getMaterialBindGroupLayout?.(shader) ??
    c.pipelineState.materialBindGroupLayout;
  observation.draw(
    getOpaqueResourceIdentity(pipeline),
    getOpaqueResourceIdentity(materialBgl),
    getOpaqueResourceIdentity(materialGroup),
    shader,
    material.materialParamSchema,
    c.frameState.frameNumber,
    selectedRaster?.schema,
  );
}

const geometryRecordPhase = (passKind: PassKind, segment: GeometryRecordProfileSegment) =>
  `record/graph-execute/${passKind === 'deferred' ? 'g-buffer' : 'forward'}/${segment}` as RenderRecordPhase;

/** Color, depth and shadow draws bind the same generation-qualified water closure. */
export function waterGeometryGroup2(
  c: _InternalRenderPipelineContext,
  source: RenderableSnapshot,
  meshBinding: { readonly buffer: Buffer; readonly byteOffset: number },
  layout: BindGroupLayout,
  inputs: MaterialProgramInputs | undefined,
  gpu: ReturnType<typeof waterGpuMeshDrawBuffers>,
) {
  const entryPoints = waterProgramEntryPoints(inputs);
  if (!entryPoints)
    throw unavailable(
      'certified Water system inputs of the admitted compiled program',
      'retain compiled reads and the matching water-frame/3 receipt with the pipeline',
    );
  const water = c.resolveWaterMaterialDrawBinding?.(source);
  if (!water)
    throw unavailable(
      'same-view wave/WaterInfo binding and current Body row for the selected deformation',
      'prepare the generation-qualified Water material closure before recording this draw',
    );
  const fb = water.frameBindings;
  const sourceIndices =
    source.waterGpuMesh === undefined
      ? water.sourceBodyIndices
      : (() => {
          const owner = source.waterOwner ?? source.waterMeshTiles;
          if (!owner)
            throw unavailable(
              'generation-qualified Water GPU mesh owner identity',
              'record GPU WaterMesh draws from the selected Zone owner',
            );
          return source.waterGpuMesh.sourceBodies.map((body) => {
            const key = waterBodyOwnerKey(
              owner.worldIdentity,
              body.guid,
              body.generation,
              owner.zoneGeneration,
            );
            const index = fb.bodyIndices.get(key);
            if (index === undefined || fb.bodyGenerations.get(key) !== body.generation)
              throw unavailable(
                'generation-qualified WaveParam rows for all GPU Water material sources',
                'prepare the exact same-frame Water body closure',
              );
            return index;
          });
        })();
  requireWaterMaterialBakedSources(fb, sourceIndices, inputs);
  const descriptorBufferIdentity = getOpaqueResourceIdentity(fb.bakedDescriptorBuffer as object);
  const sampleBufferIdentity = getOpaqueResourceIdentity(fb.bakedSamplesBuffer as object);
  const frameMeta = {
    viewIdentity: fb.viewIdentity,
    frameGeneration: fb.frameGeneration,
    deviceGeneration: fb.deviceGeneration,
  };
  const bakedSources: WaterBakedSourceDrawReceipt[] = waterMaterialBakedSourceBindings(
    fb,
    sourceIndices,
  ).map(({ source: s, ...binding }) =>
    Object.freeze({
      worldIdentity: s.worldIdentity,
      bodyIndex: s.bodyIndex,
      bodyGuid: s.bodyGuid,
      bodyGeneration: s.bodyGeneration,
      zoneGeneration: s.zoneGeneration,
      descriptorRange: s.descriptorRange,
      sampleRange: s.sampleRange,
      binding: Object.freeze({
        ...binding,
        descriptorBufferIdentity,
        sampleBufferIdentity,
        descriptorBufferByteLength: fb.bakedDescriptorBytes.byteLength,
        sampleBufferByteLength: fb.bakedSampleBytes.byteLength,
        ...frameMeta,
      }),
      ...(s.lineage === undefined ? {} : { lineage: s.lineage }),
    }),
  );
  const meshInstOffset = gpu?.headerOffset ?? water.waterMeshInstanceDynamicOffset;
  const meshInstSize = gpu?.bindingBytes ?? fb.waterMeshInstanceBindingSize;
  const drawBinding: WaterBakedDrawBindingReceipt = Object.freeze({
    ...frameMeta,
    drawDataBufferIdentity: getOpaqueResourceIdentity(fb.drawDataBuffer as object),
    drawDataDynamicOffset: water.dynamicOffset,
    ...(water.waterInfoDynamicOffset === undefined
      ? {}
      : { waterInfoDynamicOffset: water.waterInfoDynamicOffset }),
    waterMeshInstanceBufferIdentity: getOpaqueResourceIdentity(
      (gpu?.tiles.buffer ?? fb.waterMeshInstanceBuffer) as object,
    ),
    waterMeshInstanceBufferByteLength: gpu?.tiles.size ?? fb.waterMeshInstanceBytes.byteLength,
    waterMeshInstanceDynamicOffset: meshInstOffset,
    waterMeshInstanceRange: Object.freeze([meshInstOffset, meshInstOffset + meshInstSize]) as [
      number,
      number,
    ],
    bakedDescriptorBufferIdentity: descriptorBufferIdentity,
    bakedSamplesBufferIdentity: sampleBufferIdentity,
  });
  const group = waterMaterialSystemBindGroup(c.runtime.device, layout, fb, entryPoints, {
    mesh: {
      buffer: meshBinding.buffer,
      size: c.runtime.device.caps.storageBuffer
        ? MESH_PER_ENTITY_STRIDE
        : MESH_UBO_FULL_ARRAY_BYTES,
    },
    tiles: gpu === undefined ? undefined : { buffer: gpu.tiles.buffer, size: gpu.bindingBytes },
  });
  return {
    group,
    offsets: [
      meshBinding.byteOffset,
      ...waterMaterialFrameDynamicOffsets(
        {
          ...(water.waterInfoDynamicOffset === undefined
            ? {}
            : { waterInfo: water.waterInfoDynamicOffset }),
          body: water.dynamicOffset,
          mesh: meshInstOffset,
        },
        entryPoints,
        fb.waterInfoTextureView !== undefined,
      ),
    ],
    readsBakedSource: waterMaterialReadsBakedSource(inputs),
    baked: Object.freeze({
      sourceBodyIndices: Object.freeze([...sourceIndices]),
      bakedSources: Object.freeze(bakedSources),
      ...frameMeta,
      drawBinding,
    }),
  };
}

interface DrawPipelineSelection {
  readonly pipeline: RenderPipeline | null;
  readonly material: MaterialShaderPipelineEntry | null;
  readonly probeBlend: boolean;
  readonly viewOffset: number;
  readonly shader: string | undefined;
  readonly sceneDirect: boolean;
  /** This recording's physical group, first bound after material readiness. */
  viewGroup: BindGroup | null | undefined;
}

/** Classes beyond the ordinary high-water budget are owned by the current pass. */
const RETAINED_PASS_PIPELINE_CLASSES = 128;
type MutableDrawPipelineSelection = {
  -readonly [K in keyof DrawPipelineSelection]: DrawPipelineSelection[K];
};

export class GeometryPassWorkspace {
  inUse = false;
  readonly drawOrder = new GeometryDrawOrder();
  readonly recordingRow = new RecordingDrawRow();
  readonly drawPipelines = new MaterialPipelineRequestCache<DrawPipelineSelection | false>(
    Infinity,
    RETAINED_PASS_PIPELINE_CLASSES,
  );
  readonly drawFacts: MaterialPipelineRequestFacts = [];
  readonly materialPipelines = new MaterialPipelineRequestCache<MaterialShaderPipelineEntry>(
    Infinity,
    RETAINED_PASS_PIPELINE_CLASSES,
  );
  readonly materialFacts: MaterialPipelineRequestFacts = [];
  readonly bindOffsetWord = new Uint32Array(1);
  readonly pointsLinesOffsets = new Uint32Array(2);
  readonly meshGroup2DynamicOffsets = [0];
  readonly materialAddress: MaterialBindingAddress = {
    byteOffset: 0,
    dynamicOffsetCount: 1,
    reflection: undefined,
  };
  private readonly selections: MutableDrawPipelineSelection[] = [];
  private used = 0;
  prevFacts: Readonly<MaterialPipelineRequestFacts> = this.drawFacts;
  prevMaterial: MaterialSnapshot | undefined;
  prevState: MaterialSnapshot['renderState'];
  prevSelection: DrawPipelineSelection | false | undefined;

  matchesPrevious(
    m: MaterialSnapshot,
    s: MaterialSnapshot['renderState'],
    flags: number,
    layout: ValidatedRenderable['mesh']['layoutProjection'],
    strip: GPUIndexFormat | undefined,
    topo: PrimitiveTopology,
    shader: string | undefined,
    vs: string | undefined,
    fs: string | undefined,
    variant: string | undefined,
  ) {
    const f = this.prevFacts;
    return (
      this.prevSelection !== undefined &&
      this.prevMaterial === m &&
      this.prevState === s &&
      f[1] === flags &&
      f[2] === layout &&
      f[3] === strip &&
      f[4] === topo &&
      f[5] === shader &&
      f[7] === vs &&
      f[8] === fs &&
      f[9] === variant
    );
  }

  lookupDraw(
    material: MaterialSnapshot,
    state: MaterialSnapshot['renderState'],
    flags: number,
    layout: ValidatedRenderable['mesh']['layoutProjection'],
    strip: GPUIndexFormat | undefined,
    topo: PrimitiveTopology,
    shader: string | undefined,
    vs: string | undefined,
    fs: string | undefined,
    variant: string | undefined,
    materialFlags: number | undefined,
  ) {
    const f = this.drawFacts;
    f[0] = materialFlags === undefined ? material : undefined;
    f[1] = flags;
    f[2] = layout;
    f[3] = strip;
    f[4] = topo;
    f[5] = shader;
    f[6] = materialFlags !== undefined && state !== undefined ? renderStateHash(state) : state;
    f[7] = vs;
    f[8] = fs;
    f[9] = variant;
    if (materialFlags !== undefined) {
      f[10] = material.standardTextureMask;
      f[11] = material.surfaceModel;
      f[12] = materialFlags;
    } else f.length = 10;
    return this.drawPipelines.get(f);
  }

  rememberDraw(
    facts: Readonly<MaterialPipelineRequestFacts>,
    material: MaterialSnapshot,
    state: MaterialSnapshot['renderState'],
    selection: DrawPipelineSelection | false,
  ) {
    this.prevFacts = facts;
    this.prevMaterial = material;
    this.prevState = state;
    this.prevSelection = selection;
    return selection;
  }

  selection(source: Omit<DrawPipelineSelection, 'viewGroup'>): DrawPipelineSelection {
    const index = this.used;
    if (index >= RETAINED_PASS_PIPELINE_CLASSES) return { ...source, viewGroup: undefined };
    this.used++;
    const held = this.selections[index];
    if (held === undefined) {
      const created = { ...source, viewGroup: undefined };
      this.selections[index] = created;
      return created;
    }
    Object.assign(held, source);
    held.viewGroup = undefined;
    return held;
  }

  release(): void {
    this.recordingRow.clear();
    this.drawPipelines.clear();
    this.materialPipelines.clear();
    this.drawFacts.fill(undefined);
    this.materialFacts.fill(undefined);
    this.prevFacts = this.drawFacts;
    this.prevMaterial = this.prevState = this.prevSelection = undefined;
    delete this.materialAddress.capture;
    this.materialAddress.reflection = undefined;
    this.materialAddress.byteOffset = 0;
    this.materialAddress.dynamicOffsetCount = 1;
    for (let i = 0; i < this.used; i++) {
      const held = this.selections[i] as MutableDrawPipelineSelection;
      held.pipeline = held.material = null;
      held.shader = held.viewGroup = undefined;
    }
    this.used = 0;
    this.inUse = false;
  }
}

const REFLECTED_DRAW = 4;

/** These pipeline axes belong to the row and apply to every issued submesh pass. */
function rowPipelineFlags(entry: ValidatedRenderable) {
  const s = entry.source;
  return (
    (s.skinBinding !== undefined ? 1 : 0) |
    (s.probeBlendRecord !== undefined ? 2 : 0) |
    (recordingDrawReflected(entry) ? REFLECTED_DRAW : 0) |
    (s.spriteInstances !== undefined ? 8 : 0)
  );
}

type WaterBakedSubmission = ReturnType<typeof waterGeometryGroup2>['baked'];

/** An actual Water draw owns the exact submitted baked source lineage. */
function waterBakedDrawFact(
  entry: ValidatedRenderable,
  submesh: number,
  material: MaterialSnapshot,
  shader: string | undefined,
  passIndex: number | undefined,
  baked: WaterBakedSubmission,
  graphGeneration: number,
): NonNullable<RenderableDrawReceipt['waterBaked']> {
  const { source, mesh } = entry;
  const pub = material.materialPublication;
  const id = pub?.identity;
  const owner = source.waterOwner ?? source.waterMeshTiles;
  const prog = selectSubmittedMaterialProgram(
    pub?.programs,
    passIndex !== undefined,
    passIndex ?? 0,
    shader,
  );
  return Object.freeze({
    entityKey: source.entityKey,
    submeshIndex: submesh,
    materialSlot: mesh.submeshes[submesh]?.materialSlot ?? -1,
    viewIdentity: baked.viewIdentity,
    frameId: baked.frameGeneration,
    deviceGeneration: baked.deviceGeneration,
    graphGeneration,
    drawKey: owner?.drawKey ?? '',
    ownerWorldIdentity: owner?.worldIdentity ?? '',
    drawBinding: baked.drawBinding,
    materialIdentity: Object.freeze({
      materialGuid: id?.materialGuid ?? '',
      publicationGeneration: id?.publicationGeneration ?? -1,
      ...(id?.specializationKey === undefined ? {} : { specializationKey: id.specializationKey }),
      ...(id?.artifactHash === undefined ? {} : { artifactHash: id.artifactHash }),
      ...(prog === undefined ? {} : { programKey: prog.specializationKey }),
    }),
    ...(prog === undefined
      ? {}
      : {
          programIdentity: Object.freeze({
            pass: prog.pass,
            context: Object.freeze({ ...prog.context }),
            address: prog.address,
            specializationKey: prog.specializationKey,
            artifactHash: prog.artifactHash,
          }),
        }),
    sourceBodyIndices: baked.sourceBodyIndices,
    sources: baked.bakedSources,
  });
}

function submitSubmeshDraws(
  pass: RhiRenderPassEncoder,
  state: GeometryBindingState,
  pipeline: RenderPipeline,
  instanceDraws: readonly GeometryInstanceDraw[],
  indexed: boolean,
  defaultRange: MeshGpuRange,
  visibleSurfaceBase: number | undefined,
  water: ReturnType<typeof waterGpuMeshDrawBuffers>,
  onDraw?: (
    draw: GeometryInstanceDraw,
    command: 'draw' | 'draw-indexed',
    range: MeshGpuRange,
    firstInstance: number,
  ) => void,
): void {
  if (state.pipeline !== pipeline) {
    pass.setPipeline(pipeline);
    state.pipeline = pipeline;
  }
  for (let ordinal = 0; ordinal < instanceDraws.length; ordinal++) {
    const instanceDraw = instanceDraws[ordinal] as GeometryInstanceDraw;
    const offsets = instanceDraw.dynamicOffsets;
    const count = offsets?.length ?? (instanceDraw.probeOffset < 0 ? 0 : 1);
    const bound = state.instanceOffsets;
    let needsBinding =
      instanceDraw.instanceBuffer !== state.instancesBuffer ||
      instanceDraw.instanceBindGroup !== state.instanceBindGroup ||
      bound.length !== count;
    for (let i = 0; !needsBinding && i < count; i++)
      needsBinding = bound[i] !== (offsets?.[i] ?? instanceDraw.probeOffset);
    if (needsBinding) {
      bound.length = count;
      for (let i = 0; i < count; i++) bound[i] = offsets?.[i] ?? instanceDraw.probeOffset;
      if (count === 0) pass.setBindGroup(3, instanceDraw.instanceBindGroup);
      else pass.setBindGroup(3, instanceDraw.instanceBindGroup, offsets ?? bound);
      state.instancesBuffer = instanceDraw.instanceBuffer;
      state.instanceBindGroup = instanceDraw.instanceBindGroup;
    }
    const range = instanceDraw.range ?? defaultRange;
    const firstInstance =
      visibleSurfaceBase === undefined
        ? (instanceDraw.firstInstance ?? 0)
        : visibleSurfaceBase + (instanceDraw.firstInstanceOrdinal ?? 0);
    if (indexed && water !== undefined) {
      pass.drawIndexedIndirect(water.args.buffer, water.indirectOffset);
    } else if (indexed) {
      pass.drawIndexed(
        range.count,
        instanceDraw.instanceCount,
        range.first,
        range.baseVertex,
        firstInstance,
      );
    } else {
      pass.draw(range.count, instanceDraw.instanceCount, range.first, firstInstance);
    }
    onDraw?.(instanceDraw, indexed ? 'draw-indexed' : 'draw', range, firstInstance);
  }
}

/**
 * Issues a prepared Points/Lines draw into the already-open geometry pass.
 * Pass lifetime, attachments, bind groups, and submission remain owned by the
 * existing main-pass interpreter.
 */
export function recordPointsLinesDraw(
  pass: RhiRenderPassEncoder,
  plan: PointsLinesRecordPlan,
): void {
  if (plan.drawCount === 0) return;
  if (plan.indexCount > 0) {
    pass.drawIndexed(plan.indexCount, 1, 0, 0, 0);
    return;
  }
  pass.draw(plan.vertexCount, 1, 0, 0);
}

export function geometrySkinBindGroup(
  c: _InternalRenderPipelineContext,
  task: SkinTaskBinding | undefined,
  meshBinding: ReturnType<typeof meshSsboBufferBinding>,
  contract: MaterialShaderPipelineEntry['group2Contract'],
): BindGroup | null {
  const { pipelineState, runtime, frameState, bindGroupCounts } = c;
  if (task === undefined) return null;
  if (contract !== 'skin' && contract !== 'skin-cluster') return null;
  const layout =
    contract === 'skin-cluster'
      ? pipelineState.hdrpSkinMeshBindGroupLayout
      : pipelineState.pbrSkinMeshBindGroupLayout;
  if (layout === null) return null;
  const meshBindSize = runtime.device.caps.storageBuffer
    ? MESH_PER_ENTITY_STRIDE
    : MESH_UBO_FULL_ARRAY_BYTES;
  const skinStats = (pipelineState as { _skinBgCacheStats?: { miss: number; hit: number } })
    ._skinBgCacheStats;
  const skinMissesBefore = bindGroupCounts.createBindGroup;
  const bindGroup = getOrCreateFromChain(
    frameState.meshBindGroupCache,
    [layout, meshBinding.buffer, task.data, task.auxiliary],
    'pbr-skin-mesh',
    () =>
      unwrapRhi(
        createPrimitiveBindGroup(runtime.device, {
          label: 'pbr-skin-mesh-bg',
          layout,
          entries: createPbrSkinMeshBindGroupEntries(meshBinding.buffer, meshBindSize, task),
        }),
      ),
    bindGroupCounts,
  );
  if (skinStats !== undefined) {
    if (bindGroupCounts.createBindGroup > skinMissesBefore) skinStats.miss += 1;
    else skinStats.hit += 1;
  }
  return bindGroup;
}

function supportsViewportHitCoverage(
  raster: NonNullable<ReturnType<typeof materialRasterSource>>,
  material: MaterialSnapshot,
  seededDepth: boolean,
) {
  const effects = raster.fragmentEffects;
  // Fresh pick depth cannot assume that the color pass already applied alpha rejection.
  return (
    !(
      seededDepth &&
      raster.descriptor.depthStencil?.depthCompare === 'equal' &&
      materialAlphaMask(material.paramSnapshot)
    ) &&
    effects !== undefined &&
    !effects.writesDepth &&
    !effects.writesSampleMask &&
    !effects.writesStorage
  );
}

const geometryRecordingPass = (
  c: _InternalRenderPipelineContext,
  pass: RhiRenderPassEncoder | undefined,
  passKind: PassKind,
  coverageOnly: boolean,
  surfacePass: MaterialSurfacePassKind | undefined,
  oit: 'accumulate' | 'residual' | undefined,
) =>
  pass && c.profilePhase && c.frameState.renderBundleCounters
    ? `${c.camera?.captureProjection === undefined ? 'display' : c.camera.planarReflection !== undefined ? 'reflection' : 'target'}/${passKind}/${coverageOnly ? 'depth' : (surfacePass ?? oit ?? 'color')}`
    : undefined;

const geometryViewportHit = (
  c: _InternalRenderPipelineContext,
  passKind: PassKind,
  colorTargets: number,
  coverageOnly: boolean,
) =>
  c.viewportHit?.camera === c.camera &&
  colorTargets > 0 &&
  !coverageOnly &&
  (passKind === 'forward' || passKind === 'deferred')
    ? c.viewportHit
    : undefined;

/** Per-entity geometry draw loop into an active render pass. */
export function recordGeometryDraws(
  c: _InternalRenderPipelineContext,
  ...args: GeometryRecordArguments
): void {
  c.frameState.geometryPassWorkspace ??= new GeometryPassWorkspace();
  const idle = c.frameState.geometryPassWorkspace;
  const workspace = idle.inUse ? new GeometryPassWorkspace() : idle;
  workspace.inUse = true;
  try {
    workspace.drawOrder.admitPass(c.frameState.frameNumber, c.validatedOrdered.length);
    recordGeometryDrawsWithWorkspace(workspace, c, ...args);
  } finally {
    workspace.release();
  }
}

type GeometryRecordArguments =
  Parameters<typeof recordGeometryDrawsWithWorkspace> extends [
    GeometryPassWorkspace,
    _InternalRenderPipelineContext,
    ...infer Rest,
  ]
    ? Rest
    : never;

function recordGeometryDrawsWithWorkspace(
  workspace: GeometryPassWorkspace,
  c: _InternalRenderPipelineContext,
  pass: RhiRenderPassEncoder | undefined,
  matchedMaterials: MaterialSelectionRows | null,
  materialSlotIndices: FrameList<readonly number[]>,
  sampleCount: number,
  meshGroup2: BindGroup | null,
  meshBindGroup: BindGroup | null,
  resolveMaterialBinding: MainPassMaterialBindingResolver | undefined,
  passKind: PassKind = 'forward',
  selectedDispatch?: DispatchList,
  colorFormats: readonly GPUTextureFormat[] = [],
  coverageOnly = false,
  fragmentEntryPoint?: string,
  surfacePass?: MaterialSurfacePassKind,
  transparentDepthWrite = false,
  oit?: 'accumulate' | 'residual',
  preparationPassMatches?: (
    pass: Omit<DispatchEntry, 'entityIndex' | 'renderableIndex'>,
    material: MaterialSnapshot,
  ) => boolean,
  skipPreparationDraw?: (entry: ValidatedRenderable, submeshIndex: number) => boolean,
  seededDepth = false,
  depthPrepass = false,
  opaqueDepthPrimed = false,
  materialSceneDepth?: TextureView,
  gpuDrivenFilter?: RenderPipelineGpuDrivenFilter,
): void {
  const recordingPass = geometryRecordingPass(c, pass, passKind, coverageOnly, surfacePass, oit);
  let recordedDraws = 0;
  const recordPresented = createFoldedDrawRecorder(c);
  const viewportHit = geometryViewportHit(c, passKind, colorFormats.length, coverageOnly);
  const {
    runtime,
    pipelineState,
    dispatchCounts,
    tonemapActive,
    msaaActive,
    validatedOrdered,
    splitLdrSprite,
    viewBindGroup,
    viewBindGroupDynamicOffset = 0,
  } = c;
  const prepared = admittedGeometryMaterialPasses(c, selectedDispatch, passKind === 'temporal');
  const materialPasses =
    prepared?.groups ?? selectedMaterialPasses(selectedDispatch, passKind === 'temporal');
  // The prepared Standard topology is the frame authority. A bind-group
  // identity is only a resource result; using it to infer the shader lane
  // would silently fall back to URP when the clustered resource is missing.
  let lastViewGroup = viewBindGroup;
  let lastIndexBuffer: Buffer | null = null;
  let lastIndexFormat: GPUIndexFormat | undefined;
  let lastMaterialGroup: BindGroup | undefined;
  let lastMaterialOffset: number | undefined;
  const bindingState: GeometryBindingState = {
    pipeline: null,
    instancesBuffer: null,
    instanceBindGroup: null,
    instanceOffsets: [],
  };
  const identityInstanceBuffer = pipelineState.identityInstanceBuffer;
  const instanceBindings = new PassGeometryInstances(c);
  // Color/temporal passes may draw instanced slots from their GPU Scene rows
  // (default-unlit GPU_SCENE_DIRECT): storage tables, or texture tables on
  // devices without vertex storage.
  const sceneAddress =
    c.gpuDrivenScene !== undefined &&
    pipelineState.sceneDirectPipelineLayout != null &&
    !coverageOnly &&
    (passKind === 'forward' || passKind === 'temporal') &&
    pipelineState.sceneDirectInstancesBindGroupLayout != null
      ? {
          scene: c.gpuDrivenScene,
          layout: pipelineState.sceneDirectInstancesBindGroupLayout,
          slot: 0,
          firstInstance: 0,
          instanceCount: 0,
        }
      : undefined;
  const { bindOffsetWord, materialAddress, meshGroup2DynamicOffsets } = workspace;
  let lastStencilReference: number | null = null;
  let lastViewOffset = viewBindGroupDynamicOffset;
  const pipelineContext = geometryPipelineRequestContext(c);
  const pipelineOptions = {
    passKind,
    sampleCount,
    colorFormats,
    coverageOnly,
    tonemapActive,
    msaaActive,
    viewBindGroupDynamicOffset,
    transparentDepthWrite,
    seededDepth,
    depthPrepass,
    opaqueDepthPrimed,
    ...(surfacePass === undefined ? {} : { surfacePass }),
    oit,
  };
  const pipelineRequests = createGeometryPipelineRequests(
    pipelineContext,
    pipelineOptions,
    c.profilePhase,
    geometryRecordPhase(passKind, 'pipeline-selection'),
    workspace,
  );
  const { resolvePointsLinesPipeline, resolveDrawPipeline, pipelineSelection, viewOffsetForBlend } =
    pipelineRequests;
  // The index answers only this pass; its owner reuses the empty storage.
  const { drawPipelines, drawFacts } = workspace;
  let rowLayout: ValidatedRenderable['mesh']['layoutProjection'] | undefined;
  let rowFlags = 0;
  const resolveSharedDrawPipeline = (
    entry: ValidatedRenderable,
    topo: PrimitiveTopology,
    material: MaterialSnapshot,
    selectedPass: DispatchEntry | undefined,
    shader: string | undefined,
    state: MaterialSnapshot['renderState'],
    vs: string | undefined,
    fs: string | undefined,
    oitAccum: boolean,
    variant: string | undefined,
    sceneDirect: boolean,
  ): DrawPipelineSelection | boolean => {
    if (rowLayout === undefined) {
      rowLayout = drawVertexLayout(entry);
      rowFlags = rowPipelineFlags(entry);
    }
    const flags = rowFlags | (oitAccum ? 16 : 0) | (sceneDirect ? 32 : 0) | (selectedPass ? 64 : 0);
    const materialFlags = prepared === undefined ? undefined : ownedMaterialRasterFlags(material);
    let issued: MaterialPipelineRequestFacts | undefined;
    if (entry.source.waterOwner === undefined) {
      const strip = pipelineStripIndexFormat(topo, entry.mesh.indexFormat);
      if (
        workspace.matchesPrevious(
          material,
          state,
          flags,
          rowLayout,
          strip,
          topo,
          shader,
          vs,
          fs,
          variant,
        )
      )
        return workspace.prevSelection as DrawPipelineSelection | false;
      const selection = workspace.lookupDraw(
        material,
        state,
        flags,
        rowLayout,
        strip,
        topo,
        shader,
        vs,
        fs,
        variant,
        materialFlags,
      );
      if (selection !== undefined)
        return workspace.rememberDraw(drawFacts, material, state, selection);
      issued = drawPipelines.captureFacts(drawFacts);
    }
    workspace.prevSelection = undefined;
    pipelineRequests.reported = false;
    const resolved = resolveDrawPipeline(
      entry,
      topo,
      material,
      selectedPass,
      shader,
      state,
      vs,
      fs,
      oitAccum,
      variant,
      rowLayout,
      (rowFlags & REFLECTED_DRAW) !== 0,
      false,
      sceneDirect,
      materialFlags === undefined ? undefined : (materialFlags & MATERIAL_RASTER_ALPHA_MASK) !== 0,
    );
    if (issued === undefined || pipelineRequests.reported) return resolved;
    if (!resolved) {
      if (pipelineSelection.skipped) {
        drawPipelines.set(issued, false);
        workspace.rememberDraw(issued, material, state, false);
      }
      return false;
    }
    if (pipelineSelection.pipeline === null || pipelineSelection.material === null) return true;
    const selection = workspace.selection(pipelineSelection);
    drawPipelines.set(issued, selection);
    return workspace.rememberDraw(issued, material, state, selection);
  };

  if (preparationPassMatches !== undefined)
    prepareGeometryPipelineRequests(
      {
        ...pipelineContext,
        frameState: c.frameState,
        ...(c.materialFrame === undefined ? {} : { materialFrame: c.materialFrame }),
        ...(c.pipelinePreparationEntries === undefined
          ? {}
          : { pipelinePreparationEntries: c.pipelinePreparationEntries }),
      },
      {
        ...pipelineOptions,
        ...(fragmentEntryPoint === undefined ? {} : { fragmentEntryPoint }),
      },
      preparationPassMatches,
      skipPreparationDraw,
      pipelineRequests,
    );

  // Preparation shares the exact resolver but never opens or binds a raster pass.
  if (pass === undefined) return;
  const vertexBindings = new PassMeshVertexBindings(pass);
  const meshGroups = new PassMeshBindGroup(pass, bindOffsetWord);
  let skinOffsets: number[] | undefined;

  if (resolveMaterialBinding === undefined)
    throw unavailable(
      'geometry drawing has material bindings',
      'use preparation-only mode without a render pass or supply the draw material resolver',
    );

  const materialPhase = geometryRecordPhase(passKind, 'material-bind-groups');
  const drawSubmitPhase = geometryRecordPhase(passKind, 'draw-submit');
  const directInstanceDraw: SceneDirectDraw[] = [];

  // Rebuilt per source and owned by this invocation, including nested recording.
  const drawIndicesScratch: (number | undefined)[] = [];
  // Per-entity draw state: the entity's physical mesh address and fold, plus
  // the mesh binding and base instance draws its first surviving draw
  // prepares for every later submesh pass of the same entity.
  let entityMeshSlot = 0;
  let entityMaterialSlots: readonly number[] | undefined;
  let entityBindingSlots: readonly number[] | undefined;
  const meshUploads = MeshDrawUploads.forPass(c);
  let entityMeshStaged = false;
  let entityFold: FoldDraw | undefined;
  let entityDrawIndices: readonly (number | undefined)[] | undefined;
  let addressedEntityDraws = false;
  const compactDrawAt = (entry: ValidatedRenderable, submesh: number) => {
    const index = issuedSectionIndex(entry.source.gpuDrivenDraws, submesh);
    if (index !== undefined) return index < 0 ? undefined : index;
    if (!addressedEntityDraws) {
      entityDrawIndices = gpuDrivenDrawIndicesBySubmesh(
        entry.source,
        entry.mesh,
        drawIndicesScratch,
      );
      addressedEntityDraws = true;
    }
    return entityDrawIndices !== undefined && Object.hasOwn(entityDrawIndices, submesh)
      ? entityDrawIndices[submesh]
      : undefined;
  };
  let entityMeshBinding: ReturnType<typeof meshSsboBufferBinding> | undefined;
  let entityPackedDraws: readonly GeometryInstanceDraw[] | undefined;
  // Set when the entity's instances are drawn from its GPU Scene rows.
  let entitySceneDirect: boolean | undefined;
  let entityDirectDraws: readonly GeometryInstanceDraw[] | undefined;
  let entityGeometryBound = false;
  let entityPageGroup: BindGroup | undefined;
  let entitySkinTask: SkinTaskBinding | undefined;
  let group2DynamicOffsets: readonly number[] = meshGroup2DynamicOffsets;

  const resolveMeshPageGroup = (buffer: Buffer) =>
    (entityPageGroup ??= meshBufferBindGroup(
      runtime.device,
      c.frameState,
      pipelineState,
      c.bindGroupCounts,
      buffer,
    ));

  // One admitted row owns the same physical mesh payload across its
  // submeshes. Other rows and passes still consult the actual slot mirror.
  const stageEntityMesh = (entry: ValidatedRenderable) => {
    if (prepared !== undefined && entityMeshStaged) return;
    meshUploads.stage(entry, entityFold !== undefined, entityMeshSlot);
    entityMeshStaged = true;
  };

  const bindStencilReference = (stencilReference: number) => {
    if (stencilReference === lastStencilReference) return;
    pass.setStencilReference(stencilReference);
    lastStencilReference = stencilReference;
  };

  // Points/Lines share the Standard geometry pass. Their retained source is
  // prepared once by the renderer owner, while this loop remains the sole
  // pass/draw submission owner and preserves the authored topology.
  const recordPointsLines = (
    entry: ValidatedRenderable,
    submission: NonNullable<ReturnType<NonNullable<typeof c.pointsLines>['submission']>>,
    style: NonNullable<RenderableSnapshot['pointsLines']>['style'],
  ) => {
    bindStencilReference(entry.stencilReference ?? 0);
    const plOffset = (c.pointsLines?.slot(entry) ?? 0) * POINTS_LINES_VIEW_SLOT_STRIDE;
    // Like a transparent submesh, a blended point/line draw belongs to the
    // LDR blend sub-pass only; drawing it here too would blend it twice.
    const plMaterial = materialFromSubmittedSlots(c.materialSlots, entityMaterialSlots);
    if (
      splitLdrSprite &&
      (plMaterial.transparent === true || plMaterial.renderState?.blend !== undefined)
    )
      return;
    const plBinding = resolveMaterialBinding(
      entityBindingSlots?.[0] ?? 0,
      plMaterial,
      entry.source.entityKey,
      entry.world ?? c.world,
      materialAddress,
      POINTS_LINES_MATERIAL_SHADER_ID,
    );
    const plPipeline = resolvePointsLinesPipeline(
      plMaterial,
      style,
      submission.layoutProjection,
    )?.pipeline;
    if (!plPipeline) return;
    const plBuffer = pipelineState.pointsLinesViewBuffer;
    if (!plBuffer) throw new Error('Points/Lines draw has no prepared View buffer');
    writePointsLinesViewUbo(
      runtime.device.queue,
      plBuffer,
      c.camera,
      c.targetW,
      c.targetH,
      recordingDrawPose(entry),
      style,
      plOffset,
    );
    const offsets = workspace.pointsLinesOffsets;
    offsets[0] = viewOffsetForBlend(plMaterial.renderState?.blend, plMaterial.renderState?.fog);
    offsets[1] = plOffset;
    pass.setBindGroup(
      0,
      viewForPipeline(runtime.device, plPipeline, viewBindGroup as BindGroup, plBuffer),
      offsets,
      0,
      offsets.length,
    );
    pass.setPipeline(plPipeline);
    bindingState.pipeline = plPipeline;
    vertexBindings.bindSingle(submission.vertexBuffer);
    pass.setIndexBuffer(submission.indexBuffer, 'uint32');
    lastIndexBuffer = submission.indexBuffer;
    lastIndexFormat = 'uint32';
    bindOffsetWord[0] = materialAddress.byteOffset;
    pass.setBindGroup(1, plBinding, bindOffsetWord, 0, materialAddress.dynamicOffsetCount);
    lastMaterialGroup = undefined;
    entityMeshBinding = meshSsboBufferBinding(
      pipelineState.meshStorageBuffer,
      entityMeshSlot * MESH_PER_ENTITY_STRIDE,
      entityMeshBinding,
    );
    const plMeshGroup =
      pipelineState.meshStorageBuffer.pages === undefined
        ? (meshBindGroup ?? meshGroup2)
        : resolveMeshPageGroup(entityMeshBinding.buffer);
    meshGroup2DynamicOffsets[0] = entityMeshBinding.byteOffset;
    if (!plMeshGroup) return;
    stageEntityMesh(entry);
    meshGroups.bind(plMeshGroup, meshGroup2DynamicOffsets);
    const plInstancesBg = instanceBindings.identity()[0].instanceBindGroup;
    pass.setBindGroup(3, plInstancesBg);
    bindingState.instancesBuffer = identityInstanceBuffer;
    bindingState.instanceBindGroup = plInstancesBg;
    bindingState.instanceOffsets.length = 0;
    recordPointsLinesDraw(pass, submission.plan);
    if (recordingPass !== undefined && submission.plan.drawCount !== 0) recordedDraws++;
    viewportHit?.reject('geometry-coverage');
    c.onRenderableDraw?.(entry);
    pass.setBindGroup(0, viewBindGroup as BindGroup, [viewBindGroupDynamicOffset]);
    lastViewOffset = viewBindGroupDynamicOffset;
    lastViewGroup = viewBindGroup;
  };

  let hitMaterialOffset: number | undefined;
  let bindSlot = 0;
  let bindShader: string | undefined;
  let bindLayoutIndex = 0;
  let bindRaster: MaterialShaderPipelineEntry['rasterMaterialLayout'];
  const runBindSubmeshMaterial = () =>
    resolveMaterialBinding(
      bindSlot,
      submittedMaterial,
      submittedEntry.source.entityKey,
      submittedEntry.world ?? c.world,
      materialAddress,
      bindShader,
      bindLayoutIndex,
      bindRaster,
    );
  const bindSubmeshMaterial = (
    sourceSlot: number,
    selectedShaderId: string | undefined,
    layoutIndex: number,
    selectedLayout: MaterialShaderPipelineEntry['rasterMaterialLayout'],
  ) => {
    bindSlot = entityBindingSlots?.[sourceSlot] ?? entityBindingSlots?.[0] ?? 0;
    bindShader = selectedShaderId;
    bindLayoutIndex = layoutIndex;
    bindRaster = selectedLayout;
    const binding =
      c.profilePhase === undefined
        ? runBindSubmeshMaterial()
        : c.profilePhase(materialPhase, runBindSubmeshMaterial);
    const offset = rasterMaterialOffset(
      materialAddress.byteOffset,
      materialAddress.dynamicOffsetCount,
    );
    if (prepared === undefined || lastMaterialGroup !== binding || lastMaterialOffset !== offset) {
      bindOffsetWord[0] = materialAddress.byteOffset;
      pass.setBindGroup(1, binding, bindOffsetWord, 0, materialAddress.dynamicOffsetCount);
      lastMaterialGroup = binding;
      lastMaterialOffset = offset;
    }
    if (viewportHit !== undefined) hitMaterialOffset = offset;
    return binding;
  };

  const resolveIssuedInstances = (
    entry: ValidatedRenderable,
    probeBlendAvailable: boolean,
    sceneDirect: boolean,
  ): readonly GeometryInstanceDraw[] | null => {
    if (probeBlendAvailable) return instanceBindings.resolve(entry, true);
    if (sceneDirect && entitySceneDirect && sceneAddress !== undefined) {
      entityDirectDraws ??= resolveSceneDirectInstanceDraws(
        c,
        entry,
        sceneAddress,
        directInstanceDraw,
      );
      return entityDirectDraws;
    }
    if (entityPackedDraws !== undefined) return entityPackedDraws;
    const draws =
      entityFold === undefined
        ? instanceBindings.resolve(entry, false)
        : (() => {
            const foldBuffer = resolveFoldInstanceBuffer(c, entityFold, entry.renderableIndex);
            return foldBuffer === null
              ? null
              : [probeBoundInstanceDraw(c, foldBuffer, undefined, entityFold.bucketSize)];
          })();
    if (draws !== null) entityPackedDraws = draws;
    return draws;
  };

  const submeshInstanceDraws = (resolvedInstanceDraws: readonly GeometryInstanceDraw[]) => {
    const entry = submittedEntry;
    const medium =
      entry.source.waterGpuMesh === undefined &&
      submittedMaterial.surfaceModel === 'single-layer-medium' &&
      (passKind === 'forward' || passKind === 'temporal');
    const deferredSurface = passKind === 'deferred' && c.visibleSurface !== undefined;
    let sourceDrawItemIndex = submittedSubmesh;
    if (medium || deferredSurface) {
      const compactDrawIndex = compactDrawAt(entry, submittedSubmesh);
      const draw =
        compactDrawIndex === undefined
          ? undefined
          : entry.source.gpuDrivenDraws?.[compactDrawIndex];
      if (draw !== undefined && compactDrawIndex !== undefined)
        sourceDrawItemIndex = gpuDrivenSourceDrawItemIndex(draw, compactDrawIndex);
    }
    const instanceDraws = medium
      ? resolveSurfaceDirectInstanceDraws(c, entry, sourceDrawItemIndex, resolvedInstanceDraws)
      : resolvedInstanceDraws;
    if (instanceDraws === null) return null;
    submittedWaterGeometry =
      entry.source.waterGpuMesh === undefined
        ? undefined
        : waterGpuMeshDrawBuffers(c, entry.source);
    visibleSurfaceInstanceBase =
      deferredSurface && submittedWaterGeometry === undefined
        ? sourceDrawItemIndex * (entry.source.instances?.instanceCount ?? 1)
        : undefined;
    return submittedWaterGeometry !== undefined && !entry.mesh.indexed
      ? instanceDraws.map((draw) => ({ ...draw, firstInstance: 0 }))
      : instanceDraws;
  };

  const selectSubmeshGroup2 = (
    group2Contract: NonNullable<MaterialShaderPipelineEntry['group2Contract']>,
    meshBinding: ReturnType<typeof meshSsboBufferBinding>,
  ) => {
    if (group2Contract !== 'skin' && group2Contract !== 'skin-cluster') {
      group2DynamicOffsets = meshGroup2DynamicOffsets;
      if (pipelineState.meshStorageBuffer.pages === undefined)
        return selectMaterialGroup2(meshGroup2, meshBindGroup, group2Contract);
      return group2Contract === 'mesh' || group2Contract === 'cluster'
        ? resolveMeshPageGroup(meshBinding.buffer)
        : null;
    }
    if (submittedEntry.source.skinBinding === undefined)
      throw RhiError.invalidDescriptor(
        'a Skin Binding for the selected material Skin contract',
        'bind a complete Skin source before recording a Skin-input material',
      );
    entitySkinTask ??= runtime.skinTask?.(submittedEntry.source, 'main');
    if (entitySkinTask === undefined) return null;
    const selectedGroup = geometrySkinBindGroup(c, entitySkinTask, meshBinding, group2Contract);
    if (selectedGroup === null) return null;
    skinOffsets ??= [];
    group2DynamicOffsets = pbrSkinMeshDynamicOffsets(
      meshBinding.byteOffset,
      entitySkinTask,
      runtime.device.caps.storageBuffer,
      skinOffsets,
    );
    return selectedGroup;
  };

  // One synchronous geometry pass owns its prepared submit callbacks. Nested
  // recording has its own locals. Equal adjacent draws share immutable facts;
  // entity and submesh identity still travel through every presentation callback.
  let submittedEntry: ValidatedRenderable;
  let submittedSubmesh: number;
  let submittedMaterial: MaterialSnapshot;
  let submittedPass: DispatchEntry | undefined;
  let submittedPipeline: RenderPipeline;
  let submittedMaterialPipeline: MaterialShaderPipelineEntry | null;
  let submittedShader: string | undefined;
  let submittedFold: FoldDraw | undefined;
  const rangeScratch = { first: 0, count: 0, baseVertex: 0 };
  let submittedRange: ReturnType<typeof submeshRange>;
  let submittedInstances: readonly GeometryInstanceDraw[];
  let submittedWaterGeometry: ReturnType<typeof waterGpuMeshDrawBuffers>;
  let visibleSurfaceInstanceBase: number | undefined;
  let hitDraw:
    | Pick<ViewportHitDraw, 'pipeline' | 'state'>
    | Omit<ViewportHitDraw, 'first' | 'count' | 'baseVertex' | 'instanceCount' | 'firstInstance'>
    | undefined;
  let submittedWaterBaked: WaterBakedSubmission | undefined;
  let presentedFacts: RenderableDrawReceipt | undefined;
  let presentedHasPass = false;
  const capturePresentedFacts = (instanceCount: number): RenderableDrawReceipt => {
    const unsupportedLineage =
      passKind !== 'forward' ||
      submittedFold !== undefined ||
      submittedEntry.source.instances !== undefined ||
      submittedEntry.source.skinBinding !== undefined ||
      instanceCount !== 1;
    const hasPass = submittedPass !== undefined;
    const passIndex = submittedPass === undefined ? 0 : submittedPass.passIndex;
    if (
      presentedFacts === undefined ||
      submittedWaterBaked !== undefined ||
      presentedFacts.pipeline !== submittedPipeline ||
      presentedFacts.material !== submittedMaterial ||
      presentedFacts.unsupportedLineage !== unsupportedLineage ||
      presentedFacts.programKey !== submittedShader ||
      presentedHasPass !== hasPass ||
      (hasPass && !Object.is(presentedFacts.passIndex, passIndex))
    ) {
      presentedFacts = Object.freeze({
        lane: 'cpu' as const,
        ready: true as const,
        pipeline: submittedPipeline,
        material: submittedMaterial,
        unsupportedLineage,
        ...(hasPass ? { passIndex } : {}),
        ...(submittedShader === undefined ? {} : { programKey: submittedShader }),
        ...(submittedWaterBaked === undefined
          ? {}
          : {
              waterBaked: waterBakedDrawFact(
                submittedEntry,
                submittedSubmesh,
                submittedMaterial,
                submittedShader,
                hasPass ? passIndex : undefined,
                submittedWaterBaked,
                c.runtime.observationGraphGeneration ?? -1,
              ),
            }),
      });
      presentedHasPass = hasPass;
    }
    return presentedFacts;
  };

  const recordPreparedSubmesh = (
    draw: GeometryInstanceDraw,
    command: 'draw' | 'draw-indexed',
    range: MeshGpuRange,
    firstInstance: number,
  ) => {
    if (recordingPass !== undefined) recordedDraws++;
    const drawConsumer = c.onRenderableDraw;
    if (drawConsumer !== undefined) {
      const facts =
        submittedWaterBaked !== undefined ||
        drawConsumer.needsMaterialReceipt?.(submittedMaterial) !== false
          ? capturePresentedFacts(draw.instanceCount)
          : undefined;
      recordPresented(submittedEntry, submittedSubmesh, facts, submittedFold);
    }
    if (hitDraw !== undefined && viewportHit !== undefined) {
      if (submittedWaterGeometry !== undefined) viewportHit.reject('geometry-coverage');
      else if ('bindings' in hitDraw) {
        const offsets =
          draw.dynamicOffsets?.slice() ?? (draw.probeOffset < 0 ? [] : [draw.probeOffset]);
        viewportHit.record({
          ...hitDraw,
          ...range,
          bindings: [...hitDraw.bindings, { group: draw.instanceBindGroup, offsets }],
          instanceCount: draw.instanceCount,
          firstInstance,
        });
      } else viewportHit.recordPipeline(hitDraw);
    }
    if (surfacePass !== undefined && draw.surfaceFrameBase !== undefined) {
      c.frameState.surfaceSubmissionObservation?.record(surfacePass, {
        kind: command,
        count: range.count,
        first: range.first,
        instanceCount: draw.instanceCount,
        firstInstance: 0,
        surfaceFrameBase: draw.surfaceFrameBase,
        memberIds: draw.surfaceMemberIds ?? [],
        pipelineIdentity: getOpaqueResourceIdentity(submittedPipeline as object),
        ...(submittedMaterialPipeline?.materialProgramKey === undefined
          ? {}
          : { materialProgramKey: submittedMaterialPipeline.materialProgramKey }),
        ...(submittedMaterialPipeline?.receipt === undefined
          ? {}
          : {
              receiptIdentity: submittedMaterialPipeline.receipt.identity,
              receiptGeneration: submittedMaterialPipeline.receipt.generation,
            }),
      });
    }
  };
  const observeSubmittedDraws =
    c.onRenderableDraw !== undefined ||
    viewportHit !== undefined ||
    recordingPass !== undefined ||
    (surfacePass !== undefined && c.frameState.surfaceSubmissionObservation !== undefined);
  const submitPreparedSubmesh = () => {
    submitSubmeshDraws(
      pass,
      bindingState,
      submittedPipeline,
      submittedInstances,
      submittedEntry.mesh.indexed,
      submittedRange,
      visibleSurfaceInstanceBase,
      submittedWaterGeometry,
      observeSubmittedDraws ? recordPreparedSubmesh : undefined,
    );
  };

  const prepareViewportHitDraw = (
    drawViewGroup: BindGroup | null,
    viewOffset: number,
    perSubmeshBg: BindGroup,
    selectedGroup2: BindGroup,
    selectedGroup2Offsets: readonly number[],
    water: boolean,
  ) => {
    hitDraw = undefined;
    if (viewportHit === undefined) return;
    const state =
      submittedPass === undefined ? submittedMaterial.renderState : submittedPass.renderState;
    if (submittedMaterial.transparent === true || state?.blend !== undefined) return;
    const raster = materialRasterSource(submittedPipeline);
    if (
      entityFold !== undefined ||
      submittedEntry.source.gpuVertexSource !== undefined ||
      water ||
      state?.stencil !== undefined ||
      raster?.descriptor.multisample?.alphaToCoverageEnabled ||
      drawViewGroup === null ||
      raster?.descriptor.depthStencil === undefined
    )
      viewportHit.reject('geometry-coverage');
    else if (!supportsViewportHitCoverage(raster, submittedMaterial, seededDepth))
      viewportHit.reject('material-coverage', {
        entity: submittedEntry.source.entityKey,
        shader: submittedShader,
        entryPoint: raster.descriptor.fragment?.entryPoint,
        effects: raster.fragmentEffects,
      });
    else if (viewportHit.warmup) hitDraw = { pipeline: submittedPipeline, state };
    else {
      const { vertexBuffer, vertexStreams, indexBuffer, indexFormat } = submittedEntry.mesh;
      hitDraw = {
        entity: state?.colorWriteMask === 0 ? null : submittedEntry.source.entityKey,
        pipeline: submittedPipeline,
        state,
        vertex: vertexBuffer.handle,
        vertexStreams,
        indices: indexBuffer === null ? null : { buffer: indexBuffer.handle, format: indexFormat },
        bindings: [
          { group: drawViewGroup, offsets: [viewOffset] },
          {
            group: perSubmeshBg,
            offsets: hitMaterialOffset === undefined ? [] : [hitMaterialOffset],
          },
          { group: selectedGroup2, offsets: [...selectedGroup2Offsets] },
        ],
      };
    }
  };

  const admittedViewGroup = (selection: DrawPipelineSelection | undefined) => {
    if (selection?.viewGroup !== undefined) return selection.viewGroup;
    const view =
      ordinaryMaterialViewGroup(c, submittedPipeline, submittedShader, materialSceneDepth) ??
      viewBindGroup;
    const group = view === null ? null : viewForPipeline(runtime.device, submittedPipeline, view);
    if (selection !== undefined) selection.viewGroup = group;
    return group;
  };

  const submitSubmeshPass = (
    issuedInstances: readonly GeometryInstanceDraw[],
    perSubmeshBg: BindGroup,
    meshBinding: ReturnType<typeof meshSsboBufferBinding>,
    layoutIndex: number,
    viewOffset: number,
    selection: DrawPipelineSelection | undefined,
  ) => {
    const drawViewGroup = admittedViewGroup(selection);
    if (viewOffset !== lastViewOffset || drawViewGroup !== lastViewGroup) {
      pass.setBindGroup(0, drawViewGroup as BindGroup, [viewOffset]);
      lastViewOffset = viewOffset;
      lastViewGroup = drawViewGroup;
    }
    const instanceDraws = submeshInstanceDraws(issuedInstances);
    const materialGroup2Contract = submittedMaterialPipeline?.group2Contract;
    if (instanceDraws === null || materialGroup2Contract === undefined) return;
    const meshGroup2 = selectSubmeshGroup2(materialGroup2Contract, meshBinding);
    if (meshGroup2 === null) return;
    stageEntityMesh(submittedEntry);
    let selectedGroup2 = primitiveForPipeline(
      runtime.device,
      submittedPipeline,
      meshGroup2,
      materialAddress.reflection,
    );
    let selectedGroup2Offsets = group2DynamicOffsets;
    const layout = submittedMaterialPipeline?.waterGroup2Layout;
    submittedWaterBaked = undefined;
    if (layout !== undefined) {
      const inputs = submittedMaterialPipeline?.inputs;
      if (inputs === undefined)
        throw unavailable(
          'the admitted Water pipeline compiled entry-point resource reads',
          'retain the selected compiled program with its pipeline before recording Water bindings',
        );
      const water = waterGeometryGroup2(
        c,
        submittedEntry.source,
        meshBinding,
        layout,
        inputs,
        submittedWaterGeometry,
      );
      selectedGroup2 = water.group;
      selectedGroup2Offsets = water.offsets;
      if (water.readsBakedSource && passKind === 'forward') submittedWaterBaked = water.baked;
    }
    meshGroups.bind(selectedGroup2, selectedGroup2Offsets);
    submittedRange = submeshRange(submittedEntry.mesh, submittedSubmesh, rangeScratch);
    submittedInstances = cpuInstanceLodDraws(submittedEntry, submittedSubmesh, instanceDraws);
    if (viewportHit !== undefined)
      prepareViewportHitDraw(
        drawViewGroup,
        viewOffset,
        perSubmeshBg,
        selectedGroup2,
        selectedGroup2Offsets,
        layout !== undefined,
      );
    if (c.profilePhase === undefined) submitPreparedSubmesh();
    else c.profilePhase(drawSubmitPhase, submitPreparedSubmesh);
    recordIblPipelineBinding(
      c,
      submittedMaterial,
      submittedPipeline,
      perSubmeshBg,
      layoutIndex,
      submittedMaterialPipeline?.rasterMaterialLayout,
    );
  };

  const ensureEntityGeometry = (entry: ValidatedRenderable, pipeline: RenderPipeline) => {
    if (!entityGeometryBound || entityMeshBinding === undefined) {
      entityMeshSlot = meshDrawSlot(entry, entityFold !== undefined);
      entityMeshBinding = meshSsboBufferBinding(
        pipelineState.meshStorageBuffer,
        entityMeshSlot * MESH_PER_ENTITY_STRIDE,
        entityMeshBinding,
      );
      meshGroup2DynamicOffsets[0] = entityMeshBinding.byteOffset;
      const vertexBuffer = geometryVertexBuffer(runtime, entry);
      if (!vertexBuffer) return false;
      if (entry.source.gpuVertexSource !== undefined || entry.mesh.vertexStreams === undefined)
        vertexBindings.bindSingle(vertexBuffer);
      if (
        entry.mesh.indexed &&
        entry.mesh.indexBuffer !== null &&
        (entry.mesh.indexBuffer.handle !== lastIndexBuffer ||
          entry.mesh.indexFormat !== lastIndexFormat)
      ) {
        pass.setIndexBuffer(entry.mesh.indexBuffer.handle, entry.mesh.indexFormat);
        lastIndexBuffer = entry.mesh.indexBuffer.handle;
        lastIndexFormat = entry.mesh.indexFormat;
      }
      entityGeometryBound = true;
    }
    if (entry.mesh.vertexStreams !== undefined && entry.source.gpuVertexSource === undefined)
      vertexBindings.bind(entry.mesh.vertexBuffer.handle, entry.mesh.vertexStreams, pipeline);
    return true;
  };

  const recordSubmeshPass = (
    entry: ValidatedRenderable,
    smIdx: number,
    sm: ValidatedRenderable['mesh']['submeshes'][number],
    submeshMaterial: MaterialSnapshot,
    selectedPass: DispatchEntry | undefined,
  ) => {
    const vertexEntry = passKind === 'temporal' ? undefined : selectedPass?.vertexEntry;
    const selectedShaderId =
      selectedPass === undefined ? submeshMaterial.materialShaderId : selectedPass.materialShaderId;
    const selectedRenderState =
      selectedPass === undefined ? submeshMaterial.renderState : selectedPass.renderState;
    const entryOit = resolveOitDrawEntry(
      passKind,
      fragmentEntryPoint,
      selectedPass?.fragmentEntry,
      oit,
      selectedShaderId,
      entry.source.skinBinding !== undefined,
      selectedRenderState,
    );
    if (entryOit === undefined) return true;
    // feat-city-glb Bug 5 (per-submesh transparency): in the LDR split, a
    // transparent submesh is drawn in the blend sub-pass (non-sRGB view),
    // NOT here in the sRGB geometry pass. Opaque submeshes of the same
    // (mixed) mesh still draw here.
    if (
      splitLdrSprite &&
      (selectedPass === undefined
        ? submeshMaterial.transparent === true
        : selectedRenderState?.blend !== undefined)
    )
      return true;
    entitySceneDirect ??=
      sceneAddress !== undefined &&
      entityFold === undefined &&
      readSceneDirectInstanceAddress(c, entry, sceneAddress);
    const resolvedPipeline = resolveSharedDrawPipeline(
      entry,
      sm.topology,
      submeshMaterial,
      selectedPass,
      selectedShaderId,
      selectedRenderState,
      vertexEntry,
      entryOit.fragmentEntry,
      entryOit.accumulate,
      entry.variantSet,
      entitySceneDirect,
    );
    if (!resolvedPipeline) return true;
    const selected = resolvedPipeline === true ? pipelineSelection : resolvedPipeline;
    const smPipelineHandle = selected.pipeline;
    if (smPipelineHandle === null) {
      const shader = selected.shader;
      markPipelinePreparationPending(c.frameState, {
        code: 'material-pipeline-preparation',
        entity: entry.source.entityKey,
        pass: passKind,
        ...(shader === undefined ? {} : { shader: shader.slice(0, 256) }),
      });
      return true;
    }
    // A general fallback cannot supply the requested material's group contract.
    // The resolver keeps its pending/error classification; it still draws nothing.
    if (selected.material === null) return true;
    if (!ensureEntityGeometry(entry, smPipelineHandle) || entityMeshBinding === undefined)
      return false;
    const issuedInstances = resolveIssuedInstances(
      entry,
      selected.probeBlend,
      selected.sceneDirect,
    );
    // A failed base upload aborts the row. A missing probe input affects only
    // passes using that layout; another submesh can consume ordinary instances.
    if (issuedInstances === null) return selected.probeBlend;
    bindStencilReference(
      (selectedPass === undefined ? entry.stencilReference : selectedPass.stencilReference) ?? 0,
    );
    // A pending PSO needs no material binding. Continue requesting later draws
    // instead of suspending their preparation behind this binding's readiness.
    const raster = selected.material.rasterMaterialLayout;
    const layoutIndex = raster?.index ?? standardPipelineMaterialLayoutIndex(smPipelineHandle);
    submittedEntry = entry;
    submittedSubmesh = smIdx;
    submittedMaterial = submeshMaterial;
    submittedPass = selectedPass;
    submittedPipeline = smPipelineHandle;
    submittedMaterialPipeline = selected.material;
    submittedShader = selected.shader;
    submittedFold = entityFold;
    submitSubmeshPass(
      issuedInstances,
      bindSubmeshMaterial(sm.materialSlot, selectedShaderId, layoutIndex, raster),
      entityMeshBinding,
      layoutIndex,
      selected.viewOffset,
      resolvedPipeline === true ? undefined : resolvedPipeline,
    );
    return true;
  };

  const recordSubmesh = (
    entry: ValidatedRenderable,
    smIdx: number,
    matchedHandles: MaterialHandles | undefined,
    passes: MaterialPasses | undefined,
  ) => {
    const sm = entry.mesh.submeshes[smIdx];
    if (sm === undefined) return true;
    const submeshMaterial = materialFromSubmittedSlots(
      c.materialSlots,
      entityMaterialSlots,
      sm.materialSlot,
    );
    const materialHandle = submeshMaterial.materialHandle ?? 0;
    if (matchedHandles !== undefined && !matchedHandles.has(materialHandle)) return true;
    if (
      c.gpuDrivenSelection !== undefined &&
      gpuDrivenOwnsSubmesh(c, entry, compactDrawAt(entry, smIdx), passKind, gpuDrivenFilter)
    )
      return true;
    const draws = submeshMaterialDraws(
      selectedDispatch,
      passes,
      submeshMaterial,
      materialHandle,
      matchedHandles !== undefined,
    );
    if (!isDispatchList(draws)) return recordSubmeshPass(entry, smIdx, sm, submeshMaterial, draws);
    for (let passIndex = 0; passIndex < draws.length; passIndex++)
      if (!recordSubmeshPass(entry, smIdx, sm, submeshMaterial, draws[passIndex])) return false;
    return true;
  };

  const recordEntry = (entry: ValidatedRenderable, i: number) => {
    const fold = c.foldDispatchPlan?.headBuckets.get(i);
    // The typed transparent pass uses this common draw owner. Consume the
    // same fold plan as the legacy sprite pass, including coverage/depth draws.
    if (c.foldDispatchPlan?.skipIndices.has(i) === true) return;
    const pointsLines = entry.source.pointsLines;
    const pointsLinesSubmission =
      pointsLines === undefined ? undefined : c.pointsLines?.submission(entry);
    if (pointsLines !== undefined && pointsLinesSubmission?.plan.drawCount !== 1) return;
    // feat-20260609 M2: skip entities that don't match the pass selector.
    const passes = materialPasses.get(entry.renderableIndex);
    const matchedHandles =
      matchedMaterials === materialPasses ? passes : matchedMaterials?.get(entry.renderableIndex);
    if (matchedMaterials !== null && matchedHandles === undefined) return;
    entityBindingSlots = submittedMaterialRow(materialSlotIndices, i);
    entityMaterialSlots =
      materialSlotIndices === c.materialSlotIndices
        ? entityBindingSlots
        : c.materialSlotIndices.at(i);
    // D-2 generalised feat-20260625 M2 / w7: entities whose EVERY submesh is
    // transparent draw in the separate LDR blend sub-pass, never here. A
    // mixed mesh draws its opaque submeshes here; the per-submesh filter
    // skips the transparent ones.
    if (
      selectedDispatch === undefined &&
      splitLdrSprite &&
      (entityBindingSlots ?? []).every((slot) => c.materialSlots[slot]?.transparent === true)
    )
      return;
    rowLayout =
      entityPackedDraws =
      entitySceneDirect =
      entityDirectDraws =
      entityPageGroup =
      entitySkinTask =
        undefined;
    entityMeshStaged = entityGeometryBound = false;
    entityFold = fold;
    if (pointsLinesSubmission !== undefined && pointsLines !== undefined) {
      entityMeshSlot = meshDrawSlot(entry, fold !== undefined);
      recordPointsLines(entry, pointsLinesSubmission, pointsLines.style);
      return;
    }
    // Dispatch counter bump — sprite folds into the same unlit bucket; the
    // bench reads sprite render counts via the transparent bucket length.
    dispatchCounts.unlit += 1;
    addressedEntityDraws = false;
    // feat-20260608 M4 / w16: per-submesh pipeline selection + draw loop.
    // Each submesh carries its own topology and material slot.
    const submeshIndices = entry.submeshIndices;
    const count = submeshIndices?.length ?? entry.mesh.submeshes.length;
    for (let k = 0; k < count; k++)
      if (
        !recordSubmesh(
          entry,
          submeshIndices ? (submeshIndices[k] as number) : k,
          matchedHandles,
          passes,
        )
      )
        return;
  };

  // A capture may sort against a different camera. Follow its selected dispatch
  // while retaining the original row index for material slots and GPU payloads.
  const drawOrder =
    selectedDispatch !== undefined && c.foldDispatchPlan == null && prepared?.ordered !== true
      ? workspace.drawOrder.prepare(validatedOrdered, materialPasses)
      : undefined;
  visitGeometryDrawOrder(
    validatedOrdered,
    drawOrder,
    c.onRenderableDraw,
    workspace.recordingRow,
    recordEntry,
  );
  if (recordingPass !== undefined)
    countDirectGeometry(c.frameState.renderBundleCounters, recordingPass, recordedDraws);
}

/** Request the currently selected ordinary mesh programs without recording or binding a view. */
export function requestVisibleMeshPipelines(
  c: _InternalRenderPipelineContext,
  matchedMaterials: MaterialSelectionRows | null,
  selectedDispatch: DispatchList | undefined,
  options: GeometryPipelineRequestOptions & { readonly fragmentEntryPoint?: string | undefined },
): void {
  const { resolveDrawPipeline } = createGeometryPipelineRequests(
    geometryPipelineRequestContext(c),
    options,
  );
  const passes =
    admittedGeometryMaterialPasses(c, selectedDispatch, false)?.groups ??
    selectedMaterialPasses(selectedDispatch, false);
  visitSubmittedDrawRows(c.validatedOrdered, (entry, index) => {
    // These paths require draw-time geometry or resource admission.
    if (
      entry.source.waterOwner !== undefined ||
      entry.source.pointsLines !== undefined ||
      entry.source.gpuVertexSource !== undefined ||
      entry.source.instances !== undefined ||
      c.foldDispatchPlan?.skipIndices.has(index) === true
    )
      return;
    const allowed = matchedMaterials?.get(entry.renderableIndex);
    if (matchedMaterials !== null && allowed === undefined) return;
    const slots = submittedMaterialRow(c.materialSlotIndices, index);
    const byMaterial = passes.get(entry.renderableIndex);
    const layout = drawVertexLayout(entry);
    const reflected = recordingDrawReflected(entry);
    const count = entry.submeshIndices?.length ?? entry.mesh.submeshes.length;
    for (let k = 0; k < count; k++) {
      const section =
        entry.mesh.submeshes[entry.submeshIndices ? (entry.submeshIndices[k] as number) : k];
      if (!section) continue;
      const material = materialFromSubmittedSlots(c.materialSlots, slots, section.materialSlot);
      const handle = material.materialHandle ?? 0;
      if (allowed !== undefined && !allowed.has(handle)) continue;
      const draws = submeshMaterialDraws(
        selectedDispatch,
        byMaterial,
        material,
        handle,
        allowed !== undefined,
      );
      const request = (draw: DispatchEntry | undefined) => {
        if (
          c.splitLdrSprite &&
          (draw === undefined
            ? material.transparent === true
            : draw.renderState?.blend !== undefined)
        )
          return;
        resolveDrawPipeline(
          entry,
          section.topology,
          material,
          draw,
          draw === undefined ? material.materialShaderId : draw.materialShaderId,
          draw === undefined ? material.renderState : draw.renderState,
          draw?.vertexEntry,
          selectStandardForwardScreenEntry(options.fragmentEntryPoint, draw?.fragmentEntry),
          false,
          entry.variantSet,
          layout,
          reflected,
        );
      };
      if (isDispatchList(draws)) {
        for (const draw of draws) request(draw);
      } else request(draws);
    }
  });
}

function visitGeometryDrawOrder(
  rows: DrawRows,
  order: GeometryDrawOrder | undefined,
  consumer: _InternalRenderPipelineContext['onRenderableDraw'],
  scratch: RecordingDrawRow,
  record: (entry: ValidatedRenderable, index: number) => void,
) {
  const borrowed = consumer === undefined || consumer.borrowsRows === true;
  const numeric = consumer === undefined || consumer.readsCurrentPose === false;
  if (order === undefined) {
    if (borrowed) visitRecordingDrawRows(rows, record, numeric ? 'pose' : 'source', 0, scratch);
    else visitSubmittedDrawRows(rows, record);
    return;
  }
  for (let ordinal = 0; ordinal < rows.length; ordinal++) {
    const index = order.at(ordinal);
    const entry = borrowed ? recordingDrawRowAt(rows, index, scratch, numeric) : rows.at(index);
    if (entry !== undefined) record(entry, index);
  }
}

/** Overrides keep ordinary selection and order reads unless every actual owner key agrees. */
function admittedGeometryMaterialPasses(
  c: Pick<_InternalRenderPipelineContext, 'geometryMaterialPasses' | 'validatedOrdered'>,
  dispatch: DispatchList | undefined,
  temporal: boolean,
): PreparedGeometryMaterialPasses | undefined {
  const p = c.geometryMaterialPasses;
  return p !== undefined &&
    p.dispatch === dispatch &&
    p.validatedOrdered === c.validatedOrdered &&
    p.temporal === temporal
    ? p
    : undefined;
}

const isDispatchList = (
  draws: DispatchEntry | readonly DispatchEntry[] | undefined,
): draws is readonly DispatchEntry[] => Array.isArray(draws);

export function selectedMaterialPasses(
  selectedDispatch: DispatchList | undefined,
  temporal: boolean,
): ReadonlyMap<number, MaterialPasses> {
  const materialPasses = new Map<number, MaterialPasses>();
  for (const dispatch of selectedDispatch ?? EMPTY_MATERIAL_DRAWS) {
    includeMaterialPass(
      getOrInit(materialPasses, dispatch.renderableIndex, () => new MaterialPasses()),
      dispatch,
      temporal,
    );
  }
  return materialPasses;
}

/** A GPU-driven lane that claimed this exact submesh draw records it instead. */
function gpuDrivenOwnsSubmesh(
  c: _InternalRenderPipelineContext,
  entry: ValidatedRenderable,
  compactDrawIndex: number | undefined,
  passKind: PassKind,
  filter: RenderPipelineGpuDrivenFilter | undefined,
) {
  if (
    compactDrawIndex === undefined ||
    (passKind !== 'forward' && passKind !== 'deferred' && passKind !== 'temporal')
  )
    return false;
  const sourceDraw = entry.source.gpuDrivenDraws?.[compactDrawIndex];
  return (
    sourceDraw !== undefined &&
    c.gpuDrivenSelection?.owns(entry.source, sourceDraw, compactDrawIndex, passKind, filter) ===
      true
  );
}

/**
 * The material passes one submesh records: every material's default pass
 * without a selected dispatch (or for a matched single-layer medium that
 * selected no pass of its own), else its selected passes.
 */
function submeshMaterialDraws(
  selectedDispatch: DispatchList | undefined,
  byMaterial: MaterialPasses | undefined,
  material: MaterialSnapshot,
  handle: number,
  matched: boolean,
): DispatchEntry | readonly DispatchEntry[] | undefined {
  if (selectedDispatch === undefined) return undefined;
  const selected = byMaterial?.get(handle);
  if (
    selected === undefined &&
    matched &&
    (material.surfaceModel === 'single-layer-medium' ||
      material.surfaceModel === 'single-layer-water')
  )
    return undefined;
  return selected ?? EMPTY_MATERIAL_DRAWS;
}

type InstancePose = NonNullable<RenderableSnapshot['instances']>;

function reportInstanceResidency(
  c: InstanceBufferContext,
  inst: InstancePose,
  input: {
    readonly lane: Exclude<InstanceSubmissionLane, 'unresident' | 'unavailable'>;
    readonly requestedBytes: number;
    readonly supportedBytes: number | undefined;
    readonly uploadRanges: readonly { readonly start: number; readonly end: number }[];
    readonly uploadedBytes: number;
  },
) {
  if (inst.collectionId === undefined) return;
  c.frameState.instanceCollections?._reportResidency({
    ...input,
    collectionId: inst.collectionId,
    frameNumber: c.frameState.frameNumber,
    residentGeneration: recordContext(c.runtime).deviceScope.generation,
    backend: c.runtime.device.caps.backendKind,
  });
}

function reportInstanceFailure(
  c: InstanceBufferContext,
  inst: InstancePose,
  error: {
    readonly code: InstanceCollectionFailureCode;
    readonly expected: string;
    readonly hint: string;
  },
  requestedBytes: number,
  supportedBytes: number | undefined,
) {
  if (inst.collectionId === undefined) return;
  c.frameState.instanceCollections?._reportFailure({
    collectionId: inst.collectionId,
    ...error,
    facts: {
      requestedBytes,
      supportedBytes,
      backend: c.runtime.device.caps.backendKind,
      owner: 'renderer.instances',
      cause: error.code,
      recovery: error.hint,
    },
  });
}

function instanceChunksForOwner(c: InstanceBufferContext, ownerKey: InstanceBufferCacheKey) {
  const owners = c.frameState.instanceBufferChunks;
  return owners === undefined
    ? undefined
    : getOrInit(
        owners,
        ownerKey,
        () => new Map<InstanceBufferChunkKey, InstanceBufferCacheEntry>(),
      );
}

const UNIFORM_INSTANCE_STRIDE_BYTES = 16 * Float32Array.BYTES_PER_ELEMENT;
const instanceStrideBytes = (storage: boolean) =>
  (storage ? INSTANCE_STORAGE_STRIDE_FLOATS : 16) * Float32Array.BYTES_PER_ELEMENT;

export function resolveChunkedInstanceDraws(
  c: InstanceBufferContext,
  entry: ValidatedRenderable,
  inst: InstancePose,
  probeBinding: InstanceProbeBinding,
  storageCap?: number,
): readonly GeometryInstanceDraw[] | null {
  const storage = storageCap !== undefined;
  const strideBytes = instanceStrideBytes(storage);
  const cap = storageCap ?? MAX_UNIFORM_INSTANCES * UNIFORM_INSTANCE_STRIDE_BYTES;
  const chunkCapacity = Math.floor(cap / strideBytes);
  const requestedBytes = inst.instanceCount * strideBytes;
  if (chunkCapacity < 1) {
    const expected = `maxStorageBufferBindingSize (${cap}) >= ${strideBytes}`;
    const hint =
      'use a backend with storage-buffer bindings large enough for one InstanceData record';
    reportInstanceFailure(c, inst, { code: 'limit-exceeded', expected, hint }, requestedBytes, cap);
    c.runtime.errorRegistry.fire(
      new RhiError({
        code: 'limit-exceeded',
        expected,
        hint,
        detail: { maxStorageBufferBindingSize: cap, requestedBytes: strideBytes },
      }),
    );
    return null;
  }
  const chunks = instanceChunksForOwner(c, instanceCollectionCacheKey(inst));
  const upload = new InstanceUpload(
    c,
    inst,
    entry,
    storage ? 'chunked-storage' : 'chunked-uniform',
    requestedBytes,
    cap,
  );
  const draws: GeometryInstanceDraw[] = [];
  for (let start = 0; start < inst.instanceCount; start += chunkCapacity) {
    const end = Math.min(inst.instanceCount, start + chunkCapacity);
    const payloadBytes = (end - start) * strideBytes;
    const resident = chunks?.get(start);
    const active =
      resident?.uploadedArchVersion === inst.archVersion &&
      resident.uploadedByteLength === payloadBytes
        ? resident
        : createInstanceBuffer(
            c,
            inst,
            payloadBytes,
            storage ? payloadBytes : INSTANCE_UBO_FULL_ARRAY_BYTES,
            storage,
            requestedBytes,
            cap,
          );
    if (!active || !upload.publish(chunks, start, active, resident, start, end)) return null;
    draws.push(probeBoundInstanceDraw(c, active.buffer.handle, probeBinding, end - start, start));
  }
  retireInstanceChunks(
    c,
    chunks,
    (key) =>
      typeof key === 'number' &&
      !(key >= 0 && key < inst.instanceCount && key % chunkCapacity === 0),
  );
  reportInstanceResidency(c, inst, upload);
  return draws;
}

function createInstanceBuffer(
  c: InstanceBufferContext,
  inst: InstancePose,
  payloadBytes: number,
  capacityBytes: number,
  storage: boolean,
  requestedBytes?: number,
  supportedBytes?: number,
): InstanceBufferCacheEntry | null {
  const { device, errorRegistry } = c.runtime;
  const created = device.createBuffer({
    size: capacityBytes,
    usage:
      (storage ? GPU_BUFFER_USAGE_STORAGE : GPU_BUFFER_USAGE_UNIFORM) | GPU_BUFFER_USAGE_COPY_DST,
    mappedAtCreation: false,
  });
  if (!created.ok) {
    errorRegistry.fire(created.error);
    if (requestedBytes !== undefined)
      reportInstanceFailure(c, inst, created.error, requestedBytes, supportedBytes);
    return null;
  }
  return {
    buffer: new GpuBuffer(device, created.value),
    uploadedArchVersion: inst.archVersion,
    uploadedByteLength: payloadBytes,
    ...(capacityBytes === payloadBytes ? {} : { capacityBytes }),
  };
}

/** One collection upload shares temporal row pairing and diagnostics across all its physical windows. */
class InstanceUpload {
  readonly uploadRanges: InstanceDirtyRange[] = [];
  uploadedBytes = 0;
  readonly #storage: boolean;
  readonly #previous: InstancePose | undefined;
  readonly #pairing: InstancePreviousPairing | 'no-previous-lane';
  #previousRows: InstanceOrdinalOrder | null | undefined;

  constructor(
    private readonly c: InstanceBufferContext,
    private readonly inst: InstancePose,
    entry: ValidatedRenderable,
    readonly lane: 'chunked-storage' | 'chunked-uniform' | 'direct-storage' | 'direct-uniform',
    readonly requestedBytes: number,
    readonly supportedBytes: number | undefined,
  ) {
    this.#storage = lane === 'direct-storage' || lane === 'chunked-storage';
    this.#previous = this.#storage ? entry.source.temporal?.previousInstances : undefined;
    this.#pairing = this.#storage
      ? instancePreviousPairing(inst, this.#previous)
      : 'no-previous-lane';
  }

  publish<K extends InstanceBufferCacheKey>(
    owner: Map<K, InstanceBufferCacheEntry> | undefined,
    key: K,
    active: InstanceBufferCacheEntry,
    previous: InstanceBufferCacheEntry | undefined,
    start: number,
    end: number,
  ): boolean {
    const fresh = active !== previous;
    if (
      !fresh &&
      active.uploadedRevision === this.inst.revision &&
      (this.#pairing !== 'none' || active.uploadedMotionRows?.length === 0)
    )
      return true;
    let accepted = false;
    try {
      const plan = planInstanceUpload({
        activeIsNew: fresh,
        resident: active,
        current: this.inst,
        pairing: this.#pairing,
        window: { start, end },
      });
      if (plan.ranges.length > 0 && !this.#write(active.buffer.handle, start, plan.ranges))
        return false;
      active.uploadedRevision = this.inst.revision;
      active.uploadedMotionRows = plan.motionRows;
      if (owner === undefined) this.c.frameState.transientInstanceBuffers.push(active);
      else if (fresh) owner.set(key, active);
      accepted = true;
    } finally {
      if (!accepted) {
        if (previous?.buffer === active.buffer) owner?.delete(key);
        destroyInstanceBuffer(this.c, active.buffer);
      }
    }
    if (previous !== undefined && previous.buffer !== active.buffer)
      destroyInstanceBuffer(this.c, previous.buffer);
    return true;
  }

  #write(buffer: Buffer, start: number, ranges: readonly InstanceDirtyRange[]): boolean {
    const world = renderWorldFor(this.c.runtime);
    const written = world.frameArena.isActive
      ? this.#writeRanges(world, buffer, start, ranges)
      : world.withFrameArena(() => ok(this.#writeRanges(world, buffer, start, ranges))).unwrap();
    if (!written)
      reportInstanceFailure(
        this.c,
        this.inst,
        {
          code: 'queue-write-buffer-failed',
          expected:
            this.lane === 'chunked-storage'
              ? 'the renderer-owned instance storage buffer accepts the dirty range'
              : this.lane === 'chunked-uniform'
                ? 'the renderer-owned instance uniform buffer accepts the dirty range'
                : 'the renderer-owned instance buffer accepts the dirty ranges',
          hint: 'retry after the active device is healthy or recover the renderer',
        },
        this.requestedBytes,
        this.supportedBytes,
      );
    return written;
  }

  #writeRanges(
    world: ReturnType<typeof renderWorldFor>,
    buffer: Buffer,
    sourceOffsetInstances: number,
    ranges: readonly InstanceDirtyRange[],
  ): boolean {
    const { c, inst } = this;
    if (this.#previousRows === undefined)
      this.#previousRows =
        this.#previous === undefined
          ? null
          : (instanceStoragePairing(
              Math.floor(inst.transforms.length / 16),
              Math.floor(this.#previous.transforms.length / 16),
              inst.generations,
              this.#previous.generations,
            ) ?? null);
    const strideBytes = instanceStrideBytes(this.#storage);
    const available = Math.max(
      0,
      Math.min(inst.instanceCount, Math.floor(inst.transforms.length / 16)) - sourceOffsetInstances,
    );
    const previous = this.#previous?.transforms ?? inst.transforms;
    const untagged = inst.generations === undefined && this.#previous?.generations === undefined;
    for (const range of ranges) {
      const start = Math.max(0, Math.min(available, range.start));
      const end = Math.max(start, Math.min(available, range.end));
      if (end <= start) continue;
      const first = sourceOffsetInstances + start;
      const count = end - start;
      // Legacy untagged inputs can pair by ordinal when the submitted range is complete.
      const order =
        untagged && (first + count) * 16 <= previous.length
          ? SAME_INSTANCE_ORDINALS
          : (this.#previousRows ?? undefined);
      const written = this.#storage
        ? c.runtime.device.queue.writeBuffer(
            buffer,
            start * strideBytes,
            packInstanceStorageRange(
              world.frameArena.alloc(Float32Array, count * INSTANCE_STORAGE_STRIDE_FLOATS).unwrap(),
              inst.transforms,
              previous,
              first,
              count,
              order,
              inst.generations,
            ),
          )
        : c.runtime.device.queue.writeBuffer(
            buffer,
            start * strideBytes,
            inst.transforms,
            first * 16,
            count * 16,
          );
      if (!written.ok) {
        c.runtime.errorRegistry.fire(written.error);
        return false;
      }
      if (inst.collectionId !== undefined) {
        this.uploadRanges.push({ start: first, end: first + count });
        this.uploadedBytes += count * strideBytes;
      }
    }
    return true;
  }
}

type InstanceBufferContext = Pick<
  _InternalRenderPipelineContext,
  'runtime' | 'pipelineState' | 'frameState' | 'bindGroupCounts'
>;

type SceneDirectDraw = {
  instanceBuffer: Buffer;
  instanceBindGroup: BindGroup;
  readonly probeOffset: -1;
  instanceCount: number;
  firstInstance: number;
};

interface SceneDirectInstanceAddress {
  readonly scene: NonNullable<_InternalRenderPipelineContext['gpuDrivenScene']>;
  readonly layout: BindGroupLayout;
  slot: number;
  firstInstance: number;
  instanceCount: number;
}

/** Inspect residency for pipeline selection without consuming the slot's upload receipt. */
function readSceneDirectInstanceAddress(
  c: Pick<_InternalRenderPipelineContext, 'gpuDrivenSceneSlotForEntity'>,
  entry: ValidatedRenderable,
  address: SceneDirectInstanceAddress,
): boolean {
  const inst = entry.source.instances;
  if (inst === undefined) return false;
  const slot =
    entry.sceneSlot?.slot ?? c.gpuDrivenSceneSlotForEntity?.(entry.source.entityKey)?.slot;
  const instanceCount = inst.instanceCount;
  if (
    slot === undefined ||
    instanceCount === 0 ||
    entry.source.spriteInstances !== undefined ||
    entry.source.skinBinding !== undefined ||
    entry.source.probeBlendRecord !== undefined ||
    entry.cpuInstanceLods !== undefined
  )
    return false;
  const lastOrdinal = instanceCount - 1;
  const lastInstance = address.scene.instanceIndexForSlot(slot, lastOrdinal);
  if (lastInstance === undefined) return false;
  address.slot = slot;
  address.firstInstance = lastInstance - lastOrdinal;
  address.instanceCount = instanceCount;
  return true;
}

function resolveSceneDirectInstanceDraws(
  c: InstanceBufferContext,
  entry: ValidatedRenderable,
  address: SceneDirectInstanceAddress,
  output: SceneDirectDraw[],
): readonly GeometryInstanceDraw[] {
  const { scene, layout, slot, firstInstance, instanceCount } = address;
  const inst = entry.source.instances;
  if (inst?.collectionId !== undefined && c.frameState.instanceCollections !== undefined) {
    const upload = scene.takeInstanceUpload(slot);
    reportInstanceResidency(c, inst, {
      lane: 'gpu-scene',
      requestedBytes: instanceCount * GPU_SCENE_LAYOUTS.transform.stride,
      supportedBytes: undefined,
      uploadRanges: upload.ranges,
      uploadedBytes: upload.bytes,
    });
  }
  const tex = scene.tableTextures;
  const instanceBuffer = tex ? c.pipelineState.identityInstanceBuffer : scene.instanceBuffer;
  const group = getOrCreateFromChain(
    c.frameState.instancesBgShared ?? new WeakMap<object, unknown>(),
    tex
      ? [layout, tex.instance, tex.primitive, tex.transform]
      : [layout, instanceBuffer, scene.primitiveBuffer, scene.transformBuffer],
    tex ? 'scene-direct-texture-tables' : 'scene-direct-instances',
    () =>
      unwrapRhi(
        c.runtime.device.createBindGroup({
          label: tex ? 'pbr-scene-direct-texture-tables-bg' : 'pbr-scene-direct-instances-bg',
          layout,
          entries: tex
            ? [bgView(0, tex.instance), bgView(6, tex.primitive), bgView(7, tex.transform)]
            : [
                bgBuf(0, instanceBuffer),
                bgBuf(6, scene.primitiveBuffer),
                bgBuf(9, scene.transformBuffer),
              ],
        }),
      ),
    c.bindGroupCounts,
  );
  const draw = output[0];
  if (draw === undefined)
    output.push({
      instanceBuffer,
      instanceBindGroup: group,
      probeOffset: -1,
      instanceCount,
      firstInstance,
    });
  else
    Object.assign(draw, { instanceBuffer, instanceBindGroup: group, instanceCount, firstInstance });
  return output;
}

export class PassGeometryInstances {
  private ordinary?: readonly [GeometryInstanceDraw];
  private sentinel?: readonly [GeometryInstanceDraw];
  private sentinelLayout: InstanceBufferContext['pipelineState']['probeInstancesBindGroupLayout'];

  constructor(private readonly context: InstanceBufferContext) {}

  identity(): readonly [GeometryInstanceDraw] {
    const c = this.context;
    this.ordinary ??= [
      probeBoundInstanceDraw(c, c.pipelineState.identityInstanceBuffer, undefined, 1),
    ];
    return this.ordinary;
  }

  resolve(
    entry: ValidatedRenderable,
    useProbeBlend: boolean,
  ): readonly GeometryInstanceDraw[] | null {
    const c = this.context;
    if (
      entry.source.instances !== undefined ||
      entry.source.spriteInstances !== undefined ||
      entry.source.probeBlendRecord !== undefined
    )
      return resolveGeometryInstanceBuffer(c, entry, this.identity(), useProbeBlend);
    if (!useProbeBlend || !c.runtime.device.caps.storageBuffer) return this.identity();
    const resident = c.frameState.probeBlendRecordBuffer;
    const buffer =
      resident === undefined || resident.device !== c.runtime.device || resident.isDestroyed
        ? ensureProbeBlendRecordBuffer(c.runtime.device, c.frameState, undefined)
        : resident.handle;
    const layout = c.pipelineState.probeInstancesBindGroupLayout;
    if (
      this.sentinel === undefined ||
      this.sentinel[0].probeBuffer !== buffer ||
      this.sentinelLayout !== layout
    ) {
      this.sentinel = [
        probeBoundInstanceDraw(c, c.pipelineState.identityInstanceBuffer, { buffer, offset: 0 }, 1),
      ];
      this.sentinelLayout = layout;
    }
    return this.sentinel;
  }
}

export function resolveGeometryInstanceBuffer(
  c: InstanceBufferContext,
  entry: ValidatedRenderable,
  identityPackedDraws: readonly GeometryInstanceDraw[],
  useProbeBlend: boolean,
): readonly GeometryInstanceDraw[] | null {
  const inst = entry.source.instances;
  if (entry.source.spriteInstances !== undefined)
    return resolveSpriteInstanceDraws(c, entry).map(({ buffer, count, firstInstanceOrdinal }) =>
      probeBoundInstanceDraw(c, buffer, undefined, count, firstInstanceOrdinal),
    );
  const probeBinding: InstanceProbeBinding =
    !useProbeBlend || !c.runtime.device.caps.storageBuffer
      ? undefined
      : entry.source.probeBlendRecord === undefined
        ? {
            buffer: ensureProbeBlendRecordBuffer(c.runtime.device, c.frameState, undefined),
            offset: 0,
          }
        : resolveProbeBlendBuffer(c, entry.source.probeBlendRecord);
  if (inst === undefined) {
    const identity = identityPackedDraws[0];
    if (identity === undefined) return null;
    return probeBinding === undefined
      ? identityPackedDraws
      : [
          {
            ...identity,
            ...probeBoundInstanceDraw(
              c,
              c.pipelineState.identityInstanceBuffer,
              probeBinding,
              identity.instanceCount,
            ),
          },
        ];
  }
  // A present, empty Instances array means zero draws. Do not fall back to
  // the shared identity buffer, which would silently render one instance.
  if (inst.instanceCount === 0) return [];
  // Uniform-only CPU LOD pages may reorder opaque instances within each page.
  // Source ordinals remain the authority; blended collections retain their draw order.
  if (
    !c.runtime.device.caps.storageBuffer &&
    entry.cpuInstanceLods !== undefined &&
    entry.renderState?.blend === undefined &&
    [entry.source.material, ...entry.source.materials].every(
      (material) =>
        material.snapshot.transparent !== true &&
        material.snapshot.passes.every((pass) => pass.renderState?.blend === undefined),
    )
  )
    return resolveUniformLodInstanceDraws(c, entry, inst, probeBinding);
  // feat-20260526-pbr-uniform-fallback-no-storage-buffer M3 / w13:
  // caps.storageBuffer===false -> uniform fallback with 128-instance
  // cap (128 * 64B = 8192B < WebGL2 min 16384B UBO limit).
  // caps.storageBuffer===true -> existing storage buffer path unchanged.
  if (c.runtime.device.caps.storageBuffer === false && inst.instanceCount > MAX_UNIFORM_INSTANCES)
    return resolveChunkedInstanceDraws(c, entry, inst, probeBinding);
  return resolveDirectInstanceDraws(c, entry, inst, probeBinding);
}

type InstanceProbeBinding = ReturnType<typeof resolveProbeBlendBuffer> | undefined;

/** One instanced draw over `instanceBuffer`, carrying the entity's probe binding. */
function probeBoundInstanceDraw(
  c: InstanceBufferContext,
  instanceBuffer: Buffer,
  probeBinding: InstanceProbeBinding,
  instanceCount: number,
  firstInstanceOrdinal?: number,
): GeometryInstanceDraw {
  return {
    instanceBuffer,
    instanceBindGroup: resolveGeometryInstancesBindGroup(c, instanceBuffer, probeBinding?.buffer),
    ...(probeBinding?.buffer === undefined ? {} : { probeBuffer: probeBinding.buffer }),
    probeOffset: probeBinding?.offset ?? -1,
    instanceCount,
    ...(firstInstanceOrdinal === undefined ? {} : { firstInstanceOrdinal }),
  };
}

function destroyInstanceBuffer(c: InstanceBufferContext, buffer: GpuBuffer) {
  if (buffer.isDestroyed) return;
  const destroyed = buffer.destroy();
  if (!destroyed.ok) c.runtime.errorRegistry.fire(destroyed.error);
}

/** Only a proven adjacent revision can narrow uploads to dirty source ordinals. */
function lodPermutationNeedsUpload(
  cached: InstanceBufferCacheEntry,
  inst: InstancePose,
  ordinals: readonly number[],
  isNew: boolean,
) {
  if (isNew) return true;
  if (cached.uploadedRevision === inst.revision) return false;
  if (
    inst.revision === undefined ||
    cached.uploadedRevision === undefined ||
    inst.revision !== cached.uploadedRevision + 1 ||
    inst.dirtyRanges === undefined
  )
    return true;
  return ordinals.some((o) => inst.dirtyRanges?.some((r) => o >= r.start && o < r.end));
}

function retireInstanceChunks(
  c: InstanceBufferContext,
  chunks: Map<InstanceBufferChunkKey, InstanceBufferCacheEntry> | undefined,
  shouldRetire: (key: InstanceBufferChunkKey, entry: InstanceBufferCacheEntry) => boolean,
) {
  if (!chunks) return;
  for (const [key, entry] of chunks) {
    if (!shouldRetire(key, entry)) continue;
    destroyInstanceBuffer(c, entry.buffer);
    chunks.delete(key);
  }
}

/** Camera permutations share immutable source pages, never buffers with different ordinal maps. */
function resolveUniformLodInstanceDraws(
  c: InstanceBufferContext,
  entry: ValidatedRenderable,
  inst: InstancePose,
  probeBinding: InstanceProbeBinding,
): readonly GeometryInstanceDraw[] | null {
  const chunks = instanceChunksForOwner(c, instanceCollectionCacheKey(inst));
  const frame = c.frameState.frameNumber;
  retireInstanceChunks(
    c,
    chunks,
    (key, cached) => typeof key === 'string' && (cached.usedFrame ?? -Infinity) < frame - 1,
  );
  const pages = [];
  for (let first = 0; first < inst.instanceCount; first += MAX_UNIFORM_INSTANCES)
    pages.push({
      firstInstanceOrdinal: first,
      instanceCount: Math.min(MAX_UNIFORM_INSTANCES, inst.instanceCount - first),
    });
  const draws: GeometryInstanceDraw[] = [];
  let uploadedBytes = 0;
  const uploadRanges: { start: number; end: number }[] = [];
  for (const page of cpuInstanceLodDraws(entry, 0, pages, true)) {
    const ordinals = page.instanceOrdinals;
    if (ordinals === undefined || page.lodLevel === undefined) continue;
    const key = ordinals.join(',');
    const previous = chunks?.get(key);
    const active =
      previous?.uploadedArchVersion === inst.archVersion
        ? previous
        : createInstanceBuffer(
            c,
            inst,
            ordinals.length * UNIFORM_INSTANCE_STRIDE_BYTES,
            INSTANCE_UBO_FULL_ARRAY_BYTES,
            false,
          );
    if (active === null) return null;
    const isNew = active !== previous;
    if (lodPermutationNeedsUpload(active, inst, ordinals, isNew)) {
      const packed = new Float32Array(ordinals.length * 16);
      for (let i = 0; i < ordinals.length; i++) {
        const o = ordinals[i] as number;
        packed.set(inst.transforms.subarray(o * 16, (o + 1) * 16), i * 16);
      }
      const written = c.runtime.device.queue.writeBuffer(active.buffer.handle, 0, packed);
      if (!written.ok) {
        if (isNew) destroyInstanceBuffer(c, active.buffer);
        c.runtime.errorRegistry.fire(written.error);
        return null;
      }
      uploadedBytes += packed.byteLength;
      for (const ordinal of ordinals) uploadRanges.push({ start: ordinal, end: ordinal + 1 });
    }
    if (isNew && previous !== undefined) destroyInstanceBuffer(c, previous.buffer);
    active.uploadedRevision = inst.revision;
    active.usedFrame = frame;
    if (chunks === undefined) c.frameState.transientInstanceBuffers.push(active);
    else if (isNew) chunks.set(key, active);
    draws.push({
      ...probeBoundInstanceDraw(c, active.buffer.handle, probeBinding, ordinals.length),
      lodLevel: page.lodLevel,
    });
  }
  reportInstanceResidency(c, inst, {
    lane: 'chunked-uniform',
    requestedBytes: inst.instanceCount * UNIFORM_INSTANCE_STRIDE_BYTES,
    supportedBytes: MAX_UNIFORM_INSTANCES * UNIFORM_INSTANCE_STRIDE_BYTES,
    uploadRanges,
    uploadedBytes,
  });
  return draws;
}

/**
 * One storage (or uniform-fallback) buffer for the whole collection. Cap-gate
 * (LimitExceededDetail single emit point — feat-20260514 M3 / w15 anchor):
 * `requestedBytes <= maxStorageBufferBindingSize`. Derive the size from the
 * authoring count; storage packing is deferred until uploadInstanceRanges
 * confirms a new or dirty resident.
 */
function resolveDirectInstanceDraws(
  c: InstanceBufferContext,
  entry: ValidatedRenderable,
  inst: InstancePose,
  probeBinding: InstanceProbeBinding,
): readonly GeometryInstanceDraw[] | null {
  const { runtime, frameState } = c;
  const uniformFallback = runtime.device.caps.storageBuffer === false;
  const requestedBytes = inst.instanceCount * instanceStrideBytes(!uniformFallback);
  const cap = runtime.device.limits.maxStorageBufferBindingSize;
  if (!uniformFallback && typeof cap === 'number' && cap > 0 && requestedBytes > cap)
    return resolveChunkedInstanceDraws(c, entry, inst, probeBinding, cap);
  // Cache keys tag authored collections, WaterMesh draws, and legacy owners
  // separately; worldId scopes WaterMesh and legacy source identities.
  const entityCacheKey = instanceCollectionCacheKey(inst);
  const cached = frameState.instanceBuffers.get(entityCacheKey);
  const acquired = acquireDirectInstanceBuffer(c, inst, cached, requestedBytes);
  if (acquired === null) return null;
  if (acquired === undefined)
    return [probeBoundInstanceDraw(c, c.pipelineState.identityInstanceBuffer, probeBinding, 1)];
  const upload = new InstanceUpload(
    c,
    inst,
    entry,
    uniformFallback ? 'direct-uniform' : 'direct-storage',
    requestedBytes,
    uniformFallback ? MAX_UNIFORM_INSTANCES * UNIFORM_INSTANCE_STRIDE_BYTES : cap,
  );
  if (
    !upload.publish(
      frameState.instanceBuffers,
      entityCacheKey,
      acquired,
      cached,
      0,
      inst.instanceCount,
    )
  )
    return null;
  reportInstanceResidency(c, inst, upload);
  const chunks = frameState.instanceBufferChunks?.get(entityCacheKey);
  if (chunks !== undefined) {
    retireInstanceChunks(c, chunks, (key) => typeof key === 'number');
    if (chunks.size === 0) frameState.instanceBufferChunks?.delete(entityCacheKey);
  }
  return [
    probeBoundInstanceDraw(
      c,
      acquired.buffer.handle,
      probeBinding,
      Math.max(1, inst.instanceCount),
    ),
  ];
}

/**
 * Reuse the cached buffer while the archetype version and byte length hold,
 * else create (and cache) a fresh one. Undefined when no bytes are requested;
 * null after a reported creation failure.
 */
function acquireDirectInstanceBuffer(
  c: InstanceBufferContext,
  inst: InstancePose,
  cached: InstanceBufferCacheEntry | undefined,
  requestedBytes: number,
): InstanceBufferCacheEntry | null | undefined {
  const sameArchetype = cached?.uploadedArchVersion === inst.archVersion;
  if (sameArchetype && cached.uploadedByteLength === requestedBytes) return cached;
  if (!(requestedBytes > 0)) return undefined;
  const uniformFallback = c.runtime.device.caps.storageBuffer === false;
  // A collection whose count changes (spawned and retired members) keeps its
  // buffer and bind group while the payload fits the reservation; the caller
  // treats the resized entry as new and uploads the whole payload.
  const capacity = cached?.capacityBytes ?? cached?.uploadedByteLength ?? 0;
  const stride = instanceStrideBytes(!uniformFallback);
  if (
    sameArchetype &&
    requestedBytes <= capacity &&
    (uniformFallback || !shouldShrinkCapacity(requestedBytes / stride, capacity / stride))
  ) {
    const { uploadedRevision: _revision, uploadedMotionRows: _motion, ...rest } = cached;
    return { ...rest, capacityBytes: capacity, uploadedByteLength: requestedBytes };
  }
  const cap = c.runtime.device.limits.maxStorageBufferBindingSize;
  const reserved =
    sameArchetype && !uniformFallback
      ? Math.min(
          dynamicCapacity(requestedBytes / stride) * stride,
          typeof cap === 'number' && cap > 0 ? Math.floor(cap / stride) * stride : Infinity,
        )
      : requestedBytes;
  return createInstanceBuffer(
    c,
    inst,
    requestedBytes,
    uniformFallback ? INSTANCE_UBO_FULL_ARRAY_BYTES : reserved,
    !uniformFallback,
    requestedBytes,
    cap,
  );
}

function resolveSurfaceDirectInstanceDraws(
  c: _InternalRenderPipelineContext,
  entry: ValidatedRenderable,
  drawItemIndex: number,
  draws: readonly GeometryInstanceDraw[],
): readonly GeometryInstanceDraw[] | null {
  const resolve = c.gpuDrivenStandardPbrFrameResources?.surfaceDirectInstances;
  if (resolve === undefined) {
    c.runtime.errorRegistry.fire(
      unavailable(
        'the prepared Surface producer publishes the direct slot-3 resource closure',
        'prepare the retained Surface frame before recording direct medium draws',
      ),
    );
    return null;
  }
  const resolved: GeometryInstanceDraw[] = [];
  for (const draw of draws) {
    const direct = resolve({
      includeMemberIds: c.frameState.surfaceSubmissionObservation !== undefined,
      entityKey: entry.source.entityKey,
      drawItemIndex,
      instanceCount: draw.instanceCount,
      firstInstanceOrdinal: draw.firstInstanceOrdinal ?? 0,
      instanceBuffer: draw.instanceBuffer,
      ...(draw.probeBuffer === undefined ? {} : { probeBuffer: draw.probeBuffer }),
      ...(draw.probeOffset < 0 ? {} : { probeOffset: draw.probeOffset }),
    });
    if (!direct.ok) {
      c.runtime.errorRegistry.fire(direct.error);
      return null;
    }
    resolved.push({
      ...draw,
      instanceBindGroup: direct.value.bindGroup,
      dynamicOffsets: direct.value.dynamicOffsets,
      surfaceFrameBase: direct.value.frameBase,
      surfaceMemberIds: direct.value.memberIds,
    });
  }
  return resolved;
}

export function resolveProbeBlendBuffer(
  c: InstanceBufferContext,
  record: ProbeBlendRecord | undefined,
): { readonly buffer: Buffer; readonly offset: number } {
  const { runtime, frameState } = c;
  if (record === undefined) throw new Error('probe blend record is required for probe allocation');
  const buffer = ensureProbeBlendRecordBuffer(runtime.device, frameState, [
    { cacheKey: record.objectKey, record },
  ]);
  if (buffer === undefined) throw new Error('probe blend record buffer allocation failed');
  return { buffer, offset: probeBlendRecordOffset(record.objectKey) };
}

export function resolveGeometryInstancesBindGroup(
  c: InstanceBufferContext,
  instanceBuffer: Buffer,
  probeBuffer?: Buffer,
): BindGroup {
  const { runtime, pipelineState, frameState, bindGroupCounts } = c;
  const layout =
    probeBuffer === undefined
      ? pipelineState.instancesBindGroupLayout
      : pipelineState.probeInstancesBindGroupLayout;
  if (layout === undefined) throw new Error('probe instances bind-group layout is unavailable');
  return getOrCreateFromChain(
    frameState.instancesBgShared ?? new WeakMap<object, unknown>(),
    probeBuffer === undefined ? [layout, instanceBuffer] : [layout, instanceBuffer, probeBuffer],
    probeBuffer === undefined ? 'instances-no-probe' : 'instances-probe',
    () =>
      unwrapRhi(
        runtime.device.createBindGroup({
          label: 'pbr-instances-bg',
          layout,
          entries: [
            bgBuf(0, instanceBuffer),
            ...(probeBuffer === undefined
              ? []
              : [bgBuf(1, probeBuffer, 0, PROBE_BLEND_RECORD_BYTE_SIZE)]),
          ],
        }),
      ),
    bindGroupCounts,
  );
}
