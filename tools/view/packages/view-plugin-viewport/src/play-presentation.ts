import type { Context } from '@forgeax/engine-plugin';
import { createBrowserFrame } from '@forgeax/engine-devkit/host/platform';
import { VIEW_WORKSPACE_TAB_ID, type WorkspaceState } from '@forgeax/view-workspace-core/contract';
import { reportWorkspaceCommandError } from '@forgeax/view-workspace-core/command-error';
export type PlayPresentation = { attach: (element: HTMLElement) => () => void };
declare module '@forgeax/engine-plugin' { interface EngineContextServices { viewPlayPresentation: PlayPresentation; } }
import { createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { attachPreviewRenderResizeSync } from '@forgeax/view-workspace-core/render-resize-sync';
import { observePreviewFrameFocus, resolveSameOriginDocumentUrl } from '@forgeax/view-workspace-core/preview-surface';
import {
  clearRendererHealth,
  extractWorkspaceDeviceLost,
  formatDeviceLostReason,
  isDeviceLostError,
  RENDERER_STATUS_PROTOCOL,
  reportRendererHealth,
} from '@forgeax/view-workspace-core/renderer-health';

const PLAY_INPUT_PROTOCOL = 'forgeax.view.play-input/1';

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown };
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/** Browser resources live with the workspace connection, independently of viewport panels. */
export const viewPlayPresentationPlugin = {
  name: 'forgeax.view.service.play-presentation.frontend',
  inject: ['viewOperationClient'],
  provide: ['viewPlayPresentation'],
  apply(ctx: Context, config: { document?: Document } = {}) {
    const document = config.document ?? globalThis.document;
    const platform = ctx.get('frontendPlatform', false);
    const createFrame = platform?.createFrame.bind(platform) ?? ((url: string) => createBrowserFrame(document, url));
    const client = ctx.get('viewOperationClient');
    if (!document?.body) {
      ctx.provide('viewPlayPresentation', { attach: () => () => {} });
      return;
    }
    let frame: HTMLIFrameElement | undefined;
    let releaseSurface: (() => Promise<void>) | undefined;
    let targetId: string | undefined;
    let anchor: HTMLElement | undefined;
    let state: WorkspaceState | null = null;
    let disposed = false;
    let resizeKey = '';
    let releaseResize: (ReturnType<typeof attachPreviewRenderResizeSync>) | undefined;
    let lastWidth = 1280;
    let lastHeight = 720;
    const observedElements = new Set<HTMLElement>();
    const stopResize = () => {
      releaseResize?.();
      releaseResize = undefined;
      resizeKey = '';
    };
    const visibleAnchorRect = (element: HTMLElement | undefined) => {
      if (!element) return undefined;
      const rect = element.getBoundingClientRect();
      let height = rect.height;
      // When the shell's bottom edge drawer (e.g. Content Browser) is pinned
      // open, it renders as a portaled flyout overlapping the bottom of the
      // viewport. Clip Play's box cleanly above the pinned drawer so pinning
      // and dragging its grip resizes Play smoothly without clipping or scale().
      if (typeof document.querySelector === 'function' && rect.width > 0 && height > 0) {
        const pinnedBottom = document.querySelector('.fx-view-shell-bottom .fx-edge-pin--on');
        const flyout = pinnedBottom
          ? document.querySelector<HTMLElement>(
              '.fx-view-shell-bottom > .fx-edge-drawer-portal-host > .fx-edge-drawer-flyout',
            )
          : null;
        if (flyout && typeof flyout.getBoundingClientRect === 'function') {
          const flyoutRect = flyout.getBoundingClientRect();
          if (flyoutRect.height > 0 && flyoutRect.top > rect.top && flyoutRect.top < rect.bottom) {
            height = Math.max(0, Math.round(flyoutRect.top - rect.top));
          }
        }
      }
      return { left: rect.left, top: rect.top, width: rect.width, height };
    };
    const place = () => {
      const rect = visibleAnchorRect(anchor);
      const hasExtent = rect !== undefined && rect.width > 0 && rect.height > 0;
      const visible = state?.targetBinding === 'play' && hasExtent;
      const target = state?.play?.target;
      // Engine queues this request behind its native readiness handshake.
      // Publish placement before capture/pick can begin on the running target.
      const nextResizeKey = visible && target && state?.play?.phase !== 'failed'
        ? `${target.targetId}:${target.generation}` : '';
      if (nextResizeKey !== resizeKey) {
        stopResize();
        resizeKey = nextResizeKey;
        if (resizeKey) {
          releaseResize = attachPreviewRenderResizeSync({
            api: client,
            surface: anchor,
            target,
            measure: () => {
              const current = visibleAnchorRect(anchor);
              if (current && current.width > 0 && current.height > 0) {
                return { width: current.width, height: current.height };
              }
              return anchor ? { width: anchor.clientWidth, height: anchor.clientHeight } : undefined;
            },
          });
        }
      }
      if (!frame) return;
      if (hasExtent) {
        lastWidth = rect.width;
        lastHeight = rect.height;
      }
      const width = hasExtent ? rect.width : lastWidth;
      const height = hasExtent ? rect.height : lastHeight;
      const next = {
        // An unselected Play still owns native startup/cleanup work. CSS
        // visibility:hidden suspends iframe rAF before that work can finish.
        visibility: 'visible',
        opacity: visible ? '1' : '0',
        pointerEvents: visible ? 'auto' : 'none',
        left: `${rect?.left ?? 0}px`,
        top: `${rect?.top ?? 0}px`,
        width: `${width}px`,
        height: `${height}px`,
        transformOrigin: 'top left',
        transform: 'none',
      };
      const style = frame.style;
      const sizeChanged = style.width !== next.width || style.height !== next.height;
      if (
        style.visibility === next.visibility &&
        style.opacity === next.opacity &&
        style.pointerEvents === next.pointerEvents &&
        style.left === next.left &&
        style.top === next.top &&
        !sizeChanged &&
        style.transformOrigin === next.transformOrigin &&
        style.transform === next.transform
      ) return;
      Object.assign(style, next);
      if (visible && sizeChanged) releaseResize?.schedule();
    };
    const refresh = (next: WorkspaceState | null) => {
      if (disposed) return;
      state = next;
      const target = state?.play?.target;
      const workspaceLost = extractWorkspaceDeviceLost(state);
      if (workspaceLost) {
        reportRendererHealth(workspaceLost);
      }
      if (target?.targetId !== targetId) {
        if (targetId) clearRendererHealth(targetId);
        if (frame) frame.style.visibility = 'hidden';
        void Promise.resolve(releaseSurface?.()).catch(error => ctx.logger.error(error));
        releaseSurface = undefined;
        frame = undefined;
        targetId = undefined;
        if (target?.url && (state?.projectPhase === undefined || state.projectPhase === 'running')) {
          targetId = target.targetId;
          const frameUrl = resolveSameOriginDocumentUrl(target.url, document.defaultView);
          const handle = createFrame(frameUrl);
          frame = handle.element;
          frame.title = 'Play';
          frame.dataset.forgeaxScenePlay = targetId;
          Object.assign(frame.style, { position: 'fixed', border: '0', zIndex: '2' });
          if (!frame.isConnected) document.body.append(frame);
          void handle.ready.catch(error => ctx.logger.error(error));
          releaseSurface = ctx.effect(() => () => handle.dispose());
        }
      }
      place();
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined;
    const unobserveAll = () => {
      for (const node of observedElements) observer?.unobserve(node);
      observedElements.clear();
    };
    const observeAnchorChain = (element: HTMLElement) => {
      unobserveAll();
      if (!observer) return;
      let cursor: HTMLElement | null = element;
      let depth = 0;
      while (cursor && depth < 16) {
        observer.observe(cursor);
        observedElements.add(cursor);
        if (cursor === document.body) break;
        cursor = cursor.parentElement ?? null;
        depth += 1;
      }
    };
    const win = document.defaultView;
    const mutationObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(place)
      : undefined;
    const mutationRoot = (typeof document.getElementById === 'function' ? document.getElementById('root') : null) ?? document.body;
    if (mutationObserver && mutationRoot && typeof mutationObserver.observe === 'function') {
      try {
        mutationObserver.observe(mutationRoot, {
          attributes: true,
          childList: true,
          subtree: true,
          attributeFilter: ['style', 'class', 'hidden'],
        });
      } catch {
        // Fake DOM nodes in unit tests may not support MutationObserver.observe.
      }
    }
    const unobserveFrameFocus = observePreviewFrameFocus(document, () => frame);
    let pickController: AbortController | undefined;
    const focusPlaySelection = () => {
      const play = state?.play;
      const entityId = state?.sceneSelection?.primary.entityId;
      if (!client || state?.targetBinding !== 'play' || !play?.target.targetId || play.target.generation === undefined || !entityId) return;
      void client.call('entity.focus', {
        tabId: VIEW_WORKSPACE_TAB_ID,
        targetId: play.target.targetId,
        targetGeneration: play.target.generation,
        entityId,
      }, { reportError: false }).catch(error => reportWorkspaceCommandError(error, { operation: 'entity.focus' }));
    };
    const onPlayMessage = (event: MessageEvent<unknown>) => {
      if (!frame || !frame.contentWindow || event.source !== frame.contentWindow) return;
      try {
        if (frame.src && event.origin !== new URL(frame.src).origin) return;
      } catch {
        return;
      }
      const data = event.data as {
        protocol?: unknown;
        kind?: unknown;
        targetId?: unknown;
        x?: unknown;
        y?: unknown;
        state?: unknown;
        error?: unknown;
      } | null;
      if (!data || typeof data !== 'object') return;
      if (data.protocol === RENDERER_STATUS_PROTOCOL) {
        const statusTargetId = typeof data.targetId === 'string' ? data.targetId : targetId;
        if (data.state === 'device-lost' || isDeviceLostError(data.error)) {
          const detail = {
            code: 'device-lost',
            reason: formatDeviceLostReason(data.error),
            ...(statusTargetId ? { targetId: statusTargetId } : {}),
          };
          reportRendererHealth({ kind: 'device-lost', ...detail });
          win?.dispatchEvent(new win.CustomEvent('forgeax:device-lost', { detail }));
        } else if (data.state === 'ready' && !data.error) {
          clearRendererHealth(statusTargetId);
        }
        return;
      }
      if (data.protocol !== PLAY_INPUT_PROTOCOL) return;
      const play = state?.play;
      if (state?.targetBinding !== 'play' || !play || play.phase !== 'running' || play.target.targetId !== data.targetId || play.target.generation === undefined) return;
      if (data.kind === 'pick' && client && typeof data.x === 'number' && typeof data.y === 'number' && Number.isFinite(data.x) && Number.isFinite(data.y)) {
        pickController?.abort();
        const nextPick = new AbortController();
        pickController = nextPick;
        void client.call('scene.pick', {
          tabId: VIEW_WORKSPACE_TAB_ID,
          targetId: play.target.targetId,
          targetGeneration: play.target.generation,
          x: data.x,
          y: data.y,
        }, { signal: nextPick.signal }).catch(error => {
          if (!nextPick.signal.aborted) reportWorkspaceCommandError(error, { operation: 'scene.pick', signal: nextPick.signal });
        });
      } else if (data.kind === 'focus') {
        focusPlaySelection();
      }
    };
    const onShellKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || isEditableEventTarget(event.target)) return;
      if (String(event.key).toLowerCase() !== 'f') return;
      const control = (state?.preview?.camera as { control?: string } | undefined)?.control;
      if (state?.targetBinding !== 'play' || state.play?.phase !== 'running' || control !== 'observer') return;
      if (!state.sceneSelection?.primary.entityId) return;
      event.preventDefault();
      focusPlaySelection();
    };
    win?.addEventListener('resize', place);
    win?.addEventListener('scroll', place, true);
    win?.addEventListener('message', onPlayMessage);
    win?.addEventListener('keydown', onShellKeyDown);
    const reader = createWorkspaceStateReader(client);
    const unsubscribe = reader.subscribe(() => refresh(reader.getSnapshot()));
    ctx.provide('viewPlayPresentation', {
      attach(element: HTMLElement) {
        stopResize();
        anchor = element;
        observeAnchorChain(element);
        place();
        return () => {
          if (anchor !== element) return;
          stopResize();
          unobserveAll();
          anchor = undefined;
          place();
        };
      },
    });
    ctx.effect(() => async () => {
      disposed = true;
      pickController?.abort();
      stopResize();
      unsubscribe();
      unobserveAll();
      observer?.disconnect();
      mutationObserver?.disconnect();
      win?.removeEventListener('resize', place);
      win?.removeEventListener('scroll', place, true);
      win?.removeEventListener('message', onPlayMessage);
      win?.removeEventListener('keydown', onShellKeyDown);
      unobserveFrameFocus();
      await releaseSurface?.();
    });
  },
};
