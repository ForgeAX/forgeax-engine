/** Creates the default monotonic microsecond clock. */
export { createProfileClock } from './clock.js';
export type {
  ProfileComparisonError,
  ProfileComparisonPhaseDelta,
  ProfileComparisonPhaseFact,
  ProfileComparisonPhaseIdentity,
  ProfileComparisonPhaseRow,
  ProfileComparisonProjection,
  ProfileComparisonSide,
} from './compare.js';
/** Compares two validated captures without adding policy or mutating either input. */
export { compareProfileCaptures } from './compare.js';
/** Structured expected-failure vocabulary for profiler operations. */
export type { ProfilerError, ProfilerErrorCode } from './errors.js';
export type {
  ProfileDurationDistribution,
  ProfileFrameModel,
  ProfileModel,
  ProfilePhaseInvocationModel,
  ProfilePhaseModel,
  ProfileSummaryModel,
} from './model.js';
/** Projects a validated capture into offline frame and phase summaries. */
export {
  type BuildProfileModelOptions,
  buildProfileModel,
  type ProfileRecordOrderEvidence,
} from './model.js';
export { profilerPlugin } from './plugin.js';
/** Bounded CPU profiler capability; it is inert until a host passes it to App or Render. */
export type { Profiler } from './profiler.js';
/** Creates an opt-in bounded profiler with optional sink and allocation evidence. */
export { createProfiler } from './profiler.js';
export type { ProfileDetail, RecorderSession } from './recorder.js';
/** Validates a persisted capture before model building or CLI-style analysis. */
export { validateProfileCapture } from './schema.js';
export type {
  ProfileAllocationReport,
  ProfileCapture,
  ProfileCompleteness,
  ProfileCompletionCpuObservation,
  ProfileFrameToken,
  ProfilePhaseRecord,
  ProfileReceiptCompletionIdentity,
  ProfileRecord,
  ProfileResult,
  ProfileSink,
  ProfileSkipRecord,
  ProfileSource,
} from './types.js';
