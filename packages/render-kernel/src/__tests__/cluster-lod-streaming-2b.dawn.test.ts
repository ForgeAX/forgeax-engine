import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
// Stage 2B (T07) real-GPU Dawn + real async file byte-range I/O acceptance & compression benchmark:
// 1. Multi-distinct-asset over-budget streaming (6 distinct cooked assets > tight GPU budget)
//    across startup -> enter -> leave -> return -> teleport, driven with real async `fs/promises`
//    byte-range I/O, real Dawn GPU transfers + `onSubmittedWorkDone()`, real multi-view GPU page
//    request compute pass (`cs_cluster_lod_streaming_requests`), scoped `gpuLedger`/`cpuLedger`
//    accounting (0 budget violation frames), LRU eviction + safe retirement, and Dawn GBuffer/VB/shadow renders.
// 2. Asset-level shared integer position grid quantization & octahedral normal/tangent compression
//    benchmark across `uncompressed`, `quantized-pos`, and `quantized-pos-oct-normal`, verifying
//    cross-page seam crack === 0, hard-edge normals, mirrored-UV tangent sign (`w = +-1`),
//    multi-material + directional shadow parity on real Dawn GPU.
// 3. `[VG07-2B-GRID]` & `[VG07-2B-LIMIT]` boundary regressions (large +/- offsets, i32/u16/non-finite
//    rejection & whole-asset fallback, root budget rejection, hard upload cap, mismatched-page retry,
//    and bounded download/decode/history queues).

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildClusterLodStreamingRequestWgsl,
  ClusterLodStreamingResidencyManager,
  decodeGpuStreamingPageRequests,
} from '@forgeax/engine-shader/feature-cluster-lod';
import { describe, expect, it } from 'vitest';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../import/src/cluster-lod/index.js';
import {
  type ClusterLodAsset,
  decodeClusterLodBin,
  encodeClusterLodBin,
  packClusterLodGroupFlags,
} from '../../../pack/src/cluster-lod-contract.js';
import {
  type ClusterLodPageCompressionMode,
  computeAssetPositionGrid,
  decodeCompressedDetailPageBinary,
  encodeCompressedDetailPageBinary,
  snapVertexBufferToAssetGrid,
  verifyClusterLodStreamingCompression,
} from '../../../pack/src/cluster-lod-streaming-compression.js';
import {
  buildClusterLodStreamingPackage,
  type ClusterLodDetailPageDirectoryEntry,
  type ClusterLodRootPack,
  decodeClusterLodDetailPage,
  decodeClusterLodRootPack,
} from '../../../pack/src/cluster-lod-streaming-pack.js';
import {
  type ClusterLodExternalGpuPageRequest,
  ClusterLodStreamingScenePublisher,
  ClusterLodStreamingScheduler,
  estimateRootDirectoryAndMetadataBytes,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
} from '../index.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function diffRgbaMae(a: Uint8Array, b: Uint8Array): number {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 4) {
    sum +=
      Math.abs((a[i] ?? 0) - (b[i] ?? 0)) +
      Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
      Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0));
  }
  return sum / Math.max(1, (n / 4) * 3);
}

function makeTranslationMatrix(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

async function readByteRangeAsync(
  filePath: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  const fh = await openFile(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    if (bytesRead !== length) {
      throw new Error(`Short async read: expected ${length}, got ${bytesRead}`);
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } finally {
    await fh.close();
  }
}

/**
 * Executes the real Dawn GPU multi-view streaming page-request compute kernel
 * (`cs_cluster_lod_streaming_requests`) across main + shadow views and all instances,
 * returning deduplicated GPU page requests ready to feed `ClusterLodStreamingScheduler`.
 */
async function dispatchRealGpuMultiViewPageRequests(
  device: GPUDevice,
  views: readonly {
    readonly position: readonly [number, number, number];
    readonly lodScale: number;
    readonly targetPixelsPerEdge: number;
    readonly weight: number;
  }[],
  instances: readonly {
    readonly assetKey: string;
    readonly assetIndex: number;
    readonly assetGeneration: number;
    readonly worldCenter: readonly [number, number, number];
    readonly maxScale: number;
    readonly groupPages: readonly {
      readonly sphere: readonly [number, number, number, number];
      readonly error: number;
      readonly pageId: number;
      readonly isResident: boolean;
    }[];
  }[],
  maxRequests = 512,
): Promise<{
  readonly totalEmitted: number;
  readonly droppedByCapacity: number;
  readonly requests: readonly ClusterLodExternalGpuPageRequest[];
}> {
  const wgsl = buildClusterLodStreamingRequestWgsl();
  const mod = device.createShaderModule({ code: wgsl });
  const compInfo = await mod.getCompilationInfo();
  const compErrors = compInfo.messages.filter((m) => m.type === 'error');
  if (compErrors.length > 0) {
    throw new Error(
      `WGSL compilation failed for cs_cluster_lod_streaming_requests: ${compErrors
        .map((e) => `L${e.lineNum}:${e.linePos} ${e.message}`)
        .join('; ')}`,
    );
  }
  const pipe = device.createComputePipeline({
    layout: 'auto',
    compute: { module: mod, entryPoint: 'cs_cluster_lod_streaming_requests' },
  });

  const viewF32 = new Float32Array(Math.max(1, views.length) * 8);
  for (let i = 0; i < views.length; i++) {
    const v = views[i];
    if (v === undefined) continue;
    viewF32[i * 8 + 0] = v.position[0];
    viewF32[i * 8 + 1] = v.position[1];
    viewF32[i * 8 + 2] = v.position[2];
    viewF32[i * 8 + 3] = v.lodScale;
    viewF32[i * 8 + 4] = v.targetPixelsPerEdge;
    viewF32[i * 8 + 5] = v.weight;
  }

  const flatGroupPages: {
    sphere: readonly [number, number, number, number];
    error: number;
    pageId: number;
    isResident: boolean;
  }[] = [];
  const instBytes = new ArrayBuffer(Math.max(1, instances.length) * 32);
  const instDv = new DataView(instBytes);
  const keyByAssetIndex = new Map<number, string>();
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i];
    if (inst === undefined) continue;
    keyByAssetIndex.set(inst.assetIndex, inst.assetKey);
    const firstReq = flatGroupPages.length;
    for (const gp of inst.groupPages) flatGroupPages.push(gp);
    const off = i * 32;
    instDv.setFloat32(off + 0, inst.worldCenter[0], true);
    instDv.setFloat32(off + 4, inst.worldCenter[1], true);
    instDv.setFloat32(off + 8, inst.worldCenter[2], true);
    instDv.setFloat32(off + 12, inst.maxScale, true);
    instDv.setUint32(off + 16, inst.assetIndex >>> 0, true);
    instDv.setUint32(off + 20, inst.assetGeneration >>> 0, true);
    instDv.setUint32(off + 24, firstReq >>> 0, true);
    instDv.setUint32(off + 28, inst.groupPages.length >>> 0, true);
  }

  const gpBytes = new ArrayBuffer(Math.max(1, flatGroupPages.length) * 32);
  const gpDv = new DataView(gpBytes);
  for (let i = 0; i < flatGroupPages.length; i++) {
    const gp = flatGroupPages[i];
    if (gp === undefined) continue;
    const off = i * 32;
    gpDv.setFloat32(off + 0, gp.sphere[0], true);
    gpDv.setFloat32(off + 4, gp.sphere[1], true);
    gpDv.setFloat32(off + 8, gp.sphere[2], true);
    gpDv.setFloat32(off + 12, gp.sphere[3], true);
    gpDv.setFloat32(off + 16, gp.error, true);
    gpDv.setUint32(off + 20, gp.pageId >>> 0, true);
    gpDv.setUint32(off + 24, gp.isResident ? 1 : 0, true);
    gpDv.setUint32(off + 28, 0, true);
  }

  const headerInit = new Uint32Array([
    0,
    0,
    maxRequests >>> 0,
    views.length >>> 0,
    instances.length >>> 0,
    0,
    0,
    0,
  ]);
  const outBytes = Math.max(16, maxRequests * 16);

  const mkStorage = (data: ArrayBufferView | number, rw = false, copySrc = false) => {
    const size = typeof data === 'number' ? data : Math.max(16, data.byteLength);
    const buf = device.createBuffer({
      size,
      usage:
        GPUBufferUsage.STORAGE |
        GPUBufferUsage.COPY_DST |
        (copySrc ? GPUBufferUsage.COPY_SRC : 0) |
        (rw ? 0 : 0),
    });
    if (typeof data !== 'number') {
      device.queue.writeBuffer(buf, 0, data.buffer, data.byteOffset, data.byteLength);
    }
    return buf;
  };

  const viewBuf = mkStorage(viewF32);
  const instBuf = mkStorage(new Uint8Array(instBytes));
  const gpBuf = mkStorage(new Uint8Array(gpBytes));
  const headerBuf = mkStorage(headerInit, true, true);
  const outBuf = mkStorage(outBytes, true, true);
  const headerRead = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const outRead = device.createBuffer({
    size: outBytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });

  const bg = device.createBindGroup({
    layout: pipe.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: viewBuf } },
      { binding: 1, resource: { buffer: instBuf } },
      { binding: 2, resource: { buffer: gpBuf } },
      { binding: 3, resource: { buffer: headerBuf } },
      { binding: 4, resource: { buffer: outBuf } },
    ],
  });

  const enc = device.createCommandEncoder();
  const cp = enc.beginComputePass();
  cp.setPipeline(pipe);
  cp.setBindGroup(0, bg);
  cp.dispatchWorkgroups(
    Math.max(1, Math.ceil(instances.length / 64)),
    Math.max(1, views.length),
    1,
  );
  cp.end();
  enc.copyBufferToBuffer(headerBuf, 0, headerRead, 0, 32);
  enc.copyBufferToBuffer(outBuf, 0, outRead, 0, outBytes);
  device.queue.submit([enc.finish()]);

  await Promise.all([headerRead.mapAsync(GPUMapMode.READ), outRead.mapAsync(GPUMapMode.READ)]);
  const hCopy = new Uint32Array(headerRead.getMappedRange().slice(0));
  const rCopy = new Uint32Array(outRead.getMappedRange().slice(0));
  headerRead.unmap();
  outRead.unmap();

  for (const b of [viewBuf, instBuf, gpBuf, headerBuf, outBuf, headerRead, outRead]) b.destroy();

  const decoded = decodeGpuStreamingPageRequests(hCopy, rCopy);
  const requests: ClusterLodExternalGpuPageRequest[] = [];
  for (const r of decoded.deduplicatedRequests) {
    const assetKey = keyByAssetIndex.get(r.assetIndex);
    if (assetKey !== undefined) {
      requests.push({
        assetKey,
        generation: r.assetGeneration,
        pageId: r.pageId,
        priority: r.priority,
      });
    }
  }
  return {
    totalEmitted: decoded.totalEmitted,
    droppedByCapacity: decoded.droppedByCapacity,
    requests,
  };
}

/**
 * Builds a deterministic T07 stress asset with:
 * - 3 cross-page adjacent fine clusters sharing exact boundary vertices across pages {0, 1, 2},
 * - 90-degree hard edges (top face normal (0,1,0) vs vertical side wall normal (0,0,1)),
 * - Mirrored UV seam across x = 0 (`tangent.w = +1` on left half, `tangent.w = -1` on right half),
 * - Coarse root covering the same envelope so cross-page and root-to-detail seams are tested together.
 */
function buildSeamHardEdgeMirroredUvAsset(): ClusterLodAsset {
  const verts: number[] = [];
  const pushV = (
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    tx: number,
    ty: number,
    tz: number,
    tw: number,
  ): number => {
    const idx = verts.length / 12;
    verts.push(x, y, z, nx, ny, nz, u, v, tx, ty, tz, tw);
    return idx;
  };
  const indices: number[] = [];
  const fallbackIndices: number[] = [];
  const clusters: {
    producer: number;
    consumer: number;
    firstIndex: number;
    indexCount: number;
    bounds: [number, number, number, number];
  }[] = [];

  // 3 segments spanning x in [-6,-2], [-2,+2] (crosses x=0 mirrored-UV seam!), [+2,+6]
  // Each segment has a horizontal top deck (normal +Y) AND a 90-deg front parapet wall (normal +Z, hard edge!)
  const segs: readonly (readonly [number, number])[] = [
    [-6, -2],
    [-2, 2],
    [2, 6],
  ];
  for (let s = 0; s < segs.length; s++) {
    const [x0, x1] = segs[s] as readonly [number, number];
    const first = indices.length;
    const subX = 4;
    for (let i = 0; i < subX; i++) {
      const xa = x0 + ((x1 - x0) * i) / subX;
      const xb = x0 + ((x1 - x0) * (i + 1)) / subX;
      const midX = (xa + xb) * 0.5;
      // Mirrored UV handedness flips across x = 0!
      const tw = midX < 0 ? 1 : -1;
      const ua = Math.abs(xa) / 6;
      const ub = Math.abs(xb) / 6;

      // Top face (normal 0,1,0)
      const t00 = pushV(xa, 2.0, -2.5, 0, 1, 0, ua, 0, 1, 0, 0, tw);
      const t10 = pushV(xb, 2.0, -2.5, 0, 1, 0, ub, 0, 1, 0, 0, tw);
      const t01 = pushV(xa, 2.0, 2.5, 0, 1, 0, ua, 1, 1, 0, 0, tw);
      const t11 = pushV(xb, 2.0, 2.5, 0, 1, 0, ub, 1, 1, 0, 0, tw);
      indices.push(t00, t01, t10, t10, t01, t11);
      fallbackIndices.push(t00, t01, t10, t10, t01, t11);

      // 90-degree hard-edge front wall along z = +2.5 (normal 0,0,1 — shares exact edge positions with top!)
      const w00 = pushV(xa, 2.0, 2.5, 0, 0, 1, ua, 1, 1, 0, 0, tw);
      const w10 = pushV(xb, 2.0, 2.5, 0, 0, 1, ub, 1, 1, 0, 0, tw);
      const w01 = pushV(xa, 0.2, 2.5, 0, 0, 1, ua, 0, 1, 0, 0, tw);
      const w11 = pushV(xb, 0.2, 2.5, 0, 0, 1, ub, 0, 1, 0, 0, tw);
      indices.push(w00, w01, w10, w10, w01, w11);
      fallbackIndices.push(w00, w01, w10, w10, w01, w11);
    }
    clusters.push({
      producer: 0,
      consumer: 1,
      firstIndex: first,
      indexCount: indices.length - first,
      bounds: [(x0 + x1) * 0.5, 1.1, 0, 3.6],
    });
  }

  // Coarse root cluster covering exact same top + front wall envelope
  const rFirst = indices.length;
  const rt00 = pushV(-6, 2.0, -2.5, 0, 1, 0, 1, 0, 1, 0, 0, 1);
  const rt10 = pushV(6, 2.0, -2.5, 0, 1, 0, 1, 0, 1, 0, 0, -1);
  const rt01 = pushV(-6, 2.0, 2.5, 0, 1, 0, 1, 1, 1, 0, 0, 1);
  const rt11 = pushV(6, 2.0, 2.5, 0, 1, 0, 1, 1, 1, 0, 0, -1);
  indices.push(rt00, rt01, rt10, rt10, rt01, rt11);
  const rw00 = pushV(-6, 2.0, 2.5, 0, 0, 1, 1, 1, 1, 0, 0, 1);
  const rw10 = pushV(6, 2.0, 2.5, 0, 0, 1, 1, 1, 1, 0, 0, -1);
  const rw01 = pushV(-6, 0.2, 2.5, 0, 0, 1, 1, 0, 1, 0, 0, 1);
  const rw11 = pushV(6, 0.2, 2.5, 0, 0, 1, 1, 0, 1, 0, 0, -1);
  indices.push(rw00, rw01, rw10, rw10, rw01, rw11);
  clusters.push({
    producer: 1,
    consumer: 2,
    firstIndex: rFirst,
    indexCount: indices.length - rFirst,
    bounds: [0, 1.1, 0, 7.2],
  });

  const vF32 = new Float32Array(verts);
  const encoded = encodeClusterLodBin({
    vertexStrideBytes: 48,
    vertexCount: verts.length / 12,
    sourceGeometryDigest: 't07-seam-hardedge-mirroreduv-src',
    builderConfigDigest: 't07-seam-hardedge-mirroreduv-cfg',
    boundsMin: [-6, 0.2, -2.5],
    boundsMax: [6, 2.0, 2.5],
    boundsSphere: [0, 1.1, 0, 7.2],
    groups: [
      {
        sphere: [0, 1.1, 0, 7.2],
        error: 1.5,
        inputFirst: 0,
        inputCount: 3,
        flags: packClusterLodGroupFlags(0, 0),
      },
    ],
    levels: [{ firstGroup: 0, groupCount: 1 }],
    clusters,
    inputs: new Uint32Array([0, 1, 2]),
    vertexBytes: new Uint8Array(vF32.buffer),
    indices: new Uint32Array(indices),
    fallbackIndices: new Uint32Array(fallbackIndices),
  }).unwrap();
  return decodeClusterLodBin(encoded).unwrap();
}

describe('Stage 2B (T07): Over-budget multi-asset streaming, GPU multi-view requests, compression & boundary regressions', () => {
  it('T07-A: streams 8 distinct assets under tight full-accounting GPU budget across startup -> enter -> leave -> return -> teleport using real async I/O and pure GPU multi-view requests', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'forgeax-clod-2b-'));
    let liveDevice: GPUDevice | undefined;
    const kernel = await createOwnedHeadlessKernel({
      deviceCreated(dev: GPUDevice) {
        liveDevice = dev;
      },
    });
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      if (liveDevice === undefined) throw new Error('missing Dawn GPUDevice');
      const device = liveDevice;

      // 1. Cook 8 GENUINELY DISTINCT independent assets (different spans, widths, segments, curvatures!)
      const specs = [
        {
          key: 'city.bridge.0',
          length: 34,
          width: 6.0,
          spanSegments: 28,
          crossSegments: 6,
          x: 0,
          z: 0,
        },
        {
          key: 'city.bridge.1',
          length: 40,
          width: 7.0,
          spanSegments: 32,
          crossSegments: 7,
          x: 24,
          z: 0,
        },
        {
          key: 'city.bridge.2',
          length: 38,
          width: 8.0,
          spanSegments: 30,
          crossSegments: 8,
          x: 140,
          z: 0,
        },
        {
          key: 'city.bridge.3',
          length: 44,
          width: 6.5,
          spanSegments: 34,
          crossSegments: 6,
          x: 185,
          z: 0,
        },
        {
          key: 'city.bridge.4',
          length: 36,
          width: 7.5,
          spanSegments: 30,
          crossSegments: 7,
          x: 295,
          z: 0,
        },
        {
          key: 'city.bridge.5',
          length: 42,
          width: 8.5,
          spanSegments: 34,
          crossSegments: 8,
          x: 335,
          z: 0,
        },
        {
          key: 'city.bridge.6',
          length: 35,
          width: 6.8,
          spanSegments: 29,
          crossSegments: 6,
          x: 440,
          z: 0,
        },
        {
          key: 'city.bridge.7',
          length: 41,
          width: 7.2,
          spanSegments: 33,
          crossSegments: 7,
          x: 464,
          z: 0,
        },
      ] as const;

      const diskPackages: {
        readonly spec: (typeof specs)[number];
        readonly rootPath: string;
        readonly pagesPath: string;
        readonly fullGeomBytes: number;
        readonly rootGeomBytes: number;
        readonly dirBytes: number;
        readonly totalDetailPageBytes: number;
        readonly rootPack: ClusterLodRootPack;
      }[] = [];

      let sumAllFullGeomBytes = 0;
      let sumAllRootAndDirBytes = 0;
      let maxPairDetailBytes = 0;

      for (const spec of specs) {
        const mesh = createCurvedIrregularBridgeMesh({
          length: spec.length,
          width: spec.width,
          spanSegments: spec.spanSegments,
          crossSegments: spec.crossSegments,
        });
        const built = buildClusterLod(mesh, {
          sourceKey: spec.key,
          targetClusterTriangles: 48,
          maxClusterTriangles: 64,
        }).unwrap();
        const pkg = buildClusterLodStreamingPackage(built.asset, {
          generation: 1,
          targetDetailPages: 3,
          compressionMode: 'quantized-pos-oct-normal',
        });
        const rootPath = join(tempDir, `${spec.key}.fxcr`);
        const pagesPath = join(tempDir, `${spec.key}.fxcp`);
        writeFileSync(rootPath, pkg.rootPackBytes);
        writeFileSync(pagesPath, pkg.pagesBlob);
        const decodedRoot = decodeClusterLodRootPack(pkg.rootPackBytes).unwrap();
        const fullGeomBytes = built.asset.vertexBytes.byteLength + built.asset.indices.byteLength;
        const rootGeomBytes =
          decodedRoot.rootVertexBytes.byteLength + decodedRoot.rootIndices.byteLength;
        const dirBytes = estimateRootDirectoryAndMetadataBytes(decodedRoot);
        let detailUncompressedBytes = 0;
        for (const pd of decodedRoot.pageDirectory) {
          detailUncompressedBytes +=
            pd.vertexCount * decodedRoot.vertexStrideBytes + pd.indexCount * 4;
        }
        sumAllFullGeomBytes += fullGeomBytes;
        sumAllRootAndDirBytes += rootGeomBytes + dirBytes;
        if (detailUncompressedBytes > maxPairDetailBytes) {
          maxPairDetailBytes = detailUncompressedBytes;
        }
        diskPackages.push({
          spec,
          rootPath,
          pagesPath,
          fullGeomBytes,
          rootGeomBytes,
          dirBytes,
          totalDetailPageBytes: detailUncompressedBytes,
          rootPack: decodedRoot,
        });
      }

      // Recoverable Over-Total-Budget GPU limit:
      // Strictly LESS than all 8 assets' combined full geometry (< 88% of raw full geom, and
      // < 45% of full accounted GPU residency for all 8 assets), while comfortably fitting all
      // 8 roots + directories + any 2 close assets' detail + transient swap/staging headroom!
      const combinedAllEightFullAccounted = sumAllRootAndDirBytes + sumAllFullGeomBytes * 2;
      const tightGpuBudgetBytes = Math.min(
        Math.floor(sumAllFullGeomBytes * 0.88),
        sumAllRootAndDirBytes + Math.ceil(maxPairDetailBytes * 5.2),
      );
      expect(tightGpuBudgetBytes).toBeLessThan(sumAllFullGeomBytes);
      expect(tightGpuBudgetBytes).toBeLessThan(combinedAllEightFullAccounted);

      const residency = new ClusterLodStreamingResidencyManager({
        rootBudgetBytes: tightGpuBudgetBytes,
        physicalSlotCount: 12,
      });
      const publisher = new ClusterLodStreamingScenePublisher(
        renderer,
        {
          submitPageTransfer(page) {
            const vSize = Math.max(16, (page.vertexBytes.byteLength + 3) & ~3);
            const iSize = Math.max(16, (page.indices.byteLength + 3) & ~3);
            const srcBuf = device.createBuffer({
              size: vSize + iSize,
              usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
            });
            const dstBuf = device.createBuffer({
              size: vSize + iSize,
              usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE,
            });
            device.queue.writeBuffer(
              srcBuf,
              0,
              page.vertexBytes.buffer,
              page.vertexBytes.byteOffset,
              page.vertexBytes.byteLength,
            );
            device.queue.writeBuffer(
              srcBuf,
              vSize,
              page.indices.buffer,
              page.indices.byteOffset,
              page.indices.byteLength,
            );
            const enc = device.createCommandEncoder();
            enc.copyBufferToBuffer(srcBuf, 0, dstBuf, 0, vSize + iSize);
            device.queue.submit([enc.finish()]);
            return () => {
              srcBuf.destroy();
              dstBuf.destroy();
            };
          },
          onSubmittedWorkDone: () => device.queue.onSubmittedWorkDone(),
        },
        residency,
      );

      const pagesPathByAsset = new Map<string, string>();
      for (const p of diskPackages) pagesPathByAsset.set(p.spec.key, p.pagesPath);

      const scheduler = new ClusterLodStreamingScheduler(
        residency,
        publisher,
        {
          async fetchPageBytes(assetKey, _gen, entry: ClusterLodDetailPageDirectoryEntry) {
            const path = pagesPathByAsset.get(assetKey);
            if (path === undefined) throw new Error(`unknown asset ${assetKey}`);
            return readByteRangeAsync(path, entry.byteOffset, entry.byteLength);
          },
        },
        {
          decodePage(bytes) {
            const res = decodeClusterLodDetailPage(bytes);
            return res.ok ? res.value : undefined;
          },
        },
        {
          gpuBudgetBytes: tightGpuBudgetBytes,
          maxConcurrentFetches: 4,
          maxFetchesPerFrame: 3,
          maxDecodesPerFrame: 3,
          maxUploadBytesPerFrame: 512 * 1024,
          minResidentAgeFrames: 1,
        },
      );

      // 2. Startup: admit ONLY Root Packs (.fxcr) -> immediately playable on Frame 1!
      const startupT0 = performance.now();
      for (const p of diskPackages) {
        scheduler.admitRootPack(p.spec.key, p.rootPack).unwrap();
      }
      const rootReadyMs = Number((performance.now() - startupT0).toFixed(3));

      renderer
        .ensureMaterial({
          key: 't07.stone',
          shadingModel: 'standard',
          doubleSided: true,
          baseColor: [0.76, 0.72, 0.66, 1],
          roughness: 0.62,
          metallic: 0.04,
        })
        .unwrap();

      const W = 256;
      const H = 144;
      const lodScale = H / (2 * Math.tan(((52 * Math.PI) / 180) * 0.5));

      let frameId = 0;
      let ticketId = 1;
      const countForegroundPixels = (rgba: Uint8Array, bgRgba: Uint8Array): number => {
        let fg = 0;
        const n = Math.min(rgba.length, bgRgba.length);
        for (let i = 0; i < n; i += 4) {
          const diff =
            Math.abs((rgba[i] ?? 0) - (bgRgba[i] ?? 0)) +
            Math.abs((rgba[i + 1] ?? 0) - (bgRgba[i + 1] ?? 0)) +
            Math.abs((rgba[i + 2] ?? 0) - (bgRgba[i + 2] ?? 0));
          if (diff > 18) fg++;
        }
        return fg;
      };
      const renderBackgroundFrame = async (
        eye: readonly [number, number, number],
        target: readonly [number, number, number],
      ): Promise<Uint8Array> => {
        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const vp = new Float32Array(16);
        kernelMat4LookAt(
          view,
          [eye[0], eye[1], eye[2]],
          [target[0], target[1], target[2]],
          [0, 1, 0],
        );
        kernelMat4Perspective(proj, (52 * Math.PI) / 180, W / H, 0.5, 900);
        kernelMat4Multiply(vp, proj, view);
        const t = ticketId++;
        renderer
          .renderFrame({
            width: W,
            height: H,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: false,
            clusterLod: false,
            camera: {
              view,
              proj,
              viewProj: vp,
              near: 0.5,
              far: 900,
              position: [eye[0], eye[1], eye[2]],
              clearColor: [0.03, 0.04, 0.06, 1],
            },
            lights: [],
            objects: [],
            readbackTicketId: t,
          })
          .unwrap();
        const img = (await renderer.readbackTicket(t)).unwrap();
        await device.queue.onSubmittedWorkDone();
        return new Uint8Array(img.pixels);
      };
      const renderRealDawnFrame = async (
        eye: readonly [number, number, number],
        target: readonly [number, number, number],
        vb: boolean,
        bgPixels: Uint8Array,
      ) => {
        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const vp = new Float32Array(16);
        kernelMat4LookAt(
          view,
          [eye[0], eye[1], eye[2]],
          [target[0], target[1], target[2]],
          [0, 1, 0],
        );
        kernelMat4Perspective(proj, (52 * Math.PI) / 180, W / H, 0.5, 900);
        kernelMat4Multiply(vp, proj, view);
        const objects = diskPackages.map((p, idx) => ({
          entityId: 800 + idx,
          meshKey: publisher.resolveMeshKey(p.spec.key) ?? '',
          materialKey: 't07.stone',
          worldMatrix: makeTranslationMatrix(p.spec.x, 0, p.spec.z),
        }));
        const t = ticketId++;
        renderer
          .renderFrame({
            width: W,
            height: H,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: vb,
            clusterLod: { enabled: true, targetPixelsPerEdge: 1.5 },
            camera: {
              view,
              proj,
              viewProj: vp,
              near: 0.5,
              far: 900,
              position: [eye[0], eye[1], eye[2]],
              clearColor: [0.03, 0.04, 0.06, 1],
            },
            lights: [
              {
                kind: 'directional',
                direction: [-0.35, -0.88, -0.32],
                color: [1, 0.96, 0.9],
                intensity: 2.5,
                castShadow: true,
              },
            ],
            objects,
            readbackTicketId: t,
          })
          .unwrap();
        const img = (await renderer.readbackTicket(t)).unwrap();
        await device.queue.onSubmittedWorkDone();
        const gpu = await renderer.readClusterLodGpuCounters();
        const pixels = new Uint8Array(img.pixels);
        return {
          pixels,
          foregroundPixels: countForegroundPixels(pixels, bgPixels),
          emittedTris: gpu?.emittedTriangles ?? 0,
        };
      };

      const timeline: {
        readonly phase: string;
        readonly frameId: number;
        readonly targetErrorMet: boolean;
        readonly unsatisfiedGroups: number;
        readonly unsatisfiedGpuRequestedPages: number;
        readonly gpuBytes: number;
        readonly cpuBytes: number;
        readonly evicted: number;
        readonly gpuRequestEmitted: number;
        readonly gpuRequestDeduplicated: number;
        readonly activePagesByAsset: Record<string, number>;
      }[] = [];

      let peakGpuRequestsEmitted = 0;
      let peakGpuRequestsDeduped = 0;

      const runLeg = async (
        phase: string,
        eye: readonly [number, number, number],
        shadowEye: readonly [number, number, number],
        maxSteps: number,
        stopWhenMet: boolean,
      ) => {
        const legT0 = performance.now();
        let stepsToMeet = -1;
        for (let s = 0; s < maxSteps; s++) {
          frameId++;
          // Run REAL Dawn GPU multi-view page request compute pass (main + shadow views!)
          // Note: pass `views: [], instances: []` to `scheduler.stepFrame` so ALL fetches, uploads,
          // evictions, and convergence are strictly driven by REAL GPU requests (NO CPU fallback masking!).
          const gpuReqBatch = await dispatchRealGpuMultiViewPageRequests(
            device,
            [
              { position: eye, lodScale, targetPixelsPerEdge: 1.5, weight: 1.0 },
              {
                position: shadowEye,
                lodScale: lodScale * 0.65,
                targetPixelsPerEdge: 2.0,
                weight: 0.4,
              },
            ],
            diskPackages.map((p, idx) => {
              const groupPages: {
                sphere: readonly [number, number, number, number];
                error: number;
                pageId: number;
                isResident: boolean;
              }[] = [];
              for (let g = 0; g < p.rootPack.groups.length; g++) {
                const grp = p.rootPack.groups[g];
                const reqs = p.rootPack.groupRequiredPages[g] ?? [];
                if (grp === undefined) continue;
                for (const pid of reqs) {
                  // Pass isResident=false so the GPU emits every needed page every frame (allowing
                  // the scheduler to keep needed resident pages fresh and LRU-evict unneeded ones!)
                  groupPages.push({
                    sphere: grp.sphere,
                    error: grp.error,
                    pageId: pid,
                    isResident: false,
                  });
                }
              }
              return {
                assetKey: p.spec.key,
                assetIndex: idx,
                assetGeneration: p.rootPack.generation,
                worldCenter: [p.spec.x, 0, p.spec.z] as readonly [number, number, number],
                maxScale: 1,
                groupPages,
              };
            }),
          );
          if (gpuReqBatch.totalEmitted > peakGpuRequestsEmitted) {
            peakGpuRequestsEmitted = gpuReqBatch.totalEmitted;
          }
          if (gpuReqBatch.requests.length > peakGpuRequestsDeduped) {
            peakGpuRequestsDeduped = gpuReqBatch.requests.length;
          }

          const rep = scheduler.stepFrame({
            frameId,
            views: [],
            instances: [],
            gpuRequests: gpuReqBatch.requests,
          });
          expect(rep.budget.withinGpuBudget).toBe(true);
          expect(rep.budget.gpuLedger.withinBudget).toBe(true);

          await scheduler.drainInFlightAsyncWork();
          scheduler.onFrameCompleted(frameId);

          const activePagesByAsset: Record<string, number> = {};
          for (const p of diskPackages) {
            activePagesByAsset[p.spec.key] =
              publisher.getActiveSnapshot(p.spec.key)?.activeDetailPages.length ?? 0;
          }
          timeline.push({
            phase,
            frameId,
            targetErrorMet: rep.targetErrorMet,
            unsatisfiedGroups: rep.unsatisfiedGroups,
            unsatisfiedGpuRequestedPages: rep.unsatisfiedGpuRequestedPages,
            gpuBytes: rep.budget.gpuLedger.totalAccountedGpuBytes,
            cpuBytes: rep.budget.cpuLedger.totalAccountedCpuBytes,
            evicted: rep.evictedPages,
            gpuRequestEmitted: gpuReqBatch.totalEmitted,
            gpuRequestDeduplicated: gpuReqBatch.requests.length,
            activePagesByAsset,
          });
          if (rep.targetErrorMet && stepsToMeet < 0) {
            stepsToMeet = s + 1;
            if (stopWhenMet) break;
          }
        }
        return { stepsToMeet, elapsedMs: Number((performance.now() - legT0).toFixed(2)) };
      };

      // Phase 0: Capture real empty background + first playable frames from roots ONLY (0 detail bytes!)
      const totalPixels = W * H;
      const enterBg = await renderBackgroundFrame([12, 10, 18], [12, 0, 0]);
      const teleportBg = await renderBackgroundFrame([452, 10, 18], [452, 0, 0]);
      const enterRootRender = await renderRealDawnFrame([12, 10, 18], [12, 0, 0], true, enterBg);
      const teleportRootRender = await renderRealDawnFrame(
        [452, 10, 18],
        [452, 0, 0],
        true,
        teleportBg,
      );
      expect(enterRootRender.emittedTris).toBeGreaterThan(0);
      expect(enterRootRender.foregroundPixels).toBeGreaterThan(500);
      expect(enterRootRender.foregroundPixels).toBeLessThan(totalPixels);
      expect(teleportRootRender.foregroundPixels).toBeGreaterThan(500);
      expect(teleportRootRender.foregroundPixels).toBeLessThan(totalPixels);

      // Phase 1: Enter City (close to bridges 0 & 1) driven 100% by REAL GPU multi-view requests!
      const enterStats = await runLeg('enter', [12, 8, 12], [18, 22, 16], 18, true);
      expect(enterStats.stepsToMeet).toBeGreaterThan(0);
      // Verify real GPU request emission AND cross-view/cross-group deduplication!
      expect(peakGpuRequestsEmitted).toBeGreaterThan(0);
      expect(peakGpuRequestsEmitted).toBeGreaterThan(peakGpuRequestsDeduped);

      const enterGbuf = await renderRealDawnFrame([12, 10, 18], [12, 0, 0], false, enterBg);
      const enterVb = await renderRealDawnFrame([12, 10, 18], [12, 0, 0], true, enterBg);
      expect(enterVb.emittedTris).toBeGreaterThan(enterRootRender.emittedTris);
      expect(enterVb.foregroundPixels).toBeGreaterThan(500);
      expect(enterVb.foregroundPixels).toBeLessThan(totalPixels);
      expect(diffRgbaMae(enterGbuf.pixels, enterVb.pixels)).toBeLessThan(3.0);
      const enterRootVsDetailedMae = diffRgbaMae(enterRootRender.pixels, enterVb.pixels);

      // Phase 2: Leave (far away -> coarse root satisfies error, 0 GPU requests!)
      const leaveStats = await runLeg('leave', [12, 260, 480], [50, 300, 500], 4, false);
      expect(leaveStats.stepsToMeet).toBeGreaterThan(0);

      // Phase 3: Return to bridges 0 & 1
      const returnStats = await runLeg('return', [12, 8, 12], [18, 22, 16], 12, true);
      expect(returnStats.stepsToMeet).toBeGreaterThan(0);

      // Phase 4: Teleport instantaneously to distant bridges 6 & 7 (x ~ 452) ->
      // MUST LRU-evict bridges 0 & 1, stream BOTH 6 & 7 within budget, and CONVERGE (`stepsToMeet > 0`)!
      const teleportStats = await runLeg('teleport', [452, 8, 12], [458, 22, 16], 20, true);
      expect(teleportStats.stepsToMeet).toBeGreaterThan(0);

      const teleportGbuf = await renderRealDawnFrame([452, 10, 18], [452, 0, 0], false, teleportBg);
      const teleportVb = await renderRealDawnFrame([452, 10, 18], [452, 0, 0], true, teleportBg);
      expect(teleportVb.emittedTris).toBeGreaterThan(teleportRootRender.emittedTris);
      expect(teleportVb.foregroundPixels).toBeGreaterThan(500);
      expect(teleportVb.foregroundPixels).toBeLessThan(totalPixels);
      expect(diffRgbaMae(teleportGbuf.pixels, teleportVb.pixels)).toBeLessThan(3.0);
      const teleportRootVsDetailedMae = diffRgbaMae(teleportRootRender.pixels, teleportVb.pixels);

      const summary = scheduler.getSummary();
      const finalBudget = scheduler.captureBudgetSnapshot();

      expect(summary.budgetViolationFrames).toBe(0);
      expect(summary.peakGpuTotalBytes).toBeLessThanOrEqual(tightGpuBudgetBytes);
      expect(summary.totalEvictions).toBeGreaterThanOrEqual(6); // Over-budget teleport forced real LRU eviction of 0 & 1!
      expect(publisher.getActiveSnapshot('city.bridge.6')?.activeDetailPages.length).toBe(3);
      expect(publisher.getActiveSnapshot('city.bridge.7')?.activeDetailPages.length).toBe(3);
      expect(
        (publisher.getActiveSnapshot('city.bridge.0')?.activeDetailPages.length ?? 0) +
          (publisher.getActiveSnapshot('city.bridge.1')?.activeDetailPages.length ?? 0),
      ).toBe(0); // Old region evicted cleanly!

      // Also verify extreme pressure budget (fits only 1 close asset's detail) stays within budget
      // cleanly with graceful coarse fallback on the second asset (0 violations, 0 crashes)!
      const extremePressureBudget = sumAllRootAndDirBytes + Math.ceil(maxPairDetailBytes * 2.7);
      const pressMgr = new ClusterLodStreamingResidencyManager({
        rootBudgetBytes: extremePressureBudget,
        physicalSlotCount: 6,
      });
      const pressPub = new ClusterLodStreamingScenePublisher(
        {
          ensureMesh: () => ({ ok: true as const, value: {} }),
          registerMeshClusterLod: () => ({ ok: true as const }),
          removeMesh: () => {},
        },
        { onSubmittedWorkDone: async () => {} },
        pressMgr,
      );
      const pressSched = new ClusterLodStreamingScheduler(
        pressMgr,
        pressPub,
        {
          async fetchPageBytes(assetKey, _gen, entry: ClusterLodDetailPageDirectoryEntry) {
            const path = pagesPathByAsset.get(assetKey);
            if (path === undefined) throw new Error(`unknown asset ${assetKey}`);
            return readByteRangeAsync(path, entry.byteOffset, entry.byteLength);
          },
        },
        {
          decodePage(bytes) {
            const res = decodeClusterLodDetailPage(bytes);
            return res.ok ? res.value : undefined;
          },
        },
        {
          gpuBudgetBytes: extremePressureBudget,
          maxConcurrentFetches: 3,
          maxFetchesPerFrame: 3,
          maxDecodesPerFrame: 3,
          maxUploadBytesPerFrame: 512 * 1024,
        },
      );
      for (const p of diskPackages) pressSched.admitRootPack(p.spec.key, p.rootPack).unwrap();
      let pressFinalUnsatisfied = 0;
      for (let f = 1; f <= 12; f++) {
        const rep = pressSched.stepFrame({
          frameId: f,
          views: [
            {
              viewId: 'main',
              position: [452, 8, 12],
              lodScale,
              targetPixelsPerEdge: 1.5,
              weight: 1.0,
            },
          ],
          instances: diskPackages.map((p) => ({
            assetKey: p.spec.key,
            worldCenter: [p.spec.x, 0, p.spec.z] as readonly [number, number, number],
            maxScale: 1,
          })),
        });
        expect(rep.budget.withinGpuBudget).toBe(true);
        pressFinalUnsatisfied = rep.unsatisfiedGroups;
        await pressSched.drainInFlightAsyncWork();
        pressSched.onFrameCompleted(f);
      }
      const extremePressureSummary = {
        budgetBytes: extremePressureBudget,
        peakGpuTotalBytes: pressSched.getSummary().peakGpuTotalBytes,
        budgetViolationFrames: pressSched.getSummary().budgetViolationFrames,
        finalUnsatisfiedGroups: pressFinalUnsatisfied,
        activeBridge6Pages:
          pressPub.getActiveSnapshot('city.bridge.6')?.activeDetailPages.length ?? 0,
        activeBridge7Pages:
          pressPub.getActiveSnapshot('city.bridge.7')?.activeDetailPages.length ?? 0,
      };
      expect(extremePressureSummary.budgetViolationFrames).toBe(0);
      expect(
        extremePressureSummary.activeBridge6Pages + extremePressureSummary.activeBridge7Pages,
      ).toBeGreaterThan(0);

      const reportDir = process.env.CLUSTER_LOD_2B_REPORT_DIR;
      if (reportDir) {
        writeFileSync(
          join(reportDir, 't07-streaming-budget-evidence.json'),
          `${JSON.stringify(
            {
              assetCount: diskPackages.length,
              sumAllFullGeomBytes,
              sumAllRootAndDirBytes,
              tightGpuBudgetBytes,
              budgetToFullGeomRatioPct: Number(
                ((tightGpuBudgetBytes / sumAllFullGeomBytes) * 100).toFixed(2),
              ),
              rootReadyMs,
              gpuRequestVerification: {
                peakGpuRequestsEmitted,
                peakGpuRequestsDeduped,
                dedupReductionRatio:
                  peakGpuRequestsEmitted > 0
                    ? Number((1 - peakGpuRequestsDeduped / peakGpuRequestsEmitted).toFixed(3))
                    : 0,
                cpuViewsFallbackDisabled: true,
              },
              legs: {
                enter: enterStats,
                leave: leaveStats,
                return: returnStats,
                teleport: teleportStats,
              },
              renderedPresentation: {
                totalPixels,
                enterRootOnlyTris: enterRootRender.emittedTris,
                enterRootForegroundPixels: enterRootRender.foregroundPixels,
                enterDetailedVbTris: enterVb.emittedTris,
                enterDetailedGbufTris: enterGbuf.emittedTris,
                enterForegroundPixels: enterVb.foregroundPixels,
                enterGbufVsVbMae: Number(diffRgbaMae(enterGbuf.pixels, enterVb.pixels).toFixed(4)),
                enterRootVsDetailedMae: Number(enterRootVsDetailedMae.toFixed(4)),
                teleportRootOnlyTris: teleportRootRender.emittedTris,
                teleportRootForegroundPixels: teleportRootRender.foregroundPixels,
                teleportDetailedVbTris: teleportVb.emittedTris,
                teleportDetailedGbufTris: teleportGbuf.emittedTris,
                teleportForegroundPixels: teleportVb.foregroundPixels,
                teleportGbufVsVbMae: Number(
                  diffRgbaMae(teleportGbuf.pixels, teleportVb.pixels).toFixed(4),
                ),
                teleportRootVsDetailedMae: Number(teleportRootVsDetailedMae.toFixed(4)),
              },
              extremePressureControl: extremePressureSummary,
              summary,
              finalBudget,
              timeline,
            },
            null,
            2,
          )}\n`,
        );
      }
    } finally {
      renderer.dispose();
      kernel.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 90_000);

  it('T07-B: benchmarks uncompressed vs quantized-pos vs quantized-pos-oct-normal with 0.0 cross-page seam cracks, hard edges, mirrored UVs, multi-material, and directional shadows on Dawn GPU', async () => {
    let liveDevice: GPUDevice | undefined;
    const kernel = await createOwnedHeadlessKernel({
      deviceCreated(dev: GPUDevice) {
        liveDevice = dev;
      },
    });
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      if (liveDevice === undefined) throw new Error('missing Dawn GPUDevice');
      const device = liveDevice;

      const stressAsset = buildSeamHardEdgeMirroredUvAsset();
      const bridgeBuilt = buildClusterLod(
        createCurvedIrregularBridgeMesh({
          length: 60,
          width: 8,
          spanSegments: 48,
          crossSegments: 8,
        }),
        { sourceKey: 't07-compress-bridge', targetClusterTriangles: 48, maxClusterTriangles: 64 },
      ).unwrap();

      // Ground plane shadow receiver (material 2) so directional shadows cast by the compressed mesh are verified
      const groundVerts = new Float32Array([
        -20, 0, -20, 0, 1, 0, 0, 0, 1, 0, 0, 1, 20, 0, -20, 0, 1, 0, 1, 0, 1, 0, 0, 1, -20, 0, 20,
        0, 1, 0, 0, 1, 1, 0, 0, 1, 20, 0, 20, 0, 1, 0, 1, 1, 1, 0, 0, 1,
      ]);
      renderer
        .ensureMesh({
          key: 't07.ground',
          vertices: groundVerts,
          indices: new Uint32Array([0, 2, 1, 1, 2, 3]),
          boundsMin: [-20, -0.05, -20],
          boundsMax: [20, 0.05, 20],
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 't07.mat.metal',
          shadingModel: 'standard',
          doubleSided: true,
          baseColor: [0.85, 0.72, 0.58, 1],
          roughness: 0.35,
          metallic: 0.45,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 't07.mat.ground',
          shadingModel: 'standard',
          doubleSided: true,
          baseColor: [0.45, 0.48, 0.52, 1],
          roughness: 0.85,
          metallic: 0.0,
        })
        .unwrap();

      const W = 256;
      const H = 160;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const vp = new Float32Array(16);
      const eye: [number, number, number] = [3.5, 6.2, 11.5];
      kernelMat4LookAt(view, eye, [0, 1.0, 0], [0, 1, 0]);
      kernelMat4Perspective(proj, (48 * Math.PI) / 180, W / H, 0.25, 100);
      kernelMat4Multiply(vp, proj, view);
      const identity = makeTranslationMatrix(0, 0, 0);

      const modes: readonly ClusterLodPageCompressionMode[] = [
        'uncompressed',
        'quantized-pos',
        'quantized-pos-oct-normal',
      ];
      let refPixels: Uint8Array | undefined;
      let ticket = 1;
      const modeResults: Record<string, unknown>[] = [];

      for (const mode of modes) {
        // Evaluate on stress asset (cross-page seam + hard edge + mirrored UV + multi-material + shadows)
        const stressPkg = buildClusterLodStreamingPackage(stressAsset, {
          generation: 1,
          targetDetailPages: 3,
          compressionMode: mode,
        });
        const decStressPages = stressPkg.detailPageBlobs.map((b) =>
          decodeClusterLodDetailPage(b).unwrap(),
        );
        const stressVerify = verifyClusterLodStreamingCompression(
          stressAsset,
          stressPkg.rootPack,
          decStressPages,
          stressPkg.detailPageBlobs,
          mode,
          stressPkg.gridStep,
        );
        expect(stressVerify.crossPageSeamPairCount).toBeGreaterThan(0);
        expect(stressVerify.crossPageSeamMaxCrack).toBe(0);
        expect(stressVerify.tangentSignMismatches).toBe(0);
        expect(stressVerify.maxUvError).toBeLessThan(1e-6);
        expect(stressVerify.maxNormalAngleDeg).toBeLessThan(0.05);

        // Publish & render decoded stress asset + shadow-receiving ground on real Dawn GPU
        const resMgr = new ClusterLodStreamingResidencyManager({
          rootBudgetBytes: 4 * 1024 * 1024,
          physicalSlotCount: 4,
        });
        const pub = new ClusterLodStreamingScenePublisher(
          renderer,
          { onSubmittedWorkDone: () => device.queue.onSubmittedWorkDone() },
          resMgr,
        );
        pub.beginFrame(1);
        pub.admitAndPublishRootPack(`stress.${mode}`, stressPkg.rootPack).unwrap();
        for (const p of decStressPages) {
          resMgr.markPageFetching(`stress.${mode}`, 1, p.pageId);
          const sub = pub.submitDecodedPageWithGpuFence(`stress.${mode}`, p);
          expect(await sub.visiblePromise).toBe(true);
        }
        pub.publishPending().unwrap();
        const meshKey = pub.resolveMeshKey(`stress.${mode}`);
        if (meshKey === undefined) throw new Error('missing stress meshKey');
        const t = ticket++;
        renderer
          .renderFrame({
            width: W,
            height: H,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: false,
            clusterLod: { enabled: true, targetPixelsPerEdge: 0.25 },
            camera: {
              view,
              proj,
              viewProj: vp,
              near: 0.25,
              far: 100,
              position: eye,
              clearColor: [0.04, 0.05, 0.08, 1],
            },
            lights: [
              {
                kind: 'directional',
                direction: [-0.45, -0.82, -0.35],
                color: [1, 0.96, 0.9],
                intensity: 2.8,
                castShadow: true,
              },
            ],
            objects: [
              { entityId: 901, meshKey, materialKey: 't07.mat.metal', worldMatrix: identity },
              {
                entityId: 902,
                meshKey: 't07.ground',
                materialKey: 't07.mat.ground',
                worldMatrix: identity,
              },
            ],
            readbackTicketId: t,
          })
          .unwrap();
        const img = (await renderer.readbackTicket(t)).unwrap();
        await device.queue.onSubmittedWorkDone();
        const px = new Uint8Array(img.pixels);
        if (refPixels === undefined) refPixels = px;
        const visualMaeVsUncompressed = diffRgbaMae(refPixels, px);
        expect(visualMaeVsUncompressed).toBeLessThan(1.0);

        // Benchmark real cooked bridge decode & GPU upload cost
        const bridgePkg = buildClusterLodStreamingPackage(bridgeBuilt.asset, {
          generation: 1,
          targetDetailPages: 4,
          compressionMode: mode,
        });
        const decT0 = performance.now();
        const decBridgePages = bridgePkg.detailPageBlobs.map((b) =>
          decodeClusterLodDetailPage(b).unwrap(),
        );
        const bridgeDecodeMs = Number((performance.now() - decT0).toFixed(3));
        const bridgeVerify = verifyClusterLodStreamingCompression(
          bridgeBuilt.asset,
          bridgePkg.rootPack,
          decBridgePages,
          bridgePkg.detailPageBlobs,
          mode,
          bridgePkg.gridStep,
        );
        expect(bridgeVerify.crossPageSeamMaxCrack).toBe(0);
        expect(bridgeVerify.tangentSignMismatches).toBe(0);

        const upT0 = performance.now();
        for (const p of decBridgePages) {
          const vb = device.createBuffer({
            size: Math.max(16, (p.vertexBytes.byteLength + 3) & ~3),
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE,
          });
          device.queue.writeBuffer(
            vb,
            0,
            p.vertexBytes.buffer,
            p.vertexBytes.byteOffset,
            p.vertexBytes.byteLength,
          );
          vb.destroy();
        }
        await device.queue.onSubmittedWorkDone();
        const bridgeUploadMs = Number((performance.now() - upT0).toFixed(3));

        modeResults.push({
          mode,
          stressAsset: {
            ...stressVerify,
            visualMaeVsUncompressed: Number(visualMaeVsUncompressed.toFixed(4)),
          },
          cookedBridge: {
            ...bridgeVerify,
            decodeMs: bridgeDecodeMs,
            gpuUploadMs: bridgeUploadMs,
          },
        });
      }

      const reportDir = process.env.CLUSTER_LOD_2B_REPORT_DIR;
      if (reportDir) {
        writeFileSync(
          join(reportDir, 't07-compression-comparison.json'),
          `${JSON.stringify({ modes: modeResults }, null, 2)}\n`,
        );
      }
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('VG07-2B-GRID & VG07-2B-LIMIT regressions: enforces i32/u16/non-finite grid safety (+/- large offsets, whole-asset fallback), strict root budget, hard upload cap, mismatched-page retry, and bounded queues', async () => {
    // 1. VG07-2B-GRID: positive & negative large offsets => exact 0.0 crack between root & detail
    for (const x of [0, 3e6, -3e6, 1e8, -1e8]) {
      const data = new Float32Array([
        x,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        1,
        0,
        0,
        1,
        x + 16,
        0,
        0,
        0,
        1,
        0,
        1,
        0,
        1,
        0,
        0,
        1,
      ]);
      const vertexBytes = new Uint8Array(data.buffer);
      const { gridStep } = computeAssetPositionGrid([x, 0, 0], [x + 16, 0, 0]);
      const { bytes } = encodeCompressedDetailPageBinary({
        generation: 1,
        pageId: 0,
        vertexStrideBytes: 48,
        vertexCount: 2,
        vertexBytes,
        indices: new Uint32Array([0, 1, 0]),
        clusters: [{ clusterId: 0, localFirstIndex: 0, indexCount: 3 }],
        mode: 'quantized-pos-oct-normal',
        gridStep,
      });
      const rootF32 = new Float32Array(
        snapVertexBufferToAssetGrid(vertexBytes, 2, 48, gridStep).buffer,
      );
      const dec = decodeCompressedDetailPageBinary(bytes);
      if (dec === undefined) throw new Error('expected compressed detail page to decode');
      const detailF32 = new Float32Array(dec.vertexBytes.buffer);
      expect(Math.abs((rootF32[0] ?? 0) - (detailF32[0] ?? 0))).toBe(0);
      expect(Math.abs((rootF32[12] ?? 0) - (detailF32[12] ?? 0))).toBe(0);
    }

    // 2. Non-finite bounds, extreme shift, i32 overflow, and u16 span overflow throw explicit RangeError
    expect(() => computeAssetPositionGrid([Number.NaN, 0, 0], [1, 1, 1])).toThrow(RangeError);
    expect(() => computeAssetPositionGrid([0, 0, 0], [1e20, 0, 0])).toThrow(RangeError);
    expect(() => computeAssetPositionGrid([0, 0, 0], [16, 0, 0], Number.POSITIVE_INFINITY)).toThrow(
      RangeError,
    );
    // Extreme finite shifts terminate cleanly (no infinite loop!)
    expect(computeAssetPositionGrid([0, 0, 0], [16, 0, 0], -1000).gridStep).toBeGreaterThan(0);
    expect(computeAssetPositionGrid([0, 0, 0], [16, 0, 0], 1000).gridStep).toBeGreaterThan(0);

    // Direct encode with too-fine gridStep that overflows i32 or u16 throws RangeError
    const bigOffsetData = new Float32Array([
      3e6,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      0,
      0,
      1,
      3e6 + 16,
      0,
      0,
      0,
      1,
      0,
      1,
      0,
      1,
      0,
      0,
      1,
    ]);
    expect(() =>
      encodeCompressedDetailPageBinary({
        generation: 1,
        pageId: 0,
        vertexStrideBytes: 48,
        vertexCount: 2,
        vertexBytes: new Uint8Array(bigOffsetData.buffer),
        indices: new Uint32Array([0, 1, 0]),
        clusters: [{ clusterId: 0, localFirstIndex: 0, indexCount: 3 }],
        mode: 'quantized-pos',
        gridStep: 2 ** -10, // 3e6 * 1024 overflows signed i32!
      }),
    ).toThrow(RangeError);

    const wideSpanData = new Float32Array([
      0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 200, 0, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1,
    ]);
    expect(() =>
      encodeCompressedDetailPageBinary({
        generation: 1,
        pageId: 0,
        vertexStrideBytes: 48,
        vertexCount: 2,
        vertexBytes: new Uint8Array(wideSpanData.buffer),
        indices: new Uint32Array([0, 1, 0]),
        clusters: [{ clusterId: 0, localFirstIndex: 0, indexCount: 3 }],
        mode: 'quantized-pos',
        gridStep: 2 ** -10, // 200 * 1024 = 204800 > u16 max 65535!
      }),
    ).toThrow(RangeError);

    // 3. Whole-asset fallback to 'uncompressed' when bounds exceed quantization capacity
    const stressAsset = buildSeamHardEdgeMirroredUvAsset();
    const unquantizableAsset: ClusterLodAsset = {
      ...stressAsset,
      header: {
        ...stressAsset.header,
        boundsMax: [1e20, 2, 2.5],
      },
    };
    const fallbackPkg = buildClusterLodStreamingPackage(unquantizableAsset, {
      generation: 1,
      targetDetailPages: 3,
      compressionMode: 'quantized-pos-oct-normal',
    });
    expect(fallbackPkg.compressionMode).toBe('uncompressed');
    expect(fallbackPkg.gridStep).toBe(0);

    // 4. VG07-2B-LIMIT: root budget rejection, hard per-frame upload cap, and mismatched-page recovery
    const bridge = buildClusterLod(
      createCurvedIrregularBridgeMesh({ spanSegments: 40, crossSegments: 6 }),
      { sourceKey: 'qa.limit', targetClusterTriangles: 48, maxClusterTriangles: 64 },
    ).unwrap().asset;
    const pkg = buildClusterLodStreamingPackage(bridge, { generation: 7, targetDetailPages: 3 });
    const root = decodeClusterLodRootPack(pkg.rootPackBytes).unwrap();

    const makeMockHarness = (budget: number, uploadCap: number, misdeliverOnce: boolean) => {
      let transferred = 0;
      let peakTransfer = 0;
      let fetchCalls = 0;
      const mgr = new ClusterLodStreamingResidencyManager({
        rootBudgetBytes: 8 * 1024 * 1024,
        physicalSlotCount: 5,
      });
      const pub = new ClusterLodStreamingScenePublisher(
        {
          ensureMesh: () => ({ ok: true as const, value: {} }),
          registerMeshClusterLod: () => ({ ok: true as const }),
          removeMesh: () => {},
        },
        {
          submitPageTransfer(p) {
            transferred += p.vertexBytes.byteLength + p.indices.byteLength;
            return undefined;
          },
          onSubmittedWorkDone: async () => {},
        },
        mgr,
      );
      const sched = new ClusterLodStreamingScheduler(
        mgr,
        pub,
        {
          async fetchPageBytes(_k, _g, entry) {
            const idx =
              misdeliverOnce && fetchCalls++ === 0 ? (entry.pageId + 1) % 3 : entry.pageId;
            return pkg.detailPageBlobs[idx] as Uint8Array;
          },
        },
        {
          decodePage(bytes) {
            const r = decodeClusterLodDetailPage(bytes);
            return r.ok ? r.value : undefined;
          },
        },
        {
          gpuBudgetBytes: budget,
          maxUploadBytesPerFrame: uploadCap,
          maxQueuedDownloads: 2,
          maxQueuedDecodes: 2,
          maxTrackedHistoryEntries: 64,
        },
      );
      return {
        mgr,
        sched,
        resetTransferred() {
          transferred = 0;
        },
        recordPeak() {
          if (transferred > peakTransfer) peakTransfer = transferred;
        },
        getPeakTransfer: () => peakTransfer,
      };
    };

    // 4a. Too-small GPU budget rejects root pack
    const hSmall = makeMockHarness(4096, 1024 * 1024, false);
    const admSmall = hSmall.sched.admitRootPack('a', root);
    expect(admSmall.ok).toBe(false);
    expect(hSmall.sched.captureBudgetSnapshot().gpuLedger.totalAccountedGpuBytes).toBe(0);

    // 4b. Hard per-frame upload cap (4096 B) never uploads oversized page
    const hCap = makeMockHarness(8 * 1024 * 1024, 4096, false);
    expect(hCap.sched.admitRootPack('a', root).ok).toBe(true);
    for (let f = 1; f <= 6; f++) {
      hCap.resetTransferred();
      hCap.sched.stepFrame({
        frameId: f,
        views: [{ viewId: 'v', position: [0, 0, 0], lodScale: 1e5, targetPixelsPerEdge: 0.01 }],
        instances: [{ assetKey: 'a', worldCenter: [0, 0, 0], maxScale: 1 }],
      });
      hCap.recordPeak();
      await hCap.sched.drainInFlightAsyncWork();
      hCap.sched.onFrameCompleted(f);
    }
    expect(hCap.getPeakTransfer()).toBe(0);
    expect(hCap.sched.getSummary().oversizedUploadRejections).toBeGreaterThan(0);

    // 4c. Mismatched-page delivery recovers automatically & converges to all 3 pages resident
    const hMis = makeMockHarness(8 * 1024 * 1024, 1024 * 1024, true);
    expect(hMis.sched.admitRootPack('a', root).ok).toBe(true);
    let lastMet = false;
    for (let f = 1; f <= 12; f++) {
      const rep = hMis.sched.stepFrame({
        frameId: f,
        views: [{ viewId: 'v', position: [0, 0, 0], lodScale: 1e5, targetPixelsPerEdge: 0.01 }],
        instances: [{ assetKey: 'a', worldCenter: [0, 0, 0], maxScale: 1 }],
      });
      lastMet = rep.targetErrorMet;
      await hMis.sched.drainInFlightAsyncWork();
      hMis.sched.onFrameCompleted(f);
    }
    expect(lastMet).toBe(true);
    expect(hMis.sched.getSummary().mismatchedPageRejections).toBeGreaterThanOrEqual(1);
    expect([0, 1, 2].map((p) => hMis.mgr.getPageState('a', p))).toEqual([
      'resident',
      'resident',
      'resident',
    ]);

    // 5. VG07-2B-PUBLISH: failed root swap preserves old gen in BOTH residency & publisher (old gen upload continues)
    //    AND GPU-request-only stepFrame reports targetErrorMet === false while fetching!
    {
      let failReg = false;
      const mgr = new ClusterLodStreamingResidencyManager({
        rootBudgetBytes: 8 * 1024 * 1024,
        physicalSlotCount: 5,
      });
      const pub = new ClusterLodStreamingScenePublisher(
        {
          ensureMesh: () => ({ ok: true as const, value: {} }),
          registerMeshClusterLod: () =>
            failReg
              ? { ok: false as const, reason: 'simulated-reg-fail', detail: 'injected failure' }
              : { ok: true as const },
          removeMesh: () => {},
        },
        { onSubmittedWorkDone: async () => {} },
        mgr,
      );
      const sched = new ClusterLodStreamingScheduler(
        mgr,
        pub,
        {
          async fetchPageBytes(_k, _g, entry) {
            return pkg.detailPageBlobs[entry.pageId] as Uint8Array;
          },
        },
        {
          decodePage(bytes) {
            const r = decodeClusterLodDetailPage(bytes);
            return r.ok ? r.value : undefined;
          },
        },
        { gpuBudgetBytes: 8 * 1024 * 1024, maxUploadBytesPerFrame: 1024 * 1024 },
      );

      expect(sched.admitRootPack('a', root).ok).toBe(true);
      const rep1 = sched.stepFrame({
        frameId: 1,
        views: [],
        instances: [],
        gpuRequests: [{ assetKey: 'a', generation: 7, pageId: 1, priority: 1 }],
      });
      expect(rep1.demandedPages).toBe(1);
      expect(rep1.unsatisfiedGroups).toBe(0);
      expect(rep1.maxUnsatisfiedErrorPx).toBe(0);
      expect(rep1.unsatisfiedGpuRequestedPages).toBe(1);
      expect(rep1.targetErrorMet).toBe(false); // Page 1 is still fetching, NOT yet resident!
      await sched.drainInFlightAsyncWork();

      // Inject registration failure during gen 7 -> gen 8 root swap
      failReg = true;
      const failSwap = sched.admitRootPack('a', { ...root, generation: 8 });
      expect(failSwap.ok).toBe(false);
      // BOTH residency manager AND publisher stay atomically at generation 7!
      expect(mgr.getPublishedSnapshot('a')?.assetGeneration).toBe(7);
      expect(pub.getActiveSnapshot('a')?.assetGeneration).toBe(7);

      // Next tick with gen 7 GPU request continues uploading cleanly!
      failReg = false;
      const rep2 = sched.stepFrame({
        frameId: 2,
        views: [],
        instances: [],
        gpuRequests: [{ assetKey: 'a', generation: 7, pageId: 1, priority: 1 }],
      });
      expect(rep2.submittedUploads).toBe(1);
      await sched.drainInFlightAsyncWork();
      expect(mgr.getPageState('a', 1)).toBe('resident');
    }
  });
});
