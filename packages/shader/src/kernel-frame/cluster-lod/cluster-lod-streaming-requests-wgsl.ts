// Stage 2B standalone multi-view GPU streaming page-request compute kernel:
// Evaluates replacement groups across multiple views (main + shadow) and instances on the GPU,
// emitting bounded compact 16-byte page requests `(assetIndex, assetGeneration, pageId, priorityFixed)`
// into an atomic request buffer for CPU readback & cross-view/cross-instance deduplication.
//
// Integration scope: standalone kernel verified end-to-end on Dawn GPU and bridged to
// `ClusterLodStreamingScheduler`; default non-streaming `StandardRenderer` paths never allocate
// or dispatch this pass (zero overhead when unused).

export const CLUSTER_LOD_GPU_REQUEST_RECORD_BYTES = 16;

export interface ClusterLodGpuPageRequest {
  readonly assetIndex: number;
  readonly assetGeneration: number;
  readonly pageId: number;
  readonly priority: number;
}

export interface ClusterLodDecodedGpuRequestBatch {
  readonly totalEmitted: number;
  readonly droppedByCapacity: number;
  readonly deduplicatedRequests: readonly ClusterLodGpuPageRequest[];
}

export function buildClusterLodStreamingRequestWgsl(): string {
  return /* wgsl */ `
struct ViewParam {
  posAndLodScale: vec4<f32>,    // xyz = camera/view world pos, w = lodScale (px)
  targetAndWeight: vec4<f32>,   // x = targetPixelsPerEdge, y = weight, z = viewFlags, w = unused
};

struct InstanceParam {
  worldCenterAndScale: vec4<f32>, // xyz = world center, w = maxScale
  instMeta: vec4<u32>,            // x = assetIndex, y = assetGeneration, z = firstGroupReq, w = groupReqCount
};

struct GroupPageDemand {
  sphere: vec4<f32>,              // xyz = local sphere center, w = local radius
  errorAndPage: vec4<u32>,        // x = f32 bits of group.error, y = pageId, z = isResident (0/1), w = unused
};

struct RequestHeader {
  count: atomic<u32>,
  dropped: atomic<u32>,
  maxRequests: u32,
  viewCount: u32,
  instanceCount: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

struct PageRequestOut {
  assetIndex: u32,
  assetGeneration: u32,
  pageId: u32,
  priorityFixed: u32,
};

@group(0) @binding(0) var<storage, read> views: array<ViewParam>;
@group(0) @binding(1) var<storage, read> instances: array<InstanceParam>;
@group(0) @binding(2) var<storage, read> groupPages: array<GroupPageDemand>;
@group(0) @binding(3) var<storage, read_write> reqHeader: RequestHeader;
@group(0) @binding(4) var<storage, read_write> reqOut: array<PageRequestOut>;

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_streaming_requests(@builtin(global_invocation_id) gid: vec3<u32>) {
  let instIdx = gid.x;
  let viewIdx = gid.y;
  if (instIdx >= reqHeader.instanceCount || viewIdx >= reqHeader.viewCount) {
    return;
  }
  let view = views[viewIdx];
  let inst = instances[instIdx];
  let firstReq = inst.instMeta.z;
  let reqCount = inst.instMeta.w;
  let maxScale = max(inst.worldCenterAndScale.w, 1e-4);
  let targetPx = max(view.targetAndWeight.x, 0.05);
  let weight = view.targetAndWeight.y;

  for (var i = 0u; i < reqCount; i = i + 1u) {
    let gp = groupPages[firstReq + i];
    if (gp.errorAndPage.z != 0u) {
      continue; // Already resident
    }
    let grpErr = bitcast<f32>(gp.errorAndPage.x);
    let center = inst.worldCenterAndScale.xyz + gp.sphere.xyz * maxScale;
    let radius = gp.sphere.w * maxScale;
    let dist = max(0.25, length(center - view.posAndLodScale.xyz) - radius);
    let errPx = (grpErr * maxScale * view.posAndLodScale.w) / dist;
    if (errPx <= targetPx) {
      continue;
    }
    let score = (errPx / targetPx) * weight;
    let fixedPrio = u32(clamp(score * 1024.0, 1.0, 4294967040.0));
    let slot = atomicAdd(&reqHeader.count, 1u);
    if (slot < reqHeader.maxRequests) {
      reqOut[slot] = PageRequestOut(inst.instMeta.x, inst.instMeta.y, gp.errorAndPage.y, fixedPrio);
    } else {
      atomicAdd(&reqHeader.dropped, 1u);
    }
  }
}
`;
}

/**
 * Decodes raw GPU request header + request records and deduplicates across instances and views,
 * keeping the maximum priority per `(assetIndex, assetGeneration, pageId)`.
 */
export function decodeGpuStreamingPageRequests(
  headerU32: Uint32Array,
  recordsU32: Uint32Array,
): ClusterLodDecodedGpuRequestBatch {
  const rawCount = headerU32[0] ?? 0;
  const droppedByCapacity = headerU32[1] ?? 0;
  const maxRequests = headerU32[2] ?? Math.floor(recordsU32.length / 4);
  const clamped = Math.min(rawCount, maxRequests, Math.floor(recordsU32.length / 4));
  const bestByKey = new Map<string, ClusterLodGpuPageRequest>();

  for (let i = 0; i < clamped; i++) {
    const base = i * 4;
    const assetIndex = recordsU32[base + 0] ?? 0;
    const assetGeneration = recordsU32[base + 1] ?? 0;
    const pageId = recordsU32[base + 2] ?? 0;
    const priority = (recordsU32[base + 3] ?? 0) / 1024;
    const key = `${assetIndex}:${assetGeneration}:${pageId}`;
    const prev = bestByKey.get(key);
    if (prev === undefined || priority > prev.priority) {
      bestByKey.set(key, { assetIndex, assetGeneration, pageId, priority });
    }
  }

  const deduplicatedRequests = Array.from(bestByKey.values()).sort(
    (a, b) => b.priority - a.priority,
  );
  return {
    totalEmitted: rawCount,
    droppedByCapacity,
    deduplicatedRequests,
  };
}

// ---------------------------------------------------------------------------
// Stage S05 Dual-View (Main Frustum Cone + Directional Shadow Cascade Volume)
// GPU & CPU Separated Streaming Demand Evaluation
// ---------------------------------------------------------------------------

export const CLUSTER_LOD_VIEW_BIT_MAIN = 1;
export const CLUSTER_LOD_VIEW_BIT_SHADOW = 2;

export interface ClusterLodDualViewSpec {
  readonly kind: 'main' | 'shadow';
  /** Main view: camera eye; Shadow view: cascade receiver center. */
  readonly position: readonly [number, number, number];
  /** Main view: normalized look forward; Shadow view: normalized light travel direction. */
  readonly forward: readonly [number, number, number];
  /** Main view: cos(halfConeRad) (or <= -1.5 to disable cone test); Shadow view: cascade radius. */
  readonly coneOrCascadeParam: number;
  /** Main view: viewportHeight / (2 * tan(fovY / 2)); Shadow view: shadowTexelsPerMeter. */
  readonly lodScale: number;
  readonly targetPixelsPerEdge: number;
  readonly weight: number;
  readonly maxDistance: number;
}

export interface ClusterLodDualViewGroupPageInput {
  readonly groupIndex: number;
  readonly sphere: readonly [number, number, number, number];
  readonly error: number;
  readonly pageId: number;
  readonly isResident: boolean;
}

export interface ClusterLodDualViewInstanceInput {
  readonly assetIndex: number;
  readonly assetGeneration: number;
  readonly worldCenter: readonly [number, number, number];
  readonly worldQuat?: readonly [number, number, number, number] | undefined;
  readonly maxScale: number;
  readonly groupPages: readonly ClusterLodDualViewGroupPageInput[];
}

export interface ClusterLodDualViewPageDemandRecord {
  readonly assetIndex: number;
  readonly assetGeneration: number;
  readonly pageId: number;
  readonly priority: number;
  /** Bitmask: 1 = main view, 2 = shadow view, 3 = both views. */
  readonly viewMask: number;
  readonly isResident: boolean;
}

export interface ClusterLodDualViewDemandBatch {
  readonly totalEmitted: number;
  readonly droppedByCapacity: number;
  readonly missingPageRequests: readonly ClusterLodDualViewPageDemandRecord[];
  readonly activeResidentDemands: readonly ClusterLodDualViewPageDemandRecord[];
  readonly unsatisfiedGroupCount: number;
  readonly mainViewDemandedPageCount: number;
  readonly shadowViewDemandedPageCount: number;
  readonly shadowOnlyDemandedPageCount: number;
}

export function buildClusterLodDualViewStreamingRequestWgsl(): string {
  return /* wgsl */ `
struct DualViewParam {
  posAndLodScale: vec4<f32>,      // xyz = view origin / cascade center, w = lodScale
  forwardAndCone: vec4<f32>,      // xyz = forward / lightDir, w = cosHalfCone or cascadeRadius
  targetWeightDistKind: vec4<f32>,// x = targetPx, y = weight, z = maxDistance, w = isShadow (0/1)
};

struct DualInstanceParam {
  worldCenterAndScale: vec4<f32>, // xyz = world center, w = maxScale
  worldQuat: vec4<f32>,           // xyzw = unit quaternion rotation
  instMeta: vec4<u32>,            // x = assetIndex, y = assetGeneration, z = firstReq, w = reqCount
};

fn rotate_by_quat(v: vec3<f32>, q: vec4<f32>) -> vec3<f32> {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

struct DualGroupPageDemand {
  sphere: vec4<f32>,              // xyz = local center, w = local radius
  errorPageFlagsGroup: vec4<u32>, // x = f32 bits error, y = pageId, z = isResident, w = groupIndex
};

struct DualRequestHeader {
  count: atomic<u32>,
  dropped: atomic<u32>,
  maxRequests: u32,
  viewCount: u32,
  instanceCount: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

struct DualPageRequestOut {
  assetIndex: u32,
  packedGenFlags: u32,
  packedPageGroup: u32,
  priorityFixed: u32,
};

@group(0) @binding(0) var<storage, read> views: array<DualViewParam>;
@group(0) @binding(1) var<storage, read> instances: array<DualInstanceParam>;
@group(0) @binding(2) var<storage, read> groupPages: array<DualGroupPageDemand>;
@group(0) @binding(3) var<storage, read_write> reqHeader: DualRequestHeader;
@group(0) @binding(4) var<storage, read_write> reqOut: array<DualPageRequestOut>;

fn evaluate_main_view_score(
  view: DualViewParam,
  worldCenter: vec3<f32>,
  worldRadius: f32,
  scaledErr: f32,
) -> f32 {
  let toCenter = worldCenter - view.posAndLodScale.xyz;
  let centerDist = length(toCenter);
  let dist = max(0.25, centerDist - worldRadius);
  if (dist > view.targetWeightDistKind.z) {
    return 0.0;
  }
  let cosHalf = view.forwardAndCone.w;
  if (cosHalf > -1.0 && centerDist > worldRadius + 1e-3) {
    let sinRad = clamp(worldRadius / centerDist, 0.0, 1.0);
    let maxAngle = min(3.14159265, acos(clamp(cosHalf, -1.0, 1.0)) + asin(sinRad));
    let cosDir = dot(toCenter / centerDist, normalize(view.forwardAndCone.xyz));
    if (cosDir < cos(maxAngle)) {
      return 0.0;
    }
  }
  let targetPx = max(view.targetWeightDistKind.x, 0.05);
  let errPx = (scaledErr * view.posAndLodScale.w) / dist;
  if (errPx <= targetPx) {
    return 0.0;
  }
  return (errPx / targetPx) * view.targetWeightDistKind.y;
}

fn evaluate_shadow_view_score(
  view: DualViewParam,
  worldCenter: vec3<f32>,
  worldRadius: f32,
  scaledErr: f32,
) -> f32 {
  let upstreamDir = -normalize(view.forwardAndCone.xyz);
  let cascadeRadius = max(1.0, view.forwardAndCone.w);
  let maxUpstream = max(cascadeRadius, view.targetWeightDistKind.z);
  let rel = worldCenter - view.posAndLodScale.xyz;
  let upstreamT = dot(rel, upstreamDir);
  if (upstreamT < -(cascadeRadius + worldRadius) || upstreamT > maxUpstream + worldRadius) {
    return 0.0;
  }
  let clampedT = clamp(upstreamT, 0.0, maxUpstream);
  let perpDist = length(rel - upstreamDir * clampedT);
  if (perpDist > cascadeRadius + worldRadius) {
    return 0.0;
  }
  let atten = 1.0 / (1.0 + max(0.0, upstreamT) * 0.004);
  let targetPx = max(view.targetWeightDistKind.x, 0.05);
  let errTexels = scaledErr * view.posAndLodScale.w * atten;
  if (errTexels <= targetPx) {
    return 0.0;
  }
  return (errTexels / targetPx) * view.targetWeightDistKind.y;
}

@compute @workgroup_size(64, 1, 1)
fn cs_cluster_lod_dual_view_requests(@builtin(global_invocation_id) gid: vec3<u32>) {
  let instIdx = gid.x;
  let viewIdx = gid.y;
  if (instIdx >= reqHeader.instanceCount || viewIdx >= reqHeader.viewCount) {
    return;
  }
  let view = views[viewIdx];
  let inst = instances[instIdx];
  let maxScale = max(inst.worldCenterAndScale.w, 1e-4);
  let isShadow = view.targetWeightDistKind.w >= 0.5;
  let viewBit = select(1u, 2u, isShadow);
  let genMasked = inst.instMeta.y & 0x00ffffffu;

  for (var i = 0u; i < inst.instMeta.w; i = i + 1u) {
    let gp = groupPages[inst.instMeta.z + i];
    let grpErr = bitcast<f32>(gp.errorPageFlagsGroup.x);
    let localScaled = gp.sphere.xyz * maxScale;
    let worldCenter = inst.worldCenterAndScale.xyz + rotate_by_quat(localScaled, inst.worldQuat);
    let worldRadius = gp.sphere.w * maxScale;
    let scaledErr = grpErr * maxScale;
    var score = 0.0;
    if (isShadow) {
      score = evaluate_shadow_view_score(view, worldCenter, worldRadius, scaledErr);
    } else {
      score = evaluate_main_view_score(view, worldCenter, worldRadius, scaledErr);
    }
    if (score <= 0.0) {
      continue;
    }
    let isRes = select(0u, 1u, gp.errorPageFlagsGroup.z != 0u);
    let packedGen = genMasked | (viewBit << 24u) | (isRes << 26u);
    let packedPG = (gp.errorPageFlagsGroup.y & 0xffffu) | ((gp.errorPageFlagsGroup.w & 0xffffu) << 16u);
    let fixedPrio = u32(clamp(score * 1024.0, 1.0, 4294967040.0));
    let slot = atomicAdd(&reqHeader.count, 1u);
    if (slot < reqHeader.maxRequests) {
      reqOut[slot] = DualPageRequestOut(inst.instMeta.x, packedGen, packedPG, fixedPrio);
    } else {
      atomicAdd(&reqHeader.dropped, 1u);
    }
  }
}
`;
}

function summarizeDualViewRawItems(
  totalEmitted: number,
  droppedByCapacity: number,
  items: readonly {
    readonly assetIndex: number;
    readonly assetGeneration: number;
    readonly pageId: number;
    readonly groupIndex: number;
    readonly viewBit: number;
    readonly isResident: boolean;
    readonly priority: number;
  }[],
): ClusterLodDualViewDemandBatch {
  const merged = new Map<string, ClusterLodDualViewPageDemandRecord>();
  const unsatisfiedGroups = new Set<string>();

  for (const item of items) {
    const key = `${item.assetIndex}:${item.assetGeneration}:${item.pageId}`;
    if (!item.isResident) {
      unsatisfiedGroups.add(`${item.assetIndex}:${item.assetGeneration}:${item.groupIndex}`);
    }
    const prev = merged.get(key);
    if (prev === undefined) {
      merged.set(key, {
        assetIndex: item.assetIndex,
        assetGeneration: item.assetGeneration,
        pageId: item.pageId,
        priority: item.priority,
        viewMask: item.viewBit,
        isResident: item.isResident,
      });
    } else {
      merged.set(key, {
        ...prev,
        priority: Math.max(prev.priority, item.priority),
        viewMask: prev.viewMask | item.viewBit,
        isResident: prev.isResident && item.isResident,
      });
    }
  }

  const missing: ClusterLodDualViewPageDemandRecord[] = [];
  const resident: ClusterLodDualViewPageDemandRecord[] = [];
  let mainCount = 0;
  let shadowCount = 0;
  let shadowOnlyCount = 0;

  for (const rec of merged.values()) {
    if ((rec.viewMask & CLUSTER_LOD_VIEW_BIT_MAIN) !== 0) mainCount++;
    if ((rec.viewMask & CLUSTER_LOD_VIEW_BIT_SHADOW) !== 0) shadowCount++;
    if (rec.viewMask === CLUSTER_LOD_VIEW_BIT_SHADOW) shadowOnlyCount++;
    if (rec.isResident) resident.push(rec);
    else missing.push(rec);
  }
  missing.sort((a, b) => b.priority - a.priority);
  resident.sort((a, b) => b.priority - a.priority);

  return {
    totalEmitted,
    droppedByCapacity,
    missingPageRequests: missing,
    activeResidentDemands: resident,
    unsatisfiedGroupCount: unsatisfiedGroups.size,
    mainViewDemandedPageCount: mainCount,
    shadowViewDemandedPageCount: shadowCount,
    shadowOnlyDemandedPageCount: shadowOnlyCount,
  };
}

export function decodeDualViewGpuStreamingPageRequests(
  headerU32: Uint32Array,
  recordsU32: Uint32Array,
): ClusterLodDualViewDemandBatch {
  const rawCount = headerU32[0] ?? 0;
  const dropped = headerU32[1] ?? 0;
  const maxReq = headerU32[2] ?? Math.floor(recordsU32.length / 4);
  const clamped = Math.min(rawCount, maxReq, Math.floor(recordsU32.length / 4));
  const items: {
    assetIndex: number;
    assetGeneration: number;
    pageId: number;
    groupIndex: number;
    viewBit: number;
    isResident: boolean;
    priority: number;
  }[] = [];

  for (let i = 0; i < clamped; i++) {
    const base = i * 4;
    const assetIndex = recordsU32[base + 0] ?? 0;
    const packedGen = recordsU32[base + 1] ?? 0;
    const packedPG = recordsU32[base + 2] ?? 0;
    const prioFixed = recordsU32[base + 3] ?? 0;
    items.push({
      assetIndex,
      assetGeneration: packedGen & 0x00ff_ffff,
      viewBit: (packedGen >>> 24) & 0x3,
      isResident: ((packedGen >>> 26) & 0x1) !== 0,
      pageId: packedPG & 0xffff,
      groupIndex: (packedPG >>> 16) & 0xffff,
      priority: prioFixed / 1024,
    });
  }
  return summarizeDualViewRawItems(rawCount, dropped, items);
}

function rotateByQuatCpu(
  v: readonly [number, number, number],
  q: readonly [number, number, number, number],
): readonly [number, number, number] {
  const tx = 2 * (q[1] * v[2] - q[2] * v[1]);
  const ty = 2 * (q[2] * v[0] - q[0] * v[2]);
  const tz = 2 * (q[0] * v[1] - q[1] * v[0]);
  return [
    v[0] + q[3] * tx + (q[1] * tz - q[2] * ty),
    v[1] + q[3] * ty + (q[2] * tx - q[0] * tz),
    v[2] + q[3] * tz + (q[0] * ty - q[1] * tx),
  ];
}

function normalize3(v: readonly [number, number, number]): readonly [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function scoreMainViewCpu(
  view: ClusterLodDualViewSpec,
  worldCenter: readonly [number, number, number],
  worldRadius: number,
  scaledErr: number,
): number {
  const dx = worldCenter[0] - view.position[0];
  const dy = worldCenter[1] - view.position[1];
  const dz = worldCenter[2] - view.position[2];
  const centerDist = Math.hypot(dx, dy, dz);
  const dist = Math.max(0.25, centerDist - worldRadius);
  if (dist > view.maxDistance) return 0;
  if (view.coneOrCascadeParam > -1.0 && centerDist > worldRadius + 1e-3) {
    const fwd = normalize3(view.forward);
    const sinRad = Math.min(1, Math.max(0, worldRadius / centerDist));
    const clampedCos = Math.min(1, Math.max(-1, view.coneOrCascadeParam));
    const maxAngle = Math.min(Math.PI, Math.acos(clampedCos) + Math.asin(sinRad));
    const cosDir = (dx * fwd[0] + dy * fwd[1] + dz * fwd[2]) / centerDist;
    if (cosDir < Math.cos(maxAngle)) return 0;
  }
  const targetPx = Math.max(0.05, view.targetPixelsPerEdge);
  const errPx = (scaledErr * view.lodScale) / dist;
  return errPx > targetPx ? (errPx / targetPx) * view.weight : 0;
}

function scoreShadowViewCpu(
  view: ClusterLodDualViewSpec,
  worldCenter: readonly [number, number, number],
  worldRadius: number,
  scaledErr: number,
): number {
  const lightDir = normalize3(view.forward);
  const upX = -lightDir[0];
  const upY = -lightDir[1];
  const upZ = -lightDir[2];
  const cascadeRadius = Math.max(1, view.coneOrCascadeParam);
  const maxUpstream = Math.max(cascadeRadius, view.maxDistance);
  const rx = worldCenter[0] - view.position[0];
  const ry = worldCenter[1] - view.position[1];
  const rz = worldCenter[2] - view.position[2];
  const upstreamT = rx * upX + ry * upY + rz * upZ;
  if (upstreamT < -(cascadeRadius + worldRadius) || upstreamT > maxUpstream + worldRadius) {
    return 0;
  }
  const clampedT = Math.min(maxUpstream, Math.max(0, upstreamT));
  const perpDist = Math.hypot(rx - upX * clampedT, ry - upY * clampedT, rz - upZ * clampedT);
  if (perpDist > cascadeRadius + worldRadius) return 0;
  const atten = 1 / (1 + Math.max(0, upstreamT) * 0.004);
  const targetPx = Math.max(0.05, view.targetPixelsPerEdge);
  const errTexels = scaledErr * view.lodScale * atten;
  return errTexels > targetPx ? (errTexels / targetPx) * view.weight : 0;
}

export function evaluateDualViewCpuStreamingPageRequests(
  views: readonly ClusterLodDualViewSpec[],
  instances: readonly ClusterLodDualViewInstanceInput[],
  maxRequests = 16384,
): ClusterLodDualViewDemandBatch {
  const items: {
    assetIndex: number;
    assetGeneration: number;
    pageId: number;
    groupIndex: number;
    viewBit: number;
    isResident: boolean;
    priority: number;
  }[] = [];
  let totalEmitted = 0;
  let dropped = 0;

  for (const view of views) {
    const isShadow = view.kind === 'shadow';
    const viewBit = isShadow ? CLUSTER_LOD_VIEW_BIT_SHADOW : CLUSTER_LOD_VIEW_BIT_MAIN;
    for (const inst of instances) {
      const maxScale = Math.max(1e-4, inst.maxScale);
      const q = inst.worldQuat ?? [0, 0, 0, 1];
      for (const gp of inst.groupPages) {
        const rot = rotateByQuatCpu(
          [gp.sphere[0] * maxScale, gp.sphere[1] * maxScale, gp.sphere[2] * maxScale],
          q,
        );
        const wc: readonly [number, number, number] = [
          inst.worldCenter[0] + rot[0],
          inst.worldCenter[1] + rot[1],
          inst.worldCenter[2] + rot[2],
        ];
        const wr = gp.sphere[3] * maxScale;
        const score = isShadow
          ? scoreShadowViewCpu(view, wc, wr, gp.error * maxScale)
          : scoreMainViewCpu(view, wc, wr, gp.error * maxScale);
        if (score <= 0) continue;
        totalEmitted++;
        if (items.length < maxRequests) {
          items.push({
            assetIndex: inst.assetIndex,
            assetGeneration: inst.assetGeneration,
            pageId: gp.pageId,
            groupIndex: gp.groupIndex,
            viewBit,
            isResident: gp.isResident,
            priority: Math.floor(Math.min(4294967040, Math.max(1, score * 1024))) / 1024,
          });
        } else {
          dropped++;
        }
      }
    }
  }
  return summarizeDualViewRawItems(totalEmitted, dropped, items);
}
