import {
  defineComponent,
  type EntityHandle,
  type SchemaOf,
  type ShapeOf,
  type World,
} from '@forgeax/engine-ecs';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import {
  XrController,
  type XrHandSide,
  XrHandValue,
  type XrSessionResource,
} from './components.js';
import type { Fxr1FrameState } from './fxr1.js';

/** Marks a world entity as directly grabbable by 6DoF XR controllers or pinched hands. */
export const XrGrabbable = defineComponent('XrGrabbable', {
  grabRadius: { type: 'f32', default: 0.2 },
  throwVelocityScale: { type: 'f32', default: 1.15 },
  grabbedByHand: { type: 'i32', default: -1 }, // -1 = none, 0 = left, 1 = right
});
export type XrGrabbableData = ShapeOf<SchemaOf<typeof XrGrabbable>>;

export interface XrGrabReleaseEvent {
  readonly entity: EntityHandle;
  readonly hand: XrHandSide;
  readonly linearVelocity: readonly [number, number, number];
}

export interface XrGrabEventLog {
  readonly grabbed: Array<{ readonly entity: EntityHandle; readonly hand: XrHandSide }>;
  readonly released: XrGrabReleaseEvent[];
}

interface HandVelocityHistory {
  readonly samples: Float32Array; // 6 samples * 4 floats (x, y, z, dt)
  cursor: number;
  count: number;
}

function createHistory(): HandVelocityHistory {
  return {
    samples: new Float32Array(6 * 4),
    cursor: 0,
    count: 0,
  };
}

function recordHandSample(
  h: HandVelocityHistory,
  x: number,
  y: number,
  z: number,
  dt: number,
): void {
  const base = h.cursor * 4;
  h.samples[base] = x;
  h.samples[base + 1] = y;
  h.samples[base + 2] = z;
  h.samples[base + 3] = dt;
  h.cursor = (h.cursor + 1) % 6;
  if (h.count < 6) h.count += 1;
}

function estimateVelocity(h: HandVelocityHistory, scale: number): [number, number, number] {
  if (h.count < 2) return [0, 0, 0];
  const newestIdx = (h.cursor + 5) % 6;
  const oldestIdx = h.count < 6 ? 0 : h.cursor;
  const nx = h.samples[newestIdx * 4] ?? 0;
  const ny = h.samples[newestIdx * 4 + 1] ?? 0;
  const nz = h.samples[newestIdx * 4 + 2] ?? 0;
  const ox = h.samples[oldestIdx * 4] ?? 0;
  const oy = h.samples[oldestIdx * 4 + 1] ?? 0;
  const oz = h.samples[oldestIdx * 4 + 2] ?? 0;

  let totalDt = 0;
  for (let i = 1; i < h.count; i++) {
    const idx = (oldestIdx + i) % 6;
    totalDt += h.samples[idx * 4 + 3] ?? 0;
  }
  if (totalDt <= 1e-5) return [0, 0, 0];
  return [
    ((nx - ox) / totalDt) * scale,
    ((ny - oy) / totalDt) * scale,
    ((nz - oz) / totalDt) * scale,
  ];
}

export class XrGrabTracker {
  readonly heldEntity: [EntityHandle | null, EntityHandle | null] = [null, null];
  private readonly history: [HandVelocityHistory, HandVelocityHistory] = [
    createHistory(),
    createHistory(),
  ];

  recordPosition(handIndex: 0 | 1, x: number, y: number, z: number, dt: number): void {
    recordHandSample(this.history[handIndex], x, y, z, dt);
  }

  resetHistory(handIndex: 0 | 1, x: number, y: number, z: number): void {
    const h = this.history[handIndex];
    h.cursor = 0;
    h.count = 0;
    recordHandSample(h, x, y, z, 0);
  }

  computeReleaseVelocity(handIndex: 0 | 1, scale: number): [number, number, number] {
    return estimateVelocity(this.history[handIndex], scale);
  }
}

const GRAB_THRESHOLD = 0.65;
const RELEASE_THRESHOLD = 0.35;

function collectHandWorldPositions(world: World): Array<[number, number, number] | null> {
  const handWorldPos: Array<[number, number, number] | null> = [null, null];
  const ctrlQuery = world.query({ read: [XrController] });
  if (!ctrlQuery.ok) return handWorldPos;
  const spans = ctrlQuery.value.spans();
  if (!spans.ok) return handWorldPos;

  for (const span of spans.value) {
    const handCol = span.get(XrController).hand;
    for (let i = 0; i < span.length; i++) {
      const ctrlEntity = span.entities[i] as EntityHandle;
      const handIdx = handCol[i] === XrHandValue.right ? 1 : 0;
      const gtr = world.get(ctrlEntity, GlobalTransform);
      if (gtr.ok) {
        const m = gtr.value.world;
        handWorldPos[handIdx] = [m[12] ?? 0, m[13] ?? 0, m[14] ?? 0];
        continue;
      }
      const tr = world.get(ctrlEntity, Transform);
      if (tr.ok) {
        handWorldPos[handIdx] = [tr.value.pos[0] ?? 0, tr.value.pos[1] ?? 0, tr.value.pos[2] ?? 0];
      }
    }
  }
  return handWorldPos;
}

function findNearestGrabbable(
  world: World,
  pos: readonly [number, number, number],
): EntityHandle | null {
  const grabbableQuery = world.query({ read: [XrGrabbable, Transform] });
  if (!grabbableQuery.ok) return null;
  const spans = grabbableQuery.value.spans();
  if (!spans.ok) return null;

  let bestEntity: EntityHandle | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const span of spans.value) {
    const grabbableCols = span.get(XrGrabbable);
    const posCol = span.get(Transform).pos;
    for (let i = 0; i < span.length; i++) {
      if (grabbableCols.grabbedByHand[i] !== -1) continue;
      const base = i * 3;
      const dx = (posCol[base] ?? 0) - pos[0];
      const dy = (posCol[base + 1] ?? 0) - pos[1];
      const dz = (posCol[base + 2] ?? 0) - pos[2];
      const distSq = dx * dx + dy * dy + dz * dz;
      const maxR = grabbableCols.grabRadius[i] ?? 0;
      if (distSq <= maxR * maxR && distSq < bestDistSq) {
        bestDistSq = distSq;
        bestEntity = span.entities[i] as EntityHandle;
      }
    }
  }
  return bestEntity;
}

function updateHeldEntity(
  world: World,
  tracker: XrGrabTracker,
  handIdx: 0 | 1,
  handSide: XrHandSide,
  currentHeld: EntityHandle,
  pos: readonly [number, number, number],
  squeeze: number,
  events: XrGrabEventLog,
): void {
  if (squeeze < RELEASE_THRESHOLD) {
    const gRes = world.get(currentHeld, XrGrabbable);
    const throwScale = gRes.ok ? gRes.value.throwVelocityScale : 1.0;
    if (gRes.ok) {
      world.set(currentHeld, XrGrabbable, { grabbedByHand: -1 });
    }
    tracker.heldEntity[handIdx] = null;
    events.released.push({
      entity: currentHeld,
      hand: handSide,
      linearVelocity: tracker.computeReleaseVelocity(handIdx, throwScale),
    });
    return;
  }
  world.set(currentHeld, Transform, { pos: new Float32Array([pos[0], pos[1], pos[2]]) });
}

/**
 * Updates direct 6DoF grab/hold/throw for both hands against all `XrGrabbable` entities.
 * Returns structured grab and velocity-carrying release events so callers can switch
 * Rapier3D bodies between kinematic-hold and dynamic-throw cleanly.
 */
export function stepXrGrabInteraction(
  world: World,
  frame: Fxr1FrameState,
  tracker: XrGrabTracker,
  dtSeconds: number,
  session?: XrSessionResource,
): XrGrabEventLog {
  const events: XrGrabEventLog = { grabbed: [], released: [] };
  const handWorldPos = collectHandWorldPositions(world);

  for (let handIdx = 0 as 0 | 1; handIdx < 2; handIdx = (handIdx + 1) as 0 | 1) {
    const pos = handWorldPos[handIdx];
    if (!pos) continue;
    tracker.recordPosition(handIdx, pos[0], pos[1], pos[2], Math.max(dtSeconds, 1 / 240));
    const ctrlState = frame.controllers[handIdx];
    const handSide: XrHandSide = handIdx === 0 ? 'left' : 'right';
    const currentHeld = tracker.heldEntity[handIdx];

    if (currentHeld !== null) {
      updateHeldEntity(
        world,
        tracker,
        handIdx,
        handSide,
        currentHeld,
        pos,
        ctrlState.squeeze,
        events,
      );
      continue;
    }

    if (ctrlState.squeeze < GRAB_THRESHOLD) continue;
    const bestEntity = findNearestGrabbable(world, pos);
    if (bestEntity === null) continue;
    tracker.heldEntity[handIdx] = bestEntity;
    tracker.resetHistory(handIdx, pos[0], pos[1], pos[2]);
    world.set(bestEntity, XrGrabbable, { grabbedByHand: handIdx });
    world.set(bestEntity, Transform, { pos: new Float32Array([pos[0], pos[1], pos[2]]) });
    events.grabbed.push({ entity: bestEntity, hand: handSide });
    session?.triggerHaptics(handSide, {
      amplitude: 0.45,
      durationNs: 20_000_000n,
      frequencyHz: 180,
    });
  }

  return events;
}
