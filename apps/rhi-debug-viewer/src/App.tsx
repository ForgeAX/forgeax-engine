import type { FrameTiming, ReplayBenchmark, Tape } from '@forgeax/engine-rhi-debug';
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
  GitCompareArrows,
  Layers3,
  LayoutPanelTop,
  PanelTopOpen,
  RotateCcw,
} from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { compareBaselineFileWithCurrent, type TapeComparisonSummary } from './compare-tape';
import { EventBrowser, formatPassGpuDuration } from './components/EventBrowser';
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
import {
  compareSummaryAnchor,
  compareTapeAnchor,
  diagnosticsStatusPillAnchor,
  loadStatusAnchor,
  narrowTabsAnchor,
} from './selectors';
import { loadTapeFromFiles, loadTapeFromUrl, type TapeLoadError } from './tape-source';
import {
  benchmarkToFrameTiming,
  DEFAULT_BENCHMARK_REPEAT,
  DEFAULT_BENCHMARK_WARMUP,
  type DiagnosticsStatusSnapshot,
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

function DockviewWorkspace({ onRecovery, onLayoutActions }: DockviewWorkspaceProps) {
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
      <PanelNavigationProvider openPanel={openPanel}>
        <div ref={dockRef} className="forgeax-dockview min-h-0 flex-1">
          <DockviewReact
            theme={FORGEAX_DOCKVIEW_THEME}
            messages={dockviewMessages}
            components={panelComponents}
            onReady={handleReady}
          />
        </div>
      </PanelNavigationProvider>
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
      readonly source?: 'live-dev' | 'view-play';
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly hint: string;
      readonly busy?: boolean;
      readonly canArmPlayRhi?: boolean;
      readonly playRunning?: boolean;
      readonly startCommand?: string;
    };

export type LiveRhiCaptureStage =
  | 'idle'
  | 'starting-play'
  | 'restarting-play'
  | 'capturing'
  | 'loading-tape'
  | 'initializing-replay';

export type ArmPlayRhiHandler = (
  onStage?: (stage: 'starting-play' | 'restarting-play' | 'capturing') => void,
) => Promise<LiveRhiCaptureOutcome>;

type AppState =
  | { readonly status: 'empty' }
  | {
      readonly status: 'loading';
      readonly fileName: string;
      readonly source: 'drop' | 'picker' | 'live' | 'view-play';
    }
  | {
      readonly status: 'loaded';
      readonly model: ViewerModel;
      readonly tape: Tape;
      readonly artifactRef: ViewerArtifactRef;
      readonly replay: ViewerReplay;
    }
  | { readonly status: 'parse-error'; readonly error: TapeLoadError };

const NARROW_BREAKPOINT_PX = 768;

type PanelId = (typeof PANEL_IDS)[number];

const NARROW_PANEL_META: readonly {
  readonly id: PanelId;
  readonly titleKey: 'eventBrowser' | 'drawCallViewer' | 'pipelineState' | 'resourceInspector';
  readonly Component: () => ReactElement;
}[] = [
  { id: PANEL_IDS[0], titleKey: 'eventBrowser', Component: EventBrowser },
  { id: PANEL_IDS[2], titleKey: 'drawCallViewer', Component: DrawCallViewer },
  { id: PANEL_IDS[1], titleKey: 'pipelineState', Component: PipelineState },
  { id: PANEL_IDS[3], titleKey: 'resourceInspector', Component: ResourceInspector },
];

function readViewportNarrow(width: number): boolean {
  if (width > 0) return width < NARROW_BREAKPOINT_PX;
  return (
    typeof window !== 'undefined' &&
    window.innerWidth > 0 &&
    window.innerWidth < NARROW_BREAKPOINT_PX
  );
}

function useNarrowContainer(ref: RefObject<HTMLElement | null>): boolean {
  const [narrow, setNarrow] = useState<boolean>(() => readViewportNarrow(0));
  useEffect(() => {
    const element = ref.current;
    const sync = () => {
      const rectWidth = element?.getBoundingClientRect().width ?? 0;
      setNarrow(readViewportNarrow(rectWidth));
    };
    sync();
    if (typeof ResizeObserver === 'function' && element !== null) {
      const observer = new ResizeObserver((entries) => {
        const entryWidth = entries[0]?.contentRect.width ?? 0;
        setNarrow(readViewportNarrow(entryWidth));
      });
      observer.observe(element);
      window.addEventListener('resize', sync);
      return () => {
        observer.disconnect();
        window.removeEventListener('resize', sync);
      };
    }
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, [ref]);
  return narrow;
}

function NarrowTabbedWorkspace() {
  const t = useViewerTranslation();
  const [activePanel, setActivePanel] = useState<PanelId>(PANEL_IDS[0]);
  const openPanel = useCallback((panelId: PanelId) => setActivePanel(panelId), []);
  const activeMeta =
    NARROW_PANEL_META.find((item) => item.id === activePanel) ?? NARROW_PANEL_META[0];
  const ActiveComponent = activeMeta?.Component ?? EventBrowser;

  return (
    <PanelNavigationProvider openPanel={openPanel}>
      <div
        className="forgeax-narrow-workspace flex h-full min-h-0 flex-col"
        data-forgeax-workspace="narrow-tabs"
      >
        <div
          className="forgeax-narrow-tabs flex shrink-0 overflow-x-auto border-b border-border bg-muted/40"
          role="tablist"
          {...{ [narrowTabsAnchor()]: activePanel }}
        >
          {NARROW_PANEL_META.map((item) => {
            const isActive = item.id === activePanel;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                className={
                  isActive
                    ? 'shrink-0 whitespace-nowrap border-b-2 border-foreground px-fx-12 py-fx-8 text-compact font-medium text-foreground'
                    : 'shrink-0 whitespace-nowrap px-fx-12 py-fx-8 text-compact text-muted-foreground hover:text-foreground'
                }
                onClick={() => setActivePanel(item.id)}
              >
                {t(item.titleKey)}
              </button>
            );
          })}
        </div>
        <div className="min-h-0 flex-1 overflow-hidden" data-forgeax-panel={activePanel}>
          <ActiveComponent />
        </div>
      </div>
    </PanelNavigationProvider>
  );
}

export function App({
  locale,
  diagnosticsStatus,
  onRefreshStatus,
  onLiveCapture,
  onArmPlayRhiAndCapture,
}: {
  readonly locale?: ViewerLocale;
  readonly diagnosticsStatus?: DiagnosticsStatusSnapshot | null;
  readonly onRefreshStatus?: () => void;
  readonly onLiveCapture?: () => Promise<LiveRhiCaptureOutcome>;
  readonly onArmPlayRhiAndCapture?: ArmPlayRhiHandler;
} = {}) {
  const [standaloneLocale, setStandaloneLocale] = useState<ViewerLocale>('en');
  const activeLocale = locale ?? standaloneLocale;
  return (
    <ViewerLocaleContext.Provider value={activeLocale}>
      <ViewerApp
        locale={activeLocale}
        diagnosticsStatus={diagnosticsStatus}
        onRefreshStatus={onRefreshStatus}
        onLocaleChange={locale === undefined ? setStandaloneLocale : undefined}
        onLiveCapture={onLiveCapture}
        onArmPlayRhiAndCapture={onArmPlayRhiAndCapture}
      />
    </ViewerLocaleContext.Provider>
  );
}

interface LiveGuidanceBannerState {
  readonly code: string;
  readonly hint: string;
  readonly busy?: boolean;
  readonly canArmPlayRhi?: boolean;
  readonly playRunning?: boolean;
  readonly startCommand?: string;
}

const LIVE_STAGE_MESSAGE_KEY = {
  idle: 'capturingLiveStage',
  'starting-play': 'startingPlayWithRhiStage',
  'restarting-play': 'restartingPlayWithRhiStage',
  capturing: 'capturingLiveStage',
  'loading-tape': 'loadingLiveTapeStage',
  'initializing-replay': 'initializingReplayStage',
} as const;

function LiveGuidanceNotice({
  liveGuidance,
  capturingLive,
  onArmPlayRhiAndCapture,
  copiedCommand,
  onCopyCommand,
  onDismissLiveGuidance,
}: {
  readonly liveGuidance: LiveGuidanceBannerState;
  readonly capturingLive: boolean;
  readonly onArmPlayRhiAndCapture: (() => void) | undefined;
  readonly copiedCommand: boolean;
  readonly onCopyCommand: (cmd: string) => void;
  readonly onDismissLiveGuidance: () => void;
}) {
  const t = useViewerTranslation();
  const showArmPlayRhi =
    !liveGuidance.busy &&
    liveGuidance.canArmPlayRhi === true &&
    onArmPlayRhiAndCapture !== undefined;
  const showStartCommand = !liveGuidance.busy && Boolean(liveGuidance.startCommand);
  return (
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
        {showArmPlayRhi && (
          <Button
            variant="primary"
            size="compact"
            disabled={capturingLive}
            data-forgeax-arm-play-rhi="true"
            onClick={onArmPlayRhiAndCapture}
          >
            {t(liveGuidance.playRunning ? 'restartPlayWithRhi' : 'startPlayWithRhi')}
          </Button>
        )}
        {showStartCommand &&
          (showArmPlayRhi ? (
            <details className="text-caption text-muted-foreground">
              <summary className="cursor-pointer whitespace-nowrap">{t('cliFallback')}</summary>
              <div className="mt-fx-4 flex flex-wrap items-center gap-fx-6">
                <span>{t('liveCaptureStartHint')}</span>
                <code className="forgeax-inline-command">{liveGuidance.startCommand}</code>
                <button
                  type="button"
                  className="forgeax-inline-action"
                  onClick={() => onCopyCommand(liveGuidance.startCommand ?? '')}
                >
                  <Copy className="fx-icon inline-block mr-fx-4" />
                  {copiedCommand ? t('copied') : t('copyCommand')}
                </button>
              </div>
            </details>
          ) : (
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
          ))}
      </div>
      <button
        type="button"
        className="forgeax-inline-action shrink-0"
        onClick={onDismissLiveGuidance}
      >
        {t('dismiss')}
      </button>
    </div>
  );
}

const LOADING_SOURCE_MESSAGE_KEY = {
  drop: 'drop',
  picker: 'filePicker',
  live: 'liveCaptureSource',
  'view-play': 'liveCaptureViewPlaySource',
} as const;

type CompareState =
  | { readonly status: 'idle' }
  | { readonly status: 'comparing'; readonly baselineName: string }
  | { readonly status: 'ready'; readonly summary: TapeComparisonSummary }
  | { readonly status: 'error'; readonly error: string };

function formatSignedDuration(ns: number): string {
  const sign = ns >= 0 ? '+' : '-';
  return `${sign}${formatPassGpuDuration(Math.abs(ns))}`;
}

function CompareSummaryNotice({
  compareState,
  onDismiss,
}: {
  readonly compareState: CompareState;
  readonly onDismiss: () => void;
}) {
  const t = useViewerTranslation();
  if (compareState.status === 'idle') return null;
  if (compareState.status === 'comparing') {
    return (
      <div className="forgeax-notice" role="status" {...{ [compareSummaryAnchor()]: 'comparing' }}>
        {t('comparingTape')} ({compareState.baselineName})
      </div>
    );
  }
  if (compareState.status === 'error') {
    return (
      <div
        className="forgeax-notice forgeax-notice-error flex items-center justify-between gap-fx-8"
        role="alert"
        {...{ [compareSummaryAnchor()]: 'error' }}
      >
        <span>{compareState.error}</span>
        <button type="button" className="forgeax-inline-action shrink-0" onClick={onDismiss}>
          {t('dismiss')}
        </button>
      </div>
    );
  }
  const { summary } = compareState;
  const timing = summary.timing;
  const visual = summary.visual;
  return (
    <div
      className="forgeax-notice flex flex-wrap items-center justify-between gap-x-fx-12 gap-y-fx-4"
      role="status"
      {...{ [compareSummaryAnchor()]: 'ready' }}
    >
      <div className="flex flex-wrap items-center gap-x-fx-12 gap-y-fx-4 min-w-0">
        <strong className="whitespace-nowrap">
          {t('compareSummaryTitle', { name: summary.baselineName })}
        </strong>
        {timing !== null ? (
          <span className="font-mono whitespace-nowrap">
            {t('compareTimingDelta', {
              baseline: formatPassGpuDuration(timing.baseline.benchmark.frame.union.p50),
              candidate: formatPassGpuDuration(timing.candidate.benchmark.frame.union.p50),
              delta: formatSignedDuration(timing.delta.union.p50),
            })}
          </span>
        ) : summary.timingError !== null ? (
          <span className="text-muted-foreground">
            {t('compareTimingUnavailable', { reason: summary.timingError })}
          </span>
        ) : null}
        {visual !== null && (
          <span className="font-mono whitespace-nowrap">
            {t('compareVisualSummary', {
              matched: visual.summary.matchedPassCount,
              compared: visual.summary.comparedPassCount,
              diverged: visual.summary.divergedPassCount,
            })}
          </span>
        )}
      </div>
      <button type="button" className="forgeax-inline-action shrink-0" onClick={onDismiss}>
        {t('dismiss')}
      </button>
    </div>
  );
}

function ViewerStatusNotices({
  state,
  compareState,
  onDismissCompare,
  liveGuidance,
  capturingLive,
  onArmPlayRhiAndCapture,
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
  readonly compareState: CompareState;
  readonly onDismissCompare: () => void;
  readonly liveGuidance: LiveGuidanceBannerState | null;
  readonly capturingLive: boolean;
  readonly onArmPlayRhiAndCapture: (() => void) | undefined;
  readonly copiedCommand: boolean;
  readonly onCopyCommand: (cmd: string) => void;
  readonly onDismissLiveGuidance: () => void;
  readonly liveCaptureStage: LiveRhiCaptureStage;
  readonly liveCaptureSeconds: number;
  readonly gpuTiming: ViewerGpuTimingState | undefined;
  readonly gpuTimingErrorDismissed: boolean;
  readonly measureGpuTiming: ((options?: { readonly isolate?: boolean }) => void) | undefined;
  readonly onDismissGpuTimingError: () => void;
  readonly layoutRecovery: LayoutRecovery | null;
}) {
  const t = useViewerTranslation();
  const stageKey = LIVE_STAGE_MESSAGE_KEY[liveCaptureStage];
  const sourceKey =
    state.status === 'loading' ? LOADING_SOURCE_MESSAGE_KEY[state.source] : 'filePicker';
  return (
    <>
      {liveGuidance && (
        <LiveGuidanceNotice
          liveGuidance={liveGuidance}
          capturingLive={capturingLive}
          onArmPlayRhiAndCapture={onArmPlayRhiAndCapture}
          copiedCommand={copiedCommand}
          onCopyCommand={onCopyCommand}
          onDismissLiveGuidance={onDismissLiveGuidance}
        />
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
              <button
                type="button"
                className="forgeax-inline-action"
                onClick={() => measureGpuTiming()}
              >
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
      <CompareSummaryNotice compareState={compareState} onDismiss={onDismissCompare} />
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

function DiagnosticsStatusPill({
  status,
  onRefresh,
}: {
  readonly status: DiagnosticsStatusSnapshot | null | undefined;
  readonly onRefresh: (() => void) | undefined;
}) {
  const t = useViewerTranslation();
  if (status == null) return null;
  const stateAttr = status.playRunning
    ? status.rhiCapture
      ? 'running-armed'
      : 'running-off'
    : 'stopped';
  return (
    <button
      type="button"
      className="forgeax-status-pill mr-auto shrink-0 whitespace-nowrap"
      title={t('refreshStatus')}
      onClick={onRefresh}
      {...{ [diagnosticsStatusPillAnchor()]: stateAttr }}
    >
      <span className={status.playRunning ? 'forgeax-status-dot is-on' : 'forgeax-status-dot'} />
      <span>{t(status.playRunning ? 'statusPlayRunning' : 'statusPlayStopped')}</span>
      <span aria-hidden="true">·</span>
      <span>{t(status.rhiCapture ? 'statusRhiArmed' : 'statusRhiOff')}</span>
    </button>
  );
}

async function runTimingMeasurement(input: {
  readonly benchmarkPasses: ViewerReplay['benchmarkPasses'];
  readonly timePasses: ViewerReplay['timePasses'];
  readonly isolate: boolean;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly benchmark: ReplayBenchmark | null; readonly timing: FrameTiming }
  | { readonly ok: false; readonly error: string }
> {
  if (input.benchmarkPasses !== undefined) {
    const result = await input.benchmarkPasses(
      {
        warmup: DEFAULT_BENCHMARK_WARMUP,
        repeat: DEFAULT_BENCHMARK_REPEAT,
        isolate: input.isolate,
      },
      input.signal,
    );
    if (!result.ok) return { ok: false, error: result.error.hint || result.error.code };
    return { ok: true, benchmark: result.value, timing: benchmarkToFrameTiming(result.value) };
  }
  const result = await (input.timePasses as NonNullable<ViewerReplay['timePasses']>)(input.signal);
  if (!result.ok) return { ok: false, error: result.error.hint || result.error.code };
  return { ok: true, benchmark: null, timing: result.value };
}

function ViewerWorkspaceSurface({
  isNarrow,
  state,
  gpuTiming,
  isolatePasses,
  setIsolatePasses,
  measureGpuTiming,
  onRecovery,
  onLayoutActions,
}: {
  readonly isNarrow: boolean;
  readonly state: AppState;
  readonly gpuTiming: ViewerGpuTimingState | undefined;
  readonly isolatePasses: boolean;
  readonly setIsolatePasses: (isolate: boolean) => void;
  readonly measureGpuTiming: ((options?: { readonly isolate?: boolean }) => void) | undefined;
  readonly onRecovery: (recovery: LayoutRecovery | null) => void;
  readonly onLayoutActions: (actions: LayoutActions | null) => void;
}) {
  const loaded = state.status === 'loaded';
  const model = loaded ? state.model : null;
  const tape = loaded ? state.tape : null;
  const inspectWork = loaded ? state.replay.inspectWork : defaultInspectWork;
  const readResource = loaded ? state.replay.readResource : defaultReadResource;
  const artifactRef = loaded ? state.artifactRef : null;
  const capability = loaded ? state.replay.capability : viewerShellCapability();
  useEffect(() => {
    if (model !== null || typeof window === 'undefined') return;
    delete (window as unknown as { __forgeaxRhiDebug?: RhiDebugViewerGlobal }).__forgeaxRhiDebug;
  }, [model]);
  const inner = isNarrow ? (
    <NarrowTabbedWorkspace />
  ) : (
    <DockviewWorkspace onRecovery={onRecovery} onLayoutActions={onLayoutActions} />
  );
  return (
    <main
      className="flex-1 min-h-0"
      {...{ [loadStatusAnchor()]: loaded ? 'loaded' : state.status }}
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
              isolatePasses,
              setIsolatePasses,
              ...(gpuTiming === undefined ? {} : { gpuTiming }),
              ...(measureGpuTiming === undefined ? {} : { measureGpuTiming }),
            }}
          >
            <SelectionProvider>
              <ViewerGlobalBridge
                model={model}
                inspectWork={inspectWork}
                readResource={readResource}
                artifactRef={artifactRef}
                capability={capability}
              />
              {inner}
            </SelectionProvider>
          </ViewerContext.Provider>
        ) : (
          <SelectionProvider>{inner}</SelectionProvider>
        )}
      </ViewModelContext.Provider>
    </main>
  );
}

function ViewerApp({
  locale,
  diagnosticsStatus,
  onRefreshStatus,
  onLocaleChange,
  onLiveCapture,
  onArmPlayRhiAndCapture,
}: {
  readonly locale: ViewerLocale;
  readonly diagnosticsStatus: DiagnosticsStatusSnapshot | null | undefined;
  readonly onRefreshStatus: (() => void) | undefined;
  readonly onLocaleChange: ((locale: ViewerLocale) => void) | undefined;
  readonly onLiveCapture: (() => Promise<LiveRhiCaptureOutcome>) | undefined;
  readonly onArmPlayRhiAndCapture: ArmPlayRhiHandler | undefined;
}) {
  const t = useViewerTranslation();
  const rootRef = useRef<HTMLElement>(null);
  const isNarrow = useNarrowContainer(rootRef);
  const [state, setState] = useState<AppState>({ status: 'empty' });
  const [compareState, setCompareState] = useState<CompareState>({ status: 'idle' });
  const [isDragOver, setIsDragOver] = useState(false);
  const [capturingLive, setCapturingLive] = useState(false);
  const [liveCaptureStage, setLiveCaptureStage] = useState<LiveRhiCaptureStage>('idle');
  const [liveCaptureSeconds, setLiveCaptureSeconds] = useState(0);
  const [liveGuidance, setLiveGuidance] = useState<LiveGuidanceBannerState | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [isolatePasses, setIsolatePassesState] = useState(false);
  const [gpuTiming, setGpuTiming] = useState<ViewerGpuTimingState | undefined>(undefined);
  const [gpuTimingErrorDismissed, setGpuTimingErrorDismissed] = useState(false);
  const timingAbortRef = useRef<AbortController | null>(null);
  const compareAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const compareInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const generationRef = useRef(0);
  const replayRef = useRef<ViewerReplay | null>(null);
  const [layoutRecovery, setLayoutRecovery] = useState<LayoutRecovery | null>(null);
  const [layoutActions, setLayoutActions] = useState<LayoutActions | null>(null);

  const replaceReplay = useCallback((replay: ViewerReplay | null) => {
    timingAbortRef.current?.abort();
    timingAbortRef.current = null;
    compareAbortRef.current?.abort();
    compareAbortRef.current = null;
    setCompareState({ status: 'idle' });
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
        status:
          replay.benchmarkPasses !== undefined || replay.timePasses !== undefined
            ? 'idle'
            : 'unavailable',
        tapeHasTimestamps: tapeContainsTimestamps(tape),
        timing: null,
        benchmark: null,
        isolate: false,
        error: null,
      });
      setIsolatePassesState(false);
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

  const runLiveCapture = useCallback(
    async (
      initialStage: 'starting-play' | 'restarting-play' | 'capturing',
      runner: () => Promise<LiveRhiCaptureOutcome>,
    ) => {
      if (capturingLive) return;
      setCapturingLive(true);
      setLiveCaptureStage(initialStage);
      setLiveCaptureSeconds(0);
      setLiveGuidance(null);
      setCopiedCommand(false);
      try {
        const outcome = await runner();
        if (!outcome.ok) {
          setLiveGuidance({
            code: outcome.code,
            hint: outcome.hint,
            ...(outcome.busy ? { busy: true } : {}),
            ...(!outcome.busy && outcome.canArmPlayRhi ? { canArmPlayRhi: true } : {}),
            ...(!outcome.busy && outcome.playRunning ? { playRunning: true } : {}),
            ...(!outcome.busy && outcome.startCommand !== undefined
              ? { startCommand: outcome.startCommand }
              : {}),
          });
          return;
        }
        const generation = ++generationRef.current;
        setLiveCaptureStage('loading-tape');
        setState({
          status: 'loading',
          fileName: outcome.name,
          source: outcome.source === 'view-play' ? 'view-play' : 'live',
        });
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
    },
    [capturingLive, installLoadedTape, replaceReplay],
  );

  const handleLiveCapture = useCallback(async () => {
    if (onLiveCapture === undefined) return;
    await runLiveCapture('capturing', onLiveCapture);
  }, [onLiveCapture, runLiveCapture]);

  const handleArmPlayRhiAndCapture = useCallback(async () => {
    if (onArmPlayRhiAndCapture === undefined) return;
    const initialStage = liveGuidance?.playRunning ? 'restarting-play' : 'starting-play';
    await runLiveCapture(initialStage, () =>
      onArmPlayRhiAndCapture((stage) => setLiveCaptureStage(stage)),
    );
  }, [liveGuidance?.playRunning, onArmPlayRhiAndCapture, runLiveCapture]);

  const activeBenchmarkPasses =
    state.status === 'loaded' ? state.replay.benchmarkPasses : undefined;
  const activeTimePasses = state.status === 'loaded' ? state.replay.timePasses : undefined;
  const measureGpuTiming = useMemo(() => {
    if (
      (activeBenchmarkPasses === undefined && activeTimePasses === undefined) ||
      state.status !== 'loaded'
    ) {
      return undefined;
    }
    const tapeHasTimestamps = tapeContainsTimestamps(state.tape);
    return (options?: { readonly isolate?: boolean }) => {
      const nextIsolate = options?.isolate ?? isolatePasses;
      if (options?.isolate !== undefined) setIsolatePassesState(options.isolate);
      timingAbortRef.current?.abort();
      const controller = new AbortController();
      timingAbortRef.current = controller;
      setGpuTimingErrorDismissed(false);
      setGpuTiming({
        status: 'measuring',
        tapeHasTimestamps,
        timing: null,
        benchmark: null,
        isolate: nextIsolate,
        error: null,
      });
      void runTimingMeasurement({
        benchmarkPasses: activeBenchmarkPasses,
        timePasses: activeTimePasses,
        isolate: nextIsolate,
        signal: controller.signal,
      })
        .then((outcome) => {
          if (controller.signal.aborted) return;
          setGpuTiming(
            outcome.ok
              ? {
                  status: 'ready',
                  tapeHasTimestamps,
                  timing: outcome.timing,
                  benchmark: outcome.benchmark,
                  isolate: outcome.benchmark?.isolate ?? nextIsolate,
                  error: null,
                }
              : {
                  status: 'error',
                  tapeHasTimestamps,
                  timing: null,
                  benchmark: null,
                  isolate: nextIsolate,
                  error: outcome.error,
                },
          );
        })
        .catch((cause) => {
          if (controller.signal.aborted) return;
          setGpuTiming({
            status: 'error',
            tapeHasTimestamps,
            timing: null,
            benchmark: null,
            isolate: nextIsolate,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        });
    };
  }, [activeBenchmarkPasses, activeTimePasses, isolatePasses, state]);

  const setIsolatePasses = useCallback(
    (next: boolean) => {
      setIsolatePassesState(next);
      if (gpuTiming?.status === 'ready' && measureGpuTiming !== undefined) {
        measureGpuTiming({ isolate: next });
      }
    },
    [gpuTiming?.status, measureGpuTiming],
  );

  const handleCompareFile = useCallback(
    async (file: File | undefined) => {
      if (file === undefined || state.status !== 'loaded') return;
      compareAbortRef.current?.abort();
      const controller = new AbortController();
      compareAbortRef.current = controller;
      setCompareState({ status: 'comparing', baselineName: file.name });
      const result = await compareBaselineFileWithCurrent({
        baselineFile: file,
        currentModel: state.model,
        currentReplay: state.replay,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (result.ok) setCompareState({ status: 'ready', summary: result.value });
      else setCompareState({ status: 'error', error: result.error });
    },
    [state],
  );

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
      ref={rootRef}
      className="rhi-viewer h-screen min-h-0 flex flex-col bg-background text-foreground"
      aria-label={t('dropArea')}
      {...{ [loadStatusAnchor()]: state.status }}
    >
      <div className="forgeax-appbar flex-wrap" role="toolbar" aria-label={t('tapeActions')}>
        <DiagnosticsStatusPill status={diagnosticsStatus} onRefresh={onRefreshStatus} />
        <div className="flex flex-wrap items-center gap-fx-8">
          {!isNarrow && <LayoutMenu actions={layoutActions} />}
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
            leadingIcon={<GitCompareArrows className="fx-icon" />}
            disabled={!loaded || compareState.status === 'comparing'}
            onClick={() => compareInputRef.current?.click()}
            {...{ [compareTapeAnchor()]: '' }}
          >
            {compareState.status === 'comparing' ? t('comparingTape') : t('compareTape')}
          </Button>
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
          <input
            ref={compareInputRef}
            type="file"
            accept=".rhitape,application/octet-stream"
            data-forgeax-rhi-compare-input="true"
            className="hidden"
            aria-label={t('compareTape')}
            onChange={(event) => {
              void handleCompareFile(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
        </div>
      </div>
      <ViewerStatusNotices
        state={state}
        compareState={compareState}
        onDismissCompare={() => {
          compareAbortRef.current?.abort();
          compareAbortRef.current = null;
          setCompareState({ status: 'idle' });
        }}
        liveGuidance={liveGuidance}
        capturingLive={capturingLive}
        onArmPlayRhiAndCapture={
          onArmPlayRhiAndCapture === undefined ? undefined : () => void handleArmPlayRhiAndCapture()
        }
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
      <ViewerWorkspaceSurface
        isNarrow={isNarrow}
        state={state}
        gpuTiming={gpuTiming}
        isolatePasses={isolatePasses}
        setIsolatePasses={setIsolatePasses}
        measureGpuTiming={measureGpuTiming}
        onRecovery={setLayoutRecovery}
        onLayoutActions={setLayoutActions}
      />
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
