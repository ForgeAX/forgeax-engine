import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { it } from 'node:test';
import { build } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

it('renders collapsible single-output Pack cards without changing other source presentations', async () => {
  const bundled = await build({
    stdin: {
      contents: `export { CBGrid } from './CBGrid.tsx'; export { deriveViewItems } from './derived-view.ts';`,
      resolveDir: resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui'),
    },
    bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
    external: ['react', 'react/*'], loader: { '.css': 'empty' }, write: false,
  });
  const module = { exports: {} };
  new Function('require', 'module', bundled.outputFiles[0].text)(createRequire(import.meta.url), module);
  const { CBGrid, deriveViewItems } = module.exports;
  const file = (count, name = `pack-${count}.pack.ts`, isAssetPackage = true) => ({
    type: 'file', path: `assets/${name}`, diskPath: `assets/${name}`, name,
    family: 'pack', isAssetPackage, kindLabel: '',
    assets: Array.from({ length: count }, (_, index) => ({
      type: 'asset', guid: `asset-${index}`, kind: 'mesh', name: `mesh-${index}`, packPath: `assets/${name}`,
    })),
  });
  const render = (source, { expanded = false, searchQuery = '', families = ['pack'], layout = 'grid' } = {}) => {
    const expandedPacks = new Set(expanded ? [source.path] : []);
    const { viewItems: items, searchActive } = deriveViewItems({
      folders: [], files: [source], currentPath: 'assets', searchQuery,
      activeFamilies: new Set(families), activeKinds: new Set(),
      sortState: { key: 'name', dir: 'asc' }, expandedPacks, withKindLabel: value => value,
    });
    const noop = () => {};
    return renderToStaticMarkup(createElement(CBGrid, {
      items, searchActive, expandedPacks, layout, thumbnailSize: 96,
      selectedIds: new Set(), thumbnails: new Map(), onVisibleAssets: noop,
      onSelect: noop, onActivate: noop, onContextMenu: noop,
      onTogglePackExpansion: noop, onBlankClick: noop,
    }));
  };
  for (const layout of ['grid', 'list']) {
    for (const count of [1, 2]) {
      const source = file(count);
      for (const expanded of [false, true, false]) {
        const html = render(source, { layout, expanded });
        assert.match(html, new RegExp(`class="cb-group-badge${expanded ? ' open' : ''}"`));
        assert.match(html, new RegExp(`class="cb-group-badge-num">${count}</span>`));
        assert.equal((html.match(/data-cb-guid=/g) ?? []).length, expanded ? count : 0);
        assert.equal((html.match(/data-cb-group=/g) ?? []).length, expanded ? count + 1 : 0);
        assert.equal(html.includes('cb-pack-expanded'), expanded);
        assert.equal(html.includes('cb-group-card'), count > 1);
      }
    }
    for (const expanded of [false, true]) {
      assert.doesNotMatch(render(file(0), { layout, expanded }), /cb-group-badge|data-cb-group=/);
      assert.doesNotMatch(render(file(1, 'guide.html', false), { layout, expanded, families: [] }), /cb-group-badge|data-cb-group=/);
      const unfiltered = render(file(1), { layout, expanded, families: [] });
      assert.doesNotMatch(unfiltered, /data-cb-path=|cb-group-badge|data-cb-group=/);
      assert.match(unfiltered, /data-cb-guid="asset-0"/);
      const searched = render(file(1), { layout, expanded, searchQuery: 'pack-1' });
      assert.doesNotMatch(searched, /cb-group-badge|data-cb-group=/);
      assert.match(searched, /data-cb-guid="asset-0"/);
    }
  }
});

it('shows Pack source keys while retaining asset identity and other names', async () => {
  const bundled = await build({
    entryPoints: [resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui/workspace-catalog.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  const { projectCatalog } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const catalog = projectCatalog({ root: '/project', assetRoots: ['assets'], assets: [
    { guid: 'pack-guid', kind: 'mesh', sourcePath: 'assets/props.pack.ts', sourceKey: 'mesh/barrel', name: 'Old name' },
    { guid: 'fallback-guid', kind: 'mesh', sourcePath: 'assets/props.pack.ts' },
    { guid: 'image-guid', kind: 'texture', sourcePath: 'assets/sky.png', sourceKey: 'texture/sky', name: 'Sky' },
  ] });
  const assets = catalog.files.flatMap((file) => file.assets);
  assert.deepEqual(assets.map(({ guid, name }) => [guid, name]), [
    ['pack-guid', 'mesh/barrel'],
    ['fallback-guid', 'fallback-guid'],
    ['image-guid', 'Sky'],
  ]);
});

it('projects the Game 3D fixture source counts and directory tree', async () => {
  const [scenarioBundle, catalogBundle] = await Promise.all([
    build({ entryPoints: [resolve(import.meta.dirname, '../apps/view-fixture-host/src/scenarios/default.ts')], bundle: true, platform: 'node', format: 'esm', write: false }),
    build({ entryPoints: [resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui/workspace-catalog.ts')], bundle: true, platform: 'node', format: 'esm', write: false }),
  ]);
  const scenario = await import(`data:text/javascript;base64,${Buffer.from(scenarioBundle.outputFiles[0].contents).toString('base64')}`);
  const { projectCatalog } = await import(`data:text/javascript;base64,${Buffer.from(catalogBundle.outputFiles[0].contents).toString('base64')}`);
  const catalog = projectCatalog({ root: scenario.PROJECT_ROOT, assetRoots: scenario.PROJECT.assetRoots, assets: scenario.ASSETS });
  const counts = new Map(catalog.files.map(file => [file.path, file.assets.length]));
  assert.equal(scenario.PROJECT.name, 'Game 3D');
  for (const [path, count] of [
    ['assets/environment.pack.ts', 1], ['assets/fantasy-meshes.pack.ts', 3],
    ['assets/game.pack.ts', 1], ['assets/geometry.pack.ts', 8],
    ['assets/materials.pack.ts', 15], ['assets/physics.pack.json', 1],
    ['assets/scene.pack.ts', 4], ['assets/guide.ui.html', 1],
  ]) assert.equal(counts.get(path), count, path);
  for (const folder of ['assets/camera', 'assets/player', 'assets/runtime-vase', 'assets/ui', 'assets/world']) {
    assert(catalog.folders.some(item => item.path === folder), folder);
  }
});

it('promotes one output to its asset card while retaining empty and multiple-output sources', async () => {
  const bundled = await build({
    entryPoints: [resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui/derived-view.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  });
  const { deriveViewItems } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const files = [0, 1, 2].map((count) => ({
    type: 'file', path: `assets/pack-${count}.pack.json`, diskPath: `assets/pack-${count}.pack.json`,
    name: `pack-${count}.pack.json`, family: 'pack', isAssetPackage: true, kindLabel: '',
    assets: Array.from({ length: count }, (_, index) => ({
      type: 'asset', guid: `asset-${count}-${index}`, kind: 'mesh', name: `mesh-${index}`,
      packPath: `assets/pack-${count}.pack.json`,
    })),
  }));
  const derive = (expandedPacks) => deriveViewItems({
    folders: [], files, currentPath: 'assets', searchQuery: '',
    activeFamilies: new Set(), activeKinds: new Set(), sortState: { key: 'name', dir: 'asc' },
    expandedPacks, withKindLabel: (file) => file,
  }).viewItems;
  assert.deepEqual(derive(new Set()).map((item) => item.type), ['file', 'asset', 'file']);
  assert.deepEqual(derive(new Set(files.map((file) => file.path))).map((item) => item.type),
    ['file', 'asset', 'file', 'asset', 'asset']);
  const filtered = deriveViewItems({
    folders: [], files, currentPath: 'assets', searchQuery: 'no-match',
    activeFamilies: new Set(['texture']), activeKinds: new Set(['texture']),
    sortState: { key: 'name', dir: 'asc' }, expandedPacks: new Set(),
    withKindLabel: file => file, revealPath: 'assets/pack-1.pack.json',
  });
  assert.deepEqual(filtered.viewItems.map(item => item.type === 'asset' ? item.guid : item.path),
    ['asset-1-0']);
  assert.equal(filtered.searchActive, true, 'the search preference stays active during reveal');
  assert.equal(filtered.kindFilterActive, true, 'the kind preference stays active during reveal');
});

it('filters mixed Pack outputs by their asset file types', async () => {
  const bundled = await build({
    entryPoints: [resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui/derived-view.ts')],
    bundle: true, platform: 'node', format: 'esm', write: false,
  });
  const { deriveViewItems } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const packPath = 'assets/game.pack.ts';
  const file = {
    type: 'file', path: packPath, diskPath: packPath, name: 'game.pack.ts',
    family: 'pack', isAssetPackage: true, kindLabel: '',
    assets: ['scene', 'audio', 'mesh', 'texture'].map(kind => ({
      type: 'asset', guid: kind, kind, name: kind, packPath,
    })),
  };
  const filtered = (families, kinds = [], searchQuery = '') => deriveViewItems({
    folders: [], files: [file], currentPath: 'assets', searchQuery,
    activeFamilies: new Set(families), activeKinds: new Set(kinds),
    sortState: { key: 'name', dir: 'asc' }, expandedPacks: new Set(),
    withKindLabel: value => value,
  }).viewItems.map(item => item.type === 'asset' ? item.guid : item.path);
  assert.deepEqual(filtered(['scene']), ['scene']);
  assert.deepEqual(filtered(['audio']), ['audio']);
  assert.deepEqual(filtered(['model']), ['mesh']);
  assert.deepEqual(filtered(['image']), ['texture']);
  assert.deepEqual(filtered(['scene', 'audio']), ['scene', 'audio']);
  assert.deepEqual(filtered(['pack']), [packPath]);
  assert.deepEqual(filtered(['pack'], ['audio']), ['audio']);
  assert.deepEqual(filtered(['scene'], ['audio']), []);
  assert.deepEqual(filtered(['scene'], [], 'audio'), []);
  assert.deepEqual(filtered(['scene'], [], 'scene'), ['scene']);
  assert.deepEqual(filtered(['pack'], [], 'audio'), [packPath, 'audio']);
});

it('projects Pack source inventory even with no published assets or a broken sibling', async () => {
  const bundled = await build({
    entryPoints: [resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui/workspace-catalog.ts')],
    bundle: true, platform: 'node', format: 'esm', write: false,
  });
  const { projectCatalog } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const catalog = projectCatalog({ root: '/project', assetRoots: ['assets'], assets: [], sources: [
    { sourcePath: 'assets/empty.pack.json', revision: 'sha256:empty' },
    { sourcePath: 'assets/bad.pack.json', revision: 'sha256:bad', diagnostic: { code: 'pack-malformed-meta', hint: 'invalid JSON' } },
  ] });
  assert.deepEqual(catalog.files.map(file => file.path), ['assets/empty.pack.json', 'assets/bad.pack.json']);
  assert.deepEqual(catalog.files.map(file => file.assets.length), [0, 0]);
  assert.equal(catalog.files[1].diagnostic.code, 'pack-malformed-meta');
});

it('keeps descendants beside their parents and hides every collapsed ancestor', async () => {
  const bundled = await build({
    entryPoints: [resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui/workspace-catalog.ts')],
    bundle: true, platform: 'node', format: 'esm', write: false,
  });
  const { projectCatalog, visibleCatalogFolders } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const { folders } = projectCatalog({ root: '/project', assetRoots: ['assets'], assets: [
    { guid: 'one', kind: 'mesh', path: 'assets/z/mesh.pack.ts' },
    { guid: 'internal', kind: 'mesh', path: '.forgeax/generated/serve-proof/engine-builtins.pack.json' },
    { guid: 'two', kind: 'scene', path: 'assets/a/scene.pack.ts' },
    { guid: 'sibling', kind: 'mesh', path: 'assets-other/main.pack.ts' },
  ] });
  const paths = collapsed => visibleCatalogFolders(folders, new Set(collapsed)).map(folder => folder.path);
  assert.deepEqual(paths([]), ['assets', 'assets/a', 'assets/z']);
  assert.deepEqual(paths(['.forgeax', 'assets']), ['assets']);
  assert.deepEqual(paths(['.forgeax/generated']), ['assets', 'assets/a', 'assets/z']);
});

it('only projects configured asset directories across catalog, Pack and HTML sources', async () => {
  const bundled = await build({ entryPoints: [resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui/workspace-catalog.ts')], bundle: true, platform: 'node', format: 'esm', write: false });
  const { projectCatalog } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const catalog = projectCatalog({ root: '/project', assetRoots: ['content/art', 'shared', 'empty'], assets: [
    { guid: 'art', kind: 'mesh', path: '/project/content/art/model.pack.ts' },
    { guid: 'shared', kind: 'texture', path: 'shared/sky.png' },
    { guid: 'builtin', kind: 'mesh', path: '.forgeax/generated/engine.pack.json' },
    { guid: 'default', kind: 'mesh', path: 'assets/old.pack.ts' },
    { guid: 'prefix', kind: 'mesh', path: 'shared-other/old.pack.ts' },
    { guid: 'external', kind: 'mesh', path: '/dependency/mesh.pack.ts' },
    { guid: 'escape', kind: 'mesh', path: 'shared/../src/hidden.pack.ts' },
  ], sources: [{ sourcePath: 'src/code.pack.ts' }, { sourcePath: 'content/art/empty.pack.ts' }],
  htmlFiles: ['index.html', 'src/page.html', 'shared/guide.html'] });
  assert.deepEqual(catalog.files.map(file => file.path), [
    'content/art/model.pack.ts', 'shared/sky.png', 'content/art/empty.pack.ts', 'shared/guide.html',
  ]);
  assert(catalog.folders.some(folder => folder.path === 'empty'), 'configured empty roots remain navigable');
});

it('projects mounted external assetLibraries as read-only roots while gating @forgeax/engine/content behind showEngineContent', async () => {
  const bundled = await build({
    stdin: {
      contents: `
        export { projectCatalog, visibleCatalogFolders } from './workspace-catalog.ts';
        export { deriveViewItems, findLibrarySearchMatches } from './derived-view.ts';
        export { LIBRARIES_ROOT_PATH, fileSupportsDualPreview } from './format.ts';
      `,
      resolveDir: resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui'),
    },
    bundle: true, platform: 'node', format: 'esm', write: false,
  });
  const {
    projectCatalog,
    visibleCatalogFolders,
    deriveViewItems,
    findLibrarySearchMatches,
    LIBRARIES_ROOT_PATH,
    fileSupportsDualPreview,
  } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`);
  const assetLibraries = [
    '@forgeax/engine/content',
    '@forgeax-assets/light-function',
    '@forgeax-assets/light-function-materials',
  ];
  const assets = [
    { guid: 'scene-1', kind: 'scene', sourcePath: 'assets/courtyard.pack.ts', sourceKey: 'scene/courtyard' },
    { guid: 'lf-mat-1', kind: 'material', sourcePath: '@forgeax-assets/light-function-materials/lf-materials.pack.ts', sourceKey: 'material/lf-radial-fan' },
    { guid: 'lf-mat-2', kind: 'material', sourcePath: '@forgeax-assets/light-function-materials/lf-materials.pack.ts', sourceKey: 'material/lf-window-grid' },
    { guid: 'lf-logo', kind: 'texture', sourcePath: '@forgeax-assets/light-function/media/sanhu-logo.png', name: 'sanhu-logo' },
    { guid: 'engine-checker', kind: 'texture', sourcePath: '@forgeax/engine/content/checker.pack.ts', sourceKey: 'texture/checker' },
  ];

  const defaultCatalog = projectCatalog({ root: '/project', assetRoots: ['assets'], assetLibraries, assets });
  const libraryFolders = defaultCatalog.folders.filter(folder => folder.librarySpecifier);
  assert.deepEqual(
    visibleCatalogFolders(libraryFolders, new Set()).map(folder => folder.path),
    [
      '@forgeax-assets/light-function',
      '@forgeax-assets/light-function/media',
      '@forgeax-assets/light-function-materials',
    ],
  );
  assert.deepEqual(
    visibleCatalogFolders(libraryFolders, new Set(['@forgeax-assets/light-function'])).map(folder => folder.path),
    ['@forgeax-assets/light-function', '@forgeax-assets/light-function-materials'],
  );
  assert.equal(defaultCatalog.files.some(file => file.librarySpecifier === '@forgeax/engine/content'), false);

  const lfPack = defaultCatalog.files.find(file => file.path === '@forgeax-assets/light-function-materials/lf-materials.pack.ts');
  assert(lfPack);
  assert.equal(lfPack.readOnly, true);
  assert.equal(fileSupportsDualPreview(lfPack), false, 'read-only library files do not request project-root source preview');
  assert.equal(lfPack.assets.every(asset => asset.readOnly === true), true);

  const engineVisible = projectCatalog({
    root: '/project', assetRoots: ['assets'], assetLibraries, showEngineContent: true, assets,
  });
  assert(engineVisible.folders.some(folder => folder.path === '@forgeax/engine/content' && folder.readOnly === true));
  assert(engineVisible.files.some(file => file.path === '@forgeax/engine/content/checker.pack.ts'));

  // Project-scoped search inside assets returns 0 local hits but detects library match jump target.
  const localSearch = deriveViewItems({
    folders: defaultCatalog.folders,
    files: defaultCatalog.files,
    currentPath: 'assets',
    searchQuery: 'lf-radial-fan',
    activeFamilies: new Set(),
    activeKinds: new Set(),
    sortState: { key: 'name', dir: 'asc' },
    expandedPacks: new Set(),
    withKindLabel: value => value,
  });
  assert.deepEqual(localSearch.viewItems, []);
  const summary = findLibrarySearchMatches({
    files: defaultCatalog.files,
    searchQuery: 'lf-radial-fan',
    activeFamilies: new Set(),
    activeKinds: new Set(),
  });
  assert.equal(summary.matchCount, 1);
  assert.deepEqual(summary.libraries, ['@forgeax-assets/light-function-materials']);
  assert.equal(summary.targetPath, '@forgeax-assets/light-function-materials');

  // Navigating to the jumped library folder with search active narrows to the matching material.
  const librarySearch = deriveViewItems({
    folders: defaultCatalog.folders,
    files: defaultCatalog.files,
    currentPath: summary.targetPath,
    searchQuery: 'lf-radial-fan',
    activeFamilies: new Set(),
    activeKinds: new Set(),
    sortState: { key: 'name', dir: 'asc' },
    expandedPacks: new Set(),
    withKindLabel: value => value,
  });
  assert.deepEqual(
    librarySearch.viewItems.map(item => item.type === 'asset' ? item.name : item.path),
    ['@forgeax-assets/light-function-materials/lf-materials.pack.ts', 'material/lf-radial-fan'],
  );

  // Libraries root shows top-level mounted libraries when idle and surfaces nested matches when searching.
  const libsRootIdle = deriveViewItems({
    folders: defaultCatalog.folders,
    files: defaultCatalog.files,
    currentPath: LIBRARIES_ROOT_PATH,
    searchQuery: '',
    activeFamilies: new Set(),
    activeKinds: new Set(),
    sortState: { key: 'name', dir: 'asc' },
    expandedPacks: new Set(),
    withKindLabel: value => value,
  });
  assert.deepEqual(
    libsRootIdle.viewItems.map(item => item.type === 'folder' ? item.path : item.name),
    ['@forgeax-assets/light-function', '@forgeax-assets/light-function-materials'],
  );

  const libsRootSearch = deriveViewItems({
    folders: defaultCatalog.folders,
    files: defaultCatalog.files,
    currentPath: LIBRARIES_ROOT_PATH,
    searchQuery: 'sanhu-logo',
    activeFamilies: new Set(),
    activeKinds: new Set(),
    sortState: { key: 'name', dir: 'asc' },
    expandedPacks: new Set(),
    withKindLabel: value => value,
  });
  assert.deepEqual(
    libsRootSearch.viewItems.map(item => item.type === 'folder' ? item.path : item.name),
    ['@forgeax-assets/light-function', 'sanhu-logo'],
  );
});

it('classifies gpu-texture and texture-generator under texture filters with localized labels and image icons', async () => {
  const bundled = await build({
    stdin: {
      contents: `
        export { deriveViewItems, assetKindLabel } from './derived-view.ts';
        export { kindIcon } from './icons.ts';
        export { default as en } from '../i18n/locales/en.json';
        export { default as zh } from '../i18n/locales/zh.json';
      `,
      resolveDir: resolve(import.meta.dirname, '../packages/view-plugin-content-browser/src/ui'),
    },
    bundle: true, platform: 'node', format: 'esm', write: false,
  });
  const { deriveViewItems, assetKindLabel, kindIcon, en, zh } = await import(
    `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString('base64')}`
  );
  const packPath = 'assets/textures/textures.pack.ts';
  const file = {
    type: 'file', path: packPath, diskPath: packPath, name: 'textures.pack.ts',
    family: 'pack', isAssetPackage: true, kindLabel: '',
    assets: [
      { type: 'asset', guid: 'tex-1', kind: 'texture', name: 'texture/albedo', packPath },
      { type: 'asset', guid: 'gpu-1', kind: 'gpu-texture', name: 'gpu-texture/granite/albedo', packPath },
      { type: 'asset', guid: 'gen-1', kind: 'texture-generator', name: 'generator/granite-stone', packPath },
      { type: 'asset', guid: 'smp-1', kind: 'sampler', name: 'sampler/linear', packPath },
      { type: 'asset', guid: 'mat-1', kind: 'material', name: 'material/stone', packPath },
    ],
  };
  const byTextureKind = deriveViewItems({
    folders: [], files: [file], currentPath: 'assets/textures', searchQuery: '',
    activeFamilies: new Set(), activeKinds: new Set(['texture']),
    sortState: { key: 'name', dir: 'asc' }, expandedPacks: new Set(),
    withKindLabel: value => value,
  });
  assert.deepEqual(
    byTextureKind.viewItems.map(item => item.guid).sort(),
    ['gen-1', 'gpu-1', 'tex-1'],
  );
  const byImageFamily = deriveViewItems({
    folders: [], files: [file], currentPath: 'assets/textures', searchQuery: '',
    activeFamilies: new Set(['image']), activeKinds: new Set(),
    sortState: { key: 'name', dir: 'asc' }, expandedPacks: new Set(),
    withKindLabel: value => value,
  });
  assert.deepEqual(
    byImageFamily.viewItems.map(item => item.guid).sort(),
    ['gen-1', 'gpu-1', 'tex-1'],
  );
  const lookup = (locale) => (key) => key.split('.').reduce((acc, part) => acc?.[part], locale) ?? key;
  for (const kind of ['gpu-texture', 'texture-generator', 'ies-profile']) {
    assert.notEqual(assetKindLabel(kind, lookup(en)), en.contentBrowser.assetKinds.default, `en label for ${kind}`);
    assert.notEqual(assetKindLabel(kind, lookup(zh)), zh.contentBrowser.assetKinds.default, `zh label for ${kind}`);
  }
  assert.equal(kindIcon('gpu-texture'), kindIcon('texture'));
  assert.equal(kindIcon('texture-generator'), kindIcon('texture'));
});
