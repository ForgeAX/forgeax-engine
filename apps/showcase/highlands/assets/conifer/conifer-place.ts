// Placement: deterministic forests as instanced sets, one set per variant. A forest of any
// size is `variants` entities (plus their shadow stand-ins), each holding packed mat4s; the
// renderer picks LOD0, LOD1 or the impostor per instance from its projected height.
import { Instances, MeshFilter, MeshRenderer, ShadowParticipation } from '@forgeax/engine/render';
import { AssetGuid } from '@forgeax/engine/pack/source';
import type { SceneEntity } from '@forgeax/engine/types';
import { fbm2, hash2 } from './conifer-math.ts';
import { CONIFER_VARIANTS } from './conifer-species.ts';

/** Scene components a Pack must list in `sceneComponents` to hold `coniferEntities`. */
export const CONIFER_SCENE_COMPONENTS = [Instances, MeshFilter, MeshRenderer, ShadowParticipation] as const;

export type ConiferArea =
  | { readonly kind: 'rect'; readonly min: readonly [number, number]; readonly max: readonly [number, number] }
  | { readonly kind: 'circle'; readonly centre: readonly [number, number]; readonly radius: number }
  | { readonly kind: 'polygon'; readonly points: readonly (readonly [number, number])[] };

export interface ConiferPlacement {
  readonly seed: number;
  /** Plan area in world X/Z. */
  readonly area: ConiferArea;
  /** Stems per hectare where `accept` is 1 (closed mature spruce forest: 300 to 700). */
  readonly density: number;
  /** Ground height under a stem; default 0. */
  readonly heightAt?: (x: number, z: number) => number;
  /** Probability in [0, 1] that a candidate stands (slope, clearings, keep-outs); default 1. */
  readonly accept?: (x: number, z: number) => number;
  /** Uniform scale range of the instances; default [0.75, 1.2]. */
  readonly scale?: readonly [number, number];
  /** Relative weight of each variant (index = variant); default all equal. */
  readonly weights?: readonly number[];
  /** 0..1: stands and clearings from low-frequency noise; default 0.35. */
  readonly clumping?: number;
  /** Metres the stem base sinks into the ground (slopes); default 0.3. */
  readonly sink?: number;
  /** Largest random tilt off vertical, radians; default 0.04. */
  readonly tilt?: number;
}

export interface ConiferScatter {
  /** Column-major mat4 per instance, one array per variant (index = variant). */
  readonly transforms: readonly Float32Array[];
  readonly count: number;
}

/** A single instance matrix: yaw about Y, uniform scale `s` with height stretch `sy`, small tilt. */
export function coniferMatrix(x: number, y: number, z: number, yaw: number, s: number, sy = s, tilt = 0, tiltYaw = 0): number[] {
  const c = Math.cos(yaw), sn = Math.sin(yaw);
  const ct = Math.cos(tilt), st = Math.sin(tilt);
  // Columns of Ry(yaw), then conjugated so the tilt leans the stem toward tiltYaw.
  const r0 = [c, 0, -sn], r1 = [0, 1, 0], r2 = [sn, 0, c];
  const tc = Math.cos(tiltYaw), ts = Math.sin(tiltYaw);
  const rot = (v: number[]): number[] => {
    const lx = tc * (v[0] as number) - ts * (v[2] as number);
    const lz = ts * (v[0] as number) + tc * (v[2] as number);
    const ly = v[1] as number;
    const ty = ct * ly - st * lz, tz = st * ly + ct * lz;
    return [tc * lx + ts * tz, ty, -ts * lx + tc * tz];
  };
  const a = rot(r0), b = rot(r1), d = rot(r2);
  return [
    (a[0] as number) * s, (a[1] as number) * s, (a[2] as number) * s, 0,
    (b[0] as number) * sy, (b[1] as number) * sy, (b[2] as number) * sy, 0,
    (d[0] as number) * s, (d[1] as number) * s, (d[2] as number) * s, 0,
    x, y, z, 1,
  ];
}

function inside(area: ConiferArea, x: number, z: number): boolean {
  if (area.kind === 'rect') return x >= area.min[0] && x <= area.max[0] && z >= area.min[1] && z <= area.max[1];
  if (area.kind === 'circle') return Math.hypot(x - area.centre[0], z - area.centre[1]) <= area.radius;
  let inPoly = false;
  const p = area.points;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, zi] = p[i] as readonly [number, number];
    const [xj, zj] = p[j] as readonly [number, number];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inPoly = !inPoly;
  }
  return inPoly;
}

function bounds(area: ConiferArea): [number, number, number, number] {
  if (area.kind === 'rect') return [area.min[0], area.min[1], area.max[0], area.max[1]];
  if (area.kind === 'circle') return [area.centre[0] - area.radius, area.centre[1] - area.radius, area.centre[0] + area.radius, area.centre[1] + area.radius];
  const xs = area.points.map((q) => q[0]);
  const zs = area.points.map((q) => q[1]);
  return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
}

/**
 * Scatter conifers over an area: one jittered candidate per grid cell of the target
 * spacing (even cover without rows), thinned by clumping noise and `accept`, each with
 * its own variant, yaw, scale, height stretch and tilt. Deterministic in `seed`.
 */
export function coniferInstances(p: ConiferPlacement): ConiferScatter {
  const cell = Math.sqrt(10000 / Math.max(1e-6, p.density));
  const [x0, z0, x1, z1] = bounds(p.area);
  const weights = p.weights ?? Array.from({ length: CONIFER_VARIANTS }, () => 1);
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const [smin, smax] = p.scale ?? [0.75, 1.2];
  const clump = p.clumping ?? 0.35;
  const sink = p.sink ?? 0.3;
  const tilt = p.tilt ?? 0.04;
  const rows: number[][] = weights.map(() => []);
  let count = 0;
  const ni = Math.ceil((x1 - x0) / cell);
  const nj = Math.ceil((z1 - z0) / cell);
  for (let j = 0; j < nj; j++)
    for (let i = 0; i < ni; i++) {
      const r = (salt: number) => hash2(i, j, p.seed * 7919 + salt);
      const x = x0 + (i + 0.1 + 0.8 * r(1)) * cell;
      const z = z0 + (j + 0.1 + 0.8 * r(2)) * cell;
      if (!inside(p.area, x, z)) continue;
      const stand = fbm2(x / 70, z / 70, 3, p.seed + 17);
      const keep = (1 - clump) + clump * Math.min(1, Math.max(0, (stand - 0.35) * 3.2));
      if (r(3) > keep * (p.accept?.(x, z) ?? 1)) continue;
      let pick = r(4) * total;
      let variant = 0;
      while (variant < weights.length - 1 && pick >= (weights[variant] as number)) pick -= weights[variant++] as number;
      // Bigger trees in the middle of a stand, smaller at its edge.
      const s = (smin + (smax - smin) * r(5)) * (0.85 + 0.3 * stand);
      const y = (p.heightAt?.(x, z) ?? 0) - sink * s;
      (rows[variant] as number[]).push(...coniferMatrix(x, y, z, r(6) * Math.PI * 2, s, s * (0.92 + 0.18 * r(7)), tilt * r(8), r(9) * Math.PI * 2));
      count++;
    }
  return { transforms: rows.map((row) => Float32Array.from(row)), count };
}

/** Merge scatters (and hand-placed matrices) into one set per variant. */
export function mergeConifers(...sets: ConiferScatter[]): ConiferScatter {
  const n = Math.max(...sets.map((s) => s.transforms.length));
  const transforms: Float32Array[] = [];
  for (let v = 0; v < n; v++) {
    const parts = sets.map((s) => s.transforms[v] ?? new Float32Array());
    const out = new Float32Array(parts.reduce((a, b) => a + b.length, 0));
    let o = 0;
    for (const part of parts) { out.set(part, o); o += part.length; }
    transforms.push(out);
  }
  return { transforms, count: sets.reduce((a, s) => a + s.count, 0) };
}

/** Hand-placed trees: `[variant, x, y, z, yaw, scale]` rows. */
export function coniferSingles(trees: readonly (readonly [number, number, number, number, number, number])[]): ConiferScatter {
  const rows: number[][] = Array.from({ length: CONIFER_VARIANTS }, () => []);
  for (const [v, x, y, z, yaw, s] of trees) (rows[v] as number[]).push(...coniferMatrix(x, y, z, yaw, s));
  return { transforms: rows.map((r) => Float32Array.from(r)), count: trees.length };
}

/**
 * Partition a scatter by plan distance from `eye`: [nearer than d0, d0 to d1, beyond d1].
 * Bind the parts to levels 0, 1 and 2 for a held or slowly moving view. Projected height
 * thresholds of the chain (CONIFER_LOD_SIZE) correspond to about 50 m and 400 m for a
 * 25 m tree at a 37 degree field of view.
 */
export function splitByDistance(set: ConiferScatter, eye: readonly [number, number, number], d0: number, d1: number): [ConiferScatter, ConiferScatter, ConiferScatter] {
  const parts: number[][][] = [[], [], []].map(() => set.transforms.map(() => [] as number[]));
  const counts = [0, 0, 0];
  set.transforms.forEach((t, v) => {
    for (let i = 0; i < t.length; i += 16) {
      const d = Math.hypot((t[i + 12] as number) - eye[0], (t[i + 14] as number) - eye[2]);
      const k = d < d0 ? 0 : d < d1 ? 1 : 2;
      for (let j = 0; j < 16; j++) (parts[k]?.[v] as number[]).push(t[i + j] as number);
      counts[k] = (counts[k] as number) + 1;
    }
  });
  return parts.map((p, k) => ({ transforms: p.map((row) => Float32Array.from(row)), count: counts[k] as number })) as unknown as [ConiferScatter, ConiferScatter, ConiferScatter];
}

export interface ConiferEntityOptions {
  /** Scene key prefix; entity keys are `<key>/<variant>`. */
  readonly key: string;
  /** The conifer Pack's id (conifer.pack.ts `CONIFER_PACKAGE`). */
  readonly packageId: Parameters<typeof AssetGuid.derive>[0];
  /**
   * How the set casts sun shadows: 'cards' draws the alpha-tested LOD chain into the shadow
   * maps (dappled light, the most cost); 'proxy' draws an opaque crown stand-in on render
   * layer 2 (keep layer 2 out of every camera's `cullMask`); 'none' casts nothing.
   */
  readonly shadow: 'cards' | 'proxy' | 'none';
  /**
   * 'chain' (default) binds the LOD-chain root and leaves the level to the renderer; 0, 1 or
   * 2 bind that level's mesh directly (2 is the impostor). Measured 2026-11-28: the GPU lane
   * does not pick levels per instance inside one `Instances` entity (aaa-lab/engine-designs/
   * OPEN.md), so a 7k-tree band on the chain drew full detail; split sets by distance with
   * `splitByDistance` and bind levels until that is fixed.
   */
  readonly level?: 'chain' | 0 | 1 | 2;
}

/** Scene entities for a scatter: one instanced LOD-chain entity per non-empty variant. */
export function coniferEntities(set: ConiferScatter, o: ConiferEntityOptions): [string, SceneEntity][] {
  const mesh = (key: string) => AssetGuid.format(AssetGuid.derive(o.packageId, key));
  const out: [string, SceneEntity][] = [];
  set.transforms.forEach((transforms, v) => {
    if (transforms.length === 0) return;
    out.push([`${o.key}/${v}`, {
      components: {
        Name: { value: `${o.key} ${v}` },
        Transform: { pos: [0, 0, 0] },
        MeshFilter: { assetHandle: mesh(o.level === undefined || o.level === 'chain' || o.level === 0 ? `mesh/conifer/${v}` : `mesh/conifer/${v}/lod${o.level}`) },
        MeshRenderer: { materials: [] },
        Instances: { transforms },
        ...(o.shadow === 'cards' ? {} : { ShadowParticipation: { cast: false, receive: true } }),
      },
    }]);
    if (o.shadow === 'proxy')
      out.push([`${o.key}/${v}/shadow`, {
        components: {
          Name: { value: `${o.key} ${v} shadow` },
          Transform: { pos: [0, 0, 0] },
          MeshFilter: { assetHandle: mesh(`mesh/conifer/${v}/shadow`) },
          // Layer 2 is in no camera's mask; shadow maps draw every layer.
          MeshRenderer: { materials: [], renderLayers: 2 },
          Instances: { transforms },
        },
      }]);
  });
  return out;
}

