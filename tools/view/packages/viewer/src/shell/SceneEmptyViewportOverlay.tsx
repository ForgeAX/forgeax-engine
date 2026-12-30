import { Button, EmptyState, useClipboardAction, useOverlayRoot } from '@forgeax/view-components';
import { VIEW_PAGE_TYPES, VIEW_WORKSPACE_TAB_ID, type WorkspaceState } from '@forgeax/view-workspace-core/contract';
import {
  clearRendererHealth,
  extractWorkspaceViewportHealth,
  formatDeviceLostReason,
  formatPlayFailureAlert,
  getRendererHealth,
  isDeviceLostError,
  isPlayStartupError,
  RENDERER_STATUS_PROTOCOL,
  reportRendererHealth,
  subscribeRendererHealth,
} from '@forgeax/view-workspace-core/renderer-health';
import { reopenWorkspaceProject } from '@forgeax/view-workspace-core/workspace-recovery';
import { createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { AlertTriangle, Check, Copy, FolderOpen, LoaderCircle, Play, RefreshCw, WifiOff } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '../i18n';
import {
  deduplicateDiagnosticMessages,
  extractPreparationDiagnostic,
  formatPackSourceDiagnostic,
  formatPreparationSourcePath,
  isWorkspaceProjectFailed,
  packDiagnosticTitleKey,
  resolveEffectiveHostConnection,
} from './host-connection-detail';
import { useBrowserOnlineStatus, type HostConnection } from './HostConnectionIndicator';
import type { WorkspaceRecoveryClient } from './WorkspaceProjectRecovery';

type OverlayRect = { left: number; top: number; width: number; height: number };

/**
 * Theme-aware Scene viewport overlay for empty code-driven startups, failed project/pack states,
 * Play startup failures, offline interruptions, and non-silent WebGPU device-lost alerts.
 * Sits over `[data-forgeax-view-workspace="targets"]` (below the Play toolbar) so dark mode
 * never flashes a raw white iframe background and users always have an explicit next action.
 */
function resolveOverlayFailureSummary(
  workspace: WorkspaceState | null | undefined,
  diagnostic: ReturnType<typeof formatPackSourceDiagnostic> | null,
) {
  const failure = workspace?.projectStatus?.phase === 'failed' ? workspace.projectStatus.failure : undefined;
  const fallbackDiagnostic = !diagnostic && failure ? formatPackSourceDiagnostic(failure, workspace?.project?.root) : null;
  const resolvedDiagnostic = diagnostic ?? fallbackDiagnostic;
  const failureDetail = typeof failure?.detail?.reason === 'string'
    ? failure.detail.reason
    : resolvedDiagnostic?.diagnosticMessage ?? resolvedDiagnostic?.message ?? failure?.hint ?? failure?.expected;
  return { failure, resolvedDiagnostic, failureDetail };
}

type OverlayMode = 'offline' | 'device-lost' | 'play-failed' | 'failed' | 'preparing' | 'empty' | 'none';

const OVERLAY_TEST_IDS: Record<Exclude<OverlayMode, 'none'>, string> = {
  offline: 'viewport-offline-overlay',
  'device-lost': 'viewport-device-lost-overlay',
  'play-failed': 'viewport-play-failed-overlay',
  failed: 'scene-viewport-failed-overlay',
  preparing: 'scene-viewport-preparing-overlay',
  empty: 'scene-viewport-empty-overlay',
};

function hasActiveScenePreparation(workspace: WorkspaceState | null | undefined): boolean {
  const prepProgress = workspace?.projectStatus?.preparation;
  if (!prepProgress || prepProgress.operation === 'scene-connection') return false;
  return !['ready', 'failed', 'cancelled'].includes(prepProgress.stage);
}

function resolveOverlayMode(input: {
  isScenePage: boolean;
  connected: boolean;
  browserOnline: boolean;
  hadConnected: boolean;
  connectionPhase: string;
  hasProjectRoot: boolean;
  viewportHealthKind?: string;
  failed: boolean;
  projectPhase?: string;
  hasActiveScene: boolean;
  playRunning: boolean;
  activePrep: boolean;
}): OverlayMode {
  if (!input.isScenePage) return 'none';
  if (!input.connected) {
    const showOffline =
      !input.browserOnline || (input.connectionPhase === 'disconnected' && (input.hadConnected || input.hasProjectRoot));
    return showOffline ? 'offline' : 'none';
  }
  if (input.viewportHealthKind === 'device-lost') return 'device-lost';
  if (input.viewportHealthKind === 'play-failed') return 'play-failed';
  if (!input.hasProjectRoot) return 'none';
  if (input.failed) return 'failed';
  if (input.hasActiveScene || input.playRunning) return 'none';
  if (input.projectPhase === 'preparing' || input.projectPhase === 'starting' || input.activePrep) {
    return 'preparing';
  }
  return input.projectPhase === 'running' ? 'empty' : 'none';
}

function usePreparationElapsed(showPreparing: boolean, startedAt: number | undefined, sessionId: string | undefined) {
  const [prepNow, setPrepNow] = useState(Date.now);
  useEffect(() => {
    if (!showPreparing) return undefined;
    setPrepNow(Date.now());
    const timer = setInterval(() => setPrepNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [showPreparing, sessionId]);
  return startedAt === undefined ? undefined : Math.max(0, Math.floor((prepNow - startedAt) / 1000));
}

function PreparingViewportContent({
  workspace,
  elapsed,
  t,
}: {
  workspace: WorkspaceState | null | undefined;
  elapsed: number | undefined;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const status = workspace?.projectStatus;
  const progress = status?.preparation;
  const task = progress?.active?.[0];
  const stage = progress?.stage === 'ready' || progress?.operation === 'scene-connection' || (!progress && status?.phase === 'starting')
    ? 'connecting'
    : progress?.stage ?? 'preparing';
  const title = t(`view.preparation.${stage}`);
  const operation = progress?.operation ? t(`view.preparation.operation.${progress.operation}`) : t('view.preparation.waiting');
  const ratio = task?.progress && task.progress.total > 0
    ? Math.max(4, Math.min(100, Math.round((task.progress.completed / task.progress.total) * 100)))
    : undefined;
  const metaParts: string[] = [];
  if (elapsed !== undefined) metaParts.push(t('view.preparation.elapsed', { seconds: elapsed }));
  if (progress && progress.activeCount > 1) metaParts.push(t('view.preparation.active', { count: progress.activeCount }));
  if (task?.progress) metaParts.push(t('view.preparation.variants', task.progress));

  return (
    <EmptyState
      role="status"
      icon={<LoaderCircle className="fx-icon fx-scene-viewport-overlay__spinner" aria-hidden />}
      title={title}
      description={(
        <div className="fx-scene-viewport-overlay__preparing">
          <div className="fx-scene-viewport-overlay__progress" aria-hidden="true">
            <div
              className={`fx-scene-viewport-overlay__progress-bar${ratio === undefined ? ' is-indeterminate' : ''}`}
              style={ratio === undefined ? undefined : { width: `${ratio}%` }}
            />
          </div>
          <span className="fx-scene-viewport-overlay__prep-meta" title={task?.source ?? operation}>
            {task ? `${t(`view.preparation.task.${task.phase}`)} ${formatPreparationSourcePath(task.source)}` : operation}
          </span>
          {metaParts.length > 0 && (
            <span className="fx-scene-viewport-overlay__prep-meta">{metaParts.join(' · ')}</span>
          )}
        </div>
      )}
    />
  );
}

export function SceneEmptyViewportOverlay({
  activePageType,
  client,
  connection,
  onOpenContentBrowser,
}: {
  activePageType?: string;
  client?: WorkspaceRecoveryClient;
  connection: HostConnection;
  onOpenContentBrowser: () => void;
}) {
  const { t } = useTranslation();
  const overlayRoot = useOverlayRoot();
  const writeClipboard = useClipboardAction();
  const browserOnline = useBrowserOnlineStatus();
  const hadConnectedRef = useRef(connection.phase === 'connected');
  if (connection.phase === 'connected') hadConnectedRef.current = true;
  const effectiveConnection = resolveEffectiveHostConnection(connection, {
    hadConnected: hadConnectedRef.current,
    browserOnline,
    offlineDetail: t('view.hostConnection.browserOffline'),
  });
  const reader = useMemo(() => createWorkspaceStateReader(client), [client]);
  const workspace = useSyncExternalStore(reader.subscribe, reader.getSnapshot, reader.getSnapshot);
  const rendererHealth = useSyncExternalStore(
    subscribeRendererHealth,
    getRendererHealth,
    getRendererHealth,
  );
  const [rect, setRect] = useState<OverlayRect | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const wasOfflineRef = useRef(!browserOnline);

  useEffect(() => () => reader.dispose(), [reader]);

  const prevPlayPhaseRef = useRef<string | undefined>(workspace?.play?.phase);
  useEffect(() => {
    const prevPhase = prevPlayPhaseRef.current;
    const nextPhase = workspace?.play?.phase;
    prevPlayPhaseRef.current = nextPhase;
    if (
      nextPhase === 'running'
      || (prevPhase !== undefined && prevPhase !== 'stopped' && (nextPhase === undefined || nextPhase === 'stopped'))
    ) {
      clearRendererHealth(undefined, 'play-failed');
    }
  }, [workspace?.play?.phase]);

  useEffect(() => {
    const previouslyOffline = wasOfflineRef.current;
    wasOfflineRef.current = !browserOnline;
    if (previouslyOffline && browserOnline) {
      if (connection.phase === 'disconnected') {
        connection.onReconnect?.();
      } else if (client && (workspace?.workspaceTargetLost || workspace?.projectStatus?.phase === 'failed')) {
        const task = client.projectSession
          ? client.projectSession.reconnect()
          : reopenWorkspaceProject(client, { tabId: VIEW_WORKSPACE_TAB_ID });
        void Promise.resolve(task).catch(() => {});
      }
    }
  }, [browserOnline, client, connection, workspace?.projectStatus?.phase, workspace?.workspaceTargetLost]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onDeviceLost = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      reportRendererHealth({
        kind: 'device-lost',
        code: 'device-lost',
        reason: formatDeviceLostReason(detail),
      });
    };
    const onMessage = (event: MessageEvent<unknown>) => {
      const data = event.data as {
        protocol?: unknown;
        state?: unknown;
        error?: unknown;
        targetId?: unknown;
      } | null;
      if (!data || typeof data !== 'object' || data.protocol !== RENDERER_STATUS_PROTOCOL) return;
      const statusTargetId = typeof data.targetId === 'string' ? data.targetId : undefined;
      if (data.state === 'device-lost' || isDeviceLostError(data.error)) {
        reportRendererHealth({
          kind: 'device-lost',
          code: 'device-lost',
          reason: formatDeviceLostReason(data.error),
          ...(statusTargetId ? { targetId: statusTargetId } : {}),
        });
      } else if (
        data.state === 'failed'
        || data.state === 'plugin-startup-failed'
        || isPlayStartupError(data.error)
      ) {
        reportRendererHealth(formatPlayFailureAlert(data.error ?? data, { targetId: statusTargetId }));
      } else if (data.state === 'ready' && !data.error) {
        clearRendererHealth(statusTargetId);
      }
    };
    window.addEventListener('forgeax:device-lost', onDeviceLost);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('forgeax:device-lost', onDeviceLost);
      window.removeEventListener('message', onMessage);
    };
  }, []);

  const isScenePage = activePageType === VIEW_PAGE_TYPES.scene;
  const connected = effectiveConnection.phase === 'connected';
  const projectPhase = workspace?.projectStatus?.phase ?? workspace?.projectPhase;
  const playRunning = Boolean(workspace?.play?.target?.targetId && workspace.play.phase !== 'stopped');
  const hasActiveScene = Boolean(
    workspace?.scenePreview?.target?.targetId
    || (workspace?.preview?.asset?.kind === 'scene' && workspace.preview.target?.targetId),
  );
  const prepDiagnostic = extractPreparationDiagnostic(workspace);
  const liveHotReloadPackSyntaxError =
    Boolean(prepDiagnostic?.isPackSource)
    && workspace?.workspaceTargetLost !== true
    && workspace?.projectStatus?.phase === 'running'
    && (hasActiveScene || playRunning);
  const failed = !liveHotReloadPackSyntaxError && (
    Boolean(workspace?.workspaceTargetLost) || isWorkspaceProjectFailed(workspace)
  );
  const viewportHealth = extractWorkspaceViewportHealth(workspace, rendererHealth);
  const overlayState = resolveOverlayMode({
    isScenePage,
    connected,
    browserOnline,
    hadConnected: hadConnectedRef.current,
    connectionPhase: effectiveConnection.phase,
    hasProjectRoot: Boolean(workspace?.project?.root),
    viewportHealthKind: viewportHealth?.kind,
    failed,
    projectPhase,
    hasActiveScene,
    playRunning,
    activePrep: hasActiveScenePreparation(workspace),
  });
  const showOffline = overlayState === 'offline';
  const showDeviceLost = overlayState === 'device-lost';
  const showPlayFailed = overlayState === 'play-failed';
  const showFailed = overlayState === 'failed';
  const showPreparing = overlayState === 'preparing';
  const active = overlayState !== 'none';
  const prepElapsed = usePreparationElapsed(
    showPreparing,
    workspace?.projectStatus?.preparation?.startedAt,
    workspace?.projectStatus?.sessionId,
  );

  useLayoutEffect(() => {
    if (!active || typeof document === 'undefined') {
      setRect(null);
      return undefined;
    }
    const locateTarget = (): HTMLElement | null => {
      const page = document.querySelector<HTMLElement>('[data-forgeax-view-dock-page="scene"].is-active');
      if (!page) return null;
      return page.querySelector<HTMLElement>('[data-forgeax-view-workspace="targets"]')
        ?? page.querySelector<HTMLElement>('.fx-view-viewport-surface');
    };
    let observed: HTMLElement | null = null;
    const measure = () => {
      const target = locateTarget();
      if (target !== observed) {
        if (observed) resizeObserver?.unobserve(observed);
        observed = target;
        if (observed) resizeObserver?.observe(observed);
      }
      const bounds = target?.getBoundingClientRect();
      if (bounds && bounds.width > 0 && bounds.height > 0) {
        const next: OverlayRect = {
          left: Math.round(bounds.left),
          top: Math.round(bounds.top),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
        };
        setRect((current) =>
          current && current.left === next.left && current.top === next.top
            && current.width === next.width && current.height === next.height
            ? current : next,
        );
      } else {
        setRect((current) => (current === null ? current : null));
      }
    };
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    const mutationObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(measure)
      : undefined;
    const page = document.querySelector<HTMLElement>('[data-forgeax-view-dock-page="scene"]');
    if (page) mutationObserver?.observe(page, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [active]);

  if (!active || !rect || typeof document === 'undefined') return null;

  const diagnostic = showFailed ? prepDiagnostic : null;
  const { failure, resolvedDiagnostic, failureDetail: rawFailureDetail } = resolveOverlayFailureSummary(workspace, diagnostic);
  const failureDetail = rawFailureDetail ?? t('view.projectRecovery.description');
  const diagnosticLines = resolvedDiagnostic
    ? deduplicateDiagnosticMessages([resolvedDiagnostic.diagnosticMessage, resolvedDiagnostic.message, resolvedDiagnostic.hint])
    : [];

  const copyDiagnostics = (text: string) => {
    void Promise.resolve(writeClipboard(text)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };

  const triggerReopen = () => {
    if (!client || busy) return;
    setBusy(true);
    clearRendererHealth();
    const task = client.projectSession
      ? client.projectSession.reconnect()
      : reopenWorkspaceProject(client, { tabId: VIEW_WORKSPACE_TAB_ID });
    void Promise.resolve(task).catch(() => {}).finally(() => setBusy(false));
  };

  const triggerPlayOrSceneRecovery = async () => {
    if (busy) return;
    setBusy(true);
    clearRendererHealth();
    try {
      const activePlay = workspace?.play;
      if (playRunning || showPlayFailed || activePlay?.target?.targetId) {
        if (activePlay?.target?.targetId && client?.call) {
          await client.call(
            'play.stop',
            {
              targetId: activePlay.target.targetId,
              ...(activePlay.target.generation === undefined ? {} : { targetGeneration: activePlay.target.generation }),
            },
            { reportError: false },
          ).catch(() => {});
        } else {
          const stopButton = document.querySelector<HTMLButtonElement>(
            '[data-forgeax-view-dock-page="scene"].is-active [data-action="scene.stop"]',
          );
          stopButton?.click();
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        const playButton = document.querySelector<HTMLButtonElement>(
          '[data-forgeax-view-dock-page="scene"].is-active [data-action="scene.play"]',
        );
        if (playButton) {
          playButton.click();
          return;
        }
        if (client?.call && workspace?.project?.id) {
          await client.call('play.start', { projectId: workspace.project.id }).catch(() => {});
          return;
        }
      }
      if (!client) return;
      const task = client.projectSession
        ? client.projectSession.reconnect()
        : reopenWorkspaceProject(client, { tabId: VIEW_WORKSPACE_TAB_ID });
      await Promise.resolve(task).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  const triggerOfflineReconnect = () => {
    if (busy) return;
    setBusy(true);
    try {
      effectiveConnection.onReconnect?.();
    } finally {
      setTimeout(() => setBusy(false), 300);
    }
  };

  const triggerPlay = () => {
    const playButton = document.querySelector<HTMLButtonElement>(
      '[data-forgeax-view-dock-page="scene"].is-active [data-action="scene.play"], [data-forgeax-view-dock-page="scene"].is-active [data-testid="play-toggle"]',
    );
    playButton?.click();
  };

  const testId = OVERLAY_TEST_IDS[overlayState as Exclude<OverlayMode, 'none'>];

  return createPortal(
    <div
      className="fx-scene-viewport-overlay fx-ui"
      data-testid={testId}
      data-state={overlayState}
      style={{
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      }}
    >
      {showOffline ? (
        <EmptyState
          role="alert"
          icon={<WifiOff className="fx-icon fx-scene-viewport-overlay__error-icon" aria-hidden />}
          title={t('view.offlineOverlay.title')}
          description={(
            <div className="fx-scene-viewport-overlay__diagnostic">
              <div className="fx-scene-viewport-overlay__diagnostic-meta">
                <code className="fx-scene-viewport-overlay__code">
                  {!browserOnline ? 'network-offline' : 'host-disconnected'}
                </code>
              </div>
              <p className="fx-scene-viewport-overlay__message">
                {effectiveConnection.detail ?? t('view.offlineOverlay.description')}
              </p>
            </div>
          )}
          action={(
            <div className="fx-scene-viewport-overlay__actions">
              <Button
                variant="primary"
                size="compact"
                disabled={busy || effectiveConnection.reconnectBusy}
                loading={busy || effectiveConnection.reconnectBusy}
                data-testid="offline-retry"
                leadingIcon={<RefreshCw className="fx-icon" aria-hidden />}
                onClick={triggerOfflineReconnect}
              >
                {busy || effectiveConnection.reconnectBusy
                  ? t('view.offlineOverlay.retrying')
                  : t('view.offlineOverlay.retry')}
              </Button>
            </div>
          )}
        />
      ) : (showDeviceLost || showPlayFailed) && viewportHealth ? (
        <EmptyState
          role="alert"
          icon={<AlertTriangle className="fx-icon fx-scene-viewport-overlay__error-icon" aria-hidden />}
          title={showPlayFailed ? t('view.playFailed.title') : t('view.deviceLost.title')}
          description={(
            <div className="fx-scene-viewport-overlay__diagnostic">
              <div className="fx-scene-viewport-overlay__diagnostic-meta">
                <code className="fx-scene-viewport-overlay__code">{viewportHealth.code}</code>
              </div>
              <p className="fx-scene-viewport-overlay__message">
                {viewportHealth.reason
                  || t(showPlayFailed ? 'view.playFailed.description' : 'view.deviceLost.description')}
              </p>
              {viewportHealth.hint && viewportHealth.hint !== viewportHealth.reason ? (
                <span>{viewportHealth.hint}</span>
              ) : null}
            </div>
          )}
          action={(
            <div className="fx-scene-viewport-overlay__actions">
              <Button
                variant="primary"
                size="compact"
                disabled={busy}
                loading={busy}
                data-testid={showPlayFailed ? 'play-failed-retry' : 'device-lost-retry'}
                leadingIcon={<RefreshCw className="fx-icon" aria-hidden />}
                onClick={() => void triggerPlayOrSceneRecovery()}
              >
                {busy
                  ? t(showPlayFailed ? 'view.playFailed.retrying' : 'view.deviceLost.retrying')
                  : showPlayFailed
                    ? t('view.playFailed.retry')
                    : playRunning
                      ? t('view.deviceLost.retryPlay')
                      : t('view.deviceLost.retry')}
              </Button>
              <Button
                variant="secondary"
                size="compact"
                leadingIcon={copied ? <Check className="fx-icon" aria-hidden /> : <Copy className="fx-icon" aria-hidden />}
                onClick={() => copyDiagnostics(
                  [
                    `code: ${viewportHealth.code}`,
                    `reason: ${viewportHealth.reason}`,
                    ...(viewportHealth.hint ? [`hint: ${viewportHealth.hint}`] : []),
                    ...(viewportHealth.targetId ? [`target: ${viewportHealth.targetId}`] : []),
                    ...(viewportHealth.details ? ['', viewportHealth.details] : []),
                  ].join('\n'),
                )}
              >
                {copied ? t('view.preparation.copiedDiagnostics') : t('view.preparation.copyDiagnostics')}
              </Button>
            </div>
          )}
        />
      ) : showFailed ? (
        <EmptyState
          role="alert"
          icon={<AlertTriangle className="fx-icon fx-scene-viewport-overlay__error-icon" aria-hidden />}
          title={resolvedDiagnostic?.isPackSource ? t(packDiagnosticTitleKey(resolvedDiagnostic)) : t('view.preparation.failed')}
          description={resolvedDiagnostic ? (
            <div className="fx-scene-viewport-overlay__diagnostic" data-testid="scene-preparation-diagnostic">
              <div className="fx-scene-viewport-overlay__diagnostic-meta">
                <code className="fx-scene-viewport-overlay__code">{resolvedDiagnostic.code}</code>
                {resolvedDiagnostic.location ? (
                  <code className="fx-scene-viewport-overlay__location">{resolvedDiagnostic.location}</code>
                ) : null}
              </div>
              <pre className="fx-scene-viewport-overlay__message">
                {diagnosticLines[0] ?? resolvedDiagnostic.diagnosticMessage ?? resolvedDiagnostic.message}
              </pre>
              {diagnosticLines.slice(1).map((line) => (
                <span key={line}>{line}</span>
              ))}
            </div>
          ) : failureDetail}
          action={(
            <div className="fx-scene-viewport-overlay__actions">
              {resolvedDiagnostic ? (
                <Button
                  variant="secondary"
                  size="compact"
                  leadingIcon={copied ? <Check className="fx-icon" aria-hidden /> : <Copy className="fx-icon" aria-hidden />}
                  onClick={() => copyDiagnostics(resolvedDiagnostic.copyText)}
                >
                  {copied ? t('view.preparation.copiedDiagnostics') : t('view.preparation.copyDiagnostics')}
                </Button>
              ) : null}
              <Button
                variant="primary"
                size="compact"
                disabled={busy}
                loading={busy}
                leadingIcon={<RefreshCw className="fx-icon" aria-hidden />}
                onClick={triggerReopen}
              >
                {busy ? t('view.projectRecovery.busy') : t('view.preparation.reopen')}
              </Button>
            </div>
          )}
        />
      ) : showPreparing ? (
        <PreparingViewportContent workspace={workspace} elapsed={prepElapsed} t={t} />
      ) : (
        <EmptyState
          icon={<Play className="fx-icon" aria-hidden />}
          title={t('view.sceneEmpty.title')}
          description={t('view.sceneEmpty.description')}
          action={(
            <div className="fx-scene-viewport-overlay__actions">
              <Button
                variant="primary"
                size="compact"
                leadingIcon={<Play className="fx-icon" aria-hidden />}
                onClick={triggerPlay}
              >
                {t('view.sceneEmpty.play')}
              </Button>
              <Button
                variant="secondary"
                size="compact"
                leadingIcon={<FolderOpen className="fx-icon" aria-hidden />}
                onClick={onOpenContentBrowser}
              >
                {t('view.sceneEmpty.openContentBrowser')}
              </Button>
            </div>
          )}
        />
      )}
    </div>,
    overlayRoot ?? document.body,
  );
}
