import { readFileSync } from 'node:fs';
import {
  initModelingKernelWasmSync,
  liveRustMeshCount,
  modelingKernelWasmUrl,
} from '@forgeax/modeling-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { faceArea, facesVolume, type Tuple3 } from '../geom';
import { checkInvariants, invariantChecksEnabled } from '../invariants';
import { type CornerChannelName, EDGE_SEAM, EDGE_SHARP, EditMesh } from '../mesh';
import { syncRustToTs, syncTsToRust } from '../mesh-store-rust';
import { type Model, model } from '../model';
import { sel } from '../selectors';

type Backend = 'rust' | 'ts';

/** Builds one session; `part` builds an operand session on the same backend. */
type Build = (m: Model, part: (build: (p: Model) => void) => Model) => void;

interface Case {
  readonly name: string;
  readonly build: Build;
  /**
   * Where the last operation of the case must run under `backend: 'rust'`: `'rust'` when its
   * arguments are inside the Rust operator's supported domain, `'ts'` when the routing
   * predicate in `model.ts` keeps it on the reference.
   */
  readonly runs: Backend;
  /** Corner channels the case writes; their values are compared, not only their presence. */
  readonly uv?: readonly CornerChannelName[];
  /** The expected outcome on both backends (default `'ok'`; `'any'` leaves it to the reference). */
  readonly outcome?: string;
}

interface Signature {
  readonly outcome: string;
  readonly statuses: readonly string[];
  readonly roles: Readonly<Record<string, number>>;
  readonly faces: number;
  readonly vertices: number;
  readonly edges: number;
  readonly boundaryEdges: number;
  readonly sharpEdges: number;
  readonly seamEdges: number;
  readonly faceSizes: Readonly<Record<string, number>>;
  readonly materials: Readonly<Record<string, number>>;
  readonly tags: Readonly<Record<string, number>>;
  readonly origins: Readonly<Record<string, number>>;
  readonly flags: Readonly<Record<string, number>>;
  readonly bounds: readonly number[];
  readonly area: number;
  readonly volume: number;
  readonly centroid: readonly number[];
  readonly channels: Readonly<Record<string, UvSummary>>;
  readonly triangles: number;
  readonly slots: readonly string[];
  readonly aabb: readonly number[];
  readonly lastBackend: Backend;
  /** Per material slot and corner channel: the faces that carry it on every corner, and its bounds. */
  readonly slotChannels: Readonly<Record<string, SlotChannel>>;
  /** Every face and every flagged edge by position: the mesh itself, whatever its element ids. */
  readonly shape: readonly Piece[];
}

interface SlotChannel {
  readonly faces: number;
  readonly covered: number;
  readonly bounds: readonly number[];
}

/** A face (its corners in loop order) or a flagged edge (its two ends), located by its points. */
interface Piece {
  readonly points: readonly (readonly number[])[];
  /** Material, label, role, flags and tags of a face; the flags of an edge. */
  readonly attributes: string;
  /** Corner values per channel, in the order of `points` (faces only). */
  readonly corners: Readonly<Record<string, readonly (readonly number[] | undefined)[]>>;
}

interface UvSummary {
  readonly corners: number;
  readonly bounds: readonly number[];
  readonly area: number;
  readonly sum: readonly number[];
}

function bump(record: Record<string, number>, key: string, by = 1): void {
  record[key] = (record[key] ?? 0) + by;
}

function uvSummary(mesh: EditMesh, name: CornerChannelName): UvSummary {
  const channel = mesh.channels.get(name);
  if (channel === undefined) return { corners: 0, bounds: [], area: 0, sum: [] };
  const lo = new Array<number>(channel.dim).fill(Infinity);
  const hi = new Array<number>(channel.dim).fill(-Infinity);
  const sum = new Array<number>(channel.dim).fill(0);
  let corners = 0;
  let area = 0;
  for (const f of mesh.faces()) {
    const loop: number[][] = [];
    for (const h of mesh.faceHalves(f)) {
      const value = mesh.corner(name, h);
      if (value === undefined) continue;
      corners++;
      const point = Array.from(value);
      loop.push(point);
      for (let k = 0; k < channel.dim; k++) {
        const x = point[k] ?? 0;
        lo[k] = Math.min(lo[k] ?? x, x);
        hi[k] = Math.max(hi[k] ?? x, x);
        sum[k] = (sum[k] ?? 0) + x;
      }
    }
    if (channel.dim >= 2 && loop.length >= 3) {
      let doubled = 0;
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i] as number[];
        const b = loop[(i + 1) % loop.length] as number[];
        doubled += (a[0] ?? 0) * (b[1] ?? 0) - (b[0] ?? 0) * (a[1] ?? 0);
      }
      area += Math.abs(doubled) / 2;
    }
  }
  return { corners, bounds: [...lo, ...hi], area, sum };
}

function signature(m: Model, lastBackend: Backend): Signature {
  const statuses = m.journal.map((entry) => `${entry.op}:${entry.status}`);
  const roles: Record<string, number> = {};
  for (const entry of m.journal) {
    for (const [role, count] of Object.entries(entry.roles)) {
      bump(roles, `${entry.opIndex}:${entry.op}:${role}`, count);
    }
  }
  const outcome = m.poisoned?.code ?? 'ok';
  const mesh = m.editMesh.compact().mesh;
  const shape: Piece[] = [];
  for (const f of mesh.faces()) {
    const halves = mesh.faceHalves(f);
    const tags = mesh.tagNames.filter((_, t) => mesh.hasTag(f, t)).sort();
    const corners: Record<string, (number[] | undefined)[]> = {};
    for (const name of mesh.channels.keys()) {
      corners[name] = halves.map((h) => {
        const value = mesh.corner(name, h);
        return value === undefined ? undefined : Array.from(value);
      });
    }
    shape.push({
      points: halves.map((h) => mesh.position(mesh.hVert[h] as number)),
      attributes: [
        mesh.materialNames[mesh.fMaterial[f] ?? 0],
        mesh.labelNames[mesh.fLabel[f] ?? 0],
        mesh.roleNames[mesh.fRole[f] ?? 0],
        mesh.fFlags[f],
        ...tags,
      ].join('|'),
      corners,
    });
  }
  const slotChannels: Record<string, { faces: number; covered: number; bounds: number[] }> = {};
  for (const [name, channel] of mesh.channels) {
    for (const f of mesh.faces()) {
      const key = `${mesh.materialNames[mesh.fMaterial[f] ?? 0]}/${name}`;
      slotChannels[key] ??= {
        faces: 0,
        covered: 0,
        bounds: [
          ...new Array<number>(channel.dim).fill(Infinity),
          ...new Array<number>(channel.dim).fill(-Infinity),
        ],
      };
      const entry = slotChannels[key];
      const values = mesh.faceHalves(f).map((h) => mesh.corner(name, h));
      entry.faces++;
      if (values.every((value) => value !== undefined)) entry.covered++;
      for (const value of values) {
        for (let k = 0; k < channel.dim && value !== undefined; k++) {
          entry.bounds[k] = Math.min(entry.bounds[k] ?? 0, value[k] ?? 0);
          entry.bounds[channel.dim + k] = Math.max(
            entry.bounds[channel.dim + k] ?? 0,
            value[k] ?? 0,
          );
        }
      }
    }
  }
  for (const e of mesh.edges()) {
    const flags = mesh.eFlags[e] ?? 0;
    if (flags === 0) continue;
    const ends = mesh.edgeVertices(e).map((v) => mesh.position(v));
    ends.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    shape.push({ points: ends, attributes: `edge|${flags}`, corners: {} });
  }
  const faceSizes: Record<string, number> = {};
  const materials: Record<string, number> = {};
  const tags: Record<string, number> = {};
  const origins: Record<string, number> = {};
  const flags: Record<string, number> = {};
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  const centroid = [0, 0, 0];
  let area = 0;
  for (const f of mesh.faces()) {
    bump(faceSizes, String(mesh.fLen[f]));
    bump(materials, mesh.materialNames[mesh.fMaterial[f] ?? 0] ?? '?');
    bump(
      origins,
      `${mesh.labelNames[mesh.fLabel[f] ?? 0] ?? '?'}/${mesh.roleNames[mesh.fRole[f] ?? 0] ?? '?'}`,
    );
    bump(flags, String(mesh.fFlags[f] ?? 0));
    for (let t = 0; t < mesh.tagNames.length; t++) {
      if (mesh.hasTag(f, t)) bump(tags, mesh.tagNames[t] ?? '?');
    }
    area += faceArea(mesh, f);
  }
  for (const v of mesh.vertices()) {
    const p = mesh.position(v);
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k] ?? 0, p[k] ?? 0);
      hi[k] = Math.max(hi[k] ?? 0, p[k] ?? 0);
      centroid[k] = (centroid[k] ?? 0) + (p[k] ?? 0);
    }
  }
  let boundaryEdges = 0;
  let sharpEdges = 0;
  let seamEdges = 0;
  for (const e of mesh.edges()) {
    if (mesh.isBoundaryEdge(e)) boundaryEdges++;
    if (((mesh.eFlags[e] ?? 0) & EDGE_SHARP) !== 0) sharpEdges++;
    if (((mesh.eFlags[e] ?? 0) & EDGE_SEAM) !== 0) seamEdges++;
  }
  const channels: Record<string, UvSummary> = {};
  for (const name of [...mesh.channels.keys()].sort()) channels[name] = uvSummary(mesh, name);
  let triangles = 0;
  let slots: string[] = [];
  let aabb: number[] = [];
  if (outcome === 'ok' && mesh.faceCount > 0) {
    const finished = m.finish({ key: 'parity' });
    if (finished.ok) {
      const asset = finished.value['mesh/parity'];
      triangles = (asset?.indices?.length ?? 0) / 3;
      slots = asset?.materialSlots.map((slot) => slot.slotName) ?? [];
      aabb = Array.from(asset?.aabb ?? []);
    } else {
      slots = [`finish:${finished.error.code}`];
    }
  }
  return {
    outcome,
    statuses,
    roles,
    faces: mesh.faceCount,
    vertices: mesh.vertexCount,
    edges: mesh.edgeCount,
    boundaryEdges,
    sharpEdges,
    seamEdges,
    faceSizes,
    materials,
    tags,
    origins,
    flags,
    bounds: mesh.vertexCount === 0 ? [] : [...lo, ...hi],
    area,
    volume: mesh.faceCount === 0 ? 0 : facesVolume(mesh, mesh.faces()),
    centroid: mesh.vertexCount === 0 ? [] : centroid.map((x) => x / mesh.vertexCount),
    channels,
    triangles,
    slots,
    aabb,
    lastBackend,
    slotChannels,
    shape,
  };
}

function run(backend: Backend, build: Build): Signature {
  const owned: Model[] = [];
  const session = (): Model => {
    const m = model({ backend });
    owned.push(m);
    return m;
  };
  const m = session();
  build(m, (inner) => {
    const p = session();
    inner(p);
    return p;
  });
  const lastBackend = m.store.backend;
  const result = signature(m, lastBackend);
  for (const s of owned) s.dispose();
  return result;
}

const GEOMETRY_TOLERANCE = 1e-9;
const UV_TOLERANCE = 1e-5;
/** Largest difference of a coordinate, in meters, of the same point on both kernels. */
const POSITION_TOLERANCE = 1e-12;
const CELL = 1e-3;

function centre(piece: Piece): number[] {
  const sum = [0, 0, 0];
  for (const point of piece.points)
    for (let k = 0; k < 3; k++) sum[k] = (sum[k] ?? 0) + (point[k] ?? 0);
  return sum.map((x) => x / piece.points.length);
}

function close(
  a: readonly number[] | undefined,
  b: readonly number[] | undefined,
  tolerance: number,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.length === b.length &&
    a.every((x, i) => Object.is(x, b[i]) || Math.abs(x - (b[i] ?? Number.NaN)) <= tolerance)
  );
}

/** Whether `b`, read from corner `shift`, is the piece `a`. */
function samePiece(a: Piece, b: Piece, shift: number, uv: readonly string[]): boolean {
  const n = a.points.length;
  for (let i = 0; i < n; i++) {
    const j = (i + shift) % n;
    if (!close(a.points[i], b.points[j], POSITION_TOLERANCE)) return false;
    for (const [name, values] of Object.entries(a.corners)) {
      const other = b.corners[name]?.[j];
      const value = values[i];
      if ((value === undefined) !== (other === undefined)) return false;
      if (uv.includes(name) && !close(value, other, UV_TOLERANCE)) return false;
    }
  }
  return true;
}

/**
 * The reference pieces the Rust mesh lacks and the Rust pieces the reference lacks, matched
 * one to one by position, attributes and (for channels in `uv`) corner values.
 */
function unmatched(
  rust: readonly Piece[],
  ts: readonly Piece[],
  uv: readonly CornerChannelName[],
): string[] {
  const cell = (x: number) => Math.floor(x / CELL);
  const grid = new Map<string, number[]>();
  for (const [index, piece] of rust.entries()) {
    const key = centre(piece).map(cell).join(',');
    const list = grid.get(key);
    if (list === undefined) grid.set(key, [index]);
    else list.push(index);
  }
  const taken = new Set<number>();
  const missing: Piece[] = [];
  for (const piece of ts) {
    const [cx, cy, cz] = centre(piece).map(cell) as [number, number, number];
    let found = -1;
    for (let dx = -1; dx <= 1 && found < 0; dx++) {
      for (let dy = -1; dy <= 1 && found < 0; dy++) {
        for (let dz = -1; dz <= 1 && found < 0; dz++) {
          for (const index of grid.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) {
            const other = rust[index] as Piece;
            if (
              taken.has(index) ||
              other.attributes !== piece.attributes ||
              other.points.length !== piece.points.length ||
              Object.keys(other.corners).join() !== Object.keys(piece.corners).join()
            ) {
              continue;
            }
            const shifts = piece.attributes.startsWith('edge|') ? 1 : piece.points.length;
            for (let shift = 0; shift < shifts && found < 0; shift++) {
              if (samePiece(piece, other, shift, uv)) found = index;
            }
            if (found >= 0) break;
          }
        }
      }
    }
    if (found < 0) missing.push(piece);
    else taken.add(found);
  }
  const extra = rust.filter((_, index) => !taken.has(index));
  const show = (piece: Piece) =>
    `[${piece.attributes}] ${piece.points.map((point) => `(${point.join(', ')})`).join(' ')}`;
  const out: string[] = [];
  if (missing.length > 0) {
    out.push(
      `${missing.length} reference piece(s) missing on rust, first ${show(missing[0] as Piece)}`,
    );
  }
  if (extra.length > 0) {
    out.push(
      `${extra.length} rust piece(s) not in the reference, first ${show(extra[0] as Piece)}`,
    );
  }
  return out;
}

function differs(actual: number, expected: number, tolerance: number): boolean {
  return !(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)));
}

/** Every way the Rust result departs from the reference, as `what: rust X, ts Y` lines. */
function divergences(
  rust: Signature,
  ts: Signature,
  uv: readonly CornerChannelName[],
): readonly string[] {
  const out: string[] = [];
  const same = (what: string, actual: unknown, expected: unknown): void => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) out.push(`${what}: rust ${a}, ts ${e}`);
  };
  const near = (
    what: string,
    actual: readonly number[],
    expected: readonly number[],
    tolerance: number,
  ): void => {
    const off =
      actual.length !== expected.length ||
      expected.some((x, i) => differs(actual[i] ?? Number.NaN, x, tolerance));
    if (off) same(what, actual, expected);
  };
  const sorted = (record: Readonly<Record<string, unknown>>) =>
    Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  same('outcome', rust.outcome, ts.outcome);
  same('journal statuses', rust.statuses, ts.statuses);
  same('faces', rust.faces, ts.faces);
  same('vertices', rust.vertices, ts.vertices);
  same('edges', rust.edges, ts.edges);
  same('boundary edges', rust.boundaryEdges, ts.boundaryEdges);
  same('sharp edges', rust.sharpEdges, ts.sharpEdges);
  same('seam edges', rust.seamEdges, ts.seamEdges);
  same('faces per corner count', sorted(rust.faceSizes), sorted(ts.faceSizes));
  same('exported triangles', rust.triangles, ts.triangles);
  same('faces per material slot', sorted(rust.materials), sorted(ts.materials));
  same('exported material slots', rust.slots, ts.slots);
  same('faces per tag', sorted(rust.tags), sorted(ts.tags));
  same('faces per label/role', sorted(rust.origins), sorted(ts.origins));
  same('faces per flag word', sorted(rust.flags), sorted(ts.flags));
  near('bounds', rust.bounds, ts.bounds, GEOMETRY_TOLERANCE);
  near('exported aabb', rust.aabb, ts.aabb, 1e-5);
  near('vertex centroid', rust.centroid, ts.centroid, GEOMETRY_TOLERANCE);
  near('area', [rust.area], [ts.area], GEOMETRY_TOLERANCE);
  near('volume', [rust.volume], [ts.volume], GEOMETRY_TOLERANCE);
  same('corner channels', Object.keys(rust.channels), Object.keys(ts.channels));
  for (const [name, expected] of Object.entries(ts.channels)) {
    const actual = rust.channels[name];
    if (actual === undefined) continue;
    same(`${name} corners set`, actual.corners, expected.corners);
    if (!(uv as readonly string[]).includes(name)) continue;
    near(`${name} bounds`, actual.bounds, expected.bounds, UV_TOLERANCE);
    near(`${name} sum`, actual.sum, expected.sum, UV_TOLERANCE);
    near(`${name} area`, [actual.area], [expected.area], UV_TOLERANCE);
  }
  same('slots with corner channels', Object.keys(rust.slotChannels), Object.keys(ts.slotChannels));
  for (const [key, expected] of Object.entries(ts.slotChannels)) {
    const actual = rust.slotChannels[key];
    if (actual === undefined) continue;
    same(
      `${key} faces covered`,
      [actual.covered, actual.faces],
      [expected.covered, expected.faces],
    );
    if ((uv as readonly string[]).includes(key.slice(key.lastIndexOf('/') + 1))) {
      near(`${key} bounds`, actual.bounds, expected.bounds, UV_TOLERANCE);
    }
  }
  same('reported role counts', sorted(rust.roles), sorted(ts.roles));
  out.push(...unmatched(rust.shape, ts.shape, uv));
  return out;
}

const unitBox: Build = (m) => {
  m.box({ size: [1, 1, 1] });
};
const slab = (m: Model): void => {
  m.box({ size: [5.2, 0.75, 5.6], center: [0, 0.375, 0], label: 'slab', material: 'Stone' });
};
const openBox = (m: Model): void => {
  m.box({ size: [2, 1, 1], segments: [2, 1, 1] });
  m.delete(sel.facing('+y'));
};
const lProfile: readonly (readonly [number, number])[] = [
  [0, 0],
  [1, 0],
  [1, 0.4],
  [0.4, 0.4],
  [0.4, 1],
  [0, 1],
];

function c(name: string, runs: Backend, build: Build, extra: Partial<Case> = {}): Case {
  return { name, runs, build, ...extra };
}

const PRIMITIVES: readonly Case[] = [
  c('box unit', 'rust', unitBox),
  c('box segmented centred labelled', 'rust', (m) => {
    m.box({
      size: [2, 1, 3],
      segments: [2, 1, 3],
      center: [1, 2, 3],
      label: 'b',
      material: 'M',
      tag: 't',
    });
  }),
  c(
    'box NaN size',
    'rust',
    (m) => {
      m.box({ size: [1, Number.NaN, 1] });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'box zero size',
    'rust',
    (m) => {
      m.box({ size: [1, 0, 1] });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'box fractional segments',
    'rust',
    (m) => {
      m.box({ size: [1, 1, 1], segments: [1.5, 1, 1] });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('plane', 'rust', (m) => {
    m.plane({ width: 2, height: 3, label: 'p' });
  }),
  c('plane segmented', 'rust', (m) => {
    m.plane({ width: 2, height: 3, widthSegments: 3, heightSegments: 2, center: [1, 0, 1] });
  }),
  c(
    'plane negative width',
    'rust',
    (m) => {
      m.plane({ width: -1, height: 1 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('cylinder', 'rust', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 2, radialSegments: 12, label: 'c' });
  }),
  c('cylinder frustum segmented', 'rust', (m) => {
    m.cylinder({
      radiusTop: 0.2,
      radiusBottom: 0.6,
      height: 1,
      radialSegments: 8,
      heightSegments: 3,
      center: [0, 1, 0],
      material: 'Pipe',
    });
  }),
  c('cylinder open ended', 'rust', (m) => {
    m.cylinder({
      radiusTop: 0.5,
      radiusBottom: 0.5,
      height: 1,
      radialSegments: 6,
      openEnded: true,
    });
  }),
  c('cylinder pointed top', 'rust', (m) => {
    m.cylinder({ radiusTop: 0, radiusBottom: 0.5, height: 1, radialSegments: 8 });
  }),
  c(
    'cylinder two radial segments',
    'rust',
    (m) => {
      m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 2 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'cylinder fractional radial segments',
    'rust',
    (m) => {
      m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 6.5 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('cylinder metric uv stays on ts', 'ts', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8, uv: 'metric' });
  }),
  c('cylinder by tolerance stays on ts', 'ts', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, tolerance: 0.01 });
  }),
  c('sphere', 'ts', (m) => {
    m.sphere({ radius: 0.5, widthSegments: 12, heightSegments: 8, label: 's' });
  }),
  c('sphere coarse offset', 'ts', (m) => {
    m.sphere({ radius: 2, widthSegments: 3, heightSegments: 2, center: [1, 1, 1] });
  }),
  c(
    'sphere zero radius',
    'ts',
    (m) => {
      m.sphere({ radius: 0, widthSegments: 8, heightSegments: 4 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'sphere fractional segments',
    'ts',
    (m) => {
      m.sphere({ radius: 1, widthSegments: 8.5, heightSegments: 4 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'sphere infinite radius',
    'ts',
    (m) => {
      m.sphere({ radius: Number.POSITIVE_INFINITY, widthSegments: 8, heightSegments: 4 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('torus', 'ts', (m) => {
    m.torus({ radius: 1, tube: 0.25, radialSegments: 8, tubularSegments: 16, label: 't' });
  }),
  c('torus partial angle', 'ts', (m) => {
    m.torus({ radius: 1, tube: 0.25, radialSegments: 6, tubularSegments: 8, angle: 180 });
  }),
  c(
    'torus tube wider than radius',
    'ts',
    (m) => {
      m.torus({ radius: 0.2, tube: 0.5, radialSegments: 6, tubularSegments: 8 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('revolve open profile', 'ts', (m) => {
    m.revolve({
      points: [
        [0.5, 0],
        [0.7, 0.5],
        [0.4, 1],
      ],
      segments: 12,
      label: 'r',
    });
  }),
  c('revolve profile on the axis', 'ts', (m) => {
    m.revolve({
      points: [
        [0, 0],
        [0.5, 0],
        [0.5, 1],
        [0, 1],
      ],
      segments: 8,
      material: 'Lathe',
    });
  }),
  c('revolve closed profile', 'ts', (m) => {
    m.revolve({
      points: [
        [0.5, 0],
        [0.8, 0],
        [0.8, 0.3],
        [0.5, 0.3],
        [0.5, 0],
      ],
      segments: 10,
    });
  }),
  c('revolve partial angle', 'ts', (m) => {
    m.revolve({
      points: [
        [0.5, 0],
        [0.5, 1],
      ],
      segments: 6,
      angle: 90,
    });
  }),
  c('revolve metric uv stays on ts', 'ts', (m) => {
    m.revolve({
      points: [
        [0.5, 0],
        [0.5, 1],
      ],
      segments: 8,
      uv: 'metric',
    });
  }),
  c(
    'revolve fractional segments',
    'ts',
    (m) => {
      m.revolve({
        points: [
          [0.5, 0],
          [0.5, 1],
        ],
        segments: 7.5,
      });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'revolve single point',
    'ts',
    (m) => {
      m.revolve({ points: [[0.5, 0]], segments: 8 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'sweep straight',
    'ts',
    (m) => {
      m.sweep({
        profile: [
          [-0.1, -0.1],
          [0.1, -0.1],
          [0.1, 0.1],
          [-0.1, 0.1],
        ],
        path: [
          [0, 0, 0],
          [0, 0, 2],
        ],
        label: 'rail',
      });
    },
    { uv: ['uv0'] },
  ),
  c(
    'sweep bent polyline',
    'ts',
    (m) => {
      m.sweep({
        profile: lProfile.map(([x, y]) => [x * 0.2, y * 0.2] as const),
        path: [
          [0, 0, 0],
          [0, 0, 1],
          [1, 0, 1],
          [1, 1, 1],
        ],
        material: 'Rail',
      });
    },
    { uv: ['uv0'] },
  ),
  c(
    'sweep without caps',
    'ts',
    (m) => {
      m.sweep({
        profile: [
          [0, 0],
          [0.2, 0],
          [0.1, 0.2],
        ],
        path: [
          [0, 0, 0],
          [1, 0, 0],
          [2, 1, 0],
        ],
        caps: false,
        sharpAngle: 20,
      });
    },
    { uv: ['uv0'] },
  ),
  c(
    'sweep clockwise profile',
    'ts',
    (m) => {
      m.sweep({
        profile: [
          [-0.1, 0.1],
          [0.1, 0.1],
          [0.1, -0.1],
          [-0.1, -0.1],
        ],
        path: [
          [0, 0, 0],
          [0, 1, 0],
        ],
        up: [1, 0, 0],
      });
    },
    { uv: ['uv0'] },
  ),
  ...(
    [
      [[1, 0, 0], undefined],
      [[-1, 0, 0], undefined],
      [[0, 1, 0], undefined],
      [[0, -1, 0], undefined],
      [[0, 0, -1], undefined],
      [[0.3, 1, 0.2], undefined],
      [
        [1, 1, 1],
        [0, 0, 1],
      ],
      [[0, 0.001, 1], undefined],
      [
        [2, 0, 0],
        [1, 0, 0],
      ],
      [
        [0.2, -0.7, 0.4],
        [0.3, 0.1, -1],
      ],
    ] as readonly (readonly [Tuple3, Tuple3 | undefined])[]
  ).map(([to, up]) =>
    c(
      `sweep towards ${to.join(' ')}${up === undefined ? '' : ` up ${up.join(' ')}`}`,
      'rust',
      (m) => {
        m.sweep({
          profile: lProfile.map(([x, y]) => [x * 0.3, y * 0.2] as const),
          path: [
            [0.1, 0.2, 0.3],
            [0.1 + to[0], 0.2 + to[1], 0.3 + to[2]],
          ],
          ...(up === undefined ? {} : { up }),
          label: 'bar',
        });
      },
      { uv: ['uv0'], outcome: 'any' },
    ),
  ),
  c(
    'sweep repeated path point',
    'ts',
    (m) => {
      m.sweep({
        profile: [
          [0, 0],
          [0.2, 0],
          [0.1, 0.2],
        ],
        path: [
          [0, 0, 0],
          [0, 0, 0],
        ],
      });
    },
    { outcome: 'model-degenerate' },
  ),
  c('sweep twisted stays on ts', 'ts', (m) => {
    m.sweep({
      profile: [
        [-0.1, -0.1],
        [0.1, -0.1],
        [0.1, 0.1],
        [-0.1, 0.1],
      ],
      path: [
        [0, 0, 0],
        [0, 0, 2],
      ],
      twist: 45,
      segments: 4,
    });
  }),
];

const REGION: readonly Case[] = [
  c('extrude one face', 'rust', (m) => {
    unitBox(m, () => m);
    m.extrude(sel.facing('+y'), { distance: 0.5, region: 'merged', label: 'up' });
  }),
  c('extrude two adjacent faces merged', 'rust', (m) => {
    m.box({ size: [2, 1, 1], segments: [2, 1, 1] });
    m.extrude(sel.facing('+y'), { distance: 0.3, region: 'merged', label: 'up' });
  }),
  c('extrude two adjacent faces per face', 'rust', (m) => {
    m.box({ size: [2, 1, 1], segments: [2, 1, 1] });
    m.extrude(sel.facing('+y'), { distance: 0.3, region: 'perFace', label: 'up' });
  }),
  c('extrude around a corner', 'rust', (m) => {
    unitBox(m, () => m);
    m.extrude(sel.facing('+y').or(sel.facing('+x')), {
      distance: 0.2,
      region: 'merged',
      label: 'up',
    });
  }),
  c('extrude inward', 'rust', (m) => {
    unitBox(m, () => m);
    m.extrude(sel.facing('+y'), { distance: -0.3, region: 'merged' });
  }),
  c('extrude on an open mesh', 'rust', (m) => {
    openBox(m);
    m.extrude(sel.facing('+x'), { distance: 0.4, region: 'merged', label: 'side' });
  }),
  c('extrude a plane', 'rust', (m) => {
    m.plane({ width: 1, height: 1, widthSegments: 2 });
    m.extrude(sel.all(), { distance: 0.2, region: 'merged', label: 'slab' });
  }),
  c(
    'extrude zero distance',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.extrude(sel.facing('+y'), { distance: 0, region: 'merged' });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'extrude empty selection',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.extrude(sel.tag('missing'), { distance: 0.5, region: 'merged' });
    },
    { outcome: 'model-selection-empty' },
  ),
  c('inset one face', 'rust', (m) => {
    unitBox(m, () => m);
    m.inset(sel.facing('+y'), { thickness: 0.2, region: 'merged', label: 'in' });
  }),
  c('inset merged strip', 'rust', (m) => {
    m.box({ size: [3, 1, 1], segments: [3, 1, 1] });
    m.inset(sel.facing('+y'), { thickness: 0.1, region: 'merged', label: 'in' });
  }),
  c('inset per face', 'rust', (m) => {
    m.box({ size: [3, 1, 1], segments: [3, 1, 1] });
    m.inset(sel.facing('+y'), { thickness: 0.1, region: 'perFace', label: 'in' });
  }),
  c('inset every face of a box', 'rust', (m) => {
    unitBox(m, () => m);
    m.inset(sel.all(), { thickness: 0.1, region: 'perFace', label: 'in' });
  }),
  c('inset an open mesh rim', 'rust', (m) => {
    openBox(m);
    m.inset(sel.facing('+x'), { thickness: 0.1, region: 'merged', label: 'in' });
  }),
  c(
    'inset too thick',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.inset(sel.facing('+y'), { thickness: 0.7, region: 'merged' });
    },
    { outcome: 'model-degenerate' },
  ),
  c(
    'inset negative thickness',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.inset(sel.facing('+y'), { thickness: -0.1, region: 'merged' });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('offset one face', 'rust', (m) => {
    unitBox(m, () => m);
    m.offset(sel.facing('+y'), { distance: 0.3, region: 'merged', label: 'off' });
  }),
  c('offset around a corner', 'rust', (m) => {
    unitBox(m, () => m);
    m.offset(sel.facing('+y').or(sel.facing('+x')), {
      distance: 0.2,
      region: 'merged',
      label: 'off',
    });
  }),
  c('offset a cylinder side', 'rust', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8, label: 'c' });
    m.offset(sel.createdBy('c', 'side'), { distance: 0.1, region: 'merged', label: 'off' });
  }),
  c('offset per face', 'rust', (m) => {
    m.box({ size: [2, 1, 1], segments: [2, 1, 1] });
    m.offset(sel.facing('+y'), { distance: 0.2, region: 'perFace', label: 'off' });
  }),
  c('offset inward', 'rust', (m) => {
    unitBox(m, () => m);
    m.offset(sel.facing('+y'), { distance: -0.2, region: 'merged' });
  }),
];

const BEVEL: readonly Case[] = [
  ...[1, 2, 3, 4].flatMap((segments) => [
    c(`bevel every box edge, ${segments} segments`, 'rust', (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.all(), { width: 0.05, segments, label: 'round' });
    }),
    c(`bevel the four y edges of a box, ${segments} segments`, 'rust', (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.parallel('y', 5), { width: 0.05, segments, label: 'round' });
    }),
    c(`bevel the top rim of a box, ${segments} segments`, 'rust', (m) => {
      unitBox(m, () => m);
      m.bevel(sel.facing('+y').boundary(), { width: 0.08, segments, label: 'rim' });
    }),
    c(`bevel plinth: y edges then the top rim, ${segments} segments`, 'rust', (m) => {
      slab(m);
      m.bevel(sel.edges.parallel('y', 5), { width: 0.045, segments, label: 'arris' });
      m.bevel(sel.facing('+y').boundary(), { width: 0.03, segments, label: 'rim' });
    }),
  ]),
  c('bevel one edge', 'rust', (m) => {
    unitBox(m, () => m);
    m.bevel(sel.facing('+x').boundary().and(sel.facing('+z').boundary()), {
      width: 0.1,
      segments: 2,
      label: 'one',
    });
  }),
  c('bevel two edges meeting at a corner', 'rust', (m) => {
    unitBox(m, () => m);
    m.bevel(
      sel
        .facing('+x')
        .boundary()
        .and(sel.facing('+y').or(sel.facing('+z')).boundary()),
      {
        width: 0.1,
        segments: 2,
        label: 'two',
      },
    );
  }),
  c('bevel x and z edges of a slab', 'rust', (m) => {
    slab(m);
    m.bevel(sel.edges.parallel('x', 5).or(sel.edges.parallel('z', 5)), {
      width: 0.05,
      segments: 2,
    });
  }),
  c('bevel the y edges of an open box', 'rust', (m) => {
    unitBox(m, () => m);
    m.delete(sel.facing('+y'));
    m.bevel(sel.edges.parallel('y', 5), { width: 0.1, segments: 2, label: 'post' });
  }),
  c('bevel the floor rim of an open box', 'rust', (m) => {
    unitBox(m, () => m);
    m.delete(sel.facing('+y'));
    m.bevel(sel.facing('-y').boundary(), { width: 0.1, segments: 3, label: 'keel' });
  }),
  c('bevel sharp edges', 'rust', (m) => {
    unitBox(m, () => m);
    m.markSharp(sel.edges.parallel('y', 5));
    m.bevel(sel.edges.parallel('y', 5), { width: 0.1, segments: 1 });
    m.bevel(sel.facing('+y').boundary(), { width: 0.05, segments: 2 });
  }),
  c('bevel a tagged box keeps shared tags', 'rust', (m) => {
    m.box({ size: [1, 1, 1], tag: 'skin', label: 'body' });
    m.tag(sel.facing('+y'), 'roof');
    m.bevel(sel.edges.all(), { width: 0.05, segments: 2, tag: 'soft' });
  }),
  c('bevel a wedge with unequal dihedral angles', 'rust', (m) => {
    m.box({ size: [2, 1, 1] });
    m.tag(sel.facing('+x'), 'nose');
    m.tag(sel.facing('+y'), 'roof');
    m.translate(sel.tag('nose'), [0.6, 0.3, 0]);
    m.scale(sel.tag('roof'), [0.7, 1, 0.8], [0, 0.5, 0]);
    m.bevel(sel.edges.all(), { width: 0.06, segments: 3 });
  }),
  c('bevel every edge of a cylinder', 'rust', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8 });
    m.bevel(sel.edges.dihedral('>', 60), { width: 0.05, segments: 2 });
  }),
  c(
    'bevel a mixed material edge without a slot',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.assign(sel.facing('+y'), 'Lid');
      m.bevel(sel.facing('+y').boundary(), { width: 0.05, segments: 1 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('bevel a mixed material edge into a slot', 'rust', (m) => {
    unitBox(m, () => m);
    m.assign(sel.facing('+y'), 'Lid');
    m.bevel(sel.facing('+y').boundary(), { width: 0.05, segments: 2, material: 'Trim' });
  }),
  c(
    'bevel more than 64 segments',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.all(), { width: 0.05, segments: 65 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('bevel next to a touching part stays on ts', 'ts', (m, part) => {
    unitBox(m, () => m);
    m.append(
      part((p) => {
        p.box({ size: [0.5, 0.5, 0.5], center: [0, 0.75, 0] });
      }),
    );
    m.bevel(sel.edges.parallel('y', 5).and(sel.facing('-y').boundary().not()), {
      width: 0.05,
      segments: 2,
    });
  }),
  c('bevel a concave corner stays on ts', 'ts', (m) => {
    m.box({ size: [2, 1, 2], segments: [2, 1, 2] });
    m.extrude(sel.near([0.5, 0.5, 0.5]), { distance: 0.5, region: 'merged', label: 'step' });
    m.bevel(sel.createdBy('step', 'side').boundary(), { width: 0.05, segments: 2 });
  }),
  c('bevel a segmented box along y', 'ts', (m) => {
    m.box({ size: [1, 2, 1], segments: [1, 3, 1] });
    m.bevel(sel.edges.parallel('y', 5), { width: 0.1, segments: 2, label: 'post' });
  }),
  c('bevel with tag and material', 'rust', (m) => {
    m.box({ size: [1, 1, 1], material: 'Body' });
    m.bevel(sel.edges.parallel('y', 5), {
      width: 0.1,
      segments: 2,
      label: 'trim',
      tag: 'trim',
      material: 'Trim',
    });
  }),
  c('bevel a cylinder cap rim', 'rust', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 12, label: 'c' });
    m.bevel(sel.createdBy('c', 'top').boundary(), { width: 0.05, segments: 2, label: 'rim' });
  }),
  c('bevel an extruded boss rim', 'rust', (m) => {
    unitBox(m, () => m);
    m.inset(sel.facing('+y'), { thickness: 0.2, region: 'merged', label: 'in' });
    m.extrude(sel.createdBy('in', 'inner'), { distance: 0.3, region: 'merged', label: 'boss' });
    m.bevel(sel.createdBy('boss', 'top').boundary(), { width: 0.04, segments: 2, label: 'rim' });
  }),
  c('bevel interior edges of an open mesh', 'ts', (m) => {
    openBox(m);
    m.bevel(sel.facing('-y').boundary(), { width: 0.1, segments: 2, label: 'keel' });
  }),
  c('bevel clamped by a short edge', 'ts', (m) => {
    m.box({ size: [1, 0.1, 1] });
    m.bevel(sel.edges.parallel('x', 5), { width: 0.2, segments: 2 });
  }),
  c('bevel after uv projection', 'ts', (m) => {
    unitBox(m, () => m);
    m.uv.project({ mode: 'box', scale: 1 });
    m.bevel(sel.edges.parallel('y', 5), { width: 0.1, segments: 2 });
  }),
  c(
    'bevel a boundary edge',
    'rust',
    (m) => {
      openBox(m);
      m.bevel(sel.edges.all(), { width: 0.05, segments: 1 });
    },
    { outcome: 'model-precondition' },
  ),
  c(
    'bevel zero width',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.all(), { width: 0, segments: 1 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'bevel zero segments',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.all(), { width: 0.1, segments: 0 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'bevel empty selection',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.bevel(sel.tag('missing').boundary(), { width: 0.1, segments: 1 });
    },
    { outcome: 'model-selection-empty' },
  ),
  c('bevel per-edge widths stays on ts', 'ts', (m) => {
    unitBox(m, () => m);
    m.bevel(sel.edges.all(), {
      width: [{ edges: sel.edges.parallel('y', 5), width: 0.1 }],
      segments: 2,
    });
  }),
];

const ASSEMBLY: readonly Case[] = [
  c('append a box', 'rust', (m, part) => {
    unitBox(m, () => m);
    m.append(
      part((p) => {
        p.box({ size: [0.5, 0.5, 0.5], material: 'Part', label: 'inner', tag: 'kit' });
      }),
      { translate: [2, 0, 0] },
    );
  }),
  c('append with label and tag', 'rust', (m, part) => {
    m.box({ size: [1, 1, 1], material: 'Body', label: 'body' });
    m.append(
      part((p) => {
        p.box({ size: [0.5, 0.5, 0.5], material: 'Part', label: 'inner' });
        p.tag(sel.facing('+y'), 'lid');
      }),
      { translate: [0, 2, 0], label: 'kit', tag: 'kit' },
    );
  }),
  c('append into an empty session', 'rust', (m, part) => {
    m.append(
      part((p) => {
        p.cylinder({ radiusTop: 0.2, radiusBottom: 0.2, height: 1, radialSegments: 8 });
      }),
    );
  }),
  c('append a transformed bevelled part twice', 'rust', (m, part) => {
    const post = part((p) => {
      p.box({ size: [0.2, 1, 0.2], material: 'Post' });
      p.bevel(sel.edges.parallel('y', 5), { width: 0.03, segments: 2 });
      p.rotate(sel.all(), 'y', 30);
      p.scale(sel.all(), [1, 1.5, 1]);
    });
    slab(m);
    m.append(post, { translate: [1, 1.5, 1] });
    m.append(post, { translate: [-1, 1.5, -1], label: 'post', tag: 'posts' });
  }),
  c('append a part with uvs', 'rust', (m, part) => {
    unitBox(m, () => m);
    m.append(
      part((p) => {
        p.box({ size: [1, 1, 1] });
        p.uv.project({ mode: 'box', scale: 1 });
      }),
      { translate: [3, 0, 0] },
    );
  }),
  c(
    'append an empty session',
    'rust',
    (m, part) => {
      m.append(part(() => {}));
    },
    { outcome: 'model-op-no-effect' },
  ),
  c(
    'append an empty session into a box',
    'rust',
    (m, part) => {
      unitBox(m, () => m);
      m.append(part(() => {}));
    },
    { outcome: 'model-op-no-effect' },
  ),
  c(
    'append itself',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.append(m);
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'append a poisoned session',
    'rust',
    (m, part) => {
      unitBox(m, () => m);
      m.append(
        part((p) => {
          p.box({ size: [1, 0, 1] });
        }),
      );
    },
    { outcome: 'model-precondition' },
  ),
  c('array linear', 'ts', (m) => {
    m.box({ size: [0.5, 0.5, 0.5], label: 'seed' });
    m.array(sel.all(), { linear: { count: 4, offset: [1, 0, 0] }, label: 'row' });
  }),
  c('array linear of a selection', 'ts', (m, part) => {
    slab(m);
    m.append(
      part((p) => {
        p.box({ size: [0.2, 1, 0.2], material: 'Post' });
      }),
      { translate: [-2, 1.25, 0], tag: 'post' },
    );
    m.array(sel.tag('post'), { linear: { count: 5, offset: [1, 0, 0] }, tag: 'posts' });
  }),
  c('array radial', 'ts', (m) => {
    m.box({ size: [0.2, 0.2, 0.2], center: [1, 0, 0] });
    m.array(sel.all(), { radial: { count: 6, axis: 'y' }, label: 'ring' });
  }),
  c('array radial partial about a centre', 'ts', (m) => {
    m.box({ size: [0.2, 0.2, 0.2], center: [1, 0, 0] });
    m.array(sel.all(), {
      radial: { count: 3, axis: [0, 0, 1], angle: 90, center: [0, 1, 0] },
    });
  }),
  c(
    'array count one',
    'ts',
    (m) => {
      unitBox(m, () => m);
      m.array(sel.all(), { linear: { count: 1, offset: [1, 0, 0] } });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('mirror a half box', 'rust', (m) => {
    m.box({ size: [1, 2, 2], center: [0.5, 0, 0] });
    m.delete(sel.facing('-x'));
    m.mirror({ axis: 'x' });
  }),
  c('mirror a detached box', 'rust', (m) => {
    m.box({ size: [1, 1, 1], center: [2, 0, 0], material: 'Side', label: 'side' });
    m.mirror({ axis: 'x' });
  }),
  c('mirror across z with uvs', 'rust', (m) => {
    m.box({ size: [1, 1, 1], center: [0, 0, 0.5] });
    m.delete(sel.facing('-z'));
    m.uv.project({ mode: 'box', scale: 1 });
    m.mirror({ axis: 'z' });
  }),
  c('fill the hole of an open box', 'rust', (m) => {
    openBox(m);
    m.fillHoles(sel.edges.meshBoundary(), { label: 'lid', material: 'Lid' });
  }),
  c('fill both ends of an open cylinder', 'rust', (m) => {
    m.cylinder({
      radiusTop: 0.5,
      radiusBottom: 0.5,
      height: 1,
      radialSegments: 8,
      openEnded: true,
    });
    m.fillHoles(sel.edges.meshBoundary(), { label: 'cap', tag: 'caps' });
  }),
  c(
    'fill holes of a closed mesh',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.fillHoles(sel.edges.meshBoundary());
    },
    { outcome: 'model-selection-empty' },
  ),
  c(
    'fill holes from interior edges',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.fillHoles(sel.edges.all());
    },
    { outcome: 'model-precondition' },
  ),
  c('panel line across a box face', 'ts', (m) => {
    m.box({ size: [2, 1, 1] });
    m.panelLine(
      { faces: sel.facing('+y'), point: [0.25, 0, 0], normal: [1, 0, 0] },
      { width: 0.05, depth: 0.02, label: 'seam', material: 'Groove' },
    );
  }),
  c('panel line across several faces', 'ts', (m) => {
    m.box({ size: [2, 1, 1], segments: [1, 1, 2] });
    m.panelLine(
      { faces: sel.facing('+y').or(sel.facing('+z')), point: [0, 0, 0], normal: [1, 0, 0] },
      { width: 0.04, depth: 0.02, label: 'seam', tag: 'seam' },
    );
  }),
  c(
    'panel line missing the faces',
    'ts',
    (m) => {
      m.box({ size: [2, 1, 1] });
      m.panelLine(
        { faces: sel.facing('+y'), point: [5, 0, 0], normal: [1, 0, 0] },
        { width: 0.05, depth: 0.02 },
      );
    },
    { outcome: 'model-op-no-effect' },
  ),
  c('panel line v profile stays on ts', 'ts', (m) => {
    m.box({ size: [2, 1, 1] });
    m.panelLine(
      { faces: sel.facing('+y'), point: [0.25, 0, 0], normal: [1, 0, 0] },
      { width: 0.05, depth: 0.02, profile: 'v' },
    );
  }),
];

const NON_FINITE: readonly Case[] = [
  ...(
    [
      ['plane', (m) => m.plane({ width: Number.POSITIVE_INFINITY, height: 1 })],
      [
        'cylinder',
        (m) =>
          m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: Number.NaN, radialSegments: 8 }),
      ],
      [
        'torus',
        (m) => m.torus({ radius: Number.NaN, tube: 0.1, radialSegments: 6, tubularSegments: 8 }),
      ],
      [
        'revolve',
        (m) =>
          m.revolve({
            points: [
              [0.5, 0],
              [Number.NaN, 1],
            ],
            segments: 8,
          }),
      ],
      [
        'sweep',
        (m) =>
          m.sweep({
            profile: [
              [0, 0],
              [0.2, 0],
              [0.1, 0.2],
            ],
            path: [
              [0, 0, 0],
              [0, Number.POSITIVE_INFINITY, 0],
            ],
          }),
      ],
      ['box center', (m) => m.box({ size: [1, 1, 1], center: [0, Number.NaN, 0] })],
      [
        'extrude',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.extrude(sel.facing('+y'), { distance: Number.NaN, region: 'merged' });
        },
      ],
      [
        'inset',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.inset(sel.facing('+y'), { thickness: Number.POSITIVE_INFINITY, region: 'merged' });
        },
      ],
      [
        'offset',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.offset(sel.facing('+y'), { distance: Number.NaN, region: 'merged' });
        },
      ],
      [
        'bevel',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.bevel(sel.edges.all(), { width: Number.NaN, segments: 1 });
        },
      ],
      [
        'translate',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.translate(sel.all(), [Number.NaN, 0, 0]);
        },
      ],
      [
        'scale',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.scale(sel.all(), [1, 1, 1], [0, Number.NaN, 0]);
        },
      ],
      [
        'rotate',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.rotate(sel.all(), 'y', Number.NaN);
        },
      ],
      [
        'array',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.array(sel.all(), { linear: { count: 2, offset: [Number.NaN, 0, 0] } });
        },
      ],
      [
        'append',
        (m) => {
          m.box({ size: [1, 1, 1] });
          const p = model();
          p.box({ size: [1, 1, 1] });
          m.append(p, { translate: [0, Number.POSITIVE_INFINITY, 0] });
          p.dispose();
        },
      ],
      [
        'mirror',
        (m) => {
          m.box({ size: [1, 1, 1], center: [1, 0, 0] });
          m.mirror({ axis: 'x', weldDistance: Number.NaN });
        },
      ],
      [
        'uv project',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.uv.project({ mode: 'box', scale: Number.NaN });
        },
      ],
      [
        'subdivide',
        (m) => {
          m.box({ size: [1, 1, 1] });
          m.subdivide(sel.all(), { levels: 1, creaseSharpness: Number.NaN });
        },
      ],
    ] as readonly (readonly [string, (m: Model) => void])[]
  ).map(([name, build]) =>
    c(
      `non-finite ${name}`,
      'ts',
      (m) => {
        build(m);
      },
      { outcome: 'any' },
    ),
  ),
];

const square: readonly (readonly [number, number])[] = [
  [-0.1, -0.1],
  [0.1, -0.1],
  [0.1, 0.1],
  [-0.1, 0.1],
];
const upward: readonly Tuple3[] = [
  [0, 0, 0],
  [0, 0, 1],
];

/** Arguments at or past the edge of what an operator accepts; the reference decides each. */
const EDGE_ARGUMENTS: readonly Case[] = (
  [
    ['box zero segments', (m) => m.box({ size: [1, 1, 1], segments: [0, 1, 1] })],
    ['plane zero segments', (m) => m.plane({ width: 1, height: 1, widthSegments: 0 })],
    [
      'cylinder negative height',
      (m) => m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: -1, radialSegments: 8 }),
    ],
    [
      'cylinder without radius',
      (m) => m.cylinder({ radiusTop: 0, radiusBottom: 0, height: 1, radialSegments: 8 }),
    ],
    [
      'cylinder negative radius',
      (m) => m.cylinder({ radiusTop: -0.5, radiusBottom: 0.5, height: 1, radialSegments: 8 }),
    ],
    [
      'cylinder zero height segments',
      (m) =>
        m.cylinder({
          radiusTop: 0.5,
          radiusBottom: 0.5,
          height: 1,
          radialSegments: 8,
          heightSegments: 0,
        }),
    ],
    [
      'sphere one height segment',
      (m) => m.sphere({ radius: 1, widthSegments: 8, heightSegments: 1 }),
    ],
    [
      'sphere two width segments',
      (m) => m.sphere({ radius: 1, widthSegments: 2, heightSegments: 4 }),
    ],
    [
      'torus two radial segments',
      (m) => m.torus({ radius: 1, tube: 0.2, radialSegments: 2, tubularSegments: 8 }),
    ],
    [
      'torus two tubular segments',
      (m) => m.torus({ radius: 1, tube: 0.2, radialSegments: 6, tubularSegments: 2 }),
    ],
    [
      'torus zero angle',
      (m) => m.torus({ radius: 1, tube: 0.2, radialSegments: 6, tubularSegments: 8, angle: 0 }),
    ],
    [
      'torus angle past a turn',
      (m) => m.torus({ radius: 1, tube: 0.2, radialSegments: 6, tubularSegments: 8, angle: 400 }),
    ],
    [
      'torus tube equal to radius',
      (m) => m.torus({ radius: 0.5, tube: 0.5, radialSegments: 6, tubularSegments: 8 }),
    ],
    [
      'revolve negative radius',
      (m) =>
        m.revolve({
          points: [
            [-0.5, 0],
            [0.5, 1],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve interior point on the axis',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0, 0.5],
            [0.5, 1],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve profile on the axis only',
      (m) =>
        m.revolve({
          points: [
            [0, 0],
            [0, 1],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve repeated point',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 0],
            [0.5, 1],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve closed solid listed top to bottom',
      (m) =>
        m.revolve({
          points: [
            [0, 1],
            [0.5, 1],
            [0.5, 0],
            [0, 0],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve open profile listed top to bottom',
      (m) =>
        m.revolve({
          points: [
            [0.5, 1],
            [0.5, 0],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve loop wound inward',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 0.3],
            [0.8, 0.3],
            [0.8, 0],
            [0.5, 0],
          ],
          segments: 8,
        }),
    ],
    [
      'revolve two segments',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 1],
          ],
          segments: 2,
        }),
    ],
    [
      'revolve zero angle',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 1],
          ],
          segments: 8,
          angle: 0,
        }),
    ],
    [
      'revolve partial with one segment',
      (m) =>
        m.revolve({
          points: [
            [0.5, 0],
            [0.5, 1],
          ],
          segments: 1,
          angle: 90,
        }),
    ],
    [
      'sweep crossing profile',
      (m) =>
        m.sweep({
          profile: [
            [0, 0],
            [1, 1],
            [1, 0],
            [0, 1],
          ],
          path: upward,
        }),
    ],
    [
      'sweep colinear profile',
      (m) =>
        m.sweep({
          profile: [
            [0, 0],
            [1, 0],
            [2, 0],
          ],
          path: upward,
        }),
    ],
    [
      'sweep repeated profile point',
      (m) =>
        m.sweep({
          profile: [
            [0, 0],
            [1, 0],
            [1, 0],
            [0, 1],
          ],
          path: upward,
        }),
    ],
    [
      'sweep closed profile list',
      (m) =>
        m.sweep({ profile: [...square, square[0] as readonly [number, number]], path: upward }),
    ],
    ['sweep zero up', (m) => m.sweep({ profile: square, path: upward, up: [0, 0, 0] })],
    [
      'sweep sharp angle past 180',
      (m) => m.sweep({ profile: square, path: upward, sharpAngle: 200 }),
    ],
    [
      'sweep negative sharp angle',
      (m) => m.sweep({ profile: square, path: upward, sharpAngle: -1 }),
    ],
    [
      'sweep tiny section',
      (m) =>
        m.sweep({
          profile: [
            [0, 0],
            [1e-7, 0],
            [0, 1e-7],
          ],
          path: upward,
        }),
    ],
    [
      'inset zero thickness',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.inset(sel.facing('+y'), { thickness: 0, region: 'merged' });
      },
    ],
    [
      'offset zero distance',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.offset(sel.facing('+y'), { distance: 0, region: 'merged' });
      },
    ],
    [
      'extrude a whole closed box',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.extrude(sel.all(), { distance: 0.2, region: 'merged' });
      },
    ],
    [
      'inset a whole closed box merged',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.inset(sel.all(), { thickness: 0.1, region: 'merged' });
      },
    ],
    [
      'array zero count',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.array(sel.all(), { linear: { count: 0, offset: [1, 0, 0] } });
      },
    ],
    [
      'array fractional count',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.array(sel.all(), { linear: { count: 2.5, offset: [1, 0, 0] } });
      },
    ],
    [
      'array zero offset',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.array(sel.all(), { linear: { count: 2, offset: [0, 0, 0] } });
      },
    ],
    [
      'array radial zero axis',
      (m) => {
        m.box({ size: [1, 1, 1], center: [2, 0, 0] });
        m.array(sel.all(), { radial: { count: 3, axis: [0, 0, 0] } });
      },
    ],
    [
      'array radial zero angle',
      (m) => {
        m.box({ size: [1, 1, 1], center: [2, 0, 0] });
        m.array(sel.all(), { radial: { count: 3, axis: 'y', angle: 0 } });
      },
    ],
    [
      'array radial unnormalized axis',
      (m) => {
        m.box({ size: [0.2, 0.2, 0.2], center: [1, 0, 0] });
        m.array(sel.all(), { radial: { count: 4, axis: [0, 3, 0], angle: 270 } });
      },
    ],
    [
      // No face budget is declared: both kernels build every copy. Two thousand
      // copies grow the mesh through several reallocations while keeping the
      // TypeScript reference within the case deadline under coverage.
      'array of many copies',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.array(sel.all(), { linear: { count: 2000, offset: [2, 0, 0] } });
      },
    ],
    [
      'mirror negative weld distance',
      (m) => {
        m.box({ size: [1, 1, 1], center: [1, 0, 0] });
        m.mirror({ axis: 'x', weldDistance: -1 });
      },
    ],
    [
      'mirror a centred box',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.mirror({ axis: 'x' });
      },
    ],
    [
      'subdivide fractional levels',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.subdivide(sel.all(), { levels: 1.5 });
      },
    ],
    [
      'subdivide zero crease sharpness',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.subdivide(sel.all(), { levels: 1, creaseSharpness: 0 });
      },
    ],
    [
      'scale by zero',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.scale(sel.all(), [0, 1, 1]);
      },
    ],
    [
      'translate by nothing',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.translate(sel.all(), [0, 0, 0]);
      },
    ],
    [
      'rotate by nothing',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.rotate(sel.all(), 'y', 0);
      },
    ],
    [
      'rotate by several turns',
      (m) => {
        m.box({ size: [1, 2, 3] });
        m.rotate(sel.all(), 'x', 765);
      },
    ],
    [
      'uv project negative scale',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.uv.project({ mode: 'box', scale: -1 });
      },
    ],
    [
      'uv project cylinder without an axis',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.uv.project({ mode: 'cylinder', scale: 1 });
      },
    ],
    [
      'uv project planar without an axis',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.uv.project({ mode: 'planar', scale: 1 });
      },
    ],
    [
      'tag with an empty name',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.tag(sel.all(), '');
      },
    ],
    [
      'assign an empty slot name',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.assign(sel.all(), '');
      },
    ],
    [
      'operate on a deleted mesh',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.delete(sel.all());
        m.extrude(sel.all(), { distance: 1, region: 'merged' });
      },
    ],
    [
      'fill holes twice',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.delete(sel.facing('+y'));
        m.fillHoles(sel.edges.meshBoundary());
        m.fillHoles(sel.edges.meshBoundary());
      },
    ],
    [
      'flip an open mesh',
      (m) => {
        m.box({ size: [1, 1, 1] });
        m.delete(sel.facing('+y'));
        m.flip(sel.all());
      },
    ],
  ] as readonly (readonly [string, (m: Model) => void])[]
).map(([name, build]) =>
  c(
    name,
    'rust',
    (m) => {
      build(m);
    },
    { outcome: 'any', uv: ['uv0'] },
  ),
);

const TRANSFORM: readonly Case[] = [
  c('translate everything', 'rust', (m) => {
    unitBox(m, () => m);
    m.translate(sel.all(), [1, 2, 3]);
  }),
  c('translate one face', 'rust', (m) => {
    unitBox(m, () => m);
    m.translate(sel.facing('+y'), [0.2, 0.5, 0]);
  }),
  c(
    'translate empty selection',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.translate(sel.tag('missing'), [1, 0, 0]);
    },
    { outcome: 'model-selection-empty' },
  ),
  c('scale about a pivot', 'rust', (m) => {
    unitBox(m, () => m);
    m.scale(sel.facing('+y'), [0.5, 1, 0.5], [0, 0.5, 0]);
  }),
  c(
    'scale by a negative factor',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.scale(sel.all(), [-1, 1, 1]);
    },
    { outcome: 'model-invalid-argument' },
  ),
  ...(['x', 'y', 'z'] as const).map((axis) =>
    c(`rotate about ${axis}`, 'rust', (m) => {
      m.box({ size: [1, 2, 3] });
      m.rotate(sel.all(), axis, 37, [0.5, 0.25, -1]);
    }),
  ),
  c('rotate one face', 'rust', (m) => {
    unitBox(m, () => m);
    m.rotate(sel.facing('+y'), 'y', 45);
  }),
  c('translate vertices stays on ts', 'ts', (m) => {
    unitBox(m, () => m);
    m.translate(sel.facing('+y').toVerts('touching'), [0, 0.5, 0]);
  }),
  c('taper a box', 'ts', (m) => {
    m.box({ size: [1, 2, 1], segments: [1, 4, 1] });
    m.taper(sel.all(), { axis: 'y', factor: 0.5 });
  }),
  c('taper one axis over a range', 'ts', (m) => {
    m.box({ size: [1, 2, 1], segments: [1, 4, 1] });
    m.taper(sel.all(), { axis: 'y', factor: 2, axes: ['x'], range: [0, 1] });
  }),
  c('taper about an origin', 'ts', (m) => {
    m.box({ size: [1, 2, 1], segments: [1, 4, 1], center: [1, 0, 1] });
    m.taper(sel.all(), { axis: 'y', factor: 0.25, origin: [1, 0, 1] });
  }),
  c(
    'taper factor one',
    'ts',
    (m) => {
      unitBox(m, () => m);
      m.taper(sel.all(), { axis: 'y', factor: 1 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'taper negative factor',
    'ts',
    (m) => {
      unitBox(m, () => m);
      m.taper(sel.all(), { axis: 'y', factor: -1 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('flip one face', 'rust', (m) => {
    m.plane({ width: 1, height: 1, widthSegments: 2 });
    m.flip(sel.all());
  }),
  c('flip a whole box', 'rust', (m) => {
    unitBox(m, () => m);
    m.uv.project({ mode: 'box', scale: 1 });
    m.flip(sel.all());
  }),
  c(
    'flip part of a closed mesh',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.flip(sel.facing('+y'));
    },
    { outcome: 'model-precondition' },
  ),
  c('delete one face', 'rust', (m) => {
    unitBox(m, () => m);
    m.delete(sel.facing('+y'));
  }),
  c('delete everything', 'rust', (m) => {
    unitBox(m, () => m);
    m.delete(sel.all());
  }),
  c(
    'delete empty selection',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.delete(sel.tag('missing'));
    },
    { outcome: 'model-selection-empty' },
  ),
];

const SUBDIVIDE: readonly Case[] = [
  ...(['catmullClark', 'simple'] as const).flatMap((scheme) => [
    c(`subdivide a box, ${scheme}`, 'rust', (m) => {
      m.box({ size: [1, 1, 1], material: 'Body', label: 'body', tag: 'skin' });
      m.subdivide(sel.all(), { levels: 2, scheme });
    }),
    c(`subdivide one face, ${scheme}`, 'rust', (m) => {
      unitBox(m, () => m);
      m.subdivide(sel.facing('+y'), { levels: 1, scheme });
    }),
    c(`subdivide an open mesh, ${scheme}`, 'rust', (m) => {
      openBox(m);
      m.subdivide(undefined, { levels: 1, scheme });
    }),
    c(`subdivide with uvs, ${scheme}`, 'rust', (m) => {
      unitBox(m, () => m);
      m.uv.project({ mode: 'box', scale: 1 });
      m.subdivide(sel.all(), { levels: 1, scheme });
    }),
  ]),
  c('subdivide with sharp creases', 'rust', (m) => {
    unitBox(m, () => m);
    m.markSharp(sel.facing('+y').boundary());
    m.subdivide(sel.all(), { levels: 2, scheme: 'catmullClark' });
  }),
  ...(['edgeOnly', 'edgeAndCorner'] as const).map((boundary) =>
    c(`subdivide a plane, boundary ${boundary}`, 'rust', (m) => {
      m.plane({ width: 1, height: 1, widthSegments: 2, heightSegments: 2 });
      m.subdivide(sel.all(), { levels: 2, scheme: 'catmullClark', boundary });
    }),
  ),
  c('subdivide triangles and n-gons', 'rust', (m) => {
    m.cylinder({ radiusTop: 0, radiusBottom: 0.5, height: 1, radialSegments: 5 });
    m.subdivide(sel.all(), { levels: 1, scheme: 'catmullClark' });
  }),
  c(
    'subdivide zero levels',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.subdivide(sel.all(), { levels: 0 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'subdivide past the face budget',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.subdivide(sel.all(), { levels: 12 });
    },
    { outcome: 'model-work-budget' },
  ),
];

const INTENT: readonly Case[] = [
  c('tag and assign', 'rust', (m) => {
    unitBox(m, () => m);
    m.tag(sel.facing('+y'), 'roof');
    m.tag(sel.facing('+y').or(sel.facing('-y')), 'caps');
    m.assign(sel.tag('roof'), 'Trim');
    m.assign(sel.facing('-y'), 'Base');
  }),
  c('assign then reassign', 'rust', (m) => {
    unitBox(m, () => m);
    m.assign(sel.all(), 'A');
    m.assign(sel.facing('+x'), 'B');
    m.assign(sel.all(), 'C');
  }),
  c('tag more than 32 names', 'rust', (m) => {
    unitBox(m, () => m);
    for (let i = 0; i < 40; i++) {
      m.tag(i % 2 === 0 ? sel.facing('+y') : sel.all(), `t${i}`);
    }
  }),
  c(
    'tag empty selection',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.tag(sel.tag('missing'), 'x');
    },
    { outcome: 'model-selection-empty' },
  ),
  c(
    'assign empty selection',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.assign(sel.tag('missing'), 'x');
    },
    { outcome: 'model-selection-empty' },
  ),
  c('mark sharp then clear some', 'rust', (m) => {
    unitBox(m, () => m);
    m.markSharp(sel.edges.all());
    m.markSharp(sel.edges.parallel('y', 5), false);
  }),
  c('mark seams by dihedral', 'rust', (m) => {
    m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8 });
    m.markSeam(sel.edges.dihedral('>', 60));
    m.markSeam(sel.edges.parallel('y', 5).atLeast(8), true);
  }),
  c(
    'mark sharp empty selection',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.markSharp(sel.tag('missing').boundary());
    },
    { outcome: 'model-selection-empty' },
  ),
];

const UV: readonly Case[] = [
  ...(['box', 'planar', 'cylinder'] as const).map((mode) =>
    c(
      `uv project ${mode}`,
      'rust',
      (m) => {
        m.cylinder({ radiusTop: 0.5, radiusBottom: 0.3, height: 1, radialSegments: 8 });
        m.uv.project({ mode, scale: 0.5, ...(mode === 'box' ? {} : { axis: 'y' as const }) });
      },
      { uv: ['uv0'] },
    ),
  ),
  c(
    'uv project one face into uv1',
    'rust',
    (m) => {
      m.box({ size: [1, 2, 3], center: [1, 1, 1] });
      m.uv.project({
        mode: 'planar',
        axis: 'y',
        scale: 2,
        channel: 'uv1',
        faces: sel.facing('+y'),
      });
    },
    { uv: ['uv1'] },
  ),
  c(
    'uv project zero scale',
    'rust',
    (m) => {
      unitBox(m, () => m);
      m.uv.project({ mode: 'box', scale: 0 });
    },
    { outcome: 'model-invalid-argument' },
  ),
  c(
    'uv unwrap a seamed box',
    'ts',
    (m) => {
      unitBox(m, () => m);
      m.markSeam(sel.edges.dihedral('>', 60));
      m.uv.unwrap({ seams: 'marked' });
    },
    { uv: ['uv0'] },
  ),
  c(
    'uv unwrap by sharp edges',
    'ts',
    (m) => {
      m.cylinder({ radiusTop: 0.5, radiusBottom: 0.5, height: 1, radialSegments: 8 });
      m.markSharp(sel.edges.dihedral('>', 60));
      m.markSeam(sel.edges.parallel('y', 5).exactly(8));
      m.uv.unwrap({ seams: 'sharp' });
    },
    { uv: ['uv0'] },
  ),
  c(
    'uv unwrap an open sheet',
    'ts',
    (m) => {
      m.plane({ width: 2, height: 1, widthSegments: 4, heightSegments: 2 });
      m.translate(sel.all(), [0, 0.3, 0]);
      m.uv.unwrap();
    },
    { uv: ['uv0'] },
  ),
  c(
    'uv unwrap then pack',
    'ts',
    (m) => {
      m.box({ size: [1, 2, 3] });
      m.markSeam(sel.edges.dihedral('>', 60));
      m.uv.unwrap({ seams: 'marked' });
      m.uv.pack({ resolution: 1024, padding: 8 });
    },
    { uv: ['uv0'] },
  ),
  c(
    'uv pack projected islands without rotation',
    'ts',
    (m) => {
      m.box({ size: [1, 2, 3] });
      m.uv.project({ mode: 'box', scale: 1 });
      m.uv.pack({ resolution: 512, padding: { mips: 2 }, rotate: false });
    },
    { uv: ['uv0'] },
  ),
  c(
    'uv pack without uvs',
    'ts',
    (m) => {
      unitBox(m, () => m);
      m.uv.pack({ resolution: 512, padding: 4 });
    },
    { outcome: 'model-precondition' },
  ),
  c(
    'uv auto on a box',
    'ts',
    (m) => {
      m.box({ size: [1, 2, 3] });
      m.uv.auto({ resolution: 1024, padding: 8 });
    },
    { uv: ['uv0'] },
  ),
  c(
    'uv auto on a bevelled box',
    'ts',
    (m) => {
      unitBox(m, () => m);
      m.bevel(sel.edges.all(), { width: 0.1, segments: 2 });
      m.uv.auto({ resolution: 1024, padding: 8 });
    },
    { uv: ['uv0'] },
  ),
  c('uv unwrap expmap stays on ts', 'ts', (m) => {
    unitBox(m, () => m);
    m.markSeam(sel.edges.dihedral('>', 60));
    m.uv.unwrap({ seams: 'marked', method: 'expmap' });
  }),
];

const overlapping = (m: Model, part: (build: (p: Model) => void) => Model): Model => {
  m.box({ size: [1, 1, 1], material: 'A', label: 'a' });
  return part((p) => {
    p.box({ size: [1, 1, 1], center: [0.5, 0.25, 0.25], material: 'B', label: 'b' });
  });
};

const BOOLEAN: readonly Case[] = [
  c('union of overlapping boxes', 'ts', (m, part) => {
    m.union(overlapping(m, part));
  }),
  c('difference of overlapping boxes', 'ts', (m, part) => {
    m.difference(overlapping(m, part));
  }),
  c('intersection of overlapping boxes', 'ts', (m, part) => {
    m.intersection(overlapping(m, part));
  }),
  c('difference: a cylinder through a box', 'ts', (m, part) => {
    m.box({ size: [1, 1, 1] });
    m.difference(
      part((p) => {
        p.cylinder({ radiusTop: 0.2, radiusBottom: 0.2, height: 2, radialSegments: 12 });
      }),
    );
  }),
  c('union of disjoint boxes', 'ts', (m, part) => {
    m.box({ size: [1, 1, 1] });
    m.union(
      part((p) => {
        p.box({ size: [1, 1, 1], center: [3, 0, 0] });
      }),
    );
  }),
  c('union of a nested box', 'ts', (m, part) => {
    m.box({ size: [2, 2, 2] });
    m.union(
      part((p) => {
        p.box({ size: [1, 1, 1] });
      }),
    );
  }),
  c(
    'intersection of disjoint boxes',
    'ts',
    (m, part) => {
      m.box({ size: [1, 1, 1] });
      m.intersection(
        part((p) => {
          p.box({ size: [1, 1, 1], center: [3, 0, 0] });
        }),
      );
    },
    { outcome: 'model-op-no-effect' },
  ),
  c(
    'union with an open operand',
    'ts',
    (m, part) => {
      m.box({ size: [1, 1, 1] });
      m.union(
        part((p) => {
          p.box({ size: [1, 1, 1], center: [0.5, 0, 0] });
          p.delete(sel.facing('+y'));
        }),
      );
    },
    { outcome: 'model-precondition' },
  ),
  c(
    'union with itself',
    'ts',
    (m) => {
      m.box({ size: [1, 1, 1] });
      m.union(m);
    },
    { outcome: 'model-invalid-argument' },
  ),
  c('union with a label stays on ts', 'ts', (m, part) => {
    m.union(overlapping(m, part), { label: 'cut' });
  }),
];

function chamferedPier(m: Model, part: (build: (p: Model) => void) => Model): void {
  const shaft = part((p) => {
    p.box({ size: [0.9, 3, 0.9], center: [0, 1.5, 0], material: 'Stone', label: 'shaft' });
    p.bevel(sel.edges.parallel('y', 5), { width: 0.08, segments: 2, label: 'arris' });
  });
  const plinth = part((p) => {
    p.box({ size: [1.3, 0.4, 1.3], center: [0, 0.2, 0], material: 'Stone', label: 'plinth' });
    p.bevel(sel.edges.parallel('y', 5), { width: 0.045, segments: 2 });
    p.bevel(sel.facing('+y').boundary(), { width: 0.03, segments: 2, label: 'rim' });
  });
  const cap = part((p) => {
    p.box({ size: [1.2, 0.3, 1.2], material: 'Trim', label: 'cap' });
    p.bevel(sel.edges.all(), { width: 0.04, segments: 3 });
  });
  m.append(plinth);
  m.append(shaft, { translate: [0, 0.4, 0] });
  m.append(cap, { translate: [0, 3.55, 0], tag: 'cap' });
}

function pumpHousing(m: Model, part: (build: (p: Model) => void) => Model): void {
  m.box({ size: [1.6, 0.9, 1], center: [0, 0.45, 0], material: 'Paint', label: 'body' });
  m.bevel(sel.edges.parallel('y', 5), { width: 0.06, segments: 2, label: 'body-arris' });
  m.inset(sel.facing('+y'), { thickness: 0.03, region: 'merged', label: 'deck' });
  m.extrude(sel.createdBy('deck', 'inner'), { distance: 0.08, region: 'merged', label: 'lid' });
  m.assign(sel.createdBy('lid', 'top'), 'Steel');
  const flange = part((p) => {
    p.cylinder({ radiusTop: 0.3, radiusBottom: 0.3, height: 0.08, radialSegments: 16, label: 'f' });
    p.bevel(sel.createdBy('f', 'top').boundary(), { width: 0.015, segments: 2 });
    p.assign(sel.all(), 'Steel');
    p.rotate(sel.all(), 'z', 90);
  });
  m.append(flange, { translate: [0.84, 0.45, 0], tag: 'flange' });
  m.append(flange, { translate: [-0.84, 0.45, 0], tag: 'flange' });
  const pipe = part((p) => {
    p.sweep({
      profile: [
        [0.08, 0],
        [0, 0.08],
        [-0.08, 0],
        [0, -0.08],
      ],
      path: [
        [0, 0, 0],
        [0, 0.6, 0],
        [0.5, 0.6, 0],
      ],
      material: 'Pipe',
    });
  });
  m.append(pipe, { translate: [0, 1, 0], label: 'pipe' });
  const bolt = part((p) => {
    p.cylinder({ radiusTop: 0.03, radiusBottom: 0.03, height: 0.05, radialSegments: 6 });
    p.assign(sel.all(), 'Steel');
  });
  m.append(bolt, { translate: [0.5, 1.0, 0.3], tag: 'bolt' });
  m.array(sel.tag('bolt'), { linear: { count: 3, offset: [-0.5, 0, 0] } });
}

function convoyHull(m: Model, part: (build: (p: Model) => void) => Model): void {
  m.box({
    size: [1.8, 0.8, 2],
    segments: [1, 1, 2],
    center: [0.9, 0.6, 0],
    material: 'Hull',
    label: 'hull',
  });
  m.delete(sel.facing('-x'));
  m.translate(sel.facing('+z'), [0, 0.15, 0]);
  m.scale(sel.facing('+y'), [0.8, 1, 0.9], [0, 1, 0]);
  m.mirror({ axis: 'x' });
  m.bevel(sel.facing('+y').boundary(), { width: 0.05, segments: 2, label: 'roof-edge' });
  m.tag(sel.facing('+z'), 'nose');
  m.assign(sel.tag('nose'), 'Glass');
  const wheel = part((p) => {
    p.cylinder({
      radiusTop: 0.35,
      radiusBottom: 0.35,
      height: 0.3,
      radialSegments: 12,
      label: 'w',
    });
    p.bevel(sel.createdBy('w', 'top').boundary().or(sel.createdBy('w', 'bottom').boundary()), {
      width: 0.05,
      segments: 2,
    });
    p.assign(sel.all(), 'Rubber');
    p.rotate(sel.all(), 'z', 90);
  });
  for (const x of [-1, 1]) {
    for (const z of [-0.7, 0.7]) {
      m.append(wheel, { translate: [x * 1.9, 0.3, z], tag: 'wheel' });
    }
  }
  m.uv.project({ mode: 'box', scale: 1 });
}

const ASSETS: readonly Case[] = [
  c('asset fixture: hall pier with plinth and cap', 'rust', chamferedPier),
  c('asset fixture: pump housing', 'ts', pumpHousing),
  c('asset fixture: convoy hull', 'rust', convoyHull, { uv: ['uv0'] }),
];

const PHASE1_RUST_OPS: readonly Case[] = [
  c('sheet: L-bracket fold', 'rust', (m) => {
    m.sheet({
      thickness: 0.002,
      outline: [
        [0, 0],
        [0.1, 0],
        [0.1, 0.05],
        [0, 0.05],
      ],
      bends: [
        {
          line: [
            [0.05, 0],
            [0.05, 0.05],
          ],
          angle: 90,
          radius: 0.003,
        },
      ],
      label: 'bracket',
    });
  }),
  c('knife: projected cut across box top', 'rust', (m) => {
    m.box({ size: [1, 1, 1], segments: [4, 4, 4] });
    m.knife({
      points: [
        [-0.3, 2, -0.3],
        [0.3, 2, -0.3],
        [0.3, 2, 0.3],
        [-0.3, 2, 0.3],
      ],
      direction: [0, -1, 0],
      closed: true,
      label: 'window',
    });
  }),
  c('pipeNetwork: soft tee', 'rust', (m) => {
    m.pipeNetwork({
      nodes: [
        [0, 0, 0],
        [0.5, 0, 0],
        [-0.5, 0, 0],
        [0, 0.5, 0],
      ],
      edges: [
        [0, 1],
        [0, 2],
        [0, 3],
      ],
      radius: 0.05,
    });
  }),
  c('surface: bilinear NURBS patch', 'rust', (m) => {
    m.surface({
      patches: [
        {
          name: 'patch',
          surface: {
            degreeU: 1,
            degreeV: 1,
            points: [
              [
                [0, 0, 0],
                [0, 1, 0],
              ],
              [
                [1, 0, 0],
                [1, 1, 0],
              ],
            ],
            knotsU: [0, 0, 1, 1],
            knotsV: [0, 0, 1, 1],
          },
        },
      ],
      chord: 0.05,
    });
  }),
];

const GROUPS: readonly (readonly [string, readonly Case[]])[] = [
  ['primitives', PRIMITIVES],
  ['extrude, inset, offset', REGION],
  ['bevel', BEVEL],
  ['append, array, mirror, fillHoles, panelLine', ASSEMBLY],
  ['non-finite arguments', NON_FINITE],
  ['arguments at the edge of validity', EDGE_ARGUMENTS],
  ['transforms, taper, flip, delete', TRANSFORM],
  ['subdivide', SUBDIVIDE],
  ['tag, assign, markSharp, markSeam', INTENT],
  ['uv', UV],
  ['booleans', BOOLEAN],
  ['asset fixtures', ASSETS],
  ['phase1 rust ops (sheet, knife, pipeNetwork)', PHASE1_RUST_OPS],
];

let invariantsBefore = false;

beforeAll(() => {
  initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
  invariantsBefore = invariantChecksEnabled();
  checkInvariants(true);
});

afterAll(() => {
  checkInvariants(invariantsBefore);
});

/**
 * Rust routes added with the bake-atoms kernel integration whose cases this matrix does not hold
 * yet: their Rust-versus-reference checks live in `rust-kernel-parity.unit.test.ts`. An operator
 * leaves this list when the matrix gains its cases; the list may only shrink.
 */
const PARITY_HELD_ELSEWHERE: ReadonlySet<string> = new Set([
  'applyDraft',
  'arap',
  'bend',
  'bisect',
  'bridge',
  'cleanup.planar',
  'cleanup.quads',
  'cleanup.slivers',
  'cleanup.tiling',
  'cone',
  'curveDeform',
  'disconnect',
  'dissolve',
  'duplicate',
  'extrudeContour',
  'extrudePolygon',
  'fromShape',
  'hole',
  'lattice',
  'lift',
  'loft',
  'loopCut',
  'lowpoly',
  'markCrease',
  'markFloat',
  'markRole',
  'orient',
  'pipeNetwork',
  'planeCut',
  'polygon',
  'remesh',
  'resolveTJunctions',
  'shell',
  'shrinkwrap',
  'simplify',
  'smooth',
  'smooth.implicit',
  'spherize',
  'split',
  'triangulate',
  'twist',
  'uv.lightmap',
  'uv.plan',
  'uv.straighten',
  'uv.swatch',
  'uv.trim',
  'weld',
]);

describe('Rust kernel single-authority matrix', () => {
  for (const [group, cases] of GROUPS) {
    describe(group, () => {
      for (const entry of cases) {
        it(entry.name, () => {
          const first = run('rust', entry.build);
          const second = run('rust', entry.build);
          if (entry.outcome !== 'any') {
            expect(first.outcome, 'expected outcome').toBe(entry.outcome ?? 'ok');
          }
          expect(divergences(first, second, entry.uv ?? [])).toEqual([]);
          if (
            first.outcome === 'ok' &&
            entry.outcome !== 'any' &&
            entry.runs === 'rust' &&
            group !== 'subdivide'
          ) {
            expect(first.lastBackend, 'CPU operations execute on the Rust kernel').toBe('rust');
          }
          expect(liveRustMeshCount()).toBe(0);
        });
      }
    });
  }

  it('keeps every corner value when a large mesh moves between TS and Rust stores', () => {
    // The hand-off writes corner values across WASM memory growth; ensure no face loses uv0.
    for (const segments of [24, 48, 96]) {
      const m = model();
      m.box({ size: [1, 1, 1], segments: [segments, segments, segments] });
      m.uv.project({ mode: 'box', scale: 1 });
      const tsCopy = m.editMesh.clone();
      const synced = syncTsToRust(tsCopy);
      expect(synced.ok).toBe(true);
      if (synced.ok) {
        const roundTrip = new EditMesh();
        syncRustToTs(synced.value, roundTrip);
        synced.value.dispose();
        let bare = 0;
        for (const f of roundTrip.faces()) {
          if (roundTrip.faceHalves(f).some((h) => roundTrip.corner('uv0', h) === undefined)) bare++;
        }
        expect(roundTrip.faceCount).toBe(6 * segments * segments);
        expect(bare, `faces without uv0 at ${segments} segments`).toBe(0);
      }
      m.dispose();
    }
    expect(liveRustMeshCount()).toBe(0);
  });

  it('covers every operator model.ts routes to Rust', () => {
    const source = readFileSync(new URL('../model.ts', import.meta.url), 'utf8');
    const routed = new Set<string>();
    for (const match of source.matchAll(
      /this\.(?:runRust|prim|selOp|vtxOp|faceOp|dispatch(?:On|Vertices)?)\(\s*'([^']+)'/g,
    )) {
      routed.add(match[1] as string);
    }
    expect(routed.size).toBeGreaterThan(20);
    const covered = new Set<string>();
    for (const [, cases] of GROUPS) {
      for (const entry of cases) {
        const m = model();
        const parts: Model[] = [];
        entry.build(m, (inner) => {
          const p = model();
          parts.push(p);
          inner(p);
          return p;
        });
        for (const s of [m, ...parts]) {
          for (const record of s.journal) covered.add(record.op);
          s.dispose();
        }
      }
    }
    expect([...routed].filter((op) => !covered.has(op) && !PARITY_HELD_ELSEWHERE.has(op))).toEqual(
      [],
    );
  });
});
