import type { FrontendPlatform } from '@forgeax/engine-devkit/host/platform';
import type { Plugin } from '@forgeax/engine-plugin';
import type { HostTransportClient } from '@forgeax/engine-devkit/host/transport';
import type { FrontendConfig, ViewFrontendRole } from './frontend-contract.ts';
import type { ViewWorkspaceClient } from './client.ts';
export type CoreFrontendConfig = FrontendConfig & { role?: ViewFrontendRole; platform?: FrontendPlatform; window?: Window & typeof globalThis; workspace?: { endpoint?: string; token: string; clientId: string; frontendTicket?: string } };
declare module '@forgeax/engine-plugin' { interface EngineContextServices { viewOperationClient?: ViewWorkspaceClient; } }
import { createHostWebSocketClient } from '@forgeax/engine-devkit/host/transport';
import { createViewWorkspaceClient, workspaceBrowserEndpoint } from './client.ts';
import { createProjectSession } from './project-session.ts';
import { logResourceOpen, observeWorkspaceOpenRequests } from './resource-open.ts';
import { initViewTraceFromEnvironment, wrapViewWorkspaceClient } from './view-trace.ts';
import { attachPresentationResponder } from './presentation.ts';
import { workspaceError, VIEW_PACK_REVEAL_SINGLE_TOPIC, VIEW_PACK_REVEAL_ACK_SERVICE } from './contract.ts';
import { createContentBrowserDetailTabs } from './content-browser-detail-tabs.ts';
import type { createProjectDocumentFrameOwner } from './preview-surface.ts';
declare module '@forgeax/engine-plugin' { interface EngineContextServices { viewProjectDocumentFrameOwner: ReturnType<typeof createProjectDocumentFrameOwner>; } }

export const viewWorkspaceCoreFrontendPlugin: Plugin.Object<CoreFrontendConfig> = {
  name: 'forgeax.view.service.workspace-client.frontend',
  provide: ['viewOperationClient', 'contentBrowserDetailTabs'],
  async apply(ctx, config = {}) {
    ctx.provide('contentBrowserDetailTabs', createContentBrowserDetailTabs());
    ctx.effect(initViewTraceFromEnvironment);
    const lifetime = new AbortController();
    // Cordis emits removal before waiting for an asynchronous apply to settle.
    // Cancel pending I/O then, so ordinary effect cleanup can finish.
    ctx.on('internal/plugin', fiber => {
      if (fiber === ctx.fiber && fiber.uid === null) lifetime.abort();
    });
    ctx.effect(() => () => lifetime.abort());
    const pageHost = config.pageHost ?? ctx.get?.('pageHost', false);
    const workspace = config.workspace;
    const window = config.window ?? globalThis;
    const configuredTransport = ctx.get?.('hostTransport', false);
    let transport: HostTransportClient | undefined = configuredTransport && 'request' in configuredTransport ? configuredTransport : undefined;
    // The frontend Host already owns the page's trusted socket. Reuse it so
    // workspace commands and page status subscriptions have one caller identity.
    if (workspace?.endpoint && !transport) {
      const url = workspaceBrowserEndpoint(workspace.endpoint, workspace.token, window.location?.href, 'frontend', workspace.frontendTicket);
      let socket!: WebSocket;
      let ownedTransport: HostTransportClient | undefined;
      let disposed = false;
      ctx.effect(() => {
        socket = new window.WebSocket(url);
        const close = () => {
          disposed = true;
          if (ownedTransport) ownedTransport.close('View workspace client disposed');
          else socket.close(1000, 'View workspace client disposed');
        };
        lifetime.signal.addEventListener('abort', close, { once: true });
        return () => { lifetime.signal.removeEventListener('abort', close); close(); };
      });
      try { ownedTransport = await createHostWebSocketClient(socket); }
      catch (error) { if (lifetime.signal.aborted) return; throw error; }
      if (disposed) { ownedTransport.close('View workspace client disposed'); return; }
      transport = ownedTransport;
    }
    const rawClient =
      transport && workspace?.clientId && workspace?.token
        ? createViewWorkspaceClient({
            transport,
            clientId: workspace.clientId,
            token: workspace.token,
          })
        : undefined;
    const client = wrapViewWorkspaceClient(rawClient);
    if (lifetime.signal.aborted) return;
    const role = config.role ?? 'shell';
    if (rawClient && (config.window ?? globalThis).location && role === 'shell') {
      const session = createProjectSession(rawClient, { role, window: config.window ?? globalThis });
      rawClient.projectSession = session;
      const dispose = () => session.dispose();
      lifetime.signal.addEventListener('abort', dispose, { once: true });
      ctx.effect(() => () => { lifetime.signal.removeEventListener('abort', dispose); dispose(); });
      // A headed document must finish exact-target recovery before its
      // plugins can construct an App. The View entry has no Engine workspace
      // surface, so let its Shell activate while a cold project opens.
      if (new URL(window.location.href).searchParams.has('forgeaxWorkspaceTarget'))
        await session.ready;
    }
    if (lifetime.signal.aborted) return;
    ctx.provide('viewOperationClient', client);
    if (transport) {
      const dispose = attachPresentationResponder(transport, async (operation, args, signal) => {
        if (operation === 'presentation.document.release') {
          const frameOwner = ctx.get?.('viewProjectDocumentFrameOwner', false);
          if (frameOwner) await frameOwner.release();
          operation = 'presentation.get';
        }
        if (!pageHost?.callPresentation) throw workspaceError('view-presentation-unavailable', 'an installed native presentation owner', 'Mount the View Shell before querying its presentation.');
        return pageHost.callPresentation(operation, args, signal);
      });
      ctx.effect(() => dispose);
      if (role === 'shell') {
        const doc = config.document ?? window.document;
        const unsubscribeSingleReveal = transport.subscribe<{
          requestId: string; projectId: string; sourcePath: string; revision: string; guid: string;
        }>(VIEW_PACK_REVEAL_SINGLE_TOPIC, async intent => {
          const ack = (shown: boolean, reason?: string) =>
            transport.request(VIEW_PACK_REVEAL_ACK_SERVICE, {
              requestId: intent.requestId,
              projectId: intent.projectId,
              sourcePath: intent.sourcePath,
              revision: intent.revision,
              shown,
              ...(reason ? { reason } : {}),
            }).catch(() => {});
          if (!doc || lifetime.signal.aborted) { await ack(false, 'pack-card-not-visible'); return; }
          const nextFrame = () => new Promise<void>(resolve => {
            if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(() => resolve());
            else setTimeout(resolve, 16);
          });
          try {
            let clicked = false;
            for (let attempt = 0; attempt < 25 && !lifetime.signal.aborted; attempt++) {
              await nextFrame();
              const panel = doc.querySelector<HTMLElement>('[data-testid="panel-content-browser"]');
              const card = [...(panel?.querySelectorAll<HTMLElement>('[data-cb-guid]') ?? [])]
                .find(element => element.dataset.cbGuid === intent.guid);
              if (card) {
                card.scrollIntoView({ block: 'nearest' });
                if (!clicked && card.getAttribute('aria-selected') !== 'true') {
                  clicked = true;
                  card.click();
                }
              }
              await nextFrame();
              const panelRect = panel?.getBoundingClientRect();
              const cardRect = card?.getBoundingClientRect();
              const shown = !lifetime.signal.aborted
                && card?.getAttribute('aria-selected') === 'true'
                && doc.documentElement.dataset.forgeaxViewActivePage === 'scene'
                && !!panelRect && !!cardRect
                && panelRect.width > 0 && panelRect.height > 0
                && cardRect.width > 0 && cardRect.height > 0
                && cardRect.bottom > panelRect.top && cardRect.top < panelRect.bottom
                && cardRect.right > panelRect.left && cardRect.left < panelRect.right;
              if (shown) { await ack(true); return; }
            }
            await ack(false, 'pack-card-not-visible');
          } catch {
            await ack(false, 'pack-card-not-visible');
          }
        });
        ctx.effect(() => unsubscribeSingleReveal);
      }
      if (role === 'shell' && rawClient && window.location && !new URL(window.location.href).searchParams.has('forgeaxWorkspaceTarget')) {
        const present = (event?: PointerEvent) => {
          if (event?.isTrusted === false || lifetime.signal.aborted
            || (config.document ?? window.document)?.visibilityState === 'hidden') return;
          void rawClient.presentProject({ signal: lifetime.signal }).catch(error => {
            if (!lifetime.signal.aborted) console.error('View project presentation failed', error);
          });
        };
        window.addEventListener('pointerdown', present, true);
        ctx.effect(() => () => window.removeEventListener('pointerdown', present, true));
        present();
      }
    }
    if (role === 'shell') {
      if (pageHost?.openResource && client) {
        logResourceOpen('open-request-observer-wired', {});
        const stop = observeWorkspaceOpenRequests(client, (request) => pageHost.openResource(request));
        ctx.effect(() => stop);
      } else {
        logResourceOpen('open-request-observer-skipped', {
          hasPageHost: Boolean(pageHost),
          hasOpenResource: Boolean(pageHost?.openResource),
          hasClient: Boolean(client),
        }, { level: 'warn' });
      }
    }
  },
};

export default viewWorkspaceCoreFrontendPlugin;
