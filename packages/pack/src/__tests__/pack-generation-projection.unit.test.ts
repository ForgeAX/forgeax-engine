import { describe, expect, it } from 'vitest';
import { readPackAuthoringDeclaration } from '../pack-authoring-literals.js';
import { projectPackGenerationModules } from '../pack-generation-projection.js';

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
    for (const specifier of ['@forgeax/engine/modeling', '@forgeax/engine-modeling'])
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
      `import { WaterZoneInstance, WaterBodyInstance, WaterTerrainProvider } from '@forgeax/engine/scene';\nimport { Terrain } from '@forgeax/engine/terrain';\nimport { SIMPLE_GERSTNER_WAVE_GENERATOR_ID, waterMaterialFamilySlots } from '@forgeax/engine/water';`,
    );
    expect(() => project(sceneWater)).not.toThrow();
    expect(() => project(sceneWater.replace('waterMaterialFamilySlots', 'waterPlugin'))).toThrow();
  });

  it('admits authored timers and tweens while rejecting their systems', () => {
    const timed = source('@forgeax/engine/scene').replace(
      "import { model, sel } from '@forgeax/engine/scene';",
      "import { Timer, TimerFinish, Tween, TweenEase } from '@forgeax/engine/scene';",
    );
    expect(() => project(timed)).not.toThrow();
    expect(() => project(timed.replace('TweenEase', 'AdvanceTimers'))).toThrow();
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

  it('admits the pure camera placement function while rejecting scene runtime helpers', () => {
    const placed = source('@forgeax/engine/scene').replace(
      "import { model, sel } from '@forgeax/engine/scene';",
      "import { orbitPosition, Transform } from '@forgeax/engine/scene';",
    );
    expect(() => project(placed)).not.toThrow();
    expect(() => project(placed.replace('orbitPosition', 'stepOrbitFollow'))).toThrow();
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
