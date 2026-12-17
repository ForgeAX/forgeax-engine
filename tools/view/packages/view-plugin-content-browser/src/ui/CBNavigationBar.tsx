import { ChevronLeft, ChevronRight, Folder, RefreshCw } from 'lucide-react';
import { IconButton, MenuDropdown, Toolbar } from '@forgeax/view-components';
import { useCallback, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from '../i18n/useTranslation';
import { CONTENT_BROWSER_ACTIONS } from '../schema.ts';
import { LIBRARIES_ROOT_PATH, normalizePathInput, parentFolderPath } from './format';
import type { CBFolder } from './types';

function immediateChildren(folders: readonly CBFolder[], path: string): { name: string; path: string }[] {
  return folders
    .filter((folder) => parentFolderPath(folder.path, folder.librarySpecifier) === path)
    .map((folder) => ({ name: folder.name, path: folder.path }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function LevelChevron({
  levelPath,
  activeNextPath,
  folders,
  onNavigate,
  label,
}: {
  levelPath: string;
  activeNextPath: string | null;
  folders: readonly CBFolder[];
  onNavigate: (path: string) => void;
  label: string;
}) {
  const children = immediateChildren(folders, levelPath);
  if (children.length === 0) {
    return (
      <span className="cb-crumb-chevron" aria-hidden="true">
        <ChevronRight size={12} />
      </span>
    );
  }
  return (
    <span className="cb-crumb-chevron" onClick={(event) => event.stopPropagation()}>
      <MenuDropdown
        label={label}
        align="start"
        className="cb-crumb-menu"
        trigger={
          <button
            type="button"
            className="cb-crumb-chevron-btn"
            aria-label={label}
            title={label}
            onClick={(event) => event.stopPropagation()}
          >
            <ChevronRight size={12} />
          </button>
        }
        items={children.map((child) => ({
          id: child.path,
          label: child.name,
          icon: <Folder size={14} />,
          buttonProps: child.path === activeNextPath ? { 'data-active': '' } : undefined,
          onSelect: () => onNavigate(child.path),
        }))}
      />
    </span>
  );
}

interface BreadcrumbSegment {
  label: string;
  path: string;
  parentPath: string;
  parentLabel: string;
}

function buildBreadcrumbs(
  currentPath: string,
  projectLabel: string,
  librariesLabel: string,
  folders: readonly CBFolder[],
): { rootLabel: string; rootPath: string; segments: BreadcrumbSegment[] } {
  if (currentPath === LIBRARIES_ROOT_PATH) {
    return { rootLabel: librariesLabel, rootPath: LIBRARIES_ROOT_PATH, segments: [] };
  }
  const activeFolder = folders.find((entry) => entry.path === currentPath);
  if (activeFolder?.librarySpecifier) {
    const specifier = activeFolder.librarySpecifier;
    const segments: BreadcrumbSegment[] = [{
      label: specifier,
      path: specifier,
      parentPath: LIBRARIES_ROOT_PATH,
      parentLabel: librariesLabel,
    }];
    if (currentPath !== specifier) {
      const rest = currentPath.slice(specifier.length + 1).split('/').filter(Boolean);
      for (let index = 0; index < rest.length; index++) {
        const path = `${specifier}/${rest.slice(0, index + 1).join('/')}`;
        const parentPath = index === 0 ? specifier : `${specifier}/${rest.slice(0, index).join('/')}`;
        const parentLabel = index === 0 ? specifier : rest[index - 1]!;
        segments.push({ label: rest[index]!, path, parentPath, parentLabel });
      }
    }
    return { rootLabel: librariesLabel, rootPath: LIBRARIES_ROOT_PATH, segments };
  }
  const rawSegments = currentPath ? currentPath.split('/').filter(Boolean) : [];
  const segments: BreadcrumbSegment[] = rawSegments.map((segment, index) => ({
    label: segment,
    path: rawSegments.slice(0, index + 1).join('/'),
    parentPath: rawSegments.slice(0, index).join('/'),
    parentLabel: index === 0 ? projectLabel : (rawSegments[index - 1] ?? projectLabel),
  }));
  return { rootLabel: projectLabel, rootPath: '', segments };
}

export function CBNavigationBar({
  currentPath,
  projectLabel,
  librariesLabel,
  folders,
  canGoBack,
  canGoForward,
  refreshDisabled,
  onBack,
  onForward,
  onRefresh,
  onNavigate,
}: {
  currentPath: string;
  projectLabel: string;
  librariesLabel: string;
  folders: readonly CBFolder[];
  canGoBack: boolean;
  canGoForward: boolean;
  refreshDisabled: boolean;
  onBack: () => void;
  onForward: () => void;
  onRefresh: () => void;
  onNavigate: (path: string) => void;
}) {
  const { t } = useTranslation();
  const { rootLabel, rootPath, segments } = buildBreadcrumbs(currentPath, projectLabel, librariesLabel, folders);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const beginEdit = useCallback(() => {
    setDraft(currentPath);
    setEditing(true);
  }, [currentPath]);

  const commit = useCallback(() => {
    onNavigate(normalizePathInput(draft));
    setEditing(false);
  }, [draft, onNavigate]);

  const onInputKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setEditing(false);
    }
  }, [commit]);

  const onAddressKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      beginEdit();
    }
  }, [beginEdit]);

  const stopAndNavigate = (event: MouseEvent<HTMLButtonElement>, path: string) => {
    event.stopPropagation();
    onNavigate(path);
  };

  return (
    <Toolbar className="cb-navigation-bar">
      <IconButton
        size="compact"
        variant="quiet"
        label={t('contentBrowser.back')}
        icon={<ChevronLeft size={14} />}
        data-action={CONTENT_BROWSER_ACTIONS.navigateBack}
        disabled={!canGoBack}
        onClick={onBack}
      />
      <IconButton
        size="compact"
        variant="quiet"
        label={t('contentBrowser.forward')}
        icon={<ChevronRight size={14} />}
        data-action={CONTENT_BROWSER_ACTIONS.navigateForward}
        disabled={!canGoForward}
        onClick={onForward}
      />
      <IconButton
        size="compact"
        variant="quiet"
        label={t('contentBrowser.refresh')}
        disabled={refreshDisabled}
        icon={<RefreshCw size={13} />}
        data-action={CONTENT_BROWSER_ACTIONS.refresh}
        onClick={onRefresh}
      />
      <div className="cb-address-slot">
        {editing ? (
          <input
            autoFocus
            spellCheck={false}
            className="cb-address-input"
            value={draft}
            placeholder={t('contentBrowser.actions.editPathPlaceholder')}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onInputKeyDown}
            onBlur={() => setEditing(false)}
            onFocus={(event) => event.currentTarget.select()}
          />
        ) : (
          <div
            className="cb-address"
            role="button"
            tabIndex={0}
            title={t('contentBrowser.actions.editPath')}
            onClick={beginEdit}
            onKeyDown={onAddressKeyDown}
          >
            <div className="cb-address-crumb">
              <button
                type="button"
                className={segments.length ? 'cb-crumb-item' : 'cb-crumb-item cb-crumb-current'}
                aria-current={segments.length === 0 ? 'page' : undefined}
                data-action={CONTENT_BROWSER_ACTIONS.navigate}
                onClick={(event) => stopAndNavigate(event, rootPath)}
              >
                {rootLabel}
              </button>
              {segments.map((segment, index) => {
                const isCurrent = index === segments.length - 1;
                return (
                  <span className="cb-crumb-segment" key={segment.path}>
                    <LevelChevron
                      levelPath={segment.parentPath}
                      activeNextPath={segment.path}
                      folders={folders}
                      onNavigate={onNavigate}
                      label={t('contentBrowser.actions.openSubfolders', { name: segment.parentLabel })}
                    />
                    <button
                      type="button"
                      className={isCurrent ? 'cb-crumb-item cb-crumb-current' : 'cb-crumb-item'}
                      aria-current={isCurrent ? 'page' : undefined}
                      data-action={CONTENT_BROWSER_ACTIONS.navigate}
                      onClick={(event) => stopAndNavigate(event, segment.path)}
                    >
                      {segment.label}
                    </button>
                  </span>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </Toolbar>
  );
}
