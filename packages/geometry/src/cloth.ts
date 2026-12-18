import {
  type AssetDecoderContribution,
  AssetError,
  type AssetKind,
  type ClothAsset,
  type ClothPhysics,
  type DeformableTopologyAnnotations,
  err,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import {
  cloneClothPhysics,
  isValidClothPhysics,
  normalizeTopologyAnnotations,
} from './deformation-annotations';
import { cross, dot, point, sub, type Vec } from './deformation-math';
import { deformationMeshSignature, extractFiniteDisplayTangentFrame } from './mesh-storage';

export interface ClothProxyOptions {
  /** Maximum distance (in meters) allowed between display and control surfaces. Defaults to 0.25 m. */
  readonly maxDistance?: number;
  /** Number of nearest control triangles blended per display vertex (1..5). Defaults to 5. */
  readonly influences?: number;
  /**
   * Kernel falloff radius in meters when `influences > 1` (UE `KernelMaxDistance`).
   * Defaults to `1.5 * maxControlEdgeLength`.
   */
  readonly influenceRadius?: number;
}

export interface BakeClothOptions extends DeformableTopologyAnnotations {
  readonly physics?: ClothPhysics;
  /**
   * Bind an independent display mesh to a coarser or curved control proxy in one switch.
   * Enables `shell: true`, `nearest: true`, and `influences: 5` by default; pass an object to
   * tune `maxDistance`, `influences`, or `influenceRadius`.
   */
  readonly proxy?: boolean | ClothProxyOptions;
  /** Skip the coplanar check. Display vertices must still lie on the control triangles unless `nearest` is set. */
  readonly shell?: boolean;
  /**
   * Bind each display vertex to the nearest point on the control surface and keep the signed distance.
   * Vertices farther than `nearestMaxDistance` (default 0.25 m) are rejected.
   */
  readonly nearest?: boolean;
  /** Maximum distance (in meters) allowed when `nearest` is true. Defaults to 0.25 m. */
  readonly nearestMaxDistance?: number;
  /**
   * Number of nearest control triangles blended per display vertex (1..5, UE 5.8.1 `MultipleInfluences`).
   * Omit or set to 1 for single-influence binding; set 2..5 with `nearest: true` to smooth cross-edge folds.
   */
  readonly influences?: number;
  /**
   * Kernel falloff radius in meters when `influences > 1` (UE `KernelMaxDistance`).
   * Defaults to `1.5 * maxControlEdgeLength`.
   */
  readonly influenceRadius?: number;
  /** Structural edge pairs. Omit to leave structural edges derived from the triangles. */
  readonly edges?: readonly number[];
  /** Bend edge pairs. Omit to leave bend edges derived at simulation time. */
  readonly bendEdges?: readonly number[];
}

const invalid = (expected: string) =>
  new AssetError({
    code: 'asset-invalid-value',
    expected,
    hint: 'repair the control or display mesh and rebake its cloth binding',
  });

function triangleFrame(rest: ArrayLike<number>, indices: ArrayLike<number>, offset: number) {
  const a = point(rest, Number(indices[offset]) * 3);
  const pb = point(rest, Number(indices[offset + 1]) * 3);
  const pc = point(rest, Number(indices[offset + 2]) * 3);
  const b = sub(pb, a);
  const c = sub(pc, a);
  const n = cross(b, c),
    length = Math.hypot(...n);
  if (!(length > 1e-10)) return undefined;
  const normal: Vec = [n[0] / length, n[1] / length, n[2] / length];
  function project(delta: Vec): Vec {
    return [
      dot(cross(delta, c), normal) / length,
      dot(cross(b, delta), normal) / length,
      dot(delta, normal),
    ];
  }
  return {
    a,
    pb,
    pc,
    normal,
    project,
    edge: Math.sqrt(length),
    minX: Math.min(a[0], pb[0], pc[0]),
    maxX: Math.max(a[0], pb[0], pc[0]),
    minY: Math.min(a[1], pb[1], pc[1]),
    maxY: Math.max(a[1], pb[1], pc[1]),
    minZ: Math.min(a[2], pb[2], pc[2]),
    maxZ: Math.max(a[2], pb[2], pc[2]),
  };
}

function validEdgePairs(
  edges: readonly number[] | undefined,
  nodeCount: number,
): readonly number[] | undefined {
  if (edges === undefined) return [];
  if (edges.length % 2 !== 0) return undefined;
  for (const index of edges) {
    if (!Number.isInteger(index) || index < 0 || index >= nodeCount) return undefined;
  }
  return edges.length > 0 ? [...edges] : [];
}

function clothFrames(rest: readonly number[], triangles: readonly number[], shell = false) {
  if (
    !rest.length ||
    rest.length % 3 ||
    !rest.every(Number.isFinite) ||
    !triangles.length ||
    triangles.length % 3 ||
    !triangles.every((i) => Number.isInteger(i) && i >= 0 && i < rest.length / 3)
  )
    return err(invalid('finite cloth control nodes and valid triangle indices'));
  const frames = [];
  for (let t = 0; t < triangles.length; t += 3) {
    const frame = triangleFrame(rest, triangles, t);
    if (!frame) return err(invalid(`nondegenerate cloth triangle ${t / 3}`));
    const first = frames[0];
    if (
      !shell &&
      first &&
      (dot(first.normal, frame.normal) < 1 - 1e-6 ||
        Math.abs(dot(first.normal, sub(frame.a, first.a))) > 1e-5)
    )
      return err(invalid('a coplanar, consistently oriented cloth control surface'));
    frames.push(frame);
  }
  return ok(frames);
}

const NEAREST_LIMIT = 0.25;

function closestOnTriangle(
  p: Vec,
  a: Vec,
  b: Vec,
  c: Vec,
): { readonly bu: number; readonly bv: number; readonly q: Vec } {
  const abx = b[0] - a[0],
    aby = b[1] - a[1],
    abz = b[2] - a[2];
  const acx = c[0] - a[0],
    acy = c[1] - a[1],
    acz = c[2] - a[2];
  const apx = p[0] - a[0],
    apy = p[1] - a[1],
    apz = p[2] - a[2];
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  const bpx = p[0] - b[0],
    bpy = p[1] - b[1],
    bpz = p[2] - b[2];
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  const cpx = p[0] - c[0],
    cpy = p[1] - c[1],
    cpz = p[2] - c[2];
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  const vc = d1 * d4 - d3 * d2;
  const vb = d5 * d2 - d1 * d6;
  const va = d3 * d6 - d5 * d4;
  let u: number;
  let v: number;
  let w: number;
  if (d1 <= 0 && d2 <= 0) {
    u = 1;
    v = 0;
    w = 0;
  } else if (d3 >= 0 && d4 <= d3) {
    u = 0;
    v = 1;
    w = 0;
  } else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const s = d1 / (d1 - d3);
    u = 1 - s;
    v = s;
    w = 0;
  } else if (d6 >= 0 && d5 <= d6) {
    u = 0;
    v = 0;
    w = 1;
  } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const s = d2 / (d2 - d6);
    u = 1 - s;
    v = 0;
    w = s;
  } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const s = (d4 - d3) / (d4 - d3 + (d5 - d6));
    u = 0;
    v = 1 - s;
    w = s;
  } else {
    const den = 1 / (va + vb + vc);
    v = vb * den;
    w = vc * den;
    u = 1 - v - w;
  }
  return {
    bu: v,
    bv: w,
    q: [
      u * a[0] + v * b[0] + w * c[0],
      u * a[1] + v * b[1] + w * c[1],
      u * a[2] + v * b[2] + w * c[2],
    ],
  };
}

type ControlFrame = NonNullable<ReturnType<typeof triangleFrame>>;

const MAX_CLOTH_INFLUENCES = 5;

function resolveNearestLimit(maxDistance: number | undefined): Result<number, AssetError> {
  if (maxDistance === undefined) return ok(NEAREST_LIMIT);
  if (!Number.isFinite(maxDistance) || maxDistance <= 0)
    return err(invalid('finite positive nearestMaxDistance'));
  return ok(maxDistance);
}

function resolveInfluenceConfig(
  options: BakeClothOptions | undefined,
  frames: readonly ControlFrame[],
): Result<{ readonly count: number; readonly radius: number }, AssetError> {
  const raw = options?.influences ?? 1;
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_CLOTH_INFLUENCES)
    return err(invalid(`integer influences in 1..${MAX_CLOTH_INFLUENCES}`));
  if (raw > 1 && options?.nearest !== true)
    return err(invalid('nearest: true when influences > 1'));
  if (options?.influenceRadius !== undefined) {
    if (!Number.isFinite(options.influenceRadius) || options.influenceRadius <= 0)
      return err(invalid('finite positive influenceRadius'));
    return ok({ count: raw, radius: options.influenceRadius });
  }
  let maxEdge = 0;
  for (const frame of frames) {
    if (frame.edge > maxEdge) maxEdge = frame.edge;
  }
  return ok({ count: raw, radius: Math.max(maxEdge * 1.5, 1e-3) });
}

/** UE 5.8.1 ClothingMeshUtils.cpp Houdini metaball kernel: (1 - clamp(d / R, 0, 1)^2)^3. */
function metaballKernel(distance: number, maxDistance: number): number {
  if (maxDistance <= 0) return 0;
  const r = Math.max(0, Math.min(1, distance / maxDistance));
  const oneMinusR2 = 1 - r * r;
  return oneMinusR2 * oneMinusR2 * oneMinusR2;
}

function computeControlNodeNormals(
  rest: readonly number[],
  triangles: readonly number[],
): Float32Array {
  const nodes = rest.length / 3;
  const normals = new Float32Array(nodes * 3);
  const incident = new Float32Array(nodes * 3);
  let fallback: Vec = [0, 1, 0];
  let haveFallback = false;
  for (let t = 0; t < triangles.length; t += 3) {
    const ids = point(triangles, t);
    const a = point(rest, 3 * ids[0]);
    const b = point(rest, 3 * ids[1]);
    const c = point(rest, 3 * ids[2]);
    const n = cross(sub(b, a), sub(c, a));
    const area = Math.hypot(...n);
    if (!(area > 1e-10)) continue;
    const unit: Vec = [n[0] / area, n[1] / area, n[2] / area];
    if (!haveFallback) {
      fallback = unit;
      haveFallback = true;
    }
    for (const id of ids) {
      const o = id * 3;
      normals[o] = (normals[o] ?? 0) + n[0];
      normals[o + 1] = (normals[o + 1] ?? 0) + n[1];
      normals[o + 2] = (normals[o + 2] ?? 0) + n[2];
      if (incident[o] === 0 && incident[o + 1] === 0 && incident[o + 2] === 0) {
        incident.set(unit, o);
      }
    }
  }
  for (let i = 0; i < nodes; i++) {
    const o = i * 3;
    const raw = point(normals, o);
    const src = Math.hypot(...raw) > 1e-10 ? raw : point(incident, o);
    const chosen = Math.hypot(...src) > 1e-10 ? src : fallback;
    const len = Math.hypot(...chosen) || 1;
    normals[o] = chosen[0] / len;
    normals[o + 1] = chosen[1] / len;
    normals[o + 2] = chosen[2] / len;
  }
  return normals;
}

function solveFrame3(e1: Vec, e2: Vec, e3: Vec, rhs: Vec): Vec | undefined {
  const c23 = cross(e2, e3);
  const det = dot(e1, c23);
  if (Math.abs(det) <= 1e-12) return undefined;
  const inv = 1 / det;
  return [dot(rhs, c23) * inv, dot(e1, cross(rhs, e3)) * inv, dot(e1, cross(e2, rhs)) * inv];
}

function pushSmoothBinding(
  bindings: number[],
  frame: ControlFrame,
  triangles: readonly number[],
  t: number,
  nodeNormals: Float32Array,
  p: Vec,
  initU: number,
  initV: number,
  initLift: number,
  nrm: Vec,
  tan: Vec,
): void {
  const ia = Number(triangles[t * 3]) * 3;
  const ib = Number(triangles[t * 3 + 1]) * 3;
  const ic = Number(triangles[t * 3 + 2]) * 3;
  const na = point(nodeNormals, ia);
  const nb = point(nodeNormals, ib);
  const nc = point(nodeNormals, ic);
  const ab = sub(frame.pb, frame.a);
  const ac = sub(frame.pc, frame.a);
  const dnb = sub(nb, na);
  const dnc = sub(nc, na);
  let bu = initU;
  let bv = initV;
  let lift = initLift;
  if (
    Math.abs(lift) > 1e-7 ||
    Math.hypot(
      p[0] - (frame.a[0] + bu * ab[0] + bv * ac[0]),
      p[1] - (frame.a[1] + bu * ab[1] + bv * ac[1]),
      p[2] - (frame.a[2] + bu * ab[2] + bv * ac[2]),
    ) > 1e-7
  ) {
    for (let iter = 0; iter < 3; iter++) {
      const wa = 1 - bu - bv;
      const nBar: Vec = [
        wa * na[0] + bu * nb[0] + bv * nc[0],
        wa * na[1] + bu * nb[1] + bv * nc[1],
        wa * na[2] + bu * nb[2] + bv * nc[2],
      ];
      const cur: Vec = [
        frame.a[0] + bu * ab[0] + bv * ac[0] + lift * nBar[0],
        frame.a[1] + bu * ab[1] + bv * ac[1] + lift * nBar[1],
        frame.a[2] + bu * ab[2] + bv * ac[2] + lift * nBar[2],
      ];
      const residual = sub(p, cur);
      const err2 = dot(residual, residual);
      if (err2 <= 1e-14) break;
      const e1: Vec = [ab[0] + lift * dnb[0], ab[1] + lift * dnb[1], ab[2] + lift * dnb[2]];
      const e2: Vec = [ac[0] + lift * dnc[0], ac[1] + lift * dnc[1], ac[2] + lift * dnc[2]];
      const step = solveFrame3(e1, e2, nBar, residual);
      if (!step) break;
      const nextU = bu + step[0];
      const nextV = bv + step[1];
      const nextLift = lift + step[2];
      if (Math.abs(nextU) > 8 || Math.abs(nextV) > 8 || Math.abs(nextLift) > 2) break;
      const nextWa = 1 - nextU - nextV;
      const nextNBar: Vec = [
        nextWa * na[0] + nextU * nb[0] + nextV * nc[0],
        nextWa * na[1] + nextU * nb[1] + nextV * nc[1],
        nextWa * na[2] + nextU * nb[2] + nextV * nc[2],
      ];
      const nextCur: Vec = [
        frame.a[0] + nextU * ab[0] + nextV * ac[0] + nextLift * nextNBar[0],
        frame.a[1] + nextU * ab[1] + nextV * ac[1] + nextLift * nextNBar[1],
        frame.a[2] + nextU * ab[2] + nextV * ac[2] + nextLift * nextNBar[2],
      ];
      const nextResidual = sub(p, nextCur);
      if (dot(nextResidual, nextResidual) >= err2) break;
      bu = nextU;
      bv = nextV;
      lift = nextLift;
    }
  }
  const wa = 1 - bu - bv;
  const nBar: Vec = [
    wa * na[0] + bu * nb[0] + bv * nc[0],
    wa * na[1] + bu * nb[1] + bv * nc[1],
    wa * na[2] + bu * nb[2] + bv * nc[2],
  ];
  const e1: Vec = [ab[0] + lift * dnb[0], ab[1] + lift * dnb[1], ab[2] + lift * dnb[2]];
  const e2: Vec = [ac[0] + lift * dnc[0], ac[1] + lift * dnc[1], ac[2] + lift * dnc[2]];
  const normalCoords = solveFrame3(e1, e2, nBar, nrm) ?? frame.project(nrm);
  const tangentCoords = solveFrame3(e1, e2, nBar, tan) ?? frame.project(tan);
  pushBinding(bindings, t, bu, bv, lift, normalCoords, tangentCoords);
}

interface NearestHit {
  t: number;
  bu: number;
  bv: number;
  lift: number;
  dist2: number;
  frame: ControlFrame;
}

function insertNearestHit(top: NearestHit[], limit: number, candidate: NearestHit): void {
  let pos = top.length;
  while (pos > 0 && candidate.dist2 < (top[pos - 1]?.dist2 ?? Number.POSITIVE_INFINITY)) pos--;
  if (pos >= limit) return;
  top.splice(pos, 0, candidate);
  if (top.length > limit) top.pop();
}

function collectNearestHits(
  frames: readonly ControlFrame[],
  p: Vec,
  px: number,
  py: number,
  pz: number,
  limit: number,
): NearestHit[] {
  const top: NearestHit[] = [];
  for (let t = 0; t < frames.length; t++) {
    const frame = frames[t];
    if (!frame) continue;
    const cutoff =
      top.length === limit
        ? (top[limit - 1]?.dist2 ?? Number.POSITIVE_INFINITY)
        : Number.POSITIVE_INFINITY;
    const dx = px < frame.minX ? frame.minX - px : px > frame.maxX ? px - frame.maxX : 0;
    const dy = py < frame.minY ? frame.minY - py : py > frame.maxY ? py - frame.maxY : 0;
    const dz = pz < frame.minZ ? frame.minZ - pz : pz > frame.maxZ ? pz - frame.maxZ : 0;
    if (dx * dx + dy * dy + dz * dz >= cutoff) continue;
    const hit = closestOnTriangle(p, frame.a, frame.pb, frame.pc);
    const delta = sub(p, hit.q);
    const dist2 = dot(delta, delta);
    if (dist2 >= cutoff) continue;
    insertNearestHit(top, limit, {
      t,
      bu: hit.bu,
      bv: hit.bv,
      lift: dot(delta, frame.normal),
      dist2,
      frame,
    });
  }
  return top;
}

function bindMultiNearestDisplay(
  frames: readonly ControlFrame[],
  triangles: readonly number[],
  nodeNormals: Float32Array,
  bindings: number[],
  weights: number[],
  p: Vec,
  px: number,
  py: number,
  pz: number,
  nrm: Vec,
  tan: Vec,
  vertex: number,
  nearestLimit: number,
  influences: number,
  influenceRadius: number,
): Result<true, AssetError> {
  const top = collectNearestHits(frames, p, px, py, pz, Math.min(influences, frames.length));
  const closest = top[0];
  if (!closest || closest.dist2 > nearestLimit * nearestLimit)
    return err(invalid(`control surface within ${nearestLimit} m of display vertex ${vertex}`));
  const rawWeights: number[] = [];
  let sumWeight = 0;
  for (const item of top) {
    const w = metaballKernel(Math.sqrt(item.dist2), influenceRadius);
    rawWeights.push(w);
    sumWeight += w;
  }
  if (sumWeight <= 1e-8) {
    rawWeights[0] = 1;
    for (let j = 1; j < rawWeights.length; j++) rawWeights[j] = 0;
    sumWeight = 1;
  }
  for (let j = 0; j < influences; j++) {
    const item = top[j] ?? closest;
    const w = j < top.length ? (rawWeights[j] ?? 0) / sumWeight : 0;
    pushSmoothBinding(
      bindings,
      item.frame,
      triangles,
      item.t,
      nodeNormals,
      p,
      item.bu,
      item.bv,
      item.lift,
      nrm,
      tan,
    );
    weights.push(w);
  }
  return ok(true);
}

function bindNearestDisplay(
  frames: readonly ControlFrame[],
  triangles: readonly number[],
  nodeNormals: Float32Array,
  bindings: number[],
  p: Vec,
  px: number,
  py: number,
  pz: number,
  nrm: Vec,
  tan: Vec,
  vertex: number,
  nearestLimit: number,
): Result<true, AssetError> {
  const nearestLimit2 = nearestLimit * nearestLimit;
  let best = Number.POSITIVE_INFINITY;
  let picked: { t: number; bu: number; bv: number; lift: number; frame: ControlFrame } | undefined;
  for (let t = 0; t < frames.length; t++) {
    const frame = frames[t];
    if (!frame) continue;
    const dx = px < frame.minX ? frame.minX - px : px > frame.maxX ? px - frame.maxX : 0;
    const dy = py < frame.minY ? frame.minY - py : py > frame.maxY ? py - frame.maxY : 0;
    const dz = pz < frame.minZ ? frame.minZ - pz : pz > frame.maxZ ? pz - frame.maxZ : 0;
    const boxDist2 = dx * dx + dy * dy + dz * dz;
    if (boxDist2 >= best || boxDist2 > nearestLimit2) continue;
    const hit = closestOnTriangle(p, frame.a, frame.pb, frame.pc);
    const delta = sub(p, hit.q);
    const distance2 = dot(delta, delta);
    if (distance2 >= best) continue;
    best = distance2;
    picked = { t, bu: hit.bu, bv: hit.bv, lift: dot(delta, frame.normal), frame };
  }
  if (!picked || best > nearestLimit2)
    return err(invalid(`control surface within ${nearestLimit} m of display vertex ${vertex}`));
  pushSmoothBinding(
    bindings,
    picked.frame,
    triangles,
    picked.t,
    nodeNormals,
    p,
    picked.bu,
    picked.bv,
    picked.lift,
    nrm,
    tan,
  );
  return ok(true);
}

function bindExactDisplay(
  frames: readonly ControlFrame[],
  triangles: readonly number[],
  nodeNormals: Float32Array,
  bindings: number[],
  p: Vec,
  px: number,
  py: number,
  pz: number,
  nrm: Vec,
  tan: Vec,
  vertex: number,
  rounding: number,
): Result<true, AssetError> {
  const exactPad = 1e-4 + rounding * 4;
  let bound = false;
  for (let t = 0; t < frames.length; t++) {
    const frame = frames[t];
    if (!frame) continue;
    const pad = exactPad + frame.edge * 1e-5;
    if (
      px < frame.minX - pad ||
      px > frame.maxX + pad ||
      py < frame.minY - pad ||
      py > frame.maxY + pad ||
      pz < frame.minZ - pad ||
      pz > frame.maxZ + pad
    )
      continue;
    const [b, c, d] = frame.project(sub(p, frame.a));
    if (Math.abs(d) > 1e-5 || Math.min(b, c, 1 - b - c) < -1e-6 - rounding / frame.edge) continue;
    if (bound && Math.min(b, c, 1 - b - c) > 1e-6)
      return err(invalid(`unique cloth face for display vertex ${vertex}`));
    if (bound) continue;
    pushSmoothBinding(bindings, frame, triangles, t, nodeNormals, p, b, c, 0, nrm, tan);
    bound = true;
  }
  if (!bound) return err(invalid(`control surface containing display vertex ${vertex}`));
  return ok(true);
}

function pushBinding(
  bindings: number[],
  triangle: number,
  b: number,
  c: number,
  lift: number,
  normal: Vec,
  tangent: Vec,
): void {
  bindings.push(
    triangle,
    b,
    c,
    lift,
    b + normal[0],
    c + normal[1],
    normal[2] + lift,
    b + tangent[0],
    c + tangent[1],
    tangent[2] + lift,
  );
}

function normalizeBakeOptions(options: BakeClothOptions | undefined): BakeClothOptions | undefined {
  if (!options?.proxy) return options;
  const proxy = typeof options.proxy === 'object' ? options.proxy : undefined;
  const maxDist = options.nearestMaxDistance ?? proxy?.maxDistance;
  const radius = options.influenceRadius ?? proxy?.influenceRadius;
  return {
    ...options,
    shell: options.shell ?? true,
    nearest: options.nearest ?? true,
    influences: options.influences ?? proxy?.influences ?? MAX_CLOTH_INFLUENCES,
    ...(maxDist !== undefined ? { nearestMaxDistance: maxDist } : {}),
    ...(radius !== undefined ? { influenceRadius: radius } : {}),
  };
}

/** Bake a triangular control surface. A closed shell sets `shell` and skips the coplanar check. */
export function bakeClothSurface(
  meshGuid: string,
  mesh: MeshAsset,
  rest: readonly number[],
  triangles: readonly number[],
  rawOptions?: BakeClothOptions,
): Result<ClothAsset, AssetError> {
  const options = normalizeBakeOptions(rawOptions);
  const display = extractFiniteDisplayTangentFrame(mesh);
  if (!display) return err(invalid('finite display positions and tangent frames'));
  const { position: pos, normal: normals, tangent: tangents } = display;
  const control = clothFrames(rest, triangles, options?.shell === true);
  if (!control.ok) return control;
  const nodeCount = rest.length / 3;
  const edges = validEdgePairs(options?.edges, nodeCount);
  const bendEdges = validEdgePairs(options?.bendEdges, nodeCount);
  if (!edges || !bendEdges) return err(invalid('edge pairs inside the control mesh'));
  const annotations = normalizeTopologyAnnotations(options, nodeCount);
  if (!annotations) return err(invalid('valid cloth pinnedNodes and anchors within control mesh'));
  if (options?.physics !== undefined && !isValidClothPhysics(options.physics))
    return err(invalid('valid cloth physics properties'));
  const nearestLimit = resolveNearestLimit(options?.nearestMaxDistance);
  if (!nearestLimit.ok) return nearestLimit;
  const frames = control.value;
  const influenceCfg = resolveInfluenceConfig(options, frames);
  if (!influenceCfg.ok) return influenceCfg;
  const nodeNormals = computeControlNodeNormals(rest, triangles);
  // Display positions are 32-bit. A vertex authored on a control edge can land outside it by one
  // rounding step, which grows in barycentric units as triangles shrink.
  let extent = 0;
  for (const value of rest) extent = Math.max(extent, Math.abs(value));
  const rounding = 4 * 2 ** -23 * extent;
  const bindings: number[] = [];
  const bindingWeights: number[] = [];
  const vertexCount = pos.length / 3;
  for (let v = 0; v < vertexCount; v++) {
    const p = point(pos, v * 3);
    const nrm = point(normals, v * 3);
    const tan = point(tangents, v * 4);
    const bound =
      influenceCfg.value.count > 1
        ? bindMultiNearestDisplay(
            frames,
            triangles,
            nodeNormals,
            bindings,
            bindingWeights,
            p,
            p[0],
            p[1],
            p[2],
            nrm,
            tan,
            v,
            nearestLimit.value,
            influenceCfg.value.count,
            influenceCfg.value.radius,
          )
        : options?.nearest === true
          ? bindNearestDisplay(
              frames,
              triangles,
              nodeNormals,
              bindings,
              p,
              p[0],
              p[1],
              p[2],
              nrm,
              tan,
              v,
              nearestLimit.value,
            )
          : bindExactDisplay(
              frames,
              triangles,
              nodeNormals,
              bindings,
              p,
              p[0],
              p[1],
              p[2],
              nrm,
              tan,
              v,
              rounding,
            );
    if (!bound.ok) return bound;
  }
  return ok({
    kind: 'cloth',
    version: 1,
    meshGuid,
    meshSignature: deformationMeshSignature(mesh),
    rest: [...rest],
    triangles: [...triangles],
    ...(edges.length > 0 ? { edges } : {}),
    ...(bendEdges.length > 0 ? { bendEdges } : {}),
    bindings,
    ...(influenceCfg.value.count > 1
      ? { influencesPerVertex: influenceCfg.value.count, bindingWeights }
      : {}),
    ...annotations,
    ...(options?.physics ? { physics: cloneClothPhysics(options.physics) } : {}),
  });
}

/** Interleaved position and area-weighted unit normal for the GPU's control nodes. */
export function clothNodeFrame(
  asset: ClothAsset,
  positions: ArrayLike<number>,
  vectorStride: 3 | 4 = 3,
): Result<Float32Array, AssetError> {
  if (positions.length !== asset.rest.length)
    return err(invalid('cloth pose matching its rest node count'));
  const nodeStride = vectorStride * 2;
  const nodes = positions.length / 3;
  const result = new Float32Array(nodes * nodeStride);
  const incident = new Float32Array(nodes * 3);
  for (let i = 0; i < positions.length; i += 3) {
    const p = point(positions, i);
    if (!p.every(Number.isFinite)) return err(invalid(`finite cloth node ${i / 3}`));
    result.set(p, (i / 3) * nodeStride);
  }
  let meshNormal: Vec | undefined;
  for (let t = 0; t < asset.triangles.length; t += 3) {
    const ids = point(asset.triangles, t);
    const a = point(positions, 3 * ids[0]),
      b = point(positions, 3 * ids[1]),
      c = point(positions, 3 * ids[2]);
    const n = cross(sub(b, a), sub(c, a));
    const area = Math.hypot(...n);
    if (!(area > 1e-10)) continue;
    const unit: Vec = [n[0] / area, n[1] / area, n[2] / area];
    meshNormal ??= unit;
    for (const id of ids) {
      const start = id * nodeStride + vectorStride;
      for (let k = 0; k < 3; k++) result[start + k] = Number(result[start + k]) + Number(n[k]);
      const seen = id * 3;
      if (incident[seen] === 0 && incident[seen + 1] === 0 && incident[seen + 2] === 0)
        incident.set(unit, seen);
    }
  }
  if (!meshNormal) return err(invalid('usable cloth normal'));
  for (let node = 0; node < nodes; node++) {
    const start = node * nodeStride + vectorStride;
    const length = Math.hypot(...point(result, start));
    const source = length > 1e-10 ? point(result, start) : point(incident, node * 3);
    const span = Math.hypot(...source) > 1e-10 ? source : meshNormal;
    const spanLength = Math.hypot(...span);
    for (let k = 0; k < 3; k++) result[start + k] = Number(span[k]) / spanLength;
  }
  return ok(result);
}

function isValidClothInfluenceData(a: ClothAsset): boolean {
  const infl = a.influencesPerVertex;
  if (infl === undefined || infl === 1) return a.bindingWeights === undefined;
  if (!Number.isInteger(infl) || infl < 2 || infl > MAX_CLOTH_INFLUENCES) return false;
  if (a.bindings.length % (10 * infl) !== 0) return false;
  const w = a.bindingWeights;
  if (!Array.isArray(w) || w.length !== a.bindings.length / 10) return false;
  for (let v = 0; v < w.length; v += infl) {
    let sum = 0;
    for (let j = 0; j < infl; j++) {
      const val = w[v + j];
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return false;
      sum += val;
    }
    if (!(sum > 0)) return false;
  }
  return true;
}

function isValidClothBindings(a: ClothAsset): boolean {
  return (
    Array.isArray(a.bindings) &&
    a.bindings.length > 0 &&
    a.bindings.length % 10 === 0 &&
    a.bindings.every(
      (x, i) =>
        Number.isFinite(x) &&
        (i % 10 !== 0 || (Number.isInteger(x) && x >= 0 && x < a.triangles.length / 3)),
    ) &&
    isValidClothInfluenceData(a)
  );
}

export const clothAssetContribution: AssetDecoderContribution<ClothAsset, 'cloth'> = {
  kind: { kind: 'cloth' } as AssetKind<ClothAsset, 'cloth'>,
  consumer: 'cloth surface deformation',
  decoder: {
    async decode({ envelope }) {
      const a = envelope.payload;
      if (
        a?.kind === 'cloth' &&
        a.version === 1 &&
        typeof a.meshGuid === 'string' &&
        /^[0-9a-f]{64}$/.test(a.meshSignature) &&
        Array.isArray(a.rest) &&
        a.rest.length >= 9 &&
        a.rest.length % 3 === 0 &&
        a.rest.every(Number.isFinite) &&
        Array.isArray(a.triangles) &&
        a.triangles.length >= 3 &&
        a.triangles.length % 3 === 0 &&
        a.triangles.every((i) => Number.isInteger(i) && i >= 0 && i < a.rest.length / 3) &&
        isValidClothBindings(a) &&
        normalizeTopologyAnnotations(a, a.rest.length / 3) !== undefined &&
        (a.physics === undefined || isValidClothPhysics(a.physics))
      )
        return ok(a);
      return err({
        code: 'asset-package-invalid',
        expected: 'a valid version 1 triangular cloth binding',
        hint: 'rebake the cloth asset',
        detail: { guid: envelope.guid, reason: 'invalid cloth payload' },
      });
    },
  },
};
