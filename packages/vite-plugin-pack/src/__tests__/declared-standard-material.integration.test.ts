import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AssetRegistry,
  createMaterialLoader,
  materialPassOwnsProgram,
  selectMaterialPassProgram,
} from '@forgeax/engine-assets-runtime';
import { readMaterialContent, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import { defineComponent, World } from '@forgeax/engine-ecs';
import { type CookedMaterialRecord, validateCookedMaterialRecord } from '@forgeax/engine-pack';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  materialProgramContextForPass,
  validateMaterialTemplatePublication,
} from '@forgeax/engine-pack/material-cook';
import {
  definePack,
  parsePackSourceJson,
  projectDirectPackJson,
} from '@forgeax/engine-pack/source';
import { Materials, MeshRenderer } from '@forgeax/engine-render';
import { sceneAssetContribution } from '@forgeax/engine-scene';
import { ShaderRegistry } from '@forgeax/engine-shader';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import {
  type MaterialAsset,
  ok,
  resolveMaterialAsset,
  type SceneAsset,
} from '@forgeax/engine-types';
import { createParticleCodeNativeCookerFromRoots } from '@forgeax/engine-vfx-compiler';
import { expect, it, vi } from 'vitest';
import { loadMaterialFixture } from '../../../assets-runtime/src/__tests__/fixtures/runtime-material';
import {
  prepareRuntimeAssetPublication,
  publishRuntimeAssets,
} from '../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { AssetOutputProducerRegistry } from '../../../import/src/scriptable-pack';
import { buildScriptablePack } from '../../../import/src/scriptable-pack-build';
import {
  createDeclaredPackAssetSnapshotSource,
  prepareDirectPackTransport,
} from '../../../import/src/scriptable-pack-host';
import { materialAssetOutputProducer } from '../../../import/src/scriptable-pack-output-producers';
import { createMaterialPackCooker } from '../../../shader-compiler/src/index';
import { DEFAULT_MATERIAL_VARIANT_CONTEXT } from '../../../shader-compiler/src/material/variant-context';
import { materialSampledTextureBudget } from './helpers/material-sampled-texture-budget';

const publicationCooker = createMaterialPackCooker([], { profile: 'webgpu-storage' });

function expectWebGpuPublication(record: CookedMaterialRecord) {
  const selections = record.programs.flatMap((program) => program.selections);
  expect(selections.length).toBeGreaterThan(0);
  expect(new Set(selections.map((selection) => selection.context.backend))).toEqual(
    new Set(['webgpu']),
  );
  expect(selections.some((selection) => selection.context.capability === 'uniform-fallback')).toBe(
    false,
  );
}

it.each([
  ['arc-nova-shard.material.pack.json', 1, 0.035],
  ['arc-nova-ember-shard.material.pack.json', 0.68, 0.08],
] as const)(
  'publishes the Boss Lightning clearcoat selection in %s',
  async (file, clearcoat, roughness) => {
    const sourcePath = fileURLToPath(
      new URL(`../../../../apps/hello/boss-lightning/assets/${file}`, import.meta.url),
    );
    const source = await readFile(sourcePath, 'utf8');
    const parsed = parsePackSourceJson(JSON.parse(source)).unwrap();
    if (parsed.format !== 'direct') throw new Error('expected a direct material Pack');
    const result = await prepareDirectPackTransport({
      projected: projectDirectPackJson(parsed),
      sourcePath,
      sourceRevision: source,
      cookers: [publicationCooker],
      policy: {
        base: '/',
        packagePath: `assets/${file.replace('.pack.json', '.runtime-pack.json')}`,
        artifactPath: (guid, key) => `${guid}/${key}.bin`,
      },
    });
    if (!result.ok) throw result.error;
    const material = result.value.product.product.assets[0];
    expect(material, 'shard material requires a cooked publication').toBeDefined();
    if (material === undefined) throw new Error('published shard material required');
    const cooked = (material.payload as { cooked?: unknown }).cooked;
    expect(cooked, 'explicit clearcoat requires a cooked material publication').toBeDefined();
    const record = validateCookedMaterialRecord(cooked).unwrap();
    expectWebGpuPublication(record);
    expect(record.resolved.staticSwitches?.clearcoat).toBe(true);
    expect(record.resolved.values).toMatchObject({ clearcoat, clearcoatRoughness: roughness });
    const ready = await createMaterialLoader({
      loadPublication: async () => ({ guid: material.guid, record, artifacts: material.artifacts }),
    }).load({ guid: material.guid, specializationKey: record.specializationKey ?? '' });
    expect(ready.status).toBe('Ready');
    if (ready.status !== 'Ready') throw new Error('production material loader required');
    const registry = new AssetRegistry({
      shaderRegistry: new ShaderRegistry({
        device: {
          createShaderModule() {
            throw new Error('publication must not compile on the GPU');
          },
        },
        manifestUrl: undefined,
      }),
    });
    const { payload } = (await loadMaterialFixture(registry, ready.record)).unwrap();
    expect(registry.getMaterialProjectionForPayload(payload)?.staticSelection).toContain(
      'static-switch:clearcoat=true',
    );
  },
  30_000,
);

const IMPACT_VFX_WGSL = `#import forgeax_vfx::prelude::{VfxParticle, VfxSpawnContext, VfxUpdateContext, vfx_integrate, vfx_random_spawn}

fn vfx_spawn(ctx: VfxSpawnContext, particle: ptr<function, VfxParticle>) {
  let angle = vfx_random_spawn(ctx, 0u) * 6.2831853;
  let radius = sqrt(vfx_random_spawn(ctx, 1u)) * 0.55;
  (*particle).position = vec3<f32>(cos(angle) * radius, 0.05, sin(angle) * radius);
  (*particle).velocity = vec3<f32>(cos(angle) * 2.0, 1.6 + vfx_random_spawn(ctx, 2u) * 1.4, sin(angle) * 2.0);
  (*particle).color = vec4<f32>(0.15, 0.82, 1.0, 1.0);
  (*particle).sprite_size = vec2<f32>(0.28, 0.28);
  (*particle).sprite_rotation = 0.0;
  (*particle).lifetime = 0.72;
}

fn vfx_update(ctx: VfxUpdateContext, particle: ptr<function, VfxParticle>) {
  (*particle).velocity = (*particle).velocity * vec3<f32>(0.94, 0.96, 0.94);
  (*particle).velocity.y = (*particle).velocity.y - 3.6 * ctx.delta;
  vfx_integrate(ctx, particle);
  let life = saturate((*particle).age / (*particle).lifetime);
  let size = mix(0.28, 0.02, life);
  (*particle).sprite_size = vec2<f32>(size, size);
  (*particle).sprite_rotation = (*particle).sprite_rotation + ctx.delta * 4.0;
  (*particle).color = vec4<f32>(mix(vec3<f32>(0.15, 0.82, 1.0), vec3<f32>(0.25, 0.08, 1.0), life), 1.0 - life);
}
`;

function parseGuidOrThrow(value: string) {
  const result = AssetGuid.parse(value);
  if (!result.ok) throw result.error;
  return result.value;
}

async function createImpactVfxFixture(onCleanup: (fn: () => Promise<void>) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'forgeax-declared-impact-vfx-'));
  onCleanup(() => rm(dir, { recursive: true, force: true }));
  const packageId = '019fb264-3000-7000-8000-000000000080';
  const materialGuid = AssetGuid.format(
    AssetGuid.derive(parseGuidOrThrow(packageId), 'material/vfx'),
  );
  await writeFile(join(dir, 'impact.vfx.wgsl'), IMPACT_VFX_WGSL, 'utf8');
  const sourcePath = join(dir, 'impact-vfx.pack.json');
  const sourceText = JSON.stringify(
    {
      schemaVersion: '3.0.0',
      packageId,
      assets: {
        'material/vfx': {
          kind: 'material',
          payload: {
            staticSwitches: { clearcoat: true },
            passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
            values: {
              baseColor: [0.1, 0.65, 1, 1],
              emissive: [0.05, 0.55, 1],
              emissiveIntensity: 8,
              roughness: 0.25,
              clearcoat: 0.15,
            },
          },
          refs: [],
          artifacts: {},
        },
        'vfx/impact': {
          kind: 'particle-effect',
          payload: {
            schemaVersion: 3,
            emitters: [
              {
                id: 'impact-burst',
                capacity: 64,
                backend: { required: 'gpu' },
                space: 'local',
                schedule: { rate: 0, bursts: [{ time: 0, count: 20 }] },
                bounds: { kind: 'sphere', center: [0, 0, 0], radius: 2.4 },
                program: { module: 'impact.vfx.wgsl' },
                renderers: [{ kind: 'billboard', material: materialGuid, blend: 'additive' }],
              },
            ],
          },
          refs: [materialGuid],
          artifacts: {},
        },
      },
    },
    null,
    2,
  );
  await writeFile(sourcePath, sourceText, 'utf8');
  return { sourcePath, sourceText };
}

it('publishes a clearcoat template before selecting its WebGPU programs', async ({
  onTestFinished,
}) => {
  const packageId = parseGuidOrThrow('019fb264-3000-7000-8000-000000000079');
  const clearcoatGuid = AssetGuid.derive(packageId, 'material/clearcoat');
  const definition = definePack({
    schemaVersion: '2.0.0',
    packageId,
    name: 'Clearcoat Fixture',
    build: () =>
      ok({
        'material/clearcoat': Materials.surface({
          shadingModel: 'clear-coat',
          baseColor: [0.62, 0.045, 0.018, 1],
          metallic: 0.15,
          roughness: 0.4,
          clearcoat: 1,
          clearcoatRoughness: 0.08,
        }),
      }),
  });
  const fixtureDir = await mkdtemp(join(tmpdir(), 'forgeax-clearcoat-fixture-'));
  onTestFinished(() => rm(fixtureDir, { recursive: true, force: true }));
  const sourcePath = join(fixtureDir, 'materials.pack.ts');
  const outputs = new AssetOutputProducerRegistry();
  outputs.register(materialAssetOutputProducer);
  const result = await buildScriptablePack({
    definition,
    sourcePath,
    outputs,
    publicationGeneration: 7,
    cookers: [createMaterialPackCooker()],
  });
  expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true);
  if (!result.ok) throw result.error;
  const [material] = result.value.product.assets;
  if (material === undefined) throw new Error('Published clearcoat material required');
  expect(material.guid).toBe(AssetGuid.format(clearcoatGuid));
  const payload = material.payload as MaterialAsset & { cooked?: unknown; template?: unknown };
  expect(payload.cooked).toBeUndefined();
  const template = validateMaterialTemplatePublication(payload.template).unwrap();
  expect(template.guid).toBe(material.guid);
  expect(template.resolved.staticSwitches).toEqual({
    clearcoat: true,
    sheen: false,
    anisotropy: false,
    iridescence: false,
  });
  const passes = template.resolved.passes ?? [];
  expect(passes.map((pass) => pass.renderState?.tags)).toEqual([
    { LightMode: 'Forward' },
    { LightMode: 'Deferred' },
    { LightMode: 'ShadowCaster' },
  ]);
  expect(passes.map((pass) => pass.name)).toEqual(['forward', 'deferred', 'shadow-caster']);
  expect(payload.colorSpace).toBe('linear');
  expect(template.resolved.values).toMatchObject({
    baseColor: [0.62, 0.045, 0.018, 1],
    metallic: 0.15,
    roughness: 0.4,
    clearcoat: 1,
    clearcoatRoughness: 0.08,
  });
  const { path, digest } = template.sourceArtifact;
  expect(Object.keys(material.artifacts)).toEqual([path]);
  const artifact = material.artifacts[path];
  if (artifact === undefined) throw new Error('Clearcoat shader sources required');
  const registry = new AssetRegistry({
    shaderRegistry: new ShaderRegistry({
      device: {
        createShaderModule() {
          throw new Error('material admission must not use GPU compilation');
        },
      },
      manifestUrl: undefined,
      prepareProgramCompiler: prepareShaderProgramCompiler,
    }),
  });
  onTestFinished(() => registry.dispose());
  prepareRuntimeAssetPublication(
    [
      {
        guid: material.guid,
        asset: payload,
        refs: material.refs.map((reference) => reference.guid),
        artifacts: {
          [path]: {
            path,
            mediaType: artifact.mediaType,
            contentEncoding: 'identity',
            byteLength: artifact.bytes.byteLength,
            integrity: { algorithm: 'sha256', digest },
          },
        },
      },
    ],
    { [path]: artifact.bytes },
  )(registry);
  const handle = (await registry.load(material.guid, 'material')).unwrap();
  const projection = registry.getMaterialProjection(handle).unwrap();
  if (projection === undefined) throw new Error('Clearcoat material projection required');
  expect(projection.staticSelection).toContain('static-switch:clearcoat=true');
  expect(projection.passes.flatMap((pass) => pass.programs)).toEqual([]);
  for (const [name, lightMode] of [
    ['forward', 'Forward'],
    ['deferred', 'Deferred'],
    ['shadow-caster', 'ShadowCaster'],
  ] as const) {
    const context = materialProgramContextForPass(DEFAULT_MATERIAL_VARIANT_CONTEXT, lightMode);
    const program = selectMaterialPassProgram(projection, name, context);
    expect(program.context).toMatchObject({ backend: 'webgpu', capability: 'storage-buffer' });
    expect(registry.getMaterialArtifact(program.specializationKey)?.digest).toBe(
      program.artifactHash,
    );
    expect(materialPassOwnsProgram(projection, name, program.specializationKey)).toBe(true);
    expect(
      materialPassOwnsProgram(
        projection,
        name === 'forward' ? 'shadow-caster' : 'forward',
        program.specializationKey,
      ),
    ).toBe(false);
    expect(materialPassOwnsProgram(projection, name, template.sourceArtifact.digest)).toBe(false);
  }
  const world = new World({ assets: registry });
  expect(readMaterialContent(runtimeAssets(world.assets), handle).unwrap().values).toMatchObject({
    clearcoat: 1,
    clearcoatRoughness: 0.08,
  });
}, 30_000);

it('publishes the declared Standard shorthand and its dependent particle source', async ({
  onTestFinished,
}) => {
  const { sourcePath, sourceText } = await createImpactVfxFixture(onTestFinished);
  const parsed = parsePackSourceJson(JSON.parse(sourceText)).unwrap();
  if (parsed.format !== 'direct') throw new Error('direct authoring required');
  const result = await prepareDirectPackTransport({
    projected: projectDirectPackJson(parsed),
    sourcePath,
    sourceRevision: 'declared-standard-regression',
    cookers: [publicationCooker, createParticleCodeNativeCookerFromRoots([dirname(sourcePath)])],
    policy: {
      base: '/',
      packagePath: 'assets/declared.pack.json',
      artifactPath: (guid, key) => `${guid}/${key}.bin`,
      sink: () => {},
    },
  });
  expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true);
  if (!result.ok) throw new Error('declared content must be producer-ready');
  const assets = result.value.product.product.assets;
  const material = assets.find((asset) => asset.kind === 'material');
  const effect = assets.find((asset) => asset.kind === 'particle-effect');
  if (material === undefined || effect === undefined)
    throw new Error('the complete declared package is required');
  expect(effect.refs.map((reference) => reference.guid)).toContain(material.guid);
  const record = validateCookedMaterialRecord(
    (material.payload as { cooked: unknown }).cooked,
  ).unwrap();
  expectWebGpuPublication(record);
  expect(record.resolved.values).toMatchObject({
    emissive: [0.05, 0.55, 1],
    emissiveIntensity: 8,
    roughness: 0.25,
    clearcoat: 0.15,
  });
  expect(record.resolved.parameters.map((parameter) => parameter.name)).toContain(
    'clearcoatRoughness',
  );
  const loaded = await createMaterialLoader({
    loadPublication: async () => ({ guid: material.guid, record, artifacts: material.artifacts }),
  }).load({ guid: material.guid, specializationKey: record.specializationKey ?? '' });
  expect(loaded.status).toBe('Ready');
  if (loaded.status !== 'Ready') throw new Error('production material loader required');
  const registry = new AssetRegistry({
    shaderRegistry: new ShaderRegistry({
      device: {
        createShaderModule() {
          throw new Error('budget query must not use GPU compilation');
        },
      },
      manifestUrl: undefined,
    }),
  });
  const { payload: accepted, handle } = (
    await loadMaterialFixture(registry, loaded.record)
  ).unwrap();
  expect(registry.getMaterialProjectionForPayload(accepted)).toBeDefined();
  const world = new World({ assets: registry });
  expect(materialSampledTextureBudget(world, registry, handle)).toEqual({
    limit: 16,
    required: 16,
    transmission: 'none',
    parallax: 'none',
    conflicts: [],
  });

  expect(result.value.finalized.pack.assets.map((asset) => asset.guid).sort()).toEqual(
    assets.map((asset) => asset.guid).sort(),
  );
}, 30_000);

it('reads only the requested particle producer before full package publication', async ({
  onTestFinished,
}) => {
  const { sourcePath, sourceText } = await createImpactVfxFixture(onTestFinished);
  const parsed = parsePackSourceJson(JSON.parse(sourceText)).unwrap();
  if (parsed.format !== 'direct') throw new Error('direct authoring required');
  const projected = projectDirectPackJson(parsed);
  const effect = projected.assets.find((asset) => asset.kind === 'particle-effect');
  const material = projected.assets.find((asset) => asset.kind === 'material');
  if (effect === undefined || material === undefined)
    throw new Error('complete Brotato source required');
  const parseGuid = (value: string) => {
    const result = AssetGuid.parse(value);
    if (!result.ok) throw result.error;
    return result.value;
  };
  const particle = createParticleCodeNativeCookerFromRoots([dirname(sourcePath)]);
  const particleCook = vi.fn(particle.cook.bind(particle));
  const materialCook = vi.fn(() => {
    throw new Error('unrequested material producer must remain lazy');
  });
  const source = createDeclaredPackAssetSnapshotSource(
    new Map([
      [
        sourcePath,
        {
          format: 'pack.json' as const,
          sourcePath,
          sourceText,
          sourceRevision: 'brotato-content-read-regression',
          value: parsed,
        },
      ],
    ]),
    [
      { ...createMaterialPackCooker(), cook: materialCook },
      { ...particle, cook: particleCook },
    ],
    projected.assets.map((asset) => parseGuid(asset.guid)),
  );
  const [first, second] = await Promise.all([
    source.readByGuid(parseGuid(effect.guid)),
    source.readByGuid(parseGuid(effect.guid)),
  ]);
  expect(first.ok, first.ok ? '' : JSON.stringify(first.error)).toBe(true);
  expect(second.ok).toBe(true);
  expect(materialCook).not.toHaveBeenCalled();
  expect(particleCook).toHaveBeenCalledTimes(1);
  const snapshot = first.unwrap();
  expect(snapshot.asset).toMatchObject({ kind: 'particle-effect', schemaVersion: 3 });
  expect(snapshot.asset).not.toBe(second.unwrap().asset);
  expect(particleCook.mock.results[0]?.value).toBeDefined();
  const draft = await particleCook.mock.results[0]?.value;
  expect(draft?.refs).toContain(material.guid);
  expect(Object.keys(draft?.artifacts ?? {})).toContain('particle-effect/program.json');
  const failedMaterial = await source.readByGuid(parseGuid(material.guid));
  expect(failedMaterial.ok).toBe(false);
  if (failedMaterial.ok) throw new Error('the requested producer failure must remain observable');
  expect(failedMaterial.error.code).toBe('native-cook-failed');
  expect(materialCook).toHaveBeenCalledTimes(1);
  const again = await source.readByGuid(parseGuid(effect.guid));
  expect(again.ok).toBe(true);
  expect(particleCook).toHaveBeenCalledTimes(1);
}, 15_000);

it('publishes the declared Unlit shorthand beside an explicit custom animation schema', async () => {
  for (const file of ['base-material.pack.json', 'animated-target-material.pack.json']) {
    const sourcePath = fileURLToPath(
      new URL(`../../../../apps/game-capability-lab/assets/${file}`, import.meta.url),
    );
    const parsed = parsePackSourceJson(JSON.parse(await readFile(sourcePath, 'utf8'))).unwrap();
    if (parsed.format !== 'direct') throw new Error('direct authoring required');
    const result = await prepareDirectPackTransport({
      projected: projectDirectPackJson(parsed),
      sourcePath,
      sourceRevision: 'declared-unlit-regression',
      cookers: [publicationCooker],
      policy: {
        base: '/',
        packagePath: `assets/${file}`,
        artifactPath: (guid, key) => `${guid}/${key}.bin`,
        sink: () => {},
      },
    });
    expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true);
    if (!result.ok) throw new Error('declared content must be producer-ready');
    const material = result.value.product.product.assets.find((asset) => asset.kind === 'material');
    if (material === undefined) throw new Error('the declared material is required');
    const record = validateCookedMaterialRecord(
      (material.payload as { cooked: unknown }).cooked,
    ).unwrap();
    expectWebGpuPublication(record);
    const loaded = await createMaterialLoader({
      loadPublication: async () => ({ guid: material.guid, record, artifacts: material.artifacts }),
    }).load({ guid: material.guid, specializationKey: record.specializationKey ?? '' });
    expect(loaded.status).toBe('Ready');
    if (file === 'base-material.pack.json') {
      expect(record.resolved.values.baseColor).toEqual([0.6, 0.6, 0.6, 1]);
      expect(record.resolved.parameters.map((parameter) => parameter.name)).toContain(
        'alphaCutoff',
      );
      expect(
        new Set(record.programs.flatMap((program) => program.selections.map((s) => s.pass))),
      ).toEqual(new Set(['Forward', 'ShadowCaster']));
      for (const geometry of ['mesh', 'skinned']) {
        const shadow = record.programs
          .flatMap((program) => program.selections)
          .find(
            (selection) =>
              selection.pass === 'ShadowCaster' &&
              selection.context.capability === 'storage-buffer' &&
              selection.context.geometry === geometry,
          );
        expect(shadow?.address).toBe('direct');
        expect(shadow?.abi?.sceneIndexEntry).toBeUndefined();
        expect(shadow?.abi?.vertexInputs.some((input) => input.semantic === 'skinIndex')).toBe(
          geometry === 'skinned',
        );
        expect(shadow?.abi?.vertexInputs.some((input) => input.semantic === 'skinWeight')).toBe(
          geometry === 'skinned',
        );
      }
    } else {
      expect(record.resolved.parameters.map((parameter) => parameter.name)).toEqual([
        'baseColor',
        'time',
      ]);
      expect(record.resolved.passes?.[0]?.program.module).toBe('game_default::animated_target');
    }
  }
}, 30_000);

it('admits clearcoat on the material actually referenced by the authored BlueBall scene', async () => {
  const sourcePath = fileURLToPath(
    new URL('../../../../apps/game-capability-lab/assets/scene.pack.json', import.meta.url),
  );
  const parsed = parsePackSourceJson(JSON.parse(await readFile(sourcePath, 'utf8'))).unwrap();
  if (parsed.format !== 'direct') throw new Error('direct Lab authoring required');
  const projected = projectDirectPackJson(parsed);
  const scene = projected.assets.find((asset) => asset.sourceKey === 'scene/main');
  const intended = projected.assets.find((asset) => asset.sourceKey === 'material/blue-ball');
  if (scene === undefined || intended === undefined)
    throw new Error('Lab scene and BlueBall material required');
  const blueball = (scene.payload as { entities: SceneAsset['entities'] }).entities.blueball;
  const materialIndex = blueball?.components.MeshRenderer?.materials;
  if (!Array.isArray(materialIndex) || typeof materialIndex[0] !== 'number')
    throw new Error('authored material wire reference required');
  const guid = scene.refs[materialIndex[0]];
  const selected = projected.assets.find((asset) => asset.guid === guid);
  if (selected?.kind !== 'material') throw new Error('actual BlueBall scene material must resolve');
  expect(selected.guid).toBe(intended.guid);
  const draft = await publicationCooker.cook({
    guid: selected.guid,
    source: { kind: 'material', ...selected.payload } as MaterialAsset,
  });
  const record = validateCookedMaterialRecord(
    (draft.payload as { cooked: unknown }).cooked,
  ).unwrap();
  expectWebGpuPublication(record);
  const ready = await createMaterialLoader({
    loadPublication: async () => ({ guid: selected.guid, record, artifacts: draft.artifacts }),
  }).load({ guid: selected.guid, specializationKey: record.specializationKey ?? '' });
  if (ready.status !== 'Ready') throw new Error('published BlueBall root required');
  const registry = new AssetRegistry();
  const world = new World({ assets: registry });
  world.components.register(MeshRenderer).unwrap();
  world.components
    .register(
      defineComponent('SceneInstance', {
        source: { type: 'asset<scene>' },
        mapping: { type: 'array<entity>' },
        state: { type: 'unique<SceneInstanceState>' },
      }),
    )
    .unwrap();
  try {
    const {
      handle: authored,
      payload,
      projection,
    } = (await loadMaterialFixture(registry, ready.record)).unwrap();
    expect(payload.values?.clearcoat).toBe(0);
    expect(payload.parameters?.map((parameter) => parameter.name)).toEqual(
      expect.arrayContaining(['clearcoat', 'clearcoatRoughness']),
    );
    expect(
      resolveMaterialAsset('unknown', {
        unknown: { ...payload, values: { ...payload.values, undeclaredCoat: 1 } },
      }),
    ).toMatchObject({ ok: false, error: { code: 'material-value-unknown' } });
    registry.installDecoder(sceneAssetContribution.kind, sceneAssetContribution.decoder);
    publishRuntimeAssets(registry, [
      { guid: selected.guid, asset: payload },
      {
        guid: scene.guid,
        asset: {
          kind: 'scene',
          entities: { blueball: { components: { MeshRenderer: { materials: [0] } } } },
        } as SceneAsset,
        refs: [selected.guid],
      },
    ]);
    const sceneHandle = (await registry.load(scene.guid, 'scene')).unwrap();
    const entities = registry.instantiateFlat(sceneHandle, world).unwrap();
    const entity = entities[0];
    if (entity === undefined) throw new Error('BlueBall scene entity required');
    expect(Array.from(world.get(entity, MeshRenderer).unwrap().materials)).toEqual([authored]);
    const { cloneWithClearcoat } = await import(
      fileURLToPath(
        new URL(
          '../../../../apps/game-capability-lab/assets/plugins/clearcoat-material.ts',
          import.meta.url,
        ),
      )
    );
    const coated = cloneWithClearcoat(authored, registry);
    if (coated === undefined) throw new Error('actual Lab clearcoat clone required');
    expect(registry.read(coated).unwrap().values).toMatchObject({
      clearcoat: 0.85,
      clearcoatRoughness: 0.12,
    });
    expect(
      registry.getMaterialProjectionForPayload(
        runtimeAssets(registry).borrow<MaterialAsset>(coated).unwrap(),
      ),
    ).toBe(projection);
    const { cloneWithTexture } = await import(
      fileURLToPath(
        new URL(
          '../../../../apps/game-capability-lab/assets/plugins/jpeg-texture-swap.ts',
          import.meta.url,
        ),
      )
    );
    const texture = registry
      .create({
        kind: 'texture',
        format: 'rgba8unorm',
        colorSpace: 'linear',
        shape: { viewDimension: '2d', extent: { width: 1, height: 1 } },
        mips: { kind: 'none' },
        data: new Uint8Array([64, 128, 192, 255]),
      })
      .unwrap();
    for (const source of [authored, coated]) {
      const swapped = cloneWithTexture(source, registry, texture);
      if (swapped === undefined) throw new Error('actual JPEG swap clone required');
      expect(registry.read(swapped).unwrap().values).toMatchObject({
        ...registry.read(source).unwrap().values,
        baseColorTexture: texture,
      });
      expect(
        registry.getMaterialProjectionForPayload(
          runtimeAssets(registry).borrow<MaterialAsset>(swapped).unwrap(),
        ),
      ).toBe(projection);
      registry.release(swapped).unwrap();
    }
    expect(registry.read(authored).unwrap().values?.baseColorTexture).not.toBe(texture);
    registry.release(texture).unwrap();
    registry.release(coated).unwrap();
  } finally {
    registry.dispose();
  }
});
