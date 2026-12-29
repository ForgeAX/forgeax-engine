import {
  Context,
  createToolApiPlugin,
  type Fiber,
  inspectPluginFiber,
  type Plugin,
  type PluginFiberInspection,
  startNativePlugin,
} from '@forgeax/engine-plugin';
import {
  createHostAssembly,
  type HostActivationEntry,
  type HostActivationReport,
  type HostAssembly,
  HostAssemblyError,
  type HostErrorSummary,
  type HostRootDescriptor,
  validateHostAssembly,
} from './protocol.js';
import { createHostStartup, type HostStartupOptions, runHostDeadline } from './startup.js';
import {
  HOST_ACTIVATION_REPORT_SERVICE,
  HOST_ASSEMBLY_SERVICE,
  type HostTransportClient,
} from './transport.js';

export type FrontendHostState = HostActivationReport['state'];
export interface FrontendHostStatus {
  readonly state: FrontendHostState;
  readonly revision: string;
  readonly entries?: readonly HostActivationEntry[];
  readonly error?: unknown;
}

export interface FrontendAssemblyState {
  readonly current: HostAssembly;
  readonly status: FrontendHostStatus;
  readonly inspection: readonly PluginFiberInspection[];
  subscribe(listener: (state: FrontendAssemblyState) => void): () => void;
}

export interface FrontendHostOptions
  extends Pick<HostStartupOptions, 'context' | 'startupTimeoutMs' | 'startupPlugins'> {
  readonly cleanupTimeoutMs?: number;
  readonly assembly?: HostAssembly;
  readonly transport?: HostTransportClient;
  readonly resolveRoot?: (root: HostRootDescriptor) => Promise<Plugin>;
  readonly activateRoot?: (
    ctx: Context,
    root: HostRootDescriptor,
    signal: AbortSignal,
    startupTimeoutMs: number | null,
  ) => Promise<{ readonly fiber: Fiber }>;
  readonly reportStatus?: (status: FrontendHostStatus) => void | Promise<void>;
  readonly autoActivate?: boolean;
}

export interface FrontendHost {
  readonly context: Context;
  readonly assembly: FrontendAssemblyState;
  readonly transport?: HostTransportClient;
  readonly status: FrontendHostStatus;
  readonly fiber: Fiber | undefined;
  activate(assembly?: HostAssembly): Promise<void>;
  update(assembly: HostAssembly): Promise<void>;
  dispose(): Promise<void>;
}

function summarizeError(cause: unknown): HostErrorSummary {
  const value = cause as Partial<HostErrorSummary> | null;
  return {
    code: value?.code ?? 'host-root-failed',
    expected: value?.expected ?? 'a native root to become active',
    hint: value?.hint ?? String(cause),
    detail: value?.detail ?? {},
  };
}

export async function createFrontendHost(options: FrontendHostOptions = {}): Promise<FrontendHost> {
  const received =
    options.assembly ??
    (options.transport
      ? await options.transport.request<undefined, HostAssembly>(HOST_ASSEMBLY_SERVICE, undefined)
      : createHostAssembly());
  const checked = validateHostAssembly(received);
  if (!checked.ok) throw checked.error;
  const initial = checked.value;
  const context = options.context ?? new Context();
  const controller = new AbortController();
  const cleanupMs = options.cleanupTimeoutMs ?? 5_000;
  let fiber: Fiber | undefined;
  let activationOwner: Fiber | undefined;
  let current = initial;
  let status: FrontendHostStatus = { state: 'created', revision: current.revision };
  let activated = false;
  let disposed = false;
  let disposal: Promise<void> | undefined;
  let activating: Promise<void> | undefined;
  const listeners = new Set<(value: FrontendAssemblyState) => void>();

  const inspection = (): PluginFiberInspection[] => {
    if (!fiber) return [];
    const result: PluginFiberInspection[] = [];
    for (const runtime of context.registry.values()) {
      for (const child of runtime.fibers) {
        for (let cursor = child; ; cursor = cursor.parent.fiber) {
          if (cursor === context.fiber) {
            result.push(inspectPluginFiber(child));
            break;
          }
          if (cursor === cursor.parent.fiber) break;
        }
      }
    }
    return result;
  };

  const state: FrontendAssemblyState = {
    get current() {
      return current;
    },
    get status() {
      return status;
    },
    get inspection() {
      return inspection();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const notify = () => {
    for (const listener of listeners) {
      try {
        listener(state);
      } catch {
        /* Observers cannot control activation. */
      }
    }
  };

  const cleanup = (work: Promise<unknown>) =>
    runHostDeadline(
      work,
      cleanupMs,
      'host-assembly-cleanup-timeout',
      'native Host contributions to drain',
      'terminate the page or Worker before retrying',
    );

  const assertActiveReport = () => {
    if (disposed || controller.signal.aborted)
      throw controller.signal.reason ?? new Error('frontend report cancelled');
  };

  const report = async (next: FrontendHostStatus) => {
    status = next;
    notify();
    await options.reportStatus?.(next);
    const activeReport = next.state === 'loading' || next.state === 'active';
    if (activeReport) assertActiveReport();
    if (options.transport) {
      await options.transport.request(HOST_ACTIVATION_REPORT_SERVICE, {
        state: next.state,
        revision: next.revision,
        sessionGeneration: current.sessionGeneration,
        ...(next.entries ? { entries: next.entries } : {}),
        ...(next.error ? { error: summarizeError(next.error) } : {}),
      });
    }
    if (activeReport) assertActiveReport();
  };

  const startup = await createHostStartup({
    context,
    ...(options.startupTimeoutMs === undefined
      ? {}
      : { startupTimeoutMs: options.startupTimeoutMs }),
    startupPlugins: [
      {
        name: 'forgeax:frontend-foundation',
        apply(ctx) {
          ctx.provide('hostAssembly', state);
          if (options.transport) ctx.provide('hostTransport', options.transport);
        },
      },
      ...(context.get('toolApi', false) === undefined ? [createToolApiPlugin()] : []),
      ...(options.startupPlugins ?? []),
    ],
  });

  let disconnect: (() => void) | undefined;
  const host: FrontendHost = {
    context,
    assembly: state,
    ...(options.transport ? { transport: options.transport } : {}),
    get status() {
      return status;
    },
    get fiber() {
      return fiber;
    },
    activate(next = current) {
      if (disposed) return Promise.reject(new Error('frontend host disposed'));
      const valid = validateHostAssembly(next);
      if (!valid.ok) return Promise.reject(valid.error);
      if (valid.value.revision !== initial.revision) {
        return Promise.reject(
          new HostAssemblyError(
            'host-assembly-reload-required',
            'a fresh JavaScript environment for a new root session',
            'reload the page or replace the Worker',
            {
              module: valid.value.root?.program ?? '<empty>',
              actual: initial.revision,
              expected: valid.value.revision,
            },
          ),
        );
      }
      if (activating) return activating;
      if (activated) return Promise.resolve();
      current = valid.value;
      const startupTimeoutMs = options.startupTimeoutMs ?? null;
      const runActivation = async () => {
        await report({ state: 'loading', revision: current.revision });
        if (controller.signal.aborted || disposed)
          throw controller.signal.reason ?? new Error('frontend activation cancelled');
        if (current.root) {
          activationOwner = context.plugin({ name: 'forgeax:frontend-root', apply() {} }).ctx.fiber;
          const scope = activationOwner.ctx;
          if (options.activateRoot) {
            fiber = (
              await options.activateRoot(scope, current.root, controller.signal, startupTimeoutMs)
            ).fiber;
          } else {
            if (!options.resolveRoot)
              throw new Error(`no compiled resolver for ${current.root.program}`);
            const plugin = await options.resolveRoot(current.root);
            if (controller.signal.aborted) throw controller.signal.reason;
            const started = await startNativePlugin(
              scope,
              plugin,
              structuredClone(current.root.config),
              { signal: controller.signal, timeoutMs: startupTimeoutMs },
            );
            if (!started.ok) throw started.error;
            fiber = started.value;
          }
        }
        if (controller.signal.aborted || disposed) {
          await cleanup(Promise.resolve(activationOwner?.dispose()));
          throw new Error('frontend activation cancelled');
        }
        activated = true;
        await report({
          state: 'active',
          revision: current.revision,
          entries: inspection().map((item) => ({
            entryId: `${current.sessionGeneration}:${item.uid}`,
            fiberState: item.state,
          })),
        });
      };
      const bounded =
        startupTimeoutMs === null
          ? runActivation()
          : runHostDeadline(
              runActivation,
              startupTimeoutMs,
              'host-assembly-activation-timeout',
              'root resolution and startup before the deadline',
              'repair the plugin or resolver, then start a fresh environment',
            ).catch((error) => {
              if (
                error instanceof HostAssemblyError &&
                error.code === 'host-assembly-activation-timeout'
              )
                controller.abort(error);
              throw error;
            });
      activating = bounded.catch(async (cause) => {
        const failures: unknown[] = [cause];
        try {
          await cleanup(Promise.resolve(activationOwner?.dispose()));
        } catch (error) {
          failures.push(error);
        }
        if (!disposed) {
          status = { state: 'failed', revision: current.revision, error: cause };
          notify();
          void report(status).catch(() => {});
        }
        throw failures.length === 1
          ? cause
          : new AggregateError(failures, 'Host activation and cleanup failed');
      });
      return activating;
    },
    update(next) {
      return host.activate(next);
    },
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      controller.abort();
      disconnect?.();
      disposal = (async () => {
        const failures: unknown[] = [];
        for (const step of [
          () => activationOwner?.dispose(),
          () => startup.dispose(),
          () => (options.context === undefined ? context.fiber.dispose() : undefined),
        ]) {
          try {
            await cleanup(Promise.resolve(step()));
          } catch (cause) {
            failures.push(cause);
          }
        }
        status =
          failures.length > 0
            ? {
                state: 'failed',
                revision: current.revision,
                error: new AggregateError(failures, 'Host cleanup failed'),
              }
            : { state: 'disposed', revision: current.revision };
        notify();
        listeners.clear();
        if (failures.length > 0) throw status.error;
      })();
      return disposal;
    },
  };

  disconnect = options.transport?.onDisconnect((cause) => {
    controller.abort(cause);
    if (!disposed) {
      status = { state: 'failed', revision: current.revision, error: cause };
      notify();
      void host.dispose().catch((error) => {
        status = { state: 'failed', revision: current.revision, error };
        notify();
      });
    }
  });

  const abortOrDispose = async (cause: unknown, message: string): Promise<never> => {
    try {
      await host.dispose();
    } catch (cleanupError) {
      throw new AggregateError([cause, cleanupError], message);
    }
    disconnect?.();
    throw cause;
  };

  if (controller.signal.aborted) {
    await abortOrDispose(controller.signal.reason, 'Host connection and cleanup failed');
  }
  if (options.autoActivate !== false) {
    try {
      await host.activate();
    } catch (cause) {
      await abortOrDispose(cause, 'Host activation and cleanup failed');
    }
  }
  return host;
}
export {
  attachDevCatalogHotReload,
  DEV_CATALOG_PUBLISHED_TOPIC,
  type DevCatalogHotReloadOptions,
} from './catalog-hot-reload.js';
export {
  type WorkspacePlayExtentCanvas,
  type WorkspacePlayExtentOptions,
  type WorkspacePlayFirstFrameOptions,
  waitForWorkspacePlayExtentFrame,
  waitForWorkspacePlayFirstFrame,
} from './play-extent.js';
export { HostAssemblyError };
