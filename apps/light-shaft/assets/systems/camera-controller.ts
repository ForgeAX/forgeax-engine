import type { EntityHandle, World } from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine/input';
import { Camera } from '@forgeax/engine/render';
import { resetTransformInterpolation, setTransformLookAt } from '@forgeax/engine/scene';
import { cameras as poses } from '../shared/scene-defaults.ts';
import { clamp, isVector, type CameraPose, type Vec3 } from './protocol.ts';

const RAD = Math.PI / 180;

function add(a: Vec3, b: Vec3, scale = 1): Vec3 {
  return [a[0] + b[0] * scale, a[1] + b[1] * scale, a[2] + b[2] * scale];
}
function mix(a: Vec3, b: Vec3, t: number) {
  return add(a, add(b, a, -1), t);
}
function forward(yaw: number, pitch: number): Vec3 {
  return [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
}
function angles(pose: CameraPose) {
  const [x, y, z] = add(pose.target, pose.position, -1);
  return { yaw: Math.atan2(x, -z), pitch: Math.atan2(y, Math.hypot(x, z)), radius: Math.hypot(x, y, z) };
}

export function createCameraController(world: World) {
  let entity: EntityHandle;
  let base = poses.A1;
  let shown = base;
  let transition: { from: CameraPose; to: CameraPose; elapsed: number } | undefined;
  let phase = 0;
  let breathing = false;
  let held = false;
  let previous: { x: number; y: number } | undefined;
  let speed = 5;

  function apply(snap: boolean) {
    shown = base;
    if (breathing) {
      const { yaw, pitch, radius } = angles(base);
      const sway = 0.025 * Math.sin(phase);
      const position = add(base.position, [Math.cos(yaw), 0, Math.sin(yaw)], sway);
      const ray = forward(yaw + 0.16 * RAD * Math.sin(phase), pitch + 0.09 * RAD * Math.sin(2 * phase));
      shown = { ...base, position, target: add(position, ray, radius) };
    }
    setTransformLookAt(world, entity, shown.position, shown.target).unwrap();
    if (snap) resetTransformInterpolation(world, entity);
    const fov = base.fovDeg * RAD;
    if (Math.abs(world.get(entity, Camera).unwrap().fov - fov) > 1e-6) {
      world.set(entity, Camera, { fov }).unwrap();
    }
  }

  function readPointerDrag(
    mouse: {
      button(i: 0 | 1 | 2): boolean;
      readonly movementDelta: { readonly x: number; readonly y: number };
      readonly position: { readonly x: number; readonly y: number } | undefined;
    },
    focusReset: boolean,
  ) {
    const pan = mouse.button(1);
    const drag = !focusReset && (pan || mouse.button(0) || mouse.button(2));
    const pos = mouse.position;
    const fallbackX = previous && pos ? pos.x - previous.x : 0;
    const fallbackY = previous && pos ? pos.y - previous.y : 0;
    const dx = drag ? mouse.movementDelta.x || fallbackX : 0;
    const dy = drag ? mouse.movementDelta.y || fallbackY : 0;
    previous = drag && pos ? { ...pos } : undefined;
    return { pan, dx, dy };
  }

  function applyManualOrbit(
    dt: number,
    pan: boolean,
    dx: number,
    dy: number,
    wheel: number,
    f: number,
    r: number,
    u: number,
    fast: boolean,
  ) {
    transition = undefined;
    let { yaw, pitch, radius } = angles(base);
    if (!pan) {
      yaw += dx * 0.005;
      pitch = clamp(pitch - dy * 0.005, -1.54, 1.54);
    }
    radius = clamp(radius * Math.pow(1.12, wheel), 0.3, 6500);
    const step = speed * dt * (fast ? 3 : 1);
    const ray = forward(yaw, pitch);
    const right: Vec3 = [Math.cos(yaw), 0, Math.sin(yaw)];
    const up = forward(yaw, pitch + Math.PI / 2);
    const pixel = pan ? radius * 0.0013 : 0;
    let target = add(add(base.target, ray, step * f), right, step * r - dx * pixel);
    target = add(target, up, dy * pixel);
    target[1] += step * u;
    base = { ...base, position: add(target, ray, -radius), target };
  }

  function stepTransition(dt: number) {
    if (!transition) return false;
    const { from, to } = transition;
    const t = Math.min(1, (transition.elapsed += dt) / 0.65);
    const eased = t * t * (3 - 2 * t);
    base = t === 1 ? to : {
      position: mix(from.position, to.position, eased),
      target: mix(from.target, to.target, eased),
      fovDeg: from.fovDeg + (to.fovDeg - from.fovDeg) * eased,
    };
    if (t === 1) transition = undefined;
    return true;
  }

  function tick(dt: number, ascend: boolean) {
    const { keyboard, mouse, focusReset } = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
    const { pan, dx, dy } = readPointerDrag(mouse, focusReset);
    const key = (code: string) => Number(keyboard.downCode(code));
    const f = key('KeyW') - key('KeyS');
    const r = key('KeyD') - key('KeyA');
    const u = Number(ascend) - key('KeyQ');
    const wheel = mouse.wheelDelta;
    const animate = breathing && !held;
    if (animate) phase = (phase + dt * 0.55 * 2 * Math.PI) % (2 * Math.PI);
    const hasManualInput = !focusReset && Boolean(dx || dy || wheel || f || r || u);
    if (hasManualInput) {
      applyManualOrbit(dt, pan, dx, dy, wheel, f, r, u, Boolean(key('ShiftLeft') || key('ShiftRight')));
    } else if (!stepTransition(dt) && !animate) {
      return;
    }
    apply(false);
  }

  return {
    tick,
    snapshot: () => ({ camera: shown, breathingEnabled: breathing, breathingPhase: phase }),
    preset(camera: EntityHandle, id: keyof typeof poses, instant: boolean) {
      entity = camera;
      speed = id === 'B1' ? 5 : 70;
      previous = undefined;
      if (!instant) {
        transition = { from: base, to: poses[id], elapsed: 0 };
        return;
      }
      transition = undefined;
      base = poses[id];
      apply(true);
    },
    setCamera(position: Vec3, target: Vec3, fovDeg = base.fovDeg) {
      if (!isVector(position) || !isVector(target) || Math.hypot(...add(position, target, -1)) < 1e-5) {
        throw new Error('Camera needs two distinct finite points');
      }
      base = { position: [...position], target: [...target], fovDeg: clamp(fovDeg, 5, 150) };
      transition = undefined;
      apply(true);
    },
    setBreathing(enabled: boolean) {
      breathing = enabled;
      held = false;
      if (!enabled) phase = 0;
      apply(true);
    },
    stepBreathingPhase(phaseRad: number) {
      if (!Number.isFinite(phaseRad)) throw new Error('Invalid breathing phase');
      phase = phaseRad;
      breathing = held = true;
      apply(true);
    },
  };
}
