import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

import {
  envFieldRange,
  formatEnvOverrideDiffJson,
  isEnvColorField,
  isEnvRadianAngleField,
} from '../packages/view-plugin-scene/src/environment-override.ts';
import {
  inspectorEntityFromInspection,
  inspectorSections,
  INTERNAL_INSPECTOR_COMPONENTS,
  isRuntimeAssetReference,
} from '../packages/view-plugin-inspector/src/inspection.ts';
import {
  buildReverseDependencyMap,
  candidateCatalogJsonUrls,
  collectReverseConsumers,
  parseCatalogDependencyEntries,
} from '../packages/view-plugin-content-browser/src/ui/reverse-dependencies.ts';

const repoRoot = resolve(import.meta.dirname, '../../..');
const retiredTokens = [
  'sun' + 'Scatter',
  'sky' + 'Opacity',
  'background' + 'Only',
  'sunAngular' + 'Radius',
  'shadowAngular' + 'Radius',
  'range' + 'Ev',
  'white' + 'Point',
  'generatedColor' + 'Lut',
];

describe('R7-4 Inspector ergonomics and schema alignment', () => {
  it('hides internal ECS components when showInternalEcs is false', () => {
    const source = inspectorEntityFromInspection({
      entityId: 'e1',
      targetId: 't1',
      components: [
        { name: 'Entity', values: {} },
        { name: 'GlobalTransform', values: {} },
        { name: 'TransformTreeChanged', values: {} },
        { name: 'ChildOf', values: {} },
        { name: 'Name', values: { value: 'Sun' } },
        { name: 'Atmosphere', values: { mieScale: 1 } },
        { name: 'Fog', values: { density: 0.002, color: [0, 0, 0], startDistance: 120 } },
      ],
    });
    const hiddenNames = inspectorSections(source, 'all', { showInternalEcs: false }).map((s) => s.component);
    assert.deepEqual(hiddenNames, ['Atmosphere', 'Fog']);
    const shownNames = inspectorSections(source, 'all', { showInternalEcs: true }).map((s) => s.component);
    for (const internal of INTERNAL_INSPECTOR_COMPONENTS) {
      if (source.components.some((c) => c.name === internal)) assert.ok(shownNames.includes(internal));
    }
  });

  it('formats Camera FOV in degrees, projection as label, and hides ortho fields on perspective cameras', () => {
    const makeCamera = (projection) => inspectorEntityFromInspection({
      entityId: 'cam',
      targetId: 't1',
      components: [{
        name: 'Camera',
        fields: {
          projection: { type: 'f32' },
          fov: { type: 'f32' },
          left: { type: 'f32' },
          right: { type: 'f32' },
          bottom: { type: 'f32' },
          top: { type: 'f32' },
          minBrightness: { type: 'f32' },
          maxBrightness: { type: 'f32' },
        },
        values: {
          projection,
          fov: (52 * Math.PI) / 180,
          left: -1,
          right: 1,
          bottom: -1,
          top: 1,
          minBrightness: -8,
          maxBrightness: 8,
        },
      }],
    });
    const perspFields = inspectorSections(makeCamera(0), 'common')[0].fields;
    assert.equal(perspFields.find((f) => f.key === 'fov').value, '52°');
    assert.equal(perspFields.find((f) => f.key === 'projection').value, 'Perspective');
    assert.equal(perspFields.some((f) => f.key === 'left'), false);
    assert.equal(perspFields.some((f) => f.key === 'right'), false);

    const orthoFields = inspectorSections(makeCamera(1), 'common')[0].fields;
    assert.equal(orthoFields.find((f) => f.key === 'projection').value, 'Orthographic');
    assert.equal(orthoFields.some((f) => f.key === 'left'), true);
    assert.equal(orthoFields.some((f) => f.key === 'top'), true);
  });

  it('formats Skylight rotation as Euler degrees and sourceCubemapAngle in degrees', () => {
    const half = Math.SQRT1_2;
    const source = inspectorEntityFromInspection({
      entityId: 'sky',
      targetId: 't1',
      components: [{
        name: 'Skylight',
        fields: {
          rotation: { type: 'vec4' },
          sourceCubemapAngle: { type: 'f32' },
          cubemapResolution: { type: 'u32' },
        },
        values: {
          rotation: [0, half, 0, half],
          sourceCubemapAngle: 45,
          cubemapResolution: 128,
        },
      }],
    });
    const fields = source.components[0].fields;
    const rot = fields.find((f) => f.key === 'rotation');
    assert.equal(rot.kind, 'angle3');
    assert.ok(Math.abs(rot.value.y - 90) < 0.01);
    assert.equal(fields.find((f) => f.key === 'sourceCubemapAngle').value, '45°');
  });

  it('recognizes valid live numeric runtime handles without emitting identity warning', () => {
    assert.equal(isRuntimeAssetReference({ kind: 'cloud-material-instance', handle: 16, rawValue: 16 }), true);
    assert.equal(isRuntimeAssetReference({ kind: 'material', handle: 16, rawValue: 16, status: 'missing' }), false);
    assert.equal(isRuntimeAssetReference({ kind: 'material', handle: 0, rawValue: 0 }), false);
  });
});

describe('R7-4 schema-driven Environment override & source hygiene', () => {
  it('classifies incoming environment schema fields dynamically with zero retired tokens', () => {
    assert.equal(isEnvColorField({ key: 'directionalInscatteringLuminance', value: [0.2, 0.4, 0.6] }), true);
    assert.equal(isEnvColorField({ key: 'color', value: [0, 0, 0] }), true);
    assert.equal(isEnvRadianAngleField('Camera', 'fov'), true);
    assert.equal(isEnvRadianAngleField('DirectionalLight', 'sourceAngle'), true);
    assert.deepEqual(envFieldRange('Skylight', 'cubemapResolution'), { min: 64, max: 512, step: 64 });
    assert.equal(envFieldRange('Camera', 'minBrightness').unit, 'EV');
    assert.equal(envFieldRange('Fog', 'startDistance').unit, 'm');

    const diff = JSON.parse(formatEnvOverrideDiffJson({
      channel: 'forgeax:env-override:v1',
      kind: 'snapshot',
      sceneGuid: 'scene-1',
      sceneName: 'Demo',
      entities: [],
      overrideCount: 1,
      overrides: { 'Sun (#2)': { DirectionalLight: { intensity: 3.5 } } },
    }));
    assert.equal(diff.overrideCount, 1);
    assert.equal(diff.overrides['Sun (#2)'].DirectionalLight.intensity, 3.5);
  });

  it('keeps owned R7-4 source files free of retired environment fields and cloudReadOnly locks', () => {
    const filesToCheck = [
      'tools/view/packages/view-plugin-scene/src/environment-override.ts',
      'tools/view/packages/view-plugin-inspector/src/inspection.ts',
      'tools/view/packages/view-plugin-inspector/src/ui/InspectorPanel.tsx',
      'tools/view/packages/view-plugin-inspector/src/ui/InspectorAuthoring.tsx',
      'tools/view/packages/viewer/src/shell/EnvironmentOverridePopover.tsx',
      'packages/devkit/src/host/resource-presentation-source.ts',
    ];
    for (const rel of filesToCheck) {
      const content = readFileSync(resolve(repoRoot, rel), 'utf8');
      for (const token of retiredTokens) {
        assert.equal(content.includes(token), false, `${rel} must not contain retired field ${token}`);
      }
      assert.equal(content.includes('cloudReadOnly'), false, `${rel} must not hardcode cloudReadOnly`);
    }
  });

  it('uses dual sibling tab containers without sticky pinned tab overlap', () => {
    const viewerCss = readFileSync(resolve(repoRoot, 'tools/view/packages/viewer/src/styles.css'), 'utf8');
    const stripCss = readFileSync(resolve(repoRoot, 'tools/view/packages/view-components/src/styles/page-tab-strip.css'), 'utf8');
    assert.equal(viewerCss.includes('position: sticky'), false);
    assert.ok(stripCss.includes('.fx-page-tab-strip__pinned'));
    assert.ok(stripCss.includes('data-overflow-right="true"'));
  });
});

describe('R7-4 Content Browser reverse dependencies (Where Used)', () => {
  it('derives sorted reverse consumers from Pack Catalog edges and ignores self-references', () => {
    const entries = parseCatalogDependencyEntries({
      entries: [
        { guid: 'tex-albedo', refs: [] },
        { guid: 'mat-glass', refs: ['tex-albedo', 'mat-glass'] },
        { guid: 'mesh-tower', refs: ['mat-glass'] },
        { guid: 'scene-lake', refs: ['mesh-tower', 'mat-glass', 'tex-albedo'] },
      ],
    });
    const reverseMap = buildReverseDependencyMap(entries);
    assert.deepEqual(reverseMap.get('tex-albedo'), ['mat-glass', 'scene-lake']);
    assert.deepEqual(reverseMap.get('mat-glass'), ['mesh-tower', 'scene-lake']);

    const assets = [
      { type: 'asset', guid: 'tex-albedo', kind: 'texture', name: 'albedo', packPath: 'assets/a.pack.ts' },
      { type: 'asset', guid: 'mat-glass', kind: 'material', name: 'glass', packPath: 'assets/m.pack.ts' },
      { type: 'asset', guid: 'mesh-tower', kind: 'mesh', name: 'tower', packPath: 'assets/g.pack.ts' },
      { type: 'asset', guid: 'scene-lake', kind: 'scene', name: 'lake', packPath: 'assets/s.pack.ts' },
    ];
    assert.deepEqual(
      collectReverseConsumers('mat-glass', reverseMap, assets).map((a) => a.guid),
      ['mesh-tower', 'scene-lake'],
    );
    assert.deepEqual(
      collectReverseConsumers('tex-albedo', reverseMap, assets).map((a) => a.guid),
      ['mat-glass', 'scene-lake'],
    );
    assert.deepEqual(
      candidateCatalogJsonUrls({ projectId: 'demo-app', targetId: 'target-1' })[0],
      '/__forgeax/engine-proxy/target-1/__pack/scopes/demo-app/1/catalog.json',
    );
  });

  it('parses top-level array and compact RuntimeCatalogWire payloads including publication refs', () => {
    const arrayEntries = parseCatalogDependencyEntries([
      { guid: 'tex-1', refs: [] },
      { guid: 'mat-1', refs: ['tex-1'] },
    ]);
    assert.deepEqual(buildReverseDependencyMap(arrayEntries).get('tex-1'), ['mat-1']);

    const compactEntries = parseCatalogDependencyEntries({
      schemaVersion: 'runtime-catalog-snapshot/1',
      scopeId: 'demo',
      generation: 1,
      authority: 'authoritative',
      entries: {
        schemaVersion: 'pack-index-tables/1',
        entries: [
          { guid: 'tex-2', packageUrl: '/a.pack', kind: 'texture' },
          { guid: 'mat-2', packageUrl: '/b.pack', kind: 'material', publicationIndex: 0 },
        ],
        publications: [
          { outputs: [{ guid: 'mat-2', refs: ['tex-2'] }] },
        ],
        projections: [],
      },
    });
    assert.deepEqual(buildReverseDependencyMap(compactEntries).get('tex-2'), ['mat-2']);
  });
});
