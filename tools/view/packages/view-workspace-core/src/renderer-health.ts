import type { WorkspaceState } from './contract.ts';

export const RENDERER_STATUS_PROTOCOL = 'forgeax.view.renderer-status/1';

export type RendererHealthKind = 'device-lost' | 'play-failed';

export type RendererHealthAlert = {
  readonly kind: RendererHealthKind;
  readonly code: string;
  readonly reason: string;
  readonly hint?: string;
  readonly targetId?: string;
  readonly details?: string;
  readonly occurredAt: number;
};

type ErrorLikeRecord = Record<string, unknown>;

function asRecord(value: unknown): ErrorLikeRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ErrorLikeRecord)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

const GENERIC_PLAY_WRAPPER_CODES = new Set([
  'engine-workspace-browser-failure',
  'view-workspace-provider-failed',
  'tool-domain-failed',
  'produce-failed',
  'native-cook-failed',
  'play-failed',
]);

const PLUGIN_WRAPPER_CODES = new Set([
  'plugin-module-invalid',
  'plugin-startup-failed',
  'plugin-effect-failed',
]);

const PLAY_STACK_LOCATION_RE = /(?:https?:\/\/[^/\s)]+\/|file:\/\/[^\s)]*?\/)?((?:assets|src|packages|tools)\/[^\s()?:]+)(?:\?[^:\s)]*)?(:(\d+:\d+))/;

function extractPlaySourceLocation(record: ErrorLikeRecord | null, allowStackFallback: boolean): string | undefined {
  if (!record) return undefined;
  const detail = asRecord(record.detail);
  const filePath = nonEmptyString(detail?.filePath) ?? nonEmptyString(record.filePath);
  const line = typeof detail?.line === 'number' && detail.line > 0 ? Math.trunc(detail.line) : undefined;
  const col = typeof detail?.column === 'number' && detail.column > 0 ? Math.trunc(detail.column) : undefined;
  if (filePath && line !== undefined) return col !== undefined ? `${filePath}:${line}:${col}` : `${filePath}:${line}`;
  if (!allowStackFallback) return undefined;
  const stack = nonEmptyString(record.stack) ?? nonEmptyString(detail?.stack);
  if (!stack) return undefined;
  for (const rawLine of stack.split('\n').slice(1)) {
    const match = PLAY_STACK_LOCATION_RE.exec(rawLine);
    if (match?.[1] && match[2] && !match[1].startsWith('@vite/')) return `${match[1]}${match[2]}`;
  }
  return undefined;
}

function isWrapperCode(code: string | undefined): boolean {
  return code !== undefined && (GENERIC_PLAY_WRAPPER_CODES.has(code) || PLUGIN_WRAPPER_CODES.has(code));
}

function hasActionableReason(record: ErrorLikeRecord): boolean {
  const detail = asRecord(record.detail);
  return Boolean(
    nonEmptyString(detail?.reason) ??
    nonEmptyString(record.reason) ??
    nonEmptyString(record.message) ??
    nonEmptyString(record.hint),
  );
}

function isBetterErrorCandidate(best: ErrorLikeRecord, candidate: ErrorLikeRecord): boolean {
  const code = nonEmptyString(candidate.code);
  const bestCode = nonEmptyString(best.code);
  const bestIsConcreteLeaf = bestCode === undefined && Boolean(nonEmptyString(best.message));
  const candidateSpecific = code !== undefined && !isWrapperCode(code);
  if (candidateSpecific) return true;
  if (bestIsConcreteLeaf) return false;
  if (code !== undefined && PLUGIN_WRAPPER_CODES.has(code) && (bestCode === undefined || GENERIC_PLAY_WRAPPER_CODES.has(bestCode))) {
    return true;
  }
  const bestWrapper = bestCode === undefined || isWrapperCode(bestCode);
  if (!bestWrapper) return false;
  if (!hasActionableReason(candidate)) return false;
  // Prefer a concrete leaf error message (no wrapper code) over a wrapper stub.
  if (code === undefined && nonEmptyString(candidate.message)) return true;
  return !nonEmptyString(best.message) || !isWrapperCode(code);
}

function nestedErrorCandidates(current: ErrorLikeRecord): ErrorLikeRecord[] {
  const detail = asRecord(current.detail);
  const raw = [
    current.rootCause,
    detail?.rootCause,
    current.error,
    detail?.error,
    current.failure,
    detail?.failure,
    detail?.cause,
    current.cause,
    current.payload,
    detail?.payload,
  ];
  const out: ErrorLikeRecord[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec) out.push(rec);
  }
  return out;
}

function collectErrorChain(input: unknown): ErrorLikeRecord[] {
  const root = asRecord(input);
  if (!root) return [];
  const chain: ErrorLikeRecord[] = [];
  const seen = new Set<object>();
  const walk = (node: ErrorLikeRecord, depth: number) => {
    if (depth > 8 || seen.has(node)) return;
    seen.add(node);
    chain.push(node);
    for (const child of nestedErrorCandidates(node)) {
      walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return chain;
}

function unwrapErrorRecord(input: unknown): ErrorLikeRecord | null {
  const chain = collectErrorChain(input);
  if (chain.length === 0) return null;
  let best = chain[0] as ErrorLikeRecord;
  for (let i = 1; i < chain.length; i += 1) {
    const candidate = chain[i] as ErrorLikeRecord;
    if (isBetterErrorCandidate(best, candidate)) best = candidate;
  }
  return best;
}

function formatErrorDetails(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  try {
    const json = JSON.stringify(input, null, 2);
    return json && json !== '{}' && json !== '[]' ? json : undefined;
  } catch {
    return undefined;
  }
}

export function isDeviceLostError(input: unknown): boolean {
  if (!input) return false;
  if (typeof input === 'string') {
    return /device[-_ ]?lost|webgpu.*lost|gpu.*device.*lost|kIOGPUCommandBufferCallbackError|mtlcommandbuffererrordomain|context[-_ ]?lost/i.test(
      input,
    );
  }
  const record = asRecord(input);
  if (!record) return isDeviceLostError(String(input));
  const detail = asRecord(record.detail);
  const nested = unwrapErrorRecord(record);
  const combined = [
    nonEmptyString(record.state),
    nonEmptyString(record.code),
    nonEmptyString(record.kind),
    nonEmptyString(record.reason),
    nonEmptyString(record.message),
    nonEmptyString(record.hint),
    nonEmptyString(detail?.code),
    nonEmptyString(detail?.reason),
    nonEmptyString(detail?.message),
    nonEmptyString(nested?.code),
    nonEmptyString(nested?.reason),
    nonEmptyString(nested?.message),
    nonEmptyString(nested?.hint),
    input instanceof Error ? nonEmptyString(input.message) : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  return isDeviceLostError(combined);
}

export function isPlayStartupError(input: unknown): boolean {
  if (!input) return false;
  if (typeof input === 'string') {
    return /plugin-startup-failed|plugin-publication-mismatch|unable to start the game|play[-_ ]?startup[-_ ]?failed|play[-_ ]?failed/i.test(
      input,
    );
  }
  const record = asRecord(input);
  if (!record) return isPlayStartupError(String(input));
  const detail = asRecord(record.detail);
  const nested = unwrapErrorRecord(record);
  const combined = [
    nonEmptyString(record.code),
    nonEmptyString(record.reason),
    nonEmptyString(record.message),
    nonEmptyString(record.hint),
    nonEmptyString(detail?.code),
    nonEmptyString(detail?.reason),
    nonEmptyString(detail?.message),
    nonEmptyString(nested?.code),
    nonEmptyString(nested?.reason),
    nonEmptyString(nested?.message),
    nonEmptyString(nested?.hint),
    input instanceof Error ? nonEmptyString(input.message) : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  return isPlayStartupError(combined);
}

export function formatDeviceLostReason(input: unknown, fallback = 'WebGPU device lost'): string {
  if (typeof input === 'string' && input.trim()) return input.trim();
  const record = asRecord(input);
  if (!record) return fallback;
  const detail = asRecord(record.detail);
  const nested = unwrapErrorRecord(record);
  return (
    nonEmptyString(record.reason) ??
    nonEmptyString(detail?.reason) ??
    nonEmptyString(nested?.reason) ??
    nonEmptyString(record.hint) ??
    nonEmptyString(nested?.hint) ??
    nonEmptyString(record.message) ??
    nonEmptyString(nested?.message) ??
    (input instanceof Error ? nonEmptyString(input.message) : undefined) ??
    fallback
  );
}

function findInnermostPluginWrapper(chain: readonly ErrorLikeRecord[]): ErrorLikeRecord | undefined {
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const item = chain[i] as ErrorLikeRecord;
    if (PLUGIN_WRAPPER_CODES.has(nonEmptyString(item.code) ?? '')) return item;
  }
  return undefined;
}

function selectPlayFailureCode(
  input: unknown,
  record: ErrorLikeRecord | null,
  detail: ErrorLikeRecord | null,
  nested: ErrorLikeRecord | null,
  chain: readonly ErrorLikeRecord[],
): string {
  const pluginWrapper = findInnermostPluginWrapper(chain);
  const specificCodeRecord = chain.find((item) => {
    const c = nonEmptyString(item.code);
    return c !== undefined && !isWrapperCode(c);
  });
  const candidate =
    nonEmptyString(specificCodeRecord?.code) ??
    nonEmptyString(pluginWrapper?.code) ??
    nonEmptyString(nested?.code) ??
    nonEmptyString(record?.code) ??
    nonEmptyString(detail?.code);
  if (candidate) return candidate;
  const text = String(input);
  if (/plugin-publication-mismatch/i.test(text)) return 'plugin-publication-mismatch';
  if (/plugin-startup-failed|unable to start the game/i.test(text)) return 'plugin-startup-failed';
  return 'play-failed';
}

function resolvePlayFailureReason(
  input: unknown,
  record: ErrorLikeRecord | null,
  detail: ErrorLikeRecord | null,
  nested: ErrorLikeRecord | null,
  nestedDetail: ErrorLikeRecord | null,
  fallback: string,
): string {
  const candidates = [
    nestedDetail?.reason,
    nested?.reason,
    nested?.message,
    detail?.reason,
    record?.reason,
    record?.message,
    nested?.expected,
    record?.expected,
    nested?.hint,
    record?.hint,
    typeof input === 'string' ? input : undefined,
    input instanceof Error ? input.message : undefined,
  ];
  for (const candidate of candidates) {
    const text = nonEmptyString(candidate);
    if (text) return text;
  }
  return fallback;
}

function resolvePlayFailureHint(
  record: ErrorLikeRecord | null,
  nested: ErrorLikeRecord | null,
  chain: readonly ErrorLikeRecord[],
  reason: string,
): string | undefined {
  const pluginWrapper = findInnermostPluginWrapper(chain);
  const specificCodeRecord = chain.find((item) => {
    const c = nonEmptyString(item.code);
    return c !== undefined && !isWrapperCode(c);
  });
  const rawHint =
    nonEmptyString(specificCodeRecord?.hint) ??
    nonEmptyString(pluginWrapper?.hint) ??
    nonEmptyString(nested?.hint) ??
    nonEmptyString(record?.hint);
  return rawHint && rawHint !== reason ? rawHint : undefined;
}

function resolvePlayFailureReasonAndHint(
  input: unknown,
  record: ErrorLikeRecord | null,
  detail: ErrorLikeRecord | null,
  nested: ErrorLikeRecord | null,
  nestedDetail: ErrorLikeRecord | null,
  chain: readonly ErrorLikeRecord[],
  fallback: string,
): { readonly reason: string; readonly hint?: string } {
  const rawReason = resolvePlayFailureReason(input, record, detail, nested, nestedDetail, fallback);
  const unwrappedPastWrapper =
    nested !== null &&
    nested !== record &&
    chain.some((item) => item !== nested && isWrapperCode(nonEmptyString(item.code)));
  const location =
    extractPlaySourceLocation(nested, unwrappedPastWrapper) ??
    extractPlaySourceLocation(record, false);
  const reason = location && !rawReason.includes(location) ? `${rawReason} (${location})` : rawReason;
  const hint = resolvePlayFailureHint(record, nested, chain, reason);
  return { reason, ...(hint ? { hint } : {}) };
}

export function formatPlayFailureAlert(
  input: unknown,
  options: { targetId?: string; occurredAt?: number; fallback?: string } = {},
): RendererHealthAlert {
  const fallback = options.fallback ?? 'Play session failed to start';
  if (isDeviceLostError(input)) {
    const details = formatErrorDetails(input);
    return {
      kind: 'device-lost',
      code: 'device-lost',
      reason: formatDeviceLostReason(input),
      ...(options.targetId ? { targetId: options.targetId } : {}),
      ...(details ? { details } : {}),
      occurredAt: options.occurredAt ?? Date.now(),
    };
  }
  const record = asRecord(input);
  const detail = asRecord(record?.detail);
  const nested = unwrapErrorRecord(input);
  const nestedDetail = asRecord(nested?.detail);
  const chain = collectErrorChain(record);
  const code = selectPlayFailureCode(input, record, detail, nested, chain);
  const { reason, hint } = resolvePlayFailureReasonAndHint(
    input,
    record,
    detail,
    nested,
    nestedDetail,
    chain,
    fallback,
  );
  const details = formatErrorDetails(input);
  return {
    kind: 'play-failed',
    code,
    reason,
    ...(hint ? { hint } : {}),
    ...(options.targetId ? { targetId: options.targetId } : {}),
    ...(details ? { details } : {}),
    occurredAt: options.occurredAt ?? Date.now(),
  };
}

export function extractWorkspaceDeviceLost(
  workspace: WorkspaceState | null | undefined,
): RendererHealthAlert | null {
  const playRecord = asRecord(workspace?.play);
  if (playRecord) {
    const playFailure = playRecord.failure ?? playRecord.error ?? playRecord.reason;
    const playPhase = nonEmptyString(playRecord.phase);
    if (isDeviceLostError(playFailure) || (playPhase === 'failed' && isDeviceLostError(playRecord))) {
      const target = asRecord(playRecord.target);
      return {
        kind: 'device-lost',
        code: 'device-lost',
        reason: formatDeviceLostReason(playFailure ?? playRecord),
        ...(nonEmptyString(target?.targetId) ? { targetId: nonEmptyString(target?.targetId) } : {}),
        occurredAt: Date.now(),
      };
    }
  }
  const statusRecord = asRecord(workspace?.projectStatus);
  if (statusRecord) {
    const failure = statusRecord.failure ?? statusRecord.error;
    if (isDeviceLostError(failure)) {
      return {
        kind: 'device-lost',
        code: 'device-lost',
        reason: formatDeviceLostReason(failure),
        ...(nonEmptyString(workspace?.projectTarget?.targetId)
          ? { targetId: nonEmptyString(workspace?.projectTarget?.targetId) }
          : {}),
        occurredAt: Date.now(),
      };
    }
  }
  return null;
}

export function extractWorkspacePlayFailure(
  workspace: WorkspaceState | null | undefined,
): RendererHealthAlert | null {
  const playRecord = asRecord(workspace?.play);
  if (!playRecord) return null;
  const playPhase = nonEmptyString(playRecord.phase);
  const playFailure = playRecord.failure ?? playRecord.error ?? (playPhase === 'failed' ? playRecord.reason : undefined);
  if (playPhase !== 'failed' && (!playFailure || playPhase === 'running')) {
    return null;
  }
  const target = asRecord(playRecord.target);
  const targetId = nonEmptyString(target?.targetId);
  return formatPlayFailureAlert(playFailure ?? playRecord, {
    ...(targetId ? { targetId } : {}),
    fallback: 'Play session failed to start',
  });
}

export function extractWorkspaceViewportHealth(
  workspace: WorkspaceState | null | undefined,
  reported: RendererHealthAlert | null | undefined = currentAlert,
): RendererHealthAlert | null {
  const playRecord = asRecord(workspace?.play);
  const playPhase = nonEmptyString(playRecord?.phase);
  if (reported) {
    if (reported.kind === 'play-failed' && playPhase === 'running') {
      return extractWorkspaceDeviceLost(workspace);
    }
    return reported;
  }
  return extractWorkspaceDeviceLost(workspace) ?? extractWorkspacePlayFailure(workspace);
}

let currentAlert: RendererHealthAlert | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of [...listeners]) listener();
}

export function getRendererHealth(): RendererHealthAlert | null {
  return currentAlert;
}

export function subscribeRendererHealth(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function reportRendererHealth(
  alert: Omit<RendererHealthAlert, 'occurredAt'> & { occurredAt?: number },
): void {
  const next: RendererHealthAlert = {
    kind: alert.kind,
    code: alert.code || (alert.kind === 'play-failed' ? 'play-failed' : 'device-lost'),
    reason: alert.reason || (alert.kind === 'play-failed' ? 'Play session failed to start' : 'WebGPU device lost'),
    ...(alert.hint ? { hint: alert.hint } : {}),
    ...(alert.targetId ? { targetId: alert.targetId } : {}),
    ...(alert.details ? { details: alert.details } : {}),
    occurredAt: alert.occurredAt ?? Date.now(),
  };
  if (
    currentAlert &&
    currentAlert.kind === next.kind &&
    currentAlert.code === next.code &&
    currentAlert.reason === next.reason &&
    currentAlert.hint === next.hint &&
    currentAlert.targetId === next.targetId &&
    currentAlert.details === next.details
  ) {
    return;
  }
  currentAlert = next;
  emit();
}

export function clearRendererHealth(targetId?: string, kind?: RendererHealthKind): void {
  if (!currentAlert) return;
  if (kind && currentAlert.kind !== kind) return;
  if (targetId && currentAlert.targetId && currentAlert.targetId !== targetId) return;
  currentAlert = null;
  emit();
}
