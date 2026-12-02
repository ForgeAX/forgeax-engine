import type { MeshVertexStreamRange, VertexLayoutProjection } from '@forgeax/engine-geometry';
import { vertexLayoutHasColor } from '@forgeax/engine-geometry';
import { probeVideoHighPerfUpload } from '@forgeax/engine-graphics-extras';
import {
  type BindGroup,
  type BindGroupEntry,
  type Buffer,
  type PipelineLayout,
  type RenderBundle,
  type RenderPipeline,
  type RenderPipelineDescriptor,
  type Result,
  type RhiDevice,
  RhiError,
  type RhiRenderCommands,
  type RhiRenderPassEncoder,
  type Sampler,
  type ShaderModule,
} from '@forgeax/engine-rhi';
import {
  findMaterialShaderEntry,
  type MaterialShaderArtifact,
  STANDARD_ORM_REUSE_BIT,
  STANDARD_PIPELINE_PARAM_SCHEMA,
  STANDARD_TEXTURE_MASK_OVERRIDE,
} from '@forgeax/engine-shader';
import {
  isTriangleTopology,
  type PassSelector,
  type PrimitiveTopology,
} from '@forgeax/engine-types';
import { bgBuf, bgSamp, bgView, getOrInit } from '../assembly/bgl-helpers';
import { transmissionBackdropAvailable } from '../assembly/device-feature-admission';
import {
  MaterialPipelineRequestCache,
  type MaterialPipelineRequestFacts,
} from '../assembly/material/pipeline-request-cache';
import { meshSsboBuffer, meshSsboBufferBinding } from '../assembly/mesh-ssbo-grow';
import type { MeshGpuHandles, MeshGpuRange } from '../device/gpu-residency';
import { PassMeshVertexBindings } from '../device/mesh-vertex-streams';
import { atmosphereBindings } from '../environment/bindings';
import { gpuLanePreparesAsynchronously } from '../gpu-driven/batch-execution';
import { GPU_DRIVEN_INDIRECT_COMMAND_BYTES } from '../gpu-driven/batch-layout';
import type { GpuDrivenBatch, SubmissionPlan } from '../gpu-driven/batch-topology';
import type { GpuDrawSelection } from '../gpu-driven/draw-selection';
import { prepareHiddenMaterialExecutions } from '../gpu-driven/material-artifacts';
import type { PreparedRasterBindings } from '../gpu-driven/prepared-raster-bundle';
import type { GpuDrivenShadowBatchProjection } from '../gpu-driven/production-raster';
import { lodCoverageMayFade } from '../gpu-driven/production-raster-lod';
import { sameMaterialArtifact } from '../gpu-driven/production-raster-prepare';
import { batchAdmission } from '../gpu-driven/retained-batch-inputs';
import { staticShadowViewIdentity } from '../gpu-driven/shadow-view-identity';
import {
  type ShadowDirtyRect,
  type ShadowViewIdentity,
  shadowViewIdentityKey,
} from '../gpu-driven/shadow-views';
import type { GpuDrivenView } from '../gpu-driven/view-gpu';
import {
  assembleMaterialWithSkylightEntries,
  type SkylightBindGroupResources,
  skylightBindGroupResources,
} from '../ibl/skylight-bind-group';
import { materialAlphaMask } from '../material-alpha-mask';
import { reflectedRenderState } from '../material-render-state';
import { ownedMaterialValues } from '../material-resource';
import {
  effectiveStandardSurfaceDiscards,
  standardSurfaceDiscardMask,
  variantSetForSurfaceDiscards,
} from '../material-stage-constants';
import {
  buildPbrMaterialUserRegionEntries,
  omittedStandardMaterialBindings,
  pbrSkinMeshDynamicOffsets,
  SHADOW_CASTER_SHADER_ID,
  shadowCasterVariantSet,
} from '../pbr-pipeline';
import { renderStateHash } from '../pipeline-spec';
import type { RenderResourceScope } from '../publication/resource-scope';
import type { CameraSnapshot, FramePresentationPendingReason } from '../render-contract';
import type { RenderPipelineFrame } from '../render-pipeline';
import type { DispatchList, MaterialSnapshot, RenderableSnapshot } from '../render-system-extract';
import { markPipelinePreparationPending } from '../render-system-presentation';
import {
  type AcceptedMaterial,
  hasShadowPasses,
  type MaterialDispatchPass,
  MaterialFrame,
  shadowDispatchRequiresPreparation,
} from '../scene/material-dispatch';
import { drawPoseReflected } from '../scene/mesh-draw';
import { matchPass } from '../systems/pass-selector';
import type { TerrainShadowReceiver } from '../terrain/shadow-family';
import { waterGpuMeshDrawBuffers } from '../water/gpu-mesh-draw';
import { cpuInstanceLodDraws } from './cpu-lod';
import { recordingDrawReflected, visitRecordingDrawRows } from './draw-row-pages';
import { FirstEntryMap } from './first-entry-map';
import { meshBufferBindGroup } from './frame-lighting';
import type { MaterialBgAssemblyCacheEntry, ValidatedRenderable } from './frame-snapshot';
import { PassMeshBindGroup, rasterMaterialOffset } from './geometry-bind-offsets';
import { drawVertexLayout, type PipelineRequestRuntime } from './geometry-pipeline-requests';
import { countDirectGeometry } from './geometry-recording';
import {
  type GeometryInstanceDraw,
  geometrySkinBindGroup,
  geometryVertexBuffer,
  PassGeometryInstances,
  resolveGeometryInstanceBuffer,
  waterGeometryGroup2,
} from './main-pass-geometry';
import {
  buildPerSubmeshMaterialBg,
  type MaterialBindingAddress,
  materialBindingResourcesCurrent,
  type PerSubmeshMaterialBgDeps,
  prepareMaterialSkylight,
  sameSkylightBindings,
} from './main-pass-material';
import {
  findFromChain,
  getOrCreateFromChain,
  getOrCreateFromChainResult,
  MESH_PER_ENTITY_STRIDE,
  MeshDrawUploads,
  meshDrawSlot,
} from './mesh-ssbo';
import type { _InternalRenderPipelineContext, MaterialShaderPipelineEntry } from './render-context';
import { MATERIAL_UNIFORM_BYTES } from './render-context';
import { directionalShadowCasterOffset, spotShadowCasterOffset } from './shadow-caster-uniforms';
import { admittedShadowWindings, rasterShadowWindings, shadowViewContains } from './shadow-culling';
import { captureShadowMaterialBinding } from './shadow-material-table-bindings';
import { capturesShadowBundleWorkload, recordShadowBundleWorkload } from './shadow-raster-ledger';
import { type ShadowRasterBindingRow, ShadowRasterRows } from './shadow-raster-rows';
import { appendViewLightingEntries, shadowViewBindingKeys } from './shadow-view-resources';
import { submeshRange } from './submesh-range';
import { pointShadowViewOffset } from './view-ubo';

/**
 * Renderer-owned capable shadow submission. The view/counter/indirect ABI is
 * shared with the main GPU-driven lane; this record only supplies the
 * prepared per-batch raster state that cannot be inferred from a raw scene.
 * When present, the capable lane emits one indirect command per topology batch
 * and never walks `validatedOrdered`.
 */
export interface GpuDrivenShadowBatch {
  readonly indirectOffset: number;
  readonly pipeline: RenderPipeline;
  readonly meshBindGroup: BindGroup;
  /** One visible-segment window per LOD level command, in level order. */
  readonly visibleBindGroups: readonly BindGroup[];
  readonly deformation: 'rigid' | 'skin';
  /** Complete binding for this batch, including opaque batches after custom casters. */
  readonly materialGroup: BindGroup;
  readonly vertexBuffer: Buffer;
  readonly vertexStreams?: readonly MeshVertexStreamRange[] | undefined;
  readonly indexBuffer?: Buffer | undefined;
  readonly indexFormat?: 'uint16' | 'uint32' | undefined;
}

export interface GpuDrivenShadowSubmission {
  readonly view: GpuDrivenView;
  readonly batches: readonly GpuDrivenShadowBatch[];
}

type PreparedGpuDrivenShadowSubmission =
  | ShadowRasterRows
  | {
      readonly lane: 'bundles';
      readonly view: GpuDrivenView;
      readonly bundles: readonly RenderBundle[];
      readonly workload?: { readonly indirect: number; readonly indexedIndirect: number };
    };

export function ensureTypedShadowViewBg(
  c: Pick<
    _InternalRenderPipelineContext,
    'runtime' | 'frameState' | 'pipelineState' | 'bindGroupCounts'
  >,
  viewOffset: number,
  cascadeOffset: number,
  variant: string,
  owned = false,
): BindGroup | null {
  const { runtime, frameState, pipelineState } = c;
  if (owned) {
    const hit = pipelineState.shadowViewResources
      ?.resolve(pipelineState, frameState.viewBindGroupCache)
      ?.get(variant);
    if (hit !== undefined) return hit;
  }

  const binding = shadowViewBindingKeys(pipelineState);
  if (binding === undefined) return null;
  const keys = binding.keys;
  try {
    return getOrCreateFromChain(
      frameState.viewBindGroupCache,
      keys,
      variant,
      () => {
        const entries = atmosphereBindings(pipelineState);
        const neutral = pipelineState.defaultWhiteTextureView;
        appendViewLightingEntries(entries, pipelineState, {
          storage: runtime.device.caps.storageBuffer,
          extended: binding.extended,
          projectorAvailable: pipelineState.projectorAvailable !== false,
          shadowSampler: keys[binding.samplerIndex] as Sampler,
          directional: pipelineState.shadowArrayFallbackTextureView,
          point: pipelineState.shadowAtlasFallbackTextureView,
          spot: pipelineState.shadowArrayFallbackTextureView,
          cloud: neutral,
          projector: neutral,
          projectorSampler: pipelineState.defaultSampler,
          linearSampler: pipelineState.defaultSampler,
          viewOffset,
          cascadeOffset,
        });
        return unwrapRhi(
          runtime.device.createBindGroup({
            label: variant,
            layout: pipelineState.viewBindGroupLayout,
            entries,
          }),
        );
      },
      c.bindGroupCounts,
    );
  } catch (error) {
    if (error instanceof RhiError) {
      runtime.errorRegistry.fire(error);
      return null;
    }
    throw error;
  }
}

const internalShadowError = (expected: string, hint: string) =>
  new RhiError({ code: 'internal-error', expected, hint });
const unavailable = (expected: string, hint: string) => RhiError.unavailable(expected, hint);
const unwrapRhi = <T>(r: Result<T, RhiError>) => {
  if (!r.ok) throw r.error;
  return r.value;
};

function shadowMaterial(
  c: Pick<_InternalRenderPipelineContext, 'materialFrame'>,
  source: RenderableSnapshot,
  slot: number,
  published?: AcceptedMaterial,
) {
  const resource = source.materials[slot] ?? source.material;
  if (published?.resource === resource) return published;
  const accepted = c.materialFrame?.get(resource);
  if (!accepted)
    throw internalShadowError(
      'the accepted material frame for each ShadowCaster draw',
      'retain the shared material publication through shadow recording',
    );
  return accepted;
}

const shadowViewClipping = (clipping: CameraSnapshot['clipping'] | undefined) =>
  clipping?.clipShadows === true && clipping.planes.length > 0;

function shadowViewVariantSet(
  variantSet: string | undefined,
  clipping: CameraSnapshot['clipping'] | undefined,
  lodCoverage = false,
  artifact?: MaterialShaderArtifact,
) {
  const mask = standardSurfaceDiscardMask(lodCoverage, shadowViewClipping(clipping));
  const requested =
    artifact === undefined ? mask : effectiveStandardSurfaceDiscards(artifact, mask);
  return requested === undefined ? variantSet : variantSetForSurfaceDiscards(variantSet, requested);
}

function gpuShadowSkinOffsets(view: GpuDrivenView) {
  const task = view.skinTaskBinding();
  if (!task)
    throw unavailable(
      'the selected shadow view Skin task output',
      'prepare the fixed Skin root pair before recording shadow consumers',
    );
  return [task.auxiliaryOffset];
}

/** Record the capable shadow lane from the shared view's indirect arguments. */
export function recordGpuDrivenShadowIndirect(
  pass: RhiRenderPassEncoder,
  submission: GpuDrivenShadowSubmission,
): void {
  const indirect = submission.view.indirectBuffer;
  if (indirect === undefined) {
    throw internalShadowError(
      'GPU-driven shadow view indirect buffer',
      'publish a prepared view generation before recording a capable shadow pass',
    );
  }
  let currentPipeline: RenderPipeline | undefined;
  const vertexBindings = new PassMeshVertexBindings(pass);
  let currentIndex: Buffer | undefined;
  let currentIndexFormat: GpuDrivenShadowBatch['indexFormat'];
  let currentMaterial: BindGroup | undefined;
  let currentMesh: BindGroup | undefined;
  let currentDeformation: GpuDrivenShadowBatch['deformation'] | undefined;
  let currentVisible: BindGroup | undefined;
  for (const raster of submission.batches) {
    if (currentPipeline !== raster.pipeline) {
      pass.setPipeline(raster.pipeline);
      currentPipeline = raster.pipeline;
    }
    if (raster.vertexStreams === undefined) vertexBindings.bindSingle(raster.vertexBuffer);
    else vertexBindings.bind(raster.vertexBuffer, raster.vertexStreams);
    if (currentMaterial !== raster.materialGroup) {
      pass.setBindGroup(1, raster.materialGroup, [0]);
      currentMaterial = raster.materialGroup;
    }
    if (raster.indexBuffer !== undefined) {
      const indexFormat = raster.indexFormat;
      if (indexFormat === undefined) {
        throw internalShadowError(
          `index format for prepared shadow raster offset ${raster.indirectOffset}`,
          'publish the geometry layout projection with the capable shadow batch',
        );
      }
      if (currentIndex !== raster.indexBuffer || currentIndexFormat !== indexFormat) {
        const boundBuffer = raster.indexBuffer;
        const boundFormat = raster.indexFormat as typeof indexFormat;
        pass.setIndexBuffer(boundBuffer, boundFormat);
        currentIndex = raster.indexBuffer;
        currentIndexFormat = boundFormat;
      }
    }
    if (currentMesh !== raster.meshBindGroup || currentDeformation !== raster.deformation) {
      pass.setBindGroup(
        2,
        raster.meshBindGroup,
        raster.deformation === 'skin' ? gpuShadowSkinOffsets(submission.view) : [],
      );
      currentMesh = raster.meshBindGroup;
      currentDeformation = raster.deformation;
    }
    for (let level = 0; level < raster.visibleBindGroups.length; level += 1) {
      const visibleBindGroup = raster.visibleBindGroups[level];
      if (visibleBindGroup === undefined) continue;
      if (currentVisible !== visibleBindGroup) {
        pass.setBindGroup(3, visibleBindGroup);
        currentVisible = visibleBindGroup;
      }
      const offset = raster.indirectOffset + level * GPU_DRIVEN_INDIRECT_COMMAND_BYTES;
      if (raster.indexBuffer !== undefined) pass.drawIndexedIndirect(indirect, offset);
      else pass.drawIndirect(indirect, offset);
    }
  }
}

type ShadowPipelineProjection = Pick<
  GpuDrivenShadowBatchProjection,
  | 'shadowArtifact'
  | 'shadowRenderState'
  | 'shadowVertexEntry'
  | 'shadowFragmentEntry'
  | 'deformation'
  | 'vertexColorAvailable'
  | 'material'
  | 'mesh'
>;

/**
 * Every vertex entry a scene-index program declares addresses the visible
 * stream, so a Pass's authored shadow entry selects among them (unlit projects
 * through its light view in `vs_shadow`). Other programs keep the receipt entry.
 */
function gpuDrivenShadowVertexEntry(
  artifact: MaterialShaderArtifact,
  authored: string | undefined,
): string | undefined {
  return authored !== undefined &&
    findMaterialShaderEntry(artifact.program?.entryPoints, authored, 'vertex') !== undefined
    ? authored
    : artifact.receipt?.sceneIndexEntry;
}

/** Stock caster entry whose only output is the invariant clip position. */
export const SHADOW_CASTER_POSITION_ONLY_ENTRY = 'vs_scene_index_position_only';

/**
 * A depth-only stock caster has no fragment stage, so it binds the position-only
 * vertex entry and skips every varying (UE ShadowDepthRendering.cpp:2191-2194
 * bUsePositionOnlyVS → TShadowDepthVS<VertexShadowDepth_*, bUsePositionOnlyStream>,
 * ShadowDepthVertexShader.usf:260-276 PositionOnlyMain). Skinned casters keep
 * the full entry: the position-only body has no palette blend, matching UE's
 * GPUSkinVertexFactory.h:914 SupportsPositionOnlyStream() = false (rigid
 * LocalVertexFactory.cpp:672 sets SupportsPositionOnly).
 */
export function positionOnlyShadowVertexEntry(
  artifact: MaterialShaderArtifact,
  projection: Pick<ShadowPipelineProjection, 'deformation' | 'shadowVertexEntry'>,
): string | undefined {
  const fallback = gpuDrivenShadowVertexEntry(artifact, projection.shadowVertexEntry);
  if (projection.deformation === 'skin') return fallback;
  if (fallback !== artifact.receipt?.sceneIndexEntry) return fallback;
  return findMaterialShaderEntry(
    artifact.program?.entryPoints,
    SHADOW_CASTER_POSITION_ONLY_ENTRY,
    'vertex',
  ) !== undefined
    ? SHADOW_CASTER_POSITION_ONLY_ENTRY
    : fallback;
}

type ShadowPipelineBatch = Pick<GpuDrivenBatch, 'key'> &
  Partial<Pick<GpuDrivenBatch, 'prepared' | 'lod'>>;

const hasMaterialClipping = (mat: MaterialSnapshot) => {
  const clip = mat.paramSnapshot?.clippingControl;
  return Array.isArray(clip) && (clip[0] ?? 0) !== 0;
};
const batchMayFade = (batch: ShadowPipelineBatch) =>
  batch.prepared === undefined ||
  lodCoverageMayFade({
    prepared: batch.prepared,
    ...(batch.lod === undefined ? {} : { lod: batch.lod }),
  });

/**
 * Whether the stock caster's fragment stage can never discard for this batch,
 * so its shadow PSO is vertex-only (UE ShadowDepthRendering's PositionOnly
 * depth pass for opaque, non-masked materials). The stock `fs_shadow` writes no
 * color and no depth; its only effect is coverage from LOD dither, camera
 * shadow clipping, material clipping planes and alpha cutoff/hash. Each is a
 * pipeline-key fact here: admission splits alpha-mask batches, the batch LOD
 * capability splits fading batches, and a camera clipShadows toggle already
 * invalidates retained shadow layers and re-requests this PSO.
 */
export function shadowCasterDepthOnly(
  cameraClipping: CameraSnapshot['clipping'] | undefined,
  projection: Pick<ShadowPipelineProjection, 'shadowArtifact' | 'shadowFragmentEntry' | 'material'>,
  batch: ShadowPipelineBatch,
): boolean {
  const entry = projection.shadowFragmentEntry;
  const material = projection.material;
  return (
    projection.shadowArtifact.material === SHADOW_CASTER_SHADER_ID &&
    projection.shadowArtifact.receipt?.surface === undefined &&
    (entry === undefined || entry === 'fs_shadow') &&
    batch.key.admission === 'opaque' &&
    !shadowViewClipping(cameraClipping) &&
    material.authoredTextureFields?.has('displacementTexture') !== true &&
    material.materialParamSchema?.some((p) => p.name === 'clippingControl') !== true &&
    !hasMaterialClipping(material) &&
    !batchMayFade(batch)
  );
}

const shadowStaticLayouts = new WeakMap<VertexLayoutProjection, VertexLayoutProjection>();
const shadowStaticRanges = new WeakMap<
  readonly MeshVertexStreamRange[],
  readonly MeshVertexStreamRange[]
>();

/** The stock depth-only caster still reads the normal for its shadow bias. */
function shadowPositionNormalLayout(layout: VertexLayoutProjection): VertexLayoutProjection {
  const streams = layout.streams;
  const normal = streams?.[1];
  if (
    streams === undefined ||
    normal === undefined ||
    !normal.attributes.some(({ key }) => key === 'normal' || key === 'tangentFrame')
  )
    return layout;
  return getOrInit(shadowStaticLayouts, layout, () =>
    Object.freeze({
      ...layout,
      digest: `${layout.digest}/shadow-position-normal`,
      streams: Object.freeze(streams.slice(0, 2)),
    }),
  );
}

function shadowVertexInput(
  cameraClipping: CameraSnapshot['clipping'] | undefined,
  projection: ShadowPipelineProjection,
  batch: ShadowPipelineBatch,
) {
  const depthOnly = shadowCasterDepthOnly(cameraClipping, projection, batch);
  const artifact = projection.shadowArtifact;
  const vertexEntry = depthOnly
    ? positionOnlyShadowVertexEntry(artifact, projection)
    : gpuDrivenShadowVertexEntry(artifact, projection.shadowVertexEntry);
  const layout = projection.mesh.layoutProjection;
  return {
    depthOnly,
    vertexEntry,
    layout:
      depthOnly && vertexEntry === SHADOW_CASTER_POSITION_ONLY_ENTRY
        ? shadowPositionNormalLayout(layout)
        : layout,
  };
}

/** The same native specification is used for explicit preparation and real shadow encoding. */
export function requestGpuDrivenShadowPipeline(
  c: {
    readonly runtime: PipelineRequestRuntime;
    // Hidden-shadow preparation has no camera; it prepares the unclipped lane.
    readonly camera?: { readonly clipping?: CameraSnapshot['clipping'] | undefined };
  },
  factory: _InternalRenderPipelineContext['runtime']['getMaterialShaderPipeline'],
  projection: ShadowPipelineProjection,
  batch: ShadowPipelineBatch,
  reflected: boolean,
): RenderPipeline | null | undefined {
  const shadowArtifact = projection.shadowArtifact;
  const { depthOnly, vertexEntry, layout } = shadowVertexInput(
    c.camera?.clipping,
    projection,
    batch,
  );
  // Neither vertex layout of the stock position-only caster reads the texture mask.
  // Passing the unused override can fail pipeline creation on WebKit (bug 317110).
  const textureMask =
    depthOnly && vertexEntry === SHADOW_CASTER_POSITION_ONLY_ENTRY
      ? undefined
      : projection.material.standardTextureMask;
  const shadowVariantSet =
    shadowArtifact.variantSet ??
    (shadowArtifact.material === SHADOW_CASTER_SHADER_ID
      ? shadowCasterVariantSet(
          c.runtime.device.caps.storageBuffer,
          projection.deformation === 'skin',
          true,
          batch.key.admission === 'alpha-mask',
          projection.vertexColorAvailable,
        )
      : undefined);
  return factory?.call(
    c.runtime,
    // A scene-index shadow artifact may retain the logical material id for
    // batching while its specialization key owns the actual WGSL module.
    shadowArtifact.specializationKey ?? shadowArtifact.material,
    false,
    reflectedRenderState(projection.shadowRenderState, reflected),
    batch.key.topology,
    batch.key.drawKind === 'indexed' ? projection.mesh.indexFormat : undefined,
    shadowViewVariantSet(shadowVariantSet, c.camera?.clipping, batchMayFade(batch), shadowArtifact),
    'shadow-caster',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    layout,
    // The shadow projection carries the producer-validated receipt. Select
    // the immediate module adapter so a newly loaded custom Surface cannot
    // lose its first capable shadow draw to async pre-bake warm-up.
    'immediate',
    projection.deformation === 'skin' ? 'gpu-driven-skin' : 'gpu-driven-pbr',
    vertexEntry,
    undefined,
    projection.shadowVertexEntry,
    depthOnly ? null : projection.shadowFragmentEntry,
    undefined,
    textureMask === undefined
      ? undefined
      : { [STANDARD_TEXTURE_MASK_OVERRIDE]: textureMask % STANDARD_ORM_REUSE_BIT },
  );
}

interface ShadowBundleViewKey {
  readonly viewBindGroup: BindGroup;
  readonly indirect: unknown;
  readonly pipelineState: object;
  readonly fallback: unknown;
  readonly materialBuffer: unknown;
  /** Scene-material table bound by the opaque singleton; GPU Scene growth replaces it. */
  readonly sceneMaterialBuffer: unknown;
  readonly factory: unknown;
  readonly point: boolean;
}

function sameShadowBundleView(a: ShadowBundleViewKey, b: ShadowBundleViewKey): boolean {
  return (
    a.viewBindGroup === b.viewBindGroup &&
    a.indirect === b.indirect &&
    a.pipelineState === b.pipelineState &&
    a.fallback === b.fallback &&
    a.materialBuffer === b.materialBuffer &&
    a.sceneMaterialBuffer === b.sceneMaterialBuffer &&
    a.factory === b.factory &&
    a.point === b.point
  );
}

/** Accepted static material binding retained with an alpha-mask or custom shadow row. */
interface RetainedShadowMaterial {
  readonly entry: MaterialBgAssemblyCacheEntry;
  readonly handle: number | undefined;
  readonly shader: string | undefined;
}

interface RetainedShadowBundleRow {
  readonly batch: GpuDrivenBatch;
  readonly projection: GpuDrivenShadowBatchProjection;
  readonly bundle: RenderBundle;
  readonly pipeline: RenderPipeline;
  /** Accepted static material binding of an alpha-mask or custom row. */
  readonly material?: RetainedShadowMaterial;
}

interface RetainedShadowBundleView {
  readonly key: ShadowBundleViewKey;
  readonly rows: Map<number, RetainedShadowBundleRow>;
  /** The last invocation, replayable while its plan and projections are unchanged. */
  replay?: ShadowViewReplay | undefined;
}

/**
 * One view's last fully retained invocation. Plan and projections are held
 * weakly, so an unchanged view replays without retaining a superseded frame's
 * inputs. Each distinct pipeline and material binding is still observed once.
 */
interface ShadowViewReplay {
  readonly plan: WeakRef<SubmissionPlan>;
  readonly projections: WeakRef<ReadonlyMap<number, GpuDrivenShadowBatchProjection>>;
  readonly bundles: readonly RenderBundle[];
  readonly pipelines: ReadonlyMap<RenderPipeline, RetainedShadowBundleRow>;
  readonly materials: ReadonlyMap<MaterialBgAssemblyCacheEntry, RetainedShadowBundleRow>;
  readonly workload: ShadowBundleWorkload;
}

/** Rows of the invocation being recorded; replayable only when every row is retained. */
interface ShadowReplayCollector {
  replayable: boolean;
  readonly pipelines: Map<RenderPipeline, RetainedShadowBundleRow>;
  readonly materials: Map<MaterialBgAssemblyCacheEntry, RetainedShadowBundleRow>;
  readonly workload: ShadowBundleWorkload;
}

const retainedShadowBundles = new WeakMap<object, RetainedShadowBundleView>();
type ShadowBundleWorkload = { indirect: number; indexedIndirect: number };

function addShadowBundleWorkload(
  workload: ShadowBundleWorkload | undefined,
  batch: GpuDrivenBatch,
  projection: GpuDrivenShadowBatchProjection,
): void {
  if (workload === undefined) return;
  if (batch.key.drawKind === 'indexed')
    workload.indexedIndirect += projection.visibleBindGroups.length;
  else workload.indirect += projection.visibleBindGroups.length;
}

function sameShadowBatchPipelineFields(
  prevP: ShadowPipelineProjection,
  prevB: ShadowPipelineBatch,
  proj: ShadowPipelineProjection,
  batch: ShadowPipelineBatch,
): boolean {
  return (
    prevP.shadowRenderState === proj.shadowRenderState &&
    prevP.shadowVertexEntry === proj.shadowVertexEntry &&
    prevP.shadowFragmentEntry === proj.shadowFragmentEntry &&
    prevP.deformation === proj.deformation &&
    prevP.vertexColorAvailable === proj.vertexColorAvailable &&
    prevP.material.standardTextureMask === proj.material.standardTextureMask &&
    prevP.mesh.layoutProjection === proj.mesh.layoutProjection &&
    prevB.key.admission === batch.key.admission &&
    prevB.key.topology === batch.key.topology &&
    prevB.key.drawKind === batch.key.drawKind &&
    sameShadowCoverageFacts(prevP, prevB, proj, batch) &&
    (batch.key.drawKind !== 'indexed' || prevP.mesh.indexFormat === proj.mesh.indexFormat)
  );
}

/** Depth-only selection facts beyond the shared artifact/admission comparison. */
function sameShadowCoverageFacts(
  prevP: Pick<ShadowPipelineProjection, 'material'>,
  prevB: ShadowPipelineBatch,
  proj: Pick<ShadowPipelineProjection, 'material'>,
  batch: ShadowPipelineBatch,
): boolean {
  const pm = prevP.material;
  const m = proj.material;
  return (
    (pm === m ||
      (pm.materialParamSchema === m.materialParamSchema &&
        (pm.authoredTextureFields?.has('displacementTexture') === true) ===
          (m.authoredTextureFields?.has('displacementTexture') === true) &&
        hasMaterialClipping(pm) === hasMaterialClipping(m))) &&
    (prevB.prepared === undefined) === (batch.prepared === undefined) &&
    batchMayFade(prevB) === batchMayFade(batch)
  );
}

/** Custom programs, alpha-masked and displaced casters bind their own material group. */
export function shadowBatchOwnsMaterial(
  batch: GpuDrivenBatch,
  projection: GpuDrivenShadowBatchProjection,
): boolean {
  return (
    projection.shadowArtifact.material !== SHADOW_CASTER_SHADER_ID ||
    batch.key.admission === 'alpha-mask' ||
    projection.material.authoredTextureFields?.has('displacementTexture') === true
  );
}

/** Per-invocation state shared by consecutive batch recordings of one shadow view. */
class ShadowBatchSession {
  batch?: GpuDrivenBatch;
  projection?: GpuDrivenShadowBatchProjection;
  pipeline?: RenderPipeline;
  material: MaterialBgAssemblyCacheEntry | undefined;
  retainedMaterial: RetainedShadowMaterial | undefined;
  materialPipelineState?: _InternalRenderPipelineContext['pipelineState'];
  materialFallback?: _InternalRenderPipelineContext['pipelineState']['skylightFallback'];
  opaqueMaterialGroup?: BindGroup | null;
  materialDeps?: PerSubmeshMaterialBgDeps;
  readonly validatedMaterials = new Map<MaterialBgAssemblyCacheEntry, boolean>();
  readonly validatedPipelines = new Map<RenderPipeline, boolean>();
  rejected: { projection: GpuDrivenShadowBatchProjection; group: BindGroup | null } | undefined;

  constructor(
    readonly c: _InternalRenderPipelineContext,
    readonly identity: ShadowViewIdentity,
    readonly view: GpuDrivenView,
    readonly reuseMaterialDeps: boolean,
  ) {}

  retainedView(viewBindGroup: BindGroup): RetainedShadowBundleView | undefined {
    if (!this.reuseMaterialDeps) return undefined;
    const { c, identity, view } = this;
    const viewKey: ShadowBundleViewKey = {
      viewBindGroup,
      indirect: view.indirectBuffer,
      pipelineState: c.pipelineState,
      fallback: c.pipelineState.skylightFallback,
      materialBuffer: c.pipelineState.materialUniformBuffer.buffer,
      sceneMaterialBuffer: shadowSingletonSceneMaterialBuffer(c),
      factory: c.runtime.getMaterialShaderPipeline,
      point: identity.kind === 'point',
    };
    let rv = retainedShadowBundles.get(view);
    if (rv === undefined || !sameShadowBundleView(rv.key, viewKey)) {
      rv = { key: viewKey, rows: new Map() };
      retainedShadowBundles.set(view, rv);
    }
    return rv;
  }

  retainedPipeline(
    row: RetainedShadowBundleRow | undefined,
    batch: GpuDrivenBatch,
    projection: GpuDrivenShadowBatchProjection,
  ): RenderPipeline | undefined {
    if (row === undefined || row.batch !== batch || row.projection !== projection) return undefined;
    return getOrInit(
      this.validatedPipelines,
      row.pipeline,
      () =>
        requestGpuDrivenShadowPipeline(
          this.c,
          this.c.runtime.getMaterialShaderPipeline,
          projection,
          batch,
          this.identity.kind === 'point',
        ) === row.pipeline,
    )
      ? row.pipeline
      : undefined;
  }

  private queryMaterial(projection: GpuDrivenShadowBatchProjection): BindGroup | null {
    if (this.rejected?.projection === projection) {
      const group = this.rejected.group;
      this.rejected = undefined;
      return group;
    }
    return ensureGpuDrivenShadowMaterialBg(
      this.c,
      projection,
      projection.shadowArtifact.material !== SHADOW_CASTER_SHADER_ID,
      this,
    );
  }

  private entryCurrent(
    entry: MaterialBgAssemblyCacheEntry,
    material: MaterialSnapshot,
    checkBuffers: boolean,
  ): boolean {
    const { c } = this;
    return (
      entry.material === material &&
      (!checkBuffers ||
        ((entry.materialBuffer === undefined ||
          entry.materialBuffer === c.pipelineState.materialUniformBuffer.buffer) &&
          entry.sceneMaterialBuffer ===
            c.gpuDrivenStandardPbrFrameResources?.sceneMaterialBuffer)) &&
      materialBindingResourcesCurrent(entry, c.world, c.store, c.runtime, material)
    );
  }

  retainedMaterialCurrent(
    retained: RetainedShadowMaterial | undefined,
    projection: GpuDrivenShadowBatchProjection,
  ): boolean {
    if (retained === undefined) return true;
    const { c } = this;
    const entry = retained.entry;
    let current = this.validatedMaterials.get(entry);
    if (current === undefined) {
      const group = this.queryMaterial(projection);
      current =
        group === entry.bindGroup &&
        c.materialBgAssemblyCache.get(
          retained.handle === undefined ? undefined : c.world.identity,
          retained.handle,
          retained.shader,
        ) === entry &&
        this.entryCurrent(entry, projection.material, true);
      this.validatedMaterials.set(entry, current);
      if (!current) this.rejected = { projection, group };
    }
    return current;
  }

  replay(
    rv: RetainedShadowBundleView | undefined,
    plan: SubmissionPlan,
    projections: ReadonlyMap<number, GpuDrivenShadowBatchProjection>,
  ): ShadowViewReplay | undefined {
    const replay = rv?.replay;
    if (rv !== undefined) rv.replay = undefined;
    if (
      replay === undefined ||
      replay.plan.deref() !== plan ||
      replay.projections.deref() !== projections
    )
      return undefined;
    for (const row of replay.pipelines.values())
      if (this.retainedPipeline(row, row.batch, row.projection) === undefined) return undefined;
    for (const row of replay.materials.values())
      if (!this.retainedMaterialCurrent(row.material, row.projection)) return undefined;
    if (rv !== undefined) rv.replay = replay;
    return replay;
  }

  adoptRetained(
    batch: GpuDrivenBatch,
    projection: GpuDrivenShadowBatchProjection,
    row: RetainedShadowBundleRow,
  ): void {
    this.batch = batch;
    this.projection = projection;
    this.pipeline = row.pipeline;
    if (row.material === undefined) return;
    this.material = row.material.entry;
    this.retainedMaterial = row.material;
    this.materialPipelineState = this.c.pipelineState;
    this.materialFallback = this.c.pipelineState.skylightFallback;
  }

  private resolvePipeline(
    batch: GpuDrivenBatch,
    projection: GpuDrivenShadowBatchProjection,
    validated: RenderPipeline | undefined,
  ) {
    if (validated !== undefined) return validated;
    const reuse =
      this.reuseMaterialDeps &&
      this.projection !== undefined &&
      this.batch !== undefined &&
      this.projection.shadowArtifact === projection.shadowArtifact &&
      sameShadowBatchPipelineFields(this.projection, this.batch, projection, batch);
    const pipeline = reuse
      ? this.pipeline
      : requestGpuDrivenShadowPipeline(
          this.c,
          this.c.runtime.getMaterialShaderPipeline,
          projection,
          batch,
          this.identity.kind === 'point',
        );
    if (!pipeline)
      throw unavailable(
        `GPU-driven shadow pipeline variant for batch ${batch.batchId}`,
        'publish the exact scene-index shadow variant before entering the capable lane',
      );
    return pipeline;
  }

  private sameAdjacentMaterial(batch: GpuDrivenBatch, projection: GpuDrivenShadowBatchProjection) {
    const { c, material: prev } = this;
    return prev !== undefined &&
      this.projection?.shadowArtifact === projection.shadowArtifact &&
      this.batch?.key.admission === batch.key.admission &&
      this.materialPipelineState === c.pipelineState &&
      this.materialFallback === c.pipelineState.skylightFallback &&
      this.entryCurrent(prev, projection.material, true)
      ? prev
      : undefined;
  }

  private resolveAdjacentMaterial(
    batch: GpuDrivenBatch,
    projection: GpuDrivenShadowBatchProjection,
  ) {
    const { c } = this;
    const staticSources =
      (projection.material.textureSources?.size ?? 0) === 0 &&
      (projection.material.videoTextureFields?.size ?? 0) === 0;
    const hit = staticSources ? this.sameAdjacentMaterial(batch, projection) : undefined;
    if (hit !== undefined) return hit.bindGroup;
    const group = this.queryMaterial(projection);
    const handle = staticSources ? projection.material.materialHandle : undefined;
    const sa = projection.shadowArtifact;
    const shader = !staticSources
      ? undefined
      : sa.material !== SHADOW_CASTER_SHADER_ID
        ? (sa.specializationKey ?? sa.material)
        : 'forgeax::default-standard-pbr';
    const candidate = c.materialBgAssemblyCache.get(
      handle === undefined ? undefined : c.world.identity,
      handle,
      shader,
    );
    const accepted =
      candidate?.bindGroup === group && this.entryCurrent(candidate, projection.material, false)
        ? candidate
        : undefined;
    this.material = accepted;
    this.materialPipelineState = c.pipelineState;
    this.materialFallback = c.pipelineState.skylightFallback;
    this.retainedMaterial =
      accepted === undefined || handle === undefined
        ? undefined
        : { entry: accepted, handle, shader };
    return group;
  }

  prepareBindings(
    batch: GpuDrivenBatch,
    projection: GpuDrivenShadowBatchProjection,
    validatedPipeline: RenderPipeline | undefined,
    observed: ShadowRasterBindingRow,
  ): PreparedRasterBindings {
    const { c } = this;
    if (projection.shadowArtifact.receipt === undefined)
      throw unavailable(
        `published shadow MaterialProgramAbi for batch ${batch.batchId}`,
        'keep the shadow draw out of the capable lane until its producer receipt is ready',
      );
    const pipeline = this.resolvePipeline(batch, projection, validatedPipeline);
    if (batch.key.drawKind === 'indexed' && projection.mesh.indexBuffer === null)
      throw internalShadowError(
        `indexed mesh buffer for GPU-driven shadow batch ${batch.batchId}`,
        'keep the geometry residency and topology draw kind aligned before capable recording',
      );
    let materialGroup: BindGroup | null;
    if (!shadowBatchOwnsMaterial(batch, projection)) {
      this.opaqueMaterialGroup ??= ensureSpotShadowMaterialBg(c);
      materialGroup = this.opaqueMaterialGroup;
    } else if (this.reuseMaterialDeps)
      materialGroup = this.resolveAdjacentMaterial(batch, projection);
    else
      materialGroup = ensureGpuDrivenShadowMaterialBg(
        c,
        projection,
        projection.shadowArtifact.material !== SHADOW_CASTER_SHADER_ID,
      );
    if (materialGroup === null)
      throw unavailable(
        'material resources for every GPU shadow batch',
        'publish the shadow material binding before recording the indirect batch',
      );
    this.batch = batch;
    this.projection = projection;
    this.pipeline = pipeline;
    return assignShadowBatchBindings(
      this.view,
      batch,
      projection,
      pipeline,
      materialGroup,
      observed,
      c.camera.clipping,
    );
  }

  retainRow(
    rv: RetainedShadowBundleView | undefined,
    batch: GpuDrivenBatch,
    projection: GpuDrivenShadowBatchProjection,
    bundle: RenderBundle,
    pipeline: RenderPipeline,
    materialGroup: BindGroup,
  ) {
    if (!rv) return;
    const mat =
      this.retainedMaterial?.entry.bindGroup === materialGroup ? this.retainedMaterial : undefined;
    if (mat || (this.opaqueMaterialGroup != null && materialGroup === this.opaqueMaterialGroup))
      rv.rows.set(batch.batchId, {
        batch,
        projection,
        bundle,
        pipeline,
        ...(mat ? { material: mat } : {}),
      });
    else rv.rows.delete(batch.batchId);
  }
}

export function assignShadowBatchBindings(
  view: GpuDrivenView,
  batch: GpuDrivenBatch,
  projection: GpuDrivenShadowBatchProjection,
  pipeline: RenderPipeline,
  materialGroup: BindGroup,
  observed: ShadowRasterBindingRow,
  cameraClipping?: CameraSnapshot['clipping'],
): PreparedRasterBindings {
  observed.pipeline = pipeline;
  observed.material = materialGroup;
  observed.mesh = projection.meshBindGroup;
  observed.meshOffsets = projection.deformation === 'skin' ? gpuShadowSkinOffsets(view) : [];
  observed.vertex = projection.mesh.vertexBuffer.handle;
  const streams = projection.mesh.vertexStreams;
  observed.vertexStreams =
    streams !== undefined &&
    streams.length > 2 &&
    shadowVertexInput(cameraClipping, projection, batch).layout !== projection.mesh.layoutProjection
      ? getOrInit(shadowStaticRanges, streams, () => Object.freeze(streams.slice(0, 2)))
      : streams;
  const indexed = batch.key.drawKind === 'indexed';
  if (indexed) {
    const index = projection.mesh.indexBuffer?.handle;
    if (index === undefined) throw new Error('Missing prepared shadow index buffer');
    if (projection.mesh.indexFormat === undefined)
      throw internalShadowError(
        'index format for a prepared shadow raster',
        'publish the mesh index format before recording the shadow batch',
      );
    observed.index = index;
  } else observed.index = undefined;
  observed.indexFormat = projection.mesh.indexFormat ?? 'uint16';
  observed.indirectOffset = batch.indirectOffset;
  observed.indexed = indexed;
  observed.windows = projection.visibleBindGroups;
  return observed as PreparedRasterBindings;
}

export function shadowsRecordDirectly(
  identity: ShadowViewIdentity,
  caps: RhiDevice['caps'],
  retainBundles = false,
): boolean {
  return (
    !retainBundles ||
    (identity.kind === 'directional' && caps.nativeVertexOnlyRenderBundles === false)
  );
}

function collectShadowReplayRow(
  collector: ShadowReplayCollector,
  row: RetainedShadowBundleRow | undefined,
) {
  if (!collector.replayable) return;
  if (!row) {
    collector.replayable = false;
    return;
  }
  if (!collector.pipelines.has(row.pipeline)) collector.pipelines.set(row.pipeline, row);
  const material = row.material?.entry;
  if (material && !collector.materials.has(material)) collector.materials.set(material, row);
  addShadowBundleWorkload(collector.workload, row.batch, row.projection);
}

function finishShadowBundleReplay(
  rv: RetainedShadowBundleView | undefined,
  plan: SubmissionPlan,
  projections: ReadonlyMap<number, GpuDrivenShadowBatchProjection>,
  collector: ShadowReplayCollector,
  bundles: readonly RenderBundle[],
) {
  if (!rv) return;
  if (rv.rows.size > 2 * plan.batches.length) {
    const live = new Set(plan.batches.map((b) => b.batchId));
    for (const id of rv.rows.keys()) if (!live.has(id)) rv.rows.delete(id);
  }
  if (collector.replayable)
    rv.replay = {
      plan: new WeakRef(plan),
      projections: new WeakRef(projections),
      bundles,
      pipelines: collector.pipelines,
      materials: collector.materials,
      workload: collector.workload,
    };
}

function requireShadowBatchProjection(
  projections: ReadonlyMap<number, GpuDrivenShadowBatchProjection>,
  batch: GpuDrivenBatch,
) {
  const projection = projections.get(batch.batchId);
  if (!projection)
    throw internalShadowError(
      `projected mesh binding for GPU-driven shadow batch ${batch.batchId}`,
      'keep shadow batch scene rows aligned with the shared SubmissionPlan',
    );
  return projection;
}

function prepareGpuDrivenShadowIfPublished(
  c: _InternalRenderPipelineContext,
  identity: ShadowViewIdentity,
  viewBindGroup: BindGroup,
  reuseAdjacentShadow = false,
  captureWorkload = false,
): PreparedGpuDrivenShadowSubmission | undefined {
  const viewSubmission = c.gpuDrivenShadowViews?.submission(identity);
  const projections = c.gpuDrivenShadowBatchProjections?.get(shadowViewIdentityKey(identity));
  if (viewSubmission === undefined) return undefined;
  if (projections === undefined)
    throw unavailable(
      `GPU-driven shadow projection for ${shadowViewIdentityKey(identity)}`,
      'terminate the capable shadow frame instead of falling through to CPU caster enumeration',
    );
  const indirect = viewSubmission.view.indirectBuffer;
  if (indirect === undefined)
    throw internalShadowError(
      'GPU-driven shadow view indirect buffer',
      'publish a prepared view generation before recording a capable shadow pass',
    );
  const session = new ShadowBatchSession(c, identity, viewSubmission.view, reuseAdjacentShadow);
  if (
    shadowsRecordDirectly(identity, c.runtime.device.caps, c.runtime.options?.retainIndirectBundles)
  ) {
    const rows = ShadowRasterRows.borrow(c.frameState);
    try {
      for (const batch of viewSubmission.plan.batches) {
        if (batch.visibleCapacity === 0) continue;
        session.prepareBindings(
          batch,
          requireShadowBatchProjection(projections, batch),
          undefined,
          rows.next(viewBindGroup, indirect),
        );
      }
      return rows;
    } catch (cause) {
      rows.release();
      throw cause;
    }
  }
  const observed: ShadowRasterBindingRow = {
    view: viewBindGroup,
    indirect,
    viewOffset: 0,
    materialOffset: 0,
  };
  const bundles: RenderBundle[] = [];
  const workload = captureWorkload ? { indirect: 0, indexedIndirect: 0 } : undefined;
  const retainedView = session.retainedView(viewBindGroup);
  const replayed = session.replay(retainedView, viewSubmission.plan, projections);
  if (replayed !== undefined)
    return {
      lane: 'bundles',
      view: viewSubmission.view,
      bundles: replayed.bundles,
      ...(workload ? { workload: { ...replayed.workload } } : {}),
    };
  const collector: ShadowReplayCollector = {
    replayable: retainedView !== undefined,
    pipelines: new Map(),
    materials: new Map(),
    workload: { indirect: 0, indexedIndirect: 0 },
  };
  for (const batch of viewSubmission.plan.batches) {
    if (batch.visibleCapacity === 0) continue;
    const projection = requireShadowBatchProjection(projections, batch);
    const retainedRow = retainedView?.rows.get(batch.batchId);
    const validatedPipeline = session.retainedPipeline(retainedRow, batch, projection);
    if (
      validatedPipeline !== undefined &&
      retainedRow !== undefined &&
      session.retainedMaterialCurrent(retainedRow.material, projection)
    ) {
      session.adoptRetained(batch, projection, retainedRow);
      bundles.push(retainedRow.bundle);
      collectShadowReplayRow(collector, retainedRow);
    } else {
      const bindings = session.prepareBindings(batch, projection, validatedPipeline, observed);
      const bundle = viewSubmission.view.resolveShadowBundle(projection.bundles, bindings);
      session.retainRow(
        retainedView,
        batch,
        projection,
        bundle,
        bindings.pipeline,
        bindings.material,
      );
      bundles.push(bundle);
      const retained = retainedView?.rows.get(batch.batchId);
      collectShadowReplayRow(collector, retained?.bundle === bundle ? retained : undefined);
    }
    addShadowBundleWorkload(workload, batch, projection);
  }
  finishShadowBundleReplay(retainedView, viewSubmission.plan, projections, collector, bundles);
  return { lane: 'bundles', view: viewSubmission.view, bundles, ...(workload ? { workload } : {}) };
}

function recordPreparedGpuDrivenShadow(
  pass: RhiRenderPassEncoder,
  submission: PreparedGpuDrivenShadowSubmission,
) {
  if (submission.lane === 'direct') submission.record(pass);
  else if (submission.bundles.length > 0) {
    submission.view.recordShadow(pass, submission.bundles);
    recordShadowBundleWorkload(pass, submission.workload);
  }
}

function recordGpuDrivenShadowIfPublished(
  c: _InternalRenderPipelineContext,
  pass: RhiRenderPassEncoder,
  identity: ShadowViewIdentity,
  viewBindGroup: BindGroup,
  opaqueMaterialGroup: BindGroup,
  reuseAdjacentShadow = false,
) {
  const submission = prepareGpuDrivenShadowIfPublished(
    c,
    identity,
    viewBindGroup,
    reuseAdjacentShadow,
    capturesShadowBundleWorkload(pass),
  );
  if (submission === undefined) return undefined;
  try {
    recordPreparedGpuDrivenShadow(pass, submission);
  } finally {
    if (submission.lane === 'direct') submission.release();
  }
  // Restore the view and the caller's opaque material binding for residual casters.
  pass.setBindGroup(0, viewBindGroup, [0]);
  pass.setBindGroup(1, opaqueMaterialGroup, [0]);
  const current = c.gpuDrivenShadowViews?.submission(identity);
  if (current === undefined) return undefined;
  const selections = [current.selection];
  if (identity.layer === undefined) {
    const staticIdentity = staticShadowViewIdentity(identity);
    const retained = c.gpuDrivenShadowViews?.submission(staticIdentity);
    if (retained !== undefined) {
      if (
        retained.cache === 'hit' ||
        c.frameState.shadowRaster.hasStaticView(staticIdentity, retained.generation)
      )
        selections.push(retained.selection);
      else
        throw unavailable(
          'submitted static shadow depth for the current view generation',
          'record its static layer before composing the final shadow view',
        );
    }
  }
  return { selections, complete: true };
}

/** A full-target triangle at reverse-Z far depth: a depth clear a scissor can bound. */
export const STATIC_SHADOW_DEPTH_CLEAR_SHADER = {
  label: 'shadow-static-depth-clear',
  code: `@vertex
fn depth_clear_vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
  let corner = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4<f32>(corner * 2.0 - 1.0, 0.0, 1.0);
}
`,
} as const;

const depthClearPipelines = new WeakMap<RhiDevice, RenderPipeline>();
const qualifiedDepthClear = new WeakMap<RhiDevice, RenderPipeline>();
const depthClearLayout = (device: RhiDevice) =>
  unwrapRhi(
    device.createPipelineLayout({
      label: 'shadow-static-depth-clear.layout',
      bindGroupLayouts: [],
    }),
  );
const depthClearDescriptor = (
  layout: PipelineLayout,
  module: ShaderModule,
): RenderPipelineDescriptor => ({
  label: STATIC_SHADOW_DEPTH_CLEAR_SHADER.label,
  layout,
  vertex: { module, entryPoint: 'depth_clear_vs', buffers: [] },
  primitive: { topology: 'triangle-list', cullMode: 'none' },
  depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
});
const shadowProgramError = (expected: string) =>
  RhiError.invalidDescriptor(
    expected,
    'prepare the current actual static shadow program before accepting this Source',
  );

function depthClearPipeline(c: _InternalRenderPipelineContext) {
  const device = c.runtime.device;
  return getOrInit(depthClearPipelines, device, () => {
    const factory = c.runtime.immediateShaderModuleFactory ?? c.runtime.shaderModuleFactory;
    if (!factory)
      throw unavailable(
        'a shader module factory for the static shadow depth clear',
        'assemble the renderer with a shader module factory',
      );
    const module = unwrapRhi(factory.createShaderModule(STATIC_SHADOW_DEPTH_CLEAR_SHADER));
    return unwrapRhi(
      device.createRenderPipeline(depthClearDescriptor(depthClearLayout(device), module)),
    );
  });
}

export function* prepareStaticShadowDepthClear(
  runtime: _InternalRenderPipelineContext['runtime'],
  current: () => boolean,
): Generator<void | Promise<void>, () => boolean> {
  const device = runtime.device;
  const check = (expected: string) => {
    if (!current() || runtime.device !== device) throw shadowProgramError(expected);
  };
  check('current shadow program device');
  const cached = qualifiedDepthClear.get(device);
  if (cached !== undefined && depthClearPipelines.get(device) === cached)
    return () => depthClearPipelines.get(device) === cached;
  const factory = runtime.immediateShaderModuleFactory ?? runtime.shaderModuleFactory;
  const create = device.createRenderPipelineAsync;
  if (!factory || !create) throw shadowProgramError('completion-qualified static shadow program');
  const module = unwrapRhi(factory.createShaderModule(STATIC_SHADOW_DEPTH_CLEAR_SHADER));
  check('current shadow module owner');
  yield;
  const layout = depthClearLayout(device);
  check('current shadow layout owner');
  yield;
  let result: Result<RenderPipeline, RhiError> | undefined;
  let failed: unknown;
  let hasFailure = false;
  check('current shadow compile owner');
  const completion = Promise.resolve(
    create.call(device, depthClearDescriptor(layout, module)),
  ).then(
    (value) => {
      result = value;
    },
    (cause) => {
      failed = cause;
      hasFailure = true;
    },
  );
  while (result === undefined && !hasFailure) yield completion;
  if (hasFailure) throw failed;
  check('current completed shadow program');
  if (result === undefined) throw shadowProgramError('current completed shadow program');
  const pipeline = unwrapRhi(result);
  depthClearPipelines.set(device, pipeline);
  qualifiedDepthClear.set(device, pipeline);
  return () => depthClearPipelines.get(device) === pipeline;
}

/** The texel scissor of a normalized rect on a square target; undefined when empty. */
export function shadowDirtyScissor(
  rect: ShadowDirtyRect,
  size: number,
): readonly [number, number, number, number] | undefined {
  const x = Math.max(0, Math.floor(rect.x0 * size));
  const y = Math.max(0, Math.floor(rect.y0 * size));
  const width = Math.min(size, Math.ceil(rect.x1 * size)) - x;
  const height = Math.min(size, Math.ceil(rect.y1 * size)) - y;
  return width > 0 && height > 0 ? [x, y, width, height] : undefined;
}

/**
 * Rasters only the GPU-driven static caster layer of a shadow view. The final
 * pass copies this layer and adds dynamic and residual casters. With `dirty`,
 * the pass loads the retained layer and, per region, clears depth under a
 * scissor and re-rasters the static casters there.
 */
export function encodeStaticShadowPass(
  c: _InternalRenderPipelineContext,
  pass: RhiRenderPassEncoder,
  identity: ShadowViewIdentity,
  dirty?: { readonly rects: readonly ShadowDirtyRect[]; readonly size: number },
  reuseAdjacentShadow = false,
): void {
  const staticIdentity = staticShadowViewIdentity(identity);
  if (c.gpuDrivenShadowViews?.submission(staticIdentity) === undefined) return;
  const viewBg = shadowViewBinding(c, identity, reuseAdjacentShadow);
  if (viewBg === undefined) return;
  if (viewBg === null)
    throw unavailable(
      'the static layer ShadowCaster view binding',
      'publish the physical view before recording the shadow lane',
    );
  const clear = depthClearPipeline(c);
  let submission: PreparedGpuDrivenShadowSubmission | undefined;
  const prepare = () =>
    (submission ??= prepareGpuDrivenShadowIfPublished(
      c,
      staticIdentity,
      viewBg,
      reuseAdjacentShadow,
      capturesShadowBundleWorkload(pass),
    ));
  try {
    if (dirty === undefined) {
      const sub = prepare();
      if (sub !== undefined) recordPreparedGpuDrivenShadow(pass, sub);
    } else {
      for (const rect of dirty.rects) {
        const scissor = shadowDirtyScissor(rect, dirty.size);
        if (scissor === undefined) continue;
        const sub = prepare();
        pass.setScissorRect(...scissor);
        pass.setPipeline(clear);
        pass.draw(3, 1, 0, 0);
        if (sub !== undefined) recordPreparedGpuDrivenShadow(pass, sub);
      }
    }
  } finally {
    if (submission?.lane === 'direct') submission.release();
  }
  const staticSub = c.gpuDrivenShadowViews?.submission(staticIdentity);
  if (staticSub !== undefined)
    c.frameState.shadowRaster.recordStaticView(staticIdentity, staticSub.generation);
}

/** An absent light has no pass. Null means its admitted view binding is unavailable. */
function shadowViewBinding(
  c: _InternalRenderPipelineContext,
  identity: ShadowViewIdentity,
  reuseAdjacentShadow: boolean,
) {
  const { index, kind } = identity;
  if (kind === 'point') {
    const face = identity.face;
    if (
      face === undefined ||
      !c.frameState.pointShadowSnapshots.some((light) => light.shadowAtlasLayer === index)
    )
      return undefined;
    return ensureTypedShadowViewBg(
      c,
      pointShadowViewOffset(index, face),
      0,
      `view-shadow-point-${index}-${face}`,
      reuseAdjacentShadow,
    );
  }
  if (
    kind === 'spot' &&
    c.frameState.spotShadowSnapshots.find((s) => s.shadowAtlasTile === index)?.lightViewProj ===
      undefined
  )
    return undefined;
  const offset =
    kind === 'directional' ? directionalShadowCasterOffset(index) : spotShadowCasterOffset(index);
  return ensureTypedShadowViewBg(c, 0, offset, `view-shadow-${kind}-${index}`, reuseAdjacentShadow);
}

/** Record the GPU lane and residual casters against the graph's logical light view. */
export function encodeShadowPass(
  c: _InternalRenderPipelineContext,
  pass: RhiRenderPassEncoder,
  identity: ShadowViewIdentity,
  drawFeatures?: (view: BindGroup) => void,
  reuseAdjacentShadow = false,
  terrainReceiver?: TerrainShadowReceiver,
): void {
  const viewBg = shadowViewBinding(c, identity, reuseAdjacentShadow);
  if (viewBg === undefined) return;
  const materialBg = viewBg === null ? null : ensureSpotShadowMaterialBg(c);
  const capable = c.gpuDrivenShadowViews?.submission(identity) !== undefined;
  if (identity.kind === 'directional')
    c.frameState.directionalShadowCacheRecorded = viewBg !== null && materialBg !== null;
  if (viewBg === null || materialBg === null) {
    if (capable || (c.shadowValidatedOrdered ?? c.validatedOrdered).length > 0)
      throw unavailable(
        `${identity.kind} ShadowCaster bind groups`,
        'publish the view/material resources before recording the shadow lane',
      );
    return;
  }
  const viewport = c.shadowUpdatePolicy?.(identity)?.viewport;
  if (viewport !== undefined) {
    pass.setViewport(0, 0, viewport[0], viewport[1], 0, 1);
    pass.setScissorRect(0, 0, viewport[0], viewport[1]);
  }
  drawFeatures?.(viewBg);
  pass.setBindGroup(0, viewBg, [0]);
  pass.setBindGroup(1, materialBg, [0]);
  const gpuRecord = recordGpuDrivenShadowIfPublished(
    c,
    pass,
    identity,
    viewBg,
    materialBg,
    reuseAdjacentShadow,
  );
  if (capable && gpuRecord === undefined)
    throw unavailable(
      'the prepared GPU shadow view',
      'retain its resources through shadow recording',
    );
  if (c.shadowDirectRequired === false && gpuRecord?.complete) return;
  recordShadowCasterDraws(
    c,
    pass,
    null,
    c.meshBindGroup,
    gpuRecord?.selections,
    identity.kind === 'point',
    c.shadowViewPlanesByView?.get(shadowViewIdentityKey(identity)),
    identity.kind === 'directional' && c.capsuleShadowDirectional === true,
    terrainReceiver,
    c.shadowUpdatePolicy?.(identity)?.channels,
    reuseAdjacentShadow,
    materialBg,
  );
}

/** Filter dispatch entries by a PassSelector (empty selector matches all). */
export function filterDispatchBySelector(
  dispatch: DispatchList,
  selector: PassSelector,
): DispatchList {
  if (Object.keys(selector).length === 0) return dispatch;
  return dispatch.filter((e) => matchPass(e.tags, selector));
}

/** Immutable membership for the common single-material lane; no hash table is needed. */
export class SingleMaterialHandleSet implements ReadonlySet<number> {
  readonly onlyHandle: number;
  constructor(handle: number) {
    this.onlyHandle = handle === 0 ? 0 : handle;
    Object.freeze(this);
  }
  get size(): number {
    return 1;
  }
  get [Symbol.toStringTag](): string {
    return 'Set';
  }
  has(handle: number): boolean {
    return handle === this.onlyHandle || Object.is(handle, this.onlyHandle);
  }
  *values(): SetIterator<number> {
    yield this.onlyHandle;
    return undefined;
  }
  keys(): SetIterator<number> {
    return this.values();
  }
  [Symbol.iterator](): SetIterator<number> {
    return this.values();
  }
  *entries(): SetIterator<[number, number]> {
    yield [this.onlyHandle, this.onlyHandle];
    return undefined;
  }
  forEach(
    cb: (value: number, key: number, set: ReadonlySet<number>) => void,
    thisArg?: unknown,
  ): void {
    cb.call(thisArg, this.onlyHandle, this.onlyHandle, this);
  }
}

/** Repeated singleton lanes share a value; a second distinct handle owns its Set. */
export function includeMaterialHandle(
  handles: Set<number> | SingleMaterialHandleSet | undefined,
  handle: number,
  singletons: FirstEntryMap<number, SingleMaterialHandleSet>,
): Set<number> | SingleMaterialHandleSet {
  if (handles === undefined)
    return getOrInit(singletons, handle, () => new SingleMaterialHandleSet(handle));
  if (handles instanceof SingleMaterialHandleSet)
    return handles.has(handle) ? handles : new Set([handles.onlyHandle, handle]);
  handles.add(handle);
  return handles;
}

/** Build the material handles whose dispatch entries match a graph pass. */
export function buildMatchedMaterialHandlesByRenderable(
  dispatch: DispatchList,
  selector: PassSelector,
  excludeSelector?: PassSelector,
): ReadonlyMap<number, ReadonlySet<number>> | null {
  if (dispatch.length === 0) return null;
  const handlesByRenderable = new Map<number, Set<number> | SingleMaterialHandleSet>();
  const singletons = new FirstEntryMap<number, SingleMaterialHandleSet>();
  for (const entry of dispatch) {
    if (!matchPass(entry.tags, selector)) continue;
    const prev = handlesByRenderable.get(entry.renderableIndex);
    const next = includeMaterialHandle(prev, entry.materialHandle, singletons);
    if (next !== prev) handlesByRenderable.set(entry.renderableIndex, next);
  }
  if (excludeSelector !== undefined)
    for (const entry of dispatch) {
      if (!matchPass(entry.tags, excludeSelector)) continue;
      const handles = handlesByRenderable.get(entry.renderableIndex);
      if (handles === undefined) continue;
      if (handles instanceof SingleMaterialHandleSet) {
        if (handles.has(entry.materialHandle)) handlesByRenderable.delete(entry.renderableIndex);
      } else if (handles.delete(entry.materialHandle) && handles.size === 0)
        handlesByRenderable.delete(entry.renderableIndex);
    }
  return handlesByRenderable;
}

const shadowShaderId = (pass: MaterialDispatchPass) =>
  pass.materialShaderId === 'forgeax::default-standard-pbr'
    ? SHADOW_CASTER_SHADER_ID
    : pass.materialShaderId;

class ShadowPipelineSelections extends MaterialPipelineRequestCache<MaterialShaderPipelineEntry> {
  readonly scratch: MaterialPipelineRequestFacts = [];
}

// Preparation and recording use the same physical pipeline axes.
enum ShadowPipelineAxis {
  Mirrored = 1,
  Skinned = 2,
  AlphaMask = 4,
  Storage = 8,
  Clipping = 16,
  Color = 32,
  Water = 64,
  Receiver = 128,
  Preparation = 256,
}

const shadowVariant = (
  entry: ValidatedRenderable,
  reflected: boolean,
  alpha: boolean,
  storage: boolean,
  clipping: boolean,
) =>
  (reflected !== recordingDrawReflected(entry) ? ShadowPipelineAxis.Mirrored : 0) |
  (entry.source.skinBinding !== undefined ? ShadowPipelineAxis.Skinned : 0) |
  (alpha ? ShadowPipelineAxis.AlphaMask : 0) |
  (storage ? ShadowPipelineAxis.Storage : 0) |
  (clipping ? ShadowPipelineAxis.Clipping : 0);

/** The request is shared by hidden preparation and the real ShadowCaster draw. */
function resolveShadowMaterialPipeline(
  c: {
    readonly runtime: PipelineRequestRuntime;
    readonly camera?: { readonly clipping?: CameraSnapshot['clipping'] | undefined };
    readonly waterInfoFormat?: 'rgba16float' | 'rgba32float' | undefined;
  },
  entry: ValidatedRenderable,
  topology: PrimitiveTopology,
  accepted: AcceptedMaterial,
  shadowDispatch: MaterialDispatchPass,
  reflected: boolean,
  receiver: boolean,
  preparation = false,
  selections?: ShadowPipelineSelections,
  materialWorld?: RenderResourceScope,
): MaterialShaderPipelineEntry | null {
  const mat = accepted.snapshot;
  const shaderId = shadowShaderId(shadowDispatch);
  const stock = shaderId === SHADOW_CASTER_SHADER_ID;
  const water = entry.source.waterOwner !== undefined;
  const waterInfoFormat = water
    ? (entry.source.waterOwner?.targetFormat ?? c.waterInfoFormat)
    : undefined;
  const programs = accepted.programs;
  const published =
    stock && programs?.snapshot === mat && programs.prepareShadow[0] === shadowDispatch
      ? programs.stockShadow
      : undefined;
  const alpha = published?.alphaMask ?? materialAlphaMask(mat.paramSnapshot);
  const layout = drawVertexLayout(entry);
  const textureMask =
    published !== undefined
      ? published.textureMask
      : mat.standardTextureMask === undefined
        ? undefined
        : mat.standardTextureMask % STANDARD_ORM_REUSE_BIT;
  const factory = preparation
    ? (c.runtime.prepareMaterialShaderPipelineEntry ?? c.runtime.getMaterialShaderPipelineEntry)
    : c.runtime.getMaterialShaderPipelineEntry;
  if (!factory) return null;
  const { renderState, vertexEntry, fragmentEntry } = shadowDispatch;
  const indexFormat = entry.mesh.indexFormat;
  const axes =
    shadowVariant(
      entry,
      reflected,
      alpha,
      c.runtime.device.caps.storageBuffer,
      shadowViewClipping(c.camera?.clipping),
    ) |
    (vertexLayoutHasColor(layout) ? ShadowPipelineAxis.Color : 0) |
    (water ? ShadowPipelineAxis.Water : 0) |
    (receiver ? ShadowPipelineAxis.Receiver : 0) |
    (preparation ? ShadowPipelineAxis.Preparation : 0);
  let submitted: MaterialPipelineRequestFacts | undefined;
  if (selections !== undefined) {
    const f = selections.scratch;
    const shared = published !== undefined || (stock && ownedMaterialValues(mat));
    f[0] = topology;
    f[1] = indexFormat;
    f[2] = textureMask;
    f[3] = materialWorld;
    f[4] = factory;
    f[5] = axes;
    f[6] = shared ? (layout.digest ?? layout) : layout;
    f[7] = shared
      ? (published?.state ?? (renderState === undefined ? null : renderStateHash(renderState)))
      : renderState;
    f[8] = vertexEntry;
    f[9] = fragmentEntry;
    f[10] = waterInfoFormat;
    // A published stock class is completely specified by its physical inputs.
    // Other shaders and live declarations keep their distinct identities.
    if (shared) f.length = 11;
    else {
      f[11] = shaderId;
      f[12] = mat;
      f[13] = shadowDispatch;
    }
    const found = selections.get(f);
    if (found !== undefined) return found;
    // A custom factory may re-enter preparation using the same scratch.
    submitted = f.slice();
  }
  const resolved = issueShadowPipeline(
    factory,
    shaderId,
    shadowDispatch,
    topology,
    indexFormat,
    layout,
    axes,
    waterInfoFormat,
    textureMask,
    preparation || stock ? 'validated' : 'immediate',
  );
  if (resolved != null && submitted !== undefined) selections?.set(submitted, resolved);
  return resolved ?? null;
}

function issueShadowPipeline(
  factory: NonNullable<PipelineRequestRuntime['getMaterialShaderPipelineEntry']>,
  entryShadowShaderId: string,
  shadowDispatch: MaterialDispatchPass,
  topology: PrimitiveTopology,
  indexFormat: ValidatedRenderable['mesh']['indexFormat'],
  layout: VertexLayoutProjection,
  axes: number,
  waterInfoFormat: 'rgba16float' | 'rgba32float' | undefined,
  textureMask: number | undefined,
  mode: 'validated' | 'immediate',
) {
  const skinned = (axes & ShadowPipelineAxis.Skinned) !== 0;
  const baseVariants = shadowCasterVariantSet(
    (axes & ShadowPipelineAxis.Storage) !== 0,
    skinned,
    false,
    (axes & ShadowPipelineAxis.AlphaMask) !== 0,
    (axes & ShadowPipelineAxis.Color) !== 0,
  );
  return (
    factory(
      entryShadowShaderId,
      false,
      reflectedRenderState(
        (axes & ShadowPipelineAxis.Receiver) !== 0
          ? { ...shadowDispatch.renderState, cullMode: 'front' }
          : shadowDispatch.renderState,
        (axes & ShadowPipelineAxis.Mirrored) !== 0,
      ),
      topology,
      indexFormat,
      variantSetForSurfaceDiscards(
        (axes & ShadowPipelineAxis.Water) !== 0
          ? `${baseVariants}+WATER_WAVES_AVAILABLE=true+WATER_INFO_RGBA16=${waterInfoFormat === 'rgba16float'}`
          : baseVariants,
        standardSurfaceDiscardMask(false, (axes & ShadowPipelineAxis.Clipping) !== 0),
      ),
      'shadow-caster',
      undefined,
      1,
      undefined,
      undefined,
      undefined,
      undefined,
      layout,
      // Preparation validates the selected WGSL with the actual device before
      // the raster pass needs its pipeline synchronously.
      mode,
      entryShadowShaderId === SHADOW_CASTER_SHADER_ID ? (skinned ? 'pbr-skin' : 'pbr') : undefined,
      undefined,
      undefined,
      shadowDispatch.vertexEntry,
      shadowDispatch.fragmentEntry,
      undefined,
      textureMask === undefined ? undefined : { [STANDARD_TEXTURE_MASK_OVERRIDE]: textureMask },
      waterInfoFormat,
    ) ?? null
  );
}

export interface ShadowPipelineSelectionLease {
  resolve(
    c: _InternalRenderPipelineContext,
    entry: ValidatedRenderable,
    topology: PrimitiveTopology,
    accepted: AcceptedMaterial,
    shadowDispatch: MaterialDispatchPass,
    reflected: boolean,
    receiver: boolean,
  ): MaterialShaderPipelineEntry | null;
  leave(): void;
}

/** Attempt-owned selections survive serial stock shadow passes, never frames. */
export interface ShadowPipelineSelectionOwner {
  enter(c: _InternalRenderPipelineContext): ShadowPipelineSelectionLease | undefined;
}

/** Created only by RenderRecord after it has fixed this attempt's material frame. */
export function createShadowPipelineSelectionOwner(
  input: Pick<
    _InternalRenderPipelineContext,
    'runtime' | 'pipelineState' | 'world' | 'resourceScopes'
  > & { readonly materialFrame: MaterialFrame },
): ShadowPipelineSelectionOwner | undefined {
  const { runtime, pipelineState, world, resourceScopes, materialFrame } = input;
  const device = runtime.device;
  const factory = runtime.getMaterialShaderPipelineEntry;
  if (factory === undefined || pipelineState.device !== device) return undefined;
  const storageBuffer = device.caps.storageBuffer;
  let sharedSelections: ShadowPipelineSelections | undefined;
  let activeDepth = 0;

  const current = (c: _InternalRenderPipelineContext) =>
    c.runtime === runtime &&
    c.runtime.device === device &&
    c.runtime.getMaterialShaderPipelineEntry === factory &&
    c.runtime.device.caps.storageBuffer === storageBuffer &&
    c.pipelineState === pipelineState &&
    c.pipelineState.device === device &&
    c.materialFrame === materialFrame &&
    c.world === world &&
    c.resourceScopes === resourceScopes;

  return {
    enter(c) {
      if (!current(c)) return undefined;
      const selections =
        (activeDepth === 0 ? sharedSelections : undefined) ?? new ShadowPipelineSelections();
      if (activeDepth === 0) sharedSelections = selections;
      activeDepth++;
      let left = false;
      return {
        resolve(currentContext, entry, topology, accepted, shadowDispatch, reflected, receiver) {
          const materialWorld = entry.world ?? currentContext.world;
          const owned =
            current(currentContext) &&
            (materialWorld === world || materialWorld === resourceScopes);
          return resolveShadowMaterialPipeline(
            currentContext,
            entry,
            topology,
            accepted,
            shadowDispatch,
            reflected,
            receiver,
            false,
            owned ? selections : undefined,
            owned ? materialWorld : undefined,
          );
        },
        leave() {
          if (!left) {
            left = true;
            activeDepth--;
          }
        },
      };
    },
  };
}

interface PreparedShadowRequest {
  readonly projection: ShadowPipelineProjection;
  readonly batch: ShadowPipelineBatch;
  readonly reflected: boolean;
}

/** Every fact `requestGpuDrivenShadowPipeline` reads, so equal requests name one PSO. */
const sameShadowPipelineRequest = (
  previous: PreparedShadowRequest | undefined,
  projection: ShadowPipelineProjection,
  batch: ShadowPipelineBatch,
  reflected: boolean,
) =>
  previous !== undefined &&
  previous.reflected === reflected &&
  (previous.projection.shadowArtifact === projection.shadowArtifact ||
    (previous.projection.shadowArtifact.specializationKey ===
      projection.shadowArtifact.specializationKey &&
      sameMaterialArtifact(previous.projection.shadowArtifact, projection.shadowArtifact))) &&
  sameShadowBatchPipelineFields(previous.projection, previous.batch, projection, batch);

/** Prepare retained visible GPU batches, sharing equal successful requests across views. */
function prepareGpuDrivenShadowViewPipelines(
  c: _InternalRenderPipelineContext,
  views: readonly ShadowViewIdentity[],
  rendererRecording: boolean,
  requiredView?: (frame: RenderPipelineFrame, identity: ShadowViewIdentity) => boolean,
) {
  if (!c.runtime.prepareMaterialShaderPipeline) return;
  const preparedBatches = rendererRecording ? new Map<number, PreparedShadowRequest>() : undefined;
  let lastPrepared: PreparedShadowRequest | undefined;
  for (const view of views) {
    if (rendererRecording && requiredView?.(c, view) === false) continue;
    const projections = c.gpuDrivenShadowBatchProjections?.get(shadowViewIdentityKey(view));
    const submission = c.gpuDrivenShadowViews?.submission(view);
    for (const batch of submission?.plan.batches ?? []) {
      const projection = projections?.get(batch.batchId);
      if (!projection) continue;
      const reflected = view.kind === 'point';
      if (
        sameShadowPipelineRequest(preparedBatches?.get(batch.batchId), projection, batch, reflected)
      )
        continue;
      if (
        preparedBatches &&
        sameShadowPipelineRequest(lastPrepared, projection, batch, reflected)
      ) {
        preparedBatches.set(batch.batchId, { projection, batch, reflected });
        continue;
      }
      if (
        requestGpuDrivenShadowPipeline(
          c,
          gpuLanePreparesAsynchronously(projection.shadowArtifact)
            ? c.runtime.prepareMaterialShaderPipeline
            : c.runtime.getMaterialShaderPipeline,
          projection,
          batch,
          reflected,
        ) == null
      )
        markShadowPipelinePending(c.frameState, undefined, projection.shadowArtifact.material);
      else if (preparedBatches) {
        lastPrepared = { projection, batch, reflected };
        preparedBatches.set(batch.batchId, lastPrepared);
      }
    }
  }
}

/** Candidate-only shadow demand shares normal requests without retaining visible GPU plans. */
export type HiddenShadowPipelineContext = Pick<
  _InternalRenderPipelineContext,
  'materialFrame' | 'pipelinePreparationEntries' | 'gpuDrivenGeometryLane'
> & {
  readonly runtime: PipelineRequestRuntime;
  readonly frameState: {
    pipelinePreparationPending?: boolean;
    pipelinePreparationPendingReason?: FramePresentationPendingReason;
  };
};

function markShadowPipelinePending(
  frameState: HiddenShadowPipelineContext['frameState'],
  entity: number | undefined,
  shaderId: string | undefined,
) {
  markPipelinePreparationPending(frameState, {
    code: 'shadow-pipeline-preparation',
    ...(entity === undefined ? {} : { entity }),
    pass: 'shadow',
    ...(shaderId === undefined ? {} : { shader: shaderId.slice(0, 256) }),
  });
}

function prepareHiddenGpuShadowDraws(
  c: HiddenShadowPipelineContext,
  reflections: readonly boolean[],
) {
  const preparePipeline = c.runtime.prepareMaterialShaderPipeline;
  if (
    !preparePipeline ||
    !c.runtime.device.caps.storageBuffer ||
    c.gpuDrivenGeometryLane === 'direct' ||
    reflections.length === 0
  )
    return undefined;
  let preparedHiddenDraws: Map<ValidatedRenderable, Set<number>> | undefined;
  for (const entry of c.pipelinePreparationEntries ?? []) {
    if (
      entry.source.shadowCaster === false ||
      entry.source.pointsLines !== undefined ||
      entry.source.authorVisible !== false
    )
      continue;
    for (const { draw, execution } of prepareHiddenMaterialExecutions(
      entry,
      c.materialFrame,
      'shadow',
      c.runtime.getMaterialShaderArtifact,
      (identifier) => {
        if (c.runtime.shaderRegistry?.isMaterialArtifactPreparationPending(identifier) !== true)
          return false;
        markShadowPipelinePending(c.frameState, entry.source.entityKey, identifier);
        return true;
      },
    )) {
      if (execution.route !== 'gpu') continue;
      const { prepared, material, artifact, pass } = execution;
      if (!artifact) {
        markShadowPipelinePending(c.frameState, entry.source.entityKey, pass.shaderId);
        continue;
      }
      preparedHiddenDraws ??= new Map();
      getOrInit(preparedHiddenDraws, entry, () => new Set<number>()).add(draw.sourceDrawIndex);
      const shadowRenderState = reflectedRenderState(
        pass.renderState,
        drawPoseReflected(entry.source),
      );
      const projection: ShadowPipelineProjection = {
        mesh: entry.mesh,
        deformation: prepared.identity.deformation,
        shadowArtifact: artifact,
        material,
        vertexColorAvailable: vertexLayoutHasColor(entry.mesh.layoutProjection),
        ...(shadowRenderState === undefined ? {} : { shadowRenderState }),
        ...(pass.vertexEntry === undefined ? {} : { shadowVertexEntry: pass.vertexEntry }),
        ...(pass.fragmentEntry === undefined ? {} : { shadowFragmentEntry: pass.fragmentEntry }),
      };
      const batch: ShadowPipelineBatch = {
        key: { ...draw.key, admission: batchAdmission(material) },
        prepared,
        ...(draw.lod === undefined ? {} : { lod: draw.lod }),
      };
      for (const reflected of reflections)
        if (
          requestGpuDrivenShadowPipeline(c, preparePipeline, projection, batch, reflected) == null
        )
          markShadowPipelinePending(c.frameState, entry.source.entityKey, pass.shaderId);
    }
  }
  return preparedHiddenDraws;
}

export function prepareHiddenShadowMaterialPipelines(
  c: HiddenShadowPipelineContext,
  reflections: readonly boolean[],
): void {
  const preparedHiddenDraws = prepareHiddenGpuShadowDraws(c, reflections);
  const windings = reflections.length === 0 ? [false] : reflections;
  for (const entry of c.pipelinePreparationEntries ?? []) {
    if (entry.source.shadowCaster === false || entry.source.pointsLines !== undefined) continue;
    let nextSubmeshIndex = 0;
    for (const sm of entry.mesh.submeshes) {
      if (preparedHiddenDraws?.get(entry)?.has(nextSubmeshIndex++)) continue;
      const accepted = shadowMaterial(c, entry.source, sm.materialSlot);
      for (const pass of accepted.programs?.shadow ?? accepted.passes) {
        if (accepted.programs === undefined && pass.tags.LightMode !== 'ShadowCaster') continue;
        prepareShadowPassWindings(c, entry, sm.topology, accepted, pass, windings);
      }
    }
  }
}

function prepareShadowPassWindings(
  c: HiddenShadowPipelineContext & {
    readonly camera?: { readonly clipping?: CameraSnapshot['clipping'] | undefined };
    readonly waterInfoFormat?: 'rgba16float' | 'rgba32float' | undefined;
  },
  entry: ValidatedRenderable,
  topology: PrimitiveTopology,
  accepted: AcceptedMaterial,
  pass: MaterialDispatchPass,
  reflections: readonly boolean[],
  selections?: ShadowPipelineSelections,
  materialWorld?: RenderResourceScope,
) {
  for (const reflected of reflections)
    if (
      resolveShadowMaterialPipeline(
        c,
        entry,
        topology,
        accepted,
        pass,
        reflected,
        false,
        true,
        selections,
        materialWorld,
      ) === null
    )
      markShadowPipelinePending(
        c.frameState,
        entry.source.entityKey,
        selections === undefined ? shadowShaderId(pass) : pass.materialShaderId,
      );
}

function prepareVisibleShadowMaterialPipelines(
  c: _InternalRenderPipelineContext,
  reflections: readonly boolean[],
  fixedMaterials: MaterialFrame | undefined,
) {
  if (reflections.length === 0 || c.shadowDirectRequired === false) return;
  let selections: ShadowPipelineSelections | undefined;
  let previous: AcceptedMaterial | undefined;
  visitRecordingDrawRows(
    c.shadowValidatedOrdered ?? c.validatedOrdered,
    (entry) => {
      if (entry.source.authorVisible === false || entry.source.shadowCaster === false) return;
      const submeshes = entry.mesh.submeshes;
      const indices = entry.submeshIndices;
      const count = indices?.length ?? submeshes.length;
      for (let ordinal = 0; ordinal < count; ordinal++) {
        const index = indices === undefined ? ordinal : indices[ordinal];
        const submesh = index === undefined ? undefined : submeshes[index];
        if (!submesh || !isTriangleTopology(submesh.topology)) continue;
        const fixed = fixedMaterials !== undefined && c.materialFrame === fixedMaterials;
        const accepted = shadowMaterial(
          c,
          entry.source,
          submesh.materialSlot,
          fixed ? previous : undefined,
        );
        if (fixed) previous = accepted;
        for (const pass of accepted.programs?.prepareShadow ?? accepted.passes) {
          if (
            accepted.programs === undefined &&
            !shadowDispatchRequiresPreparation(accepted.snapshot, pass)
          )
            continue;
          selections ??= new ShadowPipelineSelections();
          prepareShadowPassWindings(
            c,
            entry,
            submesh.topology,
            accepted,
            pass,
            reflections,
            selections,
            entry.world ?? c.world,
          );
        }
      }
    },
    'pose',
  );
}

export function prepareShadowMaterialPipelines(
  c: _InternalRenderPipelineContext,
  rendererRecording = false,
  requiredView?: (
    frame: RenderPipelineFrame,
    identity: ShadowViewIdentity,
    includeStaticLayer?: boolean,
  ) => boolean,
): void {
  const views = c.gpuDrivenShadowViews?.activeIdentities() ?? [];
  const reflections = admittedShadowWindings(c.shadowViewPlanesByView, views);
  prepareGpuDrivenShadowViewPipelines(c, views, rendererRecording, requiredView);
  prepareHiddenShadowMaterialPipelines(c, reflections);
  if (!rendererRecording || !MaterialFrame.provesNoShadowPreparation(c.materialFrame))
    prepareVisibleShadowMaterialPipelines(
      c,
      rendererRecording
        ? rasterShadowWindings(c.shadowViewPlanesByView, reflections, c, requiredView)
        : reflections,
      rendererRecording ? MaterialFrame.fixedProgramRoot(c.materialFrame) : undefined,
    );
}

/** A pass owns only the physical state needed for its next command. */
export class ShadowDirectCommands {
  private readonly vertices: PassMeshVertexBindings;
  private index: Buffer | undefined;
  private indexFormat: GPUIndexFormat | undefined;
  private material: BindGroup | undefined;
  private materialOffset: number | undefined;
  private readonly bindOffsetWord = new Uint32Array(1);
  private readonly meshGroups: PassMeshBindGroup;
  private instances: BindGroup | undefined;
  count = 0;

  constructor(
    private readonly pass: RhiRenderCommands,
    private pipeline: RenderPipeline | null,
  ) {
    this.vertices = new PassMeshVertexBindings(pass);
    this.meshGroups = new PassMeshBindGroup(pass, this.bindOffsetWord);
  }

  draw(
    pipeline: RenderPipeline,
    mesh: MeshGpuHandles,
    material: BindGroup,
    materialOffset: number | undefined,
    meshBinding: { readonly group: BindGroup; readonly offsets: readonly number[] },
    instances: BindGroup,
    range: MeshGpuRange,
    instanceCount: number,
    firstInstance: number,
    generatedVertex?: Buffer,
  ): void {
    const pass = this.pass;
    const changedPipeline = this.pipeline !== pipeline;
    if (changedPipeline) {
      pass.setPipeline(pipeline);
      this.pipeline = pipeline;
    }
    if (generatedVertex) this.vertices.bindSingle(generatedVertex);
    else this.vertices.bind(mesh.vertexBuffer.handle, mesh.vertexStreams, pipeline);
    if (
      mesh.indexed &&
      mesh.indexBuffer !== null &&
      (this.index !== mesh.indexBuffer.handle || this.indexFormat !== mesh.indexFormat)
    ) {
      this.index = mesh.indexBuffer.handle;
      this.indexFormat = mesh.indexFormat;
      pass.setIndexBuffer(this.index, this.indexFormat);
    }
    if (changedPipeline || this.material !== material || this.materialOffset !== materialOffset) {
      this.material = material;
      this.materialOffset = materialOffset;
      if (materialOffset === undefined) pass.setBindGroup(1, material);
      else {
        this.bindOffsetWord[0] = materialOffset;
        pass.setBindGroup(1, material, this.bindOffsetWord, 0, 1);
      }
    }
    this.meshGroups.bind(meshBinding.group, meshBinding.offsets, changedPipeline);
    if (changedPipeline || this.instances !== instances) {
      this.instances = instances;
      pass.setBindGroup(3, instances);
    }
    if (mesh.indexed)
      pass.drawIndexed(range.count, instanceCount, range.first, range.baseVertex, firstInstance);
    else pass.draw(range.count, instanceCount, range.first, firstInstance);
    this.count++;
  }
}

export function recordShadowCasterDraws(
  c: _InternalRenderPipelineContext,
  shadowPass: RhiRenderPassEncoder,
  boundPipeline: RenderPipeline | null,
  shadowMeshBindGroup: BindGroup | null,
  gpuSelections: readonly GpuDrawSelection[] | undefined,
  reflected = false,
  viewPlanes?: Float32Array,
  skipCapsuleReady = false,
  terrainReceiver?: TerrainShadowReceiver,
  casterChannels = 0xffffffff,
  reuseAdjacentShadow = false,
  passMaterialGroup?: BindGroup,
): void {
  const lease = reuseAdjacentShadow ? c.shadowPipelineSelectionOwner?.enter(c) : undefined;
  try {
    const commands = new ShadowDirectCommands(shadowPass, boundPipeline);
    recordShadowCasterDrawsBody(
      c,
      commands,
      shadowMeshBindGroup,
      gpuSelections,
      reflected,
      viewPlanes,
      skipCapsuleReady,
      terrainReceiver,
      casterChannels,
      lease,
      passMaterialGroup,
    );
    if (c.profilePhase !== undefined)
      countDirectGeometry(c.frameState.renderBundleCounters, 'shadow/direct', commands.count);
  } finally {
    lease?.leave();
  }
}

function castsInShadowChannels(entry: ValidatedRenderable, channels: number) {
  return (
    entry.source.shadowCaster !== false &&
    entry.source.authorVisible !== false &&
    ((entry.source.shadowChannels ?? 0xffffffff) & channels) !== 0
  );
}

function recordShadowCasterDrawsBody(
  c: _InternalRenderPipelineContext,
  commands: ShadowDirectCommands,
  shadowMeshBindGroup: BindGroup | null,
  gpuSelections: readonly GpuDrawSelection[] | undefined,
  reflected: boolean,
  viewPlanes: Float32Array | undefined,
  skipCapsuleReady: boolean,
  terrainReceiver: TerrainShadowReceiver | undefined,
  casterChannels: number,
  selectionLease: ShadowPipelineSelectionLease | undefined,
  passMaterialGroup: BindGroup | undefined,
): void {
  const {
    runtime,
    pipelineState,
    validatedOrdered: mainValidatedOrdered,
    shadowValidatedOrdered,
  } = c;
  const validatedOrdered = shadowValidatedOrdered ?? mainValidatedOrdered;
  const materialRowBase = c.shadowMaterialRowBase ?? 0;
  let materialDeps: PerSubmeshMaterialBgDeps | undefined;
  const materialAddress: MaterialBindingAddress = { byteOffset: 0, dynamicOffsetCount: 1 };
  const instanceBindings = new PassGeometryInstances(c);
  const meshUploads = MeshDrawUploads.forPass(c);
  const rangeScratch = { first: 0, count: 0, baseVertex: 0 };
  let rigidBinding: ShadowMeshBinding | undefined;
  let localPipelines: ShadowPipelineSelections | undefined;

  const shadowMaterialDependencies = () => {
    materialDeps ??= createShadowMaterialDeps(c, prepareMaterialSkylight(c).skylightResources, {
      videoHighPerfAvailable: probeVideoHighPerfUpload(runtime.device),
      resolveRenderTargetTextureSource: runtime.resolveRenderTargetTextureSource,
      ...(c.surfaceFluidSimulation === undefined
        ? {}
        : { surfaceFluidSimulation: c.surfaceFluidSimulation }),
    });
    return materialDeps;
  };

  const boundsOf = c.shadowCasterRecordingBounds ?? c.shadowCasterBounds;
  // A snapshot-only caller or capsule callback can inspect the full current transform.
  const numericPose =
    c.shadowCasterRecordingBounds !== undefined &&
    (!skipCapsuleReady || c.runtime.demandCapsuleShadow === undefined);
  visitRecordingDrawRows(
    validatedOrdered,
    (entry, i) => {
      if (!castsInShadowChannels(entry, casterChannels)) return;
      if (skipCapsuleReady && c.runtime.demandCapsuleShadow?.(entry.source)?.status === 'ready')
        return;
      if (
        !shadowViewContains(
          entry.source,
          viewPlanes,
          boundsOf,
          entry.sceneSlot,
          entry.recordingPose,
        )
      )
        return;

      const generatedVertex = entry.source.gpuVertexSource
        ? geometryVertexBuffer(runtime, entry)
        : undefined;
      if (entry.source.gpuVertexSource && !generatedVertex) return;
      const submeshes = entry.mesh.submeshes;
      const slot = entry.sceneSlot ?? c.shadowSlotForEntity?.(entry.source.entityKey);
      let shadowInstanceDraws: readonly GeometryInstanceDraw[] | undefined;
      let materialSlots: readonly number[] | undefined;
      const indices = entry.submeshIndices;
      const count = indices?.length ?? submeshes.length;
      for (let ordinal = 0; ordinal < count; ordinal++) {
        const submeshIndex = indices === undefined ? ordinal : indices[ordinal];
        if (submeshIndex === undefined) continue;
        const submesh = submeshes[submeshIndex];
        if (submesh === undefined) continue;
        if (!isTriangleTopology(submesh.topology)) continue;
        const accepted = shadowMaterial(c, entry.source, submesh.materialSlot);
        if (!hasShadowPasses(accepted)) continue;
        const passes = accepted.programs?.shadow ?? accepted.passes;
        if (
          slot !== undefined &&
          gpuSelections?.some((selection) =>
            selection.ownsSlot(entry.source, submeshIndex, slot.slot, slot.generation),
          )
        )
          continue;
        const meshGroup = requireShadowMeshGroup(shadowMeshBindGroup);
        if (shadowInstanceDraws === undefined) {
          meshUploads.stage(entry);
          // Shadow and Forward consume the same resident projection, dirty ranges,
          // temporal history and binding limits. A new revision uploads in place.
          const draws =
            entry.source.instances === undefined
              ? instanceBindings.identity()
              : resolveGeometryInstanceBuffer(c, entry, [], false);
          if (draws === null || draws.length === 0) break;
          shadowInstanceDraws = draws;
        }

        // Resolve the ShadowCaster PSO for the material bound to this submesh.
        // Built-in materials normally use the shared vertex-only caster, but an
        // authored `cullMode:'none'`/`frontFace` must still reach that PSO so
        // two-sided casters (such as the Three.js teapot) populate the atlas
        // from both faces. Custom ShadowCaster shaders retain their own path.
        const submeshMaterial = accepted.snapshot;
        const range = submeshRange(entry.mesh, submeshIndex, rangeScratch);
        for (const authoredPass of passes) {
          if (accepted.programs === undefined && authoredPass.tags.LightMode !== 'ShadowCaster')
            continue;
          const entryShadowShaderId = shadowShaderId(authoredPass);
          const receiver =
            terrainReceiver !== undefined &&
            entry.source.terrain !== undefined &&
            entry.source.entityKey === terrainReceiver.entityKey;
          let entryShadowPipeline: MaterialShaderPipelineEntry | null;
          if (
            entryShadowShaderId === SHADOW_CASTER_SHADER_ID &&
            selectionLease !== undefined &&
            ownedMaterialValues(submeshMaterial)
          ) {
            entryShadowPipeline = selectionLease.resolve(
              c,
              entry,
              submesh.topology,
              accepted,
              authoredPass,
              reflected,
              receiver,
            );
          } else {
            localPipelines ??= new ShadowPipelineSelections();
            entryShadowPipeline = resolveShadowMaterialPipeline(
              c,
              entry,
              submesh.topology,
              accepted,
              authoredPass,
              reflected,
              receiver,
              false,
              localPipelines,
              entry.world ?? c.world,
            );
          }
          if (entryShadowPipeline === null)
            throw unavailable(
              `CPU ShadowCaster pipeline ${entryShadowShaderId}`,
              'publish the exact residual ShadowCaster pipeline; do not substitute the default shader',
            );
          rigidBinding ??= { group: meshGroup, offsets: [0] };
          const meshBinding = shadowCasterMeshBinding(
            c,
            entry,
            entryShadowPipeline,
            meshGroup,
            rigidBinding,
          );
          if (meshBinding === undefined) continue;
          let materialGroup: BindGroup;
          let materialOffset: number | undefined;
          if (
            passMaterialGroup !== undefined &&
            entryShadowPipeline.shadowPassMaterialLayout === pipelineState.materialBindGroupLayout
          ) {
            materialGroup = passMaterialGroup;
            materialOffset = 0;
          } else {
            materialSlots ??= c.materialSlotIndices.at(materialRowBase + i);
            materialGroup = buildPerSubmeshMaterialBg(
              shadowMaterialDependencies(),
              submeshMaterial,
              entry.source.entityKey,
              entry.world ?? c.world,
              entryShadowShaderId,
              shadowCasterMaterialSlot(materialSlots, submesh.materialSlot),
              undefined,
              0,
              undefined,
              materialAddress,
            );
            materialOffset = rasterMaterialOffset(
              materialAddress.byteOffset,
              materialAddress.dynamicOffsetCount,
            );
          }
          for (const instanceDraw of cpuInstanceLodDraws(entry, submeshIndex, shadowInstanceDraws))
            commands.draw(
              entryShadowPipeline.pipeline,
              entry.mesh,
              materialGroup,
              materialOffset,
              meshBinding,
              instanceDraw.instanceBindGroup,
              instanceDraw.range ?? range,
              instanceDraw.instanceCount,
              instanceDraw.firstInstance ?? 0,
              generatedVertex,
            );
        }
      }
    },
    numericPose ? 'pose' : 'source',
  );
}

function requireShadowMeshGroup(shadowMeshBindGroup: BindGroup | null) {
  if (shadowMeshBindGroup === null)
    throw unavailable(
      'the CPU ShadowCaster mesh binding',
      'prepare mesh resources for each direct shadow draw',
    );
  return shadowMeshBindGroup;
}

function shadowCasterMaterialSlot(
  slots: readonly number[] | undefined,
  submeshMaterialSlot: number,
) {
  const materialSlot = slots?.[submeshMaterialSlot] ?? slots?.[0];
  if (materialSlot === undefined)
    throw RhiError.invalidDescriptor(
      'a prepared material slot for each shadow submesh',
      'repair material slot preparation before recording shadows',
    );
  return materialSlot;
}

interface ShadowMeshBinding {
  group: BindGroup;
  offsets: number[];
  address?: ReturnType<typeof meshSsboBufferBinding>;
}

function shadowCasterMeshBinding(
  c: _InternalRenderPipelineContext,
  entry: ValidatedRenderable,
  entryShadowPipeline: MaterialShaderPipelineEntry,
  shadowMeshBindGroup: BindGroup,
  rigid: ShadowMeshBinding,
): { readonly group: BindGroup; readonly offsets: readonly number[] } | undefined {
  const { runtime, pipelineState } = c;
  const meshOffset = meshDrawSlot(entry) * MESH_PER_ENTITY_STRIDE;
  const contract = entryShadowPipeline.group2Contract;
  const storage = pipelineState.meshStorageBuffer;
  const resolveAddress = () => {
    rigid.address = meshSsboBufferBinding(storage, meshOffset, rigid.address);
    return rigid.address;
  };
  if (contract === 'skin' || contract === 'skin-cluster') {
    if (entry.source.skinBinding === undefined)
      throw RhiError.invalidDescriptor(
        'a Skin Binding for the selected ShadowCaster contract',
        'bind a complete Skin source before recording a Skin-input material',
      );
    const task = runtime.skinTask?.(entry.source, 'shadow');
    if (task === undefined) return undefined;
    const meshBinding = resolveAddress();
    const group = geometrySkinBindGroup(c, task, meshBinding, contract);
    if (group === null)
      throw unavailable(
        'the selected ShadowCaster Skin task binding',
        'prepare the exact material group2 contract before recording',
      );
    rigid.group = group;
    pbrSkinMeshDynamicOffsets(
      meshBinding.byteOffset,
      task,
      runtime.device.caps.storageBuffer,
      rigid.offsets,
    );
    return rigid;
  }
  if (entryShadowPipeline.waterGroup2Layout !== undefined) {
    if (entryShadowPipeline.inputs === undefined)
      throw unavailable(
        'the admitted Water shadow pipeline compiled entry-point resource reads',
        'retain the selected compiled program with its ShadowCaster pipeline before recording Water bindings',
      );
    return waterGeometryGroup2(
      c,
      entry.source,
      resolveAddress(),
      entryShadowPipeline.waterGroup2Layout,
      entryShadowPipeline.inputs,
      waterGpuMeshDrawBuffers(c, entry.source),
    );
  }
  rigid.offsets.length = 1;
  if (storage.pages === undefined && contract !== 'cluster') {
    rigid.group = shadowMeshBindGroup;
    rigid.offsets[0] = meshOffset;
  } else {
    const address = resolveAddress();
    rigid.group = meshBufferBindGroup(
      runtime.device,
      c.frameState,
      pipelineState,
      c.bindGroupCounts,
      address.buffer,
    );
    rigid.offsets[0] = address.byteOffset;
  }
  return rigid;
}

/**
 * Build (or reuse) the neutral `shadow-material-singleton` @group(1) BG for
 * default casters without an authored material dispatch. Authored opaque and
 * masked residuals bind their own prepared material slots instead. Directional,
 * point, and spot passes share bindings only while every resource identity
 * matches; scene-table growth or recovery must create a fresh bind group.
 */
const ensureSpotShadowMaterialBg = (c: _InternalRenderPipelineContext) =>
  prepareShadowSingletonMaterialBinding(
    c.runtime,
    c.frameState,
    c.pipelineState,
    shadowSingletonSceneMaterialBuffer(c),
    c.bindGroupCounts,
  );

export function prepareShadowSingletonMaterialBinding(
  runtime: _InternalRenderPipelineContext['runtime'],
  frameState: _InternalRenderPipelineContext['frameState'],
  pipelineState: _InternalRenderPipelineContext['pipelineState'],
  sceneMaterialBuffer: Buffer,
  counts: _InternalRenderPipelineContext['bindGroupCounts'],
): BindGroup | null {
  const fb = pipelineState.skylightFallback;
  const handles = [
    pipelineState.materialBindGroupLayout,
    meshSsboBuffer(pipelineState.materialUniformBuffer, 0),
    pipelineState.defaultSampler,
    pipelineState.defaultNormalTextureView,
    pipelineState.fallbackTextureView,
    sceneMaterialBuffer,
    ...(fb === null ? [] : [fb]),
  ];
  const cached = findFromChain(
    frameState.shadowMaterialBindGroups,
    handles,
    'shadow-material-singleton',
  );
  if (cached !== undefined) return cached;
  const fallbackEntries: BindGroupEntry[] = buildPbrMaterialUserRegionEntries().map((entry) =>
    entry.buffer !== undefined
      ? bgBuf(
          entry.binding,
          meshSsboBuffer(pipelineState.materialUniformBuffer, 0),
          0,
          MATERIAL_UNIFORM_BYTES,
        )
      : entry.sampler !== undefined
        ? bgSamp(entry.binding, pipelineState.defaultSampler)
        : bgView(
            entry.binding,
            entry.binding === 6
              ? pipelineState.defaultNormalTextureView
              : pipelineState.fallbackTextureView,
          ),
  );
  const transmissionBackdrop = transmissionBackdropAvailable(
    runtime.device.limits.maxSampledTexturesPerShaderStage,
  );
  const omitted = omittedStandardMaterialBindings(
    STANDARD_PIPELINE_PARAM_SCHEMA.filter((field) => field.type === 'texture2d').map((f) => f.name),
    transmissionBackdrop,
    true,
    true,
  );
  const merged = (
    fb !== null
      ? assembleMaterialWithSkylightEntries(
          fallbackEntries,
          skylightBindGroupResources(fb),
          transmissionBackdrop ? undefined : null,
        )
      : fallbackEntries
  ).filter((entry) => !omitted.has(entry.binding));
  if (runtime.device.caps.storageBuffer) merged.push(bgBuf(46, sceneMaterialBuffer));
  const descriptor = {
    label: 'shadow-material-bg',
    layout: pipelineState.materialBindGroupLayout,
    entries: merged,
  };
  const r = getOrCreateFromChainResult(
    frameState.shadowMaterialBindGroups,
    handles,
    'shadow-material-singleton',
    () => runtime.device.createBindGroup(descriptor),
    counts,
  );
  if (!r.ok) {
    runtime.errorRegistry.fire(r.error);
    return null;
  }
  captureShadowMaterialBinding(r.value, {
    cache: frameState.shadowMaterialBindGroups,
    handles,
    descriptor,
    sceneBuffer: sceneMaterialBuffer,
  });
  return r.value;
}

const shadowSingletonSceneMaterialBuffer = (c: _InternalRenderPipelineContext) =>
  c.gpuDrivenStandardPbrFrameResources?.sceneMaterialBuffer ??
  meshSsboBuffer(c.pipelineState.meshStorageBuffer, 0);

/** Assemble the group(1) material binding for GPU-driven alpha-mask or custom shadow programs. */
function ensureGpuDrivenShadowMaterialBg(
  c: _InternalRenderPipelineContext,
  projection: GpuDrivenShadowBatchProjection,
  custom: boolean,
  recording?: ShadowBatchSession,
) {
  const fallback = c.pipelineState.skylightFallback;
  const sceneMaterialBuffer = c.gpuDrivenStandardPbrFrameResources?.sceneMaterialBuffer;
  if (sceneMaterialBuffer === undefined)
    throw unavailable(
      custom
        ? 'producer-owned scene material buffer for custom shadow ABI'
        : 'GPU Scene material buffer for alpha-mask shadow recording',
      custom
        ? 'publish the selected shadow MaterialProgramAbi scene-index resource before recording'
        : 'publish the receipt-derived scene material table before the capable shadow pass',
    );
  if (fallback === null)
    throw custom
      ? unavailable(
          'skylight resources for custom shadow material binding',
          'publish the custom material resource owner before recording the shadow lane',
        )
      : RhiError.runtimeFailure(
          'pipelineState.skylightFallback for alpha-mask shadow material layout',
          'create the merged Standard PBR material resources before recording shadows',
        );
  const deps = resolveShadowMaterialDeps(
    c,
    skylightBindGroupResources(fallback),
    sceneMaterialBuffer,
    recording,
  );
  return buildPerSubmeshMaterialBg(
    deps,
    projection.material,
    undefined,
    c.resourceScopes ?? c.world,
    custom
      ? (projection.shadowArtifact.specializationKey ?? projection.shadowArtifact.material)
      : 'forgeax::default-standard-pbr',
  );
}

function resolveShadowMaterialDeps(
  c: _InternalRenderPipelineContext,
  skylight: SkylightBindGroupResources,
  sceneMaterialBuffer: Buffer,
  recording: ShadowBatchSession | undefined,
) {
  const cached = recording?.reuseMaterialDeps ? recording.materialDeps : undefined;
  const deps =
    cached !== undefined &&
    cached.runtime === c.runtime &&
    cached.pipelineState === c.pipelineState &&
    cached.world === c.world &&
    cached.store === c.store &&
    sameSkylightBindings(cached.skylightResources, skylight) &&
    cached.materialBgAssemblyCache === c.materialBgAssemblyCache &&
    cached.bindGroupCounts === c.bindGroupCounts &&
    cached.frameState === c.frameState &&
    cached.sceneMaterialBuffer === sceneMaterialBuffer
      ? cached
      : createShadowMaterialDeps(c, skylight, { sceneMaterialBuffer });
  if (recording?.reuseMaterialDeps) recording.materialDeps = deps;
  return deps;
}

function createShadowMaterialDeps(
  c: _InternalRenderPipelineContext,
  skylightResources: SkylightBindGroupResources,
  extra?: Partial<PerSubmeshMaterialBgDeps>,
): PerSubmeshMaterialBgDeps {
  return {
    runtime: c.runtime,
    pipelineState: c.pipelineState,
    world: c.world,
    store: c.store,
    materialSlice: MATERIAL_UNIFORM_BYTES,
    videoHighPerfAvailable: false,
    skylightResources,
    materialBgAssemblyCache: c.materialBgAssemblyCache,
    bindGroupCounts: c.bindGroupCounts,
    frameState: c.frameState,
    ...extra,
  };
}
