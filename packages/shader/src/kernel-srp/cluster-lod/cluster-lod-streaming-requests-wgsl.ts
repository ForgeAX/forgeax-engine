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
