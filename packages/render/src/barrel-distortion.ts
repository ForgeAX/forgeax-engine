import type { Mat4 } from '@forgeax/engine-math';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type BarrelDistortionData,
  validateBarrelDistortionParameters,
} from './components/barrel-distortion';
import { BarrelDistortionInvalidParameterError } from './errors/render';
import type { CameraSnapshot } from './render-contract';

/** One immutable mapping used by the output pass and display interaction. */
export interface BarrelDistortionMapping {
  readonly width: number;
  readonly height: number;
  readonly aspect: number;
  readonly strength: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly radiusSquared: number;
  /** Unjittered camera facts from the submitted frame, when available. */
  readonly camera?: BarrelDistortionCameraFrame;
}

/** Camera matrices paired with the mapping's accepted render frame. */
export interface BarrelDistortionCameraFrame extends Pick<CameraSnapshot, 'projection' | 'far'> {
  readonly viewMatrix: ArrayLike<number>;
  readonly projectionMatrix: ArrayLike<number>;
}

// The equations below are evaluated in JavaScript's binary64 domain. Keep the
// public input domain strict, then absorb only a handful of binary64 ulps at
// the computed UV boundary. A real crop miss is orders of magnitude larger
// and remains rejected.
const COMPUTED_UV_BOUNDARY_EPSILON = Number.EPSILON * 16;

const ownedMappings = new WeakSet<BarrelDistortionMapping>();

/** Internal proof that every submitted field and matrix belongs to this realm. */
export function ownsBarrelDistortionMapping(mapping: BarrelDistortionMapping): boolean {
  return ownedMappings.has(mapping);
}

function freezeCamera(
  camera: BarrelDistortionCameraFrame,
  copy: (matrix: ArrayLike<number>) => readonly number[],
): BarrelDistortionCameraFrame {
  return Object.freeze({
    projection: camera.projection,
    far: camera.far,
    viewMatrix: copy(camera.viewMatrix),
    projectionMatrix: copy(camera.projectionMatrix),
  });
}

function freezeComputedMatrix(matrix: ArrayLike<number>): readonly number[] {
  const values = new Array<number>(matrix.length);
  for (let index = 0; index < values.length; index++) values[index] = matrix[index] as number;
  return Object.freeze(values);
}

/**
 * Detach and deep-freeze a mapping before it crosses a public or realm
 * boundary. Worker structured cloning drops the source object's frozen state,
 * so every receiving boundary must call this helper again.
 */
export function freezeBarrelDistortionMapping(
  mapping: BarrelDistortionMapping,
): BarrelDistortionMapping {
  // A same-realm immutable publication is already detached. Structured clone
  // creates a different identity, so receiving realms still freeze their copy.
  if (ownedMappings.has(mapping)) return mapping;
  const fixed = Object.freeze({
    ...mapping,
    ...(mapping.camera === undefined
      ? {}
      : { camera: freezeCamera(mapping.camera, (m) => Object.freeze(Array.from(m))) }),
  });
  ownedMappings.add(fixed);
  return fixed;
}

/** Detach current unjittered camera facts at the submission boundary. */
export function attachBarrelDistortionCameraFrame(
  mapping: BarrelDistortionMapping,
  camera: BarrelDistortionCameraFrame,
): BarrelDistortionMapping {
  return freezeBarrelDistortionMapping({ ...mapping, camera });
}

/** @internal Publish the record owner's private computed scratch, never borrowed camera inputs. */
export function attachComputedBarrelDistortionCameraFrame(
  mapping: BarrelDistortionMapping,
  camera: Pick<BarrelDistortionCameraFrame, 'projection' | 'far'> & {
    readonly viewMatrix: Mat4;
    readonly projectionMatrix: Mat4;
  },
): BarrelDistortionMapping {
  const fixed = Object.freeze({
    ...mapping,
    camera: freezeCamera(camera, freezeComputedMatrix),
  });
  ownedMappings.add(fixed);
  return fixed;
}

/** Continuous output-viewport pixel coordinate. */
export interface DisplayPoint {
  x: number;
  y: number;
}

function invalidExtent(
  field: 'width' | 'height',
  value: number,
): BarrelDistortionInvalidParameterError {
  return new BarrelDistortionInvalidParameterError({
    field,
    value,
    expected: 'finite and greater than 0',
  });
}

/** Derive the output-sized mapping, including the auto-crop normalization. */
export function createBarrelDistortionMapping(
  width: number,
  height: number,
  input: Partial<BarrelDistortionData> | undefined,
): Result<BarrelDistortionMapping, BarrelDistortionInvalidParameterError> {
  if (!Number.isFinite(width) || width <= 0) return err(invalidExtent('width', width));
  if (!Number.isFinite(height) || height <= 0) return err(invalidExtent('height', height));
  const parameters = validateBarrelDistortionParameters(input);
  if (!parameters.ok) return parameters;
  const { strength, centerX, centerY } = parameters.value;
  const aspect = width / height;
  const radiusSquared =
    4 *
    (aspect * aspect * Math.max(centerX, 1 - centerX) ** 2 + Math.max(centerY, 1 - centerY) ** 2);
  return ok(
    Object.freeze({
      width,
      height,
      aspect,
      strength,
      centerX,
      centerY,
      radiusSquared,
    }),
  );
}

function normalizeComputedUv(out: DisplayPoint, x: number, y: number): boolean {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < -COMPUTED_UV_BOUNDARY_EPSILON ||
    x > 1 + COMPUTED_UV_BOUNDARY_EPSILON ||
    y < -COMPUTED_UV_BOUNDARY_EPSILON ||
    y > 1 + COMPUTED_UV_BOUNDARY_EPSILON
  ) {
    return false;
  }
  out.x = Math.min(1, Math.max(0, x));
  out.y = Math.min(1, Math.max(0, y));
  return true;
}

function mapRadialUv(
  out: DisplayPoint,
  mapping: BarrelDistortionMapping,
  ux: number,
  uy: number,
  inverse: boolean,
): boolean {
  if (!Number.isFinite(ux) || !Number.isFinite(uy) || ux < 0 || ux > 1 || uy < 0 || uy > 1)
    return false;
  if (mapping.strength === 0) {
    out.x = ux;
    out.y = uy;
    return true;
  }
  const px = 2 * mapping.aspect * (ux - mapping.centerX);
  const py = 2 * (uy - mapping.centerY);
  let scale: number;
  if (inverse) {
    const r = Math.hypot(px, py);
    if (r === 0) {
      out.x = mapping.centerX;
      out.y = mapping.centerY;
      return true;
    }
    const disc =
      (1 - mapping.strength) ** 2 + (4 * mapping.strength * r * r) / mapping.radiusSquared;
    scale = 2 / (1 - mapping.strength + Math.sqrt(Math.max(0, disc)));
  } else {
    scale =
      (1 - mapping.strength) /
      (1 - (mapping.strength * (px * px + py * py)) / mapping.radiusSquared);
  }
  return normalizeComputedUv(
    out,
    mapping.centerX + (ux - mapping.centerX) * scale,
    mapping.centerY + (uy - mapping.centerY) * scale,
  );
}

/** Shared display UV -> source UV equation used by the GPU and CPU paths. */
export function mapDisplayUvToSceneUv(
  out: DisplayPoint,
  mapping: BarrelDistortionMapping,
  ux: number,
  uy: number,
): boolean {
  return mapRadialUv(out, mapping, ux, uy, false);
}

/** Analytic source UV -> display UV inverse of the shared barrel model. */
export function mapSceneUvToDisplayUv(
  out: DisplayPoint,
  mapping: BarrelDistortionMapping,
  ux: number,
  uy: number,
): boolean {
  return mapRadialUv(out, mapping, ux, uy, true);
}

function mapPixel(
  out: DisplayPoint,
  mapping: BarrelDistortionMapping,
  x: number,
  y: number,
  mapUv: typeof mapDisplayUvToSceneUv,
): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (x < 0 || x > mapping.width || y < 0 || y > mapping.height) return false;
  const uv = { x: 0, y: 0 };
  if (!mapUv(uv, mapping, x / mapping.width, y / mapping.height)) return false;
  out.x = uv.x * mapping.width;
  out.y = uv.y * mapping.height;
  return Number.isFinite(out.x) && Number.isFinite(out.y);
}

/** Map an output display pixel to the unwarped scene pixel. */
export function mapDisplayToScene(
  out: DisplayPoint,
  mapping: BarrelDistortionMapping,
  displayX: number,
  displayY: number,
): boolean {
  return mapPixel(out, mapping, displayX, displayY, mapDisplayUvToSceneUv);
}

/** Map an unwarped scene pixel to its visible output display pixel. */
export function mapSceneToDisplay(
  out: DisplayPoint,
  mapping: BarrelDistortionMapping,
  sceneX: number,
  sceneY: number,
): boolean {
  return mapPixel(out, mapping, sceneX, sceneY, mapSceneUvToDisplayUv);
}
