import type { Context, Plugin } from '@forgeax/engine-plugin';
import type { Dispose } from '@forgeax/view-workspace-core/frontend-contract';
import type { LiveRhiCaptureOutcome } from '../../../apps/rhi-debug-viewer/src/App';
import {
  ensureViewPlayReady,
  type LiveDiagnosticsStatus,
  readLiveDiagnosticsStatus,
  unwrapWorkspaceReply,
  type ViewTransportClient,
  withDiagnosticsCaptureLock,
} from '../live-play-helper.ts';
import { extractLiveRhiError } from './live-error.ts';

function normalizeLiveRhiReply(reply: unknown): LiveRhiCaptureOutcome {
 const unwrapped = unwrapWorkspaceReply(reply);
 if (!unwrapped.ok) return { ok: false, ...extractLiveRhiError(unwrapped.error) };
 const value = unwrapped.value ?? {};
 if (typeof value.url === 'string') {
  const source =
   value.source === 'view-play' || value.source === 'live-dev' ? value.source : undefined;
  return {
   ok: true,
   url: value.url,
   name: typeof value.name === 'string' ? value.name : 'live-frame.rhitape',
   ...(typeof value.bytes === 'number' ? { bytes: value.bytes } : {}),
   ...(typeof value.frameId === 'number' ? { frameId: value.frameId } : {}),
   ...(source === undefined ? {} : { source }),
  };
 }
 return { ok: false, code: 'capture-artifact-invalid', hint: 'Live RHI capture returned no tape URL.' };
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
  const getClient = () =>
   ctx.get('viewOperationClient', false) as unknown as ViewTransportClient | undefined;
  const readStatus = async (): Promise<LiveDiagnosticsStatus | null> =>
   readLiveDiagnosticsStatus(getClient());
  const runCaptureRequest = async (lockToken?: string): Promise<LiveRhiCaptureOutcome> => {
   const client = getClient();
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
     args: lockToken === undefined ? {} : { lockToken },
    });
    return normalizeLiveRhiReply(reply);
   } catch (error) {
    return { ok: false, ...extractLiveRhiError(error) };
   }
  };
  const onLiveCapture = () => runCaptureRequest();
  const onArmPlayRhiAndCapture = async (
   onStage?: (stage: 'starting-play' | 'restarting-play' | 'capturing') => void,
  ): Promise<LiveRhiCaptureOutcome> => {
   const client = getClient();
   return withDiagnosticsCaptureLock(
    client,
    'rhi-capture',
    async (lockToken) => {
     try {
      const started = await ensureViewPlayReady(client, { rhiCapture: true, onStage });
      if (!started.ok) return { ok: false, ...extractLiveRhiError(started.error) };
      onStage?.('capturing');
      return await runCaptureRequest(lockToken);
     } catch (error) {
      return { ok: false, ...extractLiveRhiError(error) };
     }
    },
    (error) => ({ ok: false, ...extractLiveRhiError(error) }),
   );
  };
  const mounted = await ctx.panelHost.mountPanelInto({
   element: node,
   panel: 'RhiDebug',
   props: { onLiveCapture, onArmPlayRhiAndCapture, readStatus },
  });
  if (live) dispose = mounted; else await mounted?.();
 },
} satisfies Plugin.Object;
