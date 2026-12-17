import { err, ok, type Result } from '@forgeax/engine-types';
import { maxOf, pushAll } from './arrays';
import { alphaCoverage, type BakeResult, type BakeSettings } from './bake';
import type { BakeMapKind } from './compute/job';
import { path } from './curve';
import { cos, sin } from './dmath';
import { invalidArgument, type ModelingError, modelingError } from './errors';
import { type Model, model } from './model';
import type { Point2 } from './primitives';
import { circle } from './recipes/common';
import { sel } from './selectors';
import type { SweepOptions } from './sweep';

/*
 * Standards facts as exact millimetre literals: [major diameter, pitch, tap drill].
 * Metric rows are ISO 261 coarse with tap drill = major - pitch. UNC/UNF rows are ASME B1.1
 * (major = 0.060 in + 0.013 in per number size, pitch = 25.4 mm / TPI, tap drill = major - 0.9743 P
 * for 75 % engagement). G/Rp rows are ISO 228-1 / ISO 7-1 parallel pipe threads, whose tap drill is
 * the minor diameter (major - 1.280654 P).
 */
const METRIC_COARSE = {
  'M1.6': [1.6, 0.35, 1.25],
  M2: [2, 0.4, 1.6],
  'M2.5': [2.5, 0.45, 2.05],
  M3: [3, 0.5, 2.5],
  'M3.5': [3.5, 0.6, 2.9],
  M4: [4, 0.7, 3.3],
  M5: [5, 0.8, 4.2],
  M6: [6, 1, 5],
  M8: [8, 1.25, 6.75],
  M10: [10, 1.5, 8.5],
  M12: [12, 1.75, 10.25],
  M14: [14, 2, 12],
  M16: [16, 2, 14],
  M18: [18, 2.5, 15.5],
  M20: [20, 2.5, 17.5],
  M22: [22, 2.5, 19.5],
  M24: [24, 3, 21],
  M27: [27, 3, 24],
  M30: [30, 3.5, 26.5],
  M33: [33, 3.5, 29.5],
  M36: [36, 4, 32],
  M39: [39, 4, 35],
  M42: [42, 4.5, 37.5],
  M45: [45, 4.5, 40.5],
  M48: [48, 5, 43],
  M52: [52, 5, 47],
  M56: [56, 5.5, 50.5],
  M60: [60, 5.5, 54.5],
  M64: [64, 6, 58],
} as const;
const UNC_ROWS = {
  '#2-56': [2.1844, 0.453571, 1.742],
  '#3-48': [2.5146, 0.529167, 1.999],
  '#4-40': [2.8448, 0.635, 2.226],
  '#5-40': [3.175, 0.635, 2.556],
  '#6-32': [3.5052, 0.79375, 2.732],
  '#8-32': [4.1656, 0.79375, 3.392],
  '#10-24': [4.826, 1.058333, 3.795],
  '#12-24': [5.4864, 1.058333, 4.455],
  '1/4-20': [6.35, 1.27, 5.113],
  '5/16-18': [7.9375, 1.411111, 6.563],
  '3/8-16': [9.525, 1.5875, 7.978],
  '7/16-14': [11.1125, 1.814286, 9.345],
  '1/2-13': [12.7, 1.953846, 10.796],
  '9/16-12': [14.2875, 2.116667, 12.225],
  '5/8-11': [15.875, 2.309091, 13.625],
  '3/4-10': [19.05, 2.54, 16.575],
  '7/8-9': [22.225, 2.822222, 19.475],
  '1-8': [25.4, 3.175, 22.307],
  '1-1/8-7': [28.575, 3.628571, 25.04],
  '1-1/4-7': [31.75, 3.628571, 28.215],
  '1-3/8-6': [34.925, 4.233333, 30.8],
  '1-1/2-6': [38.1, 4.233333, 33.975],
} as const;
const UNF_ROWS = {
  '#2-64': [2.1844, 0.396875, 1.798],
  '#3-56': [2.5146, 0.453571, 2.073],
  '#4-48': [2.8448, 0.529167, 2.329],
  '#5-44': [3.175, 0.577273, 2.613],
  '#6-40': [3.5052, 0.635, 2.887],
  '#8-36': [4.1656, 0.705556, 3.478],
  '#10-32': [4.826, 0.79375, 4.053],
  '#12-28': [5.4864, 0.907143, 4.603],
  '1/4-28': [6.35, 0.907143, 5.466],
  '5/16-24': [7.9375, 1.058333, 6.906],
  '3/8-24': [9.525, 1.058333, 8.494],
  '7/16-20': [11.1125, 1.27, 9.875],
  '1/2-20': [12.7, 1.27, 11.463],
  '9/16-18': [14.2875, 1.411111, 12.913],
  '5/8-18': [15.875, 1.411111, 14.5],
  '3/4-16': [19.05, 1.5875, 17.503],
  '7/8-14': [22.225, 1.814286, 20.457],
  '1-12': [25.4, 2.116667, 23.338],
  '1-1/8-12': [28.575, 2.116667, 26.513],
  '1-1/4-12': [31.75, 2.116667, 29.688],
  '1-3/8-12': [34.925, 2.116667, 32.863],
  '1-1/2-12': [38.1, 2.116667, 36.038],
} as const;
const PIPE_ROWS = {
  '1/16': [7.723, 0.907143, 6.561],
  '1/8': [9.728, 0.907143, 8.566],
  '1/4': [13.157, 1.336842, 11.445],
  '3/8': [16.662, 1.336842, 14.95],
  '1/2': [20.955, 1.814286, 18.632],
  '5/8': [22.911, 1.814286, 20.588],
  '3/4': [26.441, 1.814286, 24.118],
  '7/8': [30.201, 1.814286, 27.878],
  '1': [33.249, 2.309091, 30.292],
  '1-1/8': [37.897, 2.309091, 34.94],
  '1-1/4': [41.91, 2.309091, 38.953],
  '1-3/8': [44.323, 2.309091, 41.366],
  '1-1/2': [47.803, 2.309091, 44.846],
  '1-3/4': [53.746, 2.309091, 50.789],
  '2': [59.614, 2.309091, 56.657],
  '2-1/4': [65.71, 2.309091, 62.753],
  '2-1/2': [75.184, 2.309091, 72.227],
  '2-3/4': [81.534, 2.309091, 78.577],
  '3': [87.884, 2.309091, 84.927],
  '3-1/2': [100.33, 2.309091, 97.373],
  '4': [113.03, 2.309091, 110.073],
} as const;

type PipeSize = keyof typeof PIPE_ROWS;

export type ThreadFamily = 'metric' | 'unc' | 'unf' | 'g' | 'rp';

/** A catalogue key: `M8`, `1/4-20` (UNC), `1/4-28` (UNF), `#10-32`, `G1/8`, `Rp1/8`. */
export type ThreadDesignation =
  | keyof typeof METRIC_COARSE
  | keyof typeof UNC_ROWS
  | keyof typeof UNF_ROWS
  | `G${PipeSize}`
  | `Rp${PipeSize}`;

export interface ThreadSpec {
  readonly family: ThreadFamily;
  readonly designation: ThreadDesignation;
  /** Major diameter (meters). */
  readonly major: number;
  /** Pitch (meters). */
  readonly pitch: number;
  /** Tap drill diameter (meters): the bore a tapped hole starts from. */
  readonly tapDrill: number;
  /** Flank angle in degrees: 60 for metric and unified, 55 for G and Rp. */
  readonly flankAngle: 55 | 60;
}

type Row = readonly [number, number, number];

function spec(
  family: ThreadFamily,
  designation: ThreadDesignation,
  [major, pitch, tapDrill]: Row,
): ThreadSpec {
  return {
    family,
    designation,
    major: major / 1000,
    pitch: pitch / 1000,
    tapDrill: tapDrill / 1000,
    flankAngle: family === 'g' || family === 'rp' ? 55 : 60,
  };
}

function find(designation: string): ThreadSpec | undefined {
  const own = (table: Readonly<Record<string, Row>>, key: string): Row | undefined =>
    Object.hasOwn(table, key) ? table[key] : undefined;
  const metric = own(METRIC_COARSE, designation);
  if (metric !== undefined) return spec('metric', designation as ThreadDesignation, metric);
  const unc = own(UNC_ROWS, designation);
  if (unc !== undefined) return spec('unc', designation as ThreadDesignation, unc);
  const unf = own(UNF_ROWS, designation);
  if (unf !== undefined) return spec('unf', designation as ThreadDesignation, unf);
  for (const [prefix, family] of [
    ['Rp', 'rp'],
    ['G', 'g'],
  ] as const) {
    if (!designation.startsWith(prefix)) continue;
    const row = own(PIPE_ROWS, designation.slice(prefix.length));
    if (row !== undefined) return spec(family, designation as ThreadDesignation, row);
  }
  return undefined;
}

/** @internal The spec of a designation the type system already admits. */
export function specOf(designation: ThreadDesignation): ThreadSpec {
  return find(designation) as ThreadSpec;
}

export const threads = {
  /** The facts of one designation; an unknown one is `model-invalid-argument`. */
  lookup(designation: ThreadDesignation): Result<ThreadSpec, ModelingError> {
    const found = find(designation);
    if (found === undefined) {
      return invalidArgument(
        'thread is a catalogue designation',
        {
          option: 'thread',
          value: designation,
          expected: 'a ThreadDesignation, see threads.all()',
        },
        'use threads.all() to list the designations',
      );
    }
    return ok(found);
  },
  /** Every designation, metric first, then UNC, UNF, G and Rp, each in table order. */
  all(): readonly ThreadDesignation[] {
    return [
      ...(Object.keys(METRIC_COARSE) as ThreadDesignation[]),
      ...(Object.keys(UNC_ROWS) as ThreadDesignation[]),
      ...(Object.keys(UNF_ROWS) as ThreadDesignation[]),
      ...(Object.keys(PIPE_ROWS).map((k) => `G${k}`) as ThreadDesignation[]),
      ...(Object.keys(PIPE_ROWS).map((k) => `Rp${k}`) as ThreadDesignation[]),
    ];
  },
} as const;

export type ThreadGeometry = 'cosmetic' | 'modeled';

/** Axial clearance per flank between a modeled bolt ridge and its groove, as a fraction of the pitch. */
const CLEARANCE = 0.05;

/** Radius of the flat facet middles of a ring of `segments` vertices on `radius`. */
function apothem(radius: number, segments: number): number {
  return radius * cos(Math.PI / segments);
}

/**
 * Radii shared by a modeled hole and its bolt. The helix path runs on the tap-drill radius `bore`;
 * the bolt root stays inside the bore's facets and its crest inside the groove's, so ridge and
 * groove clear each other whatever the vertex phases of the two rings.
 */
export function threadRadii(spec: ThreadSpec, segments: number) {
  const bore = spec.tapDrill / 2;
  const major = spec.major / 2;
  return {
    bore,
    major,
    root: 0.99 * apothem(bore, segments),
    crest: 0.99 * apothem(major, segments),
  };
}

function profile(spec: ThreadSpec, segments: number, kind: 'groove' | 'ridge'): Point2[] {
  const { bore, major, root, crest } = threadRadii(spec, segments);
  const slope = sin((spec.flankAngle * Math.PI) / 360) / cos((spec.flankAngle * Math.PI) / 360);
  const flat = spec.pitch / 16;
  const sag = (r: number): number => r - apothem(r, segments);
  if (kind === 'groove') {
    const inner = bore - Math.max(0.15 * (major - bore), 2 * sag(bore));
    const wide = flat + (major - inner) * slope;
    return [
      [bore - inner, -wide],
      [bore - major, -flat],
      [bore - major, flat],
      [bore - inner, wide],
    ];
  }
  const inner = root - Math.max(0.1 * (crest - root), 3 * sag(root));
  const crown = flat + (major - crest) * slope - CLEARANCE * spec.pitch;
  const wide = crown + (crest - inner) * slope;
  return [
    [bore - inner, -wide],
    [bore - crest, -crown],
    [bore - crest, crown],
    [bore - inner, wide],
  ];
}

/** Axial half extent of the groove or ridge section about its helix center line. */
export function threadReach(spec: ThreadSpec, segments: number, kind: 'groove' | 'ridge'): number {
  return maxOf(profile(spec, segments, kind).map((p) => Math.abs(p[1])));
}

/**
 * Sweep options for the helical groove of a tapped hole or the ridge of a bolt, about the +Y axis
 * through the origin, right-handed, center line from `from` to `to`. Groove and ridge share the path
 * radius and the phase `2 pi y / pitch` from +Z toward +X, so a bolt whose axis lies on the hole's,
 * a whole number of pitches along, fits with the flank clearance. The section is constant and ends
 * abruptly.
 */
export function threadSweep(
  spec: ThreadSpec,
  kind: 'groove' | 'ridge',
  from: number,
  to: number,
  segments: number,
): SweepOptions {
  const turns = (to - from) / spec.pitch;
  const start = ((((360 * from) / spec.pitch) % 360) + 360) % 360;
  return {
    profile: profile(spec, segments, kind),
    path: path.helix({
      radius: threadRadii(spec, segments).bore,
      pitch: spec.pitch,
      turns,
      segments,
      center: [0, from, 0],
      startAngle: start,
    }),
    frame: 'up',
    up: [0, 1, 0],
  };
}

/**
 * Thin grille and vent holes as opacity or height recesses (C-401 rule): a hole in a plate
 * a few millimeters thick is not worth real through-geometry in the runtime mesh. The
 * runtime keeps one flat quad; the detail exists only at build time and is baked either as
 * an alpha-tested cutout (`'opacity'`, the hole is see-through; a dark backing stays real
 * geometry in the runtime scene) or as a shallow recess in the height map (`'recess'`, a
 * blind pocket). Parallax must never dig a see-through hole, so the opacity bake keeps the
 * height of the solid plate only.
 */
export interface ThinHoleOptions {
  /** Tile extent along x and y in meters; the tile spans [0, width] x [0, height]. */
  readonly width: number;
  readonly height: number;
  /** Hole diameter and center spacing along x (hex rows are spaced pitch x sqrt(3) / 2). */
  readonly diameter: number;
  readonly pitch: number;
  /** 'square' (default) or 'hex' (every other row shifted half a pitch). */
  readonly pattern?: 'square' | 'hex';
  /** Plate thickness along z; the plate top lies on z = 0, the base plane. */
  readonly thickness: number;
  /** 'opacity' (default): through-holes cut by alpha; 'recess': blind pockets in the height map. */
  readonly mode?: 'opacity' | 'recess';
  /** Recess depth in meters, at most `thickness` (default half the thickness); recess mode only. */
  readonly depth?: number;
  /** Sides of each hole polygon (default 16). */
  readonly segments?: number;
  /** Texture size, as `BakeSettings.resolution`. */
  readonly resolution: number | readonly [number, number];
  /** Alpha-test cutoff the opacity mips keep coverage for (default 0.5). */
  readonly cutoff?: number;
  /** Maps besides the ones the mode needs (default normal, ao). */
  readonly maps?: readonly BakeMapKind[];
}

export interface ThinHolePlan {
  /** The perforated plate (closed, top at z = 0, facing +z): the bake detail. */
  readonly detail: Model;
  /** One quad over [0, width] x [0, height] with uv0 over [0, 1]^2: the bake base. */
  readonly base: Model;
  /** Bake settings for `bakeMaps({ base, detail, ...settings })` or `bakeSources`. */
  readonly settings: BakeSettings & { readonly maps: readonly BakeMapKind[] };
  readonly mode: 'opacity' | 'recess';
  readonly width: number;
  readonly height: number;
  /** Hole outlines in the tile plane. */
  readonly holes: readonly (readonly Point2[])[];
  /** Exact hole area over tile area. */
  readonly openFraction: number;
  /** Alpha-test cutoff of the opacity map (opacity mode). */
  readonly cutoff: number;
}

export interface ThinHoleReport {
  readonly pass: boolean;
  readonly mode: 'opacity' | 'recess';
  /** Opacity: the solid share of the tile (alpha coverage). Recess: the hole share (floor texels). */
  readonly expected: number;
  /** Opacity: alpha-test coverage on each mip down to a 16-texel side. Recess: the floor share of mip 0. */
  readonly measured: readonly number[];
  readonly maxError: number;
  readonly tolerance: number;
}

const invalid = (message: string, detail: Record<string, unknown>): ModelingError =>
  modelingError('model-invalid-argument', message, detail);

function finite(
  name: string,
  value: number | undefined,
  positive = true,
): ModelingError | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && (!positive || value > 0))
    return undefined;
  return invalid(`${name} is a finite number greater than 0`, { [name]: value });
}

function layout(o: ThinHoleOptions, segments: number): Point2[][] | ModelingError {
  const radius = o.diameter / 2;
  const hex = o.pattern === 'hex';
  const step = hex ? (o.pitch * Math.sqrt(3)) / 2 : o.pitch;
  const holes: Point2[][] = [];
  for (let j = 0; ; j++) {
    const y = (j + 0.5) * step;
    if (y + radius > o.height) break;
    const shift = hex && j % 2 === 1 ? o.pitch / 2 : 0;
    for (let i = 0; ; i++) {
      const x = (i + 0.5) * o.pitch + shift;
      if (x + radius > o.width) break;
      if (y - radius < 0 || x - radius < 0) continue;
      holes.push(circle(radius, segments, [x, y]));
    }
  }
  if (holes.length === 0)
    return invalid('the tile fits at least one hole', {
      width: o.width,
      height: o.height,
      diameter: o.diameter,
    });
  return holes;
}

const ringArea = (ring: readonly Point2[]): number => {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i] as Point2;
    const q = ring[(i + 1) % ring.length] as Point2;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return Math.abs(a) / 2;
};

/**
 * Plan a thin-hole tile: the perforated detail plate, the flat base quad with tile uv0 and
 * the bake settings that follow the C-401 rule. Compose it with the ordinary bake:
 * `bakeMaps({ base, detail, ...settings })`, then judge the result with `thinHoleCheck`.
 */
export function thinHole(options: ThinHoleOptions): Result<ThinHolePlan, ModelingError> {
  const mode = options.mode ?? 'opacity';
  const segments = options.segments ?? 16;
  const cutoff = options.cutoff ?? 0.5;
  const bad =
    finite('width', options.width) ??
    finite('height', options.height) ??
    finite('diameter', options.diameter) ??
    finite('pitch', options.pitch) ??
    finite('thickness', options.thickness);
  if (bad !== undefined) return err(bad);
  if (options.diameter >= options.pitch)
    return err(
      invalid('holes are narrower than their pitch', {
        diameter: options.diameter,
        pitch: options.pitch,
      }),
    );
  if (!(Number.isInteger(segments) && segments >= 3))
    return err(invalid('segments is a whole count of at least 3', { segments }));
  if (mode !== 'opacity' && mode !== 'recess')
    return err(invalid("mode is 'opacity' or 'recess'", { mode }));
  if (options.pattern !== undefined && options.pattern !== 'square' && options.pattern !== 'hex')
    return err(invalid("pattern is 'square' or 'hex'", { pattern: options.pattern }));
  if (!(cutoff > 0 && cutoff < 1)) return err(invalid('cutoff is in (0, 1)', { cutoff }));
  const depth = options.depth ?? options.thickness / 2;
  if (mode === 'recess' && !(depth > 0 && depth <= options.thickness))
    return err(invalid('depth is in (0, thickness]', { depth, thickness: options.thickness }));
  const holes = layout(options, segments);
  if (!Array.isArray(holes)) return err(holes as ModelingError);
  const { width, height, thickness } = options;
  const outline: Point2[] = [
    [0, 0],
    [width, 0],
    [width, height],
    [0, height],
  ];
  const detail = model();
  if (mode === 'opacity') {
    detail.extrudePolygon({ points: outline, holes, depth: thickness, tag: 'plate' });
    detail.translate(sel.tag('plate'), [0, 0, -thickness]);
  } else {
    detail.extrudePolygon({ points: outline, holes, depth, tag: 'plate' });
    detail.translate(sel.tag('plate'), [0, 0, -depth]);
    if (depth < thickness) {
      detail.extrudePolygon({ points: outline, depth: thickness - depth, tag: 'floor' });
      detail.translate(sel.tag('floor'), [0, 0, -thickness]);
    }
  }
  const base = model();
  base.plane({ width, height, center: [width / 2, height / 2, 0] });
  const mesh = base.editMesh;
  for (const f of mesh.faces()) {
    for (const h of mesh.faceHalves(f)) {
      const [x, y] = mesh.position(mesh.hVert[h] as number);
      mesh.setCorner('uv0', h, [x / width, y / height]);
    }
  }
  for (const m of [detail, base]) if (m.poisoned !== undefined) return err(m.poisoned);
  const open = holes.reduce((sum, ring) => sum + ringArea(ring), 0) / (width * height);
  const relief = mode === 'opacity' ? thickness : depth;
  const maps = [
    ...new Set<BakeMapKind>([
      ...(options.maps ?? ['normal', 'ao']),
      'height',
      ...(mode === 'opacity' ? (['opacity'] as const) : []),
    ]),
  ];
  return ok({
    detail,
    base,
    settings: {
      maps,
      resolution: options.resolution,
      samples: 4,
      cage: { offset: thickness, maxRay: 3 * thickness },
      height: { range: [-relief, 0] },
      ...(mode === 'opacity' ? { opacity: { cutoff } } : {}),
    },
    mode,
    width,
    height,
    holes,
    openFraction: open,
    cutoff,
  });
}

/**
 * Judge a thin-hole bake against its plan. Opacity mode: the alpha-test coverage on every
 * mip down to a 16-texel side stays within `tolerance` (default 0.05, the V12 limit) of
 * the exact solid share, so the holes neither close nor widen with distance. Recess mode:
 * the share of mip-0 texels at the recess floor is within `tolerance` of the open share.
 * A missing map fails the check.
 */
export function thinHoleCheck(
  result: Pick<BakeResult, 'textures'>,
  plan: ThinHolePlan,
  tolerance = 0.05,
): ThinHoleReport {
  const opacity = plan.mode === 'opacity';
  const expected = opacity ? 1 - plan.openFraction : plan.openFraction;
  const texture = result.textures[opacity ? 'opacity' : 'height'];
  const measured: number[] = [];
  if (texture !== undefined) {
    if (opacity) pushAll(measured, alphaCoverage(texture, plan.cutoff));
    else {
      const { width, height } = texture.shape.extent as { width: number; height: number };
      let floor = 0;
      for (let i = 0; i < width * height; i++) if ((texture.data[i * 4] as number) < 128) floor++;
      measured.push(floor / (width * height));
    }
  }
  const maxError =
    measured.length === 0
      ? Number.POSITIVE_INFINITY
      : maxOf(measured.map((c) => Math.abs(c - expected)));
  return { pass: maxError <= tolerance, mode: plan.mode, expected, measured, maxError, tolerance };
}
