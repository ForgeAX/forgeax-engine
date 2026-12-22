import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type AnyScriptablePackDefinition,
  definePackageId,
  resolvePackParameterValues,
} from '../pack-authoring';
import { executePackBuild } from '../pack-parameter-bindings';
import {
  createScriptablePackModuleExecutorPool,
  loadScriptablePack,
} from '../scriptable-pack-node';
import { installPackProjectDependencies } from './support/pack-project-dependencies.js';

const directories: string[] = [];
function parameterValues(definition: AnyScriptablePackDefinition, overrides: unknown = {}) {
  if (!('parameters' in definition)) throw new Error('the fixture declares Pack parameters');
  return resolvePackParameterValues(definition, overrides).unwrap();
}
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
const source = (body: string, imports = '') => `
import { definePack, definePackageId } from '@forgeax/engine-pack/source';
import { ok } from '@forgeax/engine-types';
${imports}
export default definePack({
  schemaVersion: '2.0.0', packageId: definePackageId('01900000-0000-7000-8000-000000000077'),
  parameters: [
    { name: 'radius', type: 'f32', default: 1 },
    { name: 'color', type: 'vec3', default: [0.123, 0.456, 0.789], apply: { asset: 'scene/main', path: ['entities','sun','components','DirectionalLight','color'] } },
  ],
  build(context) { ${body} }
});`;
const output = (intensity: string) =>
  `return ok({ 'scene/main': { kind: 'scene', entities: { sun: { components: { DirectionalLight: { intensity: ${intensity} } } } } } });`;
async function file(text: string) {
  const directory = await mkdtemp(join(tmpdir(), 'forgeax-live-worker-'));
  directories.push(directory);
  await installPackProjectDependencies(directory, text.includes('@forgeax/engine/render'));
  const path = join(directory, 'example.pack.ts');
  await writeFile(path, text);
  return path;
}

describe('live Pack generation isolation in the actual Worker', () => {
  it('refuses an incompatible consumer Engine export instead of borrowing the loader Engine', async () => {
    const path = await file(
      source(
        output('1'),
        "import { RigidBody } from '@forgeax/engine/physics'; if (!RigidBody) throw new Error('missing native body schema');",
      ),
    );
    const consumer = join(path, '..', 'node_modules/@forgeax/engine');
    await mkdir(consumer, { recursive: true });
    await writeFile(
      join(consumer, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        type: 'module',
        exports: { './physics': './physics.mjs' },
      }),
    );
    await writeFile(join(consumer, 'physics.mjs'), 'export const installedOldSdk = true;');
    const loaded = await loadScriptablePack(path, { metadataOnly: true });
    expect(loaded).toMatchObject({
      ok: false,
      error: { code: 'pack-parameter-invalid', detail: { reason: 'module-load' } },
    });
    if (loaded.ok) throw new Error('Expected incompatible consumer Engine refusal');
    expect(JSON.stringify(loaded.error)).toContain('RigidBody');
  }, 30_000);
  it('uses the explicitly selected Engine public root and subpaths instead of an installed older npm Engine', async () => {
    const path = await file(
      source(
        output('selectedRoot + createStructuredInputProvider()'),
        "import { selectedRoot } from '@forgeax/engine'; import { createStructuredInputProvider } from '@forgeax/engine/vfx/render';",
      ).replace(
        / {2}parameters: \[.*?\n {2}\],/s,
        "  parameters: [{ name: 'radius', type: 'f32', default: 1 }],",
      ),
    );
    const installed = join(path, '..', 'node_modules/@forgeax/engine');
    const selected = join(path, '..', 'selected-engine');
    const selectedPackage = { name: '@forgeax/engine', root: selected };
    for (const root of [installed, selected]) {
      await mkdir(root, { recursive: true });
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          name: '@forgeax/engine',
          type: 'module',
          exports: { '.': './index.mjs', './vfx/render': './vfx.mjs' },
        }),
      );
    }
    await writeFile(join(installed, 'index.mjs'), 'export const selectedRoot = -100;');
    await writeFile(join(installed, 'vfx.mjs'), 'export const oldNpm = true;');
    await writeFile(join(selected, 'index.mjs'), 'export const selectedRoot = 40;');
    await writeFile(
      join(selected, 'vfx.mjs'),
      'export function createStructuredInputProvider(){return 2;}',
    );
    const definition = (
      await loadScriptablePack(path, { packageBinding: selectedPackage })
    ).unwrap();
    const built = await executePackBuild(definition, {
      packageId: definition.packageId,
      values: resolvePackParameterValues(definition, {}).unwrap(),
      readByGuid: vi.fn(),
    });
    expect(built).toMatchObject({
      ok: true,
      value: {
        'scene/main': {
          entities: { sun: { components: { DirectionalLight: { intensity: 42 } } } },
        },
      },
    });
    const unbound = await loadScriptablePack(path, { metadataOnly: true });
    expect(unbound.ok).toBe(false);
    await writeFile(
      join(installed, 'vfx.mjs'),
      'export function createStructuredInputProvider(){return 3;}',
    );
    const pool = createScriptablePackModuleExecutorPool({ maxWorkers: 1, maxTasksPerWorker: 4 });
    try {
      for (const [packageBinding, intensity] of [
        [selectedPackage, 42],
        [undefined, -97],
        [selectedPackage, 42],
      ] as const) {
        const loaded = (
          await loadScriptablePack(path, {
            executor: await pool.acquire(),
            ...(packageBinding === undefined ? {} : { packageBinding }),
          })
        ).unwrap();
        const result = await executePackBuild(loaded, {
          packageId: loaded.packageId,
          values: resolvePackParameterValues(loaded, {}).unwrap(),
          readByGuid: vi.fn(),
        });
        expect(result).toMatchObject({
          ok: true,
          value: {
            'scene/main': {
              entities: { sun: { components: { DirectionalLight: { intensity } } } },
            },
          },
        });
      }
    } finally {
      await pool.dispose();
    }
    await writeFile(
      join(selected, 'package.json'),
      JSON.stringify({ name: '@forgeax/engine', type: 'module', exports: { '.': './index.mjs' } }),
    );
    expect((await loadScriptablePack(path, { packageBinding: selectedPackage })).ok).toBe(false);
    const missing = join(path, '..', 'missing-selected-engine');
    const missingPackage = { ...selectedPackage, root: missing };
    expect((await loadScriptablePack(path, { packageBinding: missingPackage })).ok).toBe(false);
  }, 30_000);

  it('builds spatial and fixed temporal resolution cameras through pure render schema imports', async () => {
    const path = await file(
      source(
        `return ok({ 'scene/main': { kind: 'scene', entities: {
          sun: { components: { DirectionalLight: {} } },
          spatial: { components: { CameraView: { resolutionScale: 0.5 } } },
          temporal: { components: { Camera: { antialias: ANTIALIAS_TAA },
            DynamicResolution: { minScale: 0.5, maxScale: 0.5 } } }
        } } });`,
        "import { CameraView, DynamicResolution, ANTIALIAS_TAA } from '@forgeax/engine/render';",
      ).replace(
        '  build(context)',
        '  sceneComponents: [CameraView, DynamicResolution],\n  build(context)',
      ),
    );
    const definition = (await loadScriptablePack(path)).unwrap();
    expect(definition.sceneComponents?.map((component) => component.name)).toEqual([
      'CameraView',
      'DynamicResolution',
    ]);
    const built = await executePackBuild(definition, {
      packageId: definition.packageId,
      values: parameterValues(definition),
      readByGuid: vi.fn(),
    });
    expect(built.unwrap()['scene/main']).toMatchObject({
      entities: {
        spatial: { components: { CameraView: { resolutionScale: 0.5 } } },
        temporal: { components: { DynamicResolution: { minScale: 0.5, maxScale: 0.5 } } },
      },
    });
  }, 30_000);

  it('accepts the Atmosphere schema and rejects render names outside the generation list', async () => {
    const scene = `return ok({ 'scene/main': { kind: 'scene', entities: {
          sun: { components: { DirectionalLight: {} } },
          sky: { components: { Atmosphere: {} } }
        } } });`;
    const definition = (
      await loadScriptablePack(
        await file(
          source(scene, "import { Atmosphere } from '@forgeax/engine/render';").replace(
            '  build(context)',
            '  sceneComponents: [Atmosphere],\n  build(context)',
          ),
        ),
      )
    ).unwrap();
    expect(definition.sceneComponents?.map((component) => component.name)).toEqual(['Atmosphere']);
    const built = await executePackBuild(definition, {
      packageId: definition.packageId,
      values: parameterValues(definition),
      readByGuid: vi.fn(),
    });
    expect(built.unwrap()['scene/main']).toMatchObject({
      entities: { sky: { components: { Atmosphere: {} } } },
    });
    const rejected = await loadScriptablePack(
      await file(source(scene, "import { createRenderer } from '@forgeax/engine/render';")),
    );
    expect(rejected.ok).toBe(false);
    expect(JSON.stringify(rejected.ok ? undefined : rejected.error)).toContain(
      'createRenderer from @forgeax/engine/render: not on the live generation list; allowed: Materials',
    );
  }, 30_000);

  it('builds a cooked volumetric cloud binding through the pure schema vocabulary', async () => {
    const definition = (
      await loadScriptablePack(
        await file(
          source(
            `return ok({ 'scene/main': { kind: 'scene', entities: {
        sun: { components: { DirectionalLight: {} } },
        clouds: { components: { VolumetricCloudLayer: {
          material: '01900000-0000-7000-8000-000000000078', bottomMeters: 5000, thicknessMeters: 10000
        } } }
      } } });`,
            "import { VolumetricCloudLayer } from '@forgeax/engine/render';",
          ).replace(
            '  build(context)',
            '  sceneComponents: [VolumetricCloudLayer],\n  build(context)',
          ),
        ),
      )
    ).unwrap();
    expect(definition.sceneComponents?.map((component) => component.name)).toEqual([
      'VolumetricCloudLayer',
    ]);
    const built = await executePackBuild(definition, {
      packageId: definition.packageId,
      values: resolvePackParameterValues(definition, {}).unwrap(),
      readByGuid: vi.fn(),
    });
    expect(built.unwrap()['scene/main']).toMatchObject({
      entities: {
        clouds: {
          components: {
            VolumetricCloudLayer: {
              material: '01900000-0000-7000-8000-000000000078',
              bottomMeters: 5000,
              thicknessMeters: 10000,
            },
          },
        },
      },
    });
  }, 30_000);

  it('accepts Fog and the Camera bloom and exposure constants', async () => {
    const scene = `return ok({ 'scene/main': { kind: 'scene', entities: {
          sun: { components: { DirectionalLight: {} } },
          haze: { components: { Fog: { mode: FogModeValue.linear, near: 20, far: 200 } } },
          view: { components: { Camera: { bloom: BLOOM_ENABLED, exposure: 1.2,
            exposureMode: CAMERA_EXPOSURE_MODE_MANUAL } } }
        } } });`;
    const definition = (
      await loadScriptablePack(
        await file(
          source(
            scene,
            "import { BLOOM_ENABLED, CAMERA_EXPOSURE_MODE_MANUAL, Fog, FogModeValue } from '@forgeax/engine/render';",
          ).replace('  build(context)', '  sceneComponents: [Fog],\n  build(context)'),
        ),
      )
    ).unwrap();
    const built = await executePackBuild(definition, {
      packageId: definition.packageId,
      values: parameterValues(definition),
      readByGuid: vi.fn(),
    });
    expect(built.unwrap()['scene/main']).toMatchObject({
      entities: {
        haze: { components: { Fog: { mode: 2, near: 20, far: 200 } } },
        view: { components: { Camera: { bloom: 1, exposure: 1.2, exposureMode: 0 } } },
      },
    });
  }, 30_000);

  it('cold-builds the Game3D scene with its schema imports and live defaults', async () => {
    const path = fileURLToPath(
      new URL('../../../../templates/game-3d/assets/scene.pack.ts', import.meta.url),
    );
    expect((await loadScriptablePack(path, { metadataOnly: true })).ok).toBe(true);
    const definition = (await loadScriptablePack(path)).unwrap();
    const result = await executePackBuild(definition, {
      packageId: definition.packageId,
      values: parameterValues(definition),
      readByGuid: vi.fn(),
    });
    const scene = result.unwrap()['scene/showcase'];
    if (scene?.kind !== 'scene') throw new Error('Game3D showcase scene missing');
    const lights = Object.entries(scene.entities).flatMap(([name, entity]) =>
      Object.keys(entity.components)
        .filter((component) => component.endsWith('Light'))
        .map((component) => [name, component]),
    );
    expect(lights).toEqual([['sun', 'DirectionalLight']]);
    expect(scene).toMatchObject({
      kind: 'scene',
      entities: {
        sun: {
          components: {
            DirectionalLight: { color: [1, 0.95, 0.87], intensity: 12, castShadow: true },
          },
        },
        'sphere-reflection': {
          components: { ReflectionProbe: { resolution: 128, updateIntent: 1 } },
        },
      },
    });
  }, 30_000);

  it('publishes the two iron maps from one GPU pass for the Game3D Standard material', async () => {
    const path = fileURLToPath(
      new URL('../../../../templates/game-3d/assets/materials.pack.ts', import.meta.url),
    );
    const definition = (await loadScriptablePack(path)).unwrap();
    const built = await executePackBuild(definition, {
      packageId: definition.packageId,
      readByGuid: vi.fn(),
    });
    if (!built.ok) throw built.error;
    const outputs = built.value;
    expect(outputs['generator/rusted-iron']).toMatchObject({
      kind: 'texture-generator',
      passes: [{ kind: 'raster', writes: ['albedo', 'orm'] }],
    });
    for (const [output, colorSpace] of [
      ['albedo', 'srgb'],
      ['orm', 'linear'],
    ] as const) {
      expect(outputs[`gpu-texture/rusted-iron/${output}`]).toMatchObject({
        kind: 'gpu-texture',
        colorSpace,
        mips: { kind: 'generate' },
        source: { kind: 'generated', output },
      });
    }
    const recipe = outputs['generator/rusted-iron'];
    if (recipe?.kind !== 'texture-generator') throw new Error('Iron generator missing');
    const iron = recipe.values.ironColor;
    if (!Array.isArray(iron)) throw new Error('Expected a linear iron swatch');
    expect(iron[0]).toBeCloseTo(0.13286832, 6);
    const material = outputs['material/rusted-iron'];
    if (material?.kind !== 'material') throw new Error('Iron material missing');
    expect(material.values).toHaveProperty('baseColorTexture');
    expect(material.values).toHaveProperty('metallicRoughnessTexture');
    const ground = outputs['material/ground'];
    if (ground?.kind !== 'material') throw new Error('Ground material missing');
    const defaultSurface = ground.passes?.[0].program.moduleSlots?.surface;
    expect(defaultSurface).toBeDefined();
    expect(material.passes?.[0].program.moduleSlots?.surface).toBe(defaultSurface);
  }, 30_000);

  it('keeps live values out of generation across reused Worker leases', async () => {
    const path = await file(
      source(
        output('Object.keys(context.values).length + ownPack.parameters.length'),
        "import ownPack from './example.pack.ts';",
      ),
    );
    const pool = createScriptablePackModuleExecutorPool({ maxWorkers: 1, maxTasksPerWorker: 2 });
    try {
      for (const color of [
        [0.2, 0.3, 0.4],
        [0.7, 0.8, 0.9],
      ]) {
        const definition = (
          await loadScriptablePack(path, { executor: await pool.acquire() })
        ).unwrap();
        const values = parameterValues(definition, { color });
        const result = await executePackBuild(definition, {
          packageId: definition.packageId,
          values,
          readByGuid: vi.fn(),
        });
        expect(result.unwrap()['scene/main']).toMatchObject({
          entities: {
            sun: { components: { DirectionalLight: { intensity: 2, color } } },
          },
        });
      }
    } finally {
      await pool.dispose();
    }
  }, 30_000);

  it('removes live defaults from both the build context and self-imported module metadata', async () => {
    const path = await file(
      source(
        output('Object.keys(context.values).length + ownPack.parameters.length'),
        "import ownPack from './example.pack.ts';",
      ),
    );
    const definition = (await loadScriptablePack(path)).unwrap();
    const values = parameterValues(definition, { color: [0.2, 0.3, 0.4] });
    const result = await executePackBuild(definition, {
      packageId: definePackageId('01900000-0000-7000-8000-000000000077'),
      values,
      readByGuid: vi.fn(),
    });
    expect(result.unwrap()['scene/main']).toMatchObject({
      entities: {
        sun: { components: { DirectionalLight: { intensity: 2, color: [0.2, 0.3, 0.4] } } },
      },
    });
  }, 30_000);

  it.each([
    ['filesystem', "import { readFileSync } from 'node:fs';", "readFileSync('example.pack.ts');"],
    ['raw module source', "import raw from './example.pack.ts?raw';", 'String(raw);'],
    ['ambient source loader', '', "globalThis.process.getBuiltinModule('fs');"],
    ['destructured constructor', '', 'const { constructor: escape } = () => {};'],
    ['reflection', '', 'Object.getPrototypeOf(() => {});'],
    [
      'runtime physics service',
      "import { registerPhysicsComponents } from '@forgeax/engine/physics';",
      'registerPhysicsComponents();',
    ],
    [
      'runtime skinning plugin',
      "import { skinningPlugin } from '@forgeax/engine/geometry/skinning';",
      'skinningPlugin();',
    ],
  ])(
    'rejects %s before executing opted-in code',
    async (_name, imports, body) => {
      const path = await file(source(body + output('1'), imports));
      const loaded = await loadScriptablePack(path);
      expect(loaded.ok).toBe(false);
    },
    30_000,
  );

  it('blocks computed constructor escapes and retains numeric array loops', async () => {
    const escaped = await file(
      source(
        `const key = ['con', 'structor'].join(''); const fn = (() => {})[key]; return fn('return process')();`,
      ),
    );
    const bad = (await loadScriptablePack(escaped)).unwrap();
    await expect(
      bad.build({ packageId: bad.packageId, values: { radius: 1 }, readByGuid: vi.fn() } as never),
    ).rejects.toThrow(/numeric dynamic indices/);
    const indexed = await file(
      source(
        `const array = new Float32Array(4); for (let index = 0; index < array.length; index++) array[index] = index; ${output('array[3]')}`,
      ),
    );
    const good = (await loadScriptablePack(indexed)).unwrap();
    expect(
      await good.build({
        packageId: good.packageId,
        values: { radius: 1 },
        readByGuid: vi.fn(),
      } as never),
    ).toMatchObject({
      ok: true,
      value: {
        'scene/main': { entities: { sun: { components: { DirectionalLight: { intensity: 3 } } } } },
      },
    });
  }, 30_000);

  it('terminates cancelled generation without waiting for its full build timeout', async () => {
    const path = await file(source('while (true) {}'));
    const controller = new AbortController();
    const definition = (
      await loadScriptablePack(path, { signal: controller.signal, buildTimeoutMs: 30_000 })
    ).unwrap();
    const running = definition.build({
      packageId: definition.packageId,
      values: { radius: 1 },
      readByGuid: vi.fn(),
    } as never);
    controller.abort(new Error('author input changed'));
    await expect(running).rejects.toThrow('author input changed');
  }, 15_000);
});
