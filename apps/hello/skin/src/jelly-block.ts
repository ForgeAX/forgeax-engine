import { createApp } from '@forgeax/engine-app/browser';
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import {
  Deformable,
  inspectPhysicsCapabilities,
  PhysicsSimulationControl,
  PhysicsWorldResource,
} from '@forgeax/engine-physics';
import rapier3dPlugin from '@forgeax/engine-physics-rapier3d';
import { createFleshFeature, fleshPoseWriter } from '@forgeax/engine/render';
import { Flesh } from '@forgeax/engine/scene';
import {
  configureRuntimeAssetCatalog,
  createRuntimeAssetImportTransport,
  runtimeBinding,
} from '@forgeax/apps-shared/asset-runtime-config';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { mountDeformableDrag } from './deformable-drag';
import { jellyGuid } from './jelly-identity';

const status = document.querySelector<HTMLOutputElement>('#status')!;
async function start() {
  const canvas = document.querySelector<HTMLCanvasElement>('#jelly')!,
    pause = document.querySelector<HTMLButtonElement>('#pause')!;
  const inspect = new URLSearchParams(location.search).has('inspect');
  let requested = false,
    observation: number[] = [];
  const feature = createFleshFeature(
    inspect
      ? {
          observeVertex: {
            index: 12 * 25 + 12,
            requested: () => requested,
            accept: (_, position) => {
              requested = false;
              observation = Array.from(position);
            },
          },
        }
      : undefined,
  );
  const app = (
    await createApp(
      canvas,
      {
        plugins: [rapier3dPlugin],
        features: [feature],
        pointerLockAllowed: () => false,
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
  if (!(assets instanceof AssetRegistry)) throw Error('Missing asset owner');
  configureRuntimeAssetCatalog(assets, runtimeBinding);
  const load = app.assets!,
    scene = (await load.load(load.parseGuid(jellyGuid('scene')), 'scene')).unwrap(),
    root = assets.instantiate(scene, world).unwrap();
  const row = Array.from(world.query({ read: [Flesh] }).unwrap())[0]!;
  const asset = load.read(row.get(Flesh).asset).unwrap(),
    writer = fleshPoseWriter(world, row.entity).unwrap();
  const positions = new Float32Array(asset.rest.length);
  let sequence = 0,
    elapsed = 0,
    running = true;
  function pose(compression: number) {
    for (let i = 0; i < positions.length; i += 3) {
      const h = asset.rest[i + 1]!,
        bulge = 1 + compression * (0.3 + 0.7 * (1 - Math.abs(h - 1)));
      positions[i] = asset.rest[i]! * bulge;
      positions[i + 1] = h * (1 - compression);
      positions[i + 2] = asset.rest[i + 2]! * bulge;
    }
    sequence = Math.max(sequence, world.get(row.entity, Flesh).unwrap().sequence);
    writer(++sequence, positions).unwrap();
  }
  function freeze(compression: number) {
    running = false;
    pause.textContent = 'Play';
    pose(compression);
    status.value = compression === 0 ? 'Rest pose' : 'Compressed';
  }
  const sim: PhysicsSimulationControl = { paused: true };
  world.insertResource(PhysicsSimulationControl, sim);
  const pw = world.getResource(PhysicsWorldResource);
  const physicsButton = document.querySelector<HTMLButtonElement>('#physics')!;
  const entity = row.entity;
  let mode: 'script' | 'physics' = 'script';
  const drag = mountDeformableDrag({
    world,
    pw,
    canvas,
    entity,
    camera: { eye: [3.8, 3.15, 5.1], target: [0, 0.93, 0], fov: 0.6 },
    profile: { pickRadius: 0.7, pickWindow: 0.45, clusterRadius: 1.15, maxStep: 0.25 },
  });
  const leavePhysics = () => {
    if (mode !== 'physics') return;
    drag.release();
    world.set(entity, Deformable, { enabled: false }).unwrap();
    mode = 'script';
    sim.paused = true;
    physicsButton.textContent = 'Physics';
  };
  document.querySelector<HTMLButtonElement>('#step')!.onclick = () => {
    if (mode === 'physics') return;
    freeze(0.48);
  };
  document.querySelector<HTMLButtonElement>('#rest')!.onclick = () => {
    leavePhysics();
    freeze(0);
  };
  pause.onclick = () => {
    if (mode === 'physics') {
      sim.paused = !sim.paused;
      pause.textContent = sim.paused ? 'Play' : 'Pause';
      status.value = sim.paused ? 'Physics paused' : 'Physics — drag the jelly';
      return;
    }
    running = !running;
    pause.textContent = running ? 'Pause' : 'Play';
    status.value = running ? 'Playing' : 'Paused';
  };
  physicsButton.onclick = () => {
    if (mode === 'script') {
      running = false;
      if (!inspectPhysicsCapabilities(pw).deformable) {
        status.value = 'Physics solver unavailable';
        return;
      }
      world.set(entity, Deformable, { enabled: true }).unwrap();
      mode = 'physics';
      sim.paused = false;
      pause.textContent = 'Pause';
      physicsButton.textContent = 'Script';
      status.value = 'Physics — drag the jelly';
      return;
    }
    leavePhysics();
    freeze(0);
  };
  world
    .addSystem(
      Update,
      defineSystem({
        name: 'jelly-compression',
        queries: [],
        fn: () => {
          if (!running) return;
          elapsed += world.getResource(Time).delta;
          const phase = elapsed % 3;
          const amount =
            phase < 0.55
              ? (0.48 * (1 - Math.cos((Math.PI * phase) / 0.55))) / 2
              : 0.48 * Math.exp(-3 * (phase - 0.55)) * Math.cos(9 * (phase - 0.55));
          pose(amount);
        },
      }),
    )
    .unwrap();
  if (inspect)
    Object.assign(window, {
      jellyInspection: {
        freeze,
        witness: (amount: number) => {
          observation = [];
          requested = true;
          freeze(amount);
        },
        position: () => observation,
        completed: () => app.execution.report().frame.completed,
      },
    });
  app.renderer.subscribe((e) => {
    if (e.kind === 'error') {
      status.value = e.error.message;
      console.error(e.error);
    }
  });
  status.value = 'Playing';
  app.start();
  addEventListener(
    'pagehide',
    () => {
      drag.dispose();
      app.pause();
      world.despawn(root);
      app.dispose();
    },
    { once: true },
  );
}
void start().catch((error) => {
  status.value = String(error);
  console.error(error);
});
