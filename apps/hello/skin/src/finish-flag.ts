import { createApp } from '@forgeax/engine-app/browser';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { defineSystem, Time, Update } from '@forgeax/engine/ecs';
import {
  Deformable,
  inspectPhysicsCapabilities,
  PhysicsSimulationControl,
  PhysicsWorldResource,
  Wind,
} from '@forgeax/engine-physics';
import rapier3dPlugin from '@forgeax/engine-physics-rapier3d';
import {
  MeshFilter,
  MeshRenderer,
  clothPoseWriter,
} from '@forgeax/engine/render';
import {
  configureRuntimeAssetCatalog,
  createRuntimeAssetImportTransport,
  runtimeBinding,
} from '@forgeax/apps-shared/asset-runtime-config';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { Cloth, Transform } from '@forgeax/engine/scene';
import { mountDeformableDrag } from './deformable-drag';
import { flagGuid } from './flag-identity';

const status = document.querySelector<HTMLOutputElement>('#status')!;
async function start() {
  const canvas = document.querySelector<HTMLCanvasElement>('#flag')!,
    pause = document.querySelector<HTMLButtonElement>('#pause')!;
  const inspect = new URLSearchParams(location.search).has('inspect');
  const app = (
    await createApp(
      canvas,
      {
        plugins: [rapier3dPlugin],
        renderPlugins: [standard3dBrowserPlugin()],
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
    sequence = Math.max(sequence, world.get(entity, Cloth).unwrap().sequence);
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
  const sim: PhysicsSimulationControl = { paused: true };
  world.insertResource(PhysicsSimulationControl, sim);
  const pw = world.getResource(PhysicsWorldResource);
  const physicsButton = document.querySelector<HTMLButtonElement>('#physics')!;
  let mode: 'script' | 'physics' = 'script';
  // Wind is engine-owned: this resource alone flies the flag while it is simulated.
  const wind: Wind = { velocity: [6, 0, 1.5], turbulence: 0.35 };
  world.insertResource(Wind, wind);
  const drag = mountDeformableDrag({
    world,
    pw,
    canvas,
    entity,
    camera: { eye: [2.9, 2.3, 3.6], target: [0, 0.9, 0], fov: 0.46 },
    profile: { pickRadius: 0.2, pickWindow: 0.14, clusterRadius: 0.3, maxStep: 0.08 },
  });
  const leavePhysics = () => {
    if (mode !== 'physics') return;
    drag.release();
    world.set(entity, Deformable, { enabled: false }).unwrap();
    mode = 'script';
    sim.paused = true;
    physicsButton.textContent = 'Physics';
  };
  pause.onclick = () => {
    if (mode === 'physics') {
      sim.paused = !sim.paused;
      pause.textContent = sim.paused ? 'Play' : 'Pause';
      status.value = sim.paused ? 'Physics paused' : 'Physics — drag the flag';
      return;
    }
    running = !running;
    pause.textContent = running ? 'Pause' : 'Play';
    status.value = running ? 'Playing' : 'Paused';
  };
  document.querySelector<HTMLButtonElement>('#step')!.onclick = () => {
    if (mode === 'physics') return;
    phase((Math.max(0, elapsed - 1.5) + 0.25) % 2);
  };
  document.querySelector<HTMLButtonElement>('#rest')!.onclick = () => {
    leavePhysics();
    rest();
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
      status.value = 'Physics — drag the flag';
      return;
    }
    leavePhysics();
    rest();
  };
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
        deformation: () => app.renderer.inspect().deformation,
        /** Leave physics mode and return to the scripted rest pose. */
        script: () => {
          leavePhysics();
          rest();
        },
        /** Enter physics mode with the given wind; returns whether the cloth is simulated. */
        simulate: (velocity: [number, number, number], turbulence = 0) => {
          wind.velocity = velocity;
          wind.turbulence = turbulence;
          if (mode === 'script') physicsButton.click();
          return pw.getDeformableStatus?.(entity);
        },
        completed: () => app.execution.report().frame.completed,
        /** Step simulation deterministically by `ticks` fixed 1/60s updates without intermediate GPU renders. */
        advance: (ticks: number) => {
          app.pause().unwrap();
          try {
            for (let i = 0; i < ticks; i++) app.stepFrame(1 / 60, { render: false }).unwrap();
          } finally {
            app.resume().unwrap();
          }
        },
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
      drag.dispose();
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
