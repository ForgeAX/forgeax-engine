const BUSY_LIVE_ERROR_CODES = new Set([
  'live-eval-running',
  'capture-busy',
  'run-capture-busy',
]);

export interface NormalizedLiveRhiError {
  readonly code: string;
  readonly hint: string;
  readonly busy: boolean;
  readonly canArmPlayRhi?: boolean;
  readonly playRunning?: boolean;
  readonly startCommand?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function firstString(values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function ensurePnpmExecPrefix(command: string): string {
  const trimmed = command.trim();
  return trimmed.startsWith('forgeax ') ? `pnpm exec ${trimmed}` : trimmed;
}

function formatBusyHint(activeOperation: string | undefined, rawHint: string): string {
  if (activeOperation === 'profile-capture') {
    return 'Live CPU profile capture is currently running; wait for it to finish and retry.';
  }
  if (activeOperation === 'rhi-capture') {
    return 'A live RHI frame capture is already running; wait for it to finish and retry.';
  }
  if (/profile capture is already running/i.test(rawHint)) {
    return 'Another live diagnostic capture is already running; wait for it to finish and retry.';
  }
  return rawHint;
}

export function extractLiveRhiError(error: unknown): NormalizedLiveRhiError {
  const rec = asRecord(error);
  if (!rec) return { code: 'capture-unavailable', hint: String(error), busy: false };
  const detail = asRecord(rec.detail);
  const failure = asRecord(detail?.failure);
  const failureDetail = asRecord(failure?.detail);
  const failurePayload = asRecord(failureDetail?.payload);
  const code = firstString([failureDetail?.code, failure?.code, rec.code]) ?? 'capture-unavailable';
  const rawHint =
    firstString([failure?.hint, rec.hint, rec.message]) ?? 'Live RHI capture failed.';
  const activeOperation = firstString([
    failurePayload?.activeOperation,
    failureDetail?.activeOperation,
    detail?.activeOperation,
    rec.activeOperation,
  ]);
  const busy =
    BUSY_LIVE_ERROR_CODES.has(code) ||
    rec.busy === true ||
    detail?.busy === true ||
    failureDetail?.busy === true ||
    failurePayload?.busy === true;
  if (busy) {
    return {
      code,
      hint: formatBusyHint(activeOperation, rawHint),
      busy: true,
    };
  }
  const rawStartCommand = firstString([
    failurePayload?.startCommand,
    failureDetail?.startCommand,
    detail?.startCommand,
  ]);
  const startCommand = rawStartCommand ? ensurePnpmExecPrefix(rawStartCommand) : undefined;
  const canArmPlayRhi =
    rec.canArmPlayRhi === true ||
    detail?.canArmPlayRhi === true ||
    failureDetail?.canArmPlayRhi === true ||
    failurePayload?.canArmPlayRhi === true;
  const playRunning =
    rec.playRunning === true ||
    detail?.playRunning === true ||
    failureDetail?.playRunning === true ||
    failurePayload?.playRunning === true;
  return {
    code,
    hint: rawHint,
    busy: false,
    ...(canArmPlayRhi ? { canArmPlayRhi: true } : {}),
    ...(playRunning ? { playRunning: true } : {}),
    ...(startCommand === undefined ? {} : { startCommand }),
  };
}
