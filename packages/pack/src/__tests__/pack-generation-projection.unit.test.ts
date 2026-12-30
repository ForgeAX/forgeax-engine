import { describe, expect, it } from 'vitest';
import { readPackAuthoringDeclaration } from '../pack-authoring-literals.js';
import {
  projectPackGenerationModules,
  registerPackGenerationNamedImports,
} from '../pack-generation-projection.js';

registerPackGenerationNamedImports('water', [
  'WaterZoneInstance',
  'WaterBodyInstance',
  'WaterTerrainProvider',
  'SIMPLE_GERSTNER_WAVE_GENERATOR_ID',
]);

const source = (
  specifier: string,
) => `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { model, sel } from '${specifier}';
export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('01900000-0000-7000-8000-00000000a0f1'),
  parameters: [{ name: 'depth', type: 'f32', default: 0.1, apply: { asset: 'mesh/crate', path: ['lodHysteresis'] } }],
  build: ({ values }) => {
    const m = model();
    m.box({ size: [1, 1, 1], tag: 'shell' });
    m.extrude(sel.facing('+y'), { distance: values.depth, region: 'merged' });
    return m.finish({ key: 'crate' });
  },
});
`;

function project(text: string) {
  const declaration = readPackAuthoringDeclaration('crate.pack.ts', text).unwrap();
  return projectPackGenerationModules('crate.pack.ts', { 'crate.pack.ts': text }, declaration);
}

describe('live generation isolation imports', () => {
  it('admits only the Skin schema at the exact geometry skinning entry points', () => {
    for (const specifier of [
      '@forgeax/engine/geometry/skinning',
      '@forgeax/engine-geometry/skinning',
    ]) {
      const text = source(specifier).replace('model, sel', 'Skin');
      expect(() => project(text)).not.toThrow();
      expect(() => project(text.replace('Skin', 'skinningPlugin as Skin'))).toThrow();
      expect(() => project(text.replace(specifier, `${specifier}/plugin`))).toThrow();
      expect(() => project(text.replace(specifier, `${specifier}?raw`))).toThrow();
    }
  });

  it('admits Filmic, explicit bypass and existing ACES camera packs through both render entries', () => {
    for (const entry of ['@forgeax/engine/render', '@forgeax/engine-render']) {
      const text = source(entry).replace(
        'model, sel',
        'ANTIALIAS_INHERIT, TONEMAP_FILMIC, TONEMAP_NONE, TONEMAP_ACES_FILMIC',
      );
      expect(() => project(text)).not.toThrow();
      expect(() => project(text.replace('TONEMAP_FILMIC', 'createRenderer'))).toThrow();
    }
  });

  it('admits Bloom quality and sibling Camera / ReflectionProbe enum constants through both render entries', () => {
    const constants = [
      'BLOOM_QUALITY_LOW',
      'BLOOM_QUALITY_MEDIUM',
      'BLOOM_QUALITY_HIGH',
      'LOCAL_EXPOSURE_INHERIT',
      'ANTIALIAS_NONE',
      'ANTIALIAS_SMAA',
      'ANTIALIAS_TEMPORAL_UPSCALER',
      'ANTIALIAS_MSAA',
      'ANTIALIAS_MSAA_FXAA',
      'TONEMAP_LINEAR',
      'TONEMAP_REINHARD',
      'TONEMAP_REINHARD_EXTENDED',
      'TONEMAP_CINEON',
      'TONEMAP_AGX',
      'TONEMAP_NEUTRAL',
      'TRANSPARENCY_SORTED',
      'TRANSPARENCY_WEIGHTED_BLENDED',
      'REFLECTION_PROBE_UPDATE_ONCE',
    ].join(', ');
    for (const entry of ['@forgeax/engine/render', '@forgeax/engine-render']) {
      const text = source(entry).replace('model, sel', constants);
      expect(() => project(text)).not.toThrow();
      expect(() => project(text.replace('BLOOM_QUALITY_HIGH', 'createRenderer'))).toThrow();
    }
  });

  it('admits reflection probe authoring without admitting renderer execution', () => {
    for (const specifier of ['@forgeax/engine/render', '@forgeax/engine-render']) {
      const text = source(specifier).replace(
        `import { model, sel } from '${specifier}';`,
        `import { ReflectionProbe, REFLECTION_PROBE_UPDATE_ON_CHANGE } from '${specifier}';`,
      );
      expect(() => project(text)).not.toThrow();
      expect(() =>
        project(text.replace('REFLECTION_PROBE_UPDATE_ON_CHANGE', 'createRenderer')),
      ).toThrow();
    }
  });

  it('admits the modeling kernel through the umbrella subpath and the physical package', () => {
    for (const specifier of [
      '@forgeax/engine/modeling',
      '@forgeax/engine/modeling/edit',
      '@forgeax/engine-modeling',
      '@forgeax/engine-modeling/edit',
    ])
      expect(project(source(specifier))['crate.pack.ts']).toContain(specifier);
  });

  it('admits Pack mesh LOD generation but not the rest of Import', () => {
    for (const specifier of [
      '@forgeax/engine/import/mesh-lod-generator',
      '@forgeax/engine-import/mesh-lod-generator',
    ])
      expect(project(source(specifier))['crate.pack.ts']).toContain(specifier);
    expect(() => project(source('@forgeax/engine-import'))).toThrow();
  });

  it('admits pure Terrain and Water scene authoring descriptors while rejecting runtime water plugins', () => {
    const sceneWater = source('@forgeax/engine/scene').replace(
      "import { model, sel } from '@forgeax/engine/scene';",
      `import { Terrain } from '@forgeax/engine/terrain';\nimport { WaterZoneInstance, WaterBodyInstance, WaterTerrainProvider, SIMPLE_GERSTNER_WAVE_GENERATOR_ID } from '@forgeax/engine/water';`,
    );
    expect(() => project(sceneWater)).not.toThrow();
    expect(() =>
      project(sceneWater.replace('SIMPLE_GERSTNER_WAVE_GENERATOR_ID', 'waterScenePlugin')),
    ).toThrow();
  });

  it('rejects retired timer, tween, orbitPosition and CharacterMotor imports', () => {
    const timed = source('@forgeax/engine/scene').replace(
      "import { model, sel } from '@forgeax/engine/scene';",
      "import { Timer, Tween } from '@forgeax/engine/scene';",
    );
    expect(() => project(timed)).toThrow();
    const orbit = source('@forgeax/engine/scene').replace(
      "import { model, sel } from '@forgeax/engine/scene';",
      "import { orbitPosition, Transform } from '@forgeax/engine/scene';",
    );
    expect(() => project(orbit)).toThrow();
    const motor = source('@forgeax/engine/physics').replace(
      "import { model, sel } from '@forgeax/engine/physics';",
      "import { CharacterMotor } from '@forgeax/engine/physics';",
    );
    expect(() => project(motor)).toThrow();
  });

  it('admits the pointer-target marker while rejecting its plugin', () => {
    for (const specifier of [
      '@forgeax/engine/runtime/picking',
      '@forgeax/engine-runtime/picking',
    ]) {
      const text = source(specifier).replace('model, sel', 'Pickable');
      expect(() => project(text)).not.toThrow();
      expect(() => project(text.replace('Pickable', 'pointerTargetsPlugin'))).toThrow();
    }
  });

  it('keeps rejecting packages outside the pure generation surface', () => {
    let failure: unknown;
    try {
      project(source('@forgeax/engine/runtime'));
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: 'pack-source-mutation-unsupported',
      hint: expect.stringContaining('Packs declaring parameters run in live generation isolation'),
      detail: {
        reason:
          'live generation isolation: import @forgeax/engine/runtime is not a pure generation dependency',
      },
    });
  });
});
