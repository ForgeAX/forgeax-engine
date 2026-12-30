import { isOpaqueWorkspaceDiagnostic } from './contract.ts';

export function workspaceDiagnosticRecord(value: unknown): Record<string, unknown> { return value && typeof value === 'object' ? value as Record<string, unknown> : {}; }
type ErrorContext = { signal?: AbortSignal; operation?: string };
type JsonValue = string | number | boolean | null | undefined | JsonValue[] | { [key: string]: JsonValue };

function errorText(value: unknown) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function pickDiagnostic(candidates: readonly unknown[]) {
  const texts = candidates.map(errorText).filter((value) => value !== undefined);
  const real = texts.filter((value) => !isOpaqueWorkspaceDiagnostic(value));
  return real[0] ?? texts[0];
}

function collectDiagnosticSources(value: unknown, sources: Record<string, unknown>[] = [], depth = 0) {
  if (depth > 6 || value === undefined || value === null) return sources;
  if (typeof value !== 'object') return sources;
  const record = workspaceDiagnosticRecord(value);
  sources.push(record);
  if (Array.isArray(value)) {
    for (const entry of value) collectDiagnosticSources(entry, sources, depth + 1);
    return sources;
  }
  collectDiagnosticSources(record.detail, sources, depth + 1);
  collectDiagnosticSources(record.payload, sources, depth + 1);
  collectDiagnosticSources(record.failure, sources, depth + 1);
  collectDiagnosticSources(record.cause, sources, depth + 1);
  collectDiagnosticSources(record.rootCause, sources, depth + 1);
  collectDiagnosticSources(record.error, sources, depth + 1);
  return sources;
}

function serializeErrorObject(
  record: Record<string, unknown>,
  seen: Set<object>,
  depth: number,
): JsonValue {
  return {
    ...(typeof record.name === 'string' ? { name: record.name } : {}),
    message: record.message as string,
    ...(typeof record.code === 'string' ? { code: record.code } : {}),
    ...(typeof record.expected === 'string' ? { expected: record.expected } : {}),
    ...(typeof record.hint === 'string' ? { hint: record.hint } : {}),
    ...(record.detail === undefined
      ? {}
      : { detail: serializeErrorValue(record.detail, seen, depth + 1) }),
    ...(record.cause === undefined
      ? {}
      : { cause: serializeErrorValue(record.cause, seen, depth + 1) }),
    ...(record.rootCause === undefined
      ? {}
      : { rootCause: serializeErrorValue(record.rootCause, seen, depth + 1) }),
    ...(typeof record.stack === 'string' ? { stack: record.stack } : {}),
  };
}

function serializeErrorValue(value: unknown, seen = new Set<object>(), depth = 0): JsonValue {
  if (value === undefined) return undefined;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value !== 'object') return String(value);
  if (seen.has(value) || depth > 8) return '[Circular]';
  seen.add(value);
  const record = workspaceDiagnosticRecord(value);
  if (typeof record.message === 'string' && (value instanceof Error || typeof record.name === 'string')) {
    return serializeErrorObject(record, seen, depth);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => serializeErrorValue(entry, seen, depth + 1));
  }
  const result: { [key: string]: JsonValue } = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = serializeErrorValue(entry, seen, depth + 1);
  }
  return result;
}

export function isIgnorableWorkspaceCommandError(error: unknown, { signal, operation }: ErrorContext = {}) {
  if (signal?.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const record = workspaceDiagnosticRecord(error);
  if (record.name === 'AbortError') return true;
  if (record.code === 'view-workspace-selection-superseded') return true;
  const code = record.code;
  return code === 'ABORT_ERR' || code === 'ERR_CANCELED';
}

const GENERIC_COMMAND_ERROR_CODES = new Set([
  'tool-domain-failed',
  'view-workspace-provider-failed',
  'engine-workspace-browser-failure',
  'produce-failed',
  'native-cook-failed',
]);

const PLUGIN_WRAPPER_ERROR_CODES = new Set([
  'plugin-module-invalid',
  'plugin-startup-failed',
  'plugin-effect-failed',
]);

const STACK_LOCATION_RE = /(?:https?:\/\/[^/\s)]+\/|file:\/\/[^\s)]*?\/)?((?:assets|src|packages|tools)\/[^\s()?:]+)(?:\?[^:\s)]*)?(:(\d+:\d+))/;

function extractSourceLocation(source: Record<string, unknown>): string | undefined {
  const filePath = errorText(source.filePath);
  const line = typeof source.line === 'number' && Number.isFinite(source.line) && source.line > 0 ? Math.trunc(source.line) : undefined;
  const column = typeof source.column === 'number' && Number.isFinite(source.column) && source.column > 0 ? Math.trunc(source.column) : undefined;
  if (filePath && line !== undefined) {
    return column !== undefined ? `${filePath}:${line}:${column}` : `${filePath}:${line}`;
  }
  const stack = errorText(source.stack);
  if (!stack) return undefined;
  for (const rawLine of stack.split('\n').slice(1)) {
    const match = STACK_LOCATION_RE.exec(rawLine);
    if (match?.[1] && match[2] && !match[1].startsWith('@vite/')) return `${match[1]}${match[2]}`;
  }
  return undefined;
}

function isWrapperSource(source: Record<string, unknown>): boolean {
  const code = errorText(source.code);
  return code !== undefined && (GENERIC_COMMAND_ERROR_CODES.has(code) || PLUGIN_WRAPPER_ERROR_CODES.has(code));
}

function formatConcreteCauseMessage(sources: readonly Record<string, unknown>[]): string | undefined {
  let hasWrapper = false;
  let deepest: Record<string, unknown> | undefined;
  let deepestMessage: string | undefined;
  for (const source of sources) {
    if (isWrapperSource(source)) hasWrapper = true;
    const message = errorText(source.message);
    if (!hasWrapper || !message || isOpaqueWorkspaceDiagnostic(message) || isWrapperSource(source)) continue;
    deepest = source;
    deepestMessage = message;
  }
  if (!deepest || !deepestMessage) return undefined;
  const location = extractSourceLocation(deepest);
  if (location && !deepestMessage.includes(location)) return `${deepestMessage} (${location})`;
  return deepestMessage;
}

export function formatWorkspaceCommandError(error: unknown) {
  const sources = collectDiagnosticSources(error);
  const codes = sources.map((source) => source?.code);
  const pluginCodes = codes.filter(
    (value): value is string => typeof value === 'string' && PLUGIN_WRAPPER_ERROR_CODES.has(value),
  );
  const innermostPluginCode = pluginCodes.at(-1);
  const specificCode = pickDiagnostic(
    codes.filter(
      (value) =>
        typeof value !== 'string' ||
        (!GENERIC_COMMAND_ERROR_CODES.has(value) && !PLUGIN_WRAPPER_ERROR_CODES.has(value)),
    ),
  );
  const code = specificCode ?? innermostPluginCode ?? pickDiagnostic(codes);
  const deepestMessage = formatConcreteCauseMessage(sources);
  const expected = pickDiagnostic(sources.map((source) => source?.expected));
  const hint = pickDiagnostic([
    ...sources.map((source) => source?.hint),
    ...sources.map((source) => source?.message),
    expected,
  ]);
  const rawMessage = error instanceof Error
    ? error.message
    : error === undefined || error === null
      ? undefined
      : String(error);
  const description = deepestMessage ?? pickDiagnostic([expected, hint, rawMessage, code]);
  const visibleHint = deepestMessage
    ? pickDiagnostic([
        ...sources.filter((source) => PLUGIN_WRAPPER_ERROR_CODES.has(errorText(source.code) ?? '')).reverse().map((source) => source.hint),
        ...sources.map((source) => source.hint),
        expected,
      ])
    : hint && hint !== description
      ? hint
      : undefined;
  let detailsText: string | undefined;
  try {
    const json = JSON.stringify(serializeErrorValue(error), null, 2);
    if (json && json !== '{}' && json !== '[]' && json !== 'null') detailsText = json;
  } catch {
    detailsText = rawMessage;
  }
  return {
    code,
    description,
    hint: visibleHint && visibleHint !== description ? visibleHint : undefined,
    detailsText,
  };
}

const listeners = new Set<(error: unknown, context: ErrorContext) => void>();

export function subscribeWorkspaceCommandErrors(listener: (error: unknown, context: ErrorContext) => void) {
  if (typeof listener !== 'function') {
    throw new TypeError('subscribeWorkspaceCommandErrors requires a function');
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function reportWorkspaceCommandError(error: unknown, context: ErrorContext = {}) {
  if (isIgnorableWorkspaceCommandError(error, context)) return;
  for (const listener of listeners) {
    try {
      listener(error, context);
    } catch {
      // Presenter failures must not replace the original command error.
    }
  }
}
