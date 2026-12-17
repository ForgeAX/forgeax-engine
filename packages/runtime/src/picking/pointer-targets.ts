// Pointer targets: which opted-in entity each pointer is over, and the enter,
// leave, press, release and click facts of the current frame.
//
// The stateless queries in this directory answer "what is under this pixel".
// A game that wants hover and click also needs per-pointer memory: what was
// under the pointer last frame, what it went down on, and whether it came up
// on the same thing. This module owns that memory once.
//
// Cost is bounded by the entities that carry `Pickable` and their descendants,
// never by scene size, and a World without `Pickable` builds no ray.

import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import {
  Disabled,
  defineComponent,
  defineResource,
  defineSystem,
  defineSystemSet,
  type EntityHandle,
  type Query,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  INPUT_SNAPSHOT_RESOURCE_KEY,
  InputSet,
  type InputSnapshot,
  type PointerType,
} from '@forgeax/engine-input';
import { mat4 } from '@forgeax/engine-math';
import type { Plugin } from '@forgeax/engine-plugin';
import { Camera, getActiveCamera, MeshFilter } from '@forgeax/engine-render';
import { Children, GlobalTransform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { computeScreenRay } from './pick-core';

/**
 * Marks an entity as a pointer target. Its own mesh and the meshes of its
 * descendants are tested by their bounds, and a hit on any of them names this
 * entity. A descendant with its own `Pickable` is a separate target.
 */
export const Pickable = defineComponent('Pickable', {});

/** The mouse has no contact id of its own; its record always carries this one. */
export const MOUSE_POINTER_ID = -1;

/**
 * One pointer's relation to the pickable entities of the World.
 *
 * `entity` and `held` are state; the other entity fields are facts of the
 * current frame and are `undefined` on every frame they did not happen.
 * Records are reused from frame to frame: read them in the frame and copy what
 * must outlive it.
 */
export interface PointerTarget {
  /** `MOUSE_POINTER_ID` for the mouse, the contact id for touch and pen. */
  readonly pointerId: number;
  readonly pointerType: PointerType;
  /** Position in canvas pixels, as reported by `InputSnapshot`. */
  readonly x: number;
  readonly y: number;
  /** The pickable entity under the pointer now. */
  readonly entity: EntityHandle | undefined;
  /** World-space point on the bounds of `entity`; meaningful while `entity` is set. */
  readonly point: Float32Array;
  /** Distance from the camera ray origin to `point`, in world units. */
  readonly distance: number;
  /** The entity the pointer went down on and has not yet come up from. */
  readonly held: EntityHandle | undefined;
  /** `entity` changed to this value this frame. */
  readonly entered: EntityHandle | undefined;
  /** `entity` changed away from this value this frame. It may already be despawned. */
  readonly left: EntityHandle | undefined;
  /** The pointer went down on this entity this frame. */
  readonly pressed: EntityHandle | undefined;
  /** The pointer came up this frame, having gone down on this entity. */
  readonly released: EntityHandle | undefined;
  /** The pointer came up this frame on the entity it went down on. */
  readonly clicked: EntityHandle | undefined;
}

/** Every pointer that currently has a position: the mouse first, then active contacts. */
export interface PointerTargetsFrame {
  readonly pointers: readonly PointerTarget[];
}

/** Written once per `Update` by the pointer-target system, after input is scanned. */
export const PointerTargets = defineResource<PointerTargetsFrame>('PointerTargets');

/** Order a reader `after` this set to see the current frame's pointer targets. */
export const PointerTargetSet = defineSystemSet({ name: 'pointer-targets' });

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
interface PointerRecord extends Mutable<PointerTarget> {
  down: boolean;
  up: boolean;
  cancelled: boolean;
  ended: boolean;
}

interface Scratch {
  readonly ray: Float64Array;
  readonly world: Float32Array;
  readonly inverse: mat4.Mat4;
  /** Subtree traversal stack; grows to the widest pickable subtree and is then reused. */
  stack: Uint32Array;
  readonly hit: Float32Array;
  distance: number;
  /** Bounds of the mesh last looked up; valid within one system run. */
  boundsHandle: number;
  bounds: MeshAsset['aabb'];
}

function createRecord(pointerId: number, pointerType: PointerType): PointerRecord {
  return {
    pointerId,
    pointerType,
    x: 0,
    y: 0,
    entity: undefined,
    point: new Float32Array(3),
    distance: 0,
    held: undefined,
    entered: undefined,
    left: undefined,
    pressed: undefined,
    released: undefined,
    clicked: undefined,
    down: false,
    up: false,
    cancelled: false,
    ended: false,
  };
}

/** The camera the renderer draws from: the ActiveCamera resource, else the first Camera. */
function viewCamera(world: World, cameras: Query): EntityHandle | undefined {
  const active = getActiveCamera(world)?.entity as EntityHandle | undefined;
  if (active !== undefined && world.hasComponent(active, Camera)) return active;
  for (const span of cameras.spans().unwrap())
    if (span.length > 0) return span.entities[0] as EntityHandle;
  return undefined;
}

/**
 * Distance along the ray to one mesh's bounds, tested in the mesh's own space
 * so a rotated box is not widened. `undefined` when the ray misses.
 */
function boundsEntry(world: World, entity: EntityHandle, scratch: Scratch): number | undefined {
  const read = world[worldRead];
  const handle = read.getFieldValue(entity, MeshFilter, 'assetHandle');
  if (handle === undefined || handle === 0) return undefined;
  // Targets usually share a few meshes; the asset lookup is repeated only when the mesh changes.
  if (handle !== scratch.boundsHandle) {
    const draw = runtimeAssets(world.assets).meshDraw(handle);
    scratch.boundsHandle = handle;
    scratch.bounds = draw.ok ? draw.value.aabb : undefined;
  }
  const bounds = scratch.bounds;
  if (bounds === undefined || (bounds[0] as number) > (bounds[3] as number)) return undefined;
  if (read.copyArray(entity, GlobalTransform, 'world', scratch.world) === undefined)
    return undefined;
  const m = mat4.invert(scratch.inverse, scratch.world);
  const r = scratch.ray;
  let near = 0;
  let far = Number.POSITIVE_INFINITY;
  for (let axis = 0; axis < 3; axis++) {
    const origin =
      (m[axis] as number) * (r[0] as number) +
      (m[axis + 4] as number) * (r[1] as number) +
      (m[axis + 8] as number) * (r[2] as number) +
      (m[axis + 12] as number);
    const direction =
      (m[axis] as number) * (r[3] as number) +
      (m[axis + 4] as number) * (r[4] as number) +
      (m[axis + 8] as number) * (r[5] as number);
    const lo = (bounds[axis] as number) - origin;
    const hi = (bounds[axis + 3] as number) - origin;
    if (direction === 0) {
      if (lo > 0 || hi < 0) return undefined;
      continue;
    }
    const a = lo / direction;
    const b = hi / direction;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (!(near <= far)) return undefined;
  }
  return near;
}

/** Nearest bounds hit among one pickable entity and its descendants. */
function targetEntry(world: World, root: EntityHandle, scratch: Scratch): number | undefined {
  const read = world[worldRead];
  let stack = scratch.stack;
  let best: number | undefined;
  let top = 0;
  stack[top++] = root;
  while (top > 0) {
    const entity = stack[--top] as EntityHandle;
    const distance = boundsEntry(world, entity, scratch);
    if (distance !== undefined && (best === undefined || distance < best)) best = distance;
    const count = read.getArrayLength(entity, Children, 'entities') ?? 0;
    for (let index = 0; index < count; index++) {
      const child = read.getArrayElement(entity, Children, 'entities', index) as EntityHandle;
      if (world.hasComponent(child, Pickable) || world.hasComponent(child, Disabled)) continue;
      if (top === stack.length) {
        stack = new Uint32Array(top * 2);
        stack.set(scratch.stack);
        scratch.stack = stack;
      }
      stack[top++] = child;
    }
  }
  return best;
}

/** Nearest pickable entity along `scratch.ray`; leaves its distance and point in `scratch`. */
function nearestTarget(world: World, pickables: Query, scratch: Scratch): EntityHandle | undefined {
  let best: EntityHandle | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const span of pickables.spans().unwrap()) {
    const entities = span.entities;
    for (let row = 0; row < span.length; row++) {
      const entity = entities[row] as EntityHandle;
      const distance = targetEntry(world, entity, scratch);
      if (distance === undefined || distance >= bestDistance) continue;
      best = entity;
      bestDistance = distance;
    }
  }
  if (best === undefined) return undefined;
  const r = scratch.ray;
  scratch.distance = bestDistance;
  for (let axis = 0; axis < 3; axis++)
    scratch.hit[axis] = (r[axis] as number) + (r[axis + 3] as number) * bestDistance;
  return best;
}

function hasRows(query: Query): boolean {
  for (const span of query.spans().unwrap()) if (span.length > 0) return true;
  return false;
}

/** Apply this frame's position and button edges to one pointer. */
function settle(world: World, record: PointerRecord, hit: EntityHandle | undefined): void {
  if (hit !== record.entity) {
    record.left = record.entity;
    record.entered = hit;
    record.entity = hit;
  }
  if (record.held !== undefined && !world.hasComponent(record.held, Pickable))
    record.held = undefined;
  if (record.down) {
    record.pressed = hit;
    record.held = hit;
  }
  if (record.cancelled) record.held = undefined;
  else if (record.up) {
    record.released = record.held;
    if (hit !== undefined && hit === record.held) record.clicked = hit;
    record.held = undefined;
  }
}

function beginFrame(records: PointerRecord[]): void {
  let kept = 0;
  for (const record of records) {
    if (record.ended) continue;
    record.entered = record.left = record.pressed = record.released = record.clicked = undefined;
    record.down = record.up = record.cancelled = false;
    records[kept++] = record;
  }
  records.length = kept;
}

function readMouse(records: PointerRecord[], input: InputSnapshot): void {
  const position = input.mouse.pointerLocked ? undefined : input.mouse.position;
  let mouse = records[0]?.pointerId === MOUSE_POINTER_ID ? records[0] : undefined;
  if (position === undefined) {
    // A locked or never-seen cursor points at nothing; the record stays for one frame to report `left`.
    if (mouse !== undefined) mouse.cancelled = mouse.ended = true;
    return;
  }
  if (mouse === undefined) {
    mouse = createRecord(MOUSE_POINTER_ID, 'mouse');
    records.unshift(mouse);
  }
  mouse.x = position.x;
  mouse.y = position.y;
  mouse.down = input.mouse.justPressed(0);
  mouse.up = input.mouse.justReleased(0);
  mouse.cancelled = input.focusReset;
}

function readContacts(records: PointerRecord[], input: InputSnapshot): void {
  for (const event of input.pointerEvents) {
    if (event.pointerType === 'mouse' || event.phase === 'move') continue;
    let record = records.find((item) => item.pointerId === event.pointerId && !item.ended);
    if (record === undefined) {
      if (event.phase !== 'down') continue;
      record = createRecord(event.pointerId, event.pointerType);
      records.push(record);
    }
    record.x = event.x;
    record.y = event.y;
    if (event.phase === 'down') record.down = true;
    else {
      // A lifted contact has no position: it reports its last facts for this frame and is dropped.
      record.ended = true;
      if (event.phase === 'up') record.up = true;
      else record.cancelled = true;
    }
  }
  for (const record of records) {
    if (record.pointerId === MOUSE_POINTER_ID || record.ended) continue;
    const sample = input.pointer(record.pointerId);
    if (!sample.active) continue;
    record.x = sample.x;
    record.y = sample.y;
  }
}

/** Current input-coordinate extent of the presentation surface, in canvas pixels. */
export type PointerSurfaceSize = () => { readonly width: number; readonly height: number };

/**
 * Publish `PointerTargets` for one World.
 *
 * `readSize` is the extent `InputSnapshot` positions are measured in. Hover is
 * recomputed from the pointer's current position every frame, so a target that
 * moves under a still pointer still enters and leaves. Transforms are read as
 * last propagated, which is what the player was looking at when they pointed.
 */
export function pointerTargetsPlugin(readSize: PointerSurfaceSize): Plugin {
  return {
    name: 'pointer-targets',
    inject: ['world'],
    apply(ctx) {
      const world = ctx.world;
      ctx.effect(() => {
        const records: PointerRecord[] = [];
        const scratch: Scratch = {
          ray: new Float64Array(6),
          world: new Float32Array(16),
          inverse: mat4.create(),
          stack: new Uint32Array(64),
          hit: new Float32Array(3),
          distance: 0,
          boundsHandle: 0,
          bounds: undefined,
        };
        const registration = world.components.register(Pickable).unwrap();
        const system = defineSystem({
          name: 'runtime/pointer-targets',
          sets: [PointerTargetSet],
          after: [InputSet],
          queries: [{ with: [Pickable] }, { with: [Camera] }],
          fn(_world, [pickables, cameras]) {
            beginFrame(records);
            scratch.boundsHandle = 0;
            if (!world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)) return;
            const input = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
            readMouse(records, input);
            readContacts(records, input);
            if (records.length === 0) return;
            const { width, height } = readSize();
            const camera = hasRows(pickables) ? viewCamera(world, cameras) : undefined;
            for (const record of records) {
              let hit: EntityHandle | undefined;
              const pointing = !record.ended || record.up;
              const screen =
                camera === undefined || !pointing
                  ? undefined
                  : computeScreenRay(world, camera, record.x, record.y, width, height);
              if (screen !== undefined) {
                scratch.ray.set(screen.ray);
                hit = nearestTarget(world, pickables, scratch);
                if (hit !== undefined) {
                  record.point.set(scratch.hit);
                  record.distance = scratch.distance;
                }
              }
              settle(world, record, hit);
              // A lifted or lost pointer is over nothing once its release has been judged.
              if (record.ended && record.entity !== undefined) {
                record.left = record.entity;
                record.entity = record.entered = undefined;
              }
            }
          },
        });
        world.insertResource(PointerTargets, { pointers: records });
        world.addSystem(Update, system).unwrap();
        return () => {
          world.removeSystem(Update, system);
          world.removeResource(PointerTargets);
          registration.dispose();
        };
      }, 'runtime/pointer-targets');
    },
  };
}
