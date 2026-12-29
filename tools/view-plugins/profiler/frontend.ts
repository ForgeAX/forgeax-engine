import type { Context, Plugin } from '@forgeax/engine-plugin';
import type { Dispose } from '@forgeax/view-workspace-core/frontend-contract';
import { buildProfileModel, type ProfileModel, validateProfileCapture } from '@forgeax/engine-profiler';
import { normalizeLiveProfileError } from './live-helpers.ts';

interface ViewTransportClient {
  readonly transport?: {
    request<T = unknown>(service: string, payload: unknown): Promise<T>;
  };
}

export type LiveProfileOutcome =
  | { readonly ok: true; readonly name: string; readonly model: ProfileModel }
  | {
      readonly ok: false;
      readonly code: string;
      readonly hint: string;
      readonly busy?: boolean;
      readonly startCommand?: string;
    };

export default {
 name: 'forgeax.engine.view.profiler',
 inject: ['pageHost', 'panelHost'],
 async apply(ctx: Context) {
  const page = ctx.pageHost;
  const node = document.createElement('section');
  node.dataset.forgeaxDiagnostic = 'profiler';
  node.style.cssText = 'height:100%;min-height:0;overflow:auto';
  const unregister = page.registerType({ typeId: 'profiler', context: 'artifact', titleKey: 'view.pages.profiler', order: 30,
   closable: true, singleton: true, initial: true, openable: true, layout: 'surface', showPanelRail: false, hideWhenInactive: true });
  const unmount = page.mount('profiler', node);
  let dispose: Dispose | undefined;
  let live = true;
  ctx.effect(() => async () => { live = false; await dispose?.(); unmount(); unregister(); });
  const captureLive = async (frameLimit: number): Promise<LiveProfileOutcome> => {
   const client = ctx.get('viewOperationClient', false) as unknown as ViewTransportClient | undefined;
   if (!client?.transport?.request) {
    return {
     ok: false,
     code: 'diagnostics-host-unavailable',
     hint: 'Open a project in View before recording a live CPU profile.',
    };
   }
   try {
    const reply = await client.transport.request<unknown>('engine.workspace.call', {
     operation: 'engine.diagnostics.profile.capture',
     args: { frameLimit, eventLimit: Math.min(20_000, Math.max(4_096, frameLimit * 128)) },
    });
    const unwrapped =
     reply && typeof reply === 'object' && 'ok' in reply
      ? (reply as { ok?: unknown; value?: Record<string, unknown>; error?: unknown })
      : { ok: true, value: reply as Record<string, unknown> };
    if (unwrapped.ok === false) return { ok: false, ...normalizeLiveProfileError(unwrapped.error) };
    const value = unwrapped.value ?? {};
    const validated = validateProfileCapture(value.capture);
    if (!validated.ok) {
     return { ok: false, code: validated.error.code, hint: validated.error.hint };
    }
    const built = buildProfileModel(validated.value);
    if (!built.ok) {
     return { ok: false, code: built.error.code, hint: built.error.hint };
    }
    return {
     ok: true,
     name: typeof value.name === 'string' ? value.name : `live-${frameLimit}f.profile.json`,
     model: built.value,
    };
   } catch (error) {
    return { ok: false, ...normalizeLiveProfileError(error) };
   }
  };
  const mounted = await ctx.panelHost.mountPanelInto({ element: node, panel: 'Profiler', props: {
   readCapture(bytes: string) {
    const capture = JSON.parse(bytes);
    const result = validateProfileCapture(capture);
    return result.ok ? buildProfileModel(result.value) : result;
   },
   captureLive,
  } });
  if (live) dispose = mounted; else await mounted?.();
 },
} satisfies Plugin.Object;
