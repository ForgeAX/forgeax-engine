import { createApp } from '@forgeax/engine-app/browser';
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { defineSystem, FixedTime, FixedUpdate, Time, Update } from '@forgeax/engine/ecs';
import {
  Deformable,
  inspectPhysicsCapabilities,
  PhysicsSimulation,
  PhysicsSimulationControl,
  PhysicsSync,
  PhysicsWorldResource,
} from '@forgeax/engine-physics';
import rapier3dPlugin from '@forgeax/engine-physics-rapier3d';
import {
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
import { Cloth, Transform } from '@forgeax/engine/scene';
import { mountDeformableDrag } from './deformable-drag';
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
  let windTime = 0;
  const windImpulses = new Float32Array(cloth.rest.length);
  const pinnedSet = new Set(cloth.pinnedNodes ?? []);
  const triangles = cloth.triangles;
  world
    .addSystem(
      FixedUpdate,
      defineSystem({
        name: 'finish-flag-wind',
        after: [PhysicsSync],
        before: [PhysicsSimulation],
        queries: [],
        fn: () => {
          if (mode !== 'physics' || sim.paused || !pw.hasDeformable?.(entity)) return;
          const snap = pw.getDeformableParticles?.(entity);
          if (!snap?.ok) return;
          const dt = world.getResource(FixedTime).delta;
          windTime += dt;
          windImpulses.fill(0);
          const pos = snap.value.positions;
          for (let t = 0; t + 2 < triangles.length; t += 3) {
            const ia = triangles[t]!;
            const ib = triangles[t + 1]!;
            const ic = triangles[t + 2]!;
            const ax = pos[ia * 3]!;
            const ay = pos[ia * 3 + 1]!;
            const az = pos[ia * 3 + 2]!;
            const bx = pos[ib * 3]!;
            const by = pos[ib * 3 + 1]!;
            const bz = pos[ib * 3 + 2]!;
            const cx = pos[ic * 3]!;
            const cy = pos[ic * 3 + 1]!;
            const cz = pos[ic * 3 + 2]!;
            const e1x = bx - ax;
            const e1y = by - ay;
            const e1z = bz - az;
            const e2x = cx - ax;
            const e2y = cy - ay;
            const e2z = cz - az;
            const nx = e1y * e2z - e1z * e2y;
            const ny = e1z * e2x - e1x * e2z;
            const nz = e1x * e2y - e1y * e2x;
            const dblArea = Math.hypot(nx, ny, nz);
            if (!(dblArea > 1e-7)) continue;
            const area = 0.5 * dblArea;
            const mx = (ax + bx + cx) / 3;
            const my = (ay + by + cy) / 3;
            const wave1 = Math.sin(6.0 * windTime - 2.8 * mx + 0.9 * my);
            const wave2 = Math.cos(9.2 * windTime - 4.4 * mx - 1.3 * my);
            const wx = 18.5 + 3.2 * wave1;
            const wy = 7.5 + 1.2 * wave2;
            const wz = 4.6 * wave1 + 2.4 * wave2;
            const invLen = 1 / dblArea;
            const nhx = nx * invLen;
            const nhy = ny * invLen;
            const nhz = nz * invLen;
            const wDotN = wx * nhx + wy * nhy + wz * nhz;
            // Combine normal aerodynamic pressure and tangential skin drag.
            const pressure = 1.8 * area * wDotN;
            const drag = 2.1 * area;
            const jx = (pressure * nhx + drag * wx) * (dt / 3);
            const jy = (pressure * nhy + drag * wy) * (dt / 3);
            const jz = (pressure * nhz + drag * wz) * (dt / 3);
            if (!pinnedSet.has(ia)) {
              const base = ia * 3;
              windImpulses[base]! += jx;
              windImpulses[base + 1]! += jy;
              windImpulses[base + 2]! += jz;
            }
            if (!pinnedSet.has(ib)) {
              const base = ib * 3;
              windImpulses[base]! += jx;
              windImpulses[base + 1]! += jy;
              windImpulses[base + 2]! += jz;
            }
            if (!pinnedSet.has(ic)) {
              const base = ic * 3;
              windImpulses[base]! += jx;
              windImpulses[base + 1]! += jy;
              windImpulses[base + 2]! += jz;
            }
          }
          pw.applyDeformableParticleImpulses?.(entity, { impulses: windImpulses });
        },
      }),
    )
    .unwrap();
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
