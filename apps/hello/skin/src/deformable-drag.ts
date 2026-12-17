import { defineSystem, type EntityHandle, FixedUpdate, type World } from '@forgeax/engine/ecs';
import {
  PhysicsSimulation,
  PhysicsSync,
  type PhysicsWorld,
} from '@forgeax/engine-physics';

type Vec3 = readonly [number, number, number];

export interface DeformableDragCamera {
  readonly eye: Vec3;
  readonly target: Vec3;
  readonly fov: number;
}

export interface DeformableDragProfile {
  readonly pickRadius: number;
  readonly pickWindow: number;
  readonly clusterRadius: number;
  readonly maxStep: number;
}

export interface DeformableDragController {
  release(): void;
  dispose(): void;
}

interface GrabCluster {
  readonly anchor: number;
  readonly indices: readonly number[];
  readonly planeOrigin: [number, number, number];
  target: [number, number, number];
}

function sub(a: Vec3, b: Vec3): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function add(a: Vec3, b: Vec3): [number, number, number] {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}
function scale(a: Vec3, s: number): [number, number, number] {
  return [a[0] * s, a[1] * s, a[2] * s];
}
function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross(a: Vec3, b: Vec3): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function unit(a: Vec3): [number, number, number] {
  const len = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / len, a[1] / len, a[2] / len];
}

function cameraBasis(camera: DeformableDragCamera) {
  const forward = unit(sub(camera.target, camera.eye));
  const right = unit(cross(forward, [0, 1, 0]));
  const up = cross(right, forward);
  return { forward, right, up };
}

function pointerRay(
  canvas: HTMLCanvasElement,
  camera: DeformableDragCamera,
  clientX: number,
  clientY: number,
) {
  const rect = canvas.getBoundingClientRect();
  const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
  const ny = 1 - ((clientY - rect.top) / rect.height) * 2;
  const aspect = rect.width / Math.max(1, rect.height);
  const t = Math.tan(camera.fov / 2);
  const { forward, right, up } = cameraBasis(camera);
  const dir = unit(add(add(forward, scale(right, nx * aspect * t)), scale(up, ny * t)));
  return { origin: camera.eye, dir };
}

export function mountDeformableDrag(options: {
  readonly world: World;
  readonly pw: PhysicsWorld;
  readonly canvas: HTMLCanvasElement;
  readonly entity: EntityHandle;
  readonly camera: DeformableDragCamera;
  readonly profile: DeformableDragProfile;
}): DeformableDragController {
  let grab: GrabCluster | null = null;

  const dragSystem = defineSystem({
    name: `deformable-drag-${options.entity}`,
    after: [PhysicsSync],
    before: [PhysicsSimulation],
    queries: [],
    fn: () => {
      if (!grab || !options.pw.hasDeformable?.(options.entity)) return;
      const snap = options.pw.getDeformableParticles?.(options.entity);
      if (!snap?.ok) return;
      const pos = snap.value.positions;
      const aIdx = grab.anchor * 3;
      const anchor: Vec3 = [pos[aIdx] ?? 0, pos[aIdx + 1] ?? 0, pos[aIdx + 2] ?? 0];
      const delta = sub(grab.target, anchor);
      const len = Math.hypot(delta[0], delta[1], delta[2]);
      const step = scale(delta, len > options.profile.maxStep ? options.profile.maxStep / len : 1);
      options.pw.setDeformableKinematicTargets?.(options.entity, {
        indices: grab.indices,
        holdMode: 'kinematic-only',
        positions: grab.indices.map((idx) => {
          const base = idx * 3;
          return [
            (pos[base] ?? 0) + step[0],
            (pos[base + 1] ?? 0) + step[1],
            (pos[base + 2] ?? 0) + step[2],
          ] as const;
        }),
      });
    },
  });
  options.world.addSystem(FixedUpdate, dragSystem).unwrap();

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || !options.pw.hasDeformable?.(options.entity)) return;
    const ray = pointerRay(options.canvas, options.camera, event.clientX, event.clientY);
    const hits = options.pw.pickDeformableParticles?.(options.entity, {
      origin: ray.origin,
      direction: ray.dir,
      radius: options.profile.pickRadius,
      depthWindow: options.profile.pickWindow,
      excludePinned: true,
    });
    const front = hits?.ok ? hits.value[0] : undefined;
    if (!front) return;
    const clusterHits = options.pw.pickDeformableParticles?.(options.entity, {
      origin: front.position,
      radius: options.profile.clusterRadius,
      excludePinned: true,
    });
    const indices =
      clusterHits?.ok && clusterHits.value.length > 0
        ? clusterHits.value.map((h) => h.index)
        : [front.index];
    const point: [number, number, number] = [
      front.position[0] ?? 0,
      front.position[1] ?? 0,
      front.position[2] ?? 0,
    ];
    grab = { anchor: front.index, indices, planeOrigin: point, target: [...point] };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!grab) return;
    const { forward } = cameraBasis(options.camera);
    const ray = pointerRay(options.canvas, options.camera, event.clientX, event.clientY);
    const denom = dot(forward, ray.dir);
    if (Math.abs(denom) < 1e-5) return;
    const t = dot(forward, sub(grab.planeOrigin, ray.origin)) / denom;
    if (t < 0) return;
    grab.target = add(ray.origin, scale(ray.dir, t));
  };

  const release = () => {
    if (grab && options.pw.hasDeformable?.(options.entity)) {
      options.pw.clearDeformableKinematicTargets?.(options.entity, {
        indices: grab.indices,
        unpin: true,
      });
    }
    grab = null;
  };

  options.canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);

  return {
    release,
    dispose() {
      release();
      options.canvas.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      options.world.removeSystem(FixedUpdate, dragSystem);
    },
  };
}
