import { err, ok, type Result } from '@forgeax/engine-types';

export { err, ok, type Result };

/** Closed XR error code union aligned with the Native OpenXR 1.1 ECS contract. */
export type XrErrorCode =
  | 'xr-runtime-unavailable'
  | 'xr-loader-init-failed'
  | 'xr-vulkan-interop-failed'
  | 'xr-session-lost'
  | 'xr-session-not-running'
  | 'xr-swapchain-acquire-failed'
  | 'xr-swapchain-format-unsupported'
  | 'xr-reference-space-unsupported'
  | 'xr-feature-not-enabled'
  | 'xr-frame-token-mismatch'
  | 'xr-ui-layer-limit-exceeded'
  | 'xr-abi-version-mismatch';

export interface XrErrorDetail {
  readonly [key: string]: string | number | boolean | readonly string[] | undefined;
}

/** Structured XR failure returned through `Result<T, XrError>`. */
export interface XrError<Code extends XrErrorCode = XrErrorCode> {
  readonly code: Code;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: XrErrorDetail;
}

export function xrErr<Code extends XrErrorCode>(
  code: Code,
  expected: string,
  hint: string,
  detail?: XrErrorDetail,
): Result<never, XrError<Code>> {
  const error: XrError<Code> =
    detail === undefined ? { code, expected, hint } : { code, expected, hint, detail };
  return err(error);
}
