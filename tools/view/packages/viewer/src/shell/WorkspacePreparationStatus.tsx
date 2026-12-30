import { Button, IconButton, useClipboardAction } from '@forgeax/view-components';
import { VIEW_PAGE_TYPES, VIEW_WORKSPACE_TAB_ID } from '@forgeax/view-workspace-core/contract';
import { reopenWorkspaceProject } from '@forgeax/view-workspace-core/workspace-recovery';
import { createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { AlertTriangle, Check, ChevronDown, ChevronUp, Copy, LoaderCircle, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from '../i18n';
import {
  deduplicateDiagnosticMessages,
  extractPreparationDiagnostic,
  formatPreparationSourcePath,
  packDiagnosticTitleKey,
} from './host-connection-detail';
import type { HostConnection } from './HostConnectionIndicator';
import type { WorkspaceRecoveryClient } from './WorkspaceProjectRecovery';

function shouldHideCornerPreparationCard(input: {
  connected: boolean;
  activePageType?: string;
  hasProjectRoot: boolean;
  failed: boolean;
  liveHotReloadPackSyntaxError: boolean;
  hasActiveScene: boolean;
  playRunning: boolean;
  statusPhase: string;
  active: boolean;
}): boolean {
  if (!input.connected || input.activePageType !== VIEW_PAGE_TYPES.scene || !input.hasProjectRoot) {
    return false;
  }
  if (input.failed) return !input.liveHotReloadPackSyntaxError;
  if (input.hasActiveScene || input.playRunning) return false;
  return input.statusPhase === 'preparing' || input.statusPhase === 'starting' || input.active;
}

/** Shell-owned feedback remains visible before the project document exists. */
export function WorkspacePreparationStatus({ client, connection, activePageType }: {
  client?: WorkspaceRecoveryClient;
  connection: HostConnection;
  activePageType?: string;
}) {
  const reader = useMemo(() => createWorkspaceStateReader(client), [client]);
  const workspace = useSyncExternalStore(reader.subscribe, reader.getSnapshot, reader.getSnapshot);
  const writeClipboard = useClipboardAction();
  const status = workspace?.projectStatus;
  const progress = status?.preparation;
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(true);
  const [now, setNow] = useState(Date.now);
  const [reopening, setReopening] = useState(false);
  const [copied, setCopied] = useState(false);
  const connected = connection.phase === 'connected';
  const active = status?.phase !== 'failed' && progress !== undefined && progress.operation !== 'scene-connection'
    && !['ready', 'failed', 'cancelled'].includes(progress.stage);
  const clockActive = connected && active;
  const visible = status !== undefined && status !== null && (
    status.phase === 'preparing' || status.phase === 'starting' || status.phase === 'failed' || progress?.stage === 'failed' || active
  );

  useEffect(() => () => reader.dispose(), [reader]);
  useEffect(() => { setExpanded(true); }, [status?.sessionId]);
  useEffect(() => {
    if (!visible || !clockActive) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [visible, clockActive, status?.sessionId]);

  if (!visible || !status || progress?.stage === 'cancelled') return null;
  const failed = status.phase === 'failed' || progress?.stage === 'failed';
  const diagnostic = failed ? extractPreparationDiagnostic(workspace) : null;
  const playRunning = Boolean(workspace?.play?.target?.targetId && workspace.play.phase !== 'stopped');
  const hasActiveScene = Boolean(
    workspace?.scenePreview?.target?.targetId
    || (workspace?.preview?.asset?.kind === 'scene' && workspace.preview.target?.targetId),
  );
  const liveHotReloadPackSyntaxError =
    Boolean(diagnostic?.isPackSource)
    && workspace?.workspaceTargetLost !== true
    && status.phase === 'running'
    && (hasActiveScene || playRunning);
  // When the Scene viewport already presents a full overlay (fatal failure,
  // empty-scene Pack preparation failure, or cold-start preparing progress),
  // avoid stacking a duplicate card in the bottom-right corner.
  if (shouldHideCornerPreparationCard({
    connected,
    activePageType,
    hasProjectRoot: Boolean(workspace?.project?.root),
    failed,
    liveHotReloadPackSyntaxError,
    hasActiveScene,
    playRunning,
    statusPhase: status.phase,
    active,
  })) {
    return null;
  }
  const stage = !connected ? 'offline' : failed ? 'failed' : progress?.stage === 'ready' || progress?.operation === 'scene-connection' || (!progress && status.phase === 'starting')
    ? 'connecting' : progress?.stage ?? 'preparing';
  const elapsed = progress && (active || failed) ? Math.max(0, Math.floor(((
    clockActive ? now : progress.updatedAt
  ) - progress.startedAt) / 1000)) : undefined;
  const failure = status.phase === 'failed' ? status.failure : undefined;
  const failureReason = typeof failure?.detail?.reason === 'string' ? failure.detail.reason : undefined;
  const failureMessages = diagnostic
    ? deduplicateDiagnosticMessages([diagnostic.diagnosticMessage, diagnostic.message, diagnostic.hint])
    : deduplicateDiagnosticMessages([failure?.expected, failure?.hint, failureReason]);
  const tasks = failed ? [] : (progress?.active ?? []);
  const title = diagnostic?.isPackSource
    ? t(packDiagnosticTitleKey(diagnostic))
    : t(`view.preparation.${stage}`);
  const operation = progress?.operation ? t(`view.preparation.operation.${progress.operation}`) : t('view.preparation.waiting');
  // Live hot-reload pack syntax errors auto-recover on save; only offer Reopen when the project itself failed.
  const canReopen = status.phase === 'failed' && connected && Boolean(client && (client.projectSession || client.reopenProject));
  const reopen = () => {
    if (!client || reopening) return;
    setReopening(true);
    const task = client.projectSession
      ? client.projectSession.reconnect()
      : reopenWorkspaceProject(client, { tabId: VIEW_WORKSPACE_TAB_ID });
    void Promise.resolve(task).catch(() => {}).finally(() => setReopening(false));
  };
  const copyDiagnostic = () => {
    if (!diagnostic?.copyText) return;
    void Promise.resolve(writeClipboard(diagnostic.copyText)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };

  return (
    <aside className="fx-workspace-preparation" data-failed={failed || undefined}
      data-expanded={expanded}
      data-active={connected && active || undefined} aria-label={t('view.preparation.label')}>
      <div className="fx-workspace-preparation__header">
        {failed ? <AlertTriangle className="fx-icon" aria-hidden /> : <LoaderCircle className="fx-icon fx-workspace-preparation__spinner" aria-hidden />}
        <span className="fx-workspace-preparation__title" role="status" aria-live="polite" title={title}>{title}</span>
        {elapsed !== undefined && <span className="fx-workspace-preparation__elapsed">{t('view.preparation.elapsed', { seconds: elapsed })}</span>}
        <IconButton variant="quiet" size="compact" label={t(expanded ? 'view.preparation.collapse' : 'view.preparation.expand')}
          icon={expanded ? <ChevronDown className="fx-icon" /> : <ChevronUp className="fx-icon" />}
          onClick={() => setExpanded(!expanded)} aria-expanded={expanded} />
      </div>
      {expanded && <div className="fx-workspace-preparation__body">
      {tasks[0] && <div className="fx-workspace-preparation__current" title={tasks[0].source}>
        <span className="fx-workspace-preparation__phase">{t(`view.preparation.task.${tasks[0].phase}`)}</span>{' '}
        <span className="fx-workspace-preparation__source">{formatPreparationSourcePath(tasks[0].source)}</span>
      </div>}
      {!tasks[0] && !failed && <div className="fx-workspace-preparation__current">{operation}</div>}
      {tasks[0]?.progress && <div className="fx-workspace-preparation__count">
        {t('view.preparation.variants', tasks[0].progress)}
      </div>}
      {!failed && progress && progress.activeCount > 1 && <div className="fx-workspace-preparation__count">
        {t('view.preparation.active', { count: progress.activeCount })}
      </div>}
      {(failure || diagnostic) && <div className="fx-workspace-preparation__failure" data-testid="preparation-diagnostic">
        {diagnostic?.location ? (
          <code className="fx-scene-viewport-overlay__location">{diagnostic.location}</code>
        ) : null}
        {failureMessages.map(message => <p key={message}>{message}</p>)}
      </div>}
      {(canReopen || diagnostic?.copyText) && <div className="fx-workspace-preparation__actions">
        {diagnostic?.copyText && (
          <Button
            variant="secondary"
            size="compact"
            leadingIcon={copied ? <Check className="fx-icon" aria-hidden /> : <Copy className="fx-icon" aria-hidden />}
            onClick={copyDiagnostic}
          >
            {copied ? t('view.preparation.copiedDiagnostics') : t('view.preparation.copyDiagnostics')}
          </Button>
        )}
        {canReopen && (
          <Button
            variant="primary"
            size="compact"
            disabled={reopening}
            loading={reopening}
            leadingIcon={<RefreshCw className="fx-icon" aria-hidden />}
            data-testid="preparation-reopen-project"
            onClick={reopen}
          >
            {reopening ? t('view.projectRecovery.busy') : t('view.preparation.reopen')}
          </Button>
        )}
      </div>}
      {(tasks.length > 0 || (progress?.recent?.length ?? 0) > 0 || diagnostic?.code || failure?.code) && (
        <div className="fx-workspace-preparation__details">
          {tasks.map(task => <div className="fx-workspace-preparation__task" key={task.source} title={task.source}>
            <span className="fx-workspace-preparation__phase">{t(`view.preparation.task.${task.phase}`)}</span>
            <span className="fx-workspace-preparation__source">{formatPreparationSourcePath(task.source)}</span>
          </div>)}
          {(progress?.recent ?? []).map(task => <div className="fx-workspace-preparation__task" key={task.source} title={task.source}>
            <Check className="fx-icon" aria-hidden />
            <span className="fx-workspace-preparation__source">{formatPreparationSourcePath(task.source)}</span>
            {task.cacheHit && <span className="fx-workspace-preparation__badge">{t('view.preparation.cached')}</span>}
          </div>)}
          {(diagnostic?.code || failure?.code) && <code>{diagnostic?.code ?? failure?.code}</code>}
        </div>
      )}
      </div>}
    </aside>
  );
}
