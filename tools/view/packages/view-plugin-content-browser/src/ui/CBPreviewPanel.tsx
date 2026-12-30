import { X } from 'lucide-react';
import { IconButton } from '@forgeax/view-components';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from '../i18n/useTranslation';
import { fileSupportsDualPreview, parentFolderPath, resolveDualPreviewFile } from './format';
import { itemIcon } from './icons';
import { assetKindLabel, fileKindLabel } from './derived-view';
import { FileContentPreview } from './preview/FileContentPreview';
import { ResizeHandle } from './resize-handle';
import type { CBAsset, CBFile, CBFilePreviewMode, CBFolder, CBViewItem, PreviewFileInfo } from './types';
import type { WorkspaceThumbnail } from '@forgeax/view-workspace-core/contract';
import type { ContentBrowserDetailContribution } from '@forgeax/view-workspace-core/frontend-contract';
import { mountDetailTabContribution } from '../detail-tab-mount.ts';
import type { ViewWorkspaceClient } from '@forgeax/view-workspace-core/client';

type DetailTab = { contribution: ContentBrowserDetailContribution; sourcePath: string };

function PreviewModeTabs({
  detailTabs,
  authoringOpen,
  detailTabId,
  filePreviewMode,
  showDualPreview,
  showReferencesTab,
  t,
  onSelectDetail,
  onSelectMode,
}: {
  detailTabs: readonly DetailTab[];
  authoringOpen: boolean;
  detailTabId: string | null;
  filePreviewMode: CBFilePreviewMode;
  showDualPreview: boolean;
  showReferencesTab: boolean;
  t: (key: string) => string;
  onSelectDetail: (id: string) => void;
  onSelectMode: (mode: CBFilePreviewMode) => void;
}) {
  if (!showDualPreview && !showReferencesTab && detailTabs.length === 0) return null;
  return (
    <div className="cb-preview-mode-bar" role="tablist" aria-label={t('contentBrowser.preview.modeAssets')}>
      {detailTabs.map((tab) => (
        <button key={tab.contribution.id} type="button" role="tab" className={`cb-preview-mode-btn${authoringOpen && detailTabId === tab.contribution.id ? ' is-active' : ''}`} aria-selected={authoringOpen && detailTabId === tab.contribution.id} onClick={() => onSelectDetail(tab.contribution.id)}>{t(tab.contribution.titleKey)}</button>
      ))}
      <button type="button" role="tab" className={`cb-preview-mode-btn${!authoringOpen && filePreviewMode === 'assets' ? ' is-active' : ''}`} aria-selected={!authoringOpen && filePreviewMode === 'assets'} onClick={() => onSelectMode('assets')}>
        {t('contentBrowser.preview.modeAssets')}
      </button>
      {showDualPreview ? (
        <button type="button" role="tab" data-testid="cb-preview-tab-source" className={`cb-preview-mode-btn${!authoringOpen && filePreviewMode === 'source' ? ' is-active' : ''}`} aria-selected={!authoringOpen && filePreviewMode === 'source'} onClick={() => onSelectMode('source')}>
          {t('contentBrowser.preview.modeSource')}
        </button>
      ) : null}
      {showReferencesTab ? (
        <button type="button" role="tab" data-testid="cb-preview-tab-references" className={`cb-preview-mode-btn${!authoringOpen && filePreviewMode === 'references' ? ' is-active' : ''}`} aria-selected={!authoringOpen && filePreviewMode === 'references'} onClick={() => onSelectMode('references')}>
          {t('contentBrowser.references.tab')}
        </button>
      ) : null}
    </div>
  );
}

function AssetPreviewBody({
  previewItem,
  icon: Icon,
  thumbnail,
  filePreviewMode,
  dualPreviewFile,
  showDualPreview,
  previewInfo,
  previewStatus,
  canReadPreview,
  reverseReferences,
  reverseReferencesLoading,
  reverseReferencesUnavailable,
  t,
  onOpenAsset,
}: {
  previewItem: CBAsset;
  icon: ReturnType<typeof itemIcon>;
  thumbnail?: WorkspaceThumbnail;
  filePreviewMode: CBFilePreviewMode;
  dualPreviewFile?: CBFile;
  showDualPreview: boolean;
  previewInfo: PreviewFileInfo | null;
  previewStatus: 'idle' | 'loading' | 'ready';
  canReadPreview: boolean;
  reverseReferences: readonly CBAsset[];
  reverseReferencesLoading: boolean;
  reverseReferencesUnavailable: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenAsset?: (asset: CBAsset) => void;
}) {
  if (filePreviewMode === 'references') {
    return (
      <ReverseReferencesList
        items={reverseReferences}
        loading={reverseReferencesLoading}
        unavailable={reverseReferencesUnavailable}
        t={t}
        onOpenAsset={onOpenAsset}
      />
    );
  }
  if (showDualPreview && filePreviewMode === 'source' && dualPreviewFile) {
    return (
      <FileContentPreview
        file={dualPreviewFile}
        previewInfo={previewInfo}
        status={previewStatus}
        pendingRemote={isFilePreviewPending(canReadPreview, previewStatus, previewInfo, dualPreviewFile)}
        t={t}
      />
    );
  }
  return (
    <>
      <div className="cb-preview-media cb-preview-asset-hero">
        {thumbnail?.state === 'ready' && thumbnail.dataUrl
          ? <img className="cb-preview-image" src={thumbnail.dataUrl} alt={previewItem.name} />
          : <span className="cb-preview-hero-icon"><Icon size={64} /></span>}
      </div>
      <div className="cb-preview-asset-list">
        <div className="cb-preview-asset-row">
          <span className="cb-preview-list-ico"><Icon size={15} /></span>
          <div className="cb-preview-asset-main" title={previewItem.packPath}>
            <div title={previewItem.name}>{previewItem.name}</div>
            <div className="kind" title={previewItem.packPath}>{previewItem.packPath}</div>
          </div>
          <span className="guid" title={previewItem.guid}>{previewItem.guid}</span>
        </div>
      </div>
      {reverseReferences.length > 0 ? (
        <div className="cb-preview-refs-inline">
          <div className="cb-preview-refs-heading">{t('contentBrowser.references.whereUsedCount', { count: reverseReferences.length })}</div>
          <ReverseReferencesList items={reverseReferences} loading={false} unavailable={false} t={t} onOpenAsset={onOpenAsset} />
        </div>
      ) : null}
    </>
  );
}

export function CBPreviewPanel({
  previewItem,
  thumbnail,
  foldersInPath,
  diskFiles,
  projectLabel,
  readPreview,
  onOpenAsset,
  onClose,
  onDrag,
  onDragEnd,
  detailTabs = [],
  client,
  addConversationReference,
  initialPreviewMode,
  initialPreviewModeToken = 0,
  reverseReferences = [],
  reverseReferencesLoading = false,
  reverseReferencesUnavailable = false,
}: {
  previewItem: CBViewItem | null;
  thumbnail?: WorkspaceThumbnail;
  foldersInPath: CBFolder[];
  diskFiles: CBFile[];
  projectLabel: string;
  readPreview?: (path: string, options?: { signal?: AbortSignal }) => Promise<PreviewFileInfo | null>;
  onOpenAsset?: (asset: CBAsset) => void;
  onClose: () => void;
  onDrag: (delta: number) => void;
  onDragEnd: () => void;
  detailTabs?: readonly DetailTab[];
  client?: ViewWorkspaceClient;
  addConversationReference?: (reference: { title: string; text: string }) => Promise<void>;
  initialPreviewMode?: CBFilePreviewMode;
  initialPreviewModeToken?: number;
  reverseReferences?: readonly CBAsset[];
  reverseReferencesLoading?: boolean;
  reverseReferencesUnavailable?: boolean;
}) {
  const { t } = useTranslation();
  const [filePreviewMode, setFilePreviewMode] = useState<CBFilePreviewMode>(initialPreviewMode ?? 'assets');
  const [authoringOpen, setAuthoringOpen] = useState(false);
  const [detailTabId, setDetailTabId] = useState<string | null>(null);
  const [detailTabError, setDetailTabError] = useState('');
  const detailMount = useRef<HTMLDivElement | null>(null);
  const [previewInfo, setPreviewInfo] = useState<PreviewFileInfo | null>(null);
  const [previewStatus, setPreviewStatus] = useState<'idle' | 'loading' | 'ready'>('idle');
  const dualPreviewFile = previewItem ? resolveDualPreviewFile(previewItem, diskFiles) : undefined;
  const showDualPreview = dualPreviewFile !== undefined && fileSupportsDualPreview(dualPreviewFile);
  const showReferencesTab = previewItem?.type === 'asset';
  const previewKey = previewItem ? (previewItem.type === 'asset' ? previewItem.guid : previewItem.path) : null;
  const previewSourcePath = dualPreviewFile?.diskPath || dualPreviewFile?.path || null;
  const defaultDetailTabId = detailTabs[0]?.contribution.id ?? null;
  const dualAssetCount = dualPreviewFile?.assets.length ?? 0;
  const dualSupportsPreview = dualPreviewFile ? fileSupportsDualPreview(dualPreviewFile) : false;
  const embeddedSourcePreview = dualPreviewFile?.sourcePreview ?? null;
  const canReadPreview = typeof readPreview === 'function';

  useEffect(() => {
    const requested = initialPreviewMode;
    setFilePreviewMode(requested ?? 'assets');
    setAuthoringOpen(!requested && defaultDetailTabId !== null);
    setDetailTabId(defaultDetailTabId);
  }, [previewKey, defaultDetailTabId, initialPreviewMode, initialPreviewModeToken]);

  const activeDetailTab = detailTabs.find(tab => tab.contribution.id === detailTabId);
  useEffect(() => {
    if (!authoringOpen || !activeDetailTab || !client || !detailMount.current) return undefined;
    setDetailTabError('');
    return mountDetailTabContribution(detailMount.current, activeDetailTab.contribution, {
      client,
      sourcePath: activeDetailTab.sourcePath,
      addConversationReference,
    }, error => setDetailTabError(error instanceof Error ? error.message : String(error)));
  }, [activeDetailTab?.contribution, activeDetailTab?.sourcePath, addConversationReference, authoringOpen, client]);
  useEffect(() => {
    if (authoringOpen && !detailTabs.some(tab => tab.contribution.id === detailTabId)) {
      setDetailTabId(defaultDetailTabId);
      setAuthoringOpen(defaultDetailTabId !== null);
    }
  }, [authoringOpen, defaultDetailTabId, detailTabId, detailTabs]);

  useEffect(() => {
    if (!previewSourcePath) {
      setPreviewInfo(null);
      setPreviewStatus('idle');
      return;
    }
    const needsSource = dualAssetCount === 0
      || (dualSupportsPreview && filePreviewMode === 'source');
    if (!needsSource) {
      setPreviewInfo(null);
      setPreviewStatus('idle');
      return;
    }
    if (embeddedSourcePreview != null && !canReadPreview) {
      setPreviewInfo({
        path: dualPreviewFile?.path ?? previewSourcePath,
        kind: 'text',
        mime: 'text/plain; charset=utf-8',
        size: dualPreviewFile?.estimatedSize ?? embeddedSourcePreview.length,
        mtime: dualPreviewFile?.packModifiedAt ?? 0,
        content: embeddedSourcePreview,
      });
      setPreviewStatus('ready');
      return;
    }
    if (!canReadPreview || !readPreview) {
      setPreviewInfo(null);
      setPreviewStatus('ready');
      return;
    }
    let cancelled = false;
    setPreviewInfo(null);
    setPreviewStatus('loading');
    const controller = new AbortController();
    void readPreview(previewSourcePath, { signal: controller.signal })
      .then((info) => {
        if (cancelled) return;
        setPreviewInfo(info);
        setPreviewStatus('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setPreviewInfo(null);
        setPreviewStatus('ready');
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    canReadPreview,
    dualAssetCount,
    dualSupportsPreview,
    embeddedSourcePreview,
    filePreviewMode,
    previewSourcePath,
    readPreview,
  ]);

  if (!previewItem) {
    return (
      <>
        <ResizeHandle onDrag={onDrag} onDragEnd={onDragEnd} title={t('contentBrowser.actions.resizePreview')} />
        <aside className="cb-preview-panel cb-preview-empty">
          <div className="cb-preview-body">
            <div className="cb-preview-note">{t('contentBrowser.preview.nothingSelected')}</div>
          </div>
        </aside>
      </>
    );
  }

  const Icon = itemIcon(previewItem, true);
  const baseMeta = previewItem.type === 'folder'
    ? t('contentBrowser.preview.folderMeta', { path: previewItem.path || projectLabel })
    : previewItem.type === 'file'
      ? t('contentBrowser.preview.fileMeta', { kind: previewItem.kindLabel, path: previewItem.path })
      : t('contentBrowser.preview.assetMeta', { kind: assetKindLabel(previewItem.kind, t), path: previewItem.packPath });
  const meta = previewItem.readOnly ? `${baseMeta} · ${t('contentBrowser.readOnlyBadge')}` : baseMeta;

  let body;
  if (previewItem.type === 'folder') {
    const kids = [
      ...foldersInPath.filter((folder) => parentFolderPath(folder.path, folder.librarySpecifier) === previewItem.path),
      ...diskFiles.filter((entry) => parentFolderPath(entry.path, entry.librarySpecifier) === previewItem.path),
    ].slice(0, 40);
    body = kids.length === 0 ? (
      <div className="cb-preview-note">{t('contentBrowser.preview.emptyFolder')}</div>
    ) : (
      <div className="cb-preview-list">
        {kids.map((child) => {
          const ChildIcon = itemIcon(child);
          return (
            <div className="cb-preview-list-item" key={child.path}>
              <span className={`cb-preview-list-ico${child.type === 'folder' ? ' cb-folder-icon' : ''}`}><ChildIcon size={15} /></span>
              <span>{child.name}</span>
              <span className="sub">
                {child.type === 'folder'
                  ? t('contentBrowser.preview.items', { count: child.childCount })
                  : child.kindLabel || fileKindLabel(child, t)}
              </span>
            </div>
          );
        })}
      </div>
    );
  } else if (previewItem.type === 'file') {
    const showSource = filePreviewMode === 'source' && showDualPreview;
    if (previewItem.assets.length > 0 && !showSource) {
      body = <FileAssetList file={previewItem} t={t} onOpenAsset={onOpenAsset} />;
    } else {
      body = (
        <FileContentPreview
          file={showDualPreview ? dualPreviewFile ?? previewItem : previewItem}
          previewInfo={previewInfo}
          status={previewStatus}
          pendingRemote={isFilePreviewPending(canReadPreview, previewStatus, previewInfo, showDualPreview ? dualPreviewFile ?? previewItem : previewItem)}
          t={t}
        />
      );
    }
    if (previewItem.diagnostic) body = <>
      <div className="cb-preview-note" role="status">{previewItem.diagnostic.code}: {previewItem.diagnostic.hint}</div>
      {body}
    </>;
  } else {
    body = (
      <AssetPreviewBody
        previewItem={previewItem}
        icon={Icon}
        thumbnail={thumbnail}
        filePreviewMode={filePreviewMode}
        dualPreviewFile={dualPreviewFile}
        showDualPreview={showDualPreview}
        previewInfo={previewInfo}
        previewStatus={previewStatus}
        canReadPreview={canReadPreview}
        reverseReferences={reverseReferences}
        reverseReferencesLoading={reverseReferencesLoading}
        reverseReferencesUnavailable={reverseReferencesUnavailable}
        t={t}
        onOpenAsset={onOpenAsset}
      />
    );
  }

  return (
    <>
      <ResizeHandle onDrag={onDrag} onDragEnd={onDragEnd} title={t('contentBrowser.actions.resizePreview')} />
      <aside className="cb-preview-panel" data-subject-id={previewItem.type === 'asset' ? previewItem.guid : previewItem.path}>
        <div className="cb-preview-head">
          <span className={`cb-preview-ico${previewItem.type === 'folder' ? ' cb-folder-icon' : ''}`}><Icon size={15} /></span>
          <div className="cb-preview-title">
            <div className="name">{previewItem.name}</div>
            <div className="meta">{meta}</div>
          </div>
          <IconButton
            size="compact"
            variant="quiet"
            className="cb-preview-close"
            label={t('contentBrowser.preview.close')}
            icon={<X size={14} />}
            onClick={onClose}
          />
        </div>
        <PreviewModeTabs
          detailTabs={detailTabs}
          authoringOpen={authoringOpen}
          detailTabId={detailTabId}
          filePreviewMode={filePreviewMode}
          showDualPreview={showDualPreview}
          showReferencesTab={showReferencesTab}
          t={t}
          onSelectDetail={(id) => { setDetailTabId(id); setAuthoringOpen(true); }}
          onSelectMode={(mode) => { setAuthoringOpen(false); setFilePreviewMode(mode); }}
        />
        <div className="cb-preview-body">{authoringOpen ? <><div ref={detailMount} className="cb-preview-detail-contribution" />{detailTabError ? <p role="alert">{detailTabError}</p> : null}</> : body}</div>
      </aside>
    </>
  );
}

function ReverseReferencesList({
  items,
  loading,
  unavailable,
  t,
  onOpenAsset,
}: {
  items: readonly CBAsset[];
  loading: boolean;
  unavailable: boolean;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onOpenAsset?: (asset: CBAsset) => void;
}) {
  if (loading) return <div className="cb-preview-note" data-testid="cb-references-loading">{t('contentBrowser.references.loading')}</div>;
  if (unavailable) return <div className="cb-preview-note" data-testid="cb-references-unavailable">{t('contentBrowser.references.unavailable')}</div>;
  if (items.length === 0) return <div className="cb-preview-note" data-testid="cb-references-empty">{t('contentBrowser.references.empty')}</div>;
  return (
    <div className="cb-preview-asset-list" data-testid="cb-references-list">
      {items.map((asset) => {
        const Icon = itemIcon(asset);
        return (
          <button
            type="button"
            className="cb-preview-asset-row cb-preview-asset-action"
            data-testid={`cb-ref-${asset.guid}`}
            key={asset.guid}
            onClick={() => onOpenAsset?.(asset)}
            disabled={!onOpenAsset}
          >
            <span className="cb-preview-list-ico"><Icon size={15} /></span>
            <div className="cb-preview-asset-main">
              <div title={asset.name}>{asset.name}</div>
              <div className="kind" title={asset.packPath}>{assetKindLabel(asset.kind, t)} · {asset.packPath}</div>
            </div>
            <span className="guid" title={asset.guid}>{asset.guid}</span>
          </button>
        );
      })}
    </div>
  );
}

function FileAssetList({ file, t, onOpenAsset }: { file: CBFile; t: (key: string, vars?: Record<string, string | number>) => string; onOpenAsset?: (asset: CBAsset) => void }) {
  return (
    <div className="cb-preview-asset-list">
      {file.assets.map((asset) => {
        const Icon = itemIcon(asset);
        return (
          <button type="button" className="cb-preview-asset-row cb-preview-asset-action" key={asset.guid} onClick={() => onOpenAsset?.(asset)} disabled={!onOpenAsset}>
            <span className="cb-preview-list-ico"><Icon size={15} /></span>
            <div className="cb-preview-asset-main">
              <div title={asset.name}>{asset.name}</div>
              <div className="kind" title={assetKindLabel(asset.kind, t)}>{assetKindLabel(asset.kind, t)}</div>
            </div>
            <span className="guid" title={asset.guid}>{asset.guid}</span>
          </button>
        );
      })}
    </div>
  );
}

function isFilePreviewPending(
  canReadPreview: boolean,
  status: 'idle' | 'loading' | 'ready',
  previewInfo: PreviewFileInfo | null,
  file: CBFile,
): boolean {
  if (!canReadPreview || status !== 'idle') return false;
  if (previewInfo) return false;
  return file.sourcePreview == null;
}
