// Deformables showcase: a cape worn by a moving character, a flag in wind and a jelly block
// under a dropped ball, with the physics debug overlay one switch away.
import { createApp } from '@forgeax/engine-app/browser';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { defineSystem, type EntityHandle, FixedTime, FixedUpdate } from '@forgeax/engine/ecs';
import {
  PhysicsDebugLines,
  PhysicsSimulationControl,
  PhysicsWorldResource,
  Wind,
} from '@forgeax/engine-physics';
import rapier3dPlugin, { PhysicsStepSimulation, PhysicsSyncBackend } from '@forgeax/engine-physics-rapier3d';
import { debugLines, Name, PropagateTransformsFixed, Transform } from '@forgeax/engine/scene';
import {
  configureRuntimeAssetCatalog,
  createRuntimeAssetImportTransport,
  runtimeBinding,
} from '@forgeax/apps-shared/asset-runtime-config';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { CHARACTER, showcaseGuid, WALK } from './deformables-identity';

const status = document.querySelector<HTMLOutputElement>('#status')!;
const button = (id: string) => document.querySelector<HTMLButtonElement>(`#${id}`)!;
const BREEZE: [number, number, number] = [5, 0, 1.5];
const BALL_START: [number, number, number] = [2.9, 3.2, -0.2];

async function start() {
  const canvas = document.querySelector<HTMLCanvasElement>('#scene')!;
  const query = new URLSearchParams(location.search);
  const inspect = query.has('inspect');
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
  const { world } = app;
  const assets = world.assets;
  if (!(assets instanceof AssetRegistry)) throw new Error('Missing asset owner');
  configureRuntimeAssetCatalog(assets, runtimeBinding);
  const load = app.assets!;
  const scene = (await load.load(load.parseGuid(showcaseGuid('scene')), 'scene')).unwrap();
  const root = assets.instantiate(scene, world).unwrap();
  const named = new Map<string, EntityHandle>();
  for (const row of world.query({ read: [Name] }).unwrap()) named.set(row.get(Name).value, row.entity);
  const entity = (name: string) => {
    const found = named.get(name);
    if (found === undefined) throw new Error(`Scene is missing ${name}`);
    return found;
  };
  const character = entity('character');
  const cape = entity('cape');
  const flag = entity('flag');
  const jelly = entity('jelly');
  const ball = entity('ball');
  const pw = world.getResource(PhysicsWorldResource);

  // Everything below is ordinary game code: three resources and one Transform write per frame.
  // ?calm starts in still air, so the flag is seen hanging before any wind has touched it.
  const wind: Wind = { velocity: query.has('calm') ? [0, 0, 0] : [...BREEZE], turbulence: 0.3 };
  world.insertResource(Wind, wind);
  const debug: PhysicsDebugLines = { enabled: false };
  world.insertResource(PhysicsDebugLines, debug);
  const sim: PhysicsSimulationControl = { paused: false };
  world.insertResource(PhysicsSimulationControl, sim);

  let gait: 'walk' | 'dash' | 'stop' = 'walk';
  let dashLeft = 0;
  let angle = 0;
  /** Largest number of cape nodes inside the body on any frame since the last reset. */
  let capeInside = 0;
  let capeFarthest = 0;
  let jellyLowest = Number.POSITIVE_INFINITY;
  let jellyCrown = -1;
  const measure = () => {
    const body = world.get(character, Transform).unwrap().pos;
    const particles = pw.getDeformableParticles?.(cape);
    if (particles?.ok) {
      const p = particles.value.positions;
      let inside = 0;
      for (let n = 0; n < p.length; n += 3) {
        const dx = p[n]! - body[0]!;
        const dy = p[n + 1]! - body[1]!;
        const dz = p[n + 2]! - body[2]!;
        const along = Math.max(-CHARACTER.halfHeight, Math.min(CHARACTER.halfHeight, dy));
        if (Math.hypot(dx, dy - along, dz) < CHARACTER.radius - 0.01) inside++;
        capeFarthest = Math.max(capeFarthest, Math.hypot(dx, dy, dz));
      }
      capeInside = Math.max(capeInside, inside);
    }
    const block = pw.getDeformableParticles?.(jelly);
    if (block?.ok) {
      const p = block.value.positions;
      // The node in the middle of the top face, where the ball lands: found once, then followed.
      if (jellyCrown < 0) {
        let best = Number.NEGATIVE_INFINITY;
        for (let n = 0; n < p.length; n += 3) {
          const score = p[n + 1]! - Math.hypot(p[n]! - BALL_START[0]!, p[n + 2]! - BALL_START[2]!);
          if (score > best) {
            best = score;
            jellyCrown = n;
          }
        }
      }
      jellyLowest = Math.min(jellyLowest, p[jellyCrown + 1]!);
    }
  };
  world
    .addSystem(
      FixedUpdate,
      defineSystem({
        name: 'showcase-walk',
        before: [PropagateTransformsFixed, PhysicsSyncBackend],
        queries: [],
        fn: () => {
          const dt = world.getResource(FixedTime).delta;
          if (!sim.paused && gait !== 'stop') {
            if (gait === 'dash' && (dashLeft -= dt) <= 0) gait = 'walk';
            const speed = gait === 'dash' ? WALK.dashSpeed : WALK.speed;
            angle += (speed / WALK.radius) * dt;
            // Local +X faces along the path, so the cape on local -X trails behind.
            const yaw = -angle - Math.PI / 2;
            world
              .set(character, Transform, {
                pos: [
                  WALK.centre[0] + WALK.radius * Math.cos(angle),
                  CHARACTER.centreY,
                  WALK.centre[1] + WALK.radius * Math.sin(angle),
                ],
                quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)],
              })
              .unwrap();
          }
        },
      }),
    )
    .unwrap();
  world
    .addSystem(
      FixedUpdate,
      defineSystem({
        name: 'showcase-measure',
        after: [PhysicsStepSimulation],
        queries: [],
        fn: measure,
      }),
    )
    .unwrap();

  const dash = () => {
    gait = 'dash';
    dashLeft = 0.5;
  };
  const dropBall = () => {
    world.set(ball, Transform, { pos: BALL_START }).unwrap();
    pw.setBodyMotion?.(ball, {
      position: BALL_START,
      rotation: [0, 0, 0, 1],
      linearVelocity: [0, 0, 0],
      angularVelocity: [0, 0, 0],
    });
    jellyLowest = Number.POSITIVE_INFINITY;
  };
  const setWind = (blowing: boolean) => {
    wind.velocity = blowing ? [...BREEZE] : [0, 0, 0];
    button('wind').textContent = blowing ? 'Calm' : 'Wind';
  };
  const setDebug = (enabled: boolean) => {
    debug.enabled = enabled;
    button('debug').textContent = enabled ? 'Hide debug' : 'Debug draw';
  };
  button('dash').onclick = dash;
  button('stop').onclick = () => {
    gait = gait === 'stop' ? 'walk' : 'stop';
    button('stop').textContent = gait === 'stop' ? 'Walk' : 'Stop';
  };
  button('drop').onclick = dropBall;
  button('wind').onclick = () => setWind(wind.velocity.every((v) => v === 0));
  button('debug').onclick = () => setDebug(!debug.enabled);

  if (inspect)
    Object.assign(window, {
      showcase: {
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
        deformation: () => app.renderer.inspect().deformation,
        gait: (next: 'walk' | 'dash' | 'stop') => {
          if (next === 'dash') dash();
          else gait = next;
        },
        dropBall,
        wind: setWind,
        debug: setDebug,
        pause: (paused: boolean) => {
          sim.paused = paused;
        },
        resetMeasures: () => {
          capeInside = 0;
          capeFarthest = 0;
          jellyLowest = Number.POSITIVE_INFINITY;
        },
        state: () => ({
          status: {
            cape: pw.getDeformableStatus?.(cape),
            flag: pw.getDeformableStatus?.(flag),
            jelly: pw.getDeformableStatus?.(jelly),
          },
          errors: pw.getDeformableErrors?.() ?? [],
          character: Array.from(world.get(character, Transform).unwrap().pos),
          ball: Array.from(world.get(ball, Transform).unwrap().pos),
          capeInside,
          capeFarthest,
          jellyLowest,
          debugFloats: world.hasResource(PhysicsDebugLines) ? debugLines(world).floatCount : 0,
        }),
      },
    });
  app.renderer.subscribe((e) => {
    if (e.kind === 'error') {
      status.value = e.error.message;
      console.error(e.error);
    }
  });
  status.value = 'Cape, flag and jelly are simulated';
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
  status.value = String(error);
  console.error(error);
});
