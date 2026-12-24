import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  discoverEngineTemplates,
  ENGINE_RESOURCE_ALLOWLIST,
  ENGINE_SOURCE_WASM,
  ENGINE_TEMPLATES,
} from '../forgeax/engine-package-lib.mjs';
import { reduceTestProject } from '../test/reduce-test-project.mjs';

test('lightweight projects cap nested authored bake resolution without changing the job', async () => {
  const authored = await readFile(
    new URL('../../templates/game-3d/assets/player/character.pack.ts', import.meta.url),
    'utf8',
  );
  const root = await mkdtemp(resolve(tmpdir(), 'engine-ci-bake-'));
  try {
    await mkdir(resolve(root, 'assets/player'), { recursive: true });
    const target = resolve(root, 'assets/player/character.pack.ts');
    const evaluate = (source) =>
      runInNewContext(
        stripTypeScriptTypes(
          source.replace(/^import .*;\n/gm, '').replace('export default ', 'globalThis.pack = '),
        ),
        {
          definePack: (value) => value,
          CONVOY_DEFAULT_RESOLUTION: 1024,
          PACKAGE_IDS: { character: 'character-package' },
          CONVOY_JOB: {},
          CONVOY_OUTPUT_KEYS: ['mesh', 'rig', 'animation', 'material', 'texture'],
        },
      );
    for (const [requested, expected] of [
      [512, 512],
      [256, 512],
      [2048, 1024],
    ]) {
      await writeFile(target, authored);
      await reduceTestProject(root, { proceduralTextureResolution: requested });
      const reduced = await readFile(target, 'utf8');
      const pack = evaluate(reduced);
      assert.equal(pack.parameters[0].default, expected);
      assert.equal(pack.parameters[0].minimum, 512);
      assert.equal(pack.parameters[0].maximum, 2048);
      assert.equal(pack.packageId, 'character-package');
      assert.equal(
        pack.build.toString(),
        evaluate(authored).build.toString(),
        'geometry, rig, animation and output production are unchanged',
      );
      await reduceTestProject(root, { proceduralTextureResolution: requested });
      assert.equal(await readFile(target, 'utf8'), reduced, 'projection is idempotent');
    }
    assert.equal(
      await readFile(
        new URL('../../templates/game-3d/assets/player/character.pack.ts', import.meta.url),
        'utf8',
      ),
      authored,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Engine template discovery fails closed on orphan and invalid descriptors', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-engine-templates-'));
  try {
    await mkdir(resolve(root, 'orphan'));
    assert.throws(() => discoverEngineTemplates(root), /engine-template-descriptor-missing/);
    await rm(resolve(root, 'orphan'), { recursive: true, force: true });
    await mkdir(resolve(root, 'broken'));
    await writeFile(
      resolve(root, 'broken', 'template.json'),
      JSON.stringify({ id: 'broken', purpose: 'broken', defaultIdentity: {}, journeys: [] }),
    );
    assert.throws(() => discoverEngineTemplates(root), /engine-template-descriptor-invalid/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Engine source contract keeps template discovery, resource allowlist and WASM closure explicit', () => {
  assert.deepEqual(
    ENGINE_TEMPLATES.map(({ id }) => id),
    ['empty', 'game-2d', 'game-3d'],
  );
  assert.ok(ENGINE_RESOURCE_ALLOWLIST.some(({ id }) => id === 'preview-canonical-kit'));
  assert.ok(ENGINE_SOURCE_WASM.some(({ package: name }) => name === '@forgeax/engine-render-wasm'));
});

test('game-3d waits for its own player body before consuming a saved checkpoint', async () => {
  const source = await readFile(
    new URL('../../templates/game-3d/assets/player/checkpoint.ts', import.meta.url),
    'utf8',
  );
  const physicsKey = Symbol('physics');
  const timeKey = Symbol('time');
  const checkpoint = { x: 7, y: 8, z: 9, yaw: 1, pitch: 0.2 };
  const install = runInNewContext(
    stripTypeScriptTypes(source.replace(/^import .*;\n/gm, '').replace('export ', '')) +
      '\ninstallCheckpoint',
    {
      AUDIO_ENGINE_RESOURCE_KEY: Symbol('audio'),
      FixedTime: timeKey,
      PhysicsWorldResource: physicsKey,
      defineGameSaveFormat: () => ({ read: async () => ({ ok: true, value: checkpoint }) }),
    },
  );
  const bodies = new Set([1]);
  const resources = new Map([
    [timeKey, { tick: 19 }],
    [physicsKey, { hasBody: (entity) => bodies.has(entity) }],
  ]);
  const world = {
    getResource: (key) => resources.get(key),
    hasResource: (key) => resources.has(key),
  };
  const calls = [];
  const player = {
    entity: 2,
    teleport: (position) => calls.push([...position]),
    setLook: ({ yaw, pitch }) => calls.push([yaw, pitch]),
  };
  const setup = install(world, { saves: {} }, player, '', undefined, undefined, (s) =>
    calls.push(s),
  );
  const cleanup = (await setup.next()).value;
  const resume = (await setup.next()).value;
  try {
    resume();
    assert.deepEqual(calls, []);
    bodies.add(player.entity);
    resume();
    resume();
    assert.deepEqual(calls, [[7, 8, 9], [1, 0.2], 'Checkpoint restored']);
  } finally {
    cleanup();
  }
});
