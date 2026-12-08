import { createApp } from '@forgeax/engine-app/browser';
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import {
  Cloth,
  MeshFilter,
  MeshRenderer,
  clothPoseWriter,
  createClothFeature,
} from '@forgeax/engine/render';
import {
  configureRuntimeAssetCatalog,
  createRuntimeAssetImportTransport,
  runtimeBinding,
} from '@forgeax/apps-shared/asset-runtime-config';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { Transform } from '@forgeax/engine/scene';
import { flagGuid } from './flag-identity';

const status = document.querySelector<HTMLOutputElement>('#status')!;
async function start() {
  const canvas = document.querySelector<HTMLCanvasElement>('#flag')!,
    pause = document.querySelector<HTMLButtonElement>('#pause')!;
  const inspect = new URLSearchParams(location.search).has('inspect');
  let requested = false;
  let observation: readonly number[] = [];
  const feature = createClothFeature(
    inspect
      ? {
          observeVertex: {
            requested: () => requested,
            index: 17 * 65 + 33,
            accept: (_name, p) => {
              requested = false;
              observation = Array.from(p);
            },
          },
        }
      : undefined,
  );
  const app = (
    await createApp(
      canvas,
      {
        features: [feature],
        ...(runtimeBinding ? { assetRuntimeBinding: runtimeBinding } : {}),
      },
      {
        ...forgeaxBundlerAdapter(),
        ...(import.meta.env.DEV
          ? { importTransport: createRuntimeAssetImportTransport(runtimeBinding) }
          : {}),
      },
    )
  ).unwrap();
  const { world } = app,
    assets = world.assets;
  if (!(assets instanceof AssetRegistry)) throw new Error('Missing Scene asset owner');
  configureRuntimeAssetCatalog(assets, runtimeBinding);
  const load = app.assets!;
  const scene = (await load.load(load.parseGuid(flagGuid('scene')), 'scene')).unwrap();
  const root = assets.instantiate(scene, world).unwrap();
  const [row] = Array.from(world.query({ read: [Cloth] }).unwrap());
  if (!row) throw new Error('Flag Scene is missing its cloth instance');
  const entity = row.entity,
    cloth = load.read(row.get(Cloth).asset).unwrap();
  const positions = Float32Array.from(cloth.rest);
  const publish = clothPoseWriter(world, entity).unwrap();
  let sequence = 0;
  let elapsed = 0,
    running = true;
  function pose(t: number, amp: number) {
    for (let i = 0; i < positions.length; i += 3) {
      const u = positions[i]! / 2,
        v = positions[i + 1]!;
      positions[i + 2] = amp * 0.28 * u * u * Math.sin(2 * Math.PI * (u - t / 2) + 0.6 * (v - 0.5));
    }
    publish(++sequence, positions).unwrap();
  }
  const freeze = () => {
    running = false;
    pause.textContent = 'Play';
  };
  function phase(t: number) {
    freeze();
    elapsed = t + 1.5;
    pose(t, 1);
    status.value = 'Phase ' + t.toFixed(2) + ' s';
  }
  function rest() {
    freeze();
    elapsed = 0;
    pose(0, 0);
    status.value = 'Rest pose';
  }
  pause.onclick = () => {
    running = !running;
    pause.textContent = running ? 'Pause' : 'Play';
    status.value = running ? 'Playing' : 'Paused';
  };
  document.querySelector<HTMLButtonElement>('#step')!.onclick = () =>
    phase((Math.max(0, elapsed - 1.5) + 0.25) % 2);
  document.querySelector<HTMLButtonElement>('#rest')!.onclick = rest;
  world
    .addSystem(
      Update,
      defineSystem({
        name: 'finish-flag-wave',
        queries: [],
        fn: () => {
          if (!running) return;
          elapsed += world.getResource(Time).delta;
          if (elapsed < 1) return;
          const x = Math.min(1, (elapsed - 1) * 2);
          pose(elapsed - 1.5, x * x * (3 - 2 * x));
        },
      }),
    )
    .unwrap();
  if (inspect)
    Object.assign(window, {
      flagInspection: {
        phase,
        rest,
        position: () => observation,
        completed: () => app.execution.report().frame.completed,
        pair: () => {
          rest();
          const scale: [number, number, number] = [0.55, 0.55, 0.55];
          world.set(entity, Transform, { pos: [-1.45, 0.85, 0], scale }).unwrap();
          const twin = world
            .spawn(
              { component: Transform, data: { pos: [0.05, 0.85, 0], scale } },
              { component: MeshFilter, data: world.get(entity, MeshFilter).unwrap() },
              { component: MeshRenderer, data: world.get(entity, MeshRenderer).unwrap() },
              { component: Cloth, data: { asset: world.get(entity, Cloth).unwrap().asset } },
            )
            .unwrap();
          return twin;
        },
        witness: () => {
          rest();
          observation = [];
          requested = true;
          positions[(4 * 17 + 8) * 3 + 2] = 0.125;
          publish(++sequence, positions).unwrap();
        },
      },
    });
  app.renderer.subscribe((e) => {
    if (e.kind === 'error') {
      console.error(e.error);
      status.value = e.error.message;
    }
  });
  status.value = 'Playing';
  app.start();
  addEventListener(
    'pagehide',
    () => {
      app.pause();
      world.despawn(root);
      app.dispose();
    },
    { once: true },
  );
}
void start().catch((error) => {
  console.error(error);
  status.value = String(error);
});
