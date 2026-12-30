// Stage 2A (T06) real-GPU Dawn + real disk byte-range I/O streaming residency acceptance:
// - Reusable engine consumer `ClusterLodStreamingScenePublisher` (generation-versioned mesh keys,
//   failure-preserves-old rollback, real GPU `onSubmittedWorkDone` upload fence, deferred retirement);
// - Explicit 3-page single-group T06 topology (`groupRequiredPages[0] === [0, 1, 2]`) where:
//   * Startup loads ONLY binary Root Pack `R` (`FXCR`), never touching detail pages (`FXCP`);
//   * Out-of-order arrivals B(1) -> A(0) -> C(2) fail x2 -> C decoded -> C uploaded-pending-fence ->
//     real GPU `onSubmittedWorkDone` -> C resident -> atomic publish switching R -> {A, B, C};
//   * Real GPU top-down additive 1-hit coverage check proves ZERO holes & ZERO double-coverage;
//   * Real GPU GBuffer vs Visibility Buffer pixel parity verified on BOTH R and fine {A, B, C};
//   * Eviction of B reverts to R while pinning physical slot & retired GPU mesh until in-flight frame finishes;
//   * Asset generation swap rejects late-arriving stale-generation page C;
//   * Device-loss recover() restores Root Pack R first;
//   * Corrupt & over-budget Root Pack rejected with substitute activation;
//   * Disabled Cluster LOD pays zero overhead.

import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClusterLodStreamingResidencyManager } from '@forgeax/engine-shader/feature-cluster-lod';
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
  buildClusterLodStreamingPackage,
  type ClusterLodDetailPageDirectoryEntry,
  decodeClusterLodDetailPage,
  decodeClusterLodRootPack,
} from '../../../pack/src/cluster-lod-streaming-pack.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  ClusterLodStreamingScenePublisher,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function readByteRangeFromFile(filePath: string, offset: number, length: number): Uint8Array {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buf, 0, length, offset);
    if (bytesRead !== length) {
      throw new Error(`Short read: expected ${length}, got ${bytesRead}`);
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } finally {
    closeSync(fd);
  }
}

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

/**
 * Builds a watertight 2-level bridge deck asset whose single root group `g0` consumes
 * 3 adjacent fine clusters (A, B, C) placed into 3 distinct detail pages `{0, 1, 2}`
 * and produces 1 coarse root cluster `R` covering the exact same `[-12, +12] x [-4, +4]` deck.
 */
function buildThreePageSingleGroupDeckAsset(): ClusterLodAsset {
  const verts: number[] = [];
  const pushV = (x: number, y: number, z: number): number => {
    const idx = verts.length / 12;
    // Standard 48-byte vertex: pos(3), norm(3), uv(2), tangent(4)
    verts.push(x, y, z, 0, 1, 0, (x + 12) / 24, (z + 4) / 8, 1, 0, 0, 1);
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

  // 3 fine clusters: A [-12,-4], B [-4,+4], C [+4,+12], each subdivided into 4x2 = 16 triangles
  const xs = [-12, -4, 4, 12];
  for (let seg = 0; seg < 3; seg++) {
    const x0 = xs[seg] as number;
    const x1 = xs[seg + 1] as number;
    const first = indices.length;
    const cols = 4;
    const rows = 2;
    const grid: number[][] = [];
    for (let r = 0; r <= rows; r++) {
      const row: number[] = [];
      const z = -4 + (8 * r) / rows;
      for (let c = 0; c <= cols; c++) {
        const x = x0 + ((x1 - x0) * c) / cols;
        row.push(pushV(x, 0, z));
      }
      grid.push(row);
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const v00 = (grid[r] as number[])[c] as number;
        const v10 = (grid[r] as number[])[c + 1] as number;
        const v01 = (grid[r + 1] as number[])[c] as number;
        const v11 = (grid[r + 1] as number[])[c + 1] as number;
        indices.push(v00, v01, v10, v10, v01, v11);
        fallbackIndices.push(v00, v01, v10, v10, v01, v11);
      }
    }
    clusters.push({
      producer: 0,
      consumer: 1, // group 0
      firstIndex: first,
      indexCount: indices.length - first,
      bounds: [(x0 + x1) * 0.5, 0, 0, 5.7],
    });
  }

  // Coarse root cluster R: 2 triangles covering exact same [-12,+12] x [-4,+4] deck
  const rFirst = indices.length;
  const r00 = pushV(-12, 0, -4);
  const r10 = pushV(12, 0, -4);
  const r01 = pushV(-12, 0, 4);
  const r11 = pushV(12, 0, 4);
  indices.push(r00, r01, r10, r10, r01, r11);
  clusters.push({
    producer: 1, // produced by group 0
    consumer: 2, // beyondRoot
    firstIndex: rFirst,
    indexCount: 6,
    bounds: [0, 0, 0, 12.7],
  });

  const vertF32 = new Float32Array(verts);
  const encoded = encodeClusterLodBin({
    vertexStrideBytes: 48,
    vertexCount: verts.length / 12,
    sourceGeometryDigest: 't06-three-page-deck-src',
    builderConfigDigest: 't06-three-page-deck-cfg',
    boundsMin: [-12, -0.1, -4],
    boundsMax: [12, 0.1, 4],
    boundsSphere: [0, 0, 0, 12.7],
    groups: [
      {
        sphere: [0, 0, 0, 12.7],
        error: 2.0,
        inputFirst: 0,
        inputCount: 3,
        flags: packClusterLodGroupFlags(0, 0),
      },
    ],
    levels: [{ firstGroup: 0, groupCount: 1 }],
    clusters,
    inputs: new Uint32Array([0, 1, 2]),
    vertexBytes: new Uint8Array(vertF32.buffer),
    indices: new Uint32Array(indices),
    fallbackIndices: new Uint32Array(fallbackIndices),
  }).unwrap();
  return decodeClusterLodBin(encoded).unwrap();
}

/**
 * Renders a real Dawn GPU top-down additive 1-hit coverage pass (`blend: add`, each triangle adds
 * 1/255 to R) over the exact deck bounds to prove ZERO holes and ZERO overlapping double-coverage.
 */
async function measureGpuTopDownCoverage(
  device: GPUDevice,
  vertexBytes: Uint8Array,
  indices: Uint32Array,
): Promise<{
  readonly singleHitPixels: number;
  readonly overlapPixels: number;
  readonly interiorHolePixels: number;
}> {
  const W = 128;
  const H = 64;
  const wgsl = /* wgsl */ `
struct VsIn { @location(0) pos: vec3<f32> }
@vertex fn vs_main(in: VsIn) -> @builtin(position) vec4<f32> {
  // Exact ortho projection mapping x in [-13, 13], z in [-5, 5] into NDC [-1, 1]
  return vec4<f32>(in.pos.x / 13.0, in.pos.z / 5.0, 0.5, 1.0);
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(1.0 / 255.0, 0.0, 0.0, 1.0);
}
`;
  const mod = device.createShaderModule({ code: wgsl });
  const pipe = device.createRenderPipeline({
    layout: 'auto',
    vertex: {
      module: mod,
      entryPoint: 'vs_main',
      buffers: [
        {
          arrayStride: 48,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
        },
      ],
    },
    fragment: {
      module: mod,
      entryPoint: 'fs_main',
      targets: [
        {
          format: 'rgba8unorm',
          blend: {
            color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
            alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
          },
        },
      ],
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
  });
  const vb = device.createBuffer({
    size: Math.max(16, (vertexBytes.byteLength + 3) & ~3),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const ib = device.createBuffer({
    size: Math.max(16, (indices.byteLength + 3) & ~3),
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(
    vb,
    0,
    vertexBytes.buffer,
    vertexBytes.byteOffset,
    vertexBytes.byteLength,
  );
  device.queue.writeBuffer(ib, 0, indices.buffer, indices.byteOffset, indices.byteLength);
  const tex = device.createTexture({
    size: [W, H, 1],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const bpr = Math.ceil((W * 4) / 256) * 256;
  const stage = device.createBuffer({
    size: bpr * H,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  const rp = enc.beginRenderPass({
    colorAttachments: [
      {
        view: tex.createView(),
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
  });
  rp.setPipeline(pipe);
  rp.setVertexBuffer(0, vb);
  rp.setIndexBuffer(ib, 'uint32');
  rp.drawIndexed(indices.length, 1, 0, 0, 0);
  rp.end();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: stage, bytesPerRow: bpr }, [W, H, 1]);
  device.queue.submit([enc.finish()]);
  await stage.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(stage.getMappedRange());
  let singleHitPixels = 0;
  let overlapPixels = 0;
  let interiorHolePixels = 0;
  for (let y = 0; y < H; y++) {
    const zWorld = (((y + 0.5) / H) * 2 - 1) * 5.0;
    for (let x = 0; x < W; x++) {
      const xWorld = (((x + 0.5) / W) * 2 - 1) * 13.0;
      const hits = mapped[y * bpr + x * 4] ?? 0;
      if (hits === 1) singleHitPixels++;
      else if (hits >= 2) overlapPixels++;
      // Strictly interior deck region [-11.4, +11.4] x [-3.6, +3.6] MUST have hits === 1 (zero holes!)
      if (Math.abs(xWorld) < 11.4 && Math.abs(zWorld) < 3.6 && hits === 0) {
        interiorHolePixels++;
      }
    }
  }
  stage.unmap();
  stage.destroy();
  tex.destroy();
  vb.destroy();
  ib.destroy();
  return { singleHitPixels, overlapPixels, interiorHolePixels };
}

/**
 * Renders a real Dawn GPU depth pass from the perspective camera (`depth32float` attachment +
 * hardware depth test, writing `in.pos.z` to `r32float` color attachment) so Root R and Fine {A,B,C}
 * can be compared pixel-by-pixel in depth space (zero depth holes, matching surface depth).
 */
async function measureGpuPerspectiveDepth(
  device: GPUDevice,
  vertexBytes: Uint8Array,
  indices: Uint32Array,
  viewProj: Float32Array,
  width: number,
  height: number,
): Promise<Float32Array> {
  const wgsl = /* wgsl */ `
struct CameraUbo { viewProj: mat4x4<f32> }
@group(0) @binding(0) var<uniform> uCam: CameraUbo;
struct VsIn { @location(0) pos: vec3<f32> }
struct VsOut { @builtin(position) clipPos: vec4<f32> }
@vertex fn vs_main(in: VsIn) -> VsOut {
  var out: VsOut;
  out.clipPos = uCam.viewProj * vec4<f32>(in.pos, 1.0);
  return out;
}
@fragment fn fs_main(in: VsOut) -> @location(0) f32 {
  return in.clipPos.z;
}
`;
  const mod = device.createShaderModule({ code: wgsl });
  const pipe = device.createRenderPipeline({
    layout: 'auto',
    vertex: {
      module: mod,
      entryPoint: 'vs_main',
      buffers: [
        {
          arrayStride: 48,
          attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
        },
      ],
    },
    fragment: {
      module: mod,
      entryPoint: 'fs_main',
      targets: [{ format: 'r32float' }],
    },
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'less',
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
  });
  const ubo = device.createBuffer({
    size: 64,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(ubo, 0, viewProj.buffer, viewProj.byteOffset, 64);
  const bg = device.createBindGroup({
    layout: pipe.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: ubo } }],
  });
  const vb = device.createBuffer({
    size: Math.max(16, (vertexBytes.byteLength + 3) & ~3),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const ib = device.createBuffer({
    size: Math.max(16, (indices.byteLength + 3) & ~3),
    usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(
    vb,
    0,
    vertexBytes.buffer,
    vertexBytes.byteOffset,
    vertexBytes.byteLength,
  );
  device.queue.writeBuffer(ib, 0, indices.buffer, indices.byteOffset, indices.byteLength);
  const colorTex = device.createTexture({
    size: [width, height, 1],
    format: 'r32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const depthTex = device.createTexture({
    size: [width, height, 1],
    format: 'depth32float',
    usage: GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const bpr = Math.ceil((width * 4) / 256) * 256;
  const stage = device.createBuffer({
    size: bpr * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const enc = device.createCommandEncoder();
  const rp = enc.beginRenderPass({
    colorAttachments: [
      {
        view: colorTex.createView(),
        clearValue: { r: 1, g: 0, b: 0, a: 0 },
        loadOp: 'clear',
        storeOp: 'store',
      },
    ],
    depthStencilAttachment: {
      view: depthTex.createView(),
      depthClearValue: 1.0,
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
    },
  });
  rp.setPipeline(pipe);
  rp.setBindGroup(0, bg);
  rp.setVertexBuffer(0, vb);
  rp.setIndexBuffer(ib, 'uint32');
  rp.drawIndexed(indices.length, 1, 0, 0, 0);
  rp.end();
  enc.copyTextureToBuffer({ texture: colorTex }, { buffer: stage, bytesPerRow: bpr }, [
    width,
    height,
    1,
  ]);
  device.queue.submit([enc.finish()]);
  await stage.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(stage.getMappedRange());
  const out = new Float32Array(width * height);
  const rowFloats = bpr / 4;
  const f32 = new Float32Array(mapped.buffer, mapped.byteOffset, mapped.byteLength / 4);
  for (let y = 0; y < height; y++) {
    out.set(f32.subarray(y * rowFloats, y * rowFloats + width), y * width);
  }
  stage.unmap();
  stage.destroy();
  colorTex.destroy();
  depthTex.destroy();
  vb.destroy();
  ib.destroy();
  ubo.destroy();
  return out;
}

function compareDepthMaps(
  rootDepth: Float32Array,
  fineDepth: Float32Array,
): {
  readonly rootCoveredPixels: number;
  readonly fineCoveredPixels: number;
  readonly missingInFinePixels: number;
  readonly extraInFinePixels: number;
  readonly maxDepthAbsDiff: number;
} {
  let rootCoveredPixels = 0;
  let fineCoveredPixels = 0;
  let missingInFinePixels = 0;
  let extraInFinePixels = 0;
  let maxDepthAbsDiff = 0;
  for (let i = 0; i < rootDepth.length; i++) {
    const r = rootDepth[i] ?? 1;
    const f = fineDepth[i] ?? 1;
    const rHit = r < 0.999999;
    const fHit = f < 0.999999;
    if (rHit) rootCoveredPixels++;
    if (fHit) fineCoveredPixels++;
    if (rHit && !fHit) missingInFinePixels++;
    if (!rHit && fHit) extraInFinePixels++;
    if (rHit && fHit) {
      const d = Math.abs(r - f);
      if (d > maxDepthAbsDiff) maxDepthAbsDiff = d;
    }
  }
  return {
    rootCoveredPixels,
    fineCoveredPixels,
    missingInFinePixels,
    extraInFinePixels,
    maxDepthAbsDiff,
  };
}

describe('Stage 2A (T06): Real binary Root Pack, 3-page atomic group, real GPU fence & safe retirement', () => {
  it('T06: enforces 3-page atomic group R -> {A,B,C} with real GPU queue fence, zero-hole/zero-overlap coverage, VB/GBuffer parity, rollback-on-failure, retirement fence, stale-gen rejection, and device recovery', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'forgeax-clod-2a-'));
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

      // 1. Build deterministic 3-page single-group deck asset (g0 requires EXACTLY pages [0, 1, 2])
      const deckAsset = buildThreePageSingleGroupDeckAsset();
      const pkgGen1 = buildClusterLodStreamingPackage(deckAsset, {
        generation: 1,
        targetDetailPages: 3,
      });
      const pkgGen2 = buildClusterLodStreamingPackage(deckAsset, {
        generation: 2,
        targetDetailPages: 3,
      });
      expect(pkgGen1.rootPack.pageDirectory).toHaveLength(3);
      expect(pkgGen1.rootPack.groupRequiredPages[0]).toEqual([0, 1, 2]);
      const fullMeshBytes = deckAsset.vertexBytes.byteLength + deckAsset.indices.byteLength;
      const rootGeomBytes =
        pkgGen1.rootPack.rootVertexBytes.byteLength + pkgGen1.rootPack.rootIndices.byteLength;
      expect(rootGeomBytes).toBeLessThan(fullMeshBytes * 0.25);

      // Also verify real curved irregular bridge packaging splits cleanly
      const cookedBridge = buildClusterLod(
        createCurvedIrregularBridgeMesh({
          length: 60,
          width: 8,
          spanSegments: 48,
          crossSegments: 8,
        }),
        { sourceKey: 't06-bridge-pack', targetClusterTriangles: 48, maxClusterTriangles: 64 },
      ).unwrap();
      const bridgePkg = buildClusterLodStreamingPackage(cookedBridge.asset, {
        generation: 1,
        targetDetailPages: 3,
      });
      expect(bridgePkg.rootPack.rootVertexCount).toBeLessThan(
        cookedBridge.asset.header.vertexCount,
      );

      const rootPath1 = join(tempDir, 'deck-gen1.fxcr');
      const pagesPath1 = join(tempDir, 'deck-gen1.fxcp');
      const rootPath2 = join(tempDir, 'deck-gen2.fxcr');
      writeFileSync(rootPath1, pkgGen1.rootPackBytes);
      writeFileSync(pagesPath1, pkgGen1.pagesBlob);
      writeFileSync(rootPath2, pkgGen2.rootPackBytes);

      const residency = new ClusterLodStreamingResidencyManager({
        rootBudgetBytes: 4 * 1024 * 1024,
        physicalSlotCount: 3,
      });
      let submittedGpuTransferBytes = 0;
      let submittedGpuTransfers = 0;
      const publisher = new ClusterLodStreamingScenePublisher(
        renderer,
        {
          submitPageTransfer(page) {
            const vSize = Math.max(16, (page.vertexBytes.byteLength + 3) & ~3);
            const iSize = Math.max(16, (page.indices.byteLength + 3) & ~3);
            const total = vSize + iSize;
            const srcBuf = device.createBuffer({
              size: total,
              usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
            });
            const dstBuf = device.createBuffer({
              size: total,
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
            enc.copyBufferToBuffer(srcBuf, 0, dstBuf, 0, total);
            device.queue.submit([enc.finish()]);
            submittedGpuTransfers++;
            submittedGpuTransferBytes += page.vertexBytes.byteLength + page.indices.byteLength;
            return () => {
              srcBuf.destroy();
              dstBuf.destroy();
            };
          },
          onSubmittedWorkDone: () => device.queue.onSubmittedWorkDone(),
        },
        residency,
      );

      let frameId = 1;
      publisher.beginFrame(frameId);

      // 2. Startup from Root Pack ONLY (read ONLY deck-gen1.fxcr!)
      const rawRoot1 = new Uint8Array(readFileSync(rootPath1));
      const decodedRoot1 = decodeClusterLodRootPack(rawRoot1).unwrap();
      expect(decodedRoot1.groupRequiredPages[0]).toEqual([0, 1, 2]);

      const admitted1 = publisher.admitAndPublishRootPack('t06.deck', decodedRoot1).unwrap();
      expect(admitted1.usedSubstitute).toBe(false);
      expect(admitted1.snapshot.activeDetailPages).toEqual([]);
      expect(admitted1.snapshot.expandedGroupCount).toBe(0);

      renderer
        .ensureMaterial({
          key: 't06.mat',
          shadingModel: 'standard',
          doubleSided: true,
          baseColor: [0.82, 0.76, 0.68, 1],
          roughness: 0.55,
          metallic: 0.05,
        })
        .unwrap();

      const W = 192;
      const H = 128;
      const eye: [number, number, number] = [0, 12, 18];
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt(view, eye, [0, 0, 0], [0, 1, 0]);
      kernelMat4Perspective(proj, (52 * Math.PI) / 180, W / H, 0.25, 200);
      kernelMat4Multiply(viewProj, proj, view);
      const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

      let nextTicket = 1;
      const renderAndInspect = async (opts?: {
        readonly vb?: boolean;
        readonly enabled?: boolean;
      }) => {
        const ticket = nextTicket++;
        const enabled = opts?.enabled ?? true;
        const meshKey = publisher.resolveMeshKey('t06.deck');
        if (meshKey === undefined) throw new Error('missing published meshKey');
        renderer
          .renderFrame({
            width: W,
            height: H,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: opts?.vb === true,
            clusterLod: enabled ? { enabled: true, targetPixelsPerEdge: 0.25 } : false,
            camera: {
              view,
              proj,
              viewProj,
              near: 0.25,
              far: 200,
              position: eye,
              clearColor: [0.02, 0.03, 0.05, 1],
            },
            lights: [
              {
                kind: 'directional',
                direction: [-0.25, -0.9, -0.35],
                color: [1, 0.98, 0.94],
                intensity: 2.4,
              },
            ],
            objects: [
              {
                entityId: 701,
                meshKey,
                materialKey: 't06.mat',
                worldMatrix: identity,
              },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const img = (await renderer.readbackTicket(ticket)).unwrap();
        await device.queue.onSubmittedWorkDone();
        const gpu = enabled ? await renderer.readClusterLodGpuCounters() : undefined;
        const diag = renderer.getClusterLodDiagnostics();
        const draw = renderer.getClusterLodMainDraws()[0];
        return {
          pixels: new Uint8Array(img.pixels),
          emittedTris: gpu?.emittedTriangles ?? 0,
          fallbackInstances: gpu?.fallbackInstances ?? 0,
          diag,
          cutChanged: draw?.cutChanged ?? false,
        };
      };

      // Step A: Zero overhead when disabled
      const disabledFrame = await renderAndInspect({ enabled: false });
      expect(disabledFrame.diag).toBeUndefined();

      // Step B: Root-only R renders identically on GBuffer & VB (2 tris) with ZERO holes & ZERO overlap!
      const rootCov = await measureGpuTopDownCoverage(
        device,
        admitted1.snapshot.vertexBytes,
        admitted1.snapshot.tables.fallbackIndices,
      );
      expect(rootCov.interiorHolePixels).toBe(0);
      expect(rootCov.overlapPixels).toBe(0);
      expect(rootCov.singleHitPixels).toBeGreaterThan(4000);
      const rootDepth = await measureGpuPerspectiveDepth(
        device,
        admitted1.snapshot.vertexBytes,
        admitted1.snapshot.tables.fallbackIndices,
        viewProj,
        W,
        H,
      );

      const rootGbuf = await renderAndInspect({ vb: false });
      const rootVb = await renderAndInspect({ vb: true });
      expect(rootGbuf.emittedTris).toBe(2);
      expect(rootVb.emittedTris).toBe(2);
      expect(diffRgbaMae(rootGbuf.pixels, rootVb.pixels)).toBeLessThan(2.0);

      // Helper for real byte-range file read from deck-gen1.fxcp
      const fetchAndDecodePage = (pageId: number) => {
        const dir = decodedRoot1.pageDirectory.find(
          (d) => d.pageId === pageId,
        ) as ClusterLodDetailPageDirectoryEntry;
        return decodeClusterLodDetailPage(
          readByteRangeFromFile(pagesPath1, dir.byteOffset, dir.byteLength),
        ).unwrap();
      };

      // Step C: Out-of-order B(1) -> A(0) -> C(2) fail x2 -> C decoded -> C uploaded-pending-fence (REAL GPU fence!)
      publisher.beginFrame(++frameId);
      expect(residency.markPageFetching('t06.deck', 1, 1)).toBe(true);
      const pageB = fetchAndDecodePage(1);
      const subB = publisher.submitDecodedPageWithGpuFence('t06.deck', pageB);
      expect(subB.accepted).toBe(true);
      expect(await subB.visiblePromise).toBe(true);
      publisher.publishPending().unwrap();
      const afterB = await renderAndInspect({ vb: true });
      expect(afterB.emittedTris).toBe(2); // STILL R (missing A and C)!

      publisher.beginFrame(++frameId);
      expect(residency.markPageFetching('t06.deck', 1, 0)).toBe(true);
      const pageA = fetchAndDecodePage(0);
      const subA = publisher.submitDecodedPageWithGpuFence('t06.deck', pageA);
      expect(subA.accepted).toBe(true);
      expect(await subA.visiblePromise).toBe(true);
      publisher.publishPending().unwrap();
      const afterBA = await renderAndInspect({ vb: true });
      expect(afterBA.emittedTris).toBe(2); // STILL R (missing C)!

      // C fails twice -> stays absent
      publisher.beginFrame(++frameId);
      expect(residency.markPageFetching('t06.deck', 1, 2)).toBe(true);
      residency.markPageFetchFailed('t06.deck', 1, 2);
      expect(residency.markPageFetching('t06.deck', 1, 2)).toBe(true);
      residency.markPageFetchFailed('t06.deck', 1, 2);
      expect(residency.getPageState('t06.deck', 2)).toBe('absent');

      // C arrives: Moment 2 (decoded) -> STILL R!
      expect(residency.markPageFetching('t06.deck', 1, 2)).toBe(true);
      const pageC = fetchAndDecodePage(2);
      const subC = publisher.submitDecodedPageWithGpuFence('t06.deck', pageC);
      expect(subC.accepted).toBe(true);
      // Moment 3 (uploaded-pending-fence): BEFORE GPU queue work done resolves, STILL R!
      expect(residency.getPageState('t06.deck', 2)).toBe('uploaded-pending-fence');
      expect(publisher.publishPending().unwrap()).toHaveLength(0);
      expect(publisher.getActiveSnapshot('t06.deck')?.expandedGroupCount).toBe(0);

      // Moment 4: REAL Dawn `queue.onSubmittedWorkDone()` completes -> atomic group publish!
      expect(await subC.visiblePromise).toBe(true);
      expect(residency.getPageState('t06.deck', 2)).toBe('resident');
      const pubFineKeys = publisher.publishPending().unwrap();
      expect(pubFineKeys).toHaveLength(1);
      const snapFine = publisher.getActiveSnapshot('t06.deck');
      if (snapFine === undefined) throw new Error('missing snapFine');
      expect(snapFine.activeDetailPages).toEqual([0, 1, 2]);
      expect(snapFine.expandedGroupCount).toBe(1);

      // Real GPU top-down coverage + perspective depth comparison of fine {A, B, C} vs Root R:
      // ZERO coverage holes, ZERO overlap, IDENTICAL deck footprint & matching surface depth!
      const fineCov = await measureGpuTopDownCoverage(
        device,
        snapFine.vertexBytes,
        snapFine.tables.fallbackIndices,
      );
      expect(fineCov.interiorHolePixels).toBe(0);
      expect(fineCov.overlapPixels).toBe(0);
      expect(fineCov.singleHitPixels).toBe(rootCov.singleHitPixels);
      const fineDepth = await measureGpuPerspectiveDepth(
        device,
        snapFine.vertexBytes,
        snapFine.tables.fallbackIndices,
        viewProj,
        W,
        H,
      );
      const depthParity = compareDepthMaps(rootDepth, fineDepth);
      expect(depthParity.rootCoveredPixels).toBeGreaterThan(2000);
      expect(depthParity.missingInFinePixels).toBe(0);
      expect(depthParity.extraInFinePixels).toBe(0);
      expect(depthParity.maxDepthAbsDiff).toBeLessThan(1e-4);
      expect(submittedGpuTransfers).toBe(3);
      expect(submittedGpuTransferBytes).toBeGreaterThan(0);

      // Real GPU render of fine {A, B, C} on BOTH VB and GBuffer: 48 tris (3 x 16), exact VB/GBuffer parity!
      const fineVb = await renderAndInspect({ vb: true });
      const fineGbuf = await renderAndInspect({ vb: false });
      expect(fineVb.fallbackInstances).toBe(0);
      expect(fineVb.emittedTris).toBe(48); // Stopped drawing R (2 tris), switched atomically to A+B+C (48 tris)!
      expect(fineGbuf.emittedTris).toBe(48);
      expect(fineVb.cutChanged).toBe(true); // Versioned mesh swap invalidates history once!
      expect(fineGbuf.cutChanged).toBe(false); // Settles immediately on next frame!
      expect(diffRgbaMae(fineGbuf.pixels, fineVb.pixels)).toBeLessThan(2.0);
      // Fine deck surface matches Root deck surface visually (same deck plane, zero cracks/missing quads)
      expect(diffRgbaMae(rootGbuf.pixels, fineGbuf.pixels)).toBeLessThan(2.0);

      // Step D: Failure-preserves-old verification on ClusterLodStreamingScenePublisher
      const beforeFailKey = publisher.resolveMeshKey('t06.deck');
      const badSnap = {
        ...snapFine,
        publishedGeneration: 9999,
        tables: { ...snapFine.tables, vertexCount: 999_999 }, // Invalid vertexCount triggers register failure
      };
      const failRes = publisher.publishSnapshot(badSnap);
      expect(failRes.ok).toBe(false);
      expect(publisher.resolveMeshKey('t06.deck')).toBe(beforeFailKey); // Old valid mesh preserved!
      expect(publisher.getStats().failedPublicationRollbacks).toBe(1);

      // Step E: Evict Page B(1) -> atomic revert to R (2 tris), slot & GPU mesh stay pinned until frame completes!
      const evictFrame = ++frameId;
      publisher.beginFrame(evictFrame);
      expect(residency.evictPage('t06.deck', 1)).toBe(true);
      expect(residency.getDiagnostics().retiringSlots).toBe(1);
      expect(residency.getDiagnostics().freeSlots).toBe(0);
      // Re-uploading B before in-flight frame `evictFrame` completes is blocked by safe retirement fence!
      expect(residency.markPageFetching('t06.deck', 1, 1)).toBe(true);
      expect(residency.onPageDecoded('t06.deck', pageB)).toBe(true);
      expect(residency.markPageUploadSubmitted('t06.deck', 1, 1)).toBe(false);

      publisher.publishPending().unwrap();
      expect(publisher.getStats().retiringMeshCount).toBeGreaterThanOrEqual(1);
      const afterEvict = await renderAndInspect({ vb: true });
      expect(afterEvict.emittedTris).toBe(2); // Reverted cleanly to R!

      const reclaimed = publisher.onFrameCompleted(evictFrame);
      expect(reclaimed.reclaimedSlots).toBe(1);
      expect(reclaimed.reclaimedMeshes).toBeGreaterThanOrEqual(1);
      expect(residency.getDiagnostics().retiringSlots).toBe(0);
      expect(residency.getDiagnostics().freeSlots).toBe(1);

      // Step F: Swap asset to Generation 2 -> BOTH in-flight async Gen-1 upload AND late Gen-1 Page C MUST be rejected!
      const decodedRoot2 = decodeClusterLodRootPack(
        new Uint8Array(readFileSync(rootPath2)),
      ).unwrap();
      // Return deferred page B from Step E back to 'absent' before starting an in-flight Gen-1 upload
      residency.markPageFetchFailed('t06.deck', 1, 1);
      publisher.beginFrame(++frameId);
      expect(residency.markPageFetching('t06.deck', 1, 1)).toBe(true);
      const inFlightGen1 = publisher.submitDecodedPageWithGpuFence('t06.deck', pageB);
      expect(inFlightGen1.accepted).toBe(true);
      // Immediately swap asset to Generation 2 while Gen-1 GPU transfer is still in-flight!
      publisher.admitAndPublishRootPack('t06.deck', decodedRoot2).unwrap();
      expect(await inFlightGen1.visiblePromise).toBe(false); // Rejected on completion!
      // Also reject a newly arriving stale Gen-1 Page C synchronously
      const staleSub = publisher.submitDecodedPageWithGpuFence('t06.deck', pageC);
      expect(staleSub.accepted).toBe(false);
      expect(residency.getDiagnostics().stalePageRejections).toBeGreaterThanOrEqual(2);
      expect(publisher.getActiveSnapshot('t06.deck')?.activeDetailPages).toEqual([]);

      // Step G: Device recovery restores Root Pack R first (fresh renderer/kernel after device loss)
      const recoveredKernel = await createOwnedHeadlessKernel({
        deviceCreated(dev: GPUDevice) {
          liveDevice = dev;
        },
      });
      const recoveredRenderer = KernelStandardSceneRenderer.create(recoveredKernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(recoveredRenderer.slots, [standard3dBrowserPlugin()]);
      try {
        recoveredRenderer
          .ensureMaterial({
            key: 't06.mat',
            shadingModel: 'standard',
            doubleSided: true,
            baseColor: [0.82, 0.76, 0.68, 1],
            roughness: 0.55,
            metallic: 0.05,
          })
          .unwrap();
        const recDevice = liveDevice;
        const recoveredPublisher = new ClusterLodStreamingScenePublisher(
          recoveredRenderer,
          { onSubmittedWorkDone: () => recDevice.queue.onSubmittedWorkDone() },
          residency,
        );
        const recKeys = recoveredPublisher.recoverRootFirst().unwrap();
        expect(recKeys).toHaveLength(1);
        expect(recoveredPublisher.getActiveSnapshot('t06.deck')?.activeDetailPages).toEqual([]);
        const recMeshKey = recoveredPublisher.resolveMeshKey('t06.deck');
        if (recMeshKey === undefined) throw new Error('missing recovered mesh key');
        recoveredRenderer
          .renderFrame({
            width: W,
            height: H,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: true,
            clusterLod: { enabled: true, targetPixelsPerEdge: 0.25 },
            camera: {
              view,
              proj,
              viewProj,
              near: 0.25,
              far: 200,
              position: eye,
              clearColor: [0.02, 0.03, 0.05, 1],
            },
            lights: [
              {
                kind: 'directional',
                direction: [-0.25, -0.9, -0.35],
                color: [1, 0.98, 0.94],
                intensity: 2.4,
              },
            ],
            objects: [
              {
                entityId: 701,
                meshKey: recMeshKey,
                materialKey: 't06.mat',
                worldMatrix: identity,
              },
            ],
            readbackTicketId: 99,
          })
          .unwrap();
        const recImg = (await recoveredRenderer.readbackTicket(99)).unwrap();
        await recDevice.queue.onSubmittedWorkDone();
        const recGpu = await recoveredRenderer.readClusterLodGpuCounters();
        expect(recGpu?.fallbackInstances).toBe(0);
        expect(recGpu?.emittedTriangles).toBe(2); // Restored Root R cleanly on new device!
        expect(diffRgbaMae(rootVb.pixels, new Uint8Array(recImg.pixels))).toBeLessThan(2.0);
      } finally {
        recoveredRenderer.dispose();
        recoveredKernel.dispose();
      }

      // Step H: Corrupt Root Pack & Over-Budget Root Pack -> rejected with explicit substitute activation!
      const corrupted = rawRoot1.slice();
      corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff;
      const corruptRes = decodeClusterLodRootPack(corrupted);
      expect(corruptRes.ok).toBe(false);
      if (!corruptRes.ok) {
        expect(corruptRes.error.code).toBe('cluster-lod-root-pack-checksum-mismatch');
        const subAdmit = publisher
          .admitAndPublishRootPack('t06.corrupt', undefined, {
            corruptionError: corruptRes.error.message,
            substituteRootPack: decodedRoot2,
          })
          .unwrap();
        expect(subAdmit.usedSubstitute).toBe(true);
        expect(subAdmit.reason).toBe('corrupt-root-pack');
      }

      const tinyRes = new ClusterLodStreamingResidencyManager({ rootBudgetBytes: 1024 });
      const overBudget = tinyRes.admitRootPack('t06.huge', bridgePkg.rootPack);
      expect(overBudget.ok).toBe(false);
      if (!overBudget.ok) expect(overBudget.reason).toBe('root-budget-exceeded');
      const overBudgetSub = tinyRes.admitRootPack('t06.huge-sub', bridgePkg.rootPack, {
        substituteRootPack: decodedRoot1,
      });
      expect(overBudgetSub.ok).toBe(true);
      if (overBudgetSub.ok) {
        expect(overBudgetSub.usedSubstitute).toBe(true);
        if (overBudgetSub.usedSubstitute) {
          expect(overBudgetSub.reason).toBe('root-budget-exceeded');
        }
      }

      const reportPath = process.env.CLUSTER_LOD_2A_REPORT_PATH;
      if (reportPath) {
        writeFileSync(
          reportPath,
          `${JSON.stringify(
            {
              threePageGroupRequiredPages: decodedRoot1.groupRequiredPages[0],
              fullMeshBytes,
              rootPackBytes: pkgGen1.rootPackBytes.byteLength,
              rootGeomBytes,
              rootToFullGeomRatioPct: Number(((rootGeomBytes / fullMeshBytes) * 100).toFixed(2)),
              bridgeCookedRootVerts: bridgePkg.rootPack.rootVertexCount,
              bridgeCookedFullVerts: cookedBridge.asset.header.vertexCount,
              gpuCoverage: { root: rootCov, fine: fineCov },
              gpuDepthParity: depthParity,
              gpuTransfers: {
                count: submittedGpuTransfers,
                bytes: submittedGpuTransferBytes,
              },
              pixelParityMae: {
                rootGbufVsVb: Number(diffRgbaMae(rootGbuf.pixels, rootVb.pixels).toFixed(4)),
                fineGbufVsVb: Number(diffRgbaMae(fineGbuf.pixels, fineVb.pixels).toFixed(4)),
                rootVsFineGbuf: Number(diffRgbaMae(rootGbuf.pixels, fineGbuf.pixels).toFixed(4)),
              },
              observedTransitions: {
                rootOnlyTris: rootGbuf.emittedTris,
                afterPageBTris: afterB.emittedTris,
                afterPagesBATris: afterBA.emittedTris,
                fineAllPagesVbTris: fineVb.emittedTris,
                fineAllPagesGbufTris: fineGbuf.emittedTris,
                fineCutChanged: fineVb.cutChanged,
                afterEvictBTris: afterEvict.emittedTris,
              },
              residencyDiagnostics: residency.getDiagnostics(),
              publisherStats: publisher.getStats(),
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
  }, 60_000);

  it('VG07-2A-RACE regressions: rejects duplicate decode without leaking slots, isolates same-generation fences across evict/recover, retries rejected fences, and retries failed publishPending while preserving old version', async () => {
    const deckAsset = buildThreePageSingleGroupDeckAsset();
    const pkg = buildClusterLodStreamingPackage(deckAsset, {
      generation: 1,
      targetDetailPages: 3,
    });
    const root = decodeClusterLodRootPack(pkg.rootPackBytes).unwrap();
    const decodePage = (pid: number) => {
      const dir = root.pageDirectory.find((d) => d.pageId === pid);
      if (dir === undefined) throw new Error(`missing page directory entry ${pid}`);
      return decodeClusterLodDetailPage(
        pkg.pagesBlob.slice(dir.byteOffset, dir.byteOffset + dir.byteLength),
      ).unwrap();
    };
    const p0 = decodePage(0);
    const p1 = decodePage(1);
    const p2 = decodePage(2);

    // 1. Exact duplicate-decode leak regression: resident page receiving duplicate onPageDecoded must NOT leak slots
    {
      const mgr = new ClusterLodStreamingResidencyManager({
        rootBudgetBytes: 8 * 1024 * 1024,
        physicalSlotCount: 3,
      });
      mgr.beginFrame(1);
      expect(mgr.admitRootPack('dup', root).ok).toBe(true);
      expect(mgr.markPageFetching('dup', 1, 0)).toBe(true);
      expect(mgr.onPageDecoded('dup', p0)).toBe(true);
      expect(mgr.markPageUploadSubmitted('dup', 1, 0)).toBe(true);
      expect(mgr.markPageUploadVisible('dup', 1, 0)).toBe(true);
      expect(mgr.getPageState('dup', 0)).toBe('resident');

      // Duplicate decode & duplicate upload on resident page MUST be rejected
      expect(mgr.onPageDecoded('dup', p0)).toBe(false);
      expect(mgr.markPageUploadSubmitted('dup', 1, 0)).toBe(false);
      expect(mgr.getPageState('dup', 0)).toBe('resident');
      expect(mgr.getDiagnostics().activeSlots).toBe(1);
      expect(mgr.getDiagnostics().duplicateOrInvalidStateRejections).toBeGreaterThanOrEqual(2);

      // Evict + drain -> 0 active, 0 retiring, all 3 slots free (ZERO leak!)
      expect(mgr.evictPage('dup', 0)).toBe(true);
      mgr.onFrameCompleted(10);
      expect(mgr.getDiagnostics().activeSlots).toBe(0);
      expect(mgr.getDiagnostics().retiringSlots).toBe(0);
      expect(mgr.getDiagnostics().freeSlots).toBe(3);
    }

    // 2. Same-generation stale fence after evict+re-upload AND after recoverRootFirst + rejected fence retry + failed publishPending retry
    {
      const fences: { resolve: () => void; reject: (err: Error) => void }[] = [];
      let failRegisterOnce = false;
      const registeredMeshes = new Set<string>();
      const fakeRenderer = {
        ensureMesh(input: { readonly key: string }) {
          registeredMeshes.add(input.key);
          return { ok: true as const, value: input.key };
        },
        removeMesh(key: string) {
          registeredMeshes.delete(key);
        },
        registerMeshClusterLod() {
          if (failRegisterOnce) {
            failRegisterOnce = false;
            return {
              ok: false as const,
              reason: 'transient-gpu-oom',
              detail: 'injected publication failure',
            };
          }
          return { ok: true as const };
        },
      };
      const mgr = new ClusterLodStreamingResidencyManager({
        rootBudgetBytes: 8 * 1024 * 1024,
        physicalSlotCount: 3,
      });
      const pub = new ClusterLodStreamingScenePublisher(
        fakeRenderer,
        {
          onSubmittedWorkDone() {
            return new Promise<void>((resolve, reject) => {
              fences.push({ resolve, reject });
            });
          },
        },
        mgr,
      );

      pub.beginFrame(1);
      const rootKey = pub.admitAndPublishRootPack('race', root).unwrap().meshKey;

      // 2a. Start upload #1 of page 0 -> evict + drain -> start upload #2 of SAME (asset, gen=1, page=0)
      expect(mgr.markPageFetching('race', 1, 0)).toBe(true);
      const up1 = pub.submitDecodedPageWithGpuFence('race', p0);
      expect(up1.accepted).toBe(true);
      expect(mgr.evictPage('race', 0)).toBe(true);
      pub.onFrameCompleted(1);

      pub.beginFrame(2);
      expect(mgr.markPageFetching('race', 1, 0)).toBe(true);
      const up2 = pub.submitDecodedPageWithGpuFence('race', p0);
      expect(up2.accepted).toBe(true);

      // Stale fence #1 resolves BEFORE fence #2 -> MUST NOT activate upload #2!
      fences[0]?.resolve();
      expect(await up1.visiblePromise).toBe(false);
      expect(mgr.getPageState('race', 0)).toBe('uploaded-pending-fence');
      expect(mgr.getDiagnostics().staleFenceRejections).toBeGreaterThanOrEqual(1);

      // Now fence #2 resolves -> upload #2 becomes resident cleanly
      fences[1]?.resolve();
      expect(await up2.visiblePromise).toBe(true);
      expect(mgr.getPageState('race', 0)).toBe('resident');

      // 2b. Device recovery while upload #3 is in flight -> old fence #3 MUST NOT activate post-recovery upload #4
      expect(mgr.markPageFetching('race', 1, 1)).toBe(true);
      const up3 = pub.submitDecodedPageWithGpuFence('race', p1);
      expect(up3.accepted).toBe(true);
      pub.recoverRootFirst().unwrap();
      expect(mgr.markPageFetching('race', 1, 1)).toBe(true);
      const up4 = pub.submitDecodedPageWithGpuFence('race', p1);
      expect(up4.accepted).toBe(true);
      fences[2]?.resolve(); // Old pre-recovery fence
      expect(await up3.visiblePromise).toBe(false);
      expect(mgr.getPageState('race', 1)).toBe('uploaded-pending-fence');
      fences[3]?.resolve(); // New post-recovery fence
      expect(await up4.visiblePromise).toBe(true);
      expect(mgr.getPageState('race', 1)).toBe('resident');

      // 2c. Rejected fence on page 2 -> rolls back slot immediately & retries cleanly!
      expect(mgr.markPageFetching('race', 1, 2)).toBe(true);
      const upFail = pub.submitDecodedPageWithGpuFence('race', p2);
      expect(upFail.accepted).toBe(true);
      fences[4]?.reject(new Error('injected GPU queue rejection'));
      expect(await upFail.visiblePromise).toBe(false);
      expect(mgr.getPageState('race', 2)).toBe('absent');
      expect(mgr.getDiagnostics().failedUploadFences).toBe(1);
      expect(mgr.getDiagnostics().activeSlots).toBe(1); // Only page 1 holds a slot; rejected page 2 freed!

      // Retry page 2 AND page 0 so all 3 pages become resident
      expect(mgr.markPageFetching('race', 1, 2)).toBe(true);
      const up2Retry = pub.submitDecodedPageWithGpuFence('race', p2);
      expect(up2Retry.accepted).toBe(true);
      fences[5]?.resolve();
      expect(await up2Retry.visiblePromise).toBe(true);

      expect(mgr.markPageFetching('race', 1, 0)).toBe(true);
      const up0Again = pub.submitDecodedPageWithGpuFence('race', p0);
      expect(up0Again.accepted).toBe(true);
      fences[6]?.resolve();
      expect(await up0Again.visiblePromise).toBe(true);

      // 2d. Failed publishPending() preserves old version AND stays dirty for immediate retry!
      const beforeFailKey = pub.resolveMeshKey('race');
      if (beforeFailKey === undefined) throw new Error('missing beforeFailKey');
      expect(beforeFailKey).not.toBe(rootKey); // Post-recovery root key
      failRegisterOnce = true;
      const failPub = pub.publishPending();
      expect(failPub.ok).toBe(false);
      expect(pub.resolveMeshKey('race')).toBe(beforeFailKey); // Old version preserved!
      expect(mgr.getPublishedSnapshot('race')?.activeDetailPages).toEqual([]); // Still root!
      expect(registeredMeshes.has(beforeFailKey)).toBe(true);

      // Retry publishPending() immediately succeeds and switches atomically to [0, 1, 2]!
      const retryPub = pub.publishPending();
      expect(retryPub.ok).toBe(true);
      expect(pub.resolveMeshKey('race')).not.toBe(beforeFailKey);
      expect(pub.getActiveSnapshot('race')?.activeDetailPages).toEqual([0, 1, 2]);
      expect(mgr.getPublishedSnapshot('race')?.activeDetailPages).toEqual([0, 1, 2]);
    }
  });
});
