import { ok, type Result, type TextureAsset } from '@forgeax/engine-types';
import { buildGpuBakeBvhGroups, getModelingKernelWasm } from '@forgeax/modeling-kernel';
import { maxOf, minOf } from '../arrays';
import { atan2 } from '../dmath';
import type { ModelingError } from '../errors';
import { cross, dot, length } from '../geom';
import { NONE } from '../mesh';
import {
  type AtlasBleedReport,
  type AtlasGrid,
  atlasBleedReport,
  type DilateAtlasOptions,
  MIXED,
  mipBleed,
  prepareAtlasDilation,
  UNOWNED,
} from './atlas-ts';
import { FACING_MIN } from './bake-cage';
import {
  BAKE_TILE,
  baseSurfaceAt,
  encodeMaps,
  ensureGroupBvhs,
  GROUP_COUNTERS as FINISH_GROUP_COUNTERS,
  finishBake,
  type GroupBake,
  gridOf,
  guided,
  mapBackground,
  type PreparedBake,
  STACK_ANGLE,
  STACK_HEIGHT,
} from './bake-ts';
import {
  BAKE_BVH_WGSL,
  BAKE_GUIDE_WGSL,
  bakeBufferLayout,
  bakeFilterShader,
  bindBakeBuffers,
  dispatchBakePass,
  withBakeGpuBuffers,
  writeBakeFilterConfig,
} from './bake-webgpu';
import type { BackendOutput, BakeHandedness, BakeMapKind, BakeStack, WorkMeter } from './job';

const STORAGE = 0x80;
const UNIFORM = 0x40;
const COPY_SRC = 0x4;
const COPY_DST = 0x8;
const MAP_READ = 0x1;

const WORKGROUP_1D = 64;
const WORKGROUP_2D = 8;
const OWN_SIDE_COS = 0.5;
const GROUP_COUNTERS = 5;

const MAP_KIND_ID: Readonly<Partial<Record<BakeMapKind, number>>> = {
  normal: 0,
  normalObject: 1,
  height: 2,
  position: 3,
  curvature: 4,
  cavity: 4,
  edgeWear: 4,
  ormh: 5,
  baseColor: 6,
  emissive: 7,
  materialId: 8,
  ao: 9,
};

const ENCODE_KIND_ID: Readonly<Partial<Record<BakeMapKind, number>>> = {
  normal: 0,
  normalObject: 0,
  height: 1,
  position: 2,
  curvature: 3,
  edgeWear: 4,
  cavity: 5,
  ao: 6,
  ormh: 7,
  baseColor: 8,
  emissive: 9,
  materialId: 10,
};

const CORRESPOND_WGSL = /* wgsl */ `
const FACING_MIN: f32 = ${FACING_MIN};
const OWN_SIDE_COS: f32 = ${OWN_SIDE_COS};
const EDGE_SLACK: f32 = 1e-6;

struct Config {
  width: u32,
  height: u32,
  activeCount: u32,
  mapCount: u32,
  slotOffset: u32,
  rayOffset: u32,
  aoRays: u32,
  flags: u32, // bit 0: rawCage, bit 1: needAo
  aoEps: f32,
  noiseScale: f32,
  noiseSeed: i32,
  texels: u32,
  mapKinds0: vec4<u32>,
  mapKinds1: vec4<u32>,
}

${BAKE_BVH_WGSL}

struct BakeTri {
  a: vec3<f32>,
  triId: u32,
  e1: vec3<f32>,
  flags: u32, // bit 0: floater, bit 1: stray
  e2: vec3<f32>,
  slot: u32,
  faceN: vec3<f32>,
  pad: u32,
}

struct BakeTriNormals {
  n0: vec4<f32>,
  n1: vec4<f32>,
  n2: vec4<f32>,
}

struct ActiveTexel {
  posGroup: vec4<f32>,    // xyz = pos, w = bitcast<f32>(group)
  nrmFlags: vec4<f32>,    // xyz = nrm, w = bitcast<f32>(averaged)
  cageIsland: vec4<f32>,  // xyz = cage, w = bitcast<f32>(island)
  tanHand: vec4<f32>,     // xyz = tan, w = handedness
  info: vec4<u32>,        // x = texelIndex
}

${BAKE_GUIDE_WGSL}

struct HitRecord {
  q_height: vec4<f32>,
  nd_tri: vec4<f32>,
  slot_g_flags: vec4<u32>,
}

@group(0) @binding(0) var<uniform> cfg: Config;
@group(0) @binding(1) var<storage, read> nodes: array<Node>;
@group(0) @binding(2) var<storage, read> tris: array<BakeTri>;
@group(0) @binding(3) var<storage, read> triNormals: array<BakeTriNormals>;
@group(0) @binding(4) var<storage, read> metaBuf: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> activeTexels: array<ActiveTexel>;
@group(0) @binding(6) var<storage, read_write> guides: array<Guide>;
@group(0) @binding(7) var<storage, read_write> sampled: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read_write> counters: array<atomic<u32>>;
@group(0) @binding(9) var<storage, read_write> hitsBuf: array<HitRecord>;

fn mapKind(m: u32) -> u32 {
  if (m < 4u) { return cfg.mapKinds0[m]; }
  return cfg.mapKinds1[m - 4u];
}

fn boxDistSq(node: Node, p: vec3<f32>) -> f32 {
  let d = max(max(node.low - p, p - node.high), vec3<f32>(0.0));
  return dot(d, d);
}

struct HitResult {
  hit: bool,
  triIdx: u32,
  triId: u32,
  t: f32,
  u: f32,
  v: f32,
}

fn raycastBvh(
  root: i32,
  o: vec3<f32>,
  d: vec3<f32>,
  maxT: f32,
  facingDir: vec3<f32>,
  checkFacing: bool,
  anyHit: bool,
  slack: f32,
) -> HitResult {
  var res = HitResult(false, 0u, 0xffffffffu, maxT, 0.0, 0.0);
  if (root < 0) { return res; }
  var i = u32(root);
  let end = nodes[i].endAndCount >> 4u;
  while (i < end) {
    let node = nodes[i];
    if (!intersectBox(node, o, d, res.t, res.t * 1e-5 + 1e-6)) {
      i = node.endAndCount >> 4u;
      continue;
    }
    if (node.first < 0) {
      let start = u32(-1 - node.first);
      let count = node.endAndCount & 15u;
      for (var k = 0u; k < count; k++) {
        let ti = start + k;
        let tri = tris[ti];
        if (checkFacing && dot(tri.faceN, facingDir) <= FACING_MIN) { continue; }
        let p = cross(d, tri.e2);
        let det = dot(tri.e1, p);
        if (det == 0.0) { continue; }
        let inv = 1.0 / det;
        let s = o - tri.a;
        let u = dot(s, p) * inv;
        if (u < -slack || u > 1.0 + slack) { continue; }
        let q = cross(s, tri.e1);
        let v = dot(d, q) * inv;
        if (v < -slack || u + v > 1.0 + slack) { continue; }
        let t = dot(tri.e2, q) * inv;
        let closer = t < res.t || (checkFacing && t == res.t && (!res.hit || tri.triId < res.triId));
        if (t >= 0.0 && closer) {
          let cu = clamp(u, 0.0, 1.0);
          let cv = clamp(v, 0.0, 1.0 - cu);
          res = HitResult(true, ti, tri.triId, t, cu, cv);
          if (anyHit) { return res; }
        }
      }
    }
    i++;
  }
  return res;
}

fn raycastFacing(root: i32, o: vec3<f32>, d: vec3<f32>, maxT: f32, facingDir: vec3<f32>, anyHit: bool) -> HitResult {
  return raycastBvh(root, o, d, maxT, facingDir, true, anyHit, EDGE_SLACK);
}

fn triDist(tri: BakeTri, p: vec3<f32>, u: f32, v: f32) -> vec3<f32> {
  let q = tri.a + u * tri.e1 + v * tri.e2 - p;
  return vec3<f32>(u, v, dot(q, q));
}

fn closestOnTri(tri: BakeTri, p: vec3<f32>) -> vec3<f32> {
  let a = tri.a;
  let ab = tri.e1;
  let ac = tri.e2;
  let ap = p - a;
  let d1 = dot(ab, ap);
  let d2 = dot(ac, ap);
  if (d1 <= 0.0 && d2 <= 0.0) { return triDist(tri, p, 0.0, 0.0); }
  let bp = p - (a + ab);
  let d3 = dot(ab, bp);
  let d4 = dot(ac, bp);
  if (d3 >= 0.0 && d4 <= d3) { return triDist(tri, p, 1.0, 0.0); }
  let vc = d1 * d4 - d3 * d2;
  if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) { return triDist(tri, p, d1 / (d1 - d3), 0.0); }
  let cp = p - (a + ac);
  let d5 = dot(ab, cp);
  let d6 = dot(ac, cp);
  if (d6 >= 0.0 && d5 <= d6) { return triDist(tri, p, 0.0, 1.0); }
  let vb = d5 * d2 - d1 * d6;
  if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) { return triDist(tri, p, 0.0, d2 / (d2 - d6)); }
  let va = d3 * d6 - d5 * d4;
  if (va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0) {
    let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    return triDist(tri, p, 1.0 - w, w);
  }
  let denom = va + vb + vc;
  if (!(denom > 0.0)) { return triDist(tri, p, 0.0, 0.0); }
  return triDist(tri, p, vb / denom, vc / denom);
}

fn nearestInBvh(root: i32, p: vec3<f32>, facingDir: vec3<f32>, checkFacing: bool) -> HitResult {
  var res = HitResult(false, 0u, 0xffffffffu, 1e30, 0.0, 0.0);
  if (root < 0) { return res; }
  var stackNode: array<u32, 64>;
  var stackDist: array<f32, 64>;
  var sp: i32 = 1;
  stackNode[0] = u32(root);
  stackDist[0] = boxDistSq(nodes[u32(root)], p);
  while (sp > 0) {
    sp -= 1;
    let ni = stackNode[sp];
    if (res.hit && stackDist[sp] > res.t + res.t * 1e-5 + 1e-7) { continue; }
    let node = nodes[ni];
    if (node.first < 0) {
      let start = u32(-1 - node.first);
      let count = node.endAndCount & 15u;
      for (var k = 0u; k < count; k++) {
        let ti = start + k;
        let tri = tris[ti];
        if (checkFacing && dot(tri.faceN, facingDir) <= FACING_MIN) { continue; }
        let uvD = closestOnTri(tri, p);
        if (!res.hit || uvD.z < res.t || (uvD.z == res.t && tri.triId < res.triId)) {
          res = HitResult(true, ti, tri.triId, uvD.z, uvD.x, uvD.y);
        }
      }
    } else if (sp < 62) {
      let leftIdx = ni + 1u;
      let rightIdx = nodes[leftIdx].endAndCount >> 4u;
      let dl = boxDistSq(nodes[leftIdx], p);
      let dr = boxDistSq(nodes[rightIdx], p);
      let farIdx = select(leftIdx, rightIdx, dl <= dr);
      let nearIdx = select(rightIdx, leftIdx, dl <= dr);
      stackNode[sp] = farIdx;  stackDist[sp] = select(dl, dr, dl <= dr); sp += 1;
      stackNode[sp] = nearIdx; stackDist[sp] = select(dr, dl, dl <= dr); sp += 1;
    }
  }
  return res;
}

fn nearestFallback(root: i32, p: vec3<f32>, c: vec3<f32>) -> HitResult {
  let facing = nearestInBvh(root, p, c, true);
  if (facing.hit) { return facing; }
  return nearestInBvh(root, p, c, false);
}

fn triPoint(h: HitResult) -> vec3<f32> {
  let tri = tris[h.triIdx];
  return tri.a + tri.e1 * h.u + tri.e2 * h.v;
}

fn interpNormal(triIdx: u32, u: f32, v: f32) -> vec3<f32> {
  let tn = triNormals[triIdx];
  let w0 = 1.0 - u - v;
  let n = tn.n0.xyz * w0 + tn.n1.xyz * u + tn.n2.xyz * v;
  let len = length(n);
  return select(vec3<f32>(0.0, 0.0, 1.0), n / len, len > 0.0);
}

fn tangentNormal(nd: vec3<f32>, n: vec3<f32>, tanHand: vec4<f32>) -> vec3<f32> {
  var t0 = tanHand.xyz - n * dot(tanHand.xyz, n);
  let tLen = length(t0);
  if (tLen > 0.0) {
    t0 = t0 / tLen;
  } else {
    t0 = helperBasisX(n);
  }
  let b = cross(n, t0);
  let handed = select(tanHand.w, 1.0, tanHand.w == 0.0);
  let tn = vec3<f32>(dot(nd, t0), dot(nd, b) / handed, dot(nd, n));
  let len = length(tn);
  return select(vec3<f32>(0.0, 0.0, 1.0), tn / len, len > 0.0);
}

fn hash3(x: i32, y: i32, z: i32, seed: i32) -> f32 {
  var h = (bitcast<u32>(x) * 0x27d4eb2du) ^
          (bitcast<u32>(y) * 0x165667b1u) ^
          (bitcast<u32>(z) * 0x9e3779b1u) ^
          (bitcast<u32>(seed) * 0x85ebca77u);
  h = (h ^ (h >> 15u)) * 0x85ebca6bu;
  h = (h ^ (h >> 13u)) * 0xc2b2ae35u;
  return f32(h ^ (h >> 16u)) * (1.0 / 4294967296.0);
}

fn valueNoise3(p: vec3<f32>, scale: f32, seed: i32) -> f32 {
  let s = p / scale;
  let fl = floor(s);
  let ix = i32(fl.x);
  let iy = i32(fl.y);
  let iz = i32(fl.z);
  let f = s - fl;
  let u = f * f * (vec3<f32>(3.0) - 2.0 * f);
  let c000 = hash3(ix,     iy,     iz,     seed);
  let c100 = hash3(ix + 1, iy,     iz,     seed);
  let c010 = hash3(ix,     iy + 1, iz,     seed);
  let c110 = hash3(ix + 1, iy + 1, iz,     seed);
  let c001 = hash3(ix,     iy,     iz + 1, seed);
  let c101 = hash3(ix + 1, iy,     iz + 1, seed);
  let c011 = hash3(ix,     iy + 1, iz + 1, seed);
  let c111 = hash3(ix + 1, iy + 1, iz + 1, seed);
  let p0 = mix(mix(c000, c100, u.x), mix(c010, c110, u.x), u.y);
  let p1 = mix(mix(c001, c101, u.x), mix(c011, c111, u.x), u.y);
  return mix(p0, p1, u.z);
}

fn resolveCorrespond(at: ActiveTexel) -> HitRecord {
  let p = at.posGroup.xyz;
  let g = bitcast<i32>(at.posGroup.w);
  let n = at.nrmFlags.xyz;
  let averaged = bitcast<u32>(at.nrmFlags.w) != 0u;
  let cage = at.cageIsland.xyz;

  let gMeta0 = metaBuf[u32(g) * 2u];
  let root = bitcast<i32>(gMeta0.x);
  let solidRoot = bitcast<i32>(gMeta0.y);
  let offset = gMeta0.z;
  let maxRay = gMeta0.w;

  let cBase = u32(g) * 5u;
  atomicAdd(&counters[cBase], 1u);

  var c = cage;
  var origin = p + c * offset;
  var found = raycastFacing(root, origin, -c, maxRay, c, false);
  var rayHit = found.hit;
  var q = vec3<f32>(0.0);
  if (found.hit) {
    q = origin - c * found.t;
  } else {
    found = nearestFallback(root, p, c);
    q = triPoint(found);
  }

  if (averaged && rayHit && (cfg.flags & 1u) == 0u) {
    let turned = dot(interpNormal(found.triIdx, found.u, found.v), n);
    if (turned < OWN_SIDE_COS) {
      let ownOrigin = p + n * offset;
      let own = raycastFacing(root, ownOrigin, -n, maxRay, n, false);
      if (own.hit && dot(interpNormal(own.triIdx, own.u, own.v), n) > turned) {
        found = own;
        c = n;
        q = ownOrigin - n * own.t;
      }
    }
  }
  atomicAdd(&counters[cBase + select(2u, 1u, rayHit)], 1u);

  let cageOrigin = p + cage * offset;
  var isClipped = raycastFacing(root, cageOrigin, cage, maxRay, cage, true).hit;
  if (!isClipped && !rayHit) {
    isClipped = raycastFacing(root, cageOrigin - cage * maxRay, -cage, maxRay, cage, true).hit;
  }
  if (isClipped) { atomicAdd(&counters[cBase + 3u], 1u); }

  let tri = tris[found.triIdx];
  if ((tri.flags & 2u) != 0u) { atomicAdd(&counters[cBase + 4u], 1u); }

  let nd = interpNormal(found.triIdx, found.u, found.v);
  var heightVal = dot(q - p, c);
  if ((tri.flags & 1u) != 0u) {
    let solidOrigin = p + c * offset;
    let solidHit = raycastFacing(solidRoot, solidOrigin, -c, maxRay, c, false);
    if (solidHit.hit) {
      heightVal = dot(solidOrigin - c * solidHit.t - p, c);
    } else {
      let near = nearestFallback(solidRoot, p, c);
      heightVal = select(0.0, dot(triPoint(near) - p, c), near.hit);
    }
  }
  let hitFlags = select(0u, 1u, rayHit) | select(0u, 2u, isClipped) | select(0u, 4u, (tri.flags & 2u) != 0u);
  return HitRecord(
    vec4<f32>(q, heightVal),
    vec4<f32>(nd, bitcast<f32>(found.triIdx)),
    vec4<u32>(tri.slot, u32(g), hitFlags, 0u),
  );
}

fn evaluateHit(at: ActiveTexel, hr: HitRecord) {
  let texel = at.info.x;
  let n = at.nrmFlags.xyz;
  let island = bitcast<i32>(at.cageIsland.w);
  let q = hr.q_height.xyz;
  let heightVal = hr.q_height.w;
  let nd = hr.nd_tri.xyz;
  let g = hr.slot_g_flags.y;
  let solidRoot = bitcast<i32>(metaBuf[g * 2u].y);
  let aoReach = metaBuf[g * 2u + 1u].x;
  guides[texel] = Guide(q, 1.0, nd, island);

  var aoVal = 1.0;
  if ((cfg.flags & 2u) != 0u && solidRoot >= 0 && cfg.aoRays > 0u) {
    let e1 = helperBasisX(nd);
    let e2 = cross(nd, e1);
    let aoO = q + nd * cfg.aoEps;
    let ang = turnAngle(texel);
    let ca = cos(ang);
    let sa = sin(ang);
    var sum = 0.0;
    for (var k = 0u; k < cfg.aoRays; k++) {
      let r = metaBuf[cfg.rayOffset + k];
      let d = e1 * (r.x * ca - r.y * sa) + e2 * (r.x * sa + r.y * ca) + nd * r.z;
      sum += raycastBvh(solidRoot, aoO, d, aoReach, nd, false, false, 0.0).t / aoReach;
    }
    aoVal = sum / f32(cfg.aoRays);
  }

  let slotBase = cfg.slotOffset + hr.slot_g_flags.x * 4u;
  let slotBaseColor = metaBuf[slotBase];
  let slotEmissive = metaBuf[slotBase + 1u];
  let slotRm = metaBuf[slotBase + 2u];
  let slotMatId = metaBuf[slotBase + 3u];

  for (var m = 0u; m < cfg.mapCount; m++) {
    var val = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    switch (mapKind(m)) {
      case 0u: { val = vec4<f32>(tangentNormal(nd, n, at.tanHand), 1.0); }
      case 1u: { val = vec4<f32>(nd, 1.0); }
      case 2u: { val = vec4<f32>(heightVal, 0.0, 0.0, 1.0); }
      case 3u: { val = vec4<f32>(q, 1.0); }
      case 4u: { val = vec4<f32>(0.0, valueNoise3(q, cfg.noiseScale, cfg.noiseSeed), 0.0, 1.0); }
      case 5u: { val = vec4<f32>(aoVal, slotRm.x, slotRm.y, heightVal); }
      case 6u: { val = slotBaseColor; }
      case 7u: { val = vec4<f32>(slotEmissive.xyz, 1.0); }
      case 8u: { val = vec4<f32>(slotMatId.xyz, 1.0); }
      case 9u: { val = vec4<f32>(aoVal, 0.0, 0.0, 1.0); }
      default: {}
    }
    sampled[m * cfg.texels + texel] = val;
  }
}

@compute @workgroup_size(${WORKGROUP_1D})
fn correspondAndAo(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= cfg.activeCount) { return; }
  let at = activeTexels[idx];
  let hr = resolveCorrespond(at);
  evaluateHit(at, hr);
}

@compute @workgroup_size(${WORKGROUP_1D})
fn correspondOnly(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= cfg.activeCount) { return; }
  hitsBuf[idx] = resolveCorrespond(activeTexels[idx]);
}

@compute @workgroup_size(${WORKGROUP_1D})
fn evalFromCorrespond(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= cfg.activeCount) { return; }
  evaluateHit(activeTexels[idx], hitsBuf[idx]);
}
`;

const FILTER_WGSL = bakeFilterShader(true);

const JFA_WGSL = /* wgsl */ `
struct JfaConfig {
  width: u32,
  height: u32,
  step: i32,
  gutter: u32,
}

${BAKE_GUIDE_WGSL}

@group(0) @binding(0) var<uniform> cfg: JfaConfig;
@group(0) @binding(1) var<storage, read> guides: array<Guide>;
@group(0) @binding(2) var<storage, read> seedIn: array<i32>;
@group(0) @binding(3) var<storage, read_write> seedOut: array<i32>;

@compute @workgroup_size(${WORKGROUP_2D}, ${WORKGROUP_2D})
fn jfaInit(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= cfg.width || id.y >= cfg.height) { return; }
  let i = id.y * cfg.width + id.x;
  seedOut[i] = select(-1, i32(i), guides[i].weight > 0.0);
}

@compute @workgroup_size(${WORKGROUP_2D}, ${WORKGROUP_2D})
fn jfaInitMask(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= cfg.width || id.y >= cfg.height) { return; }
  let i = id.y * cfg.width + id.x;
  seedOut[i] = select(-1, i32(i), seedIn[i] >= 0);
}

@compute @workgroup_size(${WORKGROUP_2D}, ${WORKGROUP_2D})
fn jfaStep(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= cfg.width || id.y >= cfg.height) { return; }
  let i = id.y * cfg.width + id.x;
  let w = i32(cfg.width);
  let h = i32(cfg.height);
  let px = i32(id.x);
  let py = i32(id.y);
  var bestSeed = seedIn[i];
  var bestDist = 0x7fffffff;
  if (bestSeed >= 0) {
    let sx = bestSeed % w;
    let sy = bestSeed / w;
    let dx = px - sx;
    let dy = py - sy;
    bestDist = dx * dx + dy * dy;
  }
  let s = cfg.step;
  for (var oy = -1; oy <= 1; oy++) {
    let ny = py + oy * s;
    if (ny < 0 || ny >= h) { continue; }
    for (var ox = -1; ox <= 1; ox++) {
      let nx = px + ox * s;
      if (nx < 0 || nx >= w) { continue; }
      let cand = seedIn[u32(ny * w + nx)];
      if (cand < 0) { continue; }
      let sx = cand % w;
      let sy = cand / w;
      let dx = px - sx;
      let dy = py - sy;
      let d2 = dx * dx + dy * dy;
      if (d2 < bestDist || (d2 == bestDist && cand < bestSeed)) {
        bestDist = d2;
        bestSeed = cand;
      }
    }
  }
  seedOut[i] = bestSeed;
}
`;

const ENCODE_CONFIG_WGSL = /* wgsl */ `struct EncodeConfig {
  width: u32,
  height: u32,
  texels: u32,
  mapCount: u32,
  gutterDistSq: u32,
  flags: u32, // bit 0: isFill, bit 1: hasJfa
  pad0: u32,
  pad1: u32,
  heightMin: f32,
  invHeightSpan: f32,
  invCurvRange: f32,
  ewNoiseAmt: f32,
  ew0: f32,
  ew1: f32,
  cav0: f32,
  cav1: f32,
  posMin: vec4<f32>,
  posExt: vec4<f32>,
  enc0: vec4<u32>,
  enc1: vec4<u32>,
  bg: array<vec4<f32>, 8>,
}`;

const ENCODE_FUNCTIONS_WGSL = /* wgsl */ `fn encKind(m: u32) -> u32 {
  if (m < 4u) { return cfg.enc0[m]; }
  return cfg.enc1[m - 4u];
}
fn srgbChannel(v: f32) -> f32 {
  let c = clamp(v, 0.0, 1.0);
  if (c <= 0.0031308) { return 12.92 * c; }
  return 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}
fn bgColorFor(m: u32, kind: u32) -> vec4<f32> {
  let bg = cfg.bg[m];
  if (kind == 8u || kind == 10u) {
    return vec4<f32>(srgbChannel(bg.x), srgbChannel(bg.y), srgbChannel(bg.z), bg.w);
  }
  return bg;
}`;

const ENCODE_DILATE_U8_WGSL = /* wgsl */ `
${ENCODE_CONFIG_WGSL}

${BAKE_GUIDE_WGSL}

@group(0) @binding(0) var<uniform> cfg: EncodeConfig;
@group(0) @binding(1) var<storage, read> guides: array<Guide>;
@group(0) @binding(2) var<storage, read> filtered: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> valOut: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> srcOut: array<i32>;

${ENCODE_FUNCTIONS_WGSL}

fn smoothStepRange(a: f32, b: f32, x: f32) -> f32 {
  if (b <= a) { return select(0.0, 1.0, x >= b); }
  let t = clamp((x - a) / (b - a), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

fn gray(c: f32) -> vec4<f32> { return vec4<f32>(c, c, c, 1.0); }

fn encodePixel(v: vec4<f32>, kind: u32) -> vec4<f32> {
  switch (kind) {
    case 0u: {
      let len = length(v.xyz);
      return vec4<f32>(select(vec3<f32>(0.0, 0.0, 1.0), v.xyz / len, len > 0.0) * 0.5 + 0.5, 1.0);
    }
    case 1u: { return gray(clamp((v.x - cfg.heightMin) * cfg.invHeightSpan, 0.0, 1.0)); }
    case 2u: {
      let p = select(vec3<f32>(0.5), (v.xyz - cfg.posMin.xyz) / cfg.posExt.xyz, cfg.posExt.xyz > vec3<f32>(0.0));
      return vec4<f32>(p, 1.0);
    }
    case 3u: { return gray(clamp(0.5 + 0.5 * v.x * cfg.invCurvRange, 0.0, 1.0)); }
    case 4u: { return gray(smoothStepRange(cfg.ew0, cfg.ew1, v.x * cfg.invCurvRange) * (1.0 - cfg.ewNoiseAmt * v.y)); }
    case 5u: { return gray(smoothStepRange(cfg.cav0, cfg.cav1, -v.x * cfg.invCurvRange)); }
    case 6u: { return gray(v.x); }
    case 7u: { return vec4<f32>(v.xyz, clamp((v.w - cfg.heightMin) * cfg.invHeightSpan, 0.0, 1.0)); }
    case 8u: { return vec4<f32>(srgbChannel(v.x), srgbChannel(v.y), srgbChannel(v.z), clamp(v.w, 0.0, 1.0)); }
    case 9u: { return vec4<f32>(v.xyz, 1.0); }
    default: { return vec4<f32>(srgbChannel(v.x), srgbChannel(v.y), srgbChannel(v.z), 1.0); }
  }
}

@compute @workgroup_size(${WORKGROUP_2D}, ${WORKGROUP_2D})
fn encodeCovered(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= cfg.width || id.y >= cfg.height) { return; }
  let i = id.y * cfg.width + id.x;
  let m = id.z;
  let kind = encKind(m);
  let outIdx = m * cfg.texels + i;
  let covered = guides[i].weight > 0.0;
  if (m == 0u) {
    srcOut[i] = select(-1, max(0, guides[i].chart), covered);
  }
  valOut[outIdx] = select(bgColorFor(m, kind), encodePixel(filtered[outIdx], kind), covered);
}
`;

const DILATE_RING_WGSL = /* wgsl */ `
struct DilateConfig {
  width: u32,
  height: u32,
  texels: u32,
  rings: u32,
  categoricalMask: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var<uniform> cfg: DilateConfig;
@group(0) @binding(1) var<storage, read> srcIn: array<i32>;
@group(0) @binding(2) var<storage, read_write> srcOut: array<i32>;
@group(0) @binding(3) var<storage, read> valIn: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> valOut: array<vec4<f32>>;

var<workgroup> tileSrcA: array<i32, 256>;
var<workgroup> tileSrcB: array<i32, 256>;
var<workgroup> tileValA: array<vec4<f32>, 256>;
var<workgroup> tileValB: array<vec4<f32>, 256>;

fn readSharedSrc(idx: u32, phase: u32) -> i32 {
  if ((phase & 1u) == 0u) { return tileSrcA[idx]; }
  return tileSrcB[idx];
}

fn readSharedVal(idx: u32, phase: u32) -> vec4<f32> {
  if ((phase & 1u) == 0u) { return tileValA[idx]; }
  return tileValB[idx];
}

fn writeShared(idx: u32, phase: u32, s: i32, v: vec4<f32>) {
  if ((phase & 1u) == 0u) {
    tileSrcB[idx] = s;
    tileValB[idx] = v;
  } else {
    tileSrcA[idx] = s;
    tileValA[idx] = v;
  }
}

@compute @workgroup_size(16, 16)
fn dilateRings(@builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>) {
  let m = wid.z;
  let lx = lid.x;
  let ly = lid.y;
  let li = ly * 16u + lx;
  let px = i32(wid.x * 8u) + i32(lx) - 4;
  let py = i32(wid.y * 8u) + i32(ly) - 4;
  let inImg = px >= 0 && py >= 0 && px < i32(cfg.width) && py < i32(cfg.height);
  let gi = select(0u, u32(py) * cfg.width + u32(px), inImg);
  let mapOff = m * cfg.texels;
  tileSrcA[li] = select(-1, srcIn[gi], inImg);
  tileValA[li] = select(vec4<f32>(0.0), valIn[mapOff + gi], inImg);
  let categorical = (cfg.categoricalMask & (1u << m)) != 0u;

  for (var r = 0u; r < cfg.rings; r++) {
    workgroupBarrier();
    let curSrc = readSharedSrc(li, r);
    let curVal = readSharedVal(li, r);
    if (!inImg || curSrc >= 0) {
      writeShared(li, r, curSrc, curVal);
    } else {
      var nSrc: array<i32, 8>;
      var nIdx: array<u32, 8>;
      var nCnt = 0u;
      for (var dy = -1; dy <= 1; dy++) {
        let ny = i32(ly) + dy;
        if (ny < 0 || ny >= 16) { continue; }
        for (var dx = -1; dx <= 1; dx++) {
          if (dx == 0 && dy == 0) { continue; }
          let nx = i32(lx) + dx;
          if (nx < 0 || nx >= 16) { continue; }
          let ni = u32(ny * 16 + nx);
          let s = readSharedSrc(ni, r);
          if (s >= 0) {
            nSrc[nCnt] = s;
            nIdx[nCnt] = ni;
            nCnt += 1u;
          }
        }
      }
      if (nCnt == 0u) {
        writeShared(li, r, -1, curVal);
      } else {
        var dom = -1;
        var bestCount = 0u;
        for (var k = 0u; k < nCnt; k++) {
          let cand = nSrc[k];
          var c = 0u;
          for (var p = 0u; p <= k; p++) {
            if (nSrc[p] == cand) { c += 1u; }
          }
          if (c > bestCount) {
            bestCount = c;
            dom = cand;
          }
        }
        var sum = vec4<f32>(0.0);
        var hits = 0u;
        for (var k = 0u; k < nCnt; k++) {
          if (nSrc[k] != dom) { continue; }
          sum += readSharedVal(nIdx[k], r);
          hits += 1u;
          if (categorical) { break; }
        }
        writeShared(li, r, dom, sum / f32(hits));
      }
    }
  }
  workgroupBarrier();
  if (lx >= 4u && lx < 12u && ly >= 4u && ly < 12u && inImg) {
    let finalSrc = readSharedSrc(li, cfg.rings);
    let finalVal = readSharedVal(li, cfg.rings);
    if (m == 0u) {
      srcOut[gi] = finalSrc;
    }
    valOut[mapOff + gi] = finalVal;
  }
}
`;

const PACK_U8_WGSL = /* wgsl */ `
${ENCODE_CONFIG_WGSL}

@group(0) @binding(0) var<uniform> cfg: EncodeConfig;
@group(0) @binding(1) var<storage, read> srcChart: array<i32>;
@group(0) @binding(2) var<storage, read> dilated: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> seeds: array<i32>;
@group(0) @binding(4) var<storage, read_write> packedOut: array<u32>;

${ENCODE_FUNCTIONS_WGSL}

fn packRgba8(c: vec4<f32>) -> u32 {
  let r = u32(clamp(round(c.x * 255.0), 0.0, 255.0));
  let g = u32(clamp(round(c.y * 255.0), 0.0, 255.0));
  let b = u32(clamp(round(c.z * 255.0), 0.0, 255.0));
  let a = u32(clamp(round(c.w * 255.0), 0.0, 255.0));
  return r | (g << 8u) | (b << 16u) | (a << 24u);
}

@compute @workgroup_size(${WORKGROUP_2D}, ${WORKGROUP_2D})
fn packU8(@builtin(global_invocation_id) id: vec3<u32>) {
  if (id.x >= cfg.width || id.y >= cfg.height) { return; }
  let i = id.y * cfg.width + id.x;
  let m = id.z;
  let kind = encKind(m);
  let outIdx = m * cfg.texels + i;
  if (srcChart[i] >= 0) {
    packedOut[outIdx] = packRgba8(dilated[outIdx]);
    return;
  }
  var fallbackIdx: i32 = -1;
  if ((cfg.flags & 2u) != 0u) {
    let s = seeds[i];
    if (s >= 0) {
      if ((cfg.flags & 1u) != 0u) {
        fallbackIdx = s;
      } else {
        let sx = s % i32(cfg.width);
        let sy = s / i32(cfg.width);
        let dx = i32(id.x) - sx;
        let dy = i32(id.y) - sy;
        if (u32(dx * dx + dy * dy) <= cfg.gutterDistSq) {
          fallbackIdx = s;
        }
      }
    }
  }
  if (fallbackIdx >= 0) {
    packedOut[outIdx] = packRgba8(dilated[m * cfg.texels + u32(fallbackIdx)]);
    return;
  }
  packedOut[outIdx] = packRgba8(bgColorFor(m, kind));
}
`;

type CachedGpuBakePipelines = ReturnType<typeof createGpuBakePipelines>;
const pipelineCache = new WeakMap<GPUDevice, CachedGpuBakePipelines>();

function getGpuBakePipelines(device: GPUDevice): CachedGpuBakePipelines {
  let cached = pipelineCache.get(device);
  if (cached === undefined) {
    cached = createGpuBakePipelines(device);
    pipelineCache.set(device, cached);
  }
  return cached;
}

function createGpuBakePipelines(device: GPUDevice) {
  const mk = (label: string, code: string) => device.createShaderModule({ label, code });
  const stage = <const E extends readonly string[]>(
    read: readonly number[],
    write: readonly number[],
    mod: GPUShaderModule,
    entries: E,
  ): [GPUBindGroupLayout, ...{ [K in keyof E]: GPUComputePipeline }] => {
    const layout = bakeBufferLayout(device, read, write);
    const pl = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    return [
      layout,
      ...entries.map((entryPoint) =>
        device.createComputePipeline({ layout: pl, compute: { module: mod, entryPoint } }),
      ),
    ] as unknown as [GPUBindGroupLayout, ...{ [K in keyof E]: GPUComputePipeline }];
  };
  const correspondMod = mk('Modeling GPU correspond + AO baker', CORRESPOND_WGSL);
  const [correspondLayout, correspondPipeline] = stage([1, 2, 3, 4, 5], [6, 7, 8], correspondMod, [
    'correspondAndAo',
  ]);
  const [correspondOnlyLayout, correspondOnlyPipeline] = stage(
    [1, 2, 3, 4, 5],
    [8, 9],
    correspondMod,
    ['correspondOnly'],
  );
  const [evalCorrespondLayout, evalCorrespondPipeline] = stage(
    [1, 2, 4, 5],
    [6, 7, 9],
    correspondMod,
    ['evalFromCorrespond'],
  );
  const [filterLayout, prefilterPipeline, splineFilterPipeline] = stage(
    [1, 2],
    [3, 4],
    mk('Modeling GPU bake filter', FILTER_WGSL),
    ['prefilter', 'splineFilter'],
  );
  const [jfaLayout, jfaInitPipeline, jfaInitMaskPipeline, jfaStepPipeline] = stage(
    [1, 2],
    [3],
    mk('Modeling GPU JFA dilation', JFA_WGSL),
    ['jfaInit', 'jfaInitMask', 'jfaStep'],
  );
  const [encodeLayout, encodePipeline] = stage(
    [1, 2],
    [3, 4],
    mk('Modeling GPU encode covered texels', ENCODE_DILATE_U8_WGSL),
    ['encodeCovered'],
  );
  const [dilateLayout, dilatePipeline] = stage(
    [1, 3],
    [2, 4],
    mk('Modeling GPU tiled ring dilation', DILATE_RING_WGSL),
    ['dilateRings'],
  );
  const [packLayout, packPipeline] = stage(
    [1, 2, 3],
    [4],
    mk('Modeling GPU pack RGBA8', PACK_U8_WGSL),
    ['packU8'],
  );
  return {
    correspondLayout,
    correspondPipeline,
    correspondOnlyLayout,
    correspondOnlyPipeline,
    evalCorrespondLayout,
    evalCorrespondPipeline,
    filterLayout,
    prefilterPipeline,
    splineFilterPipeline,
    jfaLayout,
    jfaInitPipeline,
    jfaInitMaskPipeline,
    jfaStepPipeline,
    encodeLayout,
    encodePipeline,
    dilateLayout,
    dilatePipeline,
    packLayout,
    packPipeline,
  };
}

export interface GpuBakeCorrespondResult {
  readonly output: BackendOutput<'bake'>;
  readonly prepackedTextures?: Partial<Record<BakeMapKind, TextureAsset>>;
}

/**
 * Reusable WebGPU correspondence state computed once per `(base, detail, cage, resolution)`.
 * Stores the compact `ActiveTexel` descriptors, GPU `HitRecord` words (12 u32/f32 per active texel),
 * UV chart/island masks, audit counters, and cached flat BVH arrays so subsequent
 * `evaluateBakeMapsWithGpu` calls can iterate on AO, curvature/edgeWear, slots, or new map sets
 * without re-rasterizing UVs or repeating primary correspondence raycasts.
 */
export interface GpuCorrespondenceData extends FlatGpuBvh {
  readonly prepared: PreparedBake;
  readonly width: number;
  readonly height: number;
  readonly texels: number;
  readonly activeCount: number;
  readonly activeF32: Float32Array;
  readonly hitsWords: Uint32Array;
  readonly weight: Float64Array;
  readonly island: Int32Array;
  readonly counters: Uint32Array;
  readonly stack: BakeStack;
  readonly handedness: BakeHandedness;
}

function fitsGpuGridLimits(
  device: GPUDevice,
  width: number,
  height: number,
  maxBindingBytes = 0,
): boolean {
  const {
    maxStorageBuffersPerShaderStage,
    maxStorageBufferBindingSize,
    maxComputeWorkgroupsPerDimension,
  } = device.limits;
  return (
    maxStorageBuffersPerShaderStage >= 8 &&
    maxBindingBytes <= maxStorageBufferBindingSize &&
    Math.ceil(width / WORKGROUP_2D) <= maxComputeWorkgroupsPerDimension &&
    Math.ceil(height / WORKGROUP_2D) <= maxComputeWorkgroupsPerDimension
  );
}

function validateGpuEvalCapabilities(prepared: PreparedBake, device: GPUDevice, wantMips: boolean) {
  const { params } = prepared;
  if (
    params.target !== 'texture' ||
    params.analytic !== undefined ||
    params.samples !== 1 ||
    params.maps.length === 0 ||
    params.maps.length > 8 ||
    !guided(params) ||
    params.ao.scope !== 'group' ||
    params.ao.floor !== undefined ||
    params.ao.attenuation !== 'linear' ||
    params.ao.rays > 64
  ) {
    return undefined;
  }
  const grid = gridOf(params);
  if (grid.u || grid.v) return undefined;
  const mapKindIds: number[] = [];
  const encodeKindIds: number[] = [];
  let canEmitU8Direct = !wantMips;
  for (const kind of params.maps) {
    const id = MAP_KIND_ID[kind];
    const eid = ENCODE_KIND_ID[kind];
    if (id === undefined || eid === undefined) return undefined;
    if (kind === 'height' && params.height.bits === 16) canEmitU8Direct = false;
    mapKindIds.push(id);
    encodeKindIds.push(eid);
  }
  const { w: width, h: height } = grid;
  const texels = width * height;
  if (
    !fitsGpuGridLimits(
      device,
      width,
      height,
      Math.max(texels * 16 * params.maps.length, texels * 32),
    )
  ) {
    return undefined;
  }
  return { width, height, texels, mapKindIds, encodeKindIds, canEmitU8Direct };
}

interface FlatGpuBvh {
  readonly nodesU32: Uint32Array;
  readonly trisU32: Uint32Array;
  readonly triNormalsF32: Float32Array;
  readonly groupRoots: Int32Array;
  readonly groupSolidRoots: Int32Array;
}

function buildWasmGroupBvhs(
  groups: PreparedBake['groups'],
  gpu: ReturnType<PreparedBake['baker']['_gpuInputs']>,
) {
  if (getModelingKernelWasm() === undefined) return undefined;
  const detailTriCount = gpu.detail.indices.length / 3;
  const combinedStray = new Uint8Array(detailTriCount);
  let totalGroupTris = 0;
  for (const g of groups) {
    totalGroupTris += g.map.length;
    if (g.solidMap !== g.map) totalGroupTris += g.solidMap.length;
    for (let i = 0; i < g.stray.length; i++) {
      if ((g.stray[i] as number) !== 0) combinedStray[i] = 1;
    }
  }
  const groupTris = new Uint32Array(totalGroupTris);
  const groupRanges = new Uint32Array(groups.length * 4);
  let cursor = 0;
  for (const [i, group] of groups.entries()) {
    const start = cursor;
    groupTris.set(group.map, cursor);
    cursor += group.map.length;
    groupRanges[i * 4] = start;
    groupRanges[i * 4 + 1] = cursor;
    groupRanges[i * 4 + 2] = group.solidMap === group.map ? start : cursor;
    if (group.solidMap !== group.map) {
      groupTris.set(group.solidMap, cursor);
      cursor += group.solidMap.length;
    }
    groupRanges[i * 4 + 3] = cursor;
  }

  return buildGpuBakeBvhGroups({
    positions: gpu.detail.position,
    normals: gpu.detail.normal,
    indices: gpu.detail.indices,
    slots: gpu.detail.triangleSlot,
    floater: gpu.floater,
    stray: combinedStray,
    groupTris,
    groupRanges,
  });
}

/** Native tree words stay valid through the synchronous reader, including immediate GPU uploads. */
function withFlatGpuBvh<T>(
  prepared: PreparedBake,
  device: GPUDevice,
  read: (tree: FlatGpuBvh, borrowed: boolean) => T,
): T | undefined {
  const { baker, groups } = prepared;
  const gpu = baker._gpuInputs();
  const wasmBvh = buildWasmGroupBvhs(groups, gpu);
  if (wasmBvh !== undefined) {
    try {
      const { nodesU32, trisU32, triNormalsF32, groupRootsI32 } = wasmBvh;
      if (
        !nodesU32.length ||
        !trisU32.length ||
        Math.max(nodesU32.byteLength, trisU32.byteLength, triNormalsF32.byteLength) >
          device.limits.maxStorageBufferBindingSize
      )
        return undefined;
      const groupRoots = new Int32Array(groups.length);
      const groupSolidRoots = new Int32Array(groups.length);
      for (let g = 0; g < groups.length; g++) {
        groupRoots[g] = groupRootsI32[g * 2] as number;
        groupSolidRoots[g] = groupRootsI32[g * 2 + 1] as number;
      }
      return read({ nodesU32, trisU32, triNormalsF32, groupRoots, groupSolidRoots }, true);
    } finally {
      wasmBvh.release();
    }
  }

  ensureGroupBvhs(prepared);
  let nodes = 0,
    triangles = 0;
  for (const group of groups) {
    if (group.map.length > 0) nodes += group.bvh.nodes;
    triangles += group.map.length;
    if (group.solid !== group.bvh && group.solidMap.length > 0) {
      nodes += group.solid.nodes;
      triangles += group.solidMap.length;
    }
  }
  if (
    !nodes ||
    !triangles ||
    Math.max(nodes * 32, triangles * 64) > device.limits.maxStorageBufferBindingSize
  )
    return undefined;
  const nodesF32 = new Float32Array(nodes * 8);
  const nodesI32 = new Int32Array(nodesF32.buffer);
  const nodesU32 = new Uint32Array(nodesF32.buffer);
  const trisF32 = new Float32Array(triangles * 16);
  const trisU32 = new Uint32Array(trisF32.buffer);
  const triNormalsF32 = new Float32Array(triangles * 12);
  const groupRoots = new Int32Array(groups.length);
  const groupSolidRoots = new Int32Array(groups.length);
  const cursor = { node: 0, triangle: 0 };
  const append = (tree: GroupBake['bvh'], map: Int32Array, stray: Uint8Array) =>
    tree._appendBakeTree(
      nodesF32,
      nodesI32,
      trisF32,
      trisU32,
      triNormalsF32,
      map,
      gpu.detail,
      gpu.faceNormal,
      gpu.floater,
      stray,
      cursor,
    );
  for (const [i, g] of groups.entries()) {
    const root = append(g.bvh, g.map, g.stray);
    groupRoots[i] = root;
    groupSolidRoots[i] = g.solid === g.bvh ? root : append(g.solid, g.solidMap, g.stray);
  }
  return read({ nodesU32, trisU32, triNormalsF32, groupRoots, groupSolidRoots }, false);
}

function rasterizeBaseUv(
  prepared: PreparedBake,
  width: number,
  height: number,
  texels: number,
  device: GPUDevice,
):
  | {
      readonly activeCount: number;
      readonly activeF32: Float32Array;
      readonly weight: Float64Array;
      readonly island: Int32Array;
      readonly stack: BakeStack;
      readonly handedness: BakeHandedness;
    }
  | undefined {
  const { baker, triangles, directions, hard, encoding, atlas } = prepared;
  if (atlas === undefined) return undefined;
  const { surface: b, islands, tiles, bins } = atlas;
  const weight = new Float64Array(texels);
  const island = new Int32Array(texels).fill(NONE);
  const tileWidth = Math.min(width, BAKE_TILE);
  const claimant = new Int32Array(tileWidth * Math.min(height, BAKE_TILE));
  const [innerH, outerH] = encoding.heightRange;
  const heightTolerance = STACK_HEIGHT * (outerH - innerH);
  const stack = { samples: 0, conflicts: 0, maxAngle: 0, maxHeight: 0, face: -1 };
  const handedness = { samples: 0, face: -1 };
  let firstStackTexel = -1;

  // A tile without triangles contributes no active texel or retained sample storage.
  const occupied = bins.reduce((n, bin) => n + Number(bin.length > 0), 0);
  const capacity = Math.min(texels, occupied * BAKE_TILE * BAKE_TILE);
  const activeF32 = new Float32Array(capacity * 20);
  const activeI32 = new Int32Array(activeF32.buffer);
  const activeU32 = new Uint32Array(activeF32.buffer);
  let activeCount = 0;

  const tileRows = Math.ceil(height / BAKE_TILE);
  const bIdx = b.indices;
  const bUv = b.uv;
  const bTan = b.tangent;
  const bFace = b.triangleFace;
  const surfaceAt = baseSurfaceAt(b, triangles, directions, hard);
  const uvCoords = (t: number) => {
    const i0 = bIdx[t * 3] as number;
    const i1 = bIdx[t * 3 + 1] as number;
    const i2 = bIdx[t * 3 + 2] as number;
    return [
      (bUv[i0 * 2] as number) * width,
      (bUv[i0 * 2 + 1] as number) * height,
      (bUv[i1 * 2] as number) * width,
      (bUv[i1 * 2 + 1] as number) * height,
      (bUv[i2 * 2] as number) * width,
      (bUv[i2 * 2 + 1] as number) * height,
    ] as const;
  };

  for (let ty = 0; ty < tileRows; ty++) {
    const y0 = ty * BAKE_TILE;
    const y1 = Math.min(height, y0 + BAKE_TILE);
    for (let tx = 0; tx < tiles; tx++) {
      const tileLeft = tx * BAKE_TILE;
      for (const t of bins[ty * tiles + tx] as number[]) {
        const i0 = bIdx[t * 3] as number;
        const i1 = bIdx[t * 3 + 1] as number;
        const i2 = bIdx[t * 3 + 2] as number;
        const [x0, y0u, x1, y1u, x2, y2u] = uvCoords(t);
        const area = (x1 - x0) * (y2u - y0u) - (x2 - x0) * (y1u - y0u);
        if (area === 0) continue;
        const invArea = 1 / area;
        const xa = Math.max(tileLeft, Math.floor(minOf([x0, x1, x2])));
        const xb = Math.min((tx + 1) * BAKE_TILE - 1, width - 1, Math.floor(maxOf([x0, x1, x2])));
        const ya = Math.max(y0, Math.floor(minOf([y0u, y1u, y2u])));
        const yb = Math.min(y1 - 1, Math.floor(maxOf([y0u, y1u, y2u])));

        const h0 = (bTan[i0 * 4 + 3] as number) < 0 ? -1 : 1;
        const isMixed =
          h0 !== ((bTan[i1 * 4 + 3] as number) < 0 ? -1 : 1) ||
          h0 !== ((bTan[i2 * 4 + 3] as number) < 0 ? -1 : 1);
        const isl = islands[t] as number;
        const face = bFace[t] as number;

        for (let y = ya; y <= yb; y++) {
          const py = y + 0.5;
          const tileRow = (y - y0) * tileWidth - tileLeft;
          for (let x = xa; x <= xb; x++) {
            const px = x + 0.5;
            const w1 = ((px - x0) * (y2u - y0u) - (x2 - x0) * (py - y0u)) * invArea;
            const w2 = ((x1 - x0) * (py - y0u) - (px - x0) * (y1u - y0u)) * invArea;
            const w0 = 1 - w1 - w2;
            if (w0 < 0 || w1 < 0 || w2 < 0) continue;
            const texel = y * width + x;
            if (weight[texel] !== 0) {
              if (w0 > 0 && w1 > 0 && w2 > 0) {
                ensureGroupBvhs(prepared);
                const first = claimant[tileRow + x] as number;
                const [fx0, fy0, fx1, fy1, fx2, fy2] = uvCoords(first);
                const fa = (fx1 - fx0) * (fy2 - fy0) - (fx2 - fx0) * (fy1 - fy0);
                const fw1 = ((px - fx0) * (fy2 - fy0) - (fx2 - fx0) * (py - fy0)) / fa;
                const fw2 = ((fx1 - fx0) * (py - fy0) - (px - fx0) * (fy1 - fy0)) / fa;
                const sample = (tri: number, w: readonly number[]) => {
                  const s = surfaceAt(tri, w);
                  return baker.stackSample(s.pos, s.nrm, s.ray, [s.tan, s.hand], s.g, s.averaged);
                };
                const aS = sample(first, [1 - fw1 - fw2, fw1, fw2]);
                const cS = sample(t, [w0, w1, w2]);
                const angle =
                  (atan2(length(cross(aS.normal, cS.normal)), dot(aS.normal, cS.normal)) * 180) /
                  Math.PI;
                const gap = Math.abs(aS.height - cS.height);
                stack.samples++;
                if (gap > stack.maxHeight) stack.maxHeight = gap;
                if (angle > stack.maxAngle) stack.maxAngle = angle;
                if (angle > STACK_ANGLE || gap > heightTolerance) {
                  stack.conflicts++;
                  if (firstStackTexel < 0 || texel < firstStackTexel) {
                    firstStackTexel = texel;
                    stack.face = face;
                  }
                }
              }
              continue;
            }
            claimant[tileRow + x] = t;
            weight[texel] = 1;
            island[texel] = isl;
            if (isMixed) {
              handedness.samples++;
              if (handedness.face === -1 || face < handedness.face) handedness.face = face;
            }
            const at = surfaceAt(t, [w0, w1, w2]);
            const o = activeCount * 20;
            activeF32.set(at.pos, o);
            activeI32[o + 3] = at.g;
            activeF32.set(at.nrm, o + 4);
            activeU32[o + 7] = at.averaged ? 1 : 0;
            activeF32.set(at.ray, o + 8);
            activeI32[o + 11] = isl;
            activeF32.set(at.tan, o + 12);
            activeF32[o + 15] = at.hand;
            activeU32[o + 16] = texel;
            activeCount++;
          }
        }
      }
    }
  }
  if (
    activeCount === 0 ||
    activeCount * 80 > device.limits.maxStorageBufferBindingSize ||
    Math.ceil(activeCount / WORKGROUP_1D) > device.limits.maxComputeWorkgroupsPerDimension
  ) {
    return undefined;
  }
  return {
    activeCount,
    activeF32: activeF32.subarray(0, activeCount * 20),
    weight,
    island,
    stack,
    handedness,
  };
}

function packMetaBufData(
  prepared: PreparedBake,
  groupRoots: Int32Array,
  groupSolidRoots: Int32Array,
  includeSlotsAndRays: boolean,
): Float32Array {
  const { params, baker, groups } = prepared;
  const gpu = baker._gpuInputs();
  const slotOffset = groups.length * 2;
  const rayOffset = slotOffset + gpu.slotSurface.length * 4;
  const aoRayCount = includeSlotsAndRays ? params.ao.rays : 0;
  const metaVec4Count = Math.max(1, includeSlotsAndRays ? rayOffset + aoRayCount : slotOffset);
  const f32 = new Float32Array(metaVec4Count * 4);
  const i32 = new Int32Array(f32.buffer);
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g];
    if (grp === undefined) continue;
    const o = g * 8;
    i32[o] = groupRoots[g] as number;
    i32[o + 1] = groupSolidRoots[g] as number;
    f32[o + 2] = grp.offset;
    f32[o + 3] = grp.maxRay;
    f32[o + 4] = grp.aoDistance;
  }
  if (includeSlotsAndRays) {
    for (let s = 0; s < gpu.slotSurface.length; s++) {
      const surf = gpu.slotSurface[s];
      const idCol = gpu.slotIds[s];
      if (surf === undefined || idCol === undefined) continue;
      const o = (slotOffset + s * 4) * 4;
      f32[o] = surf.baseColor[0] ?? 1;
      f32[o + 1] = surf.baseColor[1] ?? 1;
      f32[o + 2] = surf.baseColor[2] ?? 1;
      f32[o + 3] = surf.baseColor[3] ?? 1;
      f32[o + 4] = surf.emissive[0] ?? 0;
      f32[o + 5] = surf.emissive[1] ?? 0;
      f32[o + 6] = surf.emissive[2] ?? 0;
      f32[o + 7] = 1;
      f32[o + 8] = surf.roughness;
      f32[o + 9] = surf.metallic;
      f32[o + 12] = idCol[0] ?? 0;
      f32[o + 13] = idCol[1] ?? 0;
      f32[o + 14] = idCol[2] ?? 0;
      f32[o + 15] = 1;
    }
    for (let r = 0; r < aoRayCount; r++) {
      const o = (rayOffset + r) * 4;
      f32[o] = gpu.rays[r * 3] as number;
      f32[o + 1] = gpu.rays[r * 3 + 1] as number;
      f32[o + 2] = gpu.rays[r * 3 + 2] as number;
    }
  }
  return f32;
}

type MakeBakeBuffer = (
  bytes: number,
  usage: number,
  init?: (range: ArrayBuffer) => void,
) => GPUBuffer;

function uploadWords(make: MakeBakeBuffer, words: Float32Array | Uint32Array): GPUBuffer {
  return make(words.byteLength, STORAGE, (range) => {
    if (words instanceof Float32Array) new Float32Array(range).set(words);
    else new Uint32Array(range).set(words);
  });
}

/** Both primary-ray passes bind the same tree, group data and active texels after the uniform. */
function uploadCorrespondInputs(
  make: MakeBakeBuffer,
  uniform: GPUBuffer,
  tree: FlatGpuBvh,
  meta: Float32Array,
  active: Float32Array,
): (GPUBuffer | undefined)[] {
  return [
    uniform,
    uploadWords(make, tree.nodesU32),
    uploadWords(make, tree.trisU32),
    uploadWords(make, tree.triNormalsF32),
    uploadWords(make, meta),
    uploadWords(make, active),
  ];
}

/** The same uniform ABI feeds the fused, correspondence-only and evaluation entry points. */
function gpuCorrespondConfig(
  make: MakeBakeBuffer,
  prepared: PreparedBake,
  width: number,
  height: number,
  activeCount: number,
  mapKindIds?: readonly number[],
  needAo = false,
): GPUBuffer {
  const { params, baker, groups } = prepared;
  return make(80, UNIFORM, (range) => {
    const words = new Uint32Array(range);
    words[0] = width;
    words[1] = height;
    words[2] = activeCount;
    words[4] = groups.length * 2;
    words[5] = words[4];
    words[7] = (params.rawCage === true ? 1 : 0) | (needAo ? 2 : 0);
    words[11] = width * height;
    if (mapKindIds !== undefined) {
      const input = baker._gpuInputs();
      words[3] = params.maps.length;
      words[5] += input.slotSurface.length * 4;
      words[6] = params.ao.rays;
      const floats = new Float32Array(range);
      floats[8] = input.eps;
      floats[9] = params.edgeWear.noise.scale;
      new Int32Array(range)[10] = params.edgeWear.noise.seed | 0;
      words.set(mapKindIds, 12);
    }
  });
}

function dispatchJfaCompute(
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  pipes: CachedGpuBakePipelines,
  make: MakeBakeBuffer,
  guidesBuf: GPUBuffer | undefined,
  initMaskBuf: GPUBuffer | undefined,
  width: number,
  height: number,
  gutterDist: number,
) {
  if (!(gutterDist > 0)) return undefined;
  const bytes = width * height * 4;
  const guide = guidesBuf ?? make(32, STORAGE);
  const seedA = make(bytes, STORAGE | COPY_SRC);
  const seedB = make(bytes, STORAGE | COPY_SRC);
  const seedRead = make(bytes, MAP_READ | COPY_DST);
  const wx = Math.ceil(width / WORKGROUP_2D);
  const wy = Math.ceil(height / WORKGROUP_2D);
  const initCfg = make(16, UNIFORM, (range) => {
    new Uint32Array(range).set([width, height, 0, gutterDist]);
  });
  const initBg = bindBakeBuffers(device, pipes.jfaLayout, [
    initCfg,
    guide,
    initMaskBuf ?? seedB,
    seedA,
  ]);
  dispatchBakePass(
    encoder,
    initMaskBuf !== undefined ? pipes.jfaInitMaskPipeline : pipes.jfaInitPipeline,
    initBg,
    wx,
    wy,
  );
  let src = seedA;
  let dst = seedB;
  let first = 1;
  while (first * 2 < Math.min(Math.max(width, height), gutterDist * 2)) first *= 2;
  for (let step = first; step >= 1; step >>= 1) {
    const stepCfg = make(16, UNIFORM, (range) => {
      const u = new Uint32Array(range);
      u[0] = width;
      u[1] = height;
      new Int32Array(range)[2] = step;
      u[3] = gutterDist;
    });
    const stepBg = bindBakeBuffers(device, pipes.jfaLayout, [stepCfg, guide, src, dst]);
    dispatchBakePass(encoder, pipes.jfaStepPipeline, stepBg, wx, wy);
    const tmp = src;
    src = dst;
    dst = tmp;
  }
  encoder.copyBufferToBuffer(src, 0, seedRead, 0, width * height * 4);
  return { finalSeedBuf: src, seedRead };
}

function writeEncodeConfig(
  make: MakeBakeBuffer,
  width: number,
  height: number,
  mapCount: number,
  gutterDist: number,
  flags: number,
  encodeKindIds: readonly number[],
  extra?: (f32: Float32Array) => void,
): GPUBuffer {
  return make(256, UNIFORM, (range) => {
    const u32 = new Uint32Array(range);
    u32.set([width, height, width * height, mapCount, gutterDist * gutterDist, flags]);
    u32.set(encodeKindIds, 24);
    extra?.(new Float32Array(range));
  });
}

function dispatchRingDilateAndPack(
  targetEncoder: GPUCommandEncoder,
  device: GPUDevice,
  pipes: CachedGpuBakePipelines,
  make: MakeBakeBuffer,
  p: {
    readonly width: number;
    readonly height: number;
    readonly texels: number;
    readonly mapCount: number;
    readonly gutterDist: number;
    readonly categoricalMask: number;
    readonly encCfg: GPUBuffer;
    readonly srcA: GPUBuffer;
    readonly valA: GPUBuffer;
    readonly valB?: GPUBuffer;
    readonly finalSeedBuf: GPUBuffer | undefined;
    readonly packedBuf: GPUBuffer;
    readonly packedRead: GPUBuffer;
  },
): void {
  const wx = Math.ceil(p.width / WORKGROUP_2D);
  const wy = Math.ceil(p.height / WORKGROUP_2D);
  let curVal = p.valA;
  let curSrc = p.srcA;
  let rem = Math.min(p.gutterDist, 64);
  if (rem > 0) {
    let altSrc = make(p.texels * 4, STORAGE);
    let altVal = p.valB ?? make(p.texels * 16 * p.mapCount, STORAGE);
    while (rem > 0) {
      const rings = Math.min(4, rem);
      rem -= rings;
      const dilCfg = make(32, UNIFORM, (range) => {
        new Uint32Array(range).set([p.width, p.height, p.texels, rings, p.categoricalMask]);
      });
      const dilBg = bindBakeBuffers(device, pipes.dilateLayout, [
        dilCfg,
        curSrc,
        altSrc,
        curVal,
        altVal,
      ]);
      dispatchBakePass(targetEncoder, pipes.dilatePipeline, dilBg, wx, wy, p.mapCount);
      [curVal, altVal] = [altVal, curVal];
      [curSrc, altSrc] = [altSrc, curSrc];
    }
  }
  const packBg = bindBakeBuffers(device, pipes.packLayout, [
    p.encCfg,
    curSrc,
    curVal,
    p.finalSeedBuf ?? curSrc,
    p.packedBuf,
  ]);
  dispatchBakePass(targetEncoder, pipes.packPipeline, packBg, wx, wy, p.mapCount);
  targetEncoder.copyBufferToBuffer(p.packedBuf, 0, p.packedRead, 0, p.texels * 4 * p.mapCount);
}

function computeBleedOwnerFromSeeds(
  width: number,
  height: number,
  weight: Float64Array | Uint8Array,
  island: Int32Array,
  seeds: Int32Array | undefined,
  gutterDist: number,
  isFill: boolean,
) {
  const texels = width * height;
  const chart = weight instanceof Uint8Array ? weight : new Uint8Array(texels);
  const owner = new Int32Array(texels).fill(UNOWNED);
  for (let i = 0; i < texels; i++) {
    if ((weight[i] as number) > 0) {
      chart[i] = 1;
      owner[i] = island[i] as number;
    }
  }
  if (seeds !== undefined && gutterDist > 0) {
    const maxDistSq = gutterDist * gutterDist;
    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const i = rowOff + x;
        if (chart[i] === 1) continue;
        const s = seeds[i] as number;
        if (s < 0) continue;
        if (!isFill) {
          const sx = s % width;
          const sy = (s - sx) / width;
          const dx = x - sx;
          const dy = y - sy;
          if (dx * dx + dy * dy > maxDistSq) continue;
        }
        const sChart = island[s] as number;
        let own = sChart;
        const checks = [
          x > 0 ? i - 1 : -1,
          x + 1 < width ? i + 1 : -1,
          y > 0 ? i - width : -1,
          y + 1 < height ? i + width : -1,
        ];
        for (const ni of checks) {
          if (ni < 0) continue;
          const ns = seeds[ni] as number;
          if (ns >= 0 && (island[ns] as number) !== sChart) {
            own = MIXED;
            break;
          }
        }
        owner[i] = own;
      }
    }
  }
  return { chart, owner };
}

/** Expand compact 5-slot GPU per-group atomic counters into the 11-slot CPU summarizeBake layout. */
export function expandGpuGroupCounters(groupCount: number, counters: Uint32Array): Float64Array {
  const counts = new Float64Array(groupCount * FINISH_GROUP_COUNTERS);
  for (let g = 0; g < groupCount; g++) {
    const src = g * GROUP_COUNTERS;
    const dst = g * FINISH_GROUP_COUNTERS;
    for (let k = 0; k < GROUP_COUNTERS; k++) counts[dst + k] = counters[src + k] ?? 0;
    counts[dst + 6] = counts[dst] as number;
    counts[dst + 7] = (counts[dst + 1] as number) + (counts[dst + 2] as number);
  }
  return counts;
}

function finalizeGpuOutput(
  prepared: PreparedBake,
  work: WorkMeter,
  width: number,
  height: number,
  texels: number,
  activeCount: number,
  weight: Float64Array,
  island: Int32Array,
  stack: BakeStack,
  handedness: BakeHandedness,
  gpuOut: {
    readonly filtered?: Float32Array[];
    readonly packedU8?: Uint8Array[];
    readonly curvatureRange: number;
    readonly counters: Uint32Array;
    readonly seeds: Int32Array | undefined;
  },
): Result<GpuBakeCorrespondResult, ModelingError> {
  const { params, groups, encoding } = prepared;
  const gutterDist =
    params.gutter === 'fill' ? Math.max(width, height) : Math.max(0, Math.floor(params.gutter));
  const { chart, owner } = computeBleedOwnerFromSeeds(
    width,
    height,
    weight,
    island,
    gpuOut.seeds,
    gutterDist,
    params.gutter === 'fill',
  );

  const bleed = mipBleed(owner, chart, { w: width, h: height, u: false, v: false });
  const counts = expandGpuGroupCounters(groups.length, gpuOut.counters);
  const syntheticPart = {
    rows: [],
    sums: [],
    weight,
    island,
    point: new Float64Array(0),
    normal: new Float64Array(0),
    hits: new Float64Array(0),
    counts,
    findings: new Float64Array(0),
    stack: new Float64Array(8),
  };

  let values: Float32Array[];
  let curvatureRange = gpuOut.curvatureRange;
  let prepackedTextures: Partial<Record<BakeMapKind, TextureAsset>> | undefined;
  if (gpuOut.packedU8 !== undefined) {
    prepackedTextures = {};
    for (let m = 0; m < params.maps.length; m++) {
      const map = params.maps[m] as BakeMapKind;
      const srgb = map === 'baseColor' || map === 'materialId';
      prepackedTextures[map] = {
        kind: 'texture',
        format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
        colorSpace: srgb ? 'srgb' : 'linear',
        shape: { viewDimension: '2d', extent: { width, height } },
        mips: { kind: 'none' },
        data: gpuOut.packedU8[m] as Uint8Array,
      };
    }
    values = params.maps.map(() => new Float32Array(0));
  } else {
    values = gpuOut.filtered as Float32Array[];
    curvatureRange = encodeMaps(params.maps, values, weight, encoding);
    if (gpuOut.seeds !== undefined && gutterDist > 0) {
      for (let i = 0; i < texels; i++) {
        if (chart[i] === 1 || owner[i] === UNOWNED) continue;
        const s = gpuOut.seeds[i] as number;
        if (s < 0) continue;
        const dst4 = i * 4;
        const src4 = s * 4;
        for (const buf of values) {
          if (buf !== undefined) buf.copyWithin(dst4, src4, src4 + 4);
        }
      }
    }
  }
  const done = finishBake(prepared, [syntheticPart], work, {
    values,
    covered: activeCount,
    curvatureRange,
    bleed,
    stack,
    handedness,
  });
  if (!done.ok) return done;
  return ok(
    prepackedTextures === undefined
      ? { output: done.value }
      : { output: done.value, prepackedTextures },
  );
}

function mapBakeReadbacks(main: GPUBuffer, counters?: GPUBuffer, seeds?: GPUBuffer) {
  const reads = [main.mapAsync(MAP_READ)];
  if (counters) reads.push(counters.mapAsync(MAP_READ));
  if (seeds) reads.push(seeds.mapAsync(MAP_READ));
  return Promise.all(reads);
}

function takeMappedBytes(buffer: GPUBuffer): ArrayBuffer {
  try {
    return buffer.getMappedRange().slice(0);
  } finally {
    buffer.unmap();
  }
}

function bakeAuditReadback(counters?: GPUBuffer, seeds?: GPUBuffer) {
  return {
    counters: counters ? new Uint32Array(takeMappedBytes(counters)) : new Uint32Array(0),
    seeds: seeds ? new Int32Array(takeMappedBytes(seeds)) : undefined,
  };
}

async function runFilterJfaAndPackStage(
  device: GPUDevice,
  pipes: CachedGpuBakePipelines,
  make: MakeBakeBuffer,
  firstEncoder: GPUCommandEncoder,
  opts: {
    readonly prepared: PreparedBake;
    readonly width: number;
    readonly height: number;
    readonly texels: number;
    readonly activeCount: number;
    readonly weight: Float64Array;
    readonly encodeKindIds: readonly number[];
    readonly canEmitU8Direct: boolean;
    readonly guidesBuf: GPUBuffer;
    readonly sampledBuf: GPUBuffer;
    readonly countersBuf: GPUBuffer | undefined;
    readonly countersBytes: number;
  },
) {
  const {
    prepared,
    width,
    height,
    texels,
    activeCount,
    weight,
    encodeKindIds,
    canEmitU8Direct,
    guidesBuf,
    sampledBuf,
    countersBuf,
    countersBytes,
  } = opts;
  const { params, encoding } = prepared;
  const atlasBytes = texels * 16 * params.maps.length;
  const curvMapIdx = params.maps.findIndex(
    (k) => k === 'curvature' || k === 'cavity' || k === 'edgeWear',
  );
  const gutterDist =
    params.gutter === 'fill' ? Math.max(width, height) : Math.max(0, Math.floor(params.gutter));
  const curvOutOffset = params.maps.length * texels;
  const curvOutByteOffset = curvOutOffset * 4;
  const filterCfg = make(64, UNIFORM, (range) => {
    const words = writeBakeFilterConfig(
      range,
      width,
      height,
      params.maps,
      params.ao.denoise,
      params.filter === 'bspline',
    );
    new Int32Array(range)[5] = curvMapIdx;
    words[6] = curvOutOffset;
  });
  const scratchBuf = make(
    curvOutByteOffset + (curvMapIdx >= 0 ? texels * 4 : 0),
    STORAGE | COPY_SRC,
  );
  const resultBuf = make(atlasBytes, STORAGE | COPY_SRC);
  const seedBytes = texels * 4;
  const countersRead =
    countersBuf !== undefined ? make(countersBytes, MAP_READ | COPY_DST) : undefined;

  const filterBg = bindBakeBuffers(device, pipes.filterLayout, [
    filterCfg,
    guidesBuf,
    sampledBuf,
    scratchBuf,
    resultBuf,
  ]);
  const wx = Math.ceil(width / WORKGROUP_2D);
  const wy = Math.ceil(height / WORKGROUP_2D);
  for (const pipe of [pipes.prefilterPipeline, pipes.splineFilterPipeline]) {
    dispatchBakePass(firstEncoder, pipe, filterBg, wx, wy, params.maps.length);
  }
  const jfa = dispatchJfaCompute(
    firstEncoder,
    device,
    pipes,
    make,
    guidesBuf,
    undefined,
    width,
    height,
    gutterDist,
  );
  if (countersBuf !== undefined && countersRead !== undefined) {
    firstEncoder.copyBufferToBuffer(countersBuf, 0, countersRead, 0, countersBytes);
  }

  if (canEmitU8Direct) {
    const curvBytes = texels * 4;
    const curvRead = curvMapIdx >= 0 ? make(curvBytes, MAP_READ | COPY_DST) : undefined;
    if (curvRead !== undefined) {
      firstEncoder.copyBufferToBuffer(scratchBuf, curvOutByteOffset, curvRead, 0, curvBytes);
    }
    const packedBytes = texels * 4 * params.maps.length;
    const packedBuf = make(packedBytes, STORAGE | COPY_SRC);
    const packedRead = make(packedBytes, MAP_READ | COPY_DST);
    const srcA = make(seedBytes, STORAGE);
    let categoricalMask = 0;
    for (let m = 0; m < params.maps.length; m++) {
      if (params.maps[m] === 'materialId') categoricalMask |= 1 << m;
    }
    const buildEncodeCfg = (curvRange: number) =>
      writeEncodeConfig(
        make,
        width,
        height,
        params.maps.length,
        gutterDist,
        (params.gutter === 'fill' ? 1 : 0) | (jfa !== undefined ? 2 : 0),
        encodeKindIds,
        (f32) => {
          const [hMin, hMax] = encoding.heightRange;
          const { min, max } = encoding.positionBounds;
          f32.set(
            [
              hMin,
              1 / (hMax - hMin),
              curvRange > 0 ? 1 / curvRange : 1,
              params.edgeWear.noise.amount,
              params.edgeWear.range[0] as number,
              params.edgeWear.range[1] as number,
              params.cavity.range[0] as number,
              params.cavity.range[1] as number,
              min[0] as number,
              min[1] as number,
              min[2] as number,
              0,
              (max[0] as number) - (min[0] as number),
              (max[1] as number) - (min[1] as number),
              (max[2] as number) - (min[2] as number),
            ],
            8,
          );
          for (let m = 0; m < params.maps.length; m++) {
            const bg = mapBackground(params.maps[m] as BakeMapKind, params);
            f32.set([bg[0] ?? 0, bg[1] ?? 0, bg[2] ?? 0, bg[3] ?? 1], 32 + m * 4);
          }
        },
      );

    const encodeAndPack = (targetEncoder: GPUCommandEncoder, curvatureRange: number) => {
      const encCfg = buildEncodeCfg(curvatureRange);
      const encBg = bindBakeBuffers(device, pipes.encodeLayout, [
        encCfg,
        guidesBuf,
        resultBuf,
        sampledBuf,
        srcA,
      ]);
      dispatchBakePass(targetEncoder, pipes.encodePipeline, encBg, wx, wy, params.maps.length);
      dispatchRingDilateAndPack(targetEncoder, device, pipes, make, {
        width,
        height,
        texels,
        mapCount: params.maps.length,
        gutterDist,
        categoricalMask,
        encCfg,
        srcA,
        valA: sampledBuf,
        valB: resultBuf,
        finalSeedBuf: jfa?.finalSeedBuf,
        packedBuf,
        packedRead,
      });
    };

    let curvatureRange = 0;
    if (curvRead === undefined) {
      encodeAndPack(firstEncoder, 1);
      device.queue.submit([firstEncoder.finish()]);
      await mapBakeReadbacks(packedRead, countersRead, jfa?.seedRead);
    } else {
      device.queue.submit([firstEncoder.finish()]);
      await mapBakeReadbacks(curvRead, countersRead, jfa?.seedRead);

      const curvView = new Float32Array(curvRead.getMappedRange());
      const mags = new Float32Array(activeCount);
      let k = 0;
      for (let i = 0; i < texels; i++) {
        if ((weight[i] as number) > 0) mags[k++] = curvView[i] as number;
      }
      curvRead.unmap();
      mags.sort();
      curvatureRange = k > 0 ? (mags[Math.floor((k - 1) * 0.95)] as number) : 0;
      if (!(curvatureRange > 0)) curvatureRange = 1;

      const enc2 = device.createCommandEncoder();
      encodeAndPack(enc2, curvatureRange);
      device.queue.submit([enc2.finish()]);
      await packedRead.mapAsync(MAP_READ);
    }

    const packedBytesCopy = takeMappedBytes(packedRead);
    const audit = bakeAuditReadback(countersRead, jfa?.seedRead);
    const mapU8Bytes = texels * 4;
    const packedU8 = params.maps.map(
      (_, i) => new Uint8Array(packedBytesCopy, i * mapU8Bytes, mapU8Bytes),
    );
    return { packedU8, curvatureRange, ...audit };
  }

  const resultRead = make(atlasBytes, MAP_READ | COPY_DST);
  firstEncoder.copyBufferToBuffer(resultBuf, 0, resultRead, 0, atlasBytes);
  device.queue.submit([firstEncoder.finish()]);
  await mapBakeReadbacks(resultRead, countersRead, jfa?.seedRead);

  const atlasCopy = takeMappedBytes(resultRead);
  const audit = bakeAuditReadback(countersRead, jfa?.seedRead);
  const mapBytes = texels * 16;
  const filtered = params.maps.map((_, i) => new Float32Array(atlasCopy, i * mapBytes, texels * 4));
  return { filtered, curvatureRange: 0, ...audit };
}

/**
 * Full WebGPU high-to-low baker (single submission fused path):
 * 1) Rust WASM batch SAH BVH builder (zero JS TriangleBvh overhead, zero-copy into GPU buffers)
 * 2) Fast zero-allocation UV rasterization into compact active texels
 * 3) GPU Pass 1 (Correspond + AO) -> Pass 2 (Curvature/Denoise/B-Spline) -> Pass 3 (JFA)
 * 4) GPU Pass 4 (Encode + Dilate + sRGB + RGBA8 quantization) reading back 32 MB instead of 128 MB!
 */
export async function runBakeCorrespondGpu(
  device: GPUDevice,
  prepared: PreparedBake,
  work: WorkMeter,
  wantMips: boolean,
): Promise<Result<GpuBakeCorrespondResult, ModelingError> | undefined> {
  const caps = validateGpuEvalCapabilities(prepared, device, wantMips);
  if (caps === undefined) return undefined;
  const { width, height, texels, mapKindIds, encodeKindIds, canEmitU8Direct } = caps;
  const submission = withFlatGpuBvh(prepared, device, (bvh) => {
    const raster = rasterizeBaseUv(prepared, width, height, texels, device);
    if (raster === undefined) return undefined;
    const { activeCount, activeF32, weight } = raster;
    const { params, groups } = prepared;
    const needAo = params.maps.some((k) => k === 'ao' || k === 'ormh');
    const metaData = packMetaBufData(prepared, bvh.groupRoots, bvh.groupSolidRoots, true);
    const pipes = getGpuBakePipelines(device);

    const done = withBakeGpuBuffers(device, ({ make }) => {
      const corrCfg = gpuCorrespondConfig(
        make,
        prepared,
        width,
        height,
        activeCount,
        mapKindIds,
        needAo,
      );
      const bindings = uploadCorrespondInputs(make, corrCfg, bvh, metaData, activeF32);
      const guidesBuf = make(texels * 32, STORAGE);
      const sampledBuf = make(texels * 16 * params.maps.length, STORAGE);
      const countersBytes = Math.max(16, groups.length * GROUP_COUNTERS * 4);
      const countersBuf = make(countersBytes, STORAGE | COPY_SRC);

      bindings.push(guidesBuf, sampledBuf, countersBuf);
      const corrBg = bindBakeBuffers(device, pipes.correspondLayout, bindings);
      const encoder = device.createCommandEncoder();
      dispatchBakePass(
        encoder,
        pipes.correspondPipeline,
        corrBg,
        Math.ceil(activeCount / WORKGROUP_1D),
      );
      return runFilterJfaAndPackStage(device, pipes, make, encoder, {
        prepared,
        width,
        height,
        texels,
        activeCount,
        weight,
        encodeKindIds,
        canEmitU8Direct,
        guidesBuf,
        sampledBuf,
        countersBuf,
        countersBytes,
      });
    });

    return { raster, done };
  });
  if (!submission) return undefined;
  const gpuOut = await submission.done;
  const { activeCount, weight, island, stack, handedness } = submission.raster;
  return finalizeGpuOutput(
    prepared,
    work,
    width,
    height,
    texels,
    activeCount,
    weight,
    island,
    stack,
    handedness,
    gpuOut,
  );
}

/**
 * Decoupled GPU Pass 1 (`correspondOnly`): resolves UV rasterization + primary BVH correspondence +
 * cage clips + stray part audits once, returning compact reusable `HitRecord`s + cached BVH buffers.
 */
export async function bakeCorrespondGpu(
  device: GPUDevice,
  prepared: PreparedBake,
): Promise<GpuCorrespondenceData | undefined> {
  if (
    prepared.params.target !== 'texture' ||
    prepared.params.analytic !== undefined ||
    prepared.params.samples !== 1
  ) {
    return undefined;
  }
  const grid = gridOf(prepared.params);
  if (grid.u || grid.v) return undefined;
  const { w: width, h: height } = grid;
  const texels = width * height;
  if (!fitsGpuGridLimits(device, width, height)) return undefined;
  const bvh = withFlatGpuBvh(prepared, device, (tree, borrowed) =>
    borrowed
      ? {
          ...tree,
          nodesU32: tree.nodesU32.slice(),
          trisU32: tree.trisU32.slice(),
          triNormalsF32: tree.triNormalsF32.slice(),
        }
      : tree,
  );
  if (bvh === undefined) return undefined;
  const raster = rasterizeBaseUv(prepared, width, height, texels, device);
  if (raster === undefined) return undefined;

  const { activeCount, activeF32, weight, island, stack, handedness } = raster;
  const hitsBytes = activeCount * 48;
  if (hitsBytes > device.limits.maxStorageBufferBindingSize) return undefined;

  const { groups } = prepared;
  const metaData = packMetaBufData(prepared, bvh.groupRoots, bvh.groupSolidRoots, false);
  const pipes = getGpuBakePipelines(device);

  const { hitsWords, counters } = await withBakeGpuBuffers(device, async ({ make }) => {
    const corrCfg = gpuCorrespondConfig(make, prepared, width, height, activeCount);
    const bindings = uploadCorrespondInputs(make, corrCfg, bvh, metaData, activeF32);
    const countersBytes = Math.max(16, groups.length * GROUP_COUNTERS * 4);
    const countersBuf = make(countersBytes, STORAGE | COPY_SRC);
    const countersRead = make(countersBytes, MAP_READ | COPY_DST);
    const hitsBuf = make(hitsBytes, STORAGE | COPY_SRC);
    const hitsRead = make(hitsBytes, MAP_READ | COPY_DST);

    bindings.push(undefined, undefined, countersBuf, hitsBuf);
    const bg = bindBakeBuffers(device, pipes.correspondOnlyLayout, bindings);
    const encoder = device.createCommandEncoder();
    dispatchBakePass(
      encoder,
      pipes.correspondOnlyPipeline,
      bg,
      Math.ceil(activeCount / WORKGROUP_1D),
    );
    encoder.copyBufferToBuffer(hitsBuf, 0, hitsRead, 0, hitsBytes);
    encoder.copyBufferToBuffer(countersBuf, 0, countersRead, 0, countersBytes);
    device.queue.submit([encoder.finish()]);

    await Promise.all([hitsRead.mapAsync(MAP_READ), countersRead.mapAsync(MAP_READ)]);
    return {
      hitsWords: new Uint32Array(takeMappedBytes(hitsRead)),
      counters: new Uint32Array(takeMappedBytes(countersRead)),
    };
  });

  return {
    prepared,
    width,
    height,
    texels,
    activeCount,
    activeF32,
    hitsWords,
    weight,
    island,
    counters,
    stack,
    handedness,
    ...bvh,
  };
}

/**
 * Evaluate arbitrary maps (`normal`, `ormh`, `ao`, `edgeWear`, `slots`, etc.) on WebGPU
 * from a pre-computed `GpuCorrespondenceData`. Skips UV rasterization, BVH building, and
 * primary correspondence completely; skips uploading BVH nodes/tris altogether when `ao` is absent.
 */
export async function evaluateBakeMapsGpu(
  device: GPUDevice,
  correspondence: GpuCorrespondenceData,
  evalParams: PreparedBake,
  work: WorkMeter,
  wantMips: boolean,
): Promise<Result<GpuBakeCorrespondResult, ModelingError> | undefined> {
  const caps = validateGpuEvalCapabilities(evalParams, device, wantMips);
  if (caps === undefined) return undefined;
  const { width, height, texels, mapKindIds, encodeKindIds, canEmitU8Direct } = caps;
  if (width !== correspondence.width || height !== correspondence.height) return undefined;

  const { params } = evalParams;
  const { activeCount, activeF32, hitsWords, weight, island, counters, stack, handedness } =
    correspondence;
  const needAo = params.maps.some((k) => k === 'ao' || k === 'ormh');
  const metaData = packMetaBufData(
    evalParams,
    correspondence.groupRoots,
    correspondence.groupSolidRoots,
    true,
  );
  const pipes = getGpuBakePipelines(device);

  const gpuOut = await withBakeGpuBuffers(device, async ({ make }) => {
    const corrCfg = gpuCorrespondConfig(
      make,
      evalParams,
      width,
      height,
      activeCount,
      mapKindIds,
      needAo,
    );
    const nodeBuf = needAo ? uploadWords(make, correspondence.nodesU32) : make(64, STORAGE);
    const triBuf = needAo ? uploadWords(make, correspondence.trisU32) : make(64, STORAGE);
    const metaBuf = uploadWords(make, metaData);
    const activeBuf = uploadWords(make, activeF32);
    const hitsBuf = uploadWords(make, hitsWords);
    const guidesBuf = make(texels * 32, STORAGE);
    const sampledBuf = make(texels * 16 * params.maps.length, STORAGE);

    const evalBg = bindBakeBuffers(device, pipes.evalCorrespondLayout, [
      corrCfg,
      nodeBuf,
      triBuf,
      undefined,
      metaBuf,
      activeBuf,
      guidesBuf,
      sampledBuf,
      undefined,
      hitsBuf,
    ]);
    const encoder = device.createCommandEncoder();
    dispatchBakePass(
      encoder,
      pipes.evalCorrespondPipeline,
      evalBg,
      Math.ceil(activeCount / WORKGROUP_1D),
    );
    const tail = await runFilterJfaAndPackStage(device, pipes, make, encoder, {
      prepared: evalParams,
      width,
      height,
      texels,
      activeCount,
      weight,
      encodeKindIds,
      canEmitU8Direct,
      guidesBuf,
      sampledBuf,
      countersBuf: undefined,
      countersBytes: 0,
    });
    return { ...tail, counters };
  });

  return finalizeGpuOutput(
    evalParams,
    work,
    width,
    height,
    texels,
    activeCount,
    weight,
    island,
    stack,
    handedness,
    gpuOut,
  );
}

export interface RawGpuAtlasResult {
  readonly entries: readonly (readonly [string, TextureAsset])[];
  readonly grid: AtlasGrid;
  readonly packedBytesCopy: ArrayBuffer;
  readonly bleed: AtlasBleedReport;
}

/**
 * Dilate 2D atlas `TextureAsset` maps on WebGPU reusing the bake JFA + ring dilation +
 * RGBA8 pack pipelines. Returns `undefined` when GPU fallback (`r16unorm`, wrapped UVs,
 * >8 maps, or limits) should delegate to CPU `dilateAtlas`.
 */
export async function runGpuAtlasDilation(
  options: DilateAtlasOptions,
  device: GPUDevice,
): Promise<Result<RawGpuAtlasResult, ModelingError> | undefined> {
  const prep = prepareAtlasDilation(options);
  if (!prep.ok) return prep;
  const { entries, grid, mask, owner, frame, gutter, protectMip, categorical } = prep.value;
  const width = grid.w;
  const height = grid.h;
  const texels = width * height;
  const mapCount = entries.length;
  if (
    grid.u ||
    grid.v ||
    mapCount > 8 ||
    entries.some(([, t]) => t.format === 'r16unorm') ||
    !fitsGpuGridLimits(device, width, height, texels * 16 * mapCount)
  ) {
    return undefined;
  }

  const pipes = getGpuBakePipelines(device);
  const gutterDist = Math.max(0, gutter);
  const seedBytes = texels * 4;
  let categoricalMask = 0;
  for (let m = 0; m < mapCount; m++) {
    if (categorical.has(entries[m]?.[0] as string)) categoricalMask |= 1 << m;
  }

  const { packedBytesCopy, seeds } = await withBakeGpuBuffers(device, async ({ make }) => {
    const valA = make(texels * 16 * mapCount, STORAGE, (range) => {
      const dst = new Float32Array(range);
      for (let m = 0; m < mapCount; m++) {
        const src = entries[m]?.[1].data as Uint8Array;
        const base = m * texels * 4;
        for (let i = 0; i < texels * 4; i++) dst[base + i] = (src[i] as number) / 255;
      }
    });
    const frameBuf = make(seedBytes, STORAGE, (range) => new Int32Array(range).set(frame));
    const packedBytes = texels * 4 * mapCount;
    const packedBuf = make(packedBytes, STORAGE | COPY_SRC);
    const packedRead = make(packedBytes, MAP_READ | COPY_DST);

    const encCfg = writeEncodeConfig(
      make,
      width,
      height,
      mapCount,
      gutterDist,
      (options.gutter === undefined || options.gutter === 'fill' ? 1 : 0) |
        (gutterDist > 0 ? 2 : 0),
      Array.from({ length: mapCount }, () => 9),
    );

    const encoder = device.createCommandEncoder();
    const jfa = dispatchJfaCompute(
      encoder,
      device,
      pipes,
      make,
      undefined,
      frameBuf,
      width,
      height,
      gutterDist,
    );
    dispatchRingDilateAndPack(encoder, device, pipes, make, {
      width,
      height,
      texels,
      mapCount,
      gutterDist,
      categoricalMask,
      encCfg,
      srcA: frameBuf,

      valA,
      finalSeedBuf: jfa?.finalSeedBuf,
      packedBuf,
      packedRead,
    });
    device.queue.submit([encoder.finish()]);
    await mapBakeReadbacks(packedRead, undefined, jfa?.seedRead);

    const packedCopy = takeMappedBytes(packedRead);
    return {
      packedBytesCopy: packedCopy,
      seeds: jfa ? new Int32Array(takeMappedBytes(jfa.seedRead)) : undefined,
    };
  });

  const bleedOwner = computeBleedOwnerFromSeeds(
    width,
    height,
    mask,
    owner,
    seeds,
    gutterDist,
    options.gutter === undefined || options.gutter === 'fill',
  );
  return ok({
    entries,
    grid,
    packedBytesCopy,
    bleed: atlasBleedReport(bleedOwner.owner, mask, grid, protectMip),
  });
}
