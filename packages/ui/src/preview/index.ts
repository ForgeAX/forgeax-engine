export {
  /** Capture a mounted session into PNG bytes plus serializable evidence. */
  captureUiPreview,
  type UiPreviewCapture,
  type UiPreviewCaptureAdapter,
  type UiPreviewCaptureEvidence,
  type UiPreviewCaptureFailures,
  type UiPreviewCaptureReadiness,
  type UiPreviewClock,
  type UiPreviewViewport,
} from './capture.js';
export { createDomPartScenario, type DomPartScenarioOptions } from './scenario.js';
export * from './session.js';
