import { EmptyState, InspectorForm, PanelHeader } from '@forgeax/view-components';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';
import type { ResourceAssetActionResolver } from '@forgeax/view-workspace-core/frontend-contract';
import { VIEW_WORKSPACE_TAB_ID } from '@forgeax/view-workspace-core/contract';
import { unwrapWorkspaceInspection } from '@forgeax/view-workspace-core/inspection-presentation';
import { resourceAssetName } from '@forgeax/view-workspace-core/page-title';
import { selectWorkspaceResourcePreview, selectWorkspaceResourceSubject } from '@forgeax/view-workspace-core/resource-open';
import { createWorkspaceObservation, createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { texturePreviewFactRows, previewFactValue, boundPreviewInspection } from '@forgeax/view-workspace-core/preview-facts';
import { PropertyRow } from '@forgeax/view-components';
import { RESOURCE_KINDS } from '../identity.ts';
import { useTranslation } from '../i18n/useTranslation';
import './texture.css';

export function TexturePropertiesPanel({
  client,
  assetActions,
}: {
  client?: ViewWorkspaceClient;
  assetActions?: ResourceAssetActionResolver;
}) {
  const { t } = useTranslation();
  if (!client) {
    return (
      <div className="fx-asset-viewer fx-ui" data-testid="panel-texture-properties">
        <EmptyState title={t('texture.unavailable')} description={t('texture.empty')} />
      </div>
    );
  }
  return <LiveProperties client={client} assetActions={assetActions} />;
}

function LiveProperties({ client, assetActions }: { client: ViewWorkspaceClient; assetActions?: ResourceAssetActionResolver }) {
  const { t, locale } = useTranslation();
  const reader = useMemo(() => createWorkspaceStateReader(client), [client]);
  const workspace = useSyncExternalStore(
    reader.subscribe,
    () => reader.getSnapshot(),
    () => reader.getSnapshot(),
  );
  const subject = selectWorkspaceResourceSubject(workspace, RESOURCE_KINDS);
  const projectId = workspace?.project?.id;
  const preview = selectWorkspaceResourcePreview(workspace, subject?.guid);
  const binding = preview?.assetBinding;
  const [inspection, setInspection] = useState<Record<string, unknown> | null>(null);
  const [failed, setFailed] = useState(false);

  const subjectGuid = subject?.guid;
  const assetWithdrawnFromCatalog =
    Array.isArray(workspace?.assets)
    && typeof subjectGuid === 'string'
    && subjectGuid.length > 0
    && !subjectGuid.startsWith('runtime:')
    && !workspace.assets.some((entry) => entry.guid === subjectGuid);

  useEffect(() => {
    if (!subject?.guid || !projectId || binding || assetWithdrawnFromCatalog) {
      setInspection(null);
      setFailed(false);
      return undefined;
    }
    const controller = createWorkspaceObservation(reader, state => state?.project?.id === projectId && selectWorkspaceResourceSubject(state, RESOURCE_KINDS)?.guid === subject.guid && !selectWorkspaceResourcePreview(state, subject.guid)?.assetBinding);
    void client.inspectAsset(subject.guid, {
      projectId,
      tabId: VIEW_WORKSPACE_TAB_ID,
      signal: controller.signal,
      reportError: false,
    }).then((result: unknown) => {
      if (controller.signal.aborted) return;
      setInspection(unwrapWorkspaceInspection(result));
      setFailed(false);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setInspection(null);
        setFailed(true);
      }
    });
    return () => controller.dispose();
  }, [client, reader, subject?.guid, projectId, binding, assetWithdrawnFromCatalog]);

  if (!subject) {
    return (
      <div className="fx-asset-viewer fx-ui" data-testid="panel-texture-properties">
        <EmptyState title={t('texture.empty')} description={t('texture.unavailable')} />
      </div>
    );
  }
  if (failed && !binding) {
    return (
      <div className="fx-asset-viewer fx-ui" data-testid="panel-texture-properties">
        <EmptyState title={t('texture.unavailable')} description={t('texture.inspectFailed')} />
      </div>
    );
  }
  const catalogAsset = subject?.guid ? workspace?.assets?.find(asset => asset.guid === subject.guid) : undefined;
  const displayName = resourceAssetName(subject) ?? resourceAssetName(catalogAsset) ?? subject.sourceKey ?? subject.guid;
  return (
    <div className="fx-asset-viewer fx-texture-properties fx-ui" data-testid="panel-texture-properties" data-view-readonly="true">
      <PanelHeader start={<span><strong title={displayName}>{displayName}</strong></span>} />
      <section className="fx-texture-information" aria-label={t('texture.information')} data-testid="texture-information">
        <h3>{t('texture.information')}</h3>
        {texturePreviewFactRows(binding).map(row => <PropertyRow key={row.key} label={t(`texture.stats.${row.key}`)}>{previewFactValue(row.value, t('texture.valueUnavailable'), t('texture.yes'), t('texture.no'))}</PropertyRow>)}
      </section>
      <InspectorForm locale={locale} assetActions={assetActions} inspection={binding ? boundPreviewInspection(subject, binding) : inspection ?? { guid: subject.guid, asset: subject }} identityTitle={t('texture.facts')} />
    </div>
  );
}
