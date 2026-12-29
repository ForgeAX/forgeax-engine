import { EmptyState, IconButton, InspectorForm, PanelHeader, Spinner, Text, useClipboardAction, usePanelVisible, useWorkspaceClientConnected } from '@forgeax/view-components';
import { Copy, Lock } from 'lucide-react';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import type { ResourceAssetActionResolver } from '@forgeax/view-workspace-core/frontend-contract';
import { VIEW_WORKSPACE_TAB_ID, type WorkspaceInspection, type WorkspaceState } from '@forgeax/view-workspace-core/contract';
import { unwrapWorkspaceInspection } from '@forgeax/view-workspace-core/inspection-presentation';
import { createWorkspaceObservation, createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { extractPreparationDiagnostic } from '@forgeax/view-workspace-core/preparation-diagnostic';
import {
  selectWorkspaceFallbackSubject,
  workspaceAssetFreshnessKey,
} from '@forgeax/view-workspace-core/resource-open';
import { useTranslation } from '../i18n/useTranslation';
import './asset.css';
import { assetFactsInspection, cloudMaterialDetails, isReadOnlyLibraryAssetSource } from '../cloud-material';
import { CloudMaterialDetails } from './CloudMaterialDetails';

function inspectionKey(workspace: WorkspaceState | null) {
  const subject = selectWorkspaceFallbackSubject(workspace) ?? workspace?.openRequest?.asset;
  const target = workspace?.projectTarget;
  if (!subject?.guid || !workspace?.project?.id || !target?.targetId || workspace.workspaceTargetLost) return null;
  return JSON.stringify([
    workspace.project.id,
    target.targetId,
    target.generation,
    target.worldId,
    workspace.browserGeneration,
    workspace.catalogEpoch,
    subject.guid,
    subject.kind,
    workspaceAssetFreshnessKey(workspace, subject.guid),
  ]);
}

export function AssetPropertiesPanel({
  client,
  assetActions,
}: {
  client?: ViewWorkspaceClient;
  assetActions?: ResourceAssetActionResolver;
}) {
  const { t } = useTranslation();
  if (!client) {
    return (
      <div className="fx-asset-viewer fx-ui" data-testid="panel-asset-properties">
        <EmptyState title={t('asset.unavailable')} description={t('asset.empty')} />
      </div>
    );
  }
  return <LiveProperties client={client} assetActions={assetActions} />;
}

function LiveProperties({ client, assetActions }: { client: ViewWorkspaceClient; assetActions?: ResourceAssetActionResolver }) {
  const { t, locale } = useTranslation();
  const visible = usePanelVisible();
  const connected = useWorkspaceClientConnected(client);
  const writeClipboard = useClipboardAction();
  const reader = useMemo(() => createWorkspaceStateReader(client), [client]);
  const workspace = useSyncExternalStore(
    reader.subscribe,
    () => reader.getSnapshot(),
    () => reader.getSnapshot(),
  );
  const subject = selectWorkspaceFallbackSubject(workspace) ?? workspace?.openRequest?.asset;
  const projectId = workspace?.project?.id;
  const target = workspace?.projectTarget;
  const key = inspectionKey(workspace);
  const [result, setResult] = useState<{ key: string; guid: string; inspection?: WorkspaceInspection; failed?: boolean } | null>(null);

  const subjectGuid = subject?.guid;
  const assetWithdrawnFromCatalog =
    Array.isArray(workspace?.assets)
    && typeof subjectGuid === 'string'
    && subjectGuid.length > 0
    && !subjectGuid.startsWith('runtime:')
    && !workspace.assets.some((entry) => entry.guid === subjectGuid);

  useEffect(() => {
    if (!visible || !connected || !key || !subject || !projectId || !target || assetWithdrawnFromCatalog) return;
    const observation = createWorkspaceObservation(reader, state => inspectionKey(state) === key);
    void client.inspectAsset(subject.guid, {
      projectId,
      tabId: VIEW_WORKSPACE_TAB_ID,
      targetId: target.targetId,
      targetGeneration: target.generation,
      signal: observation.signal,
      reportError: false,
    }).then((value: unknown) => {
      if (observation.signal.aborted) return;
      const inspection = unwrapWorkspaceInspection(value);
      if (!inspection || (inspection.guid ?? inspection.asset?.guid) !== subject.guid) {
        setResult({ key, guid: subject.guid, failed: true });
        return;
      }
      setResult({ key, guid: subject.guid, inspection });
    }).catch(() => {
      if (!observation.signal.aborted) setResult({ key, guid: subject.guid, failed: true });
    });
    return () => observation.dispose();
  }, [client, reader, key, visible, connected, assetWithdrawnFromCatalog]);

  if (!subject) {
    return (
      <div className="fx-asset-viewer fx-ui" data-testid="panel-asset-properties">
        <EmptyState title={t('asset.empty')} description={t('asset.unavailable')} />
      </div>
    );
  }
  const exactCurrent = connected && result?.key === key ? result : null;
  // Keep showing the last valid inspection for the same GUID while hot-reload refreshes in the background.
  const retained = connected && result?.guid === subject.guid && result.inspection ? result : null;
  const current = exactCurrent ?? retained;
  const prepDiagnostic = extractPreparationDiagnostic(workspace);
  const subjectSourcePath = subject.sourcePath ?? subject.path ?? current?.inspection?.source?.path;
  const matchesPrepSource = !prepDiagnostic?.filePath || !subjectSourcePath
    || subjectSourcePath === prepDiagnostic.filePath
    || subjectSourcePath === prepDiagnostic.shortFilePath
    || (workspace?.project?.root !== undefined && prepDiagnostic.filePath === `${workspace.project.root}/${subjectSourcePath}`);
  // Avoid stacking a duplicate red banner over live running assets while WorkspacePreparationStatus already displays the error.
  const showPackDiagnostic = Boolean(
    prepDiagnostic?.isPackSource
    && matchesPrepSource
    && workspace?.projectStatus?.phase === 'failed',
  );
  if (!key || !connected || exactCurrent?.failed) {
    return (
      <div className="fx-asset-viewer fx-ui" data-testid="panel-asset-properties">
        <EmptyState title={t('asset.unavailable')} description={t('asset.inspectFailed')} />
      </div>
    );
  }
  if (!current?.inspection) return <div className="fx-asset-viewer fx-ui" data-testid="panel-asset-properties">
    <Spinner label={t('asset.loading')} />
  </div>;
  const cloud = cloudMaterialDetails(current.inspection);
  const isCloudKind = Boolean(cloud) || ['cloud-material', 'cloud-material-instance'].includes(subject.kind);
  const readOnlyLibraryBanner = isCloudKind
    && typeof subjectSourcePath === 'string'
    && isReadOnlyLibraryAssetSource(subjectSourcePath, workspace?.project);
  return (
    <div className="fx-asset-viewer fx-ui" data-testid="panel-asset-properties" data-view-readonly="true"
      data-asset-guid={subject.guid} data-target-id={target?.targetId} data-target-generation={target?.generation}>
      <PanelHeader start={<span><strong>{String(subject.name ?? subject.sourceKey ?? subject.guid)}</strong></span>}
        end={<IconButton variant="quiet" size="compact" icon={<Copy size={15} />} label={t('asset.copyGuid')} onClick={() => { void writeClipboard(subject.guid); }} />} />
      {readOnlyLibraryBanner ? (
        <div className="fx-asset-readonly-banner" role="status" data-testid="asset-readonly-library-banner">
          <Lock className="fx-icon fx-asset-readonly-banner__icon" size={14} aria-hidden />
          <div className="fx-asset-readonly-banner__body">
            <strong>{t('asset.readOnlyLibraryTitle')}</strong>
            <span>{t('asset.readOnlyLibraryDescription', { source: subjectSourcePath })}</span>
          </div>
        </div>
      ) : null}
      {showPackDiagnostic && prepDiagnostic ? (
        <div className="fx-asset-pack-diagnostic" role="alert" data-testid="pack-source-diagnostic">
          <strong>{prepDiagnostic.code}</strong>
          {prepDiagnostic.location ? <code>{prepDiagnostic.location}</code> : null}
          <p>{prepDiagnostic.diagnosticMessage ?? prepDiagnostic.message}</p>
        </div>
      ) : null}
      {cloud ? <CloudMaterialDetails key={current.key} details={cloud} client={client} reader={reader} workspace={workspace} assetActions={assetActions} /> : ['cloud-material', 'cloud-material-instance'].includes(subject.kind)
        ? <Text as="div" tone="muted" role="status">{t('asset.cloudParametersUnavailable')}</Text> : null}
      <InspectorForm locale={locale} assetActions={assetActions} inspection={assetFactsInspection(current.inspection, cloud)} identityTitle={t('asset.facts')} />
    </div>
  );
}
