import type { WorkspaceState } from '@forgeax/view-workspace-core/contract';
import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import { Button, Dialog, Field, Text, TextInput, Tooltip } from '@forgeax/view-components';
import { RefreshCw, FolderOpen } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';

import { VIEW_WORKSPACE_TAB_ID } from '@forgeax/view-workspace-core/contract';
import {
  reopenWorkspaceProject,
  shouldOfferWorkspaceRecovery,
} from '@forgeax/view-workspace-core/workspace-recovery';
import { createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';

import { useTranslation } from '../i18n';
import {
  clearRendererHealth,
  extractWorkspaceViewportHealth,
  getRendererHealth,
  subscribeRendererHealth,
} from '@forgeax/view-workspace-core/renderer-health';
import { HeaderPersistentStatusTooltip } from './header-persistent-status-tooltip';
import {
  extractPreparationDiagnostic,
  isWorkspaceProjectFailed,
  packDiagnosticTitleKey,
  resolveEffectiveHostConnection,
  shouldShowWorkspaceProjectChooser,
} from './host-connection-detail';
import {
  HostConnectionAnchoredStatus,
  HostConnectionIndicator,
  useBrowserOnlineStatus,
  type HostConnection,
} from './HostConnectionIndicator';

export type WorkspaceSnapshot = WorkspaceState;
export type WorkspaceRecoveryClient = Pick<ViewWorkspaceClient, 'projectSession' | 'subscribe' | 'getState' | 'reopenProject' | 'openProject' | 'listAssets' | 'listProjects' | 'browseProjects' | 'registerProject'> & {
  call?: ViewWorkspaceClient['call'];
};

const EMPTY_PROJECT_SESSION = { snapshot: {}, busy: false, error: null, restoring: false } as const;

export function useProjectSessionState(client?: WorkspaceRecoveryClient) {
  const session = client?.projectSession;
  const subscribe = useCallback((listener: () => void) => session?.subscribe(listener) ?? (() => {}), [session]);
  const getSnapshot = useCallback(() => session?.getSnapshot() ?? EMPTY_PROJECT_SESSION, [session]);
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_PROJECT_SESSION);
}

function useWorkspaceRecovery(client?: WorkspaceRecoveryClient) {
  const reader = useMemo(() => createWorkspaceStateReader(client), [client]);
  const rawSnapshot = useSyncExternalStore(
    reader.subscribe,
    reader.getSnapshot,
    reader.getSnapshot,
  );
  const hydrated = Boolean(client && rawSnapshot !== null);
  const snapshot = (rawSnapshot ?? {}) as WorkspaceSnapshot;
  const sessionState = useProjectSessionState(client);
  const [localBusy, setBusy] = useState(false);
  const [localError, setError] = useState<string | null>(null);
  const busy = client?.projectSession ? sessionState.busy : localBusy;
  const error = client?.projectSession ? sessionState.error : localError;
  const [staleTarget, setStaleTarget] = useState(false);
  const [projectRoot, setProjectRoot] = useState(() => globalThis.location
    ? new URL(globalThis.location.href).searchParams.get('project') ?? '' : '');

  useEffect(() => () => reader.dispose(), [reader]);

  const projectFailed = isWorkspaceProjectFailed(snapshot);
  useEffect(() => {
    if (!client || client.projectSession) return;
    if (snapshot.workspaceTargetLost === true || projectFailed) {
      setStaleTarget(false);
      return;
    }
    const projectId = snapshot.project?.id;
    const root = snapshot.project?.root;
    if (!projectId || !root || typeof client.listAssets !== 'function') return;
    let cancelled = false;
    void client
      .listAssets(projectId, { tabId: VIEW_WORKSPACE_TAB_ID })
      .catch((caught) => {
        if (!cancelled && shouldOfferWorkspaceRecovery(caught)) setStaleTarget(true);
      });
    return () => {
      cancelled = true;
    };
  }, [client, projectFailed, snapshot.project?.id, snapshot.project?.root, snapshot.workspaceTargetLost]);

  useEffect(() => {
    if (!projectFailed && snapshot.workspaceTargetLost !== true) {
      setError(null);
      setStaleTarget(false);
    }
  }, [projectFailed, snapshot.workspaceTargetLost]);

  // Renderer and preparation failures retain their diagnostics in the workspace
  // overlays; header lost-session recovery only applies when the workspace target
  // itself is lost or mismatched.
  const visible =
    typeof snapshot.project?.root === 'string'
    && !projectFailed
    && (snapshot.workspaceTargetLost === true || staleTarget || (
      !client?.projectSession && snapshot.projectTarget?.url && globalThis.location
      && snapshot.projectTarget.url.split('#')[0] !== globalThis.location.href.split('#')[0]
    ));

  const onReconnect = useCallback(async () => {
    if (!client || busy) return;
    if (client.projectSession) { await client.projectSession.reconnect(); return; }
    setBusy(true);
    setError(null);
    try {
      await reopenWorkspaceProject(client, { tabId: VIEW_WORKSPACE_TAB_ID });
      setStaleTarget(false);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
    } finally {
      setBusy(false);
    }
  }, [busy, client]);

  const onOpenProject = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!client?.openProject || busy || !projectRoot.trim()) return;
    if (client.projectSession) { void client.projectSession.open(projectRoot.trim()); return; }
    setBusy(true);
    setError(null);
    void client.openProject(projectRoot.trim(), { tabId: VIEW_WORKSPACE_TAB_ID })
      .then(() => setStaleTarget(false))
      .catch(caught => setError(caught instanceof Error ? caught.message : String(caught)))
      .finally(() => setBusy(false));
  }, [busy, client, projectRoot]);

  return {
    snapshot,
    hydrated,
    visible,
    busy,
    error,
    restoring: sessionState.restoring,
    projectRoot,
    setProjectRoot,
    onOpenProject,
    onReconnect,
  };
}

function resolveProjectPillPresentation(input: {
  snapshot: WorkspaceSnapshot;
  browserOnline: boolean;
  offline: boolean;
  viewportHealthKind?: string;
  t: (key: string) => string;
}) {
  const projectPhase = input.snapshot.projectStatus?.phase ?? input.snapshot.projectPhase;
  const playPhase = input.snapshot.play?.phase;
  const displayProjectPhase = projectPhase === 'running'
    ? (playPhase === 'running' ? 'running' : 'ready')
    : projectPhase;
  const degradedPhaseLabel = !input.browserOnline || input.offline
    ? input.t('view.hostConnection.disconnectedShort')
    : input.viewportHealthKind === 'device-lost'
      ? input.t('view.deviceLost.short')
      : input.viewportHealthKind === 'play-failed'
        ? input.t('view.playFailed.short')
        : undefined;
  const phaseLabel = degradedPhaseLabel
    ?? (displayProjectPhase ? input.t(`view.projectPhase.${displayProjectPhase}`) : undefined);
  const failed = Boolean(degradedPhaseLabel || projectPhase === 'failed');
  const projectName = input.snapshot.project?.name ?? '';
  const title = phaseLabel ? `${projectName} · ${phaseLabel}` : projectName;
  return { phaseLabel, failed, title };
}

/** One chooser for unbound startup, explicit switching and service recovery. */
export function WorkspaceProjectChooser({ client, connection, launcher, requiresProject }: {
  client?: WorkspaceRecoveryClient;
  connection: HostConnection;
  launcher?: import('../launcher.ts').ViewLauncher;
  requiresProject: boolean;
}) {
  const { t } = useTranslation();
  const browserOnline = useBrowserOnlineStatus();
  const hadConnectedRef = useRef(connection.phase === 'connected');
  if (connection.phase === 'connected') hadConnectedRef.current = true;
  const effectiveConnection = resolveEffectiveHostConnection(connection, {
    hadConnected: hadConnectedRef.current,
    browserOnline,
    offlineDetail: t('view.hostConnection.browserOffline'),
  });
  const { snapshot, hydrated, restoring, busy: sessionBusy, error: sessionError } = useWorkspaceRecovery(client);
  const rendererHealth = useSyncExternalStore(
    subscribeRendererHealth,
    getRendererHealth,
    getRendererHealth,
  );
  const viewportHealth = extractWorkspaceViewportHealth(snapshot, rendererHealth);
  const bound = effectiveConnection.phase === 'connected' && Boolean(snapshot.project?.root);
  const offline = effectiveConnection.phase === 'disconnected' || effectiveConnection.phase === 'unconfigured';
  const [opened, setOpened] = useState(false);
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [projects, setProjects] = useState<readonly import('@forgeax/engine/devkit').KnownProjectEntry[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [listing, setListing] = useState<import('@forgeax/engine/devkit').ProjectDirectoryListing>();
  const [filter, setFilter] = useState('');
  const [scope, setScope] = useState<'recent' | 'all'>('recent');
  const inputRef = useRef<HTMLInputElement>(null);
  const pathId = useId();
  const show = shouldShowWorkspaceProjectChooser({
    opened,
    requiresProject,
    connectionPhase: effectiveConnection.phase,
    hydrated,
    bound,
    restoring,
    hasLauncher: Boolean(launcher),
  });
  const loading = busy || sessionBusy;
  const failure = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

  useEffect(() => {
    if (!show || effectiveConnection.phase !== 'connected' || !client) {
      setProjectsLoading(false);
      return;
    }
    const abort = new AbortController();
    setProjectsLoading(true);
    void client.listProjects({ signal: abort.signal })
      .then(result => {
        if (!abort.signal.aborted) {
          setProjects(result);
          setProjectsLoading(false);
        }
      })
      .catch(cause => {
        if (!abort.signal.aborted) {
          setError(failure(cause));
          setProjectsLoading(false);
        }
      });
    return () => abort.abort();
  }, [show, effectiveConnection.phase, client]);

  useEffect(() => { if (bound && !sessionBusy && !sessionError) setOpened(false); }, [bound, sessionBusy, sessionError, snapshot.project?.root]);

  const browse = async (directory?: string) => {
    if (!client || loading) return;
    setBusy(true); setError(null);
    try { setListing(await client.browseProjects(directory)); }
    catch (cause) { setError(failure(cause)); }
    finally { setBusy(false); }
  };
  const submit = async (projectPath = path) => {
    const selectedPath = projectPath.trim();
    if (loading || (!offline && !selectedPath)) return;
    setBusy(true); setError(null);
    try {
      if (offline) {
        if (!launcher) throw new Error('This View presentation has no backend launcher.');
        await launcher.start(selectedPath || undefined);
        connection.onReconnect?.();
      } else if (client) {
        const project = await client.registerProject(selectedPath);
        if (client.projectSession) await client.projectSession.open(project.root);
        else await client.openProject(project.root, { tabId: VIEW_WORKSPACE_TAB_ID });
        // Session errors remain visible; only an admitted new owner collapses selection.
        const state = client.projectSession?.getSnapshot();
        if (state?.error) throw new Error(state.error);
        setOpened(false); setListing(undefined);
      }
    } catch (cause) { setError(failure(cause)); }
    finally { setBusy(false); }
  };
  const visibleProjects = (scope === 'recent' ? projects.slice(0, 8) : projects)
    .filter(project => `${project.name} ${project.root}`.toLowerCase().includes(filter.toLowerCase()));
  const hasProject = Boolean(snapshot.project?.root);
  const { phaseLabel: projectPillPhaseLabel, failed: projectPillFailed, title: projectPillTitle } =
    resolveProjectPillPresentation({
      snapshot,
      browserOnline,
      offline,
      viewportHealthKind: viewportHealth?.kind,
      t,
    });

  return <>
    {hasProject && <Button
      variant="secondary"
      size="compact"
      className={projectPillFailed ? 'fx-view-project-pill fx-view-project-pill--degraded' : 'fx-view-project-pill'}
      data-health={projectPillFailed ? 'failed' : 'ok'}
      title={projectPillTitle}
      leadingIcon={<FolderOpen className="fx-icon" aria-hidden />}
      onClick={() => { setOpened(true); setError(null); setPath(snapshot.project?.root ?? ''); }}
    >
      <span>{snapshot.project?.name}{projectPillPhaseLabel && <> · {projectPillPhaseLabel}</>}</span>
    </Button>}
    {show && <Dialog open modal={false} dismissible={bound} closeLabel={t('view.close')} onClose={() => { setOpened(false); setListing(undefined); }}
      className="fx-view-project-open" title={offline ? t('view.projectChooser.offlineTitle') : t('view.projectOpen.title')} initialFocusRef={inputRef}>
      <form onSubmit={event => { event.preventDefault(); void submit(); }} onKeyDown={event => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          void submit();
        }
      }}>
        <Text variant="body" tone="secondary">{offline ? t('view.projectChooser.offlineDescription') : t('view.projectChooser.description')}</Text>
        {!offline && <>
          <div className="fx-view-project-chooser__tabs">
            <Button variant={scope === 'recent' ? 'primary' : 'secondary'} size="compact" onClick={() => setScope('recent')}>{t('view.projectChooser.recent')}</Button>
            <Button variant={scope === 'all' ? 'primary' : 'secondary'} size="compact" onClick={() => setScope('all')}>{t('view.projectChooser.all')}</Button>
          </div>
          <TextInput aria-label={t('view.projectChooser.search')} placeholder={t('view.projectChooser.search')} value={filter} onChange={event => setFilter(event.target.value)} />
          <div className="fx-view-project-chooser__list" aria-label={t('view.projectChooser.all')}>
            {visibleProjects.length === 0 && (
              <Text tone="secondary">
                {projectsLoading ? t('view.projectChooser.loading') : t('view.projectChooser.empty')}
              </Text>
            )}
            {visibleProjects.map(project => <button type="button" key={project.root} disabled={loading || project.availability !== 'available'}
              aria-pressed={path === project.root} onClick={() => setPath(project.root)}
              onDoubleClick={() => void submit(project.root)}
              title={project.availability === 'unavailable' ? `${project.failure.code}: ${project.failure.hint}` : project.root}>
              <strong>{project.name}</strong><span>{project.root}</span>
              {project.availability === 'unavailable' && <span>{t('view.projectChooser.unavailable')} · {project.failure.code}</span>}
            </button>)}
          </div>
        </>}
        <Field label={offline ? t('view.projectChooser.optionalPath') : t('view.projectOpen.pathLabel')} htmlFor={pathId} error={error ?? sessionError}>
          <TextInput id={pathId} ref={inputRef} value={path} placeholder={t('view.projectOpen.pathPlaceholder')}
            autoComplete="off" spellCheck={false} disabled={loading} onChange={event => setPath(event.target.value)} />
        </Field>
        {!offline && <Button variant="secondary" disabled={loading} onClick={() => void browse(path || undefined)}>{t('view.projectChooser.browse')}</Button>}
        {listing && !offline && <div className="fx-view-project-chooser__folders">
          <Text>{listing.path}</Text>
          <Button size="compact" variant="secondary" disabled={loading || !listing.parent} onClick={() => void browse(listing.parent ?? undefined)}>{t('view.projectChooser.parent')}</Button>
          <div className="fx-view-project-chooser__list">
            {listing.directories.map(directory => <button type="button" key={directory.path} disabled={loading} onClick={() => void browse(directory.path)}>
              <span>{directory.name}{directory.hasForgeManifest ? ' · forge.json' : ''}</span>
            </button>)}
          </div>
          <Button variant="secondary" disabled={loading} onClick={() => { setPath(listing.path); setListing(undefined); }}>{t('view.projectChooser.chooseFolder')}</Button>
        </div>}
        <div className="fx-view-project-chooser__actions">
          {bound && <Button variant="secondary" disabled={loading} onClick={() => setOpened(false)}>{t('view.projectChooser.cancel')}</Button>}
          <Button type="button" onClick={() => void submit()} variant="primary" loading={loading} disabled={loading || (!offline && !path.trim())}>
            {offline ? t('view.projectChooser.start') : t('view.projectChooser.next')}
          </Button>
        </div>
      </form>
    </Dialog>}
  </>;
}

export function HeaderConnectionStatus({
  connection,
  workspaceClient,
}: {
  connection: HostConnection;
  workspaceClient?: WorkspaceRecoveryClient;
}) {
  const { t } = useTranslation();
  const browserOnline = useBrowserOnlineStatus();
  const hadConnectedRef = useRef(connection.phase === 'connected');
  if (connection.phase === 'connected') hadConnectedRef.current = true;
  const effectiveConnection = resolveEffectiveHostConnection(connection, {
    hadConnected: hadConnectedRef.current,
    browserOnline,
    offlineDetail: t('view.hostConnection.browserOffline'),
  });
  const { snapshot, hydrated, visible, busy, error, restoring, onReconnect } = useWorkspaceRecovery(workspaceClient);
  const rendererHealth = useSyncExternalStore(
    subscribeRendererHealth,
    getRendererHealth,
    getRendererHealth,
  );
  const viewportHealth = extractWorkspaceViewportHealth(snapshot, rendererHealth);
  const preparationDiagnostic = extractPreparationDiagnostic(snapshot);
  const [recoveringPlay, setRecoveringPlay] = useState(false);

  const recoverViewportHealth = useCallback(async () => {
    if (recoveringPlay || busy) return;
    setRecoveringPlay(true);
    clearRendererHealth();
    try {
      const activePlay = snapshot.play;
      if (activePlay?.target?.targetId && workspaceClient?.call) {
        await workspaceClient.call(
          'play.stop',
          {
            targetId: activePlay.target.targetId,
            ...(activePlay.target.generation === undefined ? {} : { targetGeneration: activePlay.target.generation }),
          },
          { reportError: false },
        ).catch(() => {});
        const playButton = document.querySelector<HTMLButtonElement>(
          '[data-forgeax-view-dock-page="scene"].is-active [data-action="scene.play"]',
        );
        if (playButton) {
          playButton.click();
          return;
        }
        if (snapshot.project?.id) {
          await workspaceClient.call('play.start', { projectId: snapshot.project.id }).catch(() => {});
          return;
        }
      }
      await onReconnect();
    } finally {
      setRecoveringPlay(false);
    }
  }, [busy, onReconnect, recoveringPlay, snapshot.play, snapshot.project?.id, workspaceClient]);

  if (effectiveConnection.phase === 'disconnected' || effectiveConnection.phase === 'unconfigured') {
    return <HostConnectionAnchoredStatus connection={effectiveConnection} />;
  }

  if (viewportHealth) {
    const isPlayFailed = viewportHealth.kind === 'play-failed';
    const retrying = busy || recoveringPlay;
    const retryButton = (
      <Button
        variant="secondary"
        size="compact"
        disabled={retrying}
        leadingIcon={<RefreshCw className="fx-icon" aria-hidden />}
        onClick={() => void recoverViewportHealth()}
      >
        {retrying
          ? t(isPlayFailed ? 'view.playFailed.retrying' : 'view.deviceLost.retrying')
          : t(isPlayFailed ? 'view.playFailed.retry' : 'view.deviceLost.retry')}
      </Button>
    );
    const title = isPlayFailed
      ? `${t('view.playFailed.title')} (${viewportHealth.code})`
      : t('view.deviceLost.title');
    const description = viewportHealth.reason
      || t(isPlayFailed ? 'view.playFailed.description' : 'view.deviceLost.description');
    return (
      <HeaderPersistentStatusTooltip
        resetKey={`${viewportHealth.kind}:${viewportHealth.code}:${viewportHealth.occurredAt}`}
        defaultOpen={!isPlayFailed}
        statusAriaLabel={t(isPlayFailed ? 'view.playFailed.short' : 'view.deviceLost.short')}
        title={title}
        description={description}
        action={retryButton}
      >
        <span className="fx-view-header__status-dot fx-view-header__status-dot--failed" aria-hidden />
      </HeaderPersistentStatusTooltip>
    );
  }

  if (effectiveConnection.phase === 'connected' && workspaceClient && !hydrated) {
    return <HostConnectionIndicator connection={{ ...effectiveConnection, phase: 'connecting' }} />;
  }

  if (restoring && !error) {
    return (
      <HeaderPersistentStatusTooltip
        resetKey="workspace-restoring"
        statusAriaLabel={t('view.projectRecovery.restoringTitle')}
        title={t('view.projectRecovery.restoringTitle')}
        description={t('view.projectRecovery.restoringDescription')}
      >
        <span className="fx-view-header__status-dot fx-view-header__status-dot--connecting" aria-hidden />
      </HeaderPersistentStatusTooltip>
    );
  }

  if (
    preparationDiagnostic?.isPackSource
    && snapshot.workspaceTargetLost !== true
    && snapshot.projectStatus?.phase !== 'failed'
  ) {
    const summary = [
      preparationDiagnostic.location,
      preparationDiagnostic.diagnosticMessage ?? preparationDiagnostic.message,
    ]
      .filter(Boolean)
      .join(' — ');
    return (
      <Tooltip
        placement="bottom"
        portaled
        title={`${t(packDiagnosticTitleKey(preparationDiagnostic))} (${preparationDiagnostic.code})`}
        description={summary}
      >
        <span
          className="fx-view-header__status-slot"
          role="status"
          aria-live="polite"
          aria-label={t(packDiagnosticTitleKey(preparationDiagnostic))}
          tabIndex={0}
        >
          <span className="fx-view-header__status-dot fx-view-header__status-dot--failed" aria-hidden />
        </span>
      </Tooltip>
    );
  }

  if (visible || error) {
    const reconnectButton = (
      <Button
        variant="secondary"
        size="compact"
        disabled={busy}
        leadingIcon={<RefreshCw className="fx-icon" aria-hidden />}
        onClick={() => void onReconnect()}
      >
        {busy ? t('view.projectRecovery.busy') : t('view.projectRecovery.action')}
      </Button>
    );

    return (
      <HeaderPersistentStatusTooltip
        resetKey={error ?? 'workspace-recovery'}
        statusAriaLabel={t('view.projectRecovery.short')}
        title={error ?? t('view.projectRecovery.short')}
        description={error ? undefined : t('view.projectRecovery.description')}
        action={visible ? reconnectButton : undefined}
      >
        <span className="fx-view-header__status-dot fx-view-header__status-dot--failed" aria-hidden />
      </HeaderPersistentStatusTooltip>
    );
  }

  return <HostConnectionIndicator connection={effectiveConnection} />;
}
