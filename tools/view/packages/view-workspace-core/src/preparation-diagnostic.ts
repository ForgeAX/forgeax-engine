import type { WorkspaceState } from './contract.ts';

export type PreparationDiagnostic = {
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
  readonly filePath?: string;
  readonly shortFilePath?: string;
  readonly line?: number;
  readonly column?: number;
  readonly location?: string;
  readonly diagnosticMessage?: string;
  readonly isPackSource: boolean;
  readonly copyText: string;
};

type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as AnyRecord)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;
}

export function shortenProjectFilePath(filePath: string, projectRoot?: string): string {
  const normalized = filePath.replaceAll('\\', '/');
  if (projectRoot) {
    const normalizedRoot = projectRoot.replaceAll('\\', '/').replace(/\/+$/, '');
    if (normalizedRoot && normalized.startsWith(`${normalizedRoot}/`)) {
      return normalized.slice(normalizedRoot.length + 1);
    }
  }
  return normalized;
}

export function isPackDiagnosticError(
  operation?: string,
  code?: string,
  description?: string,
): boolean {
  const combined = `${operation ?? ''} ${code ?? ''} ${description ?? ''}`;
  return /pack-source|pack-syntax|pack-compile|asset\.source\.(?:rebuild|cold-cook)|\.pack\.ts/i.test(
    combined,
  );
}

const GENERIC_DIAGNOSTIC_CODES = new Set([
  'preparation-failed',
  'produce-failed',
  'native-cook-failed',
  'scan-failed',
  'commit-failed',
  'route-failed',
  'catalog-scan-failed',
  'catalog-rebuild-failed',
  'engine-workspace-browser-failure',
  'view-workspace-provider-failed',
  'tool-domain-failed',
  'play-failed',
]);

function parseProducerDiagnostic(value: unknown): unknown {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return trimmed.length > 0 ? { message: trimmed } : undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return { message: trimmed };
  }
}

function nextNestedDiagnostic(record: AnyRecord, detail: AnyRecord | null): unknown {
  return (
    record.rootCause ??
    detail?.rootCause ??
    record.error ??
    detail?.error ??
    record.cause ??
    detail?.cause ??
    (detail?.producer !== undefined ? parseProducerDiagnostic(detail.producer) : undefined)
  );
}

function unwrapDeepestDiagnostic(raw: AnyRecord): { readonly source: AnyRecord; readonly detail: AnyRecord | null; readonly hint?: string; readonly location?: AnyRecord } {
  const seen = new Set<object>();
  let current: AnyRecord = raw;
  let currentDetail: AnyRecord | null = asRecord(raw.detail);
  let best: AnyRecord = raw;
  let bestDetail: AnyRecord | null = currentDetail;
  let fallbackHint = nonEmptyString(raw.hint);
  for (let depth = 0; depth < 8; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const currentCode = nonEmptyString(current.code);
    const currentSpecific = currentCode !== undefined && !GENERIC_DIAGNOSTIC_CODES.has(currentCode);
    const bestCode = nonEmptyString(best.code);
    const bestGeneric = bestCode === undefined || GENERIC_DIAGNOSTIC_CODES.has(bestCode);
    const currentHasReason = Boolean(
      nonEmptyString(current.diagnosticMessage) ??
      nonEmptyString(currentDetail?.diagnosticMessage) ??
      nonEmptyString(currentDetail?.reason) ??
      nonEmptyString(current.message) ??
      nonEmptyString(current.reason),
    );
    if (depth > 0 && (currentSpecific || (bestGeneric && currentHasReason))) {
      best = current;
      bestDetail = currentDetail;
    }
    const hint = nonEmptyString(current.hint);
    if (hint) fallbackHint = hint;
    const nestedRaw = nextNestedDiagnostic(current, currentDetail);
    const nested = Array.isArray(nestedRaw)
      ? nestedRaw.find((entry) => asRecord(entry) !== null || nonEmptyString(entry) !== undefined)
      : nestedRaw;
    if (typeof nested === 'string' && nested.trim()) {
      best = { ...best, message: nested.trim() };
      break;
    }
    const nextRec = asRecord(nested);
    if (!nextRec) break;
    current = nextRec;
    currentDetail = asRecord(nextRec.detail);
  }
  return { source: best, detail: bestDetail ?? currentDetail, ...(fallbackHint ? { hint: fallbackHint } : {}) };
}

export function formatPackSourceDiagnostic(
  rawError: unknown,
  projectRoot?: string,
): PreparationDiagnostic | null {
  const record = asRecord(rawError);
  if (!record) {
    const text = nonEmptyString(rawError);
    if (!text) return null;
    return {
      code: 'preparation-failed',
      message: text,
      isPackSource: isPackDiagnosticError(undefined, undefined, text),
      copyText: text,
    };
  }
  const unwrapped = unwrapDeepestDiagnostic(record);
  const source = unwrapped.source;
  const sourceDetail = unwrapped.detail ?? asRecord(record.detail);

  const code =
    nonEmptyString(source.code) ??
    nonEmptyString(sourceDetail?.code) ??
    nonEmptyString(record.code) ??
    'preparation-failed';
  const filePath =
    nonEmptyString(source.filePath) ??
    nonEmptyString(sourceDetail?.filePath) ??
    nonEmptyString(source.file) ??
    nonEmptyString(sourceDetail?.file) ??
    nonEmptyString(source.sourcePath) ??
    nonEmptyString(sourceDetail?.sourcePath);
  const line =
    positiveNumber(source.line) ?? positiveNumber(sourceDetail?.line);
  const column =
    positiveNumber(source.column) ?? positiveNumber(sourceDetail?.column);
  const diagnosticMessage =
    nonEmptyString(source.diagnosticMessage) ??
    nonEmptyString(sourceDetail?.diagnosticMessage) ??
    nonEmptyString(sourceDetail?.reason) ??
    nonEmptyString(source.reason);
  const message =
    nonEmptyString(source.message) ??
    diagnosticMessage ??
    nonEmptyString(source.expected) ??
    nonEmptyString(record.message) ??
    code;
  const hint =
    nonEmptyString(source.hint) ??
    unwrapped.hint ??
    nonEmptyString(record.hint);

  const shortFilePath = filePath ? shortenProjectFilePath(filePath, projectRoot) : undefined;
  const location = shortFilePath
    ? line !== undefined
      ? column !== undefined
        ? `${shortFilePath}:${line}:${column}`
        : `${shortFilePath}:${line}`
      : shortFilePath
    : undefined;
  const isPackSource = Boolean(
    isPackDiagnosticError(undefined, code, `${filePath ?? ''} ${diagnosticMessage ?? ''} ${message}`) ||
      (filePath && line !== undefined),
  );
  const lines = [
    `code: ${code}`,
    ...(location ? [`location: ${location}`] : []),
    ...(diagnosticMessage ? [`diagnostic: ${diagnosticMessage}`] : []),
    ...(message && message !== diagnosticMessage ? [`message: ${message}`] : []),
    ...(hint && hint !== message && hint !== diagnosticMessage ? [`hint: ${hint}`] : []),
  ];
  return {
    code,
    message,
    ...(hint ? { hint } : {}),
    ...(filePath ? { filePath } : {}),
    ...(shortFilePath ? { shortFilePath } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(location ? { location } : {}),
    ...(diagnosticMessage ? { diagnosticMessage } : {}),
    isPackSource,
    copyText: lines.join('\n'),
  };
}

export function extractPreparationDiagnostic(
  snapshot: WorkspaceState | null | undefined,
): PreparationDiagnostic | null {
  const status = asRecord(snapshot?.projectStatus);
  if (!status) return null;
  const projectRoot = snapshot?.project?.root;
  const preparation = asRecord(status.preparation);
  const prepStage = nonEmptyString(preparation?.stage);
  const statusPhase = nonEmptyString(status.phase);

  if (prepStage === 'failed') {
    const prepError = preparation?.error ?? status.error ?? status.failure;
    if (prepError) return formatPackSourceDiagnostic(prepError, projectRoot);
  }
  if (statusPhase === 'failed') {
    const failure = status.error ?? status.failure ?? preparation?.error;
    if (failure) return formatPackSourceDiagnostic(failure, projectRoot);
  }
  return null;
}
