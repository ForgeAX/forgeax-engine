import type { AnalyzeTarget, ModularityMriReport } from '../../../packages/devkit/src/analyze/types.ts';
import type { Context, Plugin } from '@forgeax/engine-plugin';
import type { Dispose } from '@forgeax/view-workspace-core/frontend-contract';
import {
  type MriNormalizedError,
  normalizeMriError,
  validateMriReport,
} from './model.ts';

interface ViewTransportClient {
  readonly transport?: {
    request<T = unknown>(
      service: string,
      payload: unknown,
      options?: { readonly signal?: AbortSignal },
    ): Promise<T>;
  };
}

export type MriReadOutcome =
  | {
      readonly ok: true;
      readonly target: AnalyzeTarget;
      readonly cached: boolean;
      readonly cachedAt?: string;
      readonly report: ModularityMriReport | null;
    }
  | { readonly ok: false; readonly error: MriNormalizedError };

export type MriRunOutcome =
  | {
      readonly ok: true;
      readonly target: AnalyzeTarget;
      readonly cachedAt?: string;
      readonly durationMs?: number;
      readonly report: ModularityMriReport;
    }
  | { readonly ok: false; readonly error: MriNormalizedError };

export interface ModularityMriHost {
  readonly projectRoot: () => string | undefined;
  readonly readCached: (target: AnalyzeTarget, signal?: AbortSignal) => Promise<MriReadOutcome>;
  readonly runAnalysis: (
    target: AnalyzeTarget,
    runtime: boolean,
    signal?: AbortSignal,
  ) => Promise<MriRunOutcome>;
}

function unwrapTransportReply(reply: unknown):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: unknown } {
  if (reply && typeof reply === 'object' && 'ok' in reply) {
    const rec = reply as { ok?: unknown; value?: unknown; error?: unknown };
    if (rec.ok === false) return { ok: false, error: rec.error };
    return {
      ok: true,
      value: rec.value && typeof rec.value === 'object' ? (rec.value as Record<string, unknown>) : {},
    };
  }
  return {
    ok: true,
    value: reply && typeof reply === 'object' ? (reply as Record<string, unknown>) : {},
  };
}

function readProjectRoot(ctx: Context): string | undefined {
  const client = ctx.get('viewOperationClient', false) as
    | { readonly getState?: () => { readonly project?: { readonly root?: string } } }
    | undefined;
  return client?.getState?.()?.project?.root;
}

function createHost(ctx: Context): ModularityMriHost {
  const request = (
    operation: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    const client = ctx.get('viewOperationClient', false) as unknown as ViewTransportClient | undefined;
    if (!client?.transport?.request) {
      return Promise.reject({
        code: 'diagnostics-project-required',
        hint: 'Open a project in View before running modularity analysis.',
      });
    }
    const payload = { operation, args };
    return signal === undefined
      ? client.transport.request<unknown>('engine.workspace.call', payload)
      : client.transport.request<unknown>('engine.workspace.call', payload, { signal });
  };

  return {
    projectRoot: () => readProjectRoot(ctx),
    async readCached(target, signal) {
      const root = readProjectRoot(ctx);
      try {
        const reply = await request('engine.diagnostics.analyze.read', { target }, signal);
        const unwrapped = unwrapTransportReply(reply);
        if (!unwrapped.ok) {
          return { ok: false, error: normalizeMriError(unwrapped.error, target, false, root) };
        }
        const value = unwrapped.value;
        if (value.report == null) {
          return { ok: true, target, cached: false, report: null };
        }
        const validated = validateMriReport(value.report);
        if (!validated.ok) {
          return {
            ok: false,
            error: normalizeMriError({ code: validated.code, hint: validated.hint }, target, false, root),
          };
        }
        return {
          ok: true,
          target,
          cached: value.cached === true,
          ...(typeof value.cachedAt === 'string' ? { cachedAt: value.cachedAt } : {}),
          report: validated.report,
        };
      } catch (error) {
        return { ok: false, error: normalizeMriError(error, target, false, root) };
      }
    },
    async runAnalysis(target, runtime, signal) {
      const root = readProjectRoot(ctx);
      try {
        const reply = await request('engine.diagnostics.analyze.run', { target, runtime }, signal);
        const unwrapped = unwrapTransportReply(reply);
        if (!unwrapped.ok) {
          return { ok: false, error: normalizeMriError(unwrapped.error, target, runtime, root) };
        }
        const value = unwrapped.value;
        const validated = validateMriReport(value.report);
        if (!validated.ok) {
          return {
            ok: false,
            error: normalizeMriError({ code: validated.code, hint: validated.hint }, target, runtime, root),
          };
        }
        return {
          ok: true,
          target,
          ...(typeof value.cachedAt === 'string' ? { cachedAt: value.cachedAt } : {}),
          ...(typeof value.durationMs === 'number' ? { durationMs: value.durationMs } : {}),
          report: validated.report,
        };
      } catch (error) {
        return { ok: false, error: normalizeMriError(error, target, runtime, root) };
      }
    },
  };
}

/** Optional artifact diagnostic tab consuming `forgeax-modularity-mri/1`. */
export default {
  name: 'forgeax.engine.view.modularity-mri',
  inject: ['pageHost', 'panelHost'],
  async apply(ctx: Context) {
    const page = ctx.pageHost;
    const node = document.createElement('section');
    node.dataset.forgeaxDiagnostic = 'modularity-mri';
    node.style.cssText = 'height:100%;min-height:0;overflow:hidden';
    const unregister = page.registerType({
      typeId: 'modularity-mri',
      context: 'artifact',
      titleKey: 'view.pages.modularityMri',
      order: 50,
      closable: true,
      singleton: true,
      initial: true,
      openable: true,
      layout: 'surface',
      showPanelRail: false,
      hideWhenInactive: true,
    });
    const unmount = page.mount('modularity-mri', node);
    const rootEl = document.documentElement;
    let dispose: Dispose | undefined;
    let live = true;
    let mountStarted = false;
    let observer: MutationObserver | undefined;

    const ensureMounted = () => {
      if (!live || mountStarted) return;
      mountStarted = true;
      observer?.disconnect();
      observer = undefined;
      void ctx.panelHost
        .mountPanelInto({
          element: node,
          panel: 'ModularityMri',
          props: { host: createHost(ctx) },
        })
        .then(async (mounted) => {
          if (live) dispose = mounted;
          else await mounted?.();
        });
    };

    ctx.effect(() => async () => {
      live = false;
      observer?.disconnect();
      observer = undefined;
      await dispose?.();
      unmount();
      unregister();
    });

    if (rootEl.dataset.forgeaxViewActivePage === 'modularity-mri') {
      ensureMounted();
      return;
    }
    observer = new MutationObserver(() => {
      if (rootEl.dataset.forgeaxViewActivePage === 'modularity-mri') {
        ensureMounted();
      }
    });
    observer.observe(rootEl, {
      attributes: true,
      attributeFilter: ['data-forgeax-view-active-page'],
    });
  },
} satisfies Plugin.Object;
