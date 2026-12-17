import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { GlobalTransform } from '@forgeax/engine-scene';
import { XrController, type XrHandSide, XrHandValue, XrUiPanel } from './components.js';
import type { Fxr1FrameState } from './fxr1.js';
import { intersectRayXrUiPanel, type XrUiPanelRayHit } from './ray-ui.js';

export type XrUiPointerEventKind = 'hover' | 'down' | 'up' | 'leave';

export interface XrUiPointerEvent {
  readonly kind: XrUiPointerEventKind;
  readonly hand: XrHandSide;
  readonly panelEntity: EntityHandle;
  readonly logicalX: number;
  readonly logicalY: number;
  readonly distance: number;
  readonly worldPoint: readonly [number, number, number];
}

export class XrUiPointerTracker {
  readonly hoveredPanel: [EntityHandle | null, EntityHandle | null] = [null, null];
  readonly triggerPressed: [boolean, boolean] = [false, false];
}

const TRIGGER_PRESS_THRESHOLD = 0.6;
const TRIGGER_RELEASE_THRESHOLD = 0.35;

function findClosestPanelHit(
  world: World,
  origin: readonly [number, number, number],
  direction: readonly [number, number, number],
): { panelEntity: EntityHandle; hit: XrUiPanelRayHit } | null {
  const panelQuery = world.query({ read: [XrUiPanel, GlobalTransform] });
  if (!panelQuery.ok) return null;
  const spans = panelQuery.value.spans();
  if (!spans.ok) return null;

  let closestPanel: EntityHandle | null = null;
  let closestHit: XrUiPanelRayHit | null = null;
  for (const span of spans.value) {
    const panelCols = span.get(XrUiPanel);
    const worldCol = span.get(GlobalTransform).world;
    for (let i = 0; i < span.length; i++) {
      if (!panelCols.visible[i] || !panelCols.interactive[i]) continue;
      const matOffset = i * 16;
      const hit = intersectRayXrUiPanel(
        { origin, direction },
        {
          worldMatrix: worldCol.subarray(matOffset, matOffset + 16),
          widthMeters: panelCols.widthMeters[i] ?? 0,
          heightMeters: panelCols.heightMeters[i] ?? 0,
          pixelWidth: panelCols.pixelWidth[i] ?? 0,
          pixelHeight: panelCols.pixelHeight[i] ?? 0,
        },
      );
      if (hit && (closestHit === null || hit.distance < closestHit.distance)) {
        closestHit = hit;
        closestPanel = span.entities[i] as EntityHandle;
      }
    }
  }
  if (closestPanel === null || closestHit === null) return null;
  return { panelEntity: closestPanel, hit: closestHit };
}

function emitPanelHitEvents(
  events: XrUiPointerEvent[],
  hand: XrHandSide,
  panelEntity: EntityHandle,
  hit: XrUiPanelRayHit,
  origin: readonly [number, number, number],
  direction: readonly [number, number, number],
  prevPressed: boolean,
  nowPressed: boolean,
): void {
  const dlen = Math.hypot(direction[0], direction[1], direction[2]) || 1;
  const worldPoint: readonly [number, number, number] = [
    origin[0] + (direction[0] / dlen) * hit.distance,
    origin[1] + (direction[1] / dlen) * hit.distance,
    origin[2] + (direction[2] / dlen) * hit.distance,
  ];
  const baseEvent = {
    hand,
    panelEntity,
    logicalX: hit.logicalX,
    logicalY: hit.logicalY,
    distance: hit.distance,
    worldPoint,
  };
  events.push({ kind: 'hover', ...baseEvent });
  if (!prevPressed && nowPressed) {
    events.push({ kind: 'down', ...baseEvent });
  } else if (prevPressed && !nowPressed) {
    events.push({ kind: 'up', ...baseEvent });
  }
}

function routeSingleControllerPointer(
  world: World,
  frame: Fxr1FrameState,
  tracker: XrUiPointerTracker,
  ctrlEntity: EntityHandle,
  handIdx: 0 | 1,
  events: XrUiPointerEvent[],
): void {
  const gtr = world.get(ctrlEntity, GlobalTransform);
  if (!gtr.ok) return;

  const handSide: XrHandSide = handIdx === 0 ? 'left' : 'right';
  const m = gtr.value.world;
  const origin: [number, number, number] = [m[12] ?? 0, m[13] ?? 0, m[14] ?? 0];
  // Right-handed -Z forward column in column-major world matrix
  const direction: [number, number, number] = [-(m[8] ?? 0), -(m[9] ?? 0), -(m[10] ?? 1)];

  const closest = findClosestPanelHit(world, origin, direction);
  const closestPanel = closest?.panelEntity ?? null;
  const prevHovered = tracker.hoveredPanel[handIdx];
  const prevPressed = tracker.triggerPressed[handIdx];
  const triggerVal = frame.controllers[handIdx].trigger;
  const nowPressed = prevPressed
    ? triggerVal >= TRIGGER_RELEASE_THRESHOLD
    : triggerVal >= TRIGGER_PRESS_THRESHOLD;

  if (prevHovered !== null && prevHovered !== closestPanel) {
    events.push({
      kind: 'leave',
      hand: handSide,
      panelEntity: prevHovered,
      logicalX: 0,
      logicalY: 0,
      distance: 0,
      worldPoint: origin,
    });
  }

  tracker.hoveredPanel[handIdx] = closestPanel;
  tracker.triggerPressed[handIdx] = nowPressed;

  if (closest !== null) {
    emitPanelHitEvents(
      events,
      handSide,
      closest.panelEntity,
      closest.hit,
      origin,
      direction,
      prevPressed,
      nowPressed,
    );
  }
}

/**
 * Routes 6DoF controller aim rays onto all visible, interactive `XrUiPanel` entities
 * in world space and produces structured logical-pixel pointer events consumable by
 * headless `@forgeax/engine/ui-blitz` documents.
 */
export function stepXrUiPointerRouting(
  world: World,
  frame: Fxr1FrameState,
  tracker: XrUiPointerTracker,
): XrUiPointerEvent[] {
  const events: XrUiPointerEvent[] = [];

  const ctrlQuery = world.query({ read: [XrController] });
  if (!ctrlQuery.ok) return events;
  const spans = ctrlQuery.value.spans();
  if (!spans.ok) return events;

  for (const span of spans.value) {
    const handCol = span.get(XrController).hand;
    for (let i = 0; i < span.length; i++) {
      const handIdx: 0 | 1 = handCol[i] === XrHandValue.right ? 1 : 0;
      routeSingleControllerPointer(
        world,
        frame,
        tracker,
        span.entities[i] as EntityHandle,
        handIdx,
        events,
      );
    }
  }

  return events;
}

/** One completed ISO 9241-9 3D Fitts' Law target-selection trial. */
export interface FittsLawTrial {
  /** Center-to-center distance between successive targets (meters). */
  readonly amplitudeMeters: number;
  /** Target diameter/width (meters). */
  readonly targetWidthMeters: number;
  /** Movement time from previous selection to this selection (seconds). */
  readonly movementTimeSeconds: number;
  /** Whether the selection ray landed inside the active target. */
  readonly hit: boolean;
}

export interface Iso9241Summary {
  readonly trialCount: number;
  readonly hitRate: number;
  readonly meanIndexOfDifficultyBits: number;
  readonly meanMovementTimeSeconds: number;
  /** ISO 9241-9 Throughput (bits/second). */
  readonly throughputBitsPerSecond: number;
}

/** Computes ISO 9241-9 Index of Difficulty (`log2(D/W + 1)`) and Throughput (`bits/s`). */
export function computeIso9241Throughput(trials: readonly FittsLawTrial[]): Iso9241Summary {
  if (trials.length === 0) {
    return {
      trialCount: 0,
      hitRate: 0,
      meanIndexOfDifficultyBits: 0,
      meanMovementTimeSeconds: 0,
      throughputBitsPerSecond: 0,
    };
  }
  let hits = 0;
  let sumId = 0;
  let sumMt = 0;
  let sumTp = 0;
  for (const t of trials) {
    if (t.hit) hits += 1;
    const width = Math.max(t.targetWidthMeters, 1e-4);
    const id = Math.log2(Math.max(0, t.amplitudeMeters) / width + 1);
    const mt = Math.max(t.movementTimeSeconds, 1e-4);
    sumId += id;
    sumMt += mt;
    sumTp += id / mt;
  }
  const n = trials.length;
  return {
    trialCount: n,
    hitRate: hits / n,
    meanIndexOfDifficultyBits: sumId / n,
    meanMovementTimeSeconds: sumMt / n,
    throughputBitsPerSecond: sumTp / n,
  };
}
