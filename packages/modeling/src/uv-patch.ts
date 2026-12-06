import { err, ok, type Result } from '@forgeax/engine-types';
import { KERNEL_CORNER_CHANNELS, rustMeshEdgeConnectedFaceGroups } from '@forgeax/modeling-kernel';
import { maxOf, minOf } from './arrays';
import { invalidArgument as fail, failedPrecondition, type ModelingError } from './errors';
import { cross, length, sub, type Tuple3 } from './geom';
import type { CornerChannelName, EditMesh } from './mesh';
import type { CornerChannelView, EditMeshSoaViews } from './mesh-store';
import { kernelErrorToModelingError, type RustEditMeshStore } from './mesh-store-rust';
import { edgeConnectedFaces, joinedCornerEdge } from './mesh-topology';
import { storeFaceHalves, storePosition } from './model-rust-jobs';
import type { OpDiagnostic, RoleCounts } from './ops';

export const PATCH_UV_MODES = ['intrinsic', 'conformalScaled'] as const;
export type PatchUvMode = (typeof PATCH_UV_MODES)[number];

export interface FromPatchOptions {
  /** `intrinsic`: uv0 is the patch domain. `conformalScaled`: the domain in metres, one period for every group. */
  readonly mode: PatchUvMode;
  /** Material cell `[i, j]` added to uv0 (the P2-S1 zone rule), integers within +-1024, default `[0, 0]`. */
  readonly zone?: readonly [number, number];
  /** conformalScaled: metres per cell. Default: the largest patch extent, so no group leaves its cell. */
  readonly period?: number;
}

interface Group {
  readonly faces: readonly number[];
  area: number;
  lu: number;
  lv: number;
  min: [number, number];
  max: [number, number];
}

const DEGENERATE = 1e-12;
/** float32 keeps 14 bits of the local fraction at this cell index; beyond it uv0 loses its texel position. */
const MAX_CELL = 1024;

function validateFromPatchOptions(
  options: FromPatchOptions,
): Result<{ readonly zone: readonly [number, number] }, ModelingError> {
  if (!PATCH_UV_MODES.includes(options.mode))
    return fail('uv.fromPatch mode is intrinsic or conformalScaled', {
      code: 'mode',
      mode: options.mode,
    });
  const zone = options.zone ?? [0, 0];
  if (
    !Number.isInteger(zone[0]) ||
    !Number.isInteger(zone[1]) ||
    Math.abs(zone[0]) > MAX_CELL ||
    Math.abs(zone[1]) > MAX_CELL
  )
    return fail(`uv.fromPatch zone is an integer cell within +-${MAX_CELL}`, {
      code: 'zone',
      zone,
    });
  if (options.period !== undefined && !(Number.isFinite(options.period) && options.period > 0))
    return fail('uv.fromPatch period is a positive number of meters', {
      code: 'period',
      period: options.period,
    });
  if (options.period !== undefined && options.mode === 'intrinsic')
    return fail('uv.fromPatch period applies to conformalScaled only', {
      code: 'period',
      mode: options.mode,
    });
  return ok({ zone });
}

/** Area-weighted squared isoparm lengths of one face from its triangle fan: [area, |dP/ds|^2, |dP/dt|^2]. */
function faceMetricOnViews(
  v: EditMeshSoaViews,
  ch: CornerChannelView,
  f: number,
): readonly [number, number, number] {
  const halves = storeFaceHalves(v, f);
  const p = halves.map((h) => storePosition(v, v.hVert[h] ?? 0));
  const dim = ch.dim;
  let area = 0;
  let su = 0;
  let sv = 0;
  const h0 = halves[0] as number;
  const s0 = ch.values[h0 * dim] as number;
  const t0 = ch.values[h0 * dim + 1] as number;
  for (let k = 1; k + 1 < halves.length; k++) {
    const e1 = sub(p[k] as Tuple3, p[0] as Tuple3);
    const e2 = sub(p[k + 1] as Tuple3, p[0] as Tuple3);
    const a = length(cross(e1, e2)) / 2;
    const hk = halves[k] as number;
    const hk1 = halves[k + 1] as number;
    const ds1 = (ch.values[hk * dim] as number) - s0;
    const dt1 = (ch.values[hk * dim + 1] as number) - t0;
    const ds2 = (ch.values[hk1 * dim] as number) - s0;
    const dt2 = (ch.values[hk1 * dim + 1] as number) - t0;
    const det = ds1 * dt2 - dt1 * ds2;
    if (Math.abs(det) < DEGENERATE || a === 0) continue;
    const ps: Tuple3 = [
      (e1[0] * dt2 - e2[0] * dt1) / det,
      (e1[1] * dt2 - e2[1] * dt1) / det,
      (e1[2] * dt2 - e2[2] * dt1) / det,
    ];
    const pt: Tuple3 = [
      (e2[0] * ds1 - e1[0] * ds2) / det,
      (e2[1] * ds1 - e1[1] * ds2) / det,
      (e2[2] * ds1 - e1[2] * ds2) / det,
    ];
    area += a;
    su += a * (ps[0] * ps[0] + ps[1] * ps[1] + ps[2] * ps[2]);
    sv += a * (pt[0] * pt[0] + pt[1] * pt[1] + pt[2] * pt[2]);
  }
  return [area, su, sv];
}

function measureOnViews(
  v: EditMeshSoaViews,
  ch: CornerChannelView,
  faces: readonly number[],
): Group {
  const g: Group = {
    faces,
    area: 0,
    lu: 0,
    lv: 0,
    min: [Infinity, Infinity],
    max: [-Infinity, -Infinity],
  };
  let su = 0;
  let sv = 0;
  const dim = ch.dim;
  for (const f of faces) {
    const [a, u, vl] = faceMetricOnViews(v, ch, f);
    g.area += a;
    su += u;
    sv += vl;
    for (const h of storeFaceHalves(v, f)) {
      const s = ch.values[h * dim] as number;
      const t = ch.values[h * dim + 1] as number;
      g.min = [Math.min(g.min[0], s), Math.min(g.min[1], t)];
      g.max = [Math.max(g.max[0], s), Math.max(g.max[1], t)];
    }
  }
  if (g.area > 0) {
    g.lu = Math.sqrt(su / g.area);
    g.lv = Math.sqrt(sv / g.area);
  }
  return g;
}

function uvAreaOnViews(
  v: EditMeshSoaViews,
  uv0: CornerChannelView,
  faces: readonly number[],
): number {
  let area = 0;
  const dim = uv0.dim;
  for (const f of faces) {
    const halves = storeFaceHalves(v, f);
    const h0 = halves[0] as number;
    const a0 = uv0.values[h0 * dim] as number;
    const a1 = uv0.values[h0 * dim + 1] as number;
    for (let k = 1; k + 1 < halves.length; k++) {
      const hb = halves[k] as number;
      const hc = halves[k + 1] as number;
      const b0 = uv0.values[hb * dim] as number;
      const b1 = uv0.values[hb * dim + 1] as number;
      const c0 = uv0.values[hc * dim] as number;
      const c1 = uv0.values[hc * dim + 1] as number;
      area += Math.abs((b0 - a0) * (c1 - a1) - (c0 - a0) * (b1 - a1)) / 2;
    }
  }
  return area;
}

function collectPatchWrites(
  v: EditMeshSoaViews,
  ch: CornerChannelView,
  live: readonly Group[],
  mode: PatchUvMode,
  zone: readonly [number, number],
  period: number,
): Result<{ readonly h: number; readonly uv: [number, number] }[], ModelingError> {
  const writes: { h: number; uv: [number, number] }[] = [];
  const dim = ch.dim;
  for (const g of live) {
    for (const f of g.faces) {
      for (const h of storeFaceHalves(v, f)) {
        const s = ch.values[h * dim] as number;
        const t = ch.values[h * dim + 1] as number;
        const u = mode === 'intrinsic' ? s : ((s - g.min[0]) * g.lu) / period;
        const vv = mode === 'intrinsic' ? t : ((t - g.min[1]) * g.lv) / period;
        const uv: [number, number] = [zone[0] + u, zone[1] + vv];
        if (!Number.isFinite(Math.fround(uv[0])) || !Number.isFinite(Math.fround(uv[1]))) {
          return fail(
            'uv.fromPatch would write a non-finite uv0 (period too small for the domain)',
            {
              code: 'overflow',
              period,
            },
          );
        }
        writes.push({ h, uv });
      }
    }
  }
  return ok(writes);
}

function finishFromPatchDiagnostics(
  v: EditMeshSoaViews,
  uv0: CornerChannelView | undefined,
  live: readonly Group[],
  skipped: number,
  mode: PatchUvMode,
  period: number,
  diagnostics: OpDiagnostic[],
): RoleCounts {
  const density =
    uv0 === undefined ? [] : live.map((g) => Math.sqrt(uvAreaOnViews(v, uv0, g.faces) / g.area));
  const spread = density.length === 0 ? 1 : maxOf(density) / minOf(density);
  const patched = live.reduce((n, g) => n + g.faces.length, 0);
  if (skipped > 0)
    diagnostics.push({
      severity: 'warn',
      message: `uv.fromPatch: ${skipped} patch group(s) have a degenerate domain and keep their uv0`,
      detail: { code: 'degenerate-domain', skipped },
    });
  diagnostics.push({
    severity: 'info',
    message: `uv.fromPatch (${mode}) wrote uv0 of ${live.length} patch group(s), density spread ${spread.toFixed(3)}`,
    detail: {
      mode,
      groups: live.length,
      faces: patched,
      skipped,
      period,
      densitySpread: spread,
    },
  });
  return { patched };
}

function groupExtent(g: Group): number {
  return Math.max((g.max[0] - g.min[0]) * g.lu, (g.max[1] - g.min[1]) * g.lv);
}

/** Handle-resident `uv.fromPatch` directly on `RustEditMeshStore` (zero FXEM round-trip). */
export function uvFromPatchOnRustStore(
  store: RustEditMeshStore,
  faces: readonly number[],
  options: FromPatchOptions,
  diagnostics: OpDiagnostic[],
  channel: CornerChannelName = 'uv1',
): Result<RoleCounts, ModelingError> {
  const validated = validateFromPatchOptions(options);
  if (!validated.ok) return validated;
  if (faces.length === 0) return ok({ patched: 0 });
  const v = store.views();
  const ch = store.channelViews(channel);
  const missing =
    ch === undefined
      ? [...faces]
      : faces.filter((f) => storeFaceHalves(v, f).some((h) => (ch.set[h] ?? 0) === 0));
  if (ch === undefined || missing.length > 0)
    return failedPrecondition(
      `uv.fromPatch needs the patch domain in ${channel} (m.surface writes it)`,
      {
        code: 'no-patch-domain',
        carrier: channel,
        faces: missing.slice(0, 32),
      },
    );
  const channelId = KERNEL_CORNER_CHANNELS.indexOf(channel);
  const grouped = rustMeshEdgeConnectedFaceGroups(store.rustMesh, {
    faces,
    rule: { kind: 'joined-corner', channelId },
    order: 'input',
  });
  if (!grouped.ok) return err(kernelErrorToModelingError(grouped.error));
  const groups = grouped.value.map((list) => measureOnViews(v, ch, Array.from(list)));
  const live = groups.filter((g) => g.lu > 0 && g.lv > 0);
  const skipped = groups.length - live.length;
  const period =
    options.mode === 'intrinsic'
      ? 1
      : (options.period ?? (live.length === 0 ? 1 : maxOf(live.map(groupExtent))));
  const writes = collectPatchWrites(v, ch, live, options.mode, validated.value.zone, period);
  if (!writes.ok) return writes;
  for (const { h, uv } of writes.value) store.setCorner('uv0', h, uv);
  return ok(
    finishFromPatchDiagnostics(
      store.views(),
      store.channelViews('uv0'),
      live,
      skipped,
      options.mode,
      period,
      diagnostics,
    ),
  );
}

/**
 * Game UV from the stored patch domain (BK51): uv0 is rewritten per patch group (faces joined
 * through equal domain values), the domain channel is only read (`channel`: uv1, or the carrier
 * once BK56 `uv.lightmap` moved it), so `{ mode: 'surface' }` normals and the P2-S1 domain rule
 * are untouched. `intrinsic` keeps the domain; `conformalScaled` scales each group's domain by
 * its measured isoparm lengths and divides by one period, so every patch shares a texel density.
 */
export function uvFromPatch(
  mesh: EditMesh,
  faces: readonly number[],
  options: FromPatchOptions,
  diagnostics: OpDiagnostic[],
  channel: CornerChannelName = 'uv1',
): Result<RoleCounts, ModelingError> {
  const validated = validateFromPatchOptions(options);
  if (!validated.ok) return validated;
  if (faces.length === 0) return ok({ patched: 0 });
  const ch = mesh.channels.get(channel);
  const missing =
    ch === undefined
      ? [...faces]
      : faces.filter((f) => mesh.faceHalves(f).some((h) => (ch.set[h] ?? 0) === 0));
  if (ch === undefined || missing.length > 0)
    return failedPrecondition(
      `uv.fromPatch needs the patch domain in ${channel} (m.surface writes it)`,
      {
        code: 'no-patch-domain',
        carrier: channel,
        faces: missing.slice(0, 32),
      },
    );
  const v: EditMeshSoaViews = {
    memoryGeneration: 0,
    vertexHighWater: mesh.vertexHighWater,
    halfHighWater: mesh.halfHighWater,
    faceHighWater: mesh.faceHighWater,
    tagWords: mesh.tagWords,
    pos: mesh.pos,
    vGen: mesh.vGen,
    hVert: mesh.hVert,
    hNext: mesh.hNext,
    hPrev: mesh.hPrev,
    hFace: mesh.hFace,
    eFlags: mesh.eFlags,
    fHalf: mesh.fHalf,
    fLen: mesh.fLen,
    fGen: mesh.fGen,
    fMaterial: mesh.fMaterial,
    fLabel: mesh.fLabel,
    fRole: mesh.fRole,
    fFlags: mesh.fFlags,
    fTags: mesh.fTags,
  };
  const groups = edgeConnectedFaces(mesh, faces, joinedCornerEdge(mesh, channel)).map((list) =>
    measureOnViews(v, ch, list),
  );
  const live = groups.filter((g) => g.lu > 0 && g.lv > 0);
  const skipped = groups.length - live.length;
  const period =
    options.mode === 'intrinsic'
      ? 1
      : (options.period ?? (live.length === 0 ? 1 : maxOf(live.map(groupExtent))));
  const writes = collectPatchWrites(v, ch, live, options.mode, validated.value.zone, period);
  if (!writes.ok) return writes;
  for (const { h, uv } of writes.value) mesh.setCorner('uv0', h, uv);
  return ok(
    finishFromPatchDiagnostics(
      v,
      mesh.channels.get('uv0'),
      live,
      skipped,
      options.mode,
      period,
      diagnostics,
    ),
  );
}
