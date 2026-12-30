import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildSceneTreeFilterOptions,
  compareComponentFilterIds,
  INTERNAL_SCENE_TREE_COMPONENTS,
} from '../hierarchy-filters.ts';
import {
  HIERARCHY_SCENE_FOLDER_ID,
  isSceneRootRow,
  normalizeSceneTreeResponse,
  normalizeSceneTreeRows,
  splitMiddleEllipsis,
  wrapWithVirtualSceneRoot,
} from '../hierarchy.ts';

describe('normalizeSceneTreeRows', () => {
  it('keeps an actual entity named Scene selectable below the View grouping row', () => {
    const rows = normalizeSceneTreeRows({ nodes: [
      { entityId: 'scene', name: 'Scene', componentNames: ['Transform'] },
      { entityId: 'mesh-1', parentId: 'scene', name: 'Cube', componentNames: ['MeshFilter'] },
    ] });
    assert.equal(rows.length, 3);
    assert.equal(rows[0].id, HIERARCHY_SCENE_FOLDER_ID);
    assert.equal(rows[1].id, 'scene');
    assert.equal(rows[1].kind, 'entity');
    assert.equal(rows[2].depth, 2);
  });

  it('wraps a flat Engine entity list under the virtual Scene folder', () => {
    const rows = normalizeSceneTreeRows({
      nodes: [
        { entityId: 'ground', name: 'Ground', componentNames: ['MeshFilter'] },
        { entityId: 'sun', name: 'Sun', componentNames: ['DirectionalLight'] },
      ],
    });
    assert.equal(rows[0].id, HIERARCHY_SCENE_FOLDER_ID);
    assert.equal(rows.length, 3);
    assert.equal(rows[1].id, 'ground');
    assert.equal(rows[1].depth, 1);
    assert.equal(rows[2].id, 'sun');
    assert.equal(rows[2].depth, 1);
  });

  it('keeps mixed leaf and nested roots under one Scene folder', () => {
    const rows = normalizeSceneTreeRows({
      nodes: [
        { entityId: 'player', name: 'Player' },
        { entityId: 'props', name: 'Props' }, { entityId: 'crate', parentId: 'props', name: 'Crate' },
      ],
    });
    assert.deepEqual(rows.map((row) => [row.id, row.depth]), [
      [HIERARCHY_SCENE_FOLDER_ID, 0],
      ['player', 1],
      ['props', 1],
      ['crate', 2],
    ]);
  });

  it('still shows the virtual Scene folder when the Engine tree is empty', () => {
    const rows = normalizeSceneTreeRows({ nodes: [] });
    assert.equal(rows.length, 1);
    assert.equal(isSceneRootRow(rows[0]), true);
  });
});

describe('normalizeSceneTreeResponse', () => {
  it('projects rows and filter options together', () => {
    const { rows, filterOptions } = normalizeSceneTreeResponse({
      filterOptions: [{ id: 'IgnoredLegacyPanelRule' }],
      nodes: [{ entityId: 'main-camera', name: 'Main Camera', componentNames: ['Camera', 'Transform'] }],
    });
    assert.equal(rows.length, 2);
    assert.equal(rows[1].componentNames?.includes('Camera'), true);
    assert.deepEqual(filterOptions.map((option) => option.id), ['Camera', 'Transform']);
  });
});

describe('compareComponentFilterIds', () => {
  it('orders lights before mesh components', () => {
    assert.ok(compareComponentFilterIds('DirectionalLight', 'MeshRenderer') < 0);
  });
});

describe('wrapWithVirtualSceneRoot', () => {
  it('does not nest a second Scene folder around an existing sentinel', () => {
    const rows = wrapWithVirtualSceneRoot([
      { id: HIERARCHY_SCENE_FOLDER_ID, name: 'Scene', kind: 'folder', depth: 0, hasChildren: true },
      { id: 'cube', name: 'Cube', kind: 'entity', depth: 1 },
    ]);
    assert.equal(rows.filter((row) => row.id === HIERARCHY_SCENE_FOLDER_ID).length, 1);
    assert.equal(rows[0].virtual, true);
  });
});

describe('R7-4 scene tree ergonomics', () => {
  it('labels an unnamed root SceneInstance with the scene asset name instead of Entity N', () => {
    const rows = normalizeSceneTreeRows(
      {
        nodes: [
          { entityId: 'e26', entity: 26, name: '', componentNames: ['SceneInstance', 'Transform'] },
          { entityId: 'e27', entity: 27, parentId: 'e26', name: '', componentNames: ['MeshRenderer'] },
        ],
      },
      { sceneLabel: 'LakeAndGlassTower' },
    );
    assert.equal(rows[1].name, 'LakeAndGlassTower');
    assert.equal(rows[2].name, 'Entity 27');
  });

  it('splits long names with middle-ellipsis so suffixes remain distinguishable', () => {
    const north = splitMiddleEllipsis('CloudDemo_Wall_North');
    const east = splitMiddleEllipsis('CloudDemo_Wall_East');
    assert.notEqual(north.tail, east.tail);
    assert.equal(north.head + north.tail, 'CloudDemo_Wall_North');
    assert.equal(east.head + east.tail, 'CloudDemo_Wall_East');

    const fish3 = splitMiddleEllipsis('fishing_cat_03');
    const fish7 = splitMiddleEllipsis('fishing_cat_07');
    assert.notEqual(fish3.tail, fish7.tail);
    assert.equal(splitMiddleEllipsis('Sun').tail, '');
  });

  it('hides internal ECS components from type filters unless showInternal is enabled', () => {
    const names = [...INTERNAL_SCENE_TREE_COMPONENTS, 'Camera', 'DirectionalLight', 'Fog'];
    const hidden = buildSceneTreeFilterOptions(names).map((opt) => opt.id);
    assert.deepEqual(hidden, ['Camera', 'DirectionalLight', 'Fog']);
    const shown = buildSceneTreeFilterOptions(names, new Map(), { showInternal: true }).map((opt) => opt.id);
    for (const internal of INTERNAL_SCENE_TREE_COMPONENTS) assert.ok(shown.includes(internal));
  });
});
