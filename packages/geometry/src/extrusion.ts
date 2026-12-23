import { type AssetError, err, type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import { geometryError, offsetPolygonSafe, preparePolygon } from './contour';
import { type PolygonRing, polygonMesh } from './polygon-mesh';
import type { Vec2Point, Vec3Point } from './procedural';

export interface ExtrusionOptions {
  readonly holes?: readonly (readonly Vec2Point[])[];
  /** Rim XY inset/outset in source units. Zero disables bevel. */
  readonly bevelSize?: number;
  /** Axial Z depth of each bevel rim in source units. Defaults to `bevelSize`. */
  readonly bevelThickness?: number;
  /** One is a chamfer; additional layers approximate a quarter-circle. Ignored when `bevelSize === 0`. */
  readonly bevelSegments?: number;
  /**
   * `'inset'` (default) shrinks caps inward keeping outer XY bounds exact;
   * `'outset'` expands body walls outward while keeping caps at the exact contour
   * (matches Three.js ExtrudeGeometry and avoids collapsing tight convex curves).
   */
  readonly bevelMode?: 'inset' | 'outset';
  /**
   * Crease threshold (radians) for smoothing adjacent wall/bevel normals.
   * Defaults to `Math.PI / 4` (45°); sharp corners above threshold and cap rims stay crisp.
   * Pass `0` for flat-shaded walls.
   */
  readonly creaseAngleRad?: number;
}

interface ValidatedExtrusionBevel {
  readonly bevel: number;
  readonly bevelThickness: number;
  readonly segments: number;
  readonly bevelMode: 'inset' | 'outset';
}

function validateBevelSegments(
  bevel: number,
  bevelThickness: number,
  segments: number,
): Result<number, AssetError> {
  if (bevel === 0) {
    if (!Number.isSafeInteger(segments) || segments < 0 || segments > 64) {
      return err(
        geometryError('bevel', 'bevelSegments must be an integer in 0..64 when bevelSize is 0', {
          operation: 'createExtrusionGeometry',
          bevelSize: bevel,
        }),
      );
    }
    return ok(segments);
  }
  if (!Number.isSafeInteger(segments) || segments < 1 || segments > 64) {
    return err(
      geometryError('bevel', 'bevelSegments must be an integer in 1..64 when bevelSize > 0', {
        operation: 'createExtrusionGeometry',
        bevelSize: bevel,
        bevelThickness,
      }),
    );
  }
  return ok(segments);
}

function validateExtrusionBevel(
  depth: number,
  options: ExtrusionOptions,
): Result<ValidatedExtrusionBevel, AssetError> {
  const bevel = options.bevelSize ?? 0;
  const bevelThickness = options.bevelThickness ?? bevel;
  const segments = options.bevelSegments ?? (bevel === 0 ? 0 : 1);
  const bevelMode = options.bevelMode ?? 'inset';
  if (bevelMode !== 'inset' && bevelMode !== 'outset') {
    return err(
      geometryError('bevelMode', "must be 'inset' or 'outset'", {
        operation: 'createExtrusionGeometry',
      }),
    );
  }
  if (!Number.isFinite(bevel) || bevel < 0) {
    return err(
      geometryError('bevel', 'bevelSize must be non-negative and finite', {
        operation: 'createExtrusionGeometry',
        bevelSize: bevel,
      }),
    );
  }
  if (!Number.isFinite(bevelThickness) || bevelThickness < 0 || bevelThickness >= depth / 2) {
    return err(
      geometryError('bevel', 'bevelThickness must be non-negative and less than half depth', {
        operation: 'createExtrusionGeometry',
        bevelSize: bevel,
        bevelThickness,
      }),
    );
  }
  const segRes = validateBevelSegments(bevel, bevelThickness, segments);
  if (!segRes.ok) return segRes;
  return ok({ bevel, bevelThickness, segments: segRes.value, bevelMode });
}

function makeExtrusionRing(
  section: Vec2Point[][],
  z: number,
  depth: number,
  capSection?: Vec2Point[][],
): PolygonRing {
  const points = section.flat().map((p): Vec3Point => [p.x, p.y, z]);
  if (capSection !== undefined && capSection !== section) {
    return {
      v: (z + depth / 2) / depth,
      section,
      points,
      capSection,
      capPoints: capSection.flat().map((p): Vec3Point => [p.x, p.y, z]),
    };
  }
  return {
    v: (z + depth / 2) / depth,
    section,
    points,
  };
}

function buildBeveledRings(
  loops: Vec2Point[][],
  depth: number,
  params: ValidatedExtrusionBevel,
): Result<PolygonRing[], AssetError> {
  const { bevel, bevelThickness, segments, bevelMode } = params;
  const rings: PolygonRing[] = [];
  for (const upper of [false, true]) {
    for (let i = 0; i <= segments; i++) {
      const t = upper ? i / segments : 1 - i / segments;
      const angle = (t * Math.PI) / 2;
      const offset =
        bevelMode === 'outset'
          ? t === 1
            ? 0
            : -bevel * Math.cos(angle)
          : t === 0
            ? 0
            : bevel * (1 - Math.cos(angle));
      const z = (depth / 2 - bevelThickness + bevelThickness * Math.sin(angle)) * (upper ? 1 : -1);
      if (offset === 0) {
        rings.push(makeExtrusionRing(loops, z, depth));
      } else {
        const res = offsetPolygonSafe(loops, offset, {
          operation: 'createExtrusionGeometry',
          bevelSize: bevel,
          bevelThickness,
        });
        if (!res.ok) return res;
        const isCapRing = (!upper && i === 0) || (upper && i === segments);
        rings.push(
          makeExtrusionRing(
            res.value.ringLoops,
            z,
            depth,
            isCapRing ? res.value.capLoops : undefined,
          ),
        );
      }
    }
  }
  return ok(rings);
}

export function createExtrusionGeometry(
  contour: readonly Vec2Point[],
  depth: number,
  options: ExtrusionOptions = {},
): Result<MeshAsset, AssetError> {
  if (!Number.isFinite(depth) || depth <= 0)
    return err(
      geometryError('depth', 'must be positive and finite', {
        operation: 'createExtrusionGeometry',
      }),
    );
  const shape = preparePolygon({ contour, holes: options.holes ?? [] }, 'createExtrusionGeometry');
  if (!shape.ok) return shape;

  const bevelRes = validateExtrusionBevel(depth, options);
  if (!bevelRes.ok) return bevelRes;
  const { bevel, segments } = bevelRes.value;

  const loops = shape.value;
  if (loops.flat().length * (bevel === 0 ? 2 : 2 * (segments + 1)) > 262144)
    return err(
      geometryError('mesh', 'at most 262144 ring vertices', {
        operation: 'createExtrusionGeometry',
      }),
    );

  let rings: PolygonRing[];
  if (bevel === 0) {
    rings = [
      makeExtrusionRing(loops, -depth / 2, depth),
      makeExtrusionRing(loops, depth / 2, depth),
    ];
  } else {
    const built = buildBeveledRings(loops, depth, bevelRes.value);
    if (!built.ok) return built;
    rings = built.value;
  }

  return polygonMesh(
    rings,
    true,
    options.creaseAngleRad === undefined ? {} : { creaseAngleRad: options.creaseAngleRad },
  );
}
