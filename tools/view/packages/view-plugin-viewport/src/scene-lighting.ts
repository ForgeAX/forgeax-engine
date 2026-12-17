import type { ScenePreviewLightingState, ScenePreviewLightingUpdate } from '@forgeax/engine/app/workspace';
import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import { VIEW_WORKSPACE_TAB_ID, type WorkspaceState } from '@forgeax/view-workspace-core/contract';
import { subscribeLocale } from './i18n/index.ts';

export function mountSceneLighting({ document, toolbar, client }: {
  document: Document;
  toolbar: HTMLElement;
  client: ViewWorkspaceClient;
}) {
  const container = document.createElement('div');
  container.style.marginInlineStart = 'auto';
  container.style.order = '1';
  let controller: AbortController | undefined;
  let key = '';
  let target: { targetId: string; targetGeneration: number } | undefined;
  let lighting: ScenePreviewLightingState | undefined;
  let assets: WorkspaceState['assets'];
  let error = '';
  let sending = false;
  let queued: ScenePreviewLightingUpdate | undefined;
  let draft: ScenePreviewLightingUpdate | undefined;
  let mount: ReturnType<typeof import('./scene-lighting-panel.tsx')['mountLightingPanel']> | undefined;

  function render() {
    if (!lighting) container.remove();
    else if (container.parentNode !== toolbar) toolbar.append(container);
    mount?.render({ key, lighting, draft, assets, error, update });
  }

  async function update(changes: ScenePreviewLightingUpdate) {
    if (!target || !controller || !lighting) return;
    queued = { ...(changes.reset ? {} : queued), ...changes };
    draft = changes.reset ? undefined : { ...draft, ...changes };
    render();
    if (sending) return;
    const address = target;
    const { signal } = controller;
    sending = true;
    try {
      while (queued && lighting && !signal.aborted) {
        const changes = queued;
        queued = undefined;
        const result = await client.call<ScenePreviewLightingState>(
          'preview.lighting.set', { ...address, lighting: changes }, { signal },
        );
        if (signal.aborted) return;
        lighting = result.available ? result : undefined;
        error = '';
      }
    } catch (cause) {
      if (!signal.aborted) {
        queued = undefined;
        error = cause instanceof Error ? cause.message : String(cause);
      }
    } finally {
      if (!signal.aborted) {
        sending = false;
        draft = undefined;
        render();
      }
    }
  }

  async function read(address: NonNullable<typeof target>, signal: AbortSignal) {
    const options = { signal, reportError: false };
    try {
      const capabilities = await client.capabilities(options);
      if (signal.aborted || !capabilities || typeof capabilities !== 'object'
        || !('operations' in capabilities) || !Array.isArray(capabilities.operations)
        || !capabilities.operations.includes('preview.lighting.get')) return;
      const result = await client.call<ScenePreviewLightingState>('preview.lighting.get', address, options);
      if (signal.aborted || !result.available) return;
      if (!mount) {
        const { mountLightingPanel } = await import('./scene-lighting-panel.tsx');
        if (signal.aborted) return;
        mount = mountLightingPanel(container);
      }
      lighting = result;
      render();
    } catch (cause) {
      if (!signal.aborted && lighting) {
        error = cause instanceof Error ? cause.message : String(cause);
        render();
      }
    }
  }

  const unsubscribeLocale = subscribeLocale(render);
  return {
    sync(state: WorkspaceState | null) {
      const scene = state?.scenePreview;
      const next = (state?.projectStatus?.phase ?? state?.projectPhase) === 'running'
        && state?.targetBinding === 'scene' && state.selectedTabId === VIEW_WORKSPACE_TAB_ID
        && !state.workspaceTargetLost && state.play?.phase !== 'starting' && scene?.asset?.kind === 'scene'
        ? scene.target : undefined;
      const nextKey = next ? `${next.targetId}:${next.generation}` : '';
      const assetsChanged = assets !== state?.assets;
      assets = state?.assets;
      if (nextKey === key) {
        if (assetsChanged) render();
        return;
      }

      key = nextKey;
      controller?.abort();
      controller = new AbortController();
      target = next?.generation === undefined
        ? undefined : { targetId: next.targetId, targetGeneration: next.generation };
      lighting = undefined;
      sending = false;
      queued = undefined;
      draft = undefined;
      error = '';
      render();
      if (target && typeof client.capabilities === 'function') void read(target, controller.signal);
    },
    dispose() {
      controller?.abort();
      unsubscribeLocale();
      mount?.dispose();
      container.remove();
    },
  };
}
