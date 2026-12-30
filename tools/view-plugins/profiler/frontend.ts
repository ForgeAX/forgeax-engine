import type { Context, Plugin } from '@forgeax/engine-plugin';
import type { Dispose } from '@forgeax/view-workspace-core/frontend-contract';
import { buildProfileModel, type ProfileModel, validateProfileCapture } from '@forgeax/engine-profiler';
import {
  ensureViewPlayReady,
  type LiveDiagnosticsStatus,
  readLiveDiagnosticsStatus,
  unwrapWorkspaceReply,
  type ViewTransportClient,
  withDiagnosticsCaptureLock,
} from '../live-play-helper.ts';
import { normalizeLiveProfileError } from './live-helpers.ts';

export type LiveProfileOutcome =
  | {
      readonly ok: true;
      readonly name: string;
      readonly source?: 'live-dev' | 'view-play';
      readonly model: ProfileModel;
      readonly rawJson: string;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly hint: string;
      readonly busy?: boolean;
      readonly canStartPlay?: boolean;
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
  const getClient = () =>
   ctx.get('viewOperationClient', false) as unknown as ViewTransportClient | undefined;
  const readStatus = async (): Promise<LiveDiagnosticsStatus | null> =>
   readLiveDiagnosticsStatus(getClient());
  const runCaptureRequest = async (frameLimit: number, lockToken?: string): Promise<LiveProfileOutcome> => {
   const client = getClient();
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
     args: {
      frameLimit,
      eventLimit: Math.min(20_000, Math.max(8_192, frameLimit * 256)),
      ...(lockToken === undefined ? {} : { lockToken }),
     },
    });
    const unwrapped = unwrapWorkspaceReply(reply);
    if (!unwrapped.ok) return { ok: false, ...normalizeLiveProfileError(unwrapped.error) };
    const value = unwrapped.value ?? {};
    const validated = validateProfileCapture(value.capture);
    if (!validated.ok) {
     return { ok: false, code: validated.error.code, hint: validated.error.hint };
    }
    const built = buildProfileModel(validated.value);
    if (!built.ok) {
     return { ok: false, code: built.error.code, hint: built.error.hint };
    }
    const source =
     value.source === 'view-play' || value.source === 'live-dev' ? value.source : undefined;
    return {
     ok: true,
     name: typeof value.name === 'string' ? value.name : `live-${frameLimit}f.profile.json`,
     ...(source === undefined ? {} : { source }),
     model: built.value,
     rawJson: JSON.stringify(validated.value, null, 2),
    };
   } catch (error) {
    return { ok: false, ...normalizeLiveProfileError(error) };
   }
  };
  const captureLive = (frameLimit: number) => runCaptureRequest(frameLimit);
  const onStartPlayAndRecord = async (frameLimit: number): Promise<LiveProfileOutcome> => {
   const client = getClient();
   return withDiagnosticsCaptureLock(
    client,
    'profile-capture',
    async (lockToken) => {
     try {
      const started = await ensureViewPlayReady(client);
      if (!started.ok) return { ok: false, ...normalizeLiveProfileError(started.error) };
      return await runCaptureRequest(frameLimit, lockToken);
     } catch (error) {
      return { ok: false, ...normalizeLiveProfileError(error) };
     }
    },
    (error) => ({ ok: false, ...normalizeLiveProfileError(error) }),
   );
  };
  const mounted = await ctx.panelHost.mountPanelInto({ element: node, panel: 'Profiler', props: {
   readCapture(bytes: string) {
    const capture = JSON.parse(bytes);
    const result = validateProfileCapture(capture);
    return result.ok ? buildProfileModel(result.value) : result;
   },
   captureLive,
   onStartPlayAndRecord,
   readStatus,
  } });
  if (live) dispose = mounted; else await mounted?.();
 },
} satisfies Plugin.Object;
