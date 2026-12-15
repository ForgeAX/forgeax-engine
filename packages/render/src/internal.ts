// Non-stable implementation seam for engine-owned consumers and tests.
import { getKernelRenderGraphCompileCount } from '@forgeax/engine-render-kernel';

export function renderGraphCompileCount(): number {
  return getKernelRenderGraphCompileCount();
}

export function renderOrderedViewBindCount(): number {
  return getKernelRenderGraphCompileCount();
}

export type GraphTargetCaptureReadbackValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | 'capture-readback-length'
        | 'capture-readback-untouched-sentinel'
        | 'capture-readback-empty'
        | 'capture-readback-non-finite';
    };

/** Validate a mapped color capture in its storage format before decoding. */
export function validateGraphTargetCaptureReadback(input: {
  readonly format: 'rgba8unorm' | 'rgba16float';
  readonly bytes: Uint8Array;
  readonly expectedByteLength: number;
  readonly sentinel?: Uint8Array;
  readonly allowZero?: boolean;
}): GraphTargetCaptureReadbackValidation {
  const { bytes, expectedByteLength, sentinel, allowZero = false } = input;
  if (bytes.byteLength !== expectedByteLength) {
    return { ok: false, code: 'capture-readback-length' };
  }
  if (sentinel?.every((value, index) => bytes[index] === value)) {
    return { ok: false, code: 'capture-readback-untouched-sentinel' };
  }
  if (!allowZero && bytes.every((value) => value === 0)) {
    return { ok: false, code: 'capture-readback-empty' };
  }
  if (input.format === 'rgba8unorm') return { ok: true };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let index = 0;
  for (; index + 3 < bytes.byteLength; index += 4) {
    const word = view.getUint32(index, true);
    if ((word & 0x7c00) === 0x7c00 || (word & 0x7c000000) === 0x7c000000) {
      return { ok: false, code: 'capture-readback-non-finite' };
    }
  }
  if (index + 1 < bytes.byteLength && (view.getUint16(index, true) & 0x7c00) === 0x7c00) {
    return { ok: false, code: 'capture-readback-non-finite' };
  }
  return { ok: true };
}

export { deviceOptionsForAdapter } from './assembly/device-feature-admission';
export {
  type DirectionalShadowInspectionSource,
  projectDirectionalShadowInspectionSource,
} from './assembly/directional-shadow-inspection';
export {
  createDynamicGeometrySourceHost,
  type DynamicGeometryResidencyPort,
  meshTransfers,
} from './assembly/dynamic-geometry-host';
export type { PublishedLevelPreparation } from './assembly/published-level-preparation';
export {
  isObsoleteSourceViewFailure,
  type SourceViewPreparation,
} from './assembly/source-view-preparation';
export {
  createViewportHitCapture,
  type ViewportHitCapture,
} from './assembly/viewport-hit-proxy';
export {
  createViewportHitRequests,
  type ViewportHitFrameState,
} from './assembly/viewport-hit-requests';
// Read by the render entry of the water package.
export { cameraNearPlaneCornerDistanceM } from './camera-projection-matrix';
export { assertCameraProjectionOffset, validateCameraPerspectiveFov } from './components/camera';
export { assertTextureMipSkip } from './device/texture-mip-skip';
export {
  createLightResourceUnavailable,
  RenderFeatureCapabilityMissingError,
  RenderFeaturePreparationFailedError,
  RenderFeatureRegistrationConflictError,
  RenderFeatureStageFailedError,
} from './errors/render';
export { renderMaterialContext } from './extract/material-context';
export {
  type FullscreenRenderFeatureDeclaration,
  fullscreenRenderFeatureDeclaration,
} from './features/fullscreen';
export type { RenderFeatureDrawDeclaration } from './features/plan';
export {
  isOwnedRenderFeatureProgramData,
  ownRenderFeatureProgramData,
  type RenderFeatureNativePlanBuilder,
  type RenderFeatureNativePlanToken,
} from './features/prepared-gpu-work';
export type { RenderFeatureWaterMaterialInput } from './features/prepared-graphics';
export { captureFeatureSourceAssetVersion } from './features/source';
export {
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_STORAGE_BINDING,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from './gpu-texture-usage';
export { materialProgramInputs, waterProgramEntryPoints } from './material-program-inputs';
export {
  materialProgramSelectionsForMaterial,
  sourceMaterialProgramDemand,
} from './material-program-selection';
export {
  captureMaterialSource,
  type MaterialSourceReferences,
  type MaterialSourceSnapshot,
  materialSourceMatchesCurrent,
  materialSourceReferences,
} from './material-source';
export { resolveMeshMaterialBindings } from './mesh-material-bindings';
export { prepareAssetPatch } from './publication/asset-patch';
export { encodeClosedLevelRows, sameClosedLevelRows } from './publication/closed-level-rows';
export type {
  MeshPipelinePreparation,
  PublishedAssetVersion,
  RenderPublication,
  RenderPublicationRows,
} from './publication/contract';
export {
  collectPublicationDependencies,
  publicationDependencies,
} from './publication/dependencies';
export { captureMeshPipelinePreparation } from './publication/mesh-pipeline-preparation';
export {
  isPackedRowsMesh,
  meshAttributeChannels,
  type PackedRowsMesh,
  packedRowsEligible,
} from './publication/packed-rows-mesh';
export { captureLevelMaterialPrograms, installPublicationPrograms } from './publication/programs';
export {
  createReceivedAssetTable,
  type ReceivedAssetTable,
} from './publication/received-asset-table';
export { receivedAssetRank } from './publication/received-assets';
export {
  adoptWorkerPublicationMaterials,
  ownReceivedPublicationMaterials,
} from './publication/received-materials';
export {
  applyReceivedScene,
  bindReceivedCameraTargets,
  clearReceivedCameraTargets,
  createReceivedCameraTargets,
  createReceivedReplica,
} from './publication/received-scene';
export {
  type ClosedLevelAssetHold,
  type ClosedLevelAssetPayload,
  type ClosedLevelAssetPublication,
  decodeClosedLevelRows,
} from './publication/receiver';
export {
  decodeRenderPublication,
  encodeRenderPublication,
  prepareRenderPublicationTransfer,
  publicationAssetPayloadTransfers,
  renderPublicationTiming,
} from './publication/record';
export { RENDER_WORLD_COMPONENTS } from './publication/render-world-components';
export { worldRenderResources } from './publication/resource-scope';
export {
  type GpuPassTimingIntervalSummary,
  summarizeGpuPassTimingIntervals,
} from './record/gpu-pass-timing/parser';
export {
  buildRectAreaWorldFrame,
  prepareExtractContext,
  rectAreaFacesPoint,
} from './render-system-extract';
export { prepareSourceMeshPrograms } from './render-system-extract-tail';
export { LocalMeshSource } from './scene/local-mesh-source';
export * from './scene/prepared-mesh-source';
export type { PublishedLevelMeshInput } from './scene/published-mesh-source';
export {
  type StagedMeshSource,
  StagedMeshSourceError,
  type StagedMeshSourceFailure,
  type StagedMeshSourceStatus,
} from './scene/staged-mesh-source';
export { type StreamingMaterialRejection, streamingMaterialRejection } from './streaming-material';
export { getTransparentSortConfig } from './systems/transparent-sort-config';
export {
  requireWaterBodyBakedSources,
  waterMaterialEntryPointReferences,
} from './water/material-admission';
