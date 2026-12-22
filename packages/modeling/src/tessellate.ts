import { type MeshAsset, ok, type Result } from '@forgeax/engine-types';
import {
  degenerateGeometry,
  failedPrecondition,
  invalidArgument,
  type ModelingError,
  modelingFailure,
} from './errors';
import type { ExportSidecar } from './finish';
import { add, cross, dot, length, normalize, scale, sub, type Tuple3 } from './geom';
import { EDGE_SHARP, NONE, nextPatchId } from './mesh';
import type { RustEditMeshStore } from './mesh-store-rust';
import { type Attribution, type RoleCounts, requireFinite, requireSegments } from './ops';

/** Optional analytic derivatives, explicit normal and UV override returned by `P(u, v)`. */
export interface SurfaceSample {
  readonly point: Tuple3;
  /** Optional analytic partial derivative dP/du. */
  readonly du?: Tuple3;
  /** Optional analytic partial derivative dP/dv. */
  readonly dv?: Tuple3;
  /** Optional explicit normal (required at poles where `du x dv` vanishes). */
  readonly normal?: Tuple3;
  /** Optional texture UV `[tu, tv]` at `(u, v)`. */
  readonly uv?: readonly [number, number];
}

export type ParametricSurfacePoint = Tuple3 | SurfaceSample;
export type ParametricSurfaceFn = (u: number, v: number) => ParametricSurfacePoint;

export type TessellateShellOffset = 'inward' | 'centered' | 'outward';

export interface TessellateOptions {
  /** Subdivisions across `u` (>= 1, default 16). */
  readonly across?: number;
  /** Subdivisions along `v` (>= 1, default 16). */
  readonly along?: number;
  /** Parameter domain `[u0, u1]` (default `[0, 1]`). */
  readonly domainU?: readonly [number, number];
  /** Parameter domain `[v0, v1]` (default `[0, 1]`). */
  readonly domainV?: readonly [number, number];
  /** Periodic seam closure across `u` (default false). */
  readonly closedU?: boolean;
  /** Periodic seam closure along `v` (default false). */
  readonly closedV?: boolean;
  /** Flip face winding and surface normal direction (default false). */
  readonly flip?: boolean;
  /** Explicit pole/endpoint normal provider when `du x dv` vanishes at a pole. */
  readonly poleNormal?: (u: number, v: number) => Tuple3 | undefined;
  /** Optional texture UV mapping `(u, v) => [tu, tv]`, independent of tracked surface domain. */
  readonly uv?: (u: number, v: number) => readonly [number, number];
  /** Optional vertex/corner RGBA or RGB color attachment `(u, v) => [r, g, b, a?]`. */
  readonly color?: (u: number, v: number) => readonly number[];
  /**
   * Optional shell thickness in meters (`number` or `(u, v) => number`). When provided,
   * generates a curved thin shell with front (`front`), back (`back`) and stitched rim (`side`) faces.
   */
  readonly thickness?: number | ((u: number, v: number) => number);
  /** Thin-shell offset relative to `P(u, v)` (default `'inward'`, keeping `P(u, v)` on the outer skin). */
  readonly shellOffset?: TessellateShellOffset;
  /** Optional cell visibility mask `(u, v) => boolean | number`; `false` or `<= 0` omits the cell. */
  readonly mask?: (u: number, v: number) => boolean | number;
  /** Record `(patchId, uNorm, vNorm)` in the independent `domain` corner channel (default true). */
  readonly trackDomain?: boolean;
  readonly label?: string;
  readonly tag?: string;
  readonly material?: string;
}

interface ValidatedGridNode {
  readonly u: number;
  readonly v: number;
  readonly su: number;
  readonly sv: number;
  readonly point: Tuple3;
  readonly analyticDu?: Tuple3;
  readonly analyticDv?: Tuple3;
  readonly explicitNormal?: Tuple3;
  readonly sampleUv?: readonly [number, number];
  normal: Tuple3;
  explicitPole: boolean;
  uv0: readonly [number, number];
  color?: readonly [number, number, number, number];
  thickness: number;
}

interface ValidatedTessellateConfig {
  readonly across: number;
  readonly along: number;
  readonly u0: number;
  readonly u1: number;
  readonly v0: number;
  readonly v1: number;
  readonly closedU: boolean;
  readonly closedV: boolean;
  readonly flip: boolean;
  readonly trackDomain: boolean;
  readonly shellOffset: TessellateShellOffset;
}

function checkTuple3(name: string, value: unknown): Result<Tuple3, ModelingError> {
  if (!Array.isArray(value) || value.length < 3) {
    return invalidArgument(`${name} is a 3D vector [x, y, z]`, { value });
  }
  const x = value[0] as number;
  const y = value[1] as number;
  const z = value[2] as number;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return invalidArgument(`${name} components are finite numbers`, { value });
  }
  return ok([x, y, z]);
}

function checkUv2(name: string, value: unknown): Result<readonly [number, number], ModelingError> {
  if (!Array.isArray(value) || value.length < 2) {
    return invalidArgument(`${name} is a 2D coordinate [u, v]`, { value });
  }
  const u = value[0] as number;
  const v = value[1] as number;
  if (!Number.isFinite(u) || !Number.isFinite(v)) {
    return invalidArgument(`${name} components are finite numbers`, { value });
  }
  return ok([u, v]);
}

function checkColor4(
  value: readonly number[],
): Result<readonly [number, number, number, number], ModelingError> {
  if (!Array.isArray(value) || (value.length !== 3 && value.length !== 4)) {
    return invalidArgument('color(u, v) returns 3 (RGB) or 4 (RGBA) numbers', { color: value });
  }
  const r = value[0] as number;
  const g = value[1] as number;
  const b = value[2] as number;
  const a = value.length === 4 ? (value[3] as number) : 1;
  if (![r, g, b, a].every((c) => Number.isFinite(c) && c >= 0 && c <= 1)) {
    return invalidArgument('color(u, v) components are finite numbers in [0, 1]', {
      color: value,
    });
  }
  return ok([r, g, b, a]);
}

function validateDomainPair(
  name: string,
  pair: readonly [number, number] | undefined,
): Result<readonly [number, number], ModelingError> {
  const [a, b] = pair ?? [0, 1];
  const ca = requireFinite(`${name}[0]`, a);
  if (!ca.ok) return ca;
  const cb = requireFinite(`${name}[1]`, b);
  if (!cb.ok) return cb;
  if (a === b) {
    return invalidArgument(`${name} spans a non-zero parameter interval`, {
      [name]: [a, b],
      range: [a, b],
    });
  }
  return ok([a, b]);
}

function validateConfig(
  surface: ParametricSurfaceFn,
  options: TessellateOptions,
): Result<ValidatedTessellateConfig, ModelingError> {
  if (typeof surface !== 'function') {
    return invalidArgument('tessellate requires a surface(u, v) evaluation function', {});
  }
  const closedU = options.closedU === true;
  const closedV = options.closedV === true;
  const acrossRes = requireSegments('across', options.across ?? 16, closedU ? 3 : 1);
  if (!acrossRes.ok) return acrossRes;
  const alongRes = requireSegments('along', options.along ?? 16, closedV ? 3 : 1);
  if (!alongRes.ok) return alongRes;
  const domU = validateDomainPair('domainU', options.domainU);
  if (!domU.ok) return domU;
  const domV = validateDomainPair('domainV', options.domainV);
  if (!domV.ok) return domV;
  const shellOffset = options.shellOffset ?? 'inward';
  if (shellOffset !== 'inward' && shellOffset !== 'centered' && shellOffset !== 'outward') {
    return invalidArgument("shellOffset is 'inward', 'centered' or 'outward'", { shellOffset });
  }
  return ok({
    across: acrossRes.value,
    along: alongRes.value,
    u0: domU.value[0],
    u1: domU.value[1],
    v0: domV.value[0],
    v1: domV.value[1],
    closedU,
    closedV,
    flip: options.flip === true,
    trackDomain: options.trackDomain !== false,
    shellOffset,
  });
}

function checkOptionalTuple3(
  label: string,
  value: Tuple3 | undefined,
): Result<Tuple3 | undefined, ModelingError> {
  if (value === undefined) return ok(undefined);
  return checkTuple3(label, value);
}

function parseSurfaceSample(raw: ParametricSurfacePoint): Result<
  {
    readonly point: Tuple3;
    readonly du?: Tuple3;
    readonly dv?: Tuple3;
    readonly normal?: Tuple3;
    readonly uv?: readonly [number, number];
  },
  ModelingError
> {
  if (Array.isArray(raw)) {
    const pt = checkTuple3('surface(u, v)', raw);
    return pt.ok ? ok({ point: pt.value }) : pt;
  }
  if (typeof raw !== 'object' || raw === null || !('point' in raw)) {
    return invalidArgument('surface(u, v) returns [x, y, z] or { point, du?, dv?, normal?, uv? }', {
      sample: raw,
    });
  }
  return parseSurfaceSampleObject(raw as SurfaceSample);
}

function parseSurfaceSampleObject(sample: SurfaceSample): Result<
  {
    readonly point: Tuple3;
    readonly du?: Tuple3;
    readonly dv?: Tuple3;
    readonly normal?: Tuple3;
    readonly uv?: readonly [number, number];
  },
  ModelingError
> {
  const pt = checkTuple3('surface(u, v).point', sample.point);
  if (!pt.ok) return pt;
  const du = checkOptionalTuple3('surface(u, v).du', sample.du);
  if (!du.ok) return du;
  const dv = checkOptionalTuple3('surface(u, v).dv', sample.dv);
  if (!dv.ok) return dv;
  const nrm = checkOptionalTuple3('surface(u, v).normal', sample.normal);
  if (!nrm.ok) return nrm;
  const uv = sample.uv === undefined ? ok(undefined) : checkUv2('surface(u, v).uv', sample.uv);
  if (!uv.ok) return uv;
  return ok({
    point: pt.value,
    ...(du.value === undefined ? {} : { du: du.value }),
    ...(dv.value === undefined ? {} : { dv: dv.value }),
    ...(nrm.value === undefined ? {} : { normal: nrm.value }),
    ...(uv.value === undefined ? {} : { uv: uv.value }),
  });
}

function finiteDifferenceU(
  grid: readonly (readonly ValidatedGridNode[])[],
  i: number,
  j: number,
  cfg: ValidatedTessellateConfig,
): Tuple3 {
  const cols = cfg.across;
  const duStep = (cfg.u1 - cfg.u0) / cols;
  const pt = (ci: number): Tuple3 =>
    ((grid[ci] as readonly ValidatedGridNode[])[j] as ValidatedGridNode).point;
  if (cfg.closedU) {
    const prev = (i - 1 + cols) % cols;
    const next = (i + 1) % cols;
    return scale(sub(pt(next), pt(prev)), 1 / (2 * duStep));
  }
  if (i > 0 && i < cols) {
    return scale(sub(pt(i + 1), pt(i - 1)), 1 / (2 * duStep));
  }
  if (i === 0) {
    if (cols >= 2) {
      const num = add(add(scale(pt(0), -3), scale(pt(1), 4)), scale(pt(2), -1));
      return scale(num, 1 / (2 * duStep));
    }
    return scale(sub(pt(1), pt(0)), 1 / duStep);
  }
  if (cols >= 2) {
    const num = add(add(scale(pt(cols), 3), scale(pt(cols - 1), -4)), scale(pt(cols - 2), 1));
    return scale(num, 1 / (2 * duStep));
  }
  return scale(sub(pt(cols), pt(cols - 1)), 1 / duStep);
}

function finiteDifferenceV(
  grid: readonly (readonly ValidatedGridNode[])[],
  i: number,
  j: number,
  cfg: ValidatedTessellateConfig,
): Tuple3 {
  const rows = cfg.along;
  const dvStep = (cfg.v1 - cfg.v0) / rows;
  const col = grid[i] as readonly ValidatedGridNode[];
  const pt = (rj: number): Tuple3 => (col[rj] as ValidatedGridNode).point;
  if (cfg.closedV) {
    const prev = (j - 1 + rows) % rows;
    const next = (j + 1) % rows;
    return scale(sub(pt(next), pt(prev)), 1 / (2 * dvStep));
  }
  if (j > 0 && j < rows) {
    return scale(sub(pt(j + 1), pt(j - 1)), 1 / (2 * dvStep));
  }
  if (j === 0) {
    if (rows >= 2) {
      const num = add(add(scale(pt(0), -3), scale(pt(1), 4)), scale(pt(2), -1));
      return scale(num, 1 / (2 * dvStep));
    }
    return scale(sub(pt(1), pt(0)), 1 / dvStep);
  }
  if (rows >= 2) {
    const num = add(add(scale(pt(rows), 3), scale(pt(rows - 1), -4)), scale(pt(rows - 2), 1));
    return scale(num, 1 / (2 * dvStep));
  }
  return scale(sub(pt(rows), pt(rows - 1)), 1 / dvStep);
}

function sampleOneGridNode(
  surface: ParametricSurfaceFn,
  options: TessellateOptions,
  evalThickness: ((u: number, v: number) => number) | undefined,
  u: number,
  v: number,
  su: number,
  sv: number,
  tolerance: number,
): Result<ValidatedGridNode, ModelingError> {
  const parsed = parseSurfaceSample(surface(u, v));
  if (!parsed.ok) return parsed;
  const s = parsed.value;
  let uv0: readonly [number, number] = s.uv ?? [su, sv];
  if (options.uv !== undefined) {
    const checkedUv = checkUv2('options.uv(u, v)', options.uv(u, v));
    if (!checkedUv.ok) return checkedUv;
    uv0 = checkedUv.value;
  }
  let color: readonly [number, number, number, number] | undefined;
  if (options.color !== undefined) {
    const checkedColor = checkColor4(options.color(u, v));
    if (!checkedColor.ok) return checkedColor;
    color = checkedColor.value;
  }
  let thickness = 0;
  if (evalThickness !== undefined) {
    thickness = evalThickness(u, v);
    if (!Number.isFinite(thickness) || thickness <= tolerance) {
      return invalidArgument('thickness is a finite number greater than tolerance', {
        reason: 'invalid-thickness',
        thickness,
        u,
        v,
        tolerance,
      });
    }
  }
  return ok({
    u,
    v,
    su,
    sv,
    point: s.point,
    ...(s.du === undefined ? {} : { analyticDu: s.du }),
    ...(s.dv === undefined ? {} : { analyticDv: s.dv }),
    ...(s.normal === undefined ? {} : { explicitNormal: s.normal }),
    ...(s.uv === undefined ? {} : { sampleUv: s.uv }),
    normal: [0, 0, 1],
    explicitPole: false,
    uv0,
    ...(color === undefined ? {} : { color }),
    thickness,
  });
}

function resolveGridNodeNormal(
  grid: ValidatedGridNode[][],
  i: number,
  j: number,
  options: TessellateOptions,
  cfg: ValidatedTessellateConfig,
  orientSign: number,
): Result<void, ModelingError> {
  const node = (grid[i] as ValidatedGridNode[])[j] as ValidatedGridNode;
  const du = node.analyticDu ?? finiteDifferenceU(grid, i, j, cfg);
  const dv = node.analyticDv ?? finiteDifferenceV(grid, i, j, cfg);
  const crossed = scale(cross(du, dv), orientSign);
  const crossedLen = length(crossed);
  if (crossedLen > 1e-12 && node.explicitNormal === undefined) {
    node.normal = scale(crossed, 1 / crossedLen);
    return ok(undefined);
  }
  let explicit = node.explicitNormal;
  if (explicit === undefined && options.poleNormal !== undefined) {
    const candidate = options.poleNormal(node.u, node.v);
    if (candidate !== undefined) {
      const checkedPole = checkTuple3('poleNormal(u, v)', candidate);
      if (!checkedPole.ok) return checkedPole;
      explicit = checkedPole.value;
    }
  }
  if (explicit === undefined || length(explicit) <= 1e-12) {
    return degenerateGeometry(
      'surface tangents span a non-degenerate normal, or an explicit pole normal is supplied',
      {
        reason: 'surface-pole-or-degenerate',
        u: node.u,
        v: node.v,
        grid: [i, j],
        rangeU: [cfg.u0, cfg.u1],
        rangeV: [cfg.v0, cfg.v1],
      },
      'provide SurfaceSample.normal or options.poleNormal at poles where dP/du x dP/dv vanishes',
    );
  }
  node.normal = scale(normalize(explicit), cfg.flip ? -1 : 1);
  node.explicitPole = crossedLen <= 1e-12;
  return ok(undefined);
}

function sampleSurfaceGrid(
  surface: ParametricSurfaceFn,
  options: TessellateOptions,
  cfg: ValidatedTessellateConfig,
  tolerance: number,
): Result<ValidatedGridNode[][], ModelingError> {
  const grid: ValidatedGridNode[][] = [];
  const evalThickness =
    typeof options.thickness === 'function'
      ? options.thickness
      : options.thickness !== undefined
        ? () => options.thickness as number
        : undefined;

  for (let i = 0; i <= cfg.across; i++) {
    const su = i / cfg.across;
    const u = cfg.u0 + (cfg.u1 - cfg.u0) * su;
    const col: ValidatedGridNode[] = [];
    for (let j = 0; j <= cfg.along; j++) {
      const sv = j / cfg.along;
      const v = cfg.v0 + (cfg.v1 - cfg.v0) * sv;
      const nodeRes = sampleOneGridNode(surface, options, evalThickness, u, v, su, sv, tolerance);
      if (!nodeRes.ok) return nodeRes;
      col.push(nodeRes.value);
    }
    grid.push(col);
  }

  const orientSign = (cfg.flip ? -1 : 1) * Math.sign((cfg.u1 - cfg.u0) * (cfg.v1 - cfg.v0));
  for (let i = 0; i <= cfg.across; i++) {
    for (let j = 0; j <= cfg.along; j++) {
      const nRes = resolveGridNodeNormal(grid, i, j, options, cfg, orientSign);
      if (!nRes.ok) return nRes;
    }
  }
  return ok(grid);
}

function cellPassesMask(
  mask: ((u: number, v: number) => boolean | number) | undefined,
  uMid: number,
  vMid: number,
): Result<boolean, ModelingError> {
  if (mask === undefined) return ok(true);
  const res = mask(uMid, vMid);
  if (typeof res === 'boolean') return ok(res);
  if (typeof res === 'number' && Number.isFinite(res)) return ok(res > 0);
  return invalidArgument('mask(u, v) returns a boolean or finite number', {
    u: uMid,
    v: vMid,
    value: res,
  });
}

function validatePoleTriangleCell(
  corners: readonly [ValidatedGridNode, ValidatedGridNode, ValidatedGridNode, ValidatedGridNode],
  colIdx: 0 | 1 | 2 | 3,
  avgNormal: Tuple3,
  tolSq: number,
  cellDetail: Record<string, unknown>,
): Result<{ readonly collapsedEdge: 0 | 1 | 2 | 3 }, ModelingError> {
  const tri = [0, 1, 2, 3].filter((k) => k !== (colIdx + 1) % 4);
  const pA = (corners[tri[0] as number] as ValidatedGridNode).point;
  const pB = (corners[tri[1] as number] as ValidatedGridNode).point;
  const pC = (corners[tri[2] as number] as ValidatedGridNode).point;
  const nTri = cross(sub(pB, pA), sub(pC, pA));
  if (length(nTri) * 0.5 <= tolSq) {
    return degenerateGeometry('pole triangle cell has non-zero area', {
      reason: 'degenerate-cell',
      ...cellDetail,
    });
  }
  if (length(avgNormal) > 1e-9 && dot(normalize(nTri), avgNormal) < -0.25) {
    return degenerateGeometry('surface cell does not fold over or invert against its normal', {
      reason: 'surface-foldover',
      ...cellDetail,
    });
  }
  return ok({ collapsedEdge: colIdx });
}

function validateQuadCell(
  corners: readonly [ValidatedGridNode, ValidatedGridNode, ValidatedGridNode, ValidatedGridNode],
  avgNormal: Tuple3,
  tolSq: number,
  cellDetail: Record<string, unknown>,
): Result<{ readonly collapsedEdge?: 0 | 1 | 2 | 3 }, ModelingError> {
  const [c0, c1, c2, c3] = corners;
  const nA = cross(sub(c1.point, c0.point), sub(c2.point, c0.point));
  const nB = cross(sub(c2.point, c0.point), sub(c3.point, c0.point));
  if (length(nA) * 0.5 <= tolSq || length(nB) * 0.5 <= tolSq) {
    return degenerateGeometry('surface quad cell has non-zero triangle areas', {
      reason: 'degenerate-cell',
      ...cellDetail,
    });
  }
  const unitA = normalize(nA);
  const unitB = normalize(nB);
  const avgFlipped =
    length(avgNormal) > 1e-9 && (dot(unitA, avgNormal) < -0.25 || dot(unitB, avgNormal) < -0.25);
  if (dot(unitA, unitB) < -0.5 || avgFlipped) {
    return degenerateGeometry('surface cell does not fold over itself', {
      reason: 'surface-foldover',
      ...cellDetail,
    });
  }
  return ok({});
}

function validateCellGeometry(
  n00: ValidatedGridNode,
  n10: ValidatedGridNode,
  n11: ValidatedGridNode,
  n01: ValidatedGridNode,
  i: number,
  j: number,
  flipWinding: boolean,
  tolerance: number,
): Result<{ readonly collapsedEdge?: 0 | 1 | 2 | 3 }, ModelingError> {
  const corners: [ValidatedGridNode, ValidatedGridNode, ValidatedGridNode, ValidatedGridNode] =
    flipWinding ? [n00, n01, n11, n10] : [n00, n10, n11, n01];
  const [c0, c1, c2, c3] = corners;
  const edgeCollapsed = [
    length(sub(c1.point, c0.point)) <= tolerance && (c0.explicitPole || c1.explicitPole),
    length(sub(c2.point, c1.point)) <= tolerance && (c1.explicitPole || c2.explicitPole),
    length(sub(c3.point, c2.point)) <= tolerance && (c2.explicitPole || c3.explicitPole),
    length(sub(c0.point, c3.point)) <= tolerance && (c3.explicitPole || c0.explicitPole),
  ];
  const collapsedIndices = edgeCollapsed
    .map((flag, idx) => (flag ? idx : -1))
    .filter((idx) => idx >= 0);
  const cellDetail = { cell: [i, j], u: [n00.u, n10.u], v: [n00.v, n01.v] };
  if (collapsedIndices.length > 1) {
    return degenerateGeometry('at most one pole edge collapses per surface cell', {
      reason: 'degenerate-cell',
      ...cellDetail,
    });
  }
  const avgNormal = normalize(add(add(c0.normal, c1.normal), add(c2.normal, c3.normal)));
  const tolSq = tolerance * tolerance;
  if (collapsedIndices.length === 1) {
    return validatePoleTriangleCell(
      corners,
      collapsedIndices[0] as 0 | 1 | 2 | 3,
      avgNormal,
      tolSq,
      cellDetail,
    );
  }
  return validateQuadCell(corners, avgNormal, tolSq, cellDetail);
}

function setFaceAttributionAndCorners(
  store: RustEditMeshStore,
  faceId: number,
  attribution: Attribution,
  roleId: number,
  nodes: readonly ValidatedGridNode[],
  patchId: number | undefined,
): void {
  const v = store.views();
  v.fLabel[faceId] = attribution.label;
  v.fRole[faceId] = roleId;
  if (attribution.tag >= 0) {
    const word = attribution.tag >>> 5;
    v.fTags[faceId * v.tagWords + word] =
      (v.fTags[faceId * v.tagWords + word] ?? 0) | (1 << (attribution.tag & 31));
  }
  const halves: number[] = [];
  let h = v.fHalf[faceId] ?? NONE;
  for (let k = 0; k < nodes.length && h !== NONE; k++) {
    halves.push(h);
    h = v.hNext[h] ?? NONE;
  }
  for (let k = 0; k < halves.length; k++) {
    const hk = halves[k] as number;
    const node = nodes[k] as ValidatedGridNode;
    store.setCorner('uv0', hk, node.uv0);
    if (patchId !== undefined) {
      store.setCorner('domain', hk, [patchId, node.su, node.sv]);
    }
    if (node.color !== undefined) {
      store.setCorner('color', hk, node.color);
    }
  }
}

function markBoundaryRimEdgesSharp(
  store: RustEditMeshStore,
  rimFaces: readonly number[],
  frontFaces: ReadonlySet<number>,
  backFaces: ReadonlySet<number>,
): void {
  const v = store.views();
  for (const rf of rimFaces) {
    const start = v.fHalf[rf] ?? NONE;
    if (start === NONE) continue;
    let h = start;
    do {
      const oppFace = v.hFace[h ^ 1] ?? NONE;
      if (frontFaces.has(oppFace) || backFaces.has(oppFace)) {
        const edgeId = h >>> 1;
        v.eFlags[edgeId] = (v.eFlags[edgeId] ?? 0) | EDGE_SHARP;
      }
      h = v.hNext[h] ?? NONE;
    } while (h !== start && h !== NONE);
  }
}

interface ActiveCellPlan {
  readonly activeMask: boolean[][];
  readonly collapsedPole: (0 | 1 | 2 | 3 | undefined)[][];
}

function planActiveSurfaceCells(
  grid: ValidatedGridNode[][],
  options: TessellateOptions,
  cfg: ValidatedTessellateConfig,
  flipWinding: boolean,
  tolerance: number,
): Result<ActiveCellPlan, ModelingError> {
  const activeMask: boolean[][] = Array.from({ length: cfg.across }, () =>
    new Array<boolean>(cfg.along).fill(false),
  );
  const collapsedPole: (0 | 1 | 2 | 3 | undefined)[][] = Array.from({ length: cfg.across }, () =>
    new Array<0 | 1 | 2 | 3 | undefined>(cfg.along).fill(undefined),
  );
  let activeCount = 0;
  for (let i = 0; i < cfg.across; i++) {
    for (let j = 0; j < cfg.along; j++) {
      const n00 = (grid[i] as ValidatedGridNode[])[j] as ValidatedGridNode;
      const n10 = (grid[i + 1] as ValidatedGridNode[])[j] as ValidatedGridNode;
      const n11 = (grid[i + 1] as ValidatedGridNode[])[j + 1] as ValidatedGridNode;
      const n01 = (grid[i] as ValidatedGridNode[])[j + 1] as ValidatedGridNode;
      const keep = cellPassesMask(options.mask, 0.5 * (n00.u + n10.u), 0.5 * (n00.v + n01.v));
      if (!keep.ok) return keep;
      if (!keep.value) continue;
      const validCell = validateCellGeometry(n00, n10, n11, n01, i, j, flipWinding, tolerance);
      if (!validCell.ok) return validCell;
      (activeMask[i] as boolean[])[j] = true;
      (collapsedPole[i] as (0 | 1 | 2 | 3 | undefined)[])[j] = validCell.value.collapsedEdge;
      activeCount++;
    }
  }
  if (activeCount === 0) {
    return modelingFailure(
      'model-op-no-effect',
      'tessellate produces at least one active cell after mask evaluation',
      { reason: 'empty-mask', across: cfg.across, along: cfg.along },
    );
  }
  return ok({ activeMask, collapsedPole });
}

interface BoundaryEdgeEntry {
  readonly topA: number;
  readonly topB: number;
  readonly botA: number;
  readonly botB: number;
  readonly nodeA: ValidatedGridNode;
  readonly nodeB: ValidatedGridNode;
}

interface CellCorner {
  readonly t: number;
  readonly b: number;
  readonly n: ValidatedGridNode;
}

function createStoreVertexAllocator(
  store: RustEditMeshStore,
  grid: ValidatedGridNode[][],
  cfg: ValidatedTessellateConfig,
  hasShell: boolean,
  tolerance: number,
): (gi: number, gj: number) => readonly [number, number] {
  const colsVerts = cfg.closedU ? cfg.across : cfg.across + 1;
  const rowsVerts = cfg.closedV ? cfg.along : cfg.along + 1;
  const topVerts: number[][] = Array.from({ length: colsVerts }, () =>
    new Array<number>(rowsVerts).fill(NONE),
  );
  const botVerts: number[][] = Array.from({ length: colsVerts }, () =>
    new Array<number>(rowsVerts).fill(NONE),
  );
  const weldMap = new Map<string, number>();
  const qScale = Math.max(1e-9, tolerance * 0.1);
  const weldedVert = (vid: number): number => {
    const v = store.views();
    const qx = Math.round((v.pos[vid * 3] ?? 0) / qScale);
    const qy = Math.round((v.pos[vid * 3 + 1] ?? 0) / qScale);
    const qz = Math.round((v.pos[vid * 3 + 2] ?? 0) / qScale);
    const key = `${qx},${qy},${qz}`;
    const existing = weldMap.get(key);
    if (existing !== undefined) return existing;
    weldMap.set(key, vid);
    return vid;
  };
  const topShiftFor = (t: number): number =>
    cfg.shellOffset === 'outward' ? t : cfg.shellOffset === 'centered' ? 0.5 * t : 0;

  return (gi: number, gj: number): readonly [number, number] => {
    const wi = cfg.closedU ? gi % cfg.across : gi;
    const wj = cfg.closedV ? gj % cfg.along : gj;
    let tv = (topVerts[wi] as number[])[wj] as number;
    let bv = (botVerts[wi] as number[])[wj] as number;
    if (tv === NONE) {
      const node = (grid[wi] as ValidatedGridNode[])[wj] as ValidatedGridNode;
      if (!hasShell) {
        tv = store.addVertex(node.point[0], node.point[1], node.point[2]);
      } else {
        const topShift = topShiftFor(node.thickness);
        const pTop = add(node.point, scale(node.normal, topShift));
        const pBot = add(node.point, scale(node.normal, topShift - node.thickness));
        tv = store.addVertex(pTop[0], pTop[1], pTop[2]);
        bv = store.addVertex(pBot[0], pBot[1], pBot[2]);
        (botVerts[wi] as number[])[wj] = bv;
      }
      (topVerts[wi] as number[])[wj] = tv;
    }
    return [weldedVert(tv), hasShell ? weldedVert(bv) : NONE];
  };
}

function recordShellBoundaryEdges(
  emitCorners: readonly CellCorner[],
  boundaryDirected: Map<string, BoundaryEdgeEntry>,
): void {
  for (let k = 0; k < emitCorners.length; k++) {
    const ca = emitCorners[k] as CellCorner;
    const cb = emitCorners[(k + 1) % emitCorners.length] as CellCorner;
    if (ca.t === cb.t) continue;
    const revKey = `${cb.t}:${ca.t}`;
    if (boundaryDirected.has(revKey)) {
      boundaryDirected.delete(revKey);
    } else {
      boundaryDirected.set(`${ca.t}:${cb.t}`, {
        topA: ca.t,
        topB: cb.t,
        botA: ca.b,
        botB: cb.b,
        nodeA: ca.n,
        nodeB: cb.n,
      });
    }
  }
}

function emitShellBoundaryRims(
  store: RustEditMeshStore,
  boundaryDirected: ReadonlyMap<string, BoundaryEdgeEntry>,
  attribution: Attribution,
  sideRole: number,
  frontFaceSet: ReadonlySet<number>,
  backFaceSet: ReadonlySet<number>,
): Result<number, ModelingError> {
  const rimFaces: number[] = [];
  for (const edge of boundaryDirected.values()) {
    const collapsed = edge.botA === edge.botB;
    const loop = collapsed
      ? [edge.topB, edge.topA, edge.botA]
      : [edge.topB, edge.topA, edge.botA, edge.botB];
    const nodes = collapsed
      ? [edge.nodeB, edge.nodeA, edge.nodeA]
      : [edge.nodeB, edge.nodeA, edge.nodeA, edge.nodeB];
    const rimAdded = store.addFace(loop, attribution.material);
    if (!rimAdded.ok) return rimAdded;
    setFaceAttributionAndCorners(store, rimAdded.value, attribution, sideRole, nodes, undefined);
    rimFaces.push(rimAdded.value);
  }
  markBoundaryRimEdgesSharp(store, rimFaces, frontFaceSet, backFaceSet);
  return ok(rimFaces.length);
}

function buildCellCorners(
  grid: ValidatedGridNode[][],
  i: number,
  j: number,
  flipWinding: boolean,
  colEdge: 0 | 1 | 2 | 3 | undefined,
  getVertPair: (gi: number, gj: number) => readonly [number, number],
): readonly CellCorner[] {
  const n00 = (grid[i] as ValidatedGridNode[])[j] as ValidatedGridNode;
  const n10 = (grid[i + 1] as ValidatedGridNode[])[j] as ValidatedGridNode;
  const n11 = (grid[i + 1] as ValidatedGridNode[])[j + 1] as ValidatedGridNode;
  const n01 = (grid[i] as ValidatedGridNode[])[j + 1] as ValidatedGridNode;
  const [t00, b00] = getVertPair(i, j);
  const [t10, b10] = getVertPair(i + 1, j);
  const [t11, b11] = getVertPair(i + 1, j + 1);
  const [t01, b01] = getVertPair(i, j + 1);
  const c00: CellCorner = { t: t00, b: b00, n: n00 };
  const c10: CellCorner = { t: t10, b: b10, n: n10 };
  const c11: CellCorner = { t: t11, b: b11, n: n11 };
  const c01: CellCorner = { t: t01, b: b01, n: n01 };
  const raw = flipWinding ? [c00, c01, c11, c10] : [c00, c10, c11, c01];
  return colEdge === undefined ? raw : raw.filter((_, idx) => idx !== (colEdge + 1) % 4);
}

/**
 * Tessellate a functional parametric surface `P(u, v)` directly into a `RustEditMeshStore`,
 * optionally building a curved thin shell (`thickness`), applying `mask` and `color`, and
 * recording `(patchId, uNorm, vNorm)` in the independent `domain` corner channel.
 */
export function runTessellateOnRustStore(
  store: RustEditMeshStore,
  surface: ParametricSurfaceFn,
  options: TessellateOptions,
  attribution: Attribution,
  tolerance: number,
): Result<{ readonly roles: RoleCounts; readonly patchId?: number }, ModelingError> {
  const cfgRes = validateConfig(surface, options);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;
  const gridRes = sampleSurfaceGrid(surface, options, cfg, tolerance);
  if (!gridRes.ok) return gridRes;
  const grid = gridRes.value;

  const flipWinding = (cfg.flip ? -1 : 1) * Math.sign((cfg.u1 - cfg.u0) * (cfg.v1 - cfg.v0)) < 0;
  const planRes = planActiveSurfaceCells(grid, options, cfg, flipWinding, tolerance);
  if (!planRes.ok) return planRes;
  const { activeMask, collapsedPole } = planRes.value;

  const hasShell = options.thickness !== undefined;
  const patchId = cfg.trackDomain
    ? nextPatchId(store.channelViews('domain'), store.views().halfHighWater)
    : undefined;
  const getVertPair = createStoreVertexAllocator(store, grid, cfg, hasShell, tolerance);
  const frontRole = store.internRole(hasShell ? 'front' : 'surface');
  const backRole = hasShell ? store.internRole('back') : frontRole;
  const sideRole = hasShell ? store.internRole('side') : frontRole;
  const frontFaceSet = new Set<number>();
  const backFaceSet = new Set<number>();
  const boundaryDirected = new Map<string, BoundaryEdgeEntry>();

  for (let i = 0; i < cfg.across; i++) {
    for (let j = 0; j < cfg.along; j++) {
      if (!(activeMask[i] as boolean[])[j]) continue;
      const emitCorners = buildCellCorners(
        grid,
        i,
        j,
        flipWinding,
        (collapsedPole[i] as (0 | 1 | 2 | 3 | undefined)[])[j],
        getVertPair,
      );
      const topAdded = store.addFace(
        emitCorners.map((c) => c.t),
        attribution.material,
      );
      if (!topAdded.ok) return topAdded;
      setFaceAttributionAndCorners(
        store,
        topAdded.value,
        attribution,
        frontRole,
        emitCorners.map((c) => c.n),
        patchId,
      );
      frontFaceSet.add(topAdded.value);

      if (hasShell) {
        const rev = [...emitCorners].reverse();
        const botAdded = store.addFace(
          rev.map((c) => c.b),
          attribution.material,
        );
        if (!botAdded.ok) return botAdded;
        setFaceAttributionAndCorners(
          store,
          botAdded.value,
          attribution,
          backRole,
          rev.map((c) => c.n),
          patchId,
        );
        backFaceSet.add(botAdded.value);
        recordShellBoundaryEdges(emitCorners, boundaryDirected);
      }
    }
  }

  let sideCount = 0;
  if (hasShell) {
    const rimRes = emitShellBoundaryRims(
      store,
      boundaryDirected,
      attribution,
      sideRole,
      frontFaceSet,
      backFaceSet,
    );
    if (!rimRes.ok) return rimRes;
    sideCount = rimRes.value;
  }

  const roles: RoleCounts = hasShell
    ? {
        front: frontFaceSet.size,
        back: backFaceSet.size,
        ...(sideCount > 0 ? { side: sideCount } : {}),
      }
    : { surface: frontFaceSet.size };
  return ok({ roles, ...(patchId === undefined ? {} : { patchId }) });
}

function barycentric2D(
  u: number,
  v: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  u2: number,
  v2: number,
): readonly [number, number, number] | undefined {
  const det = (v1 - v2) * (u0 - u2) + (u2 - u1) * (v0 - v2);
  if (Math.abs(det) <= 1e-14) return undefined;
  const w0 = ((v1 - v2) * (u - u2) + (u2 - u1) * (v - v2)) / det;
  const w1 = ((v2 - v0) * (u - u2) + (u0 - u2) * (v - v2)) / det;
  const w2 = 1 - w0 - w1;
  return [w0, w1, w2];
}

export interface DomainAttachmentMatch {
  readonly point: Tuple3;
  readonly normal: Tuple3;
  readonly triangle: number;
  readonly patchId: number;
  readonly role?: string;
  readonly barycentric: readonly [number, number, number];
}

export type DomainLookupSidecar = Pick<
  ExportSidecar,
  'vertexDomain' | 'triangleFace' | 'faceRole' | 'roleNames'
> & {
  readonly cornerDomain?: Float32Array;
};

interface DomainCandidateHit {
  outside: number;
  readonly roleIdx: number;
  readonly roleName: string;
  match: DomainAttachmentMatch;
}

interface ValidatedDomainLookup {
  readonly pos: Float32Array;
  readonly nrm: Float32Array | undefined;
  readonly indices: Uint16Array | Uint32Array;
  readonly cornerDom: Float32Array | undefined;
  readonly vertDom: Float32Array | undefined;
  readonly roleIdx: number;
}

function validateDomainLookupInputs(
  mesh: MeshAsset,
  sidecar: DomainLookupSidecar,
  u: number,
  v: number,
  options: { readonly patchId?: number; readonly role?: string },
): Result<ValidatedDomainLookup, ModelingError> {
  if (!Number.isFinite(u) || !Number.isFinite(v)) {
    return invalidArgument('lookupSurfaceDomain requires finite (u, v) domain coordinates', {
      reason: 'invalid-domain-coordinates',
      u,
      v,
    });
  }
  if (
    options.patchId !== undefined &&
    (!Number.isInteger(options.patchId) || options.patchId < 0)
  ) {
    return invalidArgument('lookupSurfaceDomain patchId is a non-negative integer', {
      reason: 'invalid-patch-id',
      patchId: options.patchId,
    });
  }
  const pos = mesh.attributes.position;
  const indices = mesh.indices;
  const cornerDom = sidecar.cornerDomain;
  const vertDom = sidecar.vertexDomain;
  if (
    !(pos instanceof Float32Array) ||
    indices === undefined ||
    (cornerDom === undefined && vertDom === undefined)
  ) {
    return failedPrecondition(
      'exported surface mesh carries tracked surface domain and indexed positions',
      { reason: 'missing-vertex-domain' },
    );
  }
  let roleIdx = -1;
  if (options.role !== undefined) {
    roleIdx = options.role.length > 0 ? sidecar.roleNames.indexOf(options.role) : -1;
    if (roleIdx < 0) {
      return invalidArgument('lookupSurfaceDomain role exists on the exported surface mesh', {
        reason: 'unknown-role',
        role: options.role,
        availableRoles: sidecar.roleNames.filter((name) => name.length > 0),
      });
    }
  }
  const rawNrm = mesh.attributes.normal;
  return ok({
    pos,
    nrm: rawNrm instanceof Float32Array ? rawNrm : undefined,
    indices,
    cornerDom,
    vertDom,
    roleIdx,
  });
}

function readTriangleDomainCorners(
  t: number,
  i0: number,
  i1: number,
  i2: number,
  cornerDom: Float32Array | undefined,
  vertDom: Float32Array | undefined,
): readonly [number, number, number, number, number, number, number] | undefined {
  const src = cornerDom ?? (vertDom as Float32Array);
  const b0 = cornerDom !== undefined ? t * 9 : i0 * 3;
  const b1 = cornerDom !== undefined ? t * 9 + 3 : i1 * 3;
  const b2 = cornerDom !== undefined ? t * 9 + 6 : i2 * 3;
  const p0 = Math.round(src[b0] as number);
  const p1 = Math.round(src[b1] as number);
  const p2 = Math.round(src[b2] as number);
  if (!Number.isFinite(p0) || p0 < 0 || p0 !== p1 || p1 !== p2) return undefined;
  return [
    p0,
    src[b0 + 1] as number,
    src[b0 + 2] as number,
    src[b1 + 1] as number,
    src[b1 + 2] as number,
    src[b2 + 1] as number,
    src[b2 + 2] as number,
  ];
}

function interpolateVec3AtBary(
  arr: Float32Array,
  i0: number,
  i1: number,
  i2: number,
  bary: readonly [number, number, number],
): Tuple3 {
  const [w0, w1, w2] = bary;
  return [
    (arr[i0 * 3] as number) * w0 + (arr[i1 * 3] as number) * w1 + (arr[i2 * 3] as number) * w2,
    (arr[i0 * 3 + 1] as number) * w0 +
      (arr[i1 * 3 + 1] as number) * w1 +
      (arr[i2 * 3 + 1] as number) * w2,
    (arr[i0 * 3 + 2] as number) * w0 +
      (arr[i1 * 3 + 2] as number) * w1 +
      (arr[i2 * 3 + 2] as number) * w2,
  ];
}

function recordDomainCandidate(targets: DomainCandidateHit[], next: DomainCandidateHit): void {
  for (let k = 0; k < targets.length; k++) {
    const cur = targets[k] as DomainCandidateHit;
    const sameSurface = cur.match.patchId === next.match.patchId && cur.roleIdx === next.roleIdx;
    if (
      sameSurface &&
      length(sub(cur.match.point, next.match.point)) <= 1e-5 &&
      dot(cur.match.normal, next.match.normal) >= 0
    ) {
      if (next.outside < cur.outside) {
        targets[k] = next;
      }
      return;
    }
  }
  targets.push(next);
}

/**
 * Recover the 3D position and normal on an exported surface mesh at normalized domain
 * coordinates `(u, v)` by barycentric interpolation inside the tracked `(patchId, u, v)`
 * corner-domain triangle (invariant to texture `uv0` flips, repacking, or seam vertex welding).
 */
export function lookupSurfaceDomain(
  mesh: MeshAsset,
  sidecar: DomainLookupSidecar,
  u: number,
  v: number,
  options: { readonly patchId?: number; readonly role?: string } = {},
): Result<DomainAttachmentMatch, ModelingError> {
  const checked = validateDomainLookupInputs(mesh, sidecar, u, v, options);
  if (!checked.ok) return checked;
  const { pos, nrm, indices, cornerDom, vertDom, roleIdx } = checked.value;
  const triCount = Math.floor(indices.length / 3);
  const targets: DomainCandidateHit[] = [];

  for (let t = 0; t < triCount; t++) {
    const faceId = sidecar.triangleFace[t];
    const triRoleIdx = faceId !== undefined && faceId >= 0 ? (sidecar.faceRole[faceId] ?? 0) : 0;
    if (roleIdx >= 0 && triRoleIdx !== roleIdx) continue;

    const i0 = indices[t * 3] as number;
    const i1 = indices[t * 3 + 1] as number;
    const i2 = indices[t * 3 + 2] as number;
    const domTri = readTriangleDomainCorners(t, i0, i1, i2, cornerDom, vertDom);
    if (domTri === undefined) continue;
    const [patchId, u0, v0, u1, v1, u2, v2] = domTri;
    if (options.patchId !== undefined && patchId !== options.patchId) continue;

    const bary = barycentric2D(u, v, u0, v0, u1, v1, u2, v2);
    if (bary === undefined) continue;
    const outside = Math.max(0, -bary[0], -bary[1], -bary[2]);
    if (outside > 1e-4) continue;

    const point = interpolateVec3AtBary(pos, i0, i1, i2, bary);
    const rawN: Tuple3 =
      nrm !== undefined ? interpolateVec3AtBary(nrm, i0, i1, i2, bary) : [0, 0, 1];
    const roleName = sidecar.roleNames[triRoleIdx] ?? '';
    recordDomainCandidate(targets, {
      outside,
      roleIdx: triRoleIdx,
      roleName,
      match: {
        point,
        normal: length(rawN) > 1e-12 ? normalize(rawN) : [0, 0, 1],
        triangle: t,
        patchId,
        ...(roleName.length > 0 ? { role: roleName } : {}),
        barycentric: bary,
      },
    });
  }

  return finalizeDomainLookupTargets(targets, u, v, options);
}

function finalizeDomainLookupTargets(
  targets: DomainCandidateHit[],
  u: number,
  v: number,
  options: { readonly patchId?: number; readonly role?: string },
): Result<DomainAttachmentMatch, ModelingError> {
  if (targets.length === 0) {
    return failedPrecondition('query (u, v) lies inside a tracked surface domain triangle', {
      reason: 'domain-point-not-found',
      u,
      v,
      ...(options.patchId === undefined ? {} : { patchId: options.patchId }),
      ...(options.role === undefined ? {} : { role: options.role }),
    });
  }
  if (targets.length === 1) {
    return ok((targets[0] as DomainCandidateHit).match);
  }
  targets.sort(
    (a, b) =>
      a.match.patchId - b.match.patchId ||
      a.roleIdx - b.roleIdx ||
      a.match.triangle - b.match.triangle,
  );
  return failedPrecondition(
    'query (u, v) matches multiple distinct surface targets; disambiguate with patchId or role',
    {
      reason: 'ambiguous-domain-target',
      u,
      v,
      candidateCount: targets.length,
      candidates: targets.map((c) => ({
        patchId: c.match.patchId,
        role: c.roleName,
        triangle: c.match.triangle,
        point: c.match.point,
        normal: c.match.normal,
      })),
    },
    'pass { patchId } or { role } to select a unique surface patch or shell face',
  );
}
