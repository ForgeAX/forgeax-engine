export type {
  EngineConfigurationControl,
  EngineConfigurationInspection,
} from './configuration-control';
export { createEngineConfigurationControl } from './configuration-control';
export type { EngineConfigurationDefinition, EngineStartupPlan } from './configuration-core';
export {
  createEngineConfigurationStore,
  EngineConfigurationError,
  type EngineConfigurationHost,
  prepareEngineStartup,
  projectEngineStartup,
  resolveEngineStartup,
  withEngineSettings,
} from './configuration-core';
export {
  captureWebGpuStubProfile,
  DEFAULT_WEBGPU_STUB_PROFILE,
  installedWebGpuStub,
  installWebGpuStub,
  type WebGpuStubProfile,
} from './execution/webgpu-stub';
// App owns frame progress; callers supply native host facts.
// Browser construction is the explicit @forgeax/engine/app/browser entry.

export {
  createFullscreenRenderFeature,
  type FullscreenRenderFeatureOptions,
} from '@forgeax/engine-render/authoring';
// Live load progress: Engine producers and App sessions share one page model.
export {
  addLoadWork,
  beginLoadSession,
  beginLoadWork,
  collectLoadTimeline,
  describeLoadProgress,
  endLoadSession,
  markLoadTimeline,
  readLoadProgress,
  resolveLoadProgressLabels,
} from '@forgeax/engine-types';
export { createAppFromAssemble as createApp } from './app-assembly';
export { createAssetRuntimeAssembly } from './asset-runtime-catalog';
export type {
  AssetDecoderSelectionMode,
  AssetRuntimeAssembly,
  AssetRuntimeAssemblyError,
  AssetRuntimeAssemblyOptions,
} from './asset-runtime-core';
export { assembleAssetRuntime } from './asset-runtime-core';
export {
  type BrowserFrameCompleted,
  type BrowserFrameProgress,
  type BrowserFrameSubmitted,
  FORGEAX_FRAME_COMPLETED_EVENT,
  FORGEAX_FRAME_SUBMITTED_EVENT,
  readBrowserFrameCompleted,
  readBrowserFrameSubmitted,
  resetBrowserFrameProgress,
  subscribeBrowserFrameCompleted,
  subscribeBrowserFrameSubmitted,
} from './browser-frame-signal';
export { canvasAspectPlugin } from './canvas-policy';
export type {
  AppErrorCode,
  AppErrorDetail,
  AppErrorDetailFor,
  RendererInspectionFailureReason,
} from './errors';
export {
  APP_ERROR_HINTS,
  APP_EXPECTED,
  AppError,
  createRendererInspectionError,
  isAppError,
} from './errors';
export type {
  ExecutionAssetCatalog,
  ExecutionBootstrapEntry,
  ExecutionBootstrapHost,
  ExecutionBootstrapValue,
  ExecutionCapabilities,
  ExecutionCapabilityFact,
  ExecutionCapabilityName,
  ExecutionControl,
  ExecutionEngineHealth,
  ExecutionFault,
  ExecutionFrameInspection,
  ExecutionGeometryObservationResult,
  ExecutionHdrFrameObservation,
  ExecutionHdrObservationResult,
  ExecutionMeasurement,
  ExecutionOptions,
  ExecutionRenderCapabilities,
  ExecutionRendererInspectionContext,
  ExecutionRendererInspectionOptions,
  ExecutionRendererInspectionResult,
  ExecutionRenderLimits,
  ExecutionReport,
  ExecutionSelection,
  ExecutionWorker,
  ExecutionWorkerDecision,
  ExecutionWorkerPolicy,
  ExecutionWorkersOptions,
  KernelDispatchReason,
  PreparedExecutionBootstrap,
} from './execution';
export {
  activateExecutionRoot,
  createExecutionReport,
  EXECUTION_CAPABILITY_NAMES,
  EXECUTION_REPORT_SCHEMA_VERSION,
  EXECUTION_WORKERS,
  isExecutionReport,
  probeExecutionCapabilities,
  selectExecutionWorkers,
} from './execution';
export * from './game-channel';
export * from './game-context';
export * from './game-saves';
export { createGameTest, type GameTest, type GameTestOptions } from './game-test';
export { inputPlugin } from './input-plugin';
export {
  createKernelDeviceRecorder,
  type KernelDeviceRecorder,
} from './internal/kernel-device-recorder';
export {
  createRhiCapture,
  type RhiCapture,
  type RhiTapeArtifactRef,
} from './internal/rhi-capture';
export {
  type CreateKernelAppOptions,
  createKernelApp,
  KERNEL_RENDER_HOST_PLUGIN_ID,
  type KernelApp,
  type KernelAppRendererLike,
  type KernelAppRenderOptions,
  type KernelRenderHostPluginOptions,
  kernelRenderHostPlugin,
} from './kernel-render-plugin';
export {
  type Level,
  LevelError,
  type LevelErrorCode,
  type LevelPhase,
  type LevelRequest,
  type LevelService,
  type LevelStatus,
  type LevelTarget,
  type LevelVisualExchange,
} from './levels/level-service';
export type { AppObservation } from './observation';
export type {
  PointShadowCapability,
  PointShadowCapabilityRequirement,
  PointShadowRecipeErrorCode,
  PointShadowRecipeErrorDetail,
  RenderFeatureHost,
} from './renderer-plugin';
export {
  admitPointShadowBudget,
  POINT_SHADOW_PLUGIN_ID,
  PointShadowRecipeError,
  pointShadowPlugin,
  rendererPlugin,
  renderFeaturePlugin,
} from './renderer-plugin';
export * from './runtime-packs.js';
export {
  WorldObject,
  type WorldObjectSnapshot,
  type WorldObjectsStatus,
  type WorldRegion,
  type WorldStateSnapshot,
} from './streaming/world-objects';
export {
  createWorldStreaming,
  type WorldCellStatus,
  type WorldObjectHost,
  type WorldStreaming,
  WorldStreamingError,
  type WorldStreamingErrorCode,
  type WorldStreamingOptions,
  type WorldStreamingStatus,
} from './streaming/world-streaming';
export {
  StreamingAnchor,
  type WorldStreamingPluginOptions,
  type WorldStreamingService,
  WorldStreamingSet,
  worldStreamingPlugin,
} from './streaming/world-streaming-plugin';
export { createTextureWorkspacePreview } from './texture-preview';
export {
  createToolPreviewHost,
  replayToolPreviewCapture,
  type ToolPreviewCaptureResult,
  type ToolPreviewHost,
  type ToolPreviewHostError,
  type ToolPreviewHostOptions,
  type ToolPreviewResourceFacts,
  type ToolPreviewResourceKind,
  type ToolPreviewResourceRequest,
  type ToolPreviewRunResult,
  toolPreviewSubjectDrawn,
} from './tool-preview/bootstrap';
export * from './tool-preview/framing';
export * from './tool-preview/recipe';
export type {
  App,
  AppAssembleArgs,
  AppHostAdapter,
  AppStepFrameOptions,
  AssembleAppError,
  BrowserRemoteBridgeAdapter,
  BundlerOptions,
  CanvasAppError,
  CanvasDrawingBufferSize,
  CreateAppOptions,
  ExecutionApp,
  SceneAdmission,
} from './types';
export { APP_PHASE_CATALOG } from './types';
