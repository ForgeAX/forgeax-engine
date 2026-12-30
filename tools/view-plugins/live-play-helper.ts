export interface ViewTransportClient {
  readonly transport?: {
    request<T = unknown>(service: string, payload: unknown): Promise<T>;
  };
}

export interface WorkspacePlayTargetSnapshot {
  readonly targetId?: string;
  readonly generation?: number;
}

export interface WorkspacePlaySnapshot {
  readonly phase?: string;
  readonly rhiCapture?: boolean;
  readonly target?: WorkspacePlayTargetSnapshot;
}

export interface WorkspaceStateSnapshot {
  readonly project?: { readonly id?: string } | null;
  readonly play?: WorkspacePlaySnapshot | null;
}

export type StartViewPlayStage = 'starting-play' | 'restarting-play';

export type StartViewPlayOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: unknown };

export type DiagnosticsCaptureOperation = 'profile-capture' | 'rhi-capture';

export interface LiveDiagnosticsStatus {
  readonly playRunning: boolean;
  readonly rhiCapture: boolean;
  readonly source?: 'live-dev' | 'view-play' | 'none';
}

export async function readLiveDiagnosticsStatus(
  client: ViewTransportClient | undefined,
): Promise<LiveDiagnosticsStatus | null> {
  const transport = client?.transport;
  if (!transport?.request) return null;
  try {
    const reply = await callWorkspace(transport, 'engine.diagnostics.status');
    if (!reply.ok || !reply.value) return null;
    const source =
      reply.value.source === 'live-dev' ||
      reply.value.source === 'view-play' ||
      reply.value.source === 'none'
        ? reply.value.source
        : undefined;
    return {
      playRunning: reply.value.playRunning === true,
      rhiCapture: reply.value.rhiCapture === true,
      ...(source === undefined ? {} : { source }),
    };
  } catch {
    return null;
  }
}

export async function withDiagnosticsCaptureLock<T>(
  client: ViewTransportClient | undefined,
  operation: DiagnosticsCaptureOperation,
  task: (lockToken: string | undefined) => Promise<T>,
  onBusy: (error: unknown) => T,
): Promise<T> {
  const transport = client?.transport;
  if (!transport?.request) return task(undefined);
  let token: string | undefined;
  try {
    const acquired = await callWorkspace(transport, 'engine.diagnostics.capture.acquire', {
      operation,
    });
    if (!acquired.ok) {
      const code =
        acquired.error && typeof acquired.error === 'object'
          ? (acquired.error as { code?: unknown }).code
          : undefined;
      if (code === 'capture-busy') return onBusy(acquired.error);
    } else if (typeof acquired.value?.token === 'string') {
      token = acquired.value.token;
    }
  } catch {
    // Older hosts without lock commands still fall back to inner slot locking.
  }
  try {
    return await task(token);
  } finally {
    if (token !== undefined) {
      try {
        await callWorkspace(transport, 'engine.diagnostics.capture.release', { token });
      } catch {
        // TTL lease cleans up automatically if transport disconnects during release.
      }
    }
  }
}

export function unwrapWorkspaceReply(reply: unknown): {
  readonly ok: boolean;
  readonly value?: Record<string, unknown>;
  readonly error?: unknown;
} {
  if (reply && typeof reply === 'object' && 'ok' in reply) {
    const record = reply as { ok?: unknown; value?: unknown; error?: unknown };
    if (record.ok === false) return { ok: false, error: record.error };
    const value =
      record.value && typeof record.value === 'object'
        ? (record.value as Record<string, unknown>)
        : {};
    return { ok: true, value };
  }
  const value = reply && typeof reply === 'object' ? (reply as Record<string, unknown>) : {};
  return { ok: true, value };
}

async function callWorkspace(
  client: NonNullable<ViewTransportClient['transport']>,
  operation: string,
  args: Record<string, unknown> = {},
): Promise<{
  readonly ok: boolean;
  readonly value?: Record<string, unknown>;
  readonly error?: unknown;
}> {
  const reply = await client.request<unknown>('engine.workspace.call', { operation, args });
  return unwrapWorkspaceReply(reply);
}

function readPlayTarget(play: WorkspacePlaySnapshot | null | undefined): {
  readonly targetId: string;
  readonly targetGeneration: number;
} | null {
  const targetId = play?.target?.targetId;
  const targetGeneration = play?.target?.generation;
  if (typeof targetId !== 'string' || typeof targetGeneration !== 'number') return null;
  return { targetId, targetGeneration };
}

type WorkspaceTransport = NonNullable<ViewTransportClient['transport']>;

async function resolveWorkspacePlayContext(
  client: ViewTransportClient | undefined,
): Promise<
  | {
      readonly ok: true;
      readonly transport: WorkspaceTransport;
      readonly projectId: string;
      readonly play: WorkspacePlaySnapshot | null | undefined;
    }
  | { readonly ok: false; readonly error: unknown }
> {
  const transport = client?.transport;
  if (!transport?.request) {
    return {
      ok: false,
      error: {
        code: 'diagnostics-host-unavailable',
        hint: 'Open a project in View before starting Play.',
      },
    };
  }
  const stateReply = await callWorkspace(transport, 'engine.workspace.get');
  if (!stateReply.ok) return { ok: false, error: stateReply.error };
  const state = (stateReply.value ?? {}) as WorkspaceStateSnapshot;
  const projectId = state.project?.id;
  if (typeof projectId !== 'string' || projectId.length === 0) {
    return {
      ok: false,
      error: {
        code: 'diagnostics-project-required',
        hint: 'Open a project in View before starting Play.',
      },
    };
  }
  return { ok: true, transport, projectId, play: state.play };
}

async function prepareExistingPlay(
  transport: WorkspaceTransport,
  current: WorkspacePlaySnapshot | null | undefined,
  rhiCapture: boolean,
  onStage?: (stage: StartViewPlayStage) => void,
): Promise<
  | { readonly kind: 'ready' }
  | { readonly kind: 'start-needed' }
  | { readonly kind: 'failed'; readonly error: unknown }
> {
  if (!current) {
    onStage?.('starting-play');
    return { kind: 'start-needed' };
  }
  const needRestart = current.phase === 'failed' || (rhiCapture && current.rhiCapture !== true);
  if (!needRestart) {
    if (current.phase === 'running') return { kind: 'ready' };
    const existingTarget = readPlayTarget(current);
    if (current.phase === 'starting' && existingTarget !== null) {
      const ready = await callWorkspace(transport, 'engine.play.ready', existingTarget);
      return ready.ok ? { kind: 'ready' } : { kind: 'failed', error: ready.error };
    }
    onStage?.('starting-play');
    return { kind: 'start-needed' };
  }
  onStage?.('restarting-play');
  const existingTarget = readPlayTarget(current);
  if (existingTarget !== null) {
    const stopped = await callWorkspace(transport, 'engine.play.stop', existingTarget);
    if (!stopped.ok) return { kind: 'failed', error: stopped.error };
  }
  return { kind: 'start-needed' };
}

export async function ensureViewPlayReady(
  client: ViewTransportClient | undefined,
  options: {
    readonly rhiCapture?: boolean;
    readonly onStage?: (stage: StartViewPlayStage) => void;
  } = {},
): Promise<StartViewPlayOutcome> {
  const ctx = await resolveWorkspacePlayContext(client);
  if (!ctx.ok) return ctx;
  const rhiCapture = options.rhiCapture === true;
  const prepared = await prepareExistingPlay(ctx.transport, ctx.play, rhiCapture, options.onStage);
  if (prepared.kind === 'ready') return { ok: true };
  if (prepared.kind === 'failed') return { ok: false, error: prepared.error };

  const started = await callWorkspace(ctx.transport, 'engine.play.start', {
    projectId: ctx.projectId,
    ...(rhiCapture ? { rhiCapture: true } : {}),
  });
  if (!started.ok) return { ok: false, error: started.error };
  const nextTarget = readPlayTarget((started.value as WorkspaceStateSnapshot | undefined)?.play);
  if (nextTarget === null) {
    return {
      ok: false,
      error: {
        code: 'engine-workspace-play-unavailable',
        hint: 'Play started without returning a valid target identity.',
      },
    };
  }
  const ready = await callWorkspace(ctx.transport, 'engine.play.ready', nextTarget);
  return ready.ok ? { ok: true } : { ok: false, error: ready.error };
}
