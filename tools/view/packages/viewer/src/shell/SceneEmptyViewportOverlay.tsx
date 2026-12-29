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
import { AlertTriangle, Check, Copy, FolderOpen, Play, RefreshCw, WifiOff } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from '../i18n';
import {
  deduplicateDiagnosticMessages,
  extractPreparationDiagnostic,
  formatPackSourceDiagnostic,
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
  const showOffline = isScenePage && !connected && (
    !browserOnline || (effectiveConnection.phase === 'disconnected' && (hadConnectedRef.current || Boolean(workspace?.project?.root)))
  );
  const showDeviceLost = !showOffline && isScenePage && connected && viewportHealth?.kind === 'device-lost';
  const showPlayFailed = !showOffline && !showDeviceLost && isScenePage && connected && viewportHealth?.kind === 'play-failed';
  const showFailed = !showOffline && !showDeviceLost && !showPlayFailed && isScenePage && connected && Boolean(workspace?.project?.root) && failed;
  const showEmptyGuidance = !showOffline && !showDeviceLost && !showPlayFailed && !showFailed && isScenePage && connected
    && Boolean(workspace?.project?.root)
    && projectPhase === 'running'
    && !hasActiveScene
    && !playRunning;
  const active = showOffline || showDeviceLost || showPlayFailed || showFailed || showEmptyGuidance;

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

  const testId = showOffline
    ? 'viewport-offline-overlay'
    : showDeviceLost
      ? 'viewport-device-lost-overlay'
      : showPlayFailed
        ? 'viewport-play-failed-overlay'
        : showFailed
          ? 'scene-viewport-failed-overlay'
          : 'scene-viewport-empty-overlay';

  const overlayState = showOffline
    ? 'offline'
    : showDeviceLost
      ? 'device-lost'
      : showPlayFailed
        ? 'play-failed'
        : showFailed
          ? 'failed'
          : 'empty';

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
