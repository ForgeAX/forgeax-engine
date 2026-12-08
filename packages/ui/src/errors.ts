import type { ImportDiagnostic } from '@forgeax/engine-types';

type UiFailure<Code extends string, Detail> = Readonly<{
  code: Code;
  expected: string;
  hint: string;
  detail: Detail;
}>;

export type UiError =
  | UiFailure<'inspection-failed', { readonly message: string; readonly cause?: unknown }>
  | UiFailure<
      'ui-resource-invalid',
      {
        readonly message: string;
        readonly cause?: unknown;
        readonly guid: string;
        readonly sourcePath: string;
        readonly reference: string;
        readonly reason: string;
      }
    >
  | UiFailure<
      'invalid-environment',
      {
        readonly message: string;
        readonly environment: string;
        readonly diagnostics?: readonly ImportDiagnostic[];
      }
    >
  | UiFailure<'invalid-root', { readonly message: string; readonly root: string }>
  | UiFailure<
      'invalid-asset',
      {
        readonly message: string;
        readonly asset: string;
        readonly diagnostics?: readonly ImportDiagnostic[];
      }
    >
  | UiFailure<'invalid-layer', { readonly message: string; readonly layer: number }>
  | UiFailure<'invalid-preview-rect', { readonly message: string; readonly rect: string }>
  | UiFailure<
      'preview-invalid-transition' | 'preview-disposed' | 'preview-stale-completion',
      { readonly message: string; readonly state: string }
    >
  | UiFailure<
      'preview-load-failed',
      {
        readonly message: string;
        readonly guid: string;
        readonly diagnostics?: readonly ImportDiagnostic[];
      }
    >
  | UiFailure<'preview-scenario-failed', { readonly message: string; readonly scenario: string }>
  | UiFailure<'preview-scenario-missing-part', { readonly message: string; readonly part: string }>
  | UiFailure<'preview-scenario-timeout', { readonly message: string; readonly timeoutMs: number }>
  | UiFailure<'capture-not-ready', { readonly message: string; readonly unmet: readonly string[] }>
  | UiFailure<'capture-failed', { readonly message: string; readonly stage: string }>;
export type UiErrorCode = UiError['code'];
export type UiResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: UiError };

const uiErrorSpecs: Record<
  UiErrorCode,
  readonly [expected: string, hint: string, detail?: Record<string, unknown>]
> = {
  'inspection-failed': [
    'a live UI root and matching document reader',
    'Use the current Host or Preview root and inspect the original failure.',
  ],
  'ui-resource-invalid': [
    'a declared UI companion',
    'Reload the owning UI publication and use a live instance.',
    { guid: '', sourcePath: '', reference: '' },
  ],
  'invalid-environment': [
    'a UI document with standard AbortController support',
    'Prepare the browser or native UI document before mounting.',
    { environment: 'UI document' },
  ],
  'invalid-root': [
    'an HTMLElement root owned by the caller',
    'Provide an HTMLElement root owned by the caller.',
    { root: 'HTMLElement' },
  ],
  'invalid-asset': [
    'a UiAsset with non-empty guid, html, and css strings',
    'Load a UiAsset with non-empty guid, html, and css strings.',
    { asset: 'UiAsset' },
  ],
  'invalid-layer': [
    'a non-negative integer layer',
    'Layer must be a non-negative integer.',
    { layer: -1 },
  ],
  'invalid-preview-rect': [
    'a finite preview rectangle with positive width and height',
    'Provide finite x/y values and positive width/height.',
    { rect: 'preview rect' },
  ],
  'preview-invalid-transition': [
    'a legal preview session state transition',
    'Call the operation from its documented session state.',
    { state: 'preview session' },
  ],
  'preview-disposed': [
    'a preview session that has not been disposed',
    'Create a new preview session after disposal.',
    { state: 'preview session' },
  ],
  'preview-stale-completion': [
    'the current preview generation',
    'Ignore stale async work and await the current generation.',
    { state: 'preview session' },
  ],
  'preview-load-failed': [
    'the preview GUID to load successfully',
    'Repair the imported asset, then call retry().',
    { guid: 'preview GUID' },
  ],
  'preview-scenario-failed': [
    'the scenario prepare hook to complete successfully',
    'Fix the scenario prepare hook before retrying.',
    { scenario: 'preview scenario' },
  ],
  'preview-scenario-missing-part': [
    'all parts declared by the scenario',
    'Restore the required data-ui-part element before retrying.',
    { part: 'required part' },
  ],
  'preview-scenario-timeout': [
    'the scenario to report ready before its timeout',
    'Make scenario.prepare resolve ready or increase scenarioTimeoutMs.',
    { timeoutMs: 0 },
  ],
  'capture-not-ready': [
    'all capture readiness gates to be satisfied',
    'Satisfy every reported readiness fact, then capture again.',
    { unmet: [] },
  ],
  'capture-failed': [
    'the browser screenshot operation to succeed',
    'Inspect the reported capture stage and retry in the same browser.',
    { stage: 'screenshot' },
  ],
};

function makeUiError(code: UiErrorCode, detail: Record<string, unknown>): UiResult<never> {
  const [expected, hint] = uiErrorSpecs[code];
  return { ok: false, error: { code, expected, hint, detail } as UiError };
}

export function uiError(code: UiErrorCode, message: string): UiResult<never> {
  const [, , extra] = uiErrorSpecs[code];
  return makeUiError(code, {
    message,
    ...(extra ?? {}),
    ...(code === 'ui-resource-invalid' ? { reason: message } : {}),
  });
}

export function uiInspectionFailed(cause: unknown): UiResult<never> {
  return makeUiError('inspection-failed', {
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

export function uiPreviewLoadFailed(
  message: string,
  guid: string,
  diagnostics?: readonly ImportDiagnostic[],
): UiResult<never> {
  return makeUiError('preview-load-failed', {
    message,
    guid,
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });
}
