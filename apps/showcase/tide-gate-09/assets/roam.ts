import type { GameHost } from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { defineSystem, type EntityHandle, Time, Update, type World } from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY, InputFrameStartScan } from '@forgeax/engine/input';
import {
  PropagateTransforms,
  sceneEntity,
  setTransformLookAt,
  Transform,
  worldResolveSceneEntity,
} from '@forgeax/engine/scene';
import { baggagePosition } from './harbor/baggage-lane.ts';
import { fanPosition, fanScale, fanYaw } from './harbor/condenser-layout.ts';
import { ferryPose } from './harbor/flight.ts';
import { outfallSpray } from './harbor/outfall-spray.ts';
import { mountRecorder } from './harbor/recorder-motion.ts';
import { openingView, type PlayerView, route, viewKey, views } from './harbor/route.ts';
import { basketBase, deckHeight, walkable } from './harbor/walkable.ts';

export function startHarbor(
  world: World,
  root: EntityHandle,
  host: GameHost | undefined,
  assets: AssetRegistry,
): () => void {
  const spray = outfallSpray(world, assets);
  const resolve = (key: string): EntityHandle =>
    worldResolveSceneEntity(world, root, sceneEntity('world/empty', key)).unwrap();
  const camera = resolve('camera');
  const shuttle = resolve('shuttle');
  const skimmer = resolve('skimmer');
  const sampler = resolve('sampler');
  const baggage = resolve('baggage');
  const basket = resolve('basket');
  const rain = resolve('rain');
  const dust = resolve('dust');
  const rotor = resolve('quay-fan-rotor');
  const sy = Math.sin(fanYaw / 2);
  const cy = Math.cos(fanYaw / 2);
  const rotorTransform = {
    pos: [fanPosition[0], fanPosition[1], fanPosition[2]] as [number, number, number],
    quat: [0, sy, 0, cy] as [number, number, number, number],
    scale: [fanScale, fanScale, fanScale] as [number, number, number],
  };
  const tickRecorder = mountRecorder(world, Transform, resolve);
  let recorder = tickRecorder(0);
  let x = -7.7;
  let z = 20.5;
  let yaw = Math.atan2(15.7, 35.5);
  let pitch = 0.16;
  let t = 0;
  let waypoint = 0;
  let tour = false;
  let distance = 0;

  function view(v: PlayerView): void {
    const [px, pz, lx, ly, lz] = v;
    x = px;
    z = pz;
    yaw = Math.atan2(lx - x, z - lz);
    pitch = Math.atan2(ly - (deckHeight(x, z) + 1.68), Math.hypot(lx - x, lz - z));
  }

  view(openingView);
  const keys = () => world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
  const state = () => ({
    x,
    z,
    eyeY: deckHeight(x, z) + 1.68,
    yaw,
    pitch,
    t,
    tour,
    recorder,
    waypoint,
    routeLength: route.length,
    distance,
  });
  const projection = host?.gameProjection?.registerRead({
    id: 'harbor.state',
    title: 'Harbor walk',
    read: state,
  });
  host?.setPointerLockAllowed?.(true);

  const tick = defineSystem({
    name: 'tidal-port/walk',
    after: [InputFrameStartScan],
    before: [PropagateTransforms],
    queries: [],
    fn() {
      const dt = Math.min(0.1, world.getResource(Time).delta);
      t += dt;
      const input = keys();
      const key = (code: string) => Number(input.keyboard.downCode(code));
      yaw += (key('ArrowRight') - key('ArrowLeft')) * 1.55 * dt;
      if (input.mouse.pointerLocked || input.mouse.button(2)) {
        yaw += input.mouse.movementDelta.x * 0.002;
        pitch = Math.min(1.33, Math.max(-1.33, pitch - input.mouse.movementDelta.y * 0.002));
      }
      for (const [i, v] of Object.values(views).entries()) {
        const shortcut = viewKey(i);
        if (shortcut && input.keyboard.justPressedCode(shortcut)) {
          tour = false;
          view(v);
        }
      }
      if (input.keyboard.justPressedCode('KeyJ')) {
        tour = !tour;
        if (tour) {
          view(views['01-landmark']!);
          waypoint = 1;
          distance = 0;
        }
      }
      const f = key('KeyW') - key('KeyS') + key('ArrowUp') - key('ArrowDown');
      const r = key('KeyD') - key('KeyA');
      const v = ((key('ShiftLeft') ? 5 : 3.3) * dt) / Math.max(1, Math.hypot(f, r));
      let dx = v * (f * Math.sin(yaw) + r * Math.cos(yaw));
      let dz = v * (-f * Math.cos(yaw) + r * Math.sin(yaw));
      if (tour) {
        const [wx, wz] = route[waypoint]!;
        const ax = wx - x;
        const az = wz - z;
        const d = Math.hypot(ax, az);
        if (d < 0.07) {
          if (++waypoint === route.length) tour = false;
          dx = dz = 0;
        } else {
          const step = Math.min(d, dt * 3.4);
          const angle = Math.atan2(ax, -az);
          dx = (ax / d) * step;
          dz = (az / d) * step;
          yaw += Math.atan2(Math.sin(angle - yaw), Math.cos(angle - yaw)) * Math.min(1, dt * 4);
          pitch *= Math.max(0, 1 - dt * 4);
        }
      }
      const oldX = x;
      const oldZ = z;
      if (walkable(x + dx, z) && Math.abs(deckHeight(x + dx, z) - deckHeight(x, z)) < 0.27)
        x += dx;
      if (walkable(x, z + dz) && Math.abs(deckHeight(x, z + dz) - deckHeight(x, z)) < 0.27)
        z += dz;
      distance += Math.hypot(x - oldX, z - oldZ);
      const eyeY = deckHeight(x, z) + 1.68;
      setTransformLookAt(
        world,
        camera,
        [x, eyeY, z],
        [x + Math.sin(yaw) * Math.cos(pitch), eyeY + Math.sin(pitch), z - Math.cos(yaw) * Math.cos(pitch)],
      ).unwrap();
      recorder = tickRecorder(t);
      const spin = t * 0.39;
      const sz = Math.sin(spin);
      const cz = Math.cos(spin);
      const q = rotorTransform.quat;
      q[0] = sy * sz;
      q[1] = sy * cz;
      q[2] = cy * sz;
      q[3] = cy * cz;
      world.set(rotor, Transform, rotorTransform).unwrap();
      spray.advance(t);
      world.set(rain, Transform, { pos: [0, -((t * 3.58) % 3.7), 0] }).unwrap();
      world
        .set(dust, Transform, { pos: [0.09 * Math.sin(t * 0.6), 0.048 * Math.sin(t * 0.7), 0] })
        .unwrap();
      world.set(shuttle, Transform, ferryPose(t)).unwrap();
      world
        .set(basket, Transform, {
          pos: [basketBase[0], basketBase[1] - 0.72 * (0.5 - 0.5 * Math.cos(t * 0.31)), basketBase[2]],
        })
        .unwrap();
      const cycle = (1 - Math.cos(t * 0.108)) * 0.5;
      world.set(baggage, Transform, { pos: baggagePosition(cycle) }).unwrap();
      const dip = 0.5 - 0.5 * Math.cos(t * 0.38);
      world.set(sampler, Transform, { pos: [0, -dip * 0.93, 0] }).unwrap();
      world
        .set(skimmer, Transform, {
          pos: [-0.5 + 1.2 * Math.sin(t * 0.18), -0.25 + 0.04 * Math.sin(t * 2), 4 + 7 * Math.sin(t * 0.15)],
        })
        .unwrap();
    },
  });

  world.addSystem(Update, tick).unwrap();
  return () => {
    world.removeSystem(Update, tick).unwrap();
    spray.dispose();
    projection?.();
    host?.setPointerLockAllowed?.(false);
  };
}
