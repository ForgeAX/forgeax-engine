/// <reference types="@webgpu/types" preserve="true" />

// @forgeax/engine-rhi-debug/src/index.ts -- public contract.
//
// AI cold-start path: one .rhitape ArtifactRef, one FrameModel workIndex, and one
// fresh ReplaySession. Consumers should use structured Result errors and keep
// browser, Node, and backend ownership at their host boundaries.

export type { BindingAccess } from './binding-access';
export * from './buffer-records';
export {
  createRhiDebugError,
  type RhiDebugError,
  type RhiDebugErrorCode,
  type RhiDebugErrorFor,
} from './errors';
export type {
  CommandEntry,
  FrameModel,
  FramePass,
  JsonValue,
  ResourceConsumer,
  ResourceEntry,
  UnseededResource,
  WorkAccelerationStructure,
  WorkBinding,
  WorkEntry,
  WorkPipeline,
} from './frame-model';
export {
  buildFrameModel,
  buildResourceLifecycle,
  type ResourceByteEstimate,
  type ResourceKind,
  type ResourceLifecycleEntry,
  type ResourceLifecycleSummary,
} from './frame-model';
export {
  analyzeConvergence,
  analyzeSparseRcStats,
  analyzeTemporalStability,
  type ConvergenceReport,
  type ConvergenceSample,
  detectSpatialCheckerboard,
  type MacroBlockTemporalStats,
  type RgbaFrameView,
  type SparseRcFrameCounters,
  type SparseRcStatsReport,
  type SpatialCheckerboardReport,
  type TemporalStabilityReport,
} from './frame-quality';
export * from './image';
export {
  type FrameSummary,
  type PassPipelineCount,
  type PassSummary,
  type PassTargetSummary,
  passLine,
  type ResourceSummary,
  summarizeFrame,
  summarizePasses,
  summarizeResources,
} from './pass-summary';
export { installRhiDebugHostHooks, rhiDebugPlugin } from './plugin';
export type { TapeBlobEntry, TapeContainerIndex } from './protocol/codec';
export {
  decodeTape,
  decodeTapeAsync,
  decodeTapeContainerIndex,
  digestBytes as tapeDigest,
  encodeTape,
  readTapePreamble,
  TAPE_PREAMBLE_BYTES,
} from './protocol/codec';
export * from './protocol/event-semantics';
export * from './protocol/tape-index';
export type {
  BootstrapResource,
  InitialDataSlice,
  RhiCallEvent,
  RhiCapsRecorded,
  Tape,
  TapeBlob,
  TapeBlobCompression,
  TapeEncodeOptions,
} from './protocol/types';
export { TAPE_MAGIC } from './protocol/types';
export * from './protocol/upload';
export * from './ray-query';
export { readbackTexturePixels } from './readback';
export { attachGpuDeviceRecorder } from './recorder/gpu-device';
export { kernelDeviceRecorder } from './recorder/kernel-device';
export { createKernelJournalRecorder, type KernelJournalReader } from './recorder/kernel-journal';
export * from './recorder/session';
export { replayDeviceRequest, usesAccelerationStructures } from './replay/device-request';
export {
  openDriverReplay,
  type ReplayDriver,
  type ReplayDriverTimedRunOptions,
  type ReplayDriverTimedTicks,
} from './replay/driver';
export {
  type GpuReplay,
  type GpuReplayBackend,
  openReplayOnGpu,
  requestReplayBackend,
} from './replay/gpu';
export {
  type BatchReadRequest,
  type BatchReadResults,
  type BenchmarkConvergence,
  bindingReadRequest,
  bootstrapMedianInterval,
  type ComparedPass,
  type ComparedReplay,
  type ConfidenceInterval,
  type DriftStats,
  driftStats,
  type FrameBenchmark,
  type FrameTimes,
  type FrameTiming,
  type InspectField,
  type MissingPassTimestamps,
  type MissingTimestampReason,
  medianInterval,
  openReplay,
  type PairedDeltaVerdict,
  type PassBenchmark,
  type PassTiming,
  pairedDeltaVerdict,
  type ReadbackSubresource,
  type ReplayAblation,
  type ReplayBackend,
  type ReplayBenchmark,
  type ReplayBenchmarkOptions,
  type ReplayComparison,
  type ReplayComparisonOptions,
  type ReplayReadbackResult,
  type ReplayRestore,
  type ReplayRestoreMode,
  type ReplaySession,
  type ReplaySkip,
  type ReplayVariantBenchmark,
  type SteadyRestoreSummary,
  type TextureSubresource,
  type TimestampCoverage,
  type TimingStats,
  type WorkInspection,
  type WorkOutput,
  type WorkOutputRead,
  workOutputs,
} from './replay/session';
export type { SteadyEntry } from './replay/timing';
export {
  compareTapes,
  formatTapeDiffTable,
  type PassDiffEntry,
  type PassDiffMetrics,
  type PassDiffStatus,
  type TapeDiffOptions,
  type TapeDiffResult,
  type TapeDiffSource,
  type TapeDiffSummary,
} from './tape-diff';
export * from './temporal-upscaler-diagnostics';
export * from './temporal-upscaler-motion-metrics';
export * from './temporal-upscaler-run-manifest';
export * from './temporal-upscaler-visualize';
export { decodeTexelRaw, decodeToRgba8 } from './texel-decode';
export {
  bytesPerTexel,
  type ChannelType,
  type FormatInfo,
  formatInfo,
} from './texel-layout';
