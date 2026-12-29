import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { mat4, ray, vec2 } from '@forgeax/engine-math';
import {
  computeScreenRayFromMatrices,
  type PickHit,
  pickWithScreenRay,
  type ScreenRay,
} from './pick-core';
import { pickTriangleWithScreenRay, type TrianglePickResult } from './pick-triangle';
import {
  pickVertexOnEntityWithScreenRay,
  pickVertexWithScreenRay,
  type VertexHit,
} from './pick-vertex';

/** 2D pixel coordinate in display or scene space. */
export interface DisplayPoint {
  x: number;
  y: number;
}

/** Frozen camera frame captured with a submitted render frame. */
export interface SubmittedDisplayCameraFrame {
  readonly projection: 'perspective' | 'orthographic';
  readonly far: number;
  readonly viewMatrix: readonly number[] | Float32Array;
  readonly projectionMatrix: readonly number[] | Float32Array;
}

/**
 * Generic display-to-scene coordinate mapping for an accepted submitted frame (D11).
 *
 * Compatible with `@forgeax/engine-render`'s `ViewportDisplayMapping`. When
 * `mapDisplayToScene` / `mapSceneToDisplay` are omitted, coordinates map 1:1
 * within `[0, width] x [0, height]`. Projects applying custom fullscreen display
 * warps supply their own forward/inverse mappers here.
 */
export interface SubmittedDisplayMapping {
  readonly width: number;
  readonly height: number;
  readonly camera?: SubmittedDisplayCameraFrame | undefined;
  readonly mapDisplayToScene?:
    | ((out: DisplayPoint, displayX: number, displayY: number) => boolean)
    | undefined;
  readonly mapSceneToDisplay?:
    | ((out: DisplayPoint, sceneX: number, sceneY: number) => boolean)
    | undefined;
}

function cloneFrozenMatrix(matrix: readonly number[] | Float32Array): readonly number[] {
  const length = matrix.length;
  const copy = new Array<number>(length);
  for (let i = 0; i < length; i += 1) {
    copy[i] = matrix[i] as number;
  }
  return Object.freeze(copy);
}

/** Return an immutable shallow copy (with cloned camera matrices) of a submitted mapping. */
export function freezeSubmittedDisplayMapping(
  mapping: SubmittedDisplayMapping,
): SubmittedDisplayMapping {
  const camera =
    mapping.camera === undefined
      ? undefined
      : Object.freeze({
          projection: mapping.camera.projection,
          far: mapping.camera.far,
          viewMatrix: cloneFrozenMatrix(mapping.camera.viewMatrix),
          projectionMatrix: cloneFrozenMatrix(mapping.camera.projectionMatrix),
        });
  return Object.freeze({
    width: mapping.width,
    height: mapping.height,
    ...(camera === undefined ? {} : { camera }),
    ...(mapping.mapDisplayToScene === undefined
      ? {}
      : { mapDisplayToScene: mapping.mapDisplayToScene }),
    ...(mapping.mapSceneToDisplay === undefined
      ? {}
      : { mapSceneToDisplay: mapping.mapSceneToDisplay }),
  });
}

function mapSubmittedDisplayToScene(
  out: DisplayPoint,
  mapping: SubmittedDisplayMapping,
  displayX: number,
  displayY: number,
): boolean {
  if (
    !Number.isFinite(mapping.width) ||
    !Number.isFinite(mapping.height) ||
    !(mapping.width > 0) ||
    !(mapping.height > 0) ||
    !Number.isFinite(displayX) ||
    !Number.isFinite(displayY) ||
    displayX < 0 ||
    displayX > mapping.width ||
    displayY < 0 ||
    displayY > mapping.height
  ) {
    return false;
  }
  if (mapping.mapDisplayToScene !== undefined) {
    return mapping.mapDisplayToScene(out, displayX, displayY);
  }
  out.x = displayX;
  out.y = displayY;
  return true;
}

function mapSubmittedSceneToDisplay(
  out: DisplayPoint,
  mapping: SubmittedDisplayMapping,
  sceneX: number,
  sceneY: number,
): boolean {
  if (
    !Number.isFinite(mapping.width) ||
    !Number.isFinite(mapping.height) ||
    !(mapping.width > 0) ||
    !(mapping.height > 0) ||
    !Number.isFinite(sceneX) ||
    !Number.isFinite(sceneY)
  ) {
    return false;
  }
  if (mapping.mapSceneToDisplay !== undefined) {
    return mapping.mapSceneToDisplay(out, sceneX, sceneY);
  }
  out.x = sceneX;
  out.y = sceneY;
  return true;
}

interface DisplayVertexPickOptions {
  readonly limit?: number;
  /** Maximum distance in displayed physical pixels; omitted keeps all ray hits. */
  readonly radius?: number;
}

/**
 * Convert a displayed output pixel to the matching unwarped scene pixel.
 *
 * `undefined` is the fail-closed signal that no accepted submitted frame is
 * available. It is not an identity mapping; callers must wait for a new
 * submitted frame.
 */
export function displayToScenePixel(
  out: DisplayPoint,
  mapping: SubmittedDisplayMapping | undefined,
  displayX: number,
  displayY: number,
): boolean {
  return mapping !== undefined && mapSubmittedDisplayToScene(out, mapping, displayX, displayY);
}

const _dispViewProj = mat4.create();
const _dispScenePt = vec2.create();
const _dispPt: DisplayPoint = { x: 0, y: 0 };

function displayQuery(
  displayX: number,
  displayY: number,
  mapping: SubmittedDisplayMapping | undefined,
  viewportWidth: number,
  viewportHeight: number,
) {
  if (
    !mapping?.camera ||
    !(mapping.width > 0) ||
    !(mapping.height > 0) ||
    !Number.isFinite(mapping.width) ||
    !Number.isFinite(mapping.height) ||
    viewportWidth !== mapping.width ||
    viewportHeight !== mapping.height ||
    !(displayX >= 0 && displayX <= mapping.width) ||
    !(displayY >= 0 && displayY <= mapping.height)
  )
    return undefined;
  const scene = { x: 0, y: 0 };
  if (!displayToScenePixel(scene, mapping, displayX, displayY)) return undefined;
  const screenRay = computeScreenRayFromMatrices(
    scene.x,
    scene.y,
    mapping.width,
    mapping.height,
    mapping.camera.viewMatrix,
    mapping.camera.projectionMatrix,
  );
  return screenRay === undefined ? undefined : { scene, screenRay, mapping };
}

/** Build a world ray from the physical pixel currently visible on screen. */
export function computeDisplayScreenRay(
  displayX: number,
  displayY: number,
  mapping: SubmittedDisplayMapping | undefined,
  viewportWidth: number,
  viewportHeight: number,
): ScreenRay | undefined {
  return displayQuery(displayX, displayY, mapping, viewportWidth, viewportHeight)?.screenRay;
}

/** Explicit display-space entity pick; legacy `pick` remains unwarped. */
export function pickDisplay(
  world: World,
  displayX: number,
  displayY: number,
  mapping: SubmittedDisplayMapping | undefined,
  viewportWidth: number,
  viewportHeight: number,
): PickHit | undefined {
  const query = displayQuery(displayX, displayY, mapping, viewportWidth, viewportHeight);
  return query === undefined ? undefined : pickWithScreenRay(world, query.screenRay);
}

/** Exact triangle pick through the camera and display mapping of a submitted frame. */
export function pickTriangleDisplay(
  world: World,
  displayX: number,
  displayY: number,
  mapping: SubmittedDisplayMapping | undefined,
  viewportWidth: number,
  viewportHeight: number,
): TrianglePickResult {
  const query = displayQuery(displayX, displayY, mapping, viewportWidth, viewportHeight);
  return query === undefined
    ? { status: 'miss', precision: 'triangle' }
    : pickTriangleWithScreenRay(world, query.screenRay);
}

function remapVertexHits(
  hits: readonly VertexHit[],
  displayX: number,
  displayY: number,
  mapping: SubmittedDisplayMapping,
  screenRay: ScreenRay,
  viewportWidth: number,
  viewportHeight: number,
  radius: number | undefined,
): VertexHit[] {
  mat4.multiply(_dispViewProj, screenRay.proj, screenRay.view);
  const remapped: VertexHit[] = [];
  for (const hit of hits) {
    if (
      ray.worldToScreen(_dispScenePt, hit.worldPos, _dispViewProj, viewportWidth, viewportHeight)
        .behind ||
      !mapSubmittedSceneToDisplay(
        _dispPt,
        mapping,
        _dispScenePt[0] as number,
        _dispScenePt[1] as number,
      )
    )
      continue;
    const screenDist = Math.hypot(_dispPt.x - displayX, _dispPt.y - displayY);
    if (radius !== undefined && (!Number.isFinite(radius) || screenDist > radius)) continue;
    remapped.push({ ...hit, screenDist });
  }
  return remapped.sort((left, right) => left.screenDist - right.screenDist);
}

function pickDisplayVertices(
  world: World,
  displayX: number,
  displayY: number,
  mapping: SubmittedDisplayMapping | undefined,
  viewportWidth: number,
  viewportHeight: number,
  options: DisplayVertexPickOptions | undefined,
  entity?: EntityHandle,
): VertexHit | VertexHit[] | undefined {
  const query = displayQuery(displayX, displayY, mapping, viewportWidth, viewportHeight);
  if (query === undefined) return options === undefined ? undefined : [];
  const { scene, screenRay, mapping: submitted } = query;
  const collectOptions = { limit: Number.MAX_SAFE_INTEGER };
  const hitResult =
    entity === undefined
      ? pickVertexWithScreenRay(
          world,
          screenRay,
          scene.x,
          scene.y,
          submitted.width,
          submitted.height,
          collectOptions,
        )
      : pickVertexOnEntityWithScreenRay(
          world,
          screenRay,
          scene.x,
          scene.y,
          submitted.width,
          submitted.height,
          entity,
          collectOptions,
        );
  const remapped = remapVertexHits(
    Array.isArray(hitResult) ? hitResult : [],
    displayX,
    displayY,
    submitted,
    screenRay,
    submitted.width,
    submitted.height,
    options?.radius,
  );
  return options === undefined
    ? remapped[0]
    : options.limit === undefined
      ? remapped
      : remapped.slice(0, options.limit);
}

/** Pick vertices using displayed-pixel radius and ordering under the same mapping. */
export function pickVertexDisplay(
  world: World,
  displayX: number,
  displayY: number,
  mapping: SubmittedDisplayMapping | undefined,
  viewportWidth: number,
  viewportHeight: number,
  options?: DisplayVertexPickOptions,
): VertexHit | VertexHit[] | undefined {
  return pickDisplayVertices(
    world,
    displayX,
    displayY,
    mapping,
    viewportWidth,
    viewportHeight,
    options,
  );
}

/** Pick vertices on one entity using displayed-pixel radius and ordering. */
export function pickVertexOnEntityDisplay(
  world: World,
  displayX: number,
  displayY: number,
  mapping: SubmittedDisplayMapping | undefined,
  viewportWidth: number,
  viewportHeight: number,
  entity: EntityHandle,
  options?: DisplayVertexPickOptions,
): VertexHit | VertexHit[] | undefined {
  return pickDisplayVertices(
    world,
    displayX,
    displayY,
    mapping,
    viewportWidth,
    viewportHeight,
    options,
    entity,
  );
}
