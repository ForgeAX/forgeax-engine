import {
  DomainError,
  type ErrorFields,
  type ErrorGuidance,
  errorGuidanceTables,
} from '@forgeax/engine-types';
import type { ExecutionCapabilityName, ExecutionWorker } from './execution/types';
import type { CanvasAppError } from './types';

export interface AppDetailCanvasDetached {
  readonly canvasId?: string | undefined;
}

export interface AppDetailSystemUpdateFailed {
  readonly cause: unknown;
  readonly systemName?: string | undefined;
}

export interface AppDetailPointerLockFailed {
  readonly path: 'w3c' | 'provider';
  readonly cause: unknown;
}

export interface AppDetailFrameStepInvalid {
  readonly state: 'idle' | 'running' | 'paused' | 'stopped';
  readonly deltaSeconds: number;
  readonly reason: 'state' | 'delta' | 'credit';
}

export interface AppDetailExecutionWorkerUnavailable {
  readonly worker: ExecutionWorker;
  readonly reason: 'engine-disabled' | 'capability-unavailable';
  readonly missingCapabilities: readonly ExecutionCapabilityName[];
}

export interface AppDetailExecutionBootstrapFailed {
  readonly phase: 'import' | 'export' | 'prepare' | 'bootstrap' | 'data';
  readonly moduleUrl: string;
  readonly realmBoundOption?: string;
  readonly cause: unknown;
}

export interface AppDetailPluginActivationFailed {
  readonly cause: unknown;
}

export interface AppDetailExecutionDeadlineExceeded {
  readonly phase: 'startup' | 'handshake' | 'frame' | 'dispose';
  readonly timeoutMs: number;
}

export interface AppDetailExecutionKernelFailed {
  readonly kernelName: string;
  readonly worldIdentity: string;
  readonly cause: unknown;
}

export type RendererInspectionFailureReason =
  | 'unavailable'
  | 'not-ready'
  | 'stale-session'
  | 'cancelled'
  | 'request-limit'
  | 'session-ended'
  | 'disposed'
  | 'timeout'
  | 'transport'
  | 'inspection'
  | 'invalid-result';

export interface AppDetailRendererInspectionUnavailable {
  readonly reason: RendererInspectionFailureReason;
  readonly cause?: unknown;
}

export interface AppDetailExecutionRebuildFailed {
  readonly worldIdentity: string | null;
  readonly cause: unknown;
}

export type AppDetailEmpty = Readonly<Record<string, never>>;

interface AppDetailByCode {
  'app-canvas-detached': AppDetailCanvasDetached;
  'app-frame-step-invalid': AppDetailFrameStepInvalid;
  'app-system-update-failed': AppDetailSystemUpdateFailed;
  'app-pointer-lock-failed': AppDetailPointerLockFailed;
  'app-plugin-activation-failed': AppDetailPluginActivationFailed;
  'app-execution-worker-unavailable': AppDetailExecutionWorkerUnavailable;
  'app-execution-bootstrap-failed': AppDetailExecutionBootstrapFailed;
  'app-execution-deadline-exceeded': AppDetailExecutionDeadlineExceeded;
  'app-execution-kernel-failed': AppDetailExecutionKernelFailed;
  'app-execution-rebuild-failed': AppDetailExecutionRebuildFailed;
  'app-renderer-inspection-unavailable': AppDetailRendererInspectionUnavailable;
  'app-not-started': AppDetailEmpty;
  'app-already-running': AppDetailEmpty;
}

export type AppErrorCode = keyof typeof appErrorPolicy;
export type AppErrorDetailFor<C extends AppErrorCode> = AppDetailByCode[C];
export type AppErrorDetail = AppErrorDetailFor<AppErrorCode>;

function summarizeCause(cause: unknown): string {
  if (cause === null || cause === undefined) return String(cause);
  if (typeof cause !== 'object') return String(cause);
  const r = cause as { name?: unknown; message?: unknown; code?: unknown };
  const name = typeof r.name === 'string' && r.name.length > 0 ? r.name : 'Error';
  const code = typeof r.code === 'string' && r.code.length > 0 ? r.code : '';
  const message = typeof r.message === 'string' ? r.message : '';
  const head = code !== '' ? `${name} ${code}` : name;
  const body = message !== '' ? `: ${message}` : '';
  return `${head}${body}`.replace(/\s*\n+\s*/g, ' / ');
}

const CAUSE_SUFFIX_BY_CODE: Partial<Record<AppErrorCode, (d: never) => string>> = {
  'app-system-update-failed': (d: AppDetailSystemUpdateFailed) =>
    `; cause: ${summarizeCause(d.cause)}${typeof d.systemName === 'string' && d.systemName.length > 0 ? ` (system=${d.systemName})` : ''}`,
  'app-pointer-lock-failed': (d: AppDetailPointerLockFailed) =>
    `; path: ${d.path}; cause: ${summarizeCause(d.cause)}`,
  'app-plugin-activation-failed': (d: AppDetailPluginActivationFailed) =>
    `; cause: ${summarizeCause(d.cause)}`,
  'app-execution-bootstrap-failed': (d: AppDetailExecutionBootstrapFailed) =>
    `; phase: ${d.phase}; cause: ${summarizeCause(d.cause)}`,
  'app-execution-kernel-failed': (d: AppDetailExecutionKernelFailed) =>
    `; kernel: ${d.kernelName}; cause: ${summarizeCause(d.cause)}`,
  'app-execution-rebuild-failed': (d: AppDetailExecutionRebuildFailed) =>
    `; cause: ${summarizeCause(d.cause)}`,
};

class AppErrorClass<C extends AppErrorCode = AppErrorCode> extends DomainError<
  C,
  AppErrorDetailFor<C>
> {
  declare readonly detail: AppErrorDetailFor<C>;

  constructor(args: ErrorFields<C, AppErrorDetailFor<C>>) {
    const causeSuffix = CAUSE_SUFFIX_BY_CODE[args.code]?.(args.detail as never) ?? '';
    super('AppError', args.code, args.expected, args.hint, args.detail, causeSuffix);
  }
}

export type AppError = { [C in AppErrorCode]: AppErrorClass<C> }[AppErrorCode];
export const AppError = AppErrorClass;

const appErrorPolicy = {
  'app-not-started': {
    expected:
      'state must be "running" or "paused" to accept stop/pause/resume; "idle" / "stopped" terminal sinks reject',
    hint: 'call start() before stop/pause/resume; rebuild the handle via createApp({...}) when the previous one terminated on device-lost',
  },
  'app-already-running': {
    expected:
      'state must be "idle" or "paused" to start; "running" handles ignore subsequent start() calls',
    hint: 'call stop() first or audit start() call sites; the second start() is a no-op so state is preserved',
  },
  'app-canvas-detached': {
    expected: 'canvas.isConnected === true at createApp(canvas) entry',
    hint: 'append the canvas to the document tree before calling createApp(canvas), or use the assemble entry createApp({ renderer, world }) when the host already manages canvas lifetime',
  },
  'app-frame-step-invalid': {
    expected:
      'stepFrame(deltaSeconds) runs only while the App is paused and deltaSeconds is finite and non-negative',
    hint: 'pause the App before deterministic stepping and pass an explicit finite delta; resume after the bounded step sequence completes',
  },
  'app-system-update-failed': {
    expected:
      'world.update(world), renderer.draw(world), and frame-loop callbacks complete without failure',
    hint: 'inspect detail.cause for the original thrown value (EcsError / RhiError / host system bug); detail.systemName names the offending system when the call site can supply it',
  },
  'app-pointer-lock-failed': {
    expected:
      'pointer-lock request (W3C requestPointerLock or host lockProvider.requestLock) to succeed; failure signals the browser rejected the lock or the host provider threw',
    hint: 'remain in unlocked state; the next trusted click will automatically retry the lock request. inspect detail.path ("w3c" or "provider") and detail.cause to determine the root cause',
  },
  'app-plugin-activation-failed': {
    expected: 'every requested Cordis plugin fiber reaches a stable active or pending state',
    hint: 'inspect detail.cause and the plugin fiber effects; repair the failing activation before creating the App again',
  },
  'app-execution-worker-unavailable': {
    expected:
      'the explicitly enabled worker has its required browser capabilities and an Engine Worker owner',
    hint: 'inspect detail.worker, detail.reason and detail.missingCapabilities; use auto for capability fallback or enable the Engine Worker dependency',
  },
  'app-execution-bootstrap-failed': {
    expected:
      'the bootstrap URL imports a module whose default export completes as an ExecutionBootstrapEntry in the selected Engine Realm',
    hint: 'inspect detail.phase, moduleUrl and cause; export one default ExecutionBootstrapEntry that creates only realm-local engine state',
  },
  'app-execution-deadline-exceeded': {
    expected:
      'the execution startup, handshake or frame completes within its configured bounded deadline',
    hint: 'inspect detail.phase and timeoutMs; the timed-out Worker has been terminated, so fix startup or frame work before creating a new App',
  },
  'app-execution-kernel-failed': {
    expected:
      'a shared kernel completes every dispatched shard without leaving a possibly partial World write',
    hint: 'do not retry or draw the poisoned World; inspect detail.kernelName and cause, then call app.execution.rebuild()',
  },
  'app-execution-rebuild-failed': {
    expected:
      'explicit rebuild disposes the poisoned World and bootstraps a fresh World identity in the surviving Engine Realm',
    hint: 'inspect detail.cause; this App remains stopped, so fix the bootstrap failure or create a new App explicitly',
  },
  'app-renderer-inspection-unavailable': {
    expected:
      'a read-only inspection returns the complete actual Renderer snapshot from the current ready session within the caller deadline',
    hint: 'inspect detail.reason and cause; preserve unavailable or stale results and do not synthesize Renderer fields or extend the caller deadline',
  },
} satisfies Record<keyof AppDetailByCode, ErrorGuidance>;

export const { expected: APP_EXPECTED, hints: APP_ERROR_HINTS } =
  errorGuidanceTables(appErrorPolicy);

export function isAppError(err: CanvasAppError): err is AppError {
  return err instanceof AppErrorClass;
}

/** One policy owner shared by public execution inspection and ordinary consumers. */
export function createRendererInspectionError(
  reason: RendererInspectionFailureReason,
  cause?: unknown,
): Extract<AppError, { readonly code: 'app-renderer-inspection-unavailable' }> {
  return makeAppError('app-renderer-inspection-unavailable', {
    reason,
    ...(cause === undefined ? {} : { cause }),
  });
}

export function makeAppError<C extends AppErrorCode>(
  code: C,
  detail: AppErrorDetailFor<C>,
): AppErrorClass<C> {
  return new AppError({ code, expected: APP_EXPECTED[code], hint: APP_ERROR_HINTS[code], detail });
}
