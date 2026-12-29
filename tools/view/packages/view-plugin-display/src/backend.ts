import type { Context } from '@forgeax/engine-plugin';
import type { DisplayStatusInput, RunBinding, RunObservation } from './status.ts';
import type { ToolCallerIdentity } from '@forgeax/engine-tool-runtime';
export type DisplayCapabilities = { ready: boolean; supportsPage: boolean };
declare module '@forgeax/engine-plugin' { interface EngineContextServices { viewCapabilities: DisplayCapabilities; viewStatus: (caller?: ToolCallerIdentity) => DisplayStatusInput } }
import {
  BACKEND_PLUGIN_ID,
  BACKEND_MODULE,
  VIEW_STATUS_SERVICE,
  VIEW_STATUS_TOPIC,
} from './identity.ts';
import { createDisplayApiTools } from './api.ts';

const viewDisplayBackendPlugin = {
  name: BACKEND_PLUGIN_ID,
  inject: ['viewWorkspaceCore', 'toolApi'],
  provide: ['viewCapabilities', 'viewStatus'],
  async apply(ctx: Context) {
    return installRunObserver(ctx);
  },
};

export default viewDisplayBackendPlugin;

const RUN_INACTIVE_ERROR = 'The bound run is no longer active. Connect again to view the current run.';

function summarizeDisplaySnapshot(
  snapshot: DisplayStatusInput,
  caller?: ToolCallerIdentity,
  includeImage?: boolean,
): DisplayStatusInput {
  if (caller?.kind !== 'cli' || includeImage === true) return snapshot;
  const observation = snapshot.observation;
  const image = observation?.image;
  if (!observation || !image || typeof image.png !== 'string') return snapshot;
  const prefix = 'data:image/png;base64,';
  const rawBase64 = image.png.startsWith(prefix) ? image.png.slice(prefix.length) : image.png;
  const bytes = Math.floor((rawBase64.replace(/=+$/, '').length * 3) / 4);
  const { png: _omittedPng, ...imageMeta } = image;
  return {
    ...snapshot,
    observation: {
      ...observation,
      image: {
        ...imageMeta,
        mediaType: 'image/png',
        bytes,
        omitted: true,
        hint: 'Pass includeImage: true to include base64 PNG bytes.',
      } as RunObservation['image'],
    },
  };
}

/** Observe cached Engine output; this plugin never owns or drives a run. */
async function installRunObserver(ctx: Context) {
  const transport = ctx.get('hostTransport');
  if (!transport || !('register' in transport)) throw new Error('Display backend requires a server transport');
  const api = ctx.get('toolApi');
  if (!api) throw new Error('Display backend requires ToolApi');
  type Session = {
    binding: RunBinding | null;
    snapshot: DisplayStatusInput;
    controller: AbortController;
    timer?: ReturnType<typeof setTimeout>;
  };
  const session: Session = {
    binding: null,
    snapshot: { status: 'idle', binding: null, observation: null },
    controller: new AbortController(),
  };
  let disposed = false;
  const publish = () => transport.publish(VIEW_STATUS_TOPIC, session.snapshot);
  const stopSession = () => {
    session.controller.abort();
    clearTimeout(session.timer);
    session.timer = undefined;
  };
  const observe = async (root: string, signal: AbortSignal) => {
    const owner = api.describe('engine.run.observe', 'engine-workspace').find(record => record.callable)?.owner;
    if (!owner) throw new Error('Engine run observation is unavailable.');
    const terminal = await api.run('engine.run.observe', { root }, {
      sourceId: 'engine-workspace', providerId: owner.providerId, generation: owner.generation, signal,
    }).terminal;
    if (terminal.outcome === 'failed') throw new Error(terminal.failure.hint);
    return terminal.result as RunObservation;
  };
  const accept = (selected: RunBinding, observation: RunObservation) => {
    const matches = observation.status?.runId === selected.runId;
    session.snapshot = matches
      ? { status: observation.status?.phase === 'ready' ? 'running' : observation.status?.phase ?? 'idle', binding: selected, observation }
      : { status: 'unavailable', binding: selected, observation: session.snapshot.observation ?? null, error: RUN_INACTIVE_ERROR };
    return matches;
  };
  const refresh = async () => {
    const selected = session.binding;
    const signal = session.controller.signal;
    if (disposed || !selected || signal.aborted) return;
    let matches = true;
    try {
      const observation = await observe(selected.root, signal);
      if (disposed || signal.aborted || session.binding !== selected) return;
      matches = accept(selected, observation);
    } catch (error) {
      if (!signal.aborted && session.binding === selected) session.snapshot = { status: 'unavailable', binding: selected, observation: session.snapshot.observation ?? null, error: String(error) };
    } finally {
      if (!disposed && !signal.aborted && session.binding === selected) {
        publish();
        if (matches) {
          session.timer = setTimeout(() => void refresh(), 1000);
          session.timer.unref?.();
        }
      }
    }
  };
  const status = (caller?: ToolCallerIdentity, args?: { includeImage?: boolean }) =>
    summarizeDisplaySnapshot(session.snapshot, caller, args?.includeImage);
  const unregister = transport.register(VIEW_STATUS_SERVICE, ({ caller }) => session.snapshot);
  const tools = createDisplayApiTools({ handshake: status, async bind({ root, runId, includeImage }, caller, signal) {
    stopSession();
    const controller = new AbortController();
    session.controller = controller;
    session.binding = root !== null && runId !== undefined ? { root: root.trim(), runId: runId.trim() } : null;
    session.snapshot = { status: root === null ? 'idle' : 'connecting', binding: session.binding, observation: null };
    publish();
    if (root !== null && runId === undefined) {
      const cancel = () => controller.abort();
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      try {
        const observation = await observe(root.trim(), controller.signal);
        if (disposed || controller.signal.aborted || session.controller !== controller) {
          return summarizeDisplaySnapshot(session.snapshot, caller, includeImage);
        }
        const discovered = observation.status?.runId;
        if (!discovered) session.snapshot = { status: 'idle', binding: null, observation: null };
        else {
          session.binding = { root: root.trim(), runId: discovered };
          accept(session.binding, observation);
          session.timer = setTimeout(() => void refresh(), 1000);
          session.timer.unref?.();
        }
      } catch (error) {
        if (!controller.signal.aborted && session.controller === controller) session.snapshot = { status: 'unavailable', binding: null, observation: null, error: String(error) };
      } finally {
        signal?.removeEventListener('abort', cancel);
        if (controller.signal.aborted && session.controller === controller) session.snapshot = { status: 'idle', binding: null, observation: null };
      }
      if (!disposed && session.controller === controller) publish();
      return summarizeDisplaySnapshot(session.snapshot, caller, includeImage);
    }
    void refresh();
    return summarizeDisplaySnapshot(session.snapshot, caller, includeImage);
  } });
  const provider = api.registerProvider({
    providerId: `view-observer:${ctx.fiber.uid}`, sourceId: 'view-backend', realm: 'host',
    module: BACKEND_MODULE, tools,
  });
  ctx.provide('viewStatus', status);
  ctx.provide('viewCapabilities', { ready: true, supportsPage: false });
  ctx.effect(() => async () => {
    disposed = true;
    stopSession();
    unregister();
    await provider.revoke('View observer disposed');
  });
}
