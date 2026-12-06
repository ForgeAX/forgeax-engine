import { err, ok, type Result, type TextureAsset } from '@forgeax/engine-types';
import { rustUvCheckerRgba8, rustUvFaceOwners, rustUvHeatmapRgba8 } from '@forgeax/modeling-kernel';
import { measureUv } from './compute/uv-ts';
import {
  degenerateGeometry,
  failedPrecondition,
  invalidArgument,
  type ModelingError,
  modelingError,
} from './errors';
import { localFaceTriangles } from './face-triangles';
import type { CornerChannelName, EditMesh } from './mesh';
import { kernelErrorToModelingError } from './mesh-store-rust';

/** Largest side of a diagnostic texture; keeps a request inside memory a session can hold. */
const MAX_SIZE = 8192;
const DEFAULT_SIZE = 1024;
const DEFAULT_CELLS = 32;
/** Stretch that takes the top color unless `limit` says otherwise. */
const DEFAULT_LIMIT = 2;

export interface UvCheckerOptions {
  /** Texture side in texels (default 1024). */
  readonly size?: number;
  /** Squares per side (default 32). */
  readonly cells?: number;
}

export interface UvHeatmapOptions {
  /**
   * `'density'`: texel density against the channel's mean, diverging (blue under-sampled, white average,
   * red over-sampled); `'stretch'`: island-normalized L-infinity stretch, sequential green (1) to red
   * (`limit`) with magenta for a flipped or collapsed face.
   */
  readonly metric: 'density' | 'stretch';
  /** Texture side in texels (default 1024). */
  readonly size?: number;
  /** Stretch mapped to the top color (default 2); `'stretch'` only. */
  readonly limit?: number;
  readonly channel?: CornerChannelName;
}

export function texture(size: number, data: Uint8Array): TextureAsset {
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    // Generated mips streak along triangle edges; a diagnostic texture is read at one level.
    mips: { kind: 'none' },
    data,
  };
}

export function checkSize(size: number): ModelingError | undefined {
  if (!Number.isInteger(size) || size < 1 || size > MAX_SIZE) {
    return modelingError('model-invalid-argument', `size is an integer in [1, ${MAX_SIZE}]`, {
      size,
    });
  }
  return undefined;
}

/**
 * UV test texture: `cells` x `cells` checker squares whose light squares are tinted by position (red
 * grows with u, green with v), so mirroring, rotation and stretching are visible. Row 0 is v = 0.
 * Deterministic: the same options give the same bytes.
 */
export function uvCheckerTexture(
  options: UvCheckerOptions = {},
): Result<TextureAsset, ModelingError> {
  const size = options.size ?? DEFAULT_SIZE;
  const cells = options.cells ?? Math.min(DEFAULT_CELLS, size);
  const bad = checkSize(size);
  if (bad !== undefined) return err(bad);
  if (!Number.isInteger(cells) || cells < 1 || cells > size) {
    return invalidArgument('cells is an integer in [1, size]', {
      cells,
      size,
    });
  }
  const res = rustUvCheckerRgba8(size, cells);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  return ok(texture(size, res.value));
}

/**
 * Density or stretch heat map of a UV channel, read from `measureUv` (no second metric pass). Every
 * face triangle is rasterized in UV space (u right, v down the rows, texel centers inside the triangle)
 * with its face value; the layer is then grown by one texel so thin islands and seams stay visible.
 * Texels outside every island are transparent. Overlapping triangles keep the highest face id.
 * Deterministic: integer scan conversion, no transcendental functions, fixed ramps.
 */
export function uvHeatmapTexture(
  mesh: EditMesh,
  options: UvHeatmapOptions,
): Result<TextureAsset, ModelingError> {
  const size = options.size ?? DEFAULT_SIZE;
  const channel = options.channel ?? 'uv0';
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (options.metric !== 'density' && options.metric !== 'stretch') {
    return invalidArgument("metric is 'density' or 'stretch'", {
      metric: options.metric,
    });
  }
  const bad = checkSize(size);
  if (bad !== undefined) return err(bad);
  if (!Number.isFinite(limit) || limit <= 1) {
    return invalidArgument('limit is a finite number above 1', { limit });
  }
  const measured = measureUv(mesh, channel);
  if (!measured.ok) return measured;
  const grown = faceOwners(mesh, channel, size);
  if (!grown.ok) return grown;
  const metrics =
    options.metric === 'density' ? measured.value.faceDensity : measured.value.faceStretch;
  const res = rustUvHeatmapRgba8(size, grown.value, Float64Array.from(metrics), {
    metric: options.metric,
    limit,
  });
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  return ok(texture(size, res.value));
}

/**
 * The face owning each texel of a `size` x `size` UV raster (u right, v down the rows, texel centers
 * inside the triangle), -1 outside every island; the layer is grown by one texel so thin islands and
 * seams stay visible. Overlapping triangles keep the highest face id.
 */
export function faceOwners(
  mesh: EditMesh,
  channel: CornerChannelName,
  size: number,
): Result<Int32Array, ModelingError> {
  for (const f of mesh.faces()) {
    if (mesh.faceHalves(f).some((h) => mesh.corner(channel, h) === undefined)) {
      return failedPrecondition(
        `face ${f} has no ${channel}; unwrap or project it first`,
        { code: 'no-uv', face: f, channel },
        'unwrap (m.uv.unwrap) or project (m.uv.project) the faces first',
      );
    }
  }
  const uvCoords: number[] = [];
  const faceIds: number[] = [];
  for (const f of mesh.faces()) {
    const halves = mesh.faceHalves(f);
    const indices = localFaceTriangles(mesh, halves, 'half-edge');
    if (indices === undefined) continue;
    const uv = halves.map((h) => mesh.corner(channel, h) as Float32Array);
    if (uv.some((c) => !Number.isFinite(c[0]) || !Number.isFinite(c[1]))) {
      return degenerateGeometry(
        `face ${f} has a non-finite ${channel} corner; unwrap or project it again`,
        { face: f, channel },
      );
    }
    for (let i = 0; i < indices.length; i += 3) {
      const a = uv[indices[i] as number] as Float32Array;
      const b = uv[indices[i + 1] as number] as Float32Array;
      const c = uv[indices[i + 2] as number] as Float32Array;
      uvCoords.push(
        a[0] as number,
        a[1] as number,
        b[0] as number,
        b[1] as number,
        c[0] as number,
        c[1] as number,
      );
      faceIds.push(f);
    }
  }
  const res = rustUvFaceOwners(size, new Float32Array(uvCoords), new Int32Array(faceIds));
  if (!res.ok) {
    if (res.error.code === 'kernel-degenerate') {
      return degenerateGeometry(
        `no texel is covered: every ${channel} triangle lies outside [0, 1] or has no area`,
        { channel, size },
      );
    }
    return err(kernelErrorToModelingError(res.error));
  }
  return ok(res.value);
}
