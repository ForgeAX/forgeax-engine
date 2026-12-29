import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import type {
  ViewportOutputInspection,
  ViewportOutputMode,
  WorkspaceState,
} from '@forgeax/view-workspace-core/contract';
import { VIEW_WORKSPACE_TAB_ID } from '@forgeax/view-workspace-core/contract';
import { selectWorkspaceSceneSurfaceTarget } from '@forgeax/view-workspace-core/resource-open';
import {
  clearRendererHealth,
  formatPlayFailureAlert,
  reportRendererHealth,
} from '@forgeax/view-workspace-core/renderer-health';
import { createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { t, subscribeLocale } from './i18n/index.ts';
import { mountSceneLighting } from './scene-lighting.ts';

// Lucide 0.460.0 icon geometry, kept local because the Engine-pinned workspace lockfile cannot be changed by View.
const iconPaths = {
  gamepad2: '<line x1="6" x2="10" y1="11" y2="11"/><line x1="8" x2="8" y1="9" y2="13"/><line x1="15" x2="15.01" y1="12" y2="12"/><line x1="18" x2="18.01" y1="10" y2="10"/><path d="M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258-.007-.05-.011-.1-.017-.151A4 4 0 0 0 17.32 5z"/>',
  'log-out': '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>',
  'monitor-play': '<path d="M10 7.75a.75.75 0 0 1 1.142-.638l3.664 2.249a.75.75 0 0 1 0 1.278l-3.664 2.25a.75.75 0 0 1-1.142-.64z"/><path d="M12 17v4"/><path d="M8 21h8"/><rect x="2" y="3" width="20" height="14" rx="2"/>',
  'mouse-pointer2': '<path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  square: '<rect width="18" height="18" x="3" y="3" rx="2"/>',
  layers: '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"/><path d="M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"/><path d="M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"/>',
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
} as const;
type IconName = keyof typeof iconPaths;
const iconMarkup = (name: IconName) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-${name} fx-icon" aria-hidden="true">${iconPaths[name]}</svg>`;

/** Presentation commands use the same target API as the CLI and object panels. */
export function mountPlayToolbar({ document, element, client }: { document: Document; element: HTMLElement; client: ViewWorkspaceClient }) {
  const toolbar = document.createElement('div');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', t('viewport.execution'));
  toolbar.className = 'fx-toolbar fx-toolbar--viewport';
  const surface = document.createElement('div');
  Object.assign(surface.style, { position: 'relative', flex: '1', minHeight: '0' });
  Object.assign(element.style, { display: 'flex', flexDirection: 'column', height: '100%' });
  element.append(toolbar, surface);
  let state: WorkspaceState | null = null;
  let errorText = '';
  let disposed = false;
  let playRequest: AbortController | undefined;
  let playStage: '' | 'waitingForPage' | 'readingCamera' = '';
  const pending = new Set<string>();
  const buttons: { button: HTMLButtonElement; label: () => string; icon: () => IconName; available: () => boolean; visible: () => boolean }[] = [];
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.style.color = 'var(--fx-color-text-secondary)';
  const args = () => ({ targetId: state!.play!.target.targetId, targetGeneration: state!.play!.target.generation });
  const control = () => state?.targetBinding === 'play' ? (state?.preview?.camera as { control?: string } | undefined)?.control : undefined;
  const running = () => state?.play?.phase === 'running' && state?.targetBinding === 'play';
  const add = (name: string | (() => string), icon: () => IconName, run: (action: string) => unknown, available: () => boolean, visible = available) => {
    const label = typeof name === 'string' ? () => name : name;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'fx-button fx-button--compact fx-button--icon';
    button.setAttribute('data-action', `scene.${label().toLowerCase()}`);
    button.setAttribute('aria-label', label());
    button.title = label();
    button.innerHTML = iconMarkup(icon());
    button.addEventListener('click', async () => {
      const action = label();
      pending.add(action); errorText = ''; render();
      try { await run(action); if (!disposed) state = await client.getState(); }
      catch (error) {
        if (!disposed) {
          if (action === 'Play') {
            errorText = '';
            reportRendererHealth(formatPlayFailureAlert(error, { targetId: state?.play?.target?.targetId }));
          } else {
            errorText = error instanceof Error ? ('hint' in error && typeof error.hint === 'string' ? error.hint : error.message) : String(error);
          }
        }
      }
      finally { pending.delete(action); if (!disposed) render(); }
    });
    buttons.push({ button, label, icon, available, visible }); toolbar.append(button);
  };
  add(() => state?.play || pending.has('Play') ? 'Stop' : 'Play', () => state?.play || pending.has('Play') ? 'square' : 'play', async (action) => {
    if (action === 'Stop') {
      playRequest?.abort();
      clearRendererHealth(state?.play?.target?.targetId, 'play-failed');
      if (state?.play) await client.call('play.stop', args());
      return;
    }
    clearRendererHealth(undefined, 'play-failed');
    const controller = new AbortController();
    const started = performance.now();
    const log = (stage: string) => console.info('[forgeax.play]', JSON.stringify({
      stage, elapsedMs: Math.round(performance.now() - started),
    }));
    playRequest = controller;
    try {
      log('click');
      const options = { signal: controller.signal };
      log('play.start');
      const dpr = Math.max(1, document.defaultView?.devicePixelRatio ?? 1);
      const rect = surface.getBoundingClientRect?.();
      const startWidth = rect && rect.width > 0 ? Math.round(rect.width * dpr) : undefined;
      const startHeight = rect && rect.height > 0 ? Math.round(rect.height * dpr) : undefined;
      const opened = await client.call<WorkspaceState>('play.start', {
        projectId: state!.project!.id,
        ...(startWidth && startHeight ? { width: startWidth, height: startHeight } : {}),
      }, options);
      log('play.start-returned');
      controller.signal.throwIfAborted();
      state = opened;
      playStage = 'waitingForPage';
      render();
      const target = { targetId: opened.play!.target.targetId, targetGeneration: opened.play!.target.generation };
      log('play.ready');
      await client.call('play.ready', target, options);
      log('play.ready-returned');
      controller.signal.throwIfAborted();
      playStage = 'readingCamera';
      render();
      log('camera.get');
      await client.call('camera.get', target, options);
      log('camera.get-returned');
      clearRendererHealth(target.targetId, 'play-failed');
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      playStage = '';
      if (playRequest === controller) playRequest = undefined;
    }
  }, () => {
    if (state?.play || pending.has('Play')) return true;
    if (!state?.project) return false;
    const phase = state.projectStatus?.phase ?? state.projectPhase;
    return phase !== 'preparing' && phase !== 'starting' && phase !== 'failed';
  }, () => true);
  add('Eject', () => 'log-out', () => client.call('target.control', { ...args(), mode: 'observer' }), () => running() && control() !== 'observer');
  add('Possess', () => 'gamepad2', () => client.call('target.control', { ...args(), mode: 'player' }), () => running() && control() === 'observer');
  add('Scene', () => 'mouse-pointer2', () => client.call('target.select', { targetId: state!.scenePreview!.target.targetId }), () => !!state?.scenePreview && state?.targetBinding === 'play');
  add('Game', () => 'monitor-play', async () => {
    await client.call('target.select', { targetId: state!.play!.target.targetId });
    await client.call('camera.get', args());
  }, () => !!state?.play && state?.targetBinding !== 'play');

  const outputGroups: readonly {
    readonly groupKey: string;
    readonly items: readonly { readonly mode: ViewportOutputMode; readonly labelKey: string }[];
  }[] = [
    {
      groupKey: 'viewport.outputGroupLighting',
      items: [
        { mode: 'lit', labelKey: 'viewport.outputLit' },
        { mode: 'lighting-only', labelKey: 'viewport.outputLightingOnly' },
      ],
    },
    {
      groupKey: 'viewport.outputGroupBuffers',
      items: [
        { mode: 'overview', labelKey: 'viewport.outputOverview' },
        { mode: 'base-color', labelKey: 'viewport.outputBaseColor' },
        { mode: 'world-normal', labelKey: 'viewport.outputWorldNormal' },
        { mode: 'geometric-normal', labelKey: 'viewport.outputGeometricNormal' },
        { mode: 'metallic', labelKey: 'viewport.outputMetallic' },
        { mode: 'roughness', labelKey: 'viewport.outputRoughness' },
        { mode: 'material-ao', labelKey: 'viewport.outputMaterialAo' },
        { mode: 'screen-ao', labelKey: 'viewport.outputScreenAo' },
        { mode: 'emissive', labelKey: 'viewport.outputEmissive' },
        { mode: 'depth', labelKey: 'viewport.outputDepth' },
      ],
    },
  ];
  const outputButton = document.createElement('button');
  outputButton.type = 'button';
  outputButton.className = 'fx-button fx-button--compact fx-button--secondary';
  outputButton.setAttribute('data-action', 'viewport.output');
  outputButton.setAttribute('data-testid', 'scene-viewport-output');
  outputButton.setAttribute('aria-haspopup', 'menu');
  outputButton.setAttribute('aria-expanded', 'false');
  outputButton.setAttribute('aria-label', t('viewport.outputMode'));

  const outputMenuWrapper = document.createElement('div');
  outputMenuWrapper.className = 'fx-menu-position fx-ui';
  outputMenuWrapper.hidden = true;
  const outputMenu = document.createElement('div');
  outputMenu.className = 'fx-menu';
  outputMenu.setAttribute('role', 'menu');
  outputMenu.setAttribute('aria-label', t('viewport.outputMode'));
  outputMenuWrapper.append(outputMenu);

  const outputLabelMap = new Map<ViewportOutputMode, string>();
  const outputMenuTitles: { el: HTMLElement; groupKey: string }[] = [];
  const outputMenuItems: { el: HTMLButtonElement; mode: ViewportOutputMode; labelKey: string }[] = [];

  let outputInspection: ViewportOutputInspection | null = null;
  let outputTargetKey = '';
  let outputSyncedRevision: number | undefined;
  let outputBusy = false;
  let outputMenuOpen = false;
  let outputRequest: AbortController | undefined;

  const activeOutputTarget = (): { targetId: string; targetGeneration?: number } | null => {
    if (state?.workspaceTargetLost === true) return null;
    if (state?.targetBinding === 'play' && state.play?.phase === 'running') {
      return { targetId: state.play.target.targetId, targetGeneration: state.play.target.generation };
    }
    const sceneTarget = state?.scenePreview?.target ?? state?.preview?.target;
    if (sceneTarget?.targetId && state?.play?.phase !== 'starting') {
      return { targetId: sceneTarget.targetId, targetGeneration: sceneTarget.generation };
    }
    return null;
  };

  const closeOutputMenu = () => {
    if (!outputMenuOpen) return;
    outputMenuOpen = false;
    outputMenuWrapper.hidden = true;
    outputButton.setAttribute('aria-expanded', 'false');
    if (typeof outputMenuWrapper.remove === 'function') outputMenuWrapper.remove();
  };

  const selectOutputMode = async (mode: ViewportOutputMode) => {
    closeOutputMenu();
    const target = activeOutputTarget();
    if (!target || outputBusy) return;
    outputBusy = true;
    errorText = '';
    render();
    try {
      const next = await client.call<ViewportOutputInspection>('viewport.output.set', {
        ...target,
        mode,
      });
      if (!disposed) outputInspection = next;
    } catch (error) {
      if (!disposed) {
        errorText =
          error instanceof Error
            ? 'hint' in error && typeof error.hint === 'string'
              ? error.hint
              : error.message
            : String(error);
      }
    } finally {
      outputBusy = false;
      if (!disposed) render();
    }
  };

  for (let gi = 0; gi < outputGroups.length; gi++) {
    const spec = outputGroups[gi]!;
    if (gi > 0) {
      const sep = document.createElement('div');
      sep.className = 'fx-menu__separator';
      sep.setAttribute('role', 'separator');
      outputMenu.append(sep);
    }
    const titleEl = document.createElement('div');
    titleEl.className = 'fx-menu__title';
    titleEl.textContent = t(spec.groupKey);
    outputMenuTitles.push({ el: titleEl, groupKey: spec.groupKey });
    outputMenu.append(titleEl);
    for (const item of spec.items) {
      outputLabelMap.set(item.mode, item.labelKey);
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = 'fx-menu__item';
      itemBtn.setAttribute('role', 'menuitemradio');
      itemBtn.setAttribute('data-output-mode', item.mode);
      itemBtn.setAttribute('aria-checked', item.mode === 'lit' ? 'true' : 'false');
      itemBtn.addEventListener('click', () => {
        void selectOutputMode(item.mode);
      });
      outputMenuItems.push({ el: itemBtn, mode: item.mode, labelKey: item.labelKey });
      outputMenu.append(itemBtn);
    }
  }

  const positionOutputMenu = () => {
    if (typeof outputButton.getBoundingClientRect !== 'function') return;
    const rect = outputButton.getBoundingClientRect();
    outputMenuWrapper.style.left = `${Math.max(8, Math.round(rect.left))}px`;
    outputMenuWrapper.style.top = `${Math.round(rect.bottom + 4)}px`;
  };

  const openOutputMenu = () => {
    if (outputButton.disabled) return;
    outputMenuOpen = true;
    outputButton.setAttribute('aria-expanded', 'true');
    outputMenuWrapper.hidden = false;
    const host = document.body ?? element;
    if (host && typeof host.append === 'function') host.append(outputMenuWrapper);
    positionOutputMenu();
  };

  outputButton.addEventListener('click', () => {
    if (outputMenuOpen) closeOutputMenu();
    else openOutputMenu();
  });

  const onOutsidePointer = (event: Event) => {
    if (!outputMenuOpen) return;
    const node = event.target as Node | null;
    if (node && (outputButton.contains?.(node) || outputMenuWrapper.contains?.(node))) return;
    closeOutputMenu();
  };
  const onEscapeKey = (event: Event) => {
    if (outputMenuOpen && (event as KeyboardEvent).key === 'Escape') closeOutputMenu();
  };
  const win = document.defaultView;
  win?.addEventListener?.('pointerdown', onOutsidePointer);
  win?.addEventListener?.('keydown', onEscapeKey);

  const refreshOutputInspection = (target: { targetId: string; targetGeneration?: number }) => {
    if (typeof client.getViewportOutput !== 'function') return;
    outputRequest?.abort();
    const controller = new AbortController();
    outputRequest = controller;
    const checkCapabilities =
      typeof client.capabilities === 'function'
        ? client.capabilities().then((caps) => {
            const ops = caps && typeof caps === 'object' && 'operations' in caps ? (caps as { operations?: unknown }).operations : undefined;
            return !Array.isArray(ops) || ops.includes('viewport.output.get');
          }).catch(() => true)
        : Promise.resolve(true);
    void checkCapabilities
      .then((supported) => {
        if (disposed || controller.signal.aborted) return null;
        if (!supported) {
          return {
            enabled: false,
            requestedMode: 'lit' as const,
            effectiveMode: 'lit' as const,
            activePath: 'native' as const,
            caveats: [] as const,
          };
        }
        return client.getViewportOutput({
          ...target,
          signal: controller.signal,
          reportError: false,
        });
      })
      .then((inspection) => {
        if (disposed || controller.signal.aborted) return;
        outputInspection =
          inspection && typeof inspection === 'object' && 'requestedMode' in inspection
            ? inspection
            : null;
        render();
      })
      .catch(() => {
        if (disposed || controller.signal.aborted) return;
        outputInspection = {
          enabled: false,
          requestedMode: 'lit',
          effectiveMode: 'lit',
          activePath: 'native',
          caveats: [],
        };
        render();
      });
  };
  const outputCaveatBadge = document.createElement('span');
  outputCaveatBadge.className = 'fx-viewport-output-caveat';
  outputCaveatBadge.setAttribute('data-testid', 'viewport-output-caveats');
  outputCaveatBadge.setAttribute('role', 'status');
  outputCaveatBadge.hidden = true;
  Object.assign(outputCaveatBadge.style, {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '1px 6px',
    borderRadius: '4px',
    border: '1px solid var(--fx-color-border-subtle)',
    background: 'var(--fx-color-status-warning-bg, var(--fx-color-surface-inset))',
    color: 'var(--fx-color-status-warning-fg, var(--fx-color-text-secondary))',
    fontSize: '11px',
    lineHeight: '1.3',
    whiteSpace: 'nowrap',
    maxWidth: '220px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  });
  const formatCaveat = (caveat: string) => {
    const key = `viewport.caveats.${caveat}`;
    const label = t(key);
    return label === key ? caveat : label;
  };
  toolbar.append(outputButton, outputCaveatBadge);
  const lighting = mountSceneLighting({ document, toolbar, client });
  const toolbarHint = document.createElement('span');
  toolbarHint.className = 'fx-viewport-toolbar-hint';
  toolbarHint.hidden = true;
  Object.assign(toolbarHint.style, {
    marginLeft: 'auto', fontSize: '11px', lineHeight: '1.3',
    color: 'var(--fx-color-text-secondary)', opacity: '0.82',
    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
    pointerEvents: 'none', userSelect: 'none', paddingRight: '4px',
  });
  toolbar.append(toolbarHint, status);
  const render = () => {
    lighting.sync(state);
    toolbar.setAttribute('aria-label', t('viewport.execution'));
    outputButton.setAttribute('aria-label', t('viewport.outputMode'));
    outputMenu.setAttribute('aria-label', t('viewport.outputMode'));
    for (const { el, groupKey } of outputMenuTitles) el.textContent = t(groupKey);
    const outTarget = activeOutputTarget();
    const nextKey = outTarget ? `${outTarget.targetId}:${outTarget.targetGeneration ?? ''}` : '';
    if (nextKey !== outputTargetKey) {
      outputTargetKey = nextKey;
      outputSyncedRevision = state?.revision;
      outputInspection = null;
      closeOutputMenu();
      if (outTarget) refreshOutputInspection(outTarget);
    } else if (
      outTarget &&
      !outputBusy &&
      state?.revision !== undefined &&
      state.revision !== outputSyncedRevision
    ) {
      outputSyncedRevision = state.revision;
      refreshOutputInspection(outTarget);
    }
    const outputEnabled = outTarget !== null && (outputInspection === null || outputInspection.enabled);
    outputButton.style.display =
      outTarget === null || outputInspection?.enabled === false ? 'none' : '';
    outputButton.disabled = outputBusy || !outputEnabled;
    const activeMode: ViewportOutputMode = outputInspection?.requestedMode ?? 'lit';
    outputButton.setAttribute('data-mode', activeMode);
    const isDebugActive = activeMode !== 'lit';
    outputButton.className = `fx-button fx-button--compact ${isDebugActive ? 'fx-button--primary' : 'fx-button--secondary'}`;
    const activeLabelKey = outputLabelMap.get(activeMode) ?? 'viewport.outputLit';
    outputButton.innerHTML = `${iconMarkup('layers')}<span>${t(activeLabelKey)}</span>${iconMarkup('chevron-down')}`;
    for (const { el, mode, labelKey } of outputMenuItems) {
      const checked = mode === activeMode;
      el.setAttribute('aria-checked', checked ? 'true' : 'false');
      el.disabled = outputBusy || !outputEnabled;
      el.innerHTML = `<span style="width:14px;display:inline-flex;align-items:center">${checked ? iconMarkup('check') : ''}</span><span>${t(labelKey)}</span>`;
    }
    const tipParts = [t('viewport.outputMode')];
    if (outputInspection?.unavailableReason) {
      tipParts.push(`${t('viewport.outputUnavailable')} (${outputInspection.unavailableReason})`);
    }
    const caveats = outputInspection?.caveats ?? [];
    const formattedCaveats = caveats.map(formatCaveat);
    if (caveats.length > 0) {
      tipParts.push(
        caveats
          .map((raw, index) => {
            const formatted = formattedCaveats[index] ?? raw;
            return formatted === raw ? raw : `${formatted} (${raw})`;
          })
          .join(', '),
      );
    }
    outputButton.title = tipParts.join(' — ');
    const showCaveats = outputButton.style.display !== 'none' && formattedCaveats.length > 0;
    outputCaveatBadge.hidden = !showCaveats;
    outputCaveatBadge.style.display = showCaveats ? 'inline-flex' : 'none';
    if (showCaveats) {
      const caveatText = formattedCaveats.join(' · ');
      outputCaveatBadge.textContent = caveatText;
      outputCaveatBadge.title = caveatText;
      outputCaveatBadge.setAttribute('data-caveats', caveats.join(','));
    } else {
      outputCaveatBadge.textContent = '';
      outputCaveatBadge.title = '';
      outputCaveatBadge.removeAttribute?.('data-caveats');
    }
    for (const { button, label, icon, available, visible } of buttons) {
      const action = label();
      const translated = t(`viewport.${action.toLowerCase()}`);
      if (button.getAttribute('aria-label') !== translated) {
        button.setAttribute('aria-label', translated);
        button.title = translated;
        button.innerHTML = iconMarkup(icon());
        button.setAttribute('data-action', `scene.${action.toLowerCase()}`);
      }
      button.style.display = visible() ? '' : 'none';
      const disabled = pending.has(action) || (pending.size > 0 && action !== 'Stop') || !available();
      if (button.disabled !== disabled) button.disabled = disabled;
    }
    const target = state?.targetBinding ?? 'scene';
    if (surface.dataset.forgeaxToolTarget !== target) surface.dataset.forgeaxToolTarget = target;
    const sceneAvailable = (state?.projectStatus?.phase ?? state?.projectPhase) === 'running'
      && state?.workspaceTargetLost !== true
      && state?.selectedTabId === VIEW_WORKSPACE_TAB_ID
      && target === 'scene' && state?.play?.phase !== 'starting'
      && selectWorkspaceSceneSurfaceTarget(state) !== null;
    const ejectedPlayAvailable = state?.selectedTabId === VIEW_WORKSPACE_TAB_ID
      && target === 'play' && state?.play?.phase === 'running' && control() === 'observer';
    const hintHidden = !sceneAvailable && !ejectedPlayAvailable;
    const hintText = t('viewport.navigation');
    toolbarHint.hidden = hintHidden;
    if (toolbarHint.textContent !== hintText) {
      toolbarHint.textContent = hintText;
      toolbarHint.title = hintText;
    }
    const nextStatus = errorText || (pending.has('Stop') ? t('viewport.stopping')
      : pending.has('Play') ? t(`viewport.${playStage || 'preparing'}`)
      : state?.play?.phase === 'starting' ? t('viewport.preparing') : '');
    status.hidden = !nextStatus;
    if (status.textContent !== nextStatus) status.textContent = nextStatus;
  };
  let prevPlayPhase: string | undefined;
  const reader = createWorkspaceStateReader(client, { notifyOnRevisionChange: true });
  const unsubscribe = reader.subscribe(() => {
    if (!disposed) {
      state = reader.getSnapshot();
      const nextPhase = state?.play?.phase;
      if (
        nextPhase === 'running'
        || (prevPlayPhase !== undefined && prevPlayPhase !== 'stopped' && (nextPhase === undefined || nextPhase === 'stopped'))
      ) {
        errorText = '';
        clearRendererHealth(undefined, 'play-failed');
      }
      prevPlayPhase = nextPhase;
      render();
    }
  });
  const unsubscribeLocale = subscribeLocale(render);
  render();
  return { surface,
    dispose() { disposed = true; clearRendererHealth(undefined, 'play-failed'); lighting.dispose(); closeOutputMenu(); win?.removeEventListener?.('pointerdown', onOutsidePointer); win?.removeEventListener?.('keydown', onEscapeKey); playRequest?.abort(); outputRequest?.abort(); unsubscribe(); unsubscribeLocale(); toolbar.remove(); surface.remove(); } };
}
