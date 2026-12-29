import type { Context, Plugin } from '@forgeax/engine-plugin';
import type { Dispose } from '@forgeax/view-workspace-core/frontend-contract';
import type { LiveRhiCaptureOutcome } from '../../../apps/rhi-debug-viewer/src/App';
import { extractLiveRhiError } from './live-error.ts';

interface ViewTransportClient {
  readonly transport?: {
    request<T = unknown>(service: string, payload: unknown): Promise<T>;
  };
}

/** Domain operations remain in the existing RHI viewer and RHI Debug packages. */
export default {
 name: 'forgeax.engine.view.rhi-debug',
 inject: ['pageHost', 'panelHost'],
 async apply(ctx: Context) {
  const page = ctx.pageHost;
  const node = document.createElement('section');
  node.dataset.forgeaxDiagnostic = 'rhi-debug';
  node.style.cssText = 'height:100%;min-height:0;overflow:hidden';
  const unregister = page.registerType({ typeId: 'rhi-debug', context: 'artifact', titleKey: 'view.pages.rhiDebug', order: 40,
   closable: true, singleton: true, initial: true, openable: true, layout: 'surface', showPanelRail: false, hideWhenInactive: true });
  const unmount = page.mount('rhi-debug', node);
  let dispose: Dispose | undefined;
  let live = true;
  ctx.effect(() => async () => { live = false; await dispose?.(); unmount(); unregister(); });
  const onLiveCapture = async (): Promise<LiveRhiCaptureOutcome> => {
   const client = ctx.get('viewOperationClient', false) as unknown as ViewTransportClient | undefined;
   if (!client?.transport?.request) {
    return {
     ok: false,
     code: 'diagnostics-host-unavailable',
     hint: 'Open a project in View before capturing a live RHI frame.',
    };
   }
   try {
    const reply = await client.transport.request<unknown>('engine.workspace.call', {
     operation: 'engine.diagnostics.rhi.capture',
     args: {},
    });
    if (reply && typeof reply === 'object' && 'ok' in reply) {
     const res = reply as { ok?: unknown; value?: Record<string, unknown>; error?: unknown };
     if (res.ok === false) return { ok: false, ...extractLiveRhiError(res.error) };
     const value = res.value ?? {};
     if (typeof value.url === 'string') {
      return {
       ok: true,
       url: value.url,
       name: typeof value.name === 'string' ? value.name : 'live-frame.rhitape',
       ...(typeof value.bytes === 'number' ? { bytes: value.bytes } : {}),
       ...(typeof value.frameId === 'number' ? { frameId: value.frameId } : {}),
      };
     }
    }
    if (reply && typeof reply === 'object' && typeof (reply as Record<string, unknown>).url === 'string') {
     const value = reply as Record<string, unknown>;
     return {
      ok: true,
      url: value.url as string,
      name: typeof value.name === 'string' ? value.name : 'live-frame.rhitape',
      ...(typeof value.bytes === 'number' ? { bytes: value.bytes } : {}),
      ...(typeof value.frameId === 'number' ? { frameId: value.frameId } : {}),
     };
    }
    return { ok: false, code: 'capture-artifact-invalid', hint: 'Live RHI capture returned no tape URL.' };
   } catch (error) {
    return { ok: false, ...extractLiveRhiError(error) };
   }
  };
  const mounted = await ctx.panelHost.mountPanelInto({
   element: node,
   panel: 'RhiDebug',
   props: { onLiveCapture },
  });
  if (live) dispose = mounted; else await mounted?.();
 },
} satisfies Plugin.Object;
