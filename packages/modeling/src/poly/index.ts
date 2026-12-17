import {
  type CaptureOptions as BaseCaptureOptions,
  type SourceSite as BaseSourceSite,
  captureModels as baseCaptureModels,
} from '../capture';
import {
  DRAWING_ROLES as BASE_DRAWING_ROLES,
  type CurveSpec as BaseCurveSpec,
  type Drawing as BaseDrawing,
  type ResolvedCurve as BaseResolvedCurve,
  type ResolvedDrawing as BaseResolvedDrawing,
  resolveCurveSpec as baseResolveCurveSpec,
  resolveDrawing as baseResolveDrawing,
} from '../drawing';
import {
  MODELING_ERROR_HINTS as BASE_MODELING_ERROR_HINTS,
  ModelingError as BaseModelingError,
  type ModelingErrorCode as BaseModelingErrorCode,
  type ModelingErrorDetail as BaseModelingErrorDetail,
} from '../errors';
import {
  EDGE_KIND as BASE_EDGE_KIND,
  type ExportOptions as BaseExportOptions,
  type ExportReport as BaseExportReport,
  type ExportResult as BaseExportResult,
  type NormalMode as BaseNormalMode,
  edgeKinds as baseEdgeKinds,
  exportMesh as baseExportMesh,
} from '../finish';
import {
  FXEM_VERSION as BASE_FXEM_VERSION,
  decodeSnapshot as baseDecodeSnapshot,
  encodeSnapshot as baseEncodeSnapshot,
} from '../fxem';
import { proceduralMaterials as baseProceduralMaterials } from '../materials';
import {
  type Model as BaseModel,
  type ModelOptions as BaseModelOptions,
  model as baseModel,
} from '../model';
import {
  type Domain as BaseDomain,
  type EdgeSelector as BaseEdgeSelector,
  type FaceSelector as BaseFaceSelector,
  type Selector as BaseSelector,
  type VertSelector as BaseVertSelector,
  edgeSel as baseEdgeSel,
  faceSel as baseFaceSel,
  sel as baseSel,
} from '../selectors';
import {
  type PbrTextureAssets as BasePbrTextureAssets,
  type SurfaceImage as BaseSurfaceImage,
  type SurfaceSession as BaseSurfaceSession,
  type SurfaceStack as BaseSurfaceStack,
  type SurfaceTextures as BaseSurfaceTextures,
  composeSurface as baseComposeSurface,
} from '../surface-kernel';
import { mipChain as baseMipChain, normalFromHeight as baseNormalFromHeight } from '../texture';

export {
  getLoadedModelingKernelTier,
  initModelingKernelPolyWasm,
  initModelingKernelPolyWasmSync,
  loadModelingKernelPoly,
  type ModelingKernelPolyWasmExports,
  type ModelingKernelWasmTier,
  modelingKernelPolyWasmUrl,
  unloadModelingKernelWasm,
} from '@forgeax/modeling-kernel/poly';

export type Model = BaseModel;
export type ModelOptions = BaseModelOptions;
export const model: typeof baseModel = baseModel;

export type Selector<D extends BaseDomain = BaseDomain> = BaseSelector<D>;
export type FaceSelector = BaseFaceSelector;
export type EdgeSelector = BaseEdgeSelector;
export type VertSelector = BaseVertSelector;
export const sel: typeof baseSel = baseSel;
export const faceSel: typeof baseFaceSel = baseFaceSel;
export const edgeSel: typeof baseEdgeSel = baseEdgeSel;

export type CaptureOptions = BaseCaptureOptions;
export type SourceSite = BaseSourceSite;
export const captureModels: typeof baseCaptureModels = baseCaptureModels;

export const FXEM_VERSION: typeof BASE_FXEM_VERSION = BASE_FXEM_VERSION;
export const encodeSnapshot: typeof baseEncodeSnapshot = baseEncodeSnapshot;
export const decodeSnapshot: typeof baseDecodeSnapshot = baseDecodeSnapshot;

export type ExportOptions = BaseExportOptions;
export type ExportReport = BaseExportReport;
export type ExportResult = BaseExportResult;
export type NormalMode = BaseNormalMode;
export const EDGE_KIND: typeof BASE_EDGE_KIND = BASE_EDGE_KIND;
export const edgeKinds: typeof baseEdgeKinds = baseEdgeKinds;
export const exportMesh: typeof baseExportMesh = baseExportMesh;

export type Drawing = BaseDrawing;
export type CurveSpec = BaseCurveSpec;
export type ResolvedDrawing = BaseResolvedDrawing;
export type ResolvedCurve = BaseResolvedCurve;
export const DRAWING_ROLES: typeof BASE_DRAWING_ROLES = BASE_DRAWING_ROLES;
export const resolveDrawing: typeof baseResolveDrawing = baseResolveDrawing;
export const resolveCurveSpec: typeof baseResolveCurveSpec = baseResolveCurveSpec;

export type SurfaceSession = BaseSurfaceSession;
export type SurfaceStack = BaseSurfaceStack;
export type SurfaceImage = BaseSurfaceImage;
export type SurfaceTextures = BaseSurfaceTextures;
export type PbrTextureAssets = BasePbrTextureAssets;
export const composeSurface: typeof baseComposeSurface = baseComposeSurface;
export const proceduralMaterials: typeof baseProceduralMaterials = baseProceduralMaterials;
export const normalFromHeight: typeof baseNormalFromHeight = baseNormalFromHeight;
export const mipChain: typeof baseMipChain = baseMipChain;

export type ModelingError = BaseModelingError;
export type ModelingErrorCode = BaseModelingErrorCode;
export type ModelingErrorDetail = BaseModelingErrorDetail;
export const ModelingError: typeof BaseModelingError = BaseModelingError;
export const MODELING_ERROR_HINTS: typeof BASE_MODELING_ERROR_HINTS = BASE_MODELING_ERROR_HINTS;
