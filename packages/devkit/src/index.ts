import type {} from '@forgeax/engine-host/platform';
import type { PackProgramHostFactory } from '@forgeax/engine-pack/runtime';

export type { PackProgramHostFactory } from '@forgeax/engine-pack/runtime';
export { assetLibrarySourceIdentity } from './asset-libraries.js';
export { createDevKitBackend, type DevKitBackend } from './backend.js';
export { retainBackendLifetime } from './backend-lifetime.js';
export {
  callDevKitBackend,
  devKitBackendStatus,
  ensureDevKitView,
  startDevKitBackend,
  stopDevKitBackend,
} from './backend-process.js';
export type {
  BrowserCapture,
  BrowserCaptureCheckpointOptions,
  BrowserCaptureOpenOptions,
  BrowserCaptureRecord,
  BrowserCaptureRequestReport,
  BrowserCaptureRequestWitness,
  BrowserCaptureRunReport,
  BrowserCaptureRuntimeWitness,
  BrowserCaptureSession,
  BrowserCaptureTarget,
  BrowserLaunchProfile,
  CapturePixelWitness,
} from './browser-capture.js';
export { createBrowserCapture } from './browser-capture.js';
export { createNodePackProgramHost } from './build/pack-program-host.js';
export { createNodePackProgramImports } from './build/pack-program-imports.js';
export {
  engineDoctorCommand,
  engineUnlinkCommand,
  engineUseLocalCommand,
} from './commands.js';
export type {
  EngineBinding,
  EngineBindingCommandOptions,
  EngineBindingMode,
  EnginePackageStatus,
  EngineStatusReport,
  EngineWorkspaceStatus,
} from './engine-binding.js';
export { inspectEngineWorkspace } from './engine-binding.js';
export { createViteConfig } from './host.js';
export type { DevKitHostBinding } from './host-binding.js';
export { createInitPlan } from './init.js';
export type {
  KnownProject,
  KnownProjectEntry,
  KnownProjectError,
  KnownProjectErrorCode,
  KnownProjectResult,
  ProjectDirectoryEntry,
  ProjectDirectoryListing,
} from './known-projects.js';
export type {
  LiveDevBackend,
  LiveDevDaemonOptions,
  LiveDevStatus,
} from './live-dev.js';
export {
  liveDevControl,
  liveDevStatus,
  runLiveDevDaemon,
  startLiveDev,
} from './live-dev.js';
export type {
  NativeDoctorReport,
  NodeImportScanReport,
  NodeImportViolation,
  ScaffoldedMobileHostReceipt,
  ScaffoldMobileHostOptions,
} from './native-host-scaffold.js';
export {
  inspectNativeToolchainDoctor,
  scaffoldMobileCommercialHost,
  scanBundleForNodeImports,
} from './native-host-scaffold.js';
export * from './operation-history.js';
export type {
  PlayAdvanceOptions,
  PlayClockReport,
  PlayContext,
  PlayErrorCode,
  PlayFailure,
  PlayNotReadyReason,
  PlayOptions,
  PlayPoint,
  PlayReport,
  PlayRuntimeCheck,
  PlayScreenshot,
  PlayScript,
  PlayScriptInvalidReason,
  PlayStepFailureReason,
  PlayStepOptions,
  PlayStepRange,
  PlayWaitOptions,
  PlayWarning,
} from './play.js';
export { playCommand } from './play.js';
export { readProjectFacts } from './project.js';
export { createCliRhiDebugOperationContext } from './rhi-debug/cli-context.js';
export type {
  ArtifactRef,
  CapturedRhiTape,
  ReplayBackendLease,
  RhiDebugOperationContext,
  RhiDebugOperationDescriptor,
  RhiDebugOperationInput,
  RhiDebugOperationName,
  RhiDebugOperationOutput,
  RhiInspectInput,
  RhiInspectOutput,
  RhiSummaryInput,
  RhiSummaryOutput,
} from './rhi-debug/operations.js';
export {
  discoverRhiDebugOperations,
  runRhiDebugOperation,
} from './rhi-debug/operations.js';
export type {
  BootstrapRoot,
  CommandError,
  CommandResult,
  ProjectFacts,
} from './types.js';
export { resolveProjectPort } from './types.js';
export { runUnifiedCli, type UnifiedCliResult } from './unified-cli.js';
export * from './workspace-plugin.js';
export {
  createDevKitWorkspaceProvider,
  DevKitWorkspaceError,
  type DevKitWorkspaceProviderOptions,
  type DevKitWorkspaceTargetOptions,
} from './workspace-provider.js';
export type {
  XrAdbDeviceInfo,
  XrAndroidFlavor,
  XrBuildApkOptions,
  XrBuildApkReceipt,
  XrDoctorReport,
  XrSceneMode,
  XrVerifyDeviceOptions,
  XrVerifyDeviceReceipt,
} from './xr-commands.js';
export {
  buildXrAndroidApk,
  inspectXrToolchainDoctor,
  verifyXrDevice,
} from './xr-commands.js';

declare module '@forgeax/engine-host/platform' {
  interface FrontendPlatform {
    /** Borrowed realm module delivery when a native frontend cannot own a ServiceWorker. */
    readonly createPackProgramHost?: PackProgramHostFactory;
  }
}
