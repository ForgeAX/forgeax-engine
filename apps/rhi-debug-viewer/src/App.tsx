import type { Tape } from '@forgeax/engine-rhi-debug';
import { err } from '@forgeax/engine-types';
import { Button, IconButton, Select } from '@forgeax/view-components';
import {
  type DockviewApi,
  DockviewReact,
  type DockviewReadyEvent,
  type DockviewTheme,
} from 'dockview-react';
import {
  Camera,
  Columns3,
  Copy,
  FileUp,
  Layers3,
  LayoutPanelTop,
  PanelTopOpen,
  RotateCcw,
} from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { EventBrowser } from './components/EventBrowser';
import { PipelineState } from './components/PipelineState';
import { ResourceInspector } from './components/ResourceInspector';
import { DrawCallViewer } from './components/TextureViewer';
import {
  type Translate,
  useViewerTranslation,
  type ViewerLocale,
  ViewerLocaleContext,
} from './i18n';
import { PanelNavigationProvider } from './panel-navigation';
import { SelectionProvider, useSelection } from './selection-context';
import { loadStatusAnchor } from './selectors';
import { loadTapeFromFiles, loadTapeFromUrl, type TapeLoadError } from './tape-source';
import {
  openViewerReplay,
  type ReadResource,
  type RhiDebugViewerGlobal,
  tapeContainsTimestamps,
  ViewerContext,
  type ViewerGpuTimingState,
  type ViewerReplay,
  type ViewerSelectionSnapshot,
  ViewModelContext,
  viewerNoWebGpuError,
  viewerShellCapability,
} from './viewer-context';
import {
  buildViewerModel,
  type InspectWork,
  type ViewerArtifactRef,
  type ViewerModel,
} from './viewer-model';
import {
  DEFAULT_WORKSPACE_LAYOUT,
  LAYOUT_STORAGE_KEY,
  type LayoutRecovery,
  PANEL_IDS,
  readWorkspaceLayout,
  resetWorkspaceLayout,
  type WorkspaceLayout,
  writeWorkspaceLayout,
} from './workspace-layout';

interface ViewerPanelsProps {
  readonly model: ViewerModel;
  readonly tape?: Tape | null;
  readonly inspectWork?: InspectWork;
  readonly readResource?: ReadResource;
  readonly artifactRef?: ViewerArtifactRef | null;
  readonly capability?: ReturnType<typeof viewerShellCapability>;
}

function defaultInspectWork(): ReturnType<InspectWork> {
  return Promise.resolve(err(viewerNoWebGpuError()));
}

function defaultReadResource(): ReturnType<ReadResource> {
  return Promise.resolve(err(viewerNoWebGpuError()));
}

export function ViewerPanels({
  model,
  tape = null,
  inspectWork = defaultInspectWork,
  readResource = defaultReadResource,
  artifactRef = null,
  capability = viewerShellCapability(),
}: ViewerPanelsProps) {
  return (
    <ViewerContext.Provider value={{ model, tape, inspectWork, readResource, capability }}>
      <SelectionProvider>
        <ViewerGlobalBridge
          model={model}
          inspectWork={inspectWork}
          readResource={readResource}
          artifactRef={artifactRef}
          capability={capability}
        />
        <div className="forgeax-viewer-panels h-full min-h-0 grid" data-forgeax-viewer="v7">
          <div className="row-span-2 min-h-0">
            <EventBrowser />
          </div>
          <div className="row-span-2 min-h-0">
            <DrawCallViewer />
          </div>
          <div className="min-h-0">
            <PipelineState />
          </div>
          <div className="min-h-0">
            <ResourceInspector />
          </div>
        </div>
      </SelectionProvider>
    </ViewerContext.Provider>
  );
}

interface ViewerGlobalBridgeProps {
  readonly model: ViewerModel;
  readonly inspectWork: InspectWork;
  readonly readResource: ReadResource;
  readonly artifactRef: ViewerArtifactRef | null;
  readonly capability: ReturnType<typeof viewerShellCapability>;
}

function ViewerGlobalBridge({
  model,
  inspectWork,
  readResource,
  artifactRef,
  capability,
}: ViewerGlobalBridgeProps) {
  const selection = useSelection();
  const selectionSnapshot = useMemo<ViewerSelectionSnapshot>(
    () => ({
      selectedWorkIndex: selection.selectedWorkIndex,
      selectedCommandIndex: selection.selectedCommandIndex,
      selectedEventIndex: selection.selectedEventIndex,
      selectedPassIndex: selection.selectedPassIndex,
      selectedResourceId: selection.selectedResourceId,
      selectedSubresource: selection.selectedSubresource,
    }),
    [
      selection.selectedCommandIndex,
      selection.selectedEventIndex,
      selection.selectedPassIndex,
      selection.selectedResourceId,
      selection.selectedSubresource,
      selection.selectedWorkIndex,
    ],
  );
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const globalApi: RhiDebugViewerGlobal = {
      model,
      artifactRef,
      inspectWork,
      readResource,
      capability,
      selection: selectionSnapshot,
    };
    (window as unknown as { __forgeaxRhiDebug?: RhiDebugViewerGlobal }).__forgeaxRhiDebug =
      globalApi;
  }, [artifactRef, capability, inspectWork, model, readResource, selectionSnapshot]);
  return null;
}

interface DockviewWorkspaceProps {
  readonly model: ViewerModel | null;
  readonly tape: Tape | null;
  readonly inspectWork: InspectWork;
  readonly readResource: ReadResource;
  readonly artifactRef: ViewerArtifactRef | null;
  readonly capability: ReturnType<typeof viewerShellCapability>;
  readonly gpuTiming: ViewerGpuTimingState | undefined;
  readonly measureGpuTiming: (() => void) | undefined;
  readonly onRecovery: (recovery: LayoutRecovery | null) => void;
  readonly onLayoutActions: (actions: LayoutActions | null) => void;
}

interface LayoutActions {
  readonly floatResource: () => void;
  readonly splitResource: () => void;
  readonly stackPipeline: () => void;
  readonly reset: () => void;
}

const FLOATING_PANEL_WIDTH = 460;
const FLOATING_PANEL_HEIGHT = 320;
const FLOATING_PANEL_MARGIN = 12;

function LayoutMenu({ actions }: { readonly actions: LayoutActions | null }) {
  const t = useViewerTranslation();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const initialFocusRef = useRef<'first' | 'last'>('first');
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    (initialFocusRef.current === 'last' ? items?.item(items.length - 1) : items?.item(0))?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  const run = (action: (() => void) | undefined) => {
    action?.();
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
    );
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (event.key === 'ArrowDown') next = (current + 1) % items.length;
    else if (event.key === 'ArrowUp') next = (current - 1 + items.length) % items.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    else return;
    event.preventDefault();
    items[next]?.focus();
  };

  return (
    <div ref={rootRef} className="relative">
      <IconButton
        ref={triggerRef}
        variant="quiet"
        size="compact"
        label={t('layoutMenu')}
        icon={<LayoutPanelTop className="fx-icon" />}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={actions === null}
        onClick={() => {
          initialFocusRef.current = 'first';
          setOpen((value) => !value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            initialFocusRef.current = event.key === 'ArrowUp' ? 'last' : 'first';
            setOpen(true);
          }
        }}
      />
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          className="forgeax-layout-menu"
          role="menu"
          aria-label={t('layoutActions')}
          onKeyDown={onMenuKeyDown}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
          }}
        >
          <button
            type="button"
            role="menuitem"
            data-forgeax-layout-action="float"
            onClick={() => run(actions?.floatResource)}
          >
            <PanelTopOpen className="fx-icon" />
            <span>
              <strong>{t('floatResource')}</strong>
              <small>{t('detachResource')}</small>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-forgeax-layout-action="split"
            onClick={() => run(actions?.splitResource)}
          >
            <Columns3 className="fx-icon" />
            <span>
              <strong>{t('splitResource')}</strong>
              <small>{t('besideInspectors')}</small>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-forgeax-layout-action="stack"
            onClick={() => run(actions?.stackPipeline)}
          >
            <Layers3 className="fx-icon" />
            <span>
              <strong>{t('stackPipeline')}</strong>
              <small>{t('returnPipeline')}</small>
            </span>
          </button>
          <hr className="forgeax-layout-menu-separator" />
          <button type="button" role="menuitem" onClick={() => run(actions?.reset)}>
            <RotateCcw className="fx-icon" />
            <span>
              <strong>{t('resetLayout')}</strong>
              <small>{t('restoreLayout')}</small>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

function panelComponent(id: (typeof PANEL_IDS)[number], Component: () => ReactElement) {
  return function DockviewPanel() {
    return (
      <div className="h-full min-h-0" data-forgeax-panel={id}>
        <Component />
      </div>
    );
  };
}

const panelComponents = {
  eventBrowser: panelComponent(PANEL_IDS[0], EventBrowser),
  pipelineState: panelComponent(PANEL_IDS[1], PipelineState),
  drawCallViewer: panelComponent(PANEL_IDS[2], DrawCallViewer),
  resourceInspector: panelComponent(PANEL_IDS[3], ResourceInspector),
};

const FORGEAX_DOCKVIEW_THEME: DockviewTheme = {
  name: 'forgeax',
  className: 'dockview-theme-forgeax',
  tabGroupIndicator: 'none',
};

function updatePanelTitles(api: DockviewApi, t: Translate): void {
  for (const [index, key] of (
    ['eventBrowser', 'pipelineState', 'drawCallViewer', 'resourceInspector'] as const
  ).entries()) {
    const id = PANEL_IDS[index];
    if (id !== undefined) api.getPanel(id)?.api.setTitle(t(key));
  }
}

function addDefaultPanels(api: DockviewApi, t: Translate): void {
  api.addPanel({
    id: PANEL_IDS[0],
    component: 'eventBrowser',
    title: t('eventBrowser'),
    renderer: 'always',
  });
  api.addPanel({
    id: PANEL_IDS[2],
    component: 'drawCallViewer',
    title: t('drawCallViewer'),
    renderer: 'always',
    position: { referencePanel: PANEL_IDS[0], direction: 'right' },
  });
  api.addPanel({
    id: PANEL_IDS[1],
    component: 'pipelineState',
    title: t('pipelineState'),
    renderer: 'always',
    position: { referencePanel: PANEL_IDS[2], direction: 'right' },
  });
  api.addPanel({
    id: PANEL_IDS[3],
    component: 'resourceInspector',
    title: t('resourceInspector'),
    renderer: 'always',
    position: { referencePanel: PANEL_IDS[1], direction: 'within' },
    inactive: true,
  });
}

function hasDockviewShape(topology: unknown): topology is Parameters<DockviewApi['fromJSON']>[0] {
  return Boolean(topology && typeof topology === 'object' && 'grid' in topology);
}

function DockviewWorkspace({
  model,
  tape,
  inspectWork,
  readResource,
  artifactRef,
  capability,
  gpuTiming,
  measureGpuTiming,
  onRecovery,
  onLayoutActions,
}: DockviewWorkspaceProps) {
  const t = useViewerTranslation();
  const apiRef = useRef<DockviewApi | null>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const dockviewMessages = useMemo(
    () => ({
      panelOpened: (title: string) => t('dvPanelOpened', { title }),
      panelClosed: (title: string) => t('dvPanelClosed', { title }),
      groupMaximized: (title: string) => t('dvGroupMaximized', { title }),
      groupRestored: (title: string) => t('dvGroupRestored', { title }),
      groupFloated: (title: string) => t('dvGroupFloated', { title }),
      groupDocked: (title: string) => t('dvGroupDocked', { title }),
      groupPoppedOut: (title: string) => t('dvGroupPoppedOut', { title }),
      moveCancelled: () => t('dvMoveCancelled'),
      moveNotAllowed: () => t('dvMoveNotAllowed'),
    }),
    [t],
  );
  useEffect(() => {
    if (apiRef.current) updatePanelTitles(apiRef.current, t);
    // Clear stale accessibility announcements from the previous locale so mixed-language
    // strings (e.g. "<zh-title> opened") never linger in Dockview live regions.
    const regions = dockRef.current?.querySelectorAll('.dv-live-region, .dv-live-region-assertive');
    if (regions) {
      for (const region of regions) region.textContent = '';
    }
  }, [t]);
  const storage =
    typeof window === 'undefined'
      ? null
      : (() => {
          try {
            return window.localStorage;
          } catch {
            return null;
          }
        })();

  useEffect(() => {
    if (model !== null || typeof window === 'undefined') return;
    delete (window as unknown as { __forgeaxRhiDebug?: RhiDebugViewerGlobal }).__forgeaxRhiDebug;
  }, [model]);
  const persistLayout = useCallback(() => {
    const api = apiRef.current;
    if (!api || !storage) return;
    const result = writeWorkspaceLayout(storage, api.toJSON());
    if (!result.ok) onRecovery(result.error);
  }, [onRecovery, storage]);

  const handleReady = useCallback(
    ({ api }: DockviewReadyEvent) => {
      apiRef.current = api;
      let saved: { readonly layout: WorkspaceLayout; readonly recovery: LayoutRecovery | null } = {
        layout: DEFAULT_WORKSPACE_LAYOUT,
        recovery: null,
      };
      if (storage) saved = readWorkspaceLayout(storage);
      onRecovery(saved.recovery);
      api.clear();
      if (hasDockviewShape(saved.layout.topology)) {
        try {
          // `clear()` above removes every panel, so deserialization must create
          // the serialized panel records instead of looking for reusable ones.
          api.fromJSON(saved.layout.topology, { reuseExistingPanels: false });
        } catch (error) {
          onRecovery({
            code: 'layout-corrupt',
            detail: error instanceof Error ? error.message : 'Saved layout could not be restored.',
          });
          api.clear();
          addDefaultPanels(api, t);
        }
      } else {
        addDefaultPanels(api, t);
      }
      updatePanelTitles(api, t);
      api.onDidLayoutChange(() => persistLayout());
      persistLayout();
    },
    [onRecovery, persistLayout, storage, t],
  );

  const reset = useCallback(() => {
    const api = apiRef.current;
    if (!api) return;
    api.clear();
    addDefaultPanels(api, t);
    if (storage) {
      try {
        resetWorkspaceLayout(storage);
      } catch (error) {
        onRecovery({
          code: 'layout-storage-failed',
          detail: error instanceof Error ? error.message : 'Layout storage is unavailable.',
        });
        return;
      }
    }
    onRecovery(null);
    persistLayout();
  }, [onRecovery, persistLayout, storage, t]);

  const runLayoutAction = useCallback(
    (action: (api: DockviewApi) => void) => {
      const api = apiRef.current;
      if (!api) return;
      try {
        action(api);
        persistLayout();
      } catch (error) {
        onRecovery({
          code: 'layout-corrupt',
          detail: error instanceof Error ? error.message : 'Dockview layout action failed.',
        });
      }
    },
    [onRecovery, persistLayout],
  );

  const floatResource = useCallback(() => {
    runLayoutAction((api) => {
      const panel = api.getPanel(PANEL_IDS[3]);
      if (!panel) return;
      const bounds = dockRef.current?.getBoundingClientRect();
      if (!bounds) return;
      if (bounds.width <= FLOATING_PANEL_MARGIN * 2 || bounds.height <= FLOATING_PANEL_MARGIN * 2)
        return;
      const width = Math.min(FLOATING_PANEL_WIDTH, bounds.width - FLOATING_PANEL_MARGIN * 2);
      const height = Math.min(FLOATING_PANEL_HEIGHT, bounds.height - FLOATING_PANEL_MARGIN * 2);
      api.addFloatingGroup(panel, {
        x: Math.max(FLOATING_PANEL_MARGIN, bounds.width - width - FLOATING_PANEL_MARGIN),
        y: FLOATING_PANEL_MARGIN,
        width,
        height,
      });
    });
  }, [runLayoutAction]);

  const splitResource = useCallback(() => {
    runLayoutAction((api) => {
      const panel = api.getPanel(PANEL_IDS[3]);
      const reference = api.getPanel(PANEL_IDS[1]);
      if (!panel || !reference) return;
      panel.api.moveTo({ group: reference.group, position: 'right' });
    });
  }, [runLayoutAction]);

  const stackResource = useCallback(() => {
    runLayoutAction((api) => {
      const panel = api.getPanel(PANEL_IDS[1]);
      const target = api.getPanel(PANEL_IDS[3]);
      if (!panel || !target) return;
      panel.api.moveTo({ group: target.group, position: 'center' });
    });
  }, [runLayoutAction]);

  const openPanel = useCallback((panelId: (typeof PANEL_IDS)[number]) => {
    apiRef.current?.getPanel(panelId)?.api.setActive();
  }, []);

  useEffect(() => {
    onLayoutActions({
      floatResource,
      splitResource,
      stackPipeline: stackResource,
      reset,
    });
    return () => onLayoutActions(null);
  }, [floatResource, onLayoutActions, reset, splitResource, stackResource]);

  return (
    <div
      className="forgeax-workspace flex h-full min-h-0 flex-col"
      data-forgeax-workspace="dockview"
      data-forgeax-layout-key={LAYOUT_STORAGE_KEY}
    >
      <ViewModelContext.Provider value={model}>
        {model && tape ? (
          <ViewerContext.Provider
            value={{
              model,
              tape,
              inspectWork,
              readResource,
              capability,
              ...(gpuTiming === undefined ? {} : { gpuTiming }),
              ...(measureGpuTiming === undefined ? {} : { measureGpuTiming }),
            }}
          >
            <PanelNavigationProvider openPanel={openPanel}>
              <SelectionProvider>
                <ViewerGlobalBridge
                  model={model}
                  inspectWork={inspectWork}
                  readResource={readResource}
                  artifactRef={artifactRef}
                  capability={capability}
                />
                <div ref={dockRef} className="forgeax-dockview min-h-0 flex-1">
                  <DockviewReact
                    theme={FORGEAX_DOCKVIEW_THEME}
                    messages={dockviewMessages}
                    components={panelComponents}
                    onReady={handleReady}
                  />
                </div>
              </SelectionProvider>
            </PanelNavigationProvider>
          </ViewerContext.Provider>
        ) : (
          <PanelNavigationProvider openPanel={openPanel}>
            <SelectionProvider>
              <div ref={dockRef} className="forgeax-dockview min-h-0 flex-1">
                <DockviewReact
                  theme={FORGEAX_DOCKVIEW_THEME}
                  messages={dockviewMessages}
                  components={panelComponents}
                  onReady={handleReady}
                />
              </div>
            </SelectionProvider>
          </PanelNavigationProvider>
        )}
      </ViewModelContext.Provider>
    </div>
  );
}

export type LiveRhiCaptureOutcome =
  | {
      readonly ok: true;
      readonly url: string;
      readonly name: string;
      readonly bytes?: number;
      readonly frameId?: number;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly hint: string;
      readonly busy?: boolean;
      readonly startCommand?: string;
    };

type AppState =
  | { readonly status: 'empty' }
  | {
      readonly status: 'loading';
      readonly fileName: string;
      readonly source: 'drop' | 'picker' | 'live';
    }
  | {
      readonly status: 'loaded';
      readonly model: ViewerModel;
      readonly tape: Tape;
      readonly artifactRef: ViewerArtifactRef;
      readonly replay: ViewerReplay;
    }
  | { readonly status: 'parse-error'; readonly error: TapeLoadError };

export function App({
  locale,
  onLiveCapture,
}: {
  readonly locale?: ViewerLocale;
  readonly onLiveCapture?: () => Promise<LiveRhiCaptureOutcome>;
} = {}) {
  const [standaloneLocale, setStandaloneLocale] = useState<ViewerLocale>('en');
  const activeLocale = locale ?? standaloneLocale;
  return (
    <ViewerLocaleContext.Provider value={activeLocale}>
      <ViewerApp
        locale={activeLocale}
        onLocaleChange={locale === undefined ? setStandaloneLocale : undefined}
        onLiveCapture={onLiveCapture}
      />
    </ViewerLocaleContext.Provider>
  );
}

type LiveCaptureStage = 'idle' | 'capturing' | 'loading-tape' | 'initializing-replay';

interface LiveGuidanceBannerState {
  readonly code: string;
  readonly hint: string;
  readonly busy?: boolean;
  readonly startCommand?: string;
}

function ViewerStatusNotices({
  state,
  liveGuidance,
  copiedCommand,
  onCopyCommand,
  onDismissLiveGuidance,
  liveCaptureStage,
  liveCaptureSeconds,
  gpuTiming,
  gpuTimingErrorDismissed,
  measureGpuTiming,
  onDismissGpuTimingError,
  layoutRecovery,
}: {
  readonly state: AppState;
  readonly liveGuidance: LiveGuidanceBannerState | null;
  readonly copiedCommand: boolean;
  readonly onCopyCommand: (cmd: string) => void;
  readonly onDismissLiveGuidance: () => void;
  readonly liveCaptureStage: LiveCaptureStage;
  readonly liveCaptureSeconds: number;
  readonly gpuTiming: ViewerGpuTimingState | undefined;
  readonly gpuTimingErrorDismissed: boolean;
  readonly measureGpuTiming: (() => void) | undefined;
  readonly onDismissGpuTimingError: () => void;
  readonly layoutRecovery: LayoutRecovery | null;
}) {
  const t = useViewerTranslation();
  const stageKey =
    liveCaptureStage === 'capturing'
      ? 'capturingLiveStage'
      : liveCaptureStage === 'loading-tape'
        ? 'loadingLiveTapeStage'
        : 'initializingReplayStage';
  const sourceKey =
    state.status !== 'loading'
      ? 'filePicker'
      : state.source === 'drop'
        ? 'drop'
        : state.source === 'live'
          ? 'liveCaptureSource'
          : 'filePicker';
  return (
    <>
      {liveGuidance && (
        <div
          className="forgeax-notice forgeax-notice-warning flex items-start justify-between gap-fx-8"
          role="status"
          data-forgeax-live-guidance="rhi"
        >
          <div className="flex flex-1 min-w-0 flex-wrap items-center gap-fx-8">
            <strong>{t(liveGuidance.busy ? 'liveCaptureBusy' : 'liveCaptureUnavailable')}</strong>
            <span>
              ({liveGuidance.code}): {liveGuidance.hint}
            </span>
            {!liveGuidance.busy && liveGuidance.startCommand && (
              <>
                <span className="text-muted-foreground">{t('liveCaptureStartHint')}</span>
                <code className="forgeax-inline-command">{liveGuidance.startCommand}</code>
                <button
                  type="button"
                  className="forgeax-inline-action"
                  onClick={() => onCopyCommand(liveGuidance.startCommand ?? '')}
                >
                  <Copy className="fx-icon inline-block mr-fx-4" />
                  {copiedCommand ? t('copied') : t('copyCommand')}
                </button>
              </>
            )}
          </div>
          <button
            type="button"
            className="forgeax-inline-action shrink-0"
            onClick={onDismissLiveGuidance}
          >
            {t('dismiss')}
          </button>
        </div>
      )}
      {liveCaptureStage !== 'idle' && (
        <div
          className="forgeax-notice flex items-center justify-between gap-fx-8"
          role="status"
          aria-live="polite"
          data-forgeax-live-capture-stage={liveCaptureStage}
        >
          <span>{t(stageKey)}</span>
          {liveCaptureSeconds > 0 && (
            <span className="font-mono text-muted-foreground">{liveCaptureSeconds}s</span>
          )}
        </div>
      )}
      {gpuTiming?.status === 'error' && !gpuTimingErrorDismissed && (
        <div
          className="forgeax-notice forgeax-notice-error flex flex-wrap items-center justify-between gap-fx-8"
          role="alert"
          data-forgeax-gpu-timing-error="true"
        >
          <span>{t('gpuTimingFailed', { reason: gpuTiming.error ?? t('unavailable') })}</span>
          <div className="flex items-center gap-fx-6">
            {measureGpuTiming !== undefined && (
              <button type="button" className="forgeax-inline-action" onClick={measureGpuTiming}>
                {t('retry')}
              </button>
            )}
            <button
              type="button"
              className="forgeax-inline-action"
              onClick={onDismissGpuTimingError}
            >
              {t('dismiss')}
            </button>
          </div>
        </div>
      )}
      {state.status === 'parse-error' && (
        <div
          className="forgeax-notice forgeax-notice-error"
          {...{ [loadStatusAnchor()]: 'parse-error' }}
        >
          <strong>{state.error.code}</strong>: {state.error.hint}
        </div>
      )}
      {state.status === 'loading' && (
        <div className="forgeax-notice" {...{ [loadStatusAnchor()]: 'loading' }}>
          {t('loadingTape', { name: state.fileName, source: t(sourceKey) })}
        </div>
      )}
      {layoutRecovery && (
        <div
          className="forgeax-notice forgeax-notice-warning"
          data-forgeax-layout-recovery={layoutRecovery.code}
        >
          {t('layoutReset', { code: layoutRecovery.code, detail: layoutRecovery.detail })}
        </div>
      )}
    </>
  );
}

function ViewerApp({
  locale,
  onLocaleChange,
  onLiveCapture,
}: {
  readonly locale: ViewerLocale;
  readonly onLocaleChange: ((locale: ViewerLocale) => void) | undefined;
  readonly onLiveCapture: (() => Promise<LiveRhiCaptureOutcome>) | undefined;
}) {
  const t = useViewerTranslation();
  const [state, setState] = useState<AppState>({ status: 'empty' });
  const [isDragOver, setIsDragOver] = useState(false);
  const [capturingLive, setCapturingLive] = useState(false);
  const [liveCaptureStage, setLiveCaptureStage] = useState<
    'idle' | 'capturing' | 'loading-tape' | 'initializing-replay'
  >('idle');
  const [liveCaptureSeconds, setLiveCaptureSeconds] = useState(0);
  const [liveGuidance, setLiveGuidance] = useState<LiveGuidanceBannerState | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [gpuTiming, setGpuTiming] = useState<ViewerGpuTimingState | undefined>(undefined);
  const [gpuTimingErrorDismissed, setGpuTimingErrorDismissed] = useState(false);
  const timingAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const generationRef = useRef(0);
  const replayRef = useRef<ViewerReplay | null>(null);
  const [layoutRecovery, setLayoutRecovery] = useState<LayoutRecovery | null>(null);
  const [layoutActions, setLayoutActions] = useState<LayoutActions | null>(null);

  const replaceReplay = useCallback((replay: ViewerReplay | null) => {
    timingAbortRef.current?.abort();
    timingAbortRef.current = null;
    const previous = replayRef.current;
    replayRef.current = replay;
    if (previous !== null) void previous.dispose();
  }, []);

  const installLoadedTape = useCallback(
    async (tape: Tape, artifactRef: ViewerArtifactRef, generation: number) => {
      const replay = await openViewerReplay(tape);
      if (generation !== generationRef.current) {
        await replay.dispose();
        return;
      }
      replaceReplay(replay);
      setGpuTiming({
        status: replay.timePasses !== undefined ? 'idle' : 'unavailable',
        tapeHasTimestamps: tapeContainsTimestamps(tape),
        timing: null,
        error: null,
      });
      setState({
        status: 'loaded',
        tape,
        model: buildViewerModel(tape),
        artifactRef,
        replay,
      });
    },
    [replaceReplay],
  );

  const loadFiles = useCallback(
    async (files: File[], source: 'drop' | 'picker') => {
      const generation = ++generationRef.current;
      setLiveGuidance(null);
      setState({
        status: 'loading',
        fileName:
          files.length === 1 && files[0] !== undefined ? files[0].name : `${files.length} files`,
        source,
      });
      const result = await loadTapeFromFiles(files);
      if (generation !== generationRef.current) return;
      if (!result.ok) {
        replaceReplay(null);
        setGpuTiming(undefined);
        setState({ status: 'parse-error', error: result.error });
        return;
      }
      await installLoadedTape(result.value.tape, result.value.artifactRef, generation);
    },
    [installLoadedTape, replaceReplay],
  );

  useEffect(() => {
    if (liveCaptureStage === 'idle') {
      setLiveCaptureSeconds(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setLiveCaptureSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [liveCaptureStage]);

  const handleLiveCapture = useCallback(async () => {
    if (onLiveCapture === undefined || capturingLive) return;
    setCapturingLive(true);
    setLiveCaptureStage('capturing');
    setLiveCaptureSeconds(0);
    setLiveGuidance(null);
    setCopiedCommand(false);
    try {
      const outcome = await onLiveCapture();
      if (!outcome.ok) {
        setLiveGuidance({
          code: outcome.code,
          hint: outcome.hint,
          ...(outcome.busy ? { busy: true } : {}),
          ...(!outcome.busy && outcome.startCommand !== undefined
            ? { startCommand: outcome.startCommand }
            : {}),
        });
        return;
      }
      const generation = ++generationRef.current;
      setLiveCaptureStage('loading-tape');
      setState({ status: 'loading', fileName: outcome.name, source: 'live' });
      const loadedTape = await loadTapeFromUrl(outcome.url);
      if (generation !== generationRef.current) return;
      if (!loadedTape.ok) {
        replaceReplay(null);
        setGpuTiming(undefined);
        setState({ status: 'parse-error', error: loadedTape.error });
        return;
      }
      setLiveCaptureStage('initializing-replay');
      await installLoadedTape(loadedTape.value.tape, loadedTape.value.artifactRef, generation);
    } catch (cause) {
      setLiveGuidance({
        code: 'capture-failed',
        hint: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setCapturingLive(false);
      setLiveCaptureStage('idle');
    }
  }, [capturingLive, installLoadedTape, onLiveCapture, replaceReplay]);

  const activeTimePasses = state.status === 'loaded' ? state.replay.timePasses : undefined;
  const measureGpuTiming = useMemo(() => {
    if (activeTimePasses === undefined || state.status !== 'loaded') return undefined;
    const tapeHasTimestamps = tapeContainsTimestamps(state.tape);
    return () => {
      timingAbortRef.current?.abort();
      const controller = new AbortController();
      timingAbortRef.current = controller;
      setGpuTimingErrorDismissed(false);
      setGpuTiming({
        status: 'measuring',
        tapeHasTimestamps,
        timing: null,
        error: null,
      });
      void Promise.resolve()
        .then(() => activeTimePasses(controller.signal))
        .then((result) => {
          if (controller.signal.aborted) return;
          if (result.ok) {
            setGpuTiming({
              status: 'ready',
              tapeHasTimestamps,
              timing: result.value,
              error: null,
            });
          } else {
            setGpuTiming({
              status: 'error',
              tapeHasTimestamps,
              timing: null,
              error: result.error.hint || result.error.code,
            });
          }
        })
        .catch((cause) => {
          if (controller.signal.aborted) return;
          setGpuTiming({
            status: 'error',
            tapeHasTimestamps,
            timing: null,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        });
    };
  }, [activeTimePasses, state]);

  useEffect(() => {
    const tapeUrl = new URLSearchParams(window.location.search).get('tapeUrl');
    if (!tapeUrl) return;
    const generation = ++generationRef.current;
    void (async () => {
      const result = await loadTapeFromUrl(tapeUrl);
      if (generation !== generationRef.current) return;
      if (!result.ok) {
        replaceReplay(null);
        setGpuTiming(undefined);
        setState({ status: 'parse-error', error: result.error });
        return;
      }
      await installLoadedTape(result.value.tape, result.value.artifactRef, generation);
    })();
    return () => {
      if (generationRef.current === generation) generationRef.current++;
    };
  }, [installLoadedTape, replaceReplay]);

  useEffect(
    () => () => {
      replaceReplay(null);
    },
    [replaceReplay],
  );

  useEffect(() => {
    const containsFiles = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes('Files');
    const handleDragEnter = (event: DragEvent) => {
      if (!containsFiles(event)) return;
      event.preventDefault();
      dragDepthRef.current++;
      setIsDragOver(true);
    };
    const handleDragOver = (event: DragEvent) => {
      if (!containsFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy';
    };
    const handleDragLeave = (event: DragEvent) => {
      if (!containsFiles(event)) return;
      event.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0 || event.relatedTarget === null) setIsDragOver(false);
    };
    const handleDrop = (event: DragEvent) => {
      if (!containsFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      void loadFiles(Array.from(event.dataTransfer?.files ?? []), 'drop');
    };
    window.addEventListener('dragenter', handleDragEnter, true);
    window.addEventListener('dragover', handleDragOver, true);
    window.addEventListener('dragleave', handleDragLeave, true);
    window.addEventListener('drop', handleDrop, true);
    return () => {
      window.removeEventListener('dragenter', handleDragEnter, true);
      window.removeEventListener('dragover', handleDragOver, true);
      window.removeEventListener('dragleave', handleDragLeave, true);
      window.removeEventListener('drop', handleDrop, true);
    };
  }, [loadFiles]);

  const loaded = state.status === 'loaded';

  return (
    <section
      className="rhi-viewer h-screen min-h-0 flex flex-col bg-background text-foreground"
      aria-label={t('dropArea')}
      {...{ [loadStatusAnchor()]: state.status }}
    >
      <div className="forgeax-appbar" role="toolbar" aria-label={t('tapeActions')}>
        <div className="flex items-center gap-fx-8">
          <LayoutMenu actions={layoutActions} />
          {onLiveCapture !== undefined && (
            <Button
              leadingIcon={<Camera className="fx-icon" />}
              disabled={capturingLive}
              data-forgeax-live-capture="rhi"
              onClick={() => void handleLiveCapture()}
            >
              {capturingLive ? t('capturingLive') : t('captureLive')}
            </Button>
          )}
          <Button
            leadingIcon={<FileUp className="fx-icon" />}
            onClick={() => fileInputRef.current?.click()}
          >
            {t('importTape')}
          </Button>
          {onLocaleChange && (
            <Select
              aria-label={t('language')}
              value={locale}
              onChange={(event) => onLocaleChange(event.target.value === 'zh' ? 'zh' : 'en')}
            >
              <option value="en">{t('languageEnglish')}</option>
              <option value="zh">{t('languageChinese')}</option>
            </Select>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept=".rhitape"
            className="hidden"
            aria-label={t('selectTape')}
            onChange={(event) => {
              void loadFiles(Array.from(event.target.files ?? []), 'picker');
              event.target.value = '';
            }}
          />
        </div>
      </div>
      <ViewerStatusNotices
        state={state}
        liveGuidance={liveGuidance}
        copiedCommand={copiedCommand}
        onCopyCommand={(cmd) => {
          void navigator.clipboard?.writeText(cmd).then(() => setCopiedCommand(true));
        }}
        onDismissLiveGuidance={() => setLiveGuidance(null)}
        liveCaptureStage={liveCaptureStage}
        liveCaptureSeconds={liveCaptureSeconds}
        gpuTiming={gpuTiming}
        gpuTimingErrorDismissed={gpuTimingErrorDismissed}
        measureGpuTiming={measureGpuTiming}
        onDismissGpuTimingError={() => setGpuTimingErrorDismissed(true)}
        layoutRecovery={layoutRecovery}
      />
      <main
        className="flex-1 min-h-0"
        {...{ [loadStatusAnchor()]: loaded ? 'loaded' : state.status }}
      >
        <DockviewWorkspace
          model={loaded ? state.model : null}
          tape={loaded ? state.tape : null}
          inspectWork={loaded ? state.replay.inspectWork : defaultInspectWork}
          readResource={loaded ? state.replay.readResource : defaultReadResource}
          artifactRef={loaded ? state.artifactRef : null}
          capability={loaded ? state.replay.capability : viewerShellCapability()}
          gpuTiming={gpuTiming}
          measureGpuTiming={measureGpuTiming}
          onRecovery={setLayoutRecovery}
          onLayoutActions={setLayoutActions}
        />
      </main>
      {isDragOver && (
        <div className="forgeax-drop-overlay" data-forgeax-drop-overlay="ready">
          <div className="border border-border bg-card px-fx-24 py-fx-16 text-center">
            <FileUp className="mx-auto mb-fx-12 h-[var(--fx-component-control-height-compact)] w-[var(--fx-component-control-height-compact)] text-muted-foreground" />
            <strong>{t('dropTape')}</strong>
            <p className="mt-fx-4 text-caption text-muted-foreground">{t('replaceTape')}</p>
          </div>
        </div>
      )}
    </section>
  );
}
