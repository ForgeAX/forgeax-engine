import {
  fileFamilyOfWithAssets,
  isEngineLibrary,
  isPackSourceFileName,
  isResourceGroup,
  parentFolderPath,
} from './format';
import type { CBAsset, CBFile, CBFolder } from './types';

export interface CatalogAsset {
  guid: string;
  kind: string;
  name?: string;
  label?: string;
  sourceKey?: string | number;
  sourcePath?: string;
  path?: string;
  publicationId?: string;
  lifecycle?: CBAsset['lifecycle'];
  refs?: readonly string[];
}
export interface PackSourceRow {
  sourcePath: string;
  revision?: string;
  diagnostic?: { code: string; hint: string };
}

/** A source belongs to the browser only when it is inside an authored asset directory. */
export function assetSourcePath(root: string, assetRoots: readonly string[], source: string) {
  const prefix = `${root.replaceAll('\\', '/').replace(/\/$/, '')}/`;
  const normalized = source.replaceAll('\\', '/').replace(/^\.\//, '');
  const path = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
  if (path.startsWith('/') || /^[a-z]:\//i.test(path) || path.split('/').some(part => part === '..' || part === '.' || part === '')) return undefined;
  return assetRoots.some(directory => path.startsWith(`${directory}/`)) ? path : undefined;
}

/** Match a published source path against mounted read-only asset library specifiers. */
export function librarySourcePath(assetLibraries: readonly string[], source: string) {
  const normalized = source.replaceAll('\\', '/').replace(/^\.\//, '');
  if (normalized.startsWith('/') || /^[a-z]:\//i.test(normalized)
    || normalized.split('/').some(part => part === '..' || part === '.' || part === '')) return undefined;
  const sorted = [...assetLibraries]
    .map(specifier => specifier.replaceAll('\\', '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
  for (const specifier of sorted) {
    if (normalized.startsWith(`${specifier}/`)) {
      return { specifier, path: normalized };
    }
  }
  return undefined;
}

function createCatalogAssetItem(
  asset: CatalogAsset,
  source: string,
  path: string,
  librarySpecifier: string | undefined,
  readOnly: boolean | undefined,
): CBAsset {
  return {
    type: 'asset',
    guid: asset.guid,
    kind: asset.kind,
    name: String((source.toLowerCase().endsWith('.pack.ts') ? asset.sourceKey : undefined)
      ?? asset.name ?? asset.label ?? asset.guid),
    packPath: path,
    publicationId: asset.publicationId,
    lifecycle: asset.lifecycle,
    ...(Array.isArray(asset.refs) ? { refs: [...asset.refs] } : {}),
    ...(librarySpecifier ? { librarySpecifier, readOnly } : {}),
  };
}

/** Presentation of configured authoring sources and mounted read-only libraries, never a filesystem inventory. */
export function projectCatalog({
  root,
  assetRoots,
  assetLibraries = [],
  showEngineContent = false,
  assets,
  sources = [],
  htmlFiles = [],
}: {
  root: string;
  assetRoots: readonly string[];
  assetLibraries?: readonly string[];
  showEngineContent?: boolean;
  assets: readonly CatalogAsset[];
  sources?: readonly PackSourceRow[];
  htmlFiles?: readonly string[];
}) {
  const visibleLibraries = assetLibraries
    .map(specifier => specifier.replaceAll('\\', '/').replace(/^\/+|\/+$/g, ''))
    .filter((specifier, index, list) => specifier.length > 0 && list.indexOf(specifier) === index)
    .filter(specifier => showEngineContent || !isEngineLibrary(specifier));
  const files = new Map<string, CBFile>();
  for (const asset of assets) {
    const source = asset.sourcePath ?? asset.path;
    if (!source) continue;
    const projectPath = assetSourcePath(root, assetRoots, source);
    const libraryMatch = projectPath ? undefined : librarySourcePath(visibleLibraries, source);
    const path = projectPath ?? libraryMatch?.path;
    if (!path) continue;
    const librarySpecifier = libraryMatch?.specifier;
    const readOnly = librarySpecifier !== undefined ? true : undefined;
    let file = files.get(path);
    if (!file) {
      file = {
        type: 'file',
        path,
        diskPath: source,
        name: path.split('/').at(-1)!,
        family: 'pack',
        assets: [],
        isAssetPackage: false,
        kindLabel: '',
        ...(librarySpecifier ? { librarySpecifier, readOnly: true } : {}),
      };
      files.set(path, file);
    }
    const item = createCatalogAssetItem(asset, source, path, librarySpecifier, readOnly);
    file.assets.push(item);
    file.family = fileFamilyOfWithAssets(file.name, file.assets);
    file.isAssetPackage = isPackSourceFileName(file.name) || isResourceGroup(file.assets.length);
  }
  for (const source of sources) {
    const path = assetSourcePath(root, assetRoots, source.sourcePath);
    if (!path || !isPackSourceFileName(path)) continue;
    let file = files.get(path);
    if (!file) {
      file = { type: 'file', path, diskPath: path, name: path.split('/').at(-1)!, family: 'pack', assets: [], isAssetPackage: true, kindLabel: '' };
      files.set(path, file);
    }
    file.isAssetPackage = true;
    if (source.diagnostic) file.diagnostic = source.diagnostic;
  }
  for (const source of htmlFiles) {
    const path = assetSourcePath(root, assetRoots, source);
    if (!path || !path.toLowerCase().endsWith('.html')) continue;
    const existing = files.get(path);
    if (existing) {
      existing.diskPath = path;
      existing.family = 'ui';
      existing.isAssetPackage = false;
      existing.kindLabel = 'HTML';
      continue;
    }
    files.set(path, { type: 'file', path, diskPath: path, name: path.split('/').at(-1)!, family: 'ui', assets: [], isAssetPackage: false, kindLabel: 'HTML' });
  }
  const folders = new Map<string, CBFolder>();
  const projectFilePaths = [...files.values()].filter(file => !file.librarySpecifier).map(file => file.path);
  for (const source of [...assetRoots.map(path => `${path}/`), ...projectFilePaths]) {
    const parts = source.split('/').slice(0, -1);
    for (let index = 0; index < parts.length; index++) {
      const path = parts.slice(0, index + 1).join('/');
      if (!folders.has(path)) folders.set(path, { type: 'folder', path, name: parts[index]!, childCount: 0 });
    }
  }
  for (const specifier of visibleLibraries) {
    if (!folders.has(specifier)) {
      folders.set(specifier, {
        type: 'folder',
        path: specifier,
        name: specifier,
        childCount: 0,
        librarySpecifier: specifier,
        readOnly: true,
      });
    }
  }
  for (const file of files.values()) {
    if (!file.librarySpecifier) continue;
    const relative = file.path.slice(file.librarySpecifier.length + 1);
    const parts = relative.split('/').slice(0, -1);
    for (let index = 0; index < parts.length; index++) {
      const path = `${file.librarySpecifier}/${parts.slice(0, index + 1).join('/')}`;
      if (!folders.has(path)) {
        folders.set(path, {
          type: 'folder',
          path,
          name: parts[index]!,
          childCount: 0,
          librarySpecifier: file.librarySpecifier,
          readOnly: true,
        });
      }
    }
  }
  for (const folder of folders.values()) {
    folder.childCount = [...folders.values(), ...files.values()].filter((item) =>
      parentFolderPath(item.path, item.librarySpecifier) === folder.path).length;
  }
  return { files: [...files.values()], folders: [...folders.values()] };
}

function folderTreeSegments(folder: Pick<CBFolder, 'path' | 'librarySpecifier'>): string[] {
  if (!folder.librarySpecifier) return folder.path.split('/');
  if (folder.path === folder.librarySpecifier) return [folder.librarySpecifier];
  return [folder.librarySpecifier, ...folder.path.slice(folder.librarySpecifier.length + 1).split('/')];
}

export function visibleCatalogFolders(folders: readonly CBFolder[], collapsed: ReadonlySet<string>) {
  return folders.filter((folder) => {
    const parts = folderTreeSegments(folder);
    return parts.every((_, index) => index === 0 || !collapsed.has(parts.slice(0, index).join('/')));
  }).sort((left, right) => {
    const a = folderTreeSegments(left);
    const b = folderTreeSegments(right);
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      const order = a[index]!.localeCompare(b[index]!);
      if (order !== 0) return order;
    }
    return a.length - b.length;
  });
}
