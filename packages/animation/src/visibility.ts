// Visibility feedback for AnimationLod (character animation design, scope J). Before
// animation playback, every rig-bound player with AnimationLod receives the largest
// screen-height fraction over the display cameras, and whether a shadow-casting light can
// throw its shadow into one of them. The inputs are last frame's GlobalTransforms, so the
// feedback is one frame late; `requestAnimationLodRefresh` covers camera cuts.

import { defineSystem, type EntityHandle, Update, type World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { frustum, mat4, quat, vec3 } from '@forgeax/engine-math';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import {
  Camera,
  cameraProjectionFromF32,
  DirectionalLight,
  getActiveCamera,
  PlanarReflection,
  resolveVisibility,
  SpotLight,
} from '@forgeax/engine-render';
import {
  type CameraProjection,
  cameraLensProjection,
  composeTrsMat4At,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { AnimationLod } from './animation-lod';
import { getRig, type Rig } from './rig';
import { AnimationPlayback } from './system-order';

/** One display camera this frame. */
interface View {
  readonly planes: frustum.Frustum;
  x: number;
  y: number;
  z: number;
  /** Screen-height fraction of a unit-radius sphere at unit distance (perspective). */
  perspectiveScale: number;
  /** Screen-height fraction of a unit radius (orthographic); 0 for perspective. */
  orthoScale: number;
  /** Length of a shadow sweep that can still reach this view. */
  far: number;
}

/** A shadow-casting light this frame: a direction (directional) or a position and range. */
interface ShadowLight {
  directional: boolean;
  x: number;
  y: number;
  z: number;
  range: number;
}

interface Scratch {
  readonly views: View[];
  viewCount: number;
  readonly lights: ShadowLight[];
  lightCount: number;
  readonly matrix: Float32Array;
  readonly projection: Float32Array;
  readonly inverse: Float32Array;
  readonly vp: Float32Array;
  readonly center: Float64Array;
  /** Reference reach from the root joint, per rig and its joint count. */
  readonly reach: WeakMap<Rig, number>;
  readonly feedback: { screenFraction: number; shadowVisible: boolean };
}

function createScratch(): Scratch {
  return {
    views: [],
    viewCount: 0,
    lights: [],
    lightCount: 0,
    matrix: new Float32Array(16),
    projection: mat4.create(),
    inverse: mat4.create(),
    vp: mat4.create(),
    center: new Float64Array(3),
    reach: new WeakMap(),
    feedback: { screenFraction: 0, shadowVisible: false },
  };
}

/** Largest distance of a reference-pose joint from the root joint, in the root's units. */
function referenceReach(rig: Rig): number {
  const n = rig.joints.length;
  const { parents, reference } = rig;
  const positions: vec3.Vec3[] = [];
  const rotations: quat.Quat[] = [];
  let reach = 0;
  for (let j = 0; j < n; j++) {
    const parent = parents[j] as number;
    const local = vec3.create(
      reference.t[j * 3] as number,
      reference.t[j * 3 + 1] as number,
      reference.t[j * 3 + 2] as number,
    );
    const rotation = quat.create();
    rotation.set(reference.r.subarray(j * 4, j * 4 + 4));
    // Scale is ignored: reach stays conservative for the unscaled rigs characters use.
    const parentRotation = rotations[parent];
    const parentPosition = positions[parent];
    if (parentRotation === undefined || parentPosition === undefined) {
      positions.push(j === 0 ? vec3.create() : local);
      rotations.push(rotation);
    } else {
      const offset = quat.transformVec3(vec3.create(), parentRotation, local);
      positions.push(vec3.add(vec3.create(), parentPosition, offset));
      rotations.push(quat.multiply(quat.create(), parentRotation, rotation));
    }
    reach = Math.max(reach, vec3.length(positions[j] as vec3.Vec3));
  }
  return reach;
}

function collectDisplayCameras(world: World) {
  const q = world.query({
    read: [Camera],
    optional: [GlobalTransform, Transform, PlanarReflection],
  });
  if (!q.ok) return [];
  const vis = resolveVisibility(world);
  const active = getActiveCamera(world);
  const all: {
    readonly entity: EntityHandle;
    readonly projection: CameraProjection;
    readonly fov: number;
    readonly aspect: number;
    readonly near: number;
    readonly far: number;
    readonly orthoLeft: number;
    readonly orthoRight: number;
    readonly orthoTop: number;
    readonly orthoBottom: number;
    readonly projectionOffsetX: number;
    readonly projectionOffsetY: number;
    readonly hasTarget: boolean;
    readonly world: Float32Array;
  }[] = [];
  q.value.forEach((row) => {
    if (vis.effective(row.entity) === 'hidden') return;
    if (row.has(PlanarReflection)) return;
    const gt = row.has(GlobalTransform) ? row.get(GlobalTransform) : undefined;
    const tr = row.has(Transform) ? row.get(Transform) : undefined;
    if (!gt && !tr) return;
    const c = row.get(Camera);
    const w = new Float32Array(16);
    if (gt) w.set(gt.world);
    else
      composeTrsMat4At(
        tr?.pos ?? [0, 0, 0],
        tr?.quat ?? [0, 0, 0, 1],
        tr?.scale ?? [1, 1, 1],
        w,
        0,
      );
    all.push({
      entity: row.entity,
      projection: cameraProjectionFromF32(c.projection),
      fov: c.fov,
      aspect: c.aspect,
      near: c.near,
      far: c.far,
      orthoLeft: c.left,
      orthoRight: c.right,
      orthoTop: c.top,
      orthoBottom: c.bottom,
      projectionOffsetX: c.projectionOffset?.[0] ?? 0,
      projectionOffsetY: c.projectionOffset?.[1] ?? 0,
      hasTarget: Number((c as { readonly target?: unknown }).target ?? 0) > 0,
      world: w,
    });
  });
  const displayCandidates = all.filter((c) => !c.hasTarget);
  if (displayCandidates.length <= 1) return displayCandidates;
  if (active !== undefined) {
    const hit = displayCandidates.find((c) => Number(c.entity) === Number(active.entity));
    if (hit !== undefined) return [hit];
  }
  return [displayCandidates[0] as (typeof displayCandidates)[number]];
}

function readViews(world: World, scratch: Scratch): void {
  const cameras = collectDisplayCameras(world);
  scratch.viewCount = 0;
  for (const camera of cameras) {
    if (scratch.viewCount === scratch.views.length)
      scratch.views.push({
        planes: frustum.create(),
        x: 0,
        y: 0,
        z: 0,
        perspectiveScale: 0,
        orthoScale: 0,
        far: 0,
      });
    const view = scratch.views[scratch.viewCount] as View;
    // An unresolved aspect follows the canvas; a wide one keeps the test conservative.
    const resolved = camera.aspect > 0 && Number.isFinite(camera.aspect);
    cameraLensProjection(resolved ? camera : { ...camera, aspect: 2 }, scratch.projection as never);
    mat4.invert(scratch.inverse as never, camera.world as never);
    mat4.multiply(scratch.vp as never, scratch.projection as never, scratch.inverse as never);
    frustum.fromViewProjection(view.planes, scratch.vp);
    view.x = camera.world[12] as number;
    view.y = camera.world[13] as number;
    view.z = camera.world[14] as number;
    const ortho = camera.projection === 'orthographic';
    const height = Math.abs(camera.orthoTop - camera.orthoBottom);
    view.orthoScale = ortho && height > 0 ? 2 / height : 0;
    view.perspectiveScale = ortho
      ? 0
      : 1 / Math.tan((camera.fov > 0 ? camera.fov : Math.PI / 3) / 2);
    view.far = Number.isFinite(camera.far) && camera.far > 0 ? camera.far : 1e6;
    scratch.viewCount += 1;
  }
}

function pushLight(scratch: Scratch): ShadowLight {
  if (scratch.lightCount === scratch.lights.length)
    scratch.lights.push({ directional: true, x: 0, y: 0, z: 0, range: 0 });
  const light = scratch.lights[scratch.lightCount] as ShadowLight;
  scratch.lightCount += 1;
  return light;
}

function readLights(world: World, scratch: Scratch): void {
  scratch.lightCount = 0;
  const read = world[worldRead];
  world
    .query({ read: [DirectionalLight] })
    .unwrap()
    .forEach((row) => {
      const light = row.get(DirectionalLight);
      if (!light.castShadow) return;
      const d = light.direction;
      const length = Math.hypot(d[0] ?? 0, d[1] ?? 0, d[2] ?? 0) || 1;
      const out = pushLight(scratch);
      out.directional = true;
      out.x = (d[0] ?? 0) / length;
      out.y = (d[1] ?? -1) / length;
      out.z = (d[2] ?? 0) / length;
    });
  world
    .query({ read: [SpotLight] })
    .unwrap()
    .forEach((row) => {
      const light = row.get(SpotLight);
      if (!light.castShadow) return;
      if (read.copyArray(row.entity, GlobalTransform, 'world', scratch.matrix) === undefined)
        return;
      const out = pushLight(scratch);
      out.directional = false;
      out.x = scratch.matrix[12] as number;
      out.y = scratch.matrix[13] as number;
      out.z = scratch.matrix[14] as number;
      out.range = Number.isFinite(light.range) ? light.range : 1e6;
    });
}

/** Does the segment from `c` along `(dx, dy, dz)·length`, thickened by `radius`, touch the view? */
function sweepTouches(
  planes: frustum.Frustum,
  c: Float64Array,
  dx: number,
  dy: number,
  dz: number,
  length: number,
  radius: number,
): boolean {
  for (let i = 0; i < 6; i++) {
    const o = i * 4;
    const nx = planes[o] as number;
    const ny = planes[o + 1] as number;
    const nz = planes[o + 2] as number;
    const start =
      nx * (c[0] as number) +
      ny * (c[1] as number) +
      nz * (c[2] as number) +
      (planes[o + 3] as number);
    const end = start + (nx * dx + ny * dy + nz * dz) * length;
    if (start < -radius && end < -radius) return false;
  }
  return true;
}

function shadowVisible(scratch: Scratch, c: Float64Array, radius: number): boolean {
  for (let l = 0; l < scratch.lightCount; l++) {
    const light = scratch.lights[l] as ShadowLight;
    for (let v = 0; v < scratch.viewCount; v++) {
      const view = scratch.views[v] as View;
      if (light.directional) {
        if (sweepTouches(view.planes, c, light.x, light.y, light.z, view.far, radius)) return true;
        continue;
      }
      const dx = (c[0] as number) - light.x;
      const dy = (c[1] as number) - light.y;
      const dz = (c[2] as number) - light.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (distance > light.range + radius) continue;
      const inverse = distance > 0 ? 1 / distance : 0;
      const length = Math.max(0, light.range - distance);
      if (sweepTouches(view.planes, c, dx * inverse, dy * inverse, dz * inverse, length, radius))
        return true;
    }
  }
  return false;
}

/** Write one player's feedback; false when its root joint has no transform yet. */
function updatePlayer(world: World, player: EntityHandle, rig: Rig, scratch: Scratch): void {
  const read = world[worldRead];
  const root = rig.joints[0];
  if (root === undefined) return;
  if (read.copyArray(root, GlobalTransform, 'world', scratch.matrix) === undefined) return;
  let reach = scratch.reach.get(rig);
  if (reach === undefined) {
    reach = referenceReach(rig);
    scratch.reach.set(rig, reach);
  }
  const m = scratch.matrix;
  const scale = Math.sqrt(
    Math.max(
      (m[0] as number) ** 2 + (m[1] as number) ** 2 + (m[2] as number) ** 2,
      (m[4] as number) ** 2 + (m[5] as number) ** 2 + (m[6] as number) ** 2,
      (m[8] as number) ** 2 + (m[9] as number) ** 2 + (m[10] as number) ** 2,
    ),
  );
  const boundsScale = read.getFieldValue(player, AnimationLod, 'boundsScale') as number;
  const radius = Math.max(reach * scale * boundsScale, 1e-6);
  const c = scratch.center;
  c[0] = m[12] as number;
  c[1] = m[13] as number;
  c[2] = m[14] as number;
  let fraction = 0;
  for (let v = 0; v < scratch.viewCount; v++) {
    const view = scratch.views[v] as View;
    if (!frustum.intersectsSphere(view.planes, c, radius)) continue;
    let seen: number;
    if (view.orthoScale > 0) seen = radius * view.orthoScale;
    else {
      const dx = (c[0] as number) - view.x;
      const dy = (c[1] as number) - view.y;
      const dz = (c[2] as number) - view.z;
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
      seen = distance <= radius ? 1 : (radius / distance) * view.perspectiveScale;
    }
    fraction = Math.max(fraction, seen);
  }
  const shadow = fraction > 0 ? false : shadowVisible(scratch, c, radius);
  const previous = read.getFieldValue(player, AnimationLod, 'screenFraction') as number;
  const previousShadow = read.getFieldValue(player, AnimationLod, 'shadowVisible') === 1;
  if (Math.fround(fraction) === previous && shadow === previousShadow) return;
  scratch.feedback.screenFraction = fraction;
  scratch.feedback.shadowVisible = shadow;
  world.set(player, AnimationLod, scratch.feedback).unwrap();
}

/** Write `AnimationLod.screenFraction` and `shadowVisible` for every rig-bound player. */
function updateAnimationVisibility(world: World, scratch: Scratch): void {
  const players = world.query({ with: [AnimationLod] }).unwrap();
  let any = false;
  for (const span of players.spans().unwrap()) if (span.length > 0) any = true;
  if (!any) return;
  readViews(world, scratch);
  readLights(world, scratch);
  for (const span of players.spans().unwrap()) {
    for (let i = 0; i < span.length; i++) {
      const player = span.entities[i] as EntityHandle;
      const rig = getRig(world, player);
      if (rig !== undefined) updatePlayer(world, player, rig, scratch);
    }
  }
}

/**
 * Publish AnimationLod visibility feedback each Update, before animation playback.
 * Players without a rig keep their feedback as written by the game.
 */
export function animationVisibilityPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax:animation-visibility',
      displayName: 'Animation Visibility',
      realm: 'world',
      dependsOn: ['forgeax:animation'],
      origin: 'engine',
      summary: 'Updates AnimationLod screen fraction and shadow visibility from active views.',
    },
    {
      name: 'animation-visibility',
      inject: ['world'],
      apply(ctx) {
        const world = ctx.world;
        ctx.effect(() => {
          const scratch = createScratch();
          const system = defineSystem({
            name: 'animation/visibility',
            before: [AnimationPlayback],
            queries: [],
            fn: () => updateAnimationVisibility(world, scratch),
          });
          world.addSystem(Update, system).unwrap();
          return () => {
            world.removeSystem(Update, system);
          };
        }, 'animation/visibility');
      },
    },
  );
}
