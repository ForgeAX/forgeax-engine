import type { CatalogDiagnostic, CatalogDiagnosticCause } from '@forgeax/engine-types';
export const PLUGIN_PACK_FAILURE_STAGES = [
  'config',
  'scan',
  'produce',
  'commit',
  'watch',
  'route',
  'cleanup',
] as const;

export type PluginPackFailureStage = (typeof PLUGIN_PACK_FAILURE_STAGES)[number];

export type PluginPackFailureCode = `${PluginPackFailureStage}-failed` | 'stale-generation';

interface PluginPackFailureDetail {
  readonly stage: PluginPackFailureStage;
  readonly subject?: string;
}

export interface PluginPackFailure {
  readonly code: PluginPackFailureCode;
  readonly message: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail: PluginPackFailureDetail;
  readonly cause?: unknown;
  readonly cleanup?: readonly PluginPackFailure[];
}

function deepestFailureMessage(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
): string | undefined {
  if (depth > 6 || value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value.trim() || undefined;
  if (typeof value !== 'object' || seen.has(value)) return undefined;
  seen.add(value);
  const record = value as Record<string, unknown>;
  const detail =
    record.detail && typeof record.detail === 'object'
      ? (record.detail as Record<string, unknown>)
      : undefined;
  const nested =
    deepestFailureMessage(record.rootCause, depth + 1, seen) ??
    deepestFailureMessage(detail?.rootCause, depth + 1, seen) ??
    deepestFailureMessage(record.cause, depth + 1, seen) ??
    deepestFailureMessage(detail?.cause, depth + 1, seen);
  if (nested) return nested;
  if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
  if (typeof detail?.reason === 'string' && detail.reason.trim()) return detail.reason.trim();
  if (typeof record.hint === 'string' && record.hint.trim()) return record.hint.trim();
  return undefined;
}

export function createPluginPackFailure(
  input: Omit<PluginPackFailure, 'cleanup' | 'message'> & { readonly message?: string },
): PluginPackFailure {
  const causeMessage = deepestFailureMessage(input.cause);
  const message =
    typeof input.message === 'string' && input.message.trim().length > 0
      ? input.message
      : causeMessage
        ? `${input.code}: ${causeMessage}`
        : `${input.code}: ${input.hint}`;
  return {
    code: input.code,
    message,
    expected: input.expected,
    hint: input.hint,
    detail: input.detail,
    ...(input.cause === undefined ? {} : { cause: input.cause }),
  };
}

export function appendPluginPackCleanup(
  primary: PluginPackFailure,
  cleanup: PluginPackFailure,
): PluginPackFailure {
  return {
    ...primary,
    cleanup: [...(primary.cleanup ?? []), cleanup],
  };
}

export function isPluginPackFailure(error: unknown): error is PluginPackFailure {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    'expected' in error &&
    'hint' in error &&
    'detail' in error
  );
}

export function failureStage(error: unknown): PluginPackFailureStage {
  const stage =
    typeof error === 'object' && error !== null && 'detail' in error
      ? (error as { detail?: { stage?: unknown } }).detail?.stage
      : undefined;
  return (PLUGIN_PACK_FAILURE_STAGES as readonly unknown[]).includes(stage)
    ? (stage as PluginPackFailureStage)
    : 'scan';
}

export function normalizePluginPackFailure(
  error: unknown,
  fallback: Omit<PluginPackFailure, 'cleanup' | 'cause' | 'message'> & {
    readonly message?: string;
  },
): PluginPackFailure {
  return isPluginPackFailure(error)
    ? error
    : createPluginPackFailure({ ...fallback, cause: error });
}

export function workspaceTimingEnabled(): boolean {
  return process.env.FORGEAX_WORKSPACE_TIMING === '1';
}

export function logWorkspaceTiming(tag: string, payload: Readonly<Record<string, unknown>>): void {
  if (!workspaceTimingEnabled()) return;
  console.error(tag, JSON.stringify(payload));
}

export async function measureWorkspaceStage<T>(
  tag: string,
  stage: string,
  run: () => Promise<T>,
  subject?: string,
): Promise<T> {
  if (!workspaceTimingEnabled()) return run();
  const startedAt = performance.now();
  try {
    return await run();
  } finally {
    console.error(
      tag,
      JSON.stringify({ stage, elapsedMs: Math.round(performance.now() - startedAt), subject }),
    );
  }
}

export function projectFailureCause(value: unknown): CatalogDiagnosticCause | undefined {
  const seen = new Set<object>();
  const project = (value: unknown, depth: number): CatalogDiagnosticCause | undefined => {
    if (value === undefined || value === null || depth >= 6 || seen.size >= 40) return undefined;
    if (typeof value === 'string') return { message: value.slice(0, 2000) };
    if (typeof value !== 'object' || seen.has(value)) return undefined;
    seen.add(value);
    if (Array.isArray(value)) {
      return value
        .slice(0, 40)
        .map((entry) => project(entry, depth + 1))
        .filter((entry) => entry !== undefined);
    }
    const input = value as Record<string, unknown>;
    const result: {
      -readonly [K in keyof Exclude<CatalogDiagnosticCause, readonly unknown[]>]?: Exclude<
        CatalogDiagnosticCause,
        readonly unknown[]
      >[K];
    } = {};
    for (const key of ['code', 'message', 'expected', 'actual', 'hint', 'path'] as const) {
      if (typeof input[key] === 'string') result[key] = input[key].slice(0, 2000);
    }
    if (input.detail && typeof input.detail === 'object') {
      const detail: Record<string, string | readonly string[]> = {};
      const source = input.detail as Record<string, unknown>;
      for (const key of [
        'stage',
        'subject',
        'sourcePath',
        'sourceKey',
        'reason',
        'path',
        'missingGuids',
        'unexpectedSourceKeys',
        'undeclaredReferencedGuids',
        'undeclaredReadGuids',
        'unusedDeclaredGuids',
      ]) {
        const item = source[key];
        if (typeof item === 'string') detail[key] = item.slice(0, 2000);
        else if (Array.isArray(item))
          detail[key] = item
            .slice(0, 40)
            .filter((entry): entry is string => typeof entry === 'string')
            .map((entry) => entry.slice(0, 2000));
      }
      // `producer` carries a native cooker's own message (e.g. a WGSL composer error).
      for (const key of ['propertyPath', 'actual', 'diagnostic', 'phase', 'producer']) {
        if (typeof source[key] === 'string') detail[key] = source[key].slice(0, 2000);
      }
      if (Object.keys(detail).length) result.detail = detail;
    }
    const cause = project(input.cause, depth + 1);
    if (cause !== undefined) result.cause = cause;
    return Object.keys(result).length > 0 ? result : undefined;
  };
  return project(value, 0);
}

type RuntimeDiagnosticInput = Omit<CatalogDiagnostic, 'severity' | 'cause'> & {
  readonly message: string;
  readonly cause?: unknown;
};

export function projectRuntimeDiagnostics(
  diagnostics: readonly RuntimeDiagnosticInput[],
): readonly CatalogDiagnostic[] {
  return diagnostics.map(({ code, message, expected, actual, hint, cause }) => {
    const projectedCause = projectFailureCause(cause);
    return {
      code,
      ...(projectedCause === undefined ? {} : { cause: projectedCause }),
      severity: 'blocking' as const,
      message,
      ...(expected === undefined ? {} : { expected }),
      ...(actual === undefined ? {} : { actual }),
      ...(hint === undefined ? {} : { hint }),
    };
  });
}
