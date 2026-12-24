// @forgeax/engine-geometry - Parametric quad-grid surface factory.
//
// Evaluates a pure (u, v) -> ParametricGridSample callback across a regular
// (uSegments + 1) x (vSegments + 1) grid and builds a validated MeshAsset with
// position-welded smooth or creased normals, optional vertex colors, canonical
// vec4 tangents, and local AABB.

import { box3 } from '@forgeax/engine-math';
import {
  type AssetError,
  err,
  type MeshAsset,
  ok,
  type Result,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { geometryError } from './contour';
import { writeQuadGrid } from './grid-indices';
import { createMeshBuilder } from './mesh-builder';
import { recomputeNormals } from './mesh-ops';
import { copyMeshAttribute } from './mesh-storage';
import { packInterleavedVertexAttributes } from './vertex-attribute-layout';

/** One evaluated point on a parametric surface grid. */
export interface ParametricGridSample {
  readonly position: readonly [number, number, number];
  /** Optional explicit `[u, v]` coordinates; defaults to `[u, v]`. */
  readonly uv?: readonly [number, number];
  /** Optional linear RGBA vertex color `[r, g, b, a]`. */
  readonly color?: readonly [number, number, number, number];
}

/** Options for `createParametricGridGeometry`. */
export interface ParametricGridOptions {
  /** Weld `iu = uSegments` positions bit-for-bit to `iu = 0` for seamless wrapping along U. */
  readonly closedU?: boolean;
  /** Weld `iv = vSegments` positions bit-for-bit to `iv = 0` for seamless wrapping along V. */
  readonly closedV?: boolean;
  /** Reverse triangle winding (`dP/du x dP/dv` instead of default `dP/dv x dP/du`). */
  readonly flipWinding?: boolean;
  /** Optional crease threshold in radians (`[0, Math.PI]`) passed to `recomputeNormals`. */
  readonly creaseAngleRad?: number;
  /** Whether to include canonical `vec4` tangents (default `true`). */
  readonly computeTangents?: boolean;
}

const OP_NAME = 'createParametricGridGeometry';

function validateParametricInputs(
  uSegments: number,
  vSegments: number,
  evaluate: unknown,
  options: ParametricGridOptions,
): Result<void, AssetError> {
  if (!Number.isSafeInteger(uSegments) || uSegments < 1) {
    return err(
      geometryError('uSegments', 'must be a positive integer >= 1', { operation: OP_NAME }),
    );
  }
  if (!Number.isSafeInteger(vSegments) || vSegments < 1) {
    return err(
      geometryError('vSegments', 'must be a positive integer >= 1', { operation: OP_NAME }),
    );
  }
  if (typeof evaluate !== 'function') {
    return err(geometryError('evaluate', 'must be a function', { operation: OP_NAME }));
  }
  if (
    options.creaseAngleRad !== undefined &&
    (!Number.isFinite(options.creaseAngleRad) ||
      options.creaseAngleRad < 0 ||
      options.creaseAngleRad > Math.PI)
  ) {
    return err(
      geometryError('creaseAngleRad', 'must be finite and in [0, Math.PI]', {
        operation: OP_NAME,
      }),
    );
  }
  return ok(undefined);
}

function isFiniteTuple(values: readonly number[] | undefined, length: number): boolean {
  if (values === undefined || values.length !== length) return false;
  for (let i = 0; i < length; i++) {
    if (!Number.isFinite(values[i])) return false;
  }
  return true;
}

function validateSample(
  sample: ParametricGridSample | undefined,
  vertexIndex: number,
): Result<ParametricGridSample, AssetError> {
  if (sample === undefined || typeof sample !== 'object' || sample === null) {
    return err(
      geometryError('evaluate', 'must return a ParametricGridSample object', {
        operation: OP_NAME,
        pointIndex: vertexIndex,
      }),
    );
  }
  if (!isFiniteTuple(sample.position, 3)) {
    return err(
      geometryError('position', 'sample position must be 3 finite numbers', {
        operation: OP_NAME,
        pointIndex: vertexIndex,
      }),
    );
  }
  if (sample.uv !== undefined && !isFiniteTuple(sample.uv, 2)) {
    return err(
      geometryError('uv', 'sample uv must be 2 finite numbers', {
        operation: OP_NAME,
        pointIndex: vertexIndex,
      }),
    );
  }
  if (sample.color !== undefined && !isFiniteTuple(sample.color, 4)) {
    return err(
      geometryError('color', 'sample color must be 4 finite numbers [r, g, b, a]', {
        operation: OP_NAME,
        pointIndex: vertexIndex,
      }),
    );
  }
  return ok(sample);
}

interface ColorBufferState {
  buffer: Float32Array | undefined;
}

function writeSampleColor(
  state: ColorBufferState,
  color: readonly [number, number, number, number] | undefined,
  vertexIndex: number,
  vertexCount: number,
): void {
  if (color !== undefined && state.buffer === undefined) {
    const buf = new Float32Array(vertexCount * 4);
    for (let i = 0; i < vertexIndex; i++) {
      const o = i * 4;
      buf[o] = 1;
      buf[o + 1] = 1;
      buf[o + 2] = 1;
      buf[o + 3] = 1;
    }
    state.buffer = buf;
  }
  if (state.buffer === undefined) return;
  const o = vertexIndex * 4;
  if (color !== undefined) {
    state.buffer[o] = color[0];
    state.buffer[o + 1] = color[1];
    state.buffer[o + 2] = color[2];
    state.buffer[o + 3] = color[3];
  } else {
    state.buffer[o] = 1;
    state.buffer[o + 1] = 1;
    state.buffer[o + 2] = 1;
    state.buffer[o + 3] = 1;
  }
}

function sampleParametricGrid(
  uSegments: number,
  vSegments: number,
  evaluate: (u: number, v: number) => ParametricGridSample,
  closedU: boolean,
  closedV: boolean,
): Result<
  { readonly position: Float32Array; readonly uv: Float32Array; readonly color?: Float32Array },
  AssetError
> {
  const cols = uSegments + 1;
  const rows = vSegments + 1;
  const vertexCount = cols * rows;
  const position = new Float32Array(vertexCount * 3);
  const uv = new Float32Array(vertexCount * 2);
  const colorState: ColorBufferState = { buffer: undefined };

  for (let iv = 0; iv < rows; iv++) {
    const v = iv / vSegments;
    for (let iu = 0; iu < cols; iu++) {
      const u = iu / uSegments;
      const idx = iv * cols + iu;
      const sampleRes = validateSample(evaluate(u, v), idx);
      if (!sampleRes.ok) return sampleRes;
      const sample = sampleRes.value;

      // Copy seam positions bit-for-bit so closed loops weld cleanly in normal recomputation.
      if (closedV && iv === vSegments) {
        const src = iu * 3;
        position[idx * 3] = position[src] as number;
        position[idx * 3 + 1] = position[src + 1] as number;
        position[idx * 3 + 2] = position[src + 2] as number;
      } else if (closedU && iu === uSegments) {
        const src = iv * cols * 3;
        position[idx * 3] = position[src] as number;
        position[idx * 3 + 1] = position[src + 1] as number;
        position[idx * 3 + 2] = position[src + 2] as number;
      } else {
        position[idx * 3] = sample.position[0];
        position[idx * 3 + 1] = sample.position[1];
        position[idx * 3 + 2] = sample.position[2];
      }

      uv[idx * 2] = sample.uv !== undefined ? sample.uv[0] : u;
      uv[idx * 2 + 1] = sample.uv !== undefined ? sample.uv[1] : v;
      writeSampleColor(colorState, sample.color, idx, vertexCount);
    }
  }
  return ok({
    position,
    uv,
    ...(colorState.buffer !== undefined ? { color: colorState.buffer } : {}),
  });
}

function buildGridIndices(uSegments: number, vSegments: number, flipWinding: boolean): Uint32Array {
  const indices = new Uint32Array(uSegments * vSegments * 6);
  writeQuadGrid(indices, uSegments, vSegments);
  if (flipWinding) {
    for (let i = 0; i < indices.length; i += 3) {
      const tmp = indices[i + 1] as number;
      indices[i + 1] = indices[i + 2] as number;
      indices[i + 2] = tmp;
    }
  }
  return indices;
}

function omitTangents(mesh: MeshAsset): Result<MeshAsset, AssetError> {
  const position = copyMeshAttribute(mesh, 'position');
  const normal = copyMeshAttribute(mesh, 'normal');
  const uv = copyMeshAttribute(mesh, 'uv');
  if (position === undefined || normal === undefined || uv === undefined) {
    return err(
      geometryError('mesh', 'parametric grid missing required vertex streams', {
        operation: OP_NAME,
      }),
    );
  }
  const color = copyMeshAttribute(mesh, 'color');
  const attributes: VertexAttributeMap = {
    position,
    normal,
    uv,
    ...(color !== undefined ? { color } : {}),
  };
  const vertexCount = position.length / 3;
  const packed = packInterleavedVertexAttributes(attributes, vertexCount);
  if (!packed.ok) return packed;
  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    ...(mesh.indices !== undefined ? { indices: mesh.indices } : {}),
    attributes,
    submeshes: mesh.submeshes.map((sm) => ({ ...sm })),
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb: box3.fromPositions(box3.create(), position),
  });
}

/**
 * Create a validated quad-grid `MeshAsset` by sampling `evaluate(u, v)` over
 * `[0, 1] x [0, 1]` with `uSegments x vSegments` quads.
 *
 * Default triangle winding aligns normals with `dP/dv x dP/du` (matching
 * `writeQuadGrid` / Three.js `ParametricGeometry`, so XZ grids `(u, v) => [x, y, z]`
 * face `+Y`). Set `flipWinding: true` to reverse winding to `dP/du x dP/dv`.
 * Smooth position-welded normals (or creased normals when `creaseAngleRad` is set),
 * UVs (default `[u, v]`), optional vertex colors (`color`), canonical `vec4` tangents
 * (unless `computeTangents: false`), and local AABB are generated automatically.
 */
export function createParametricGridGeometry(
  uSegments: number,
  vSegments: number,
  evaluate: (u: number, v: number) => ParametricGridSample,
  options: ParametricGridOptions = {},
): Result<MeshAsset, AssetError> {
  const valid = validateParametricInputs(uSegments, vSegments, evaluate, options);
  if (!valid.ok) return valid;

  const sampled = sampleParametricGrid(
    uSegments,
    vSegments,
    evaluate,
    options.closedU === true,
    options.closedV === true,
  );
  if (!sampled.ok) return sampled;

  const indices = buildGridIndices(uSegments, vSegments, options.flipWinding === true);
  const attributes: VertexAttributeMap = {
    position: sampled.value.position,
    uv: sampled.value.uv,
    ...(sampled.value.color !== undefined ? { color: sampled.value.color } : {}),
  };
  const built = createMeshBuilder({ attributes, indices }).build();
  if (!built.ok) return built;

  const recomputed = recomputeNormals(
    built.value,
    options.creaseAngleRad !== undefined ? { creaseAngleRad: options.creaseAngleRad } : {},
  );
  if (!recomputed.ok) return recomputed;

  if (options.computeTangents === false) {
    return omitTangents(recomputed.value);
  }
  return recomputed;
}
