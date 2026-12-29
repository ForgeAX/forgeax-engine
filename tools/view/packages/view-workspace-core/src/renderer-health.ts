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

function isBetterErrorCandidate(best: ErrorLikeRecord, candidate: ErrorLikeRecord): boolean {
  const code = nonEmptyString(candidate.code);
  const bestCode = nonEmptyString(best.code);
  const candidateSpecific = code !== undefined && !GENERIC_PLAY_WRAPPER_CODES.has(code);
  if (candidateSpecific) return true;
  const bestGeneric = bestCode === undefined || GENERIC_PLAY_WRAPPER_CODES.has(bestCode);
  if (!bestGeneric) return false;
  const detail = asRecord(candidate.detail);
  return Boolean(
    nonEmptyString(detail?.reason) ??
    nonEmptyString(candidate.reason) ??
    nonEmptyString(candidate.message) ??
    nonEmptyString(candidate.hint),
  );
}

function nextNestedErrorRecord(current: ErrorLikeRecord): ErrorLikeRecord | null {
  const detail = asRecord(current.detail);
  return asRecord(
    current.rootCause ??
      detail?.rootCause ??
      current.error ??
      detail?.error ??
      current.failure ??
      detail?.failure ??
      current.cause ??
      detail?.cause ??
      current.payload ??
      detail?.payload,
  );
}

function unwrapErrorRecord(input: unknown): ErrorLikeRecord | null {
  const record = asRecord(input);
  if (!record) return null;
  const seen = new Set<object>();
  let current = record;
  let best = record;
  for (let depth = 0; depth < 8; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    if (depth > 0 && isBetterErrorCandidate(best, current)) best = current;
    const next = nextNestedErrorRecord(current);
    if (!next) break;
    current = next;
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

export function formatPlayFailureAlert(
  input: unknown,
  options: { targetId?: string; occurredAt?: number; fallback?: string } = {},
): RendererHealthAlert {
  const fallback = options.fallback ?? 'Play session failed to start';
  const deviceLost = isDeviceLostError(input);
  if (deviceLost) {
    return {
      kind: 'device-lost',
      code: 'device-lost',
      reason: formatDeviceLostReason(input),
      ...(options.targetId ? { targetId: options.targetId } : {}),
      ...(formatErrorDetails(input) ? { details: formatErrorDetails(input) } : {}),
      occurredAt: options.occurredAt ?? Date.now(),
    };
  }
  const record = asRecord(input);
  const detail = asRecord(record?.detail);
  const nested = unwrapErrorRecord(input);
  const nestedDetail = asRecord(nested?.detail);
  const code =
    nonEmptyString(nested?.code) ??
    nonEmptyString(record?.code) ??
    nonEmptyString(detail?.code) ??
    (/plugin-publication-mismatch/i.test(String(input))
      ? 'plugin-publication-mismatch'
      : /plugin-startup-failed|unable to start the game/i.test(String(input))
        ? 'plugin-startup-failed'
        : 'play-failed');
  const reason =
    nonEmptyString(nestedDetail?.reason) ??
    nonEmptyString(detail?.reason) ??
    nonEmptyString(nested?.reason) ??
    nonEmptyString(record?.reason) ??
    nonEmptyString(nested?.message) ??
    nonEmptyString(record?.message) ??
    nonEmptyString(nested?.expected) ??
    nonEmptyString(record?.expected) ??
    nonEmptyString(nested?.hint) ??
    nonEmptyString(record?.hint) ??
    (typeof input === 'string' ? nonEmptyString(input) : undefined) ??
    (input instanceof Error ? nonEmptyString(input.message) : undefined) ??
    fallback;
  const rawHint = nonEmptyString(nested?.hint) ?? nonEmptyString(record?.hint);
  const hint = rawHint && rawHint !== reason ? rawHint : undefined;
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
