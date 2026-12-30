// Stage 2 Real Dawn WebGPU verification for optional Near-Layer Virtual Shadow Maps (VSM):
// - Zero GPU allocations / zero VSM passes when disabled, and deterministic retirement on disable
// - Positive-zero finite Reverse-Z [0, 1] atomic depth pool invariants & cross-page 128x128 PCF
// - Stationary cache-hit protection (0 clears / 0 active windows) & Old+New AABB dirty invalidation
// - Unrequested resident dirty-bit retention, entity removal, material alphaCutoff invalidation,
//   and >64 AABB bounds-history overflow full-layer fallback
// - Mode D Cluster LOD Page-Window Culling vs Mode C regular casters
// - Tiny-pool & cluster-window-worklist overflow inside VSM (0 bidirectional errors,
//   0 false cache hits on recovery), pool resize replacementPeakBytes, recover() device-loss reset,
//   and all 4 VSM viewport debug overlays (vsm-pages, vsm-slots, vsm-invalidation, vsm-fallback)

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { attachGpuDeviceRecorder, type RecorderAttachment } from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  buildVsmAllocatePagesWgsl,
  computeVsmWorkListsWords,
  VSM_COUNTERS_WORDS,
  VSM_FRAME_UNIFORM_BYTES,
  VSM_PAGE_FLAG_CACHE_HIT,
  VSM_PAGE_FLAG_REQ_PRIMARY,
  VSM_PAGE_TABLE_DIM,
  VSM_PAGE_WORDS,
  VSM_SLOT_FLAG_OCCUPIED,
  VSM_TABLE_ENTRIES,
} from '@forgeax/engine-shader/feature-vsm';
import type { MeshAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { encodePng } from '../../../../image/src/png-encoder';
import {
  buildClusterLod,
  createCurvedIrregularBridgeMesh,
} from '../../../../import/src/cluster-lod/index';
import {
  CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK,
  encodeClusterLodBin,
} from '../../../../pack/src/cluster-lod-contract';
import { Camera, perspective } from '../../components/camera';
import {
  DirectionalLight,
  DirectionalShadowFilterValue,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
} from '../../components/index';
import { Visibility, VisibilityStateValue } from '../../components/visibility';
import { Materials, ProjectedDecal, VolumetricFog, VolumetricFogSamplingValue } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import {
  createOwnedHeadlessKernel,
  createOwnedHeadlessKernelWithDevice,
} from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const VERIFY_DIR = process.env.FORGEAX_VSM_VERIFY_DIR;

function lookAtQuat(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): Float32Array {
  let fx = eye[0] - target[0];
  let fy = eye[1] - target[1];
  let fz = eye[2] - target[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl;
  fy /= fl;
  fz /= fl;
  let rx = fz;
  let ry = 0;
  let rz = -fx;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl;
  ry /= rl;
  rz /= rl;
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;
  const trace = rx + uy + fz;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return Float32Array.of((uz - fy) * s, (fx - rz) * s, (ry - ux) * s, 0.25 / s);
  }
  if (rx > uy && rx > fz) {
    const s = 2 * Math.sqrt(1 + rx - uy - fz);
    return Float32Array.of(0.25 * s, (ux + ry) / s, (fx + rz) / s, (uz - fy) / s);
  }
  if (uy > fz) {
    const s = 2 * Math.sqrt(1 + uy - rx - fz);
    return Float32Array.of((ux + ry) / s, 0.25 * s, (fy + uz) / s, (fx - rz) / s);
  }
  const s = 2 * Math.sqrt(1 + fz - rx - uy);
  return Float32Array.of((fx + rz) / s, (fy + uz) / s, 0.25 * s, (ry - ux) / s);
}

function measureRoiLuma(
  pixels: Uint8Array,
  width: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
): { readonly meanLuma: number; readonly minLuma: number; readonly maxLuma: number } {
  let sum = 0;
  let minL = 1;
  let maxL = 0;
  let count = 0;
  for (let y = yMin; y < yMax; y++) {
    for (let x = xMin; x < xMax; x++) {
      const idx = (y * width + x) * 4;
      const luma =
        (0.2126 * (pixels[idx] ?? 0) +
          0.7152 * (pixels[idx + 1] ?? 0) +
          0.0722 * (pixels[idx + 2] ?? 0)) /
        255;
      sum += luma;
      if (luma < minL) minL = luma;
      if (luma > maxL) maxL = luma;
      count++;
    }
  }
  return {
    meanLuma: count > 0 ? sum / count : 0,
    minLuma: count > 0 ? minL : 0,
    maxLuma: count > 0 ? maxL : 0,
  };
}

function computeRoiDiff(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
): { readonly meanAbsDiff: number; readonly p95AbsDiff: number } {
  const diffs: number[] = [];
  let sum = 0;
  for (let y = yMin; y < yMax; y++) {
    for (let x = xMin; x < xMax; x++) {
      const idx = (y * width + x) * 4;
      const d =
        (Math.abs((a[idx] ?? 0) - (b[idx] ?? 0)) +
          Math.abs((a[idx + 1] ?? 0) - (b[idx + 1] ?? 0)) +
          Math.abs((a[idx + 2] ?? 0) - (b[idx + 2] ?? 0))) /
        (3 * 255);
      diffs.push(d);
      sum += d;
    }
  }
  diffs.sort((u, v) => u - v);
  const p95Idx = Math.min(diffs.length - 1, Math.floor(diffs.length * 0.95));
  return {
    meanAbsDiff: diffs.length > 0 ? sum / diffs.length : 0,
    p95AbsDiff: diffs[p95Idx] ?? 0,
  };
}

function createLeafAlphaGradientTexture(assets: AssetRegistry) {
  const dim = 16;
  const bytes = new Uint8Array(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const off = (y * dim + x) * 4;
      const gx = (x + 0.5) / dim - 0.5;
      const gy = (y + 0.5) / dim - 0.5;
      const radial = Math.max(0, Math.min(1, 1 - Math.hypot(gx, gy) * 1.45));
      bytes[off] = 68;
      bytes[off + 1] = 136;
      bytes[off + 2] = 52;
      bytes[off + 3] = Math.round(radial * 255);
    }
  }
  return assets
    .create({
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: dim, height: dim } },
      format: 'rgba8unorm',
      colorSpace: 'linear',
      mips: { kind: 'none' },
      data: bytes,
    } satisfies TextureAsset)
    .unwrap();
}

// A single cut of 24,320 real triangles. Keep one short tail and one
// cluster larger than a reference span. No simplification or LOD transition.
function createDenseCaster() {
  const mesh = createSphereGeometry(1, 128, 96).unwrap();
  const indices = Uint32Array.from(mesh.indices ?? []);
  const vertexBytes = new Uint8Array(
    mesh.vertices.buffer,
    mesh.vertices.byteOffset,
    mesh.vertices.byteLength,
  );
  const bounds = [0, 0, 0, 1.0001] as const;
  const clusters = [];
  for (let firstIndex = 0; firstIndex < indices.length; ) {
    const indexCount = Math.min(firstIndex === 0 ? 387 : 384, indices.length - firstIndex);
    clusters.push({ producer: 0, consumer: 1, firstIndex, indexCount, bounds });
    firstIndex += indexCount;
  }
  const digest = `sha256:${createHash('sha256').update(vertexBytes).update(indices).digest('hex')}`;
  const clusterLod = encodeClusterLodBin({
    flags: CLUSTER_LOD_HEADER_FLAG_HAS_FALLBACK,
    attributeMask: 0x0f,
    vertexStrideBytes: 48,
    vertexCount: vertexBytes.length / 48,
    sourceGeometryDigest: digest,
    builderConfigDigest: `sha256:${createHash('sha256').update('dense-sphere-single-cut-v1').digest('hex')}`,
    boundsSphere: bounds,
    boundsMin: [-1, -1, -1],
    boundsMax: [1, 1, 1],
    groups: [],
    levels: [],
    clusters,
    inputs: new Uint32Array(0),
    vertexBytes,
    indices,
    fallbackIndices: indices,
  }).unwrap();
  return { mesh, clusterLod };
}

function savePngIfRequested(name: string, width: number, height: number, pixels: Uint8Array): void {
  if (!VERIFY_DIR) return;
  mkdirSync(VERIFY_DIR, { recursive: true });
  writeFileSync(join(VERIFY_DIR, name), encodePng(width, height, pixels));
}

interface VsmGpuPoolSnapshot {
  readonly pageTable: Uint32Array;
  readonly pageFlags: Uint32Array;
  readonly depthPool: Uint32Array;
}

function accumulateVsmPageDiffs(
  cachedPool: Uint32Array,
  freshPool: Uint32Array,
  cBase: number,
  fBase: number,
  lvl: 0 | 1 | 2,
  stats: {
    nonZeroTexels: number;
    diffTexels: number;
    edgeFlipTexels: number;
    maxUlpDiff: number;
    readonly levelNonZero: [number, number, number];
    readonly levelDiffTexels: [number, number, number];
    readonly levelEdgeFlipTexels: [number, number, number];
    readonly levelMaxUlpDiff: [number, number, number];
    readonly ulpHist: { u1: number; u2_4: number; u5_16: number; u17_plus: number };
  },
): void {
  for (let t = 0; t < VSM_PAGE_WORDS; t++) {
    const cb = cachedPool[cBase + t] ?? 0;
    const fb = freshPool[fBase + t] ?? 0;
    if (cb !== 0 || fb !== 0) {
      stats.nonZeroTexels++;
      stats.levelNonZero[lvl]++;
    }
    if (cb === fb) continue;
    stats.diffTexels++;
    stats.levelDiffTexels[lvl]++;
    if (cb === 0 || fb === 0) {
      stats.edgeFlipTexels++;
      stats.levelEdgeFlipTexels[lvl]++;
      continue;
    }
    const ulp = Math.abs(cb - fb);
    if (ulp === 1) stats.ulpHist.u1++;
    else if (ulp <= 4) stats.ulpHist.u2_4++;
    else if (ulp <= 16) stats.ulpHist.u5_16++;
    else stats.ulpHist.u17_plus++;
    stats.maxUlpDiff = Math.max(stats.maxUlpDiff, ulp);
    stats.levelMaxUlpDiff[lvl] = Math.max(stats.levelMaxUlpDiff[lvl], ulp);
  }
}

function compareCachedVsFreshVsmPages(cached: VsmGpuPoolSnapshot, fresh: VsmGpuPoolSnapshot) {
  const stats = {
    comparedHitPages: 0,
    nonZeroTexels: 0,
    diffTexels: 0,
    edgeFlipTexels: 0,
    maxUlpDiff: 0,
    levelNonZero: [0, 0, 0] as [number, number, number],
    levelDiffTexels: [0, 0, 0] as [number, number, number],
    levelEdgeFlipTexels: [0, 0, 0] as [number, number, number],
    levelMaxUlpDiff: [0, 0, 0] as [number, number, number],
    ulpHist: { u1: 0, u2_4: 0, u5_16: 0, u17_plus: 0 },
  };
  for (let pIdx = 0; pIdx < cached.pageTable.length; pIdx++) {
    if (((cached.pageFlags[pIdx] ?? 0) & VSM_PAGE_FLAG_CACHE_HIT) === 0) continue;
    const ce = cached.pageTable[pIdx] ?? 0;
    const fe = fresh.pageTable[pIdx] ?? 0;
    if (ce === 0 || fe === 0) continue;
    stats.comparedHitPages++;
    const py = pIdx >>> 7;
    const lvl: 0 | 1 | 2 = py < 128 ? 0 : py < 256 ? 1 : 2;
    accumulateVsmPageDiffs(
      cached.depthPool,
      fresh.depthPool,
      (ce - 1) * VSM_PAGE_WORDS,
      (fe - 1) * VSM_PAGE_WORDS,
      lvl,
      stats,
    );
  }
  return stats;
}

function compareProjectedShadowVisibility(cachedRgba: Uint8Array, freshRgba: Uint8Array) {
  let projVisDiffPixels = 0;
  let maxProjVisQ16Diff = 0;
  for (let i = 0; i < cachedRgba.length; i += 4) {
    const cVis = ((cachedRgba[i + 1] ?? 0) << 8) | (cachedRgba[i + 2] ?? 0);
    const fVis = ((freshRgba[i + 1] ?? 0) << 8) | (freshRgba[i + 2] ?? 0);
    const d = Math.abs(cVis - fVis);
    if (d > 0) {
      projVisDiffPixels++;
      if (d > maxProjVisQ16Diff) maxProjVisQ16Diff = d;
    }
  }
  return { projVisDiffPixels, maxProjVisQ16Diff };
}

describe.skipIf(SKIP_DAWN)('Stage 2 Near-Layer Virtual Shadow Maps [Dawn]', () => {
  it.each([
    [4096, 4096],
    [3116, 1543],
    [2048, 1],
  ] as const)('pairs a %i-slot pool with %i LRU candidates within 16 KiB workgroup storage', async (capacity, occupied) => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const buffers: GPUBuffer[] = [];
    const allocate = (size: number, usage: number) => {
      const buffer = native.createBuffer({ size, usage });
      buffers.push(buffer);
      return buffer;
    };
    try {
      const frame = new Uint32Array(VSM_FRAME_UNIFORM_BYTES / 4);
      frame.set([capacity, 128, capacity + 1, 1], 28);
      const slots = new Uint32Array(capacity * 4);
      for (let s = 0; s < occupied; s++) {
        // The highest occupied slot is oldest. Free slots must be consumed first.
        slots.set([VSM_SLOT_FLAG_OCCUPIED, ((s >> 7) << 16) | (s & 127), capacity - s, 1], s * 4);
      }
      const flags = new Uint32Array(VSM_TABLE_ENTRIES);
      flags.fill(VSM_PAGE_FLAG_REQ_PRIMARY, capacity, capacity * 2);
      const table = new Uint32Array(VSM_TABLE_ENTRIES);
      const pipeline = native.createComputePipeline({
        layout: 'auto',
        compute: {
          module: native.createShaderModule({ code: buildVsmAllocatePagesWgsl() }),
          entryPoint: 'cs_vsm_pair_missing',
        },
      });
      const entries = [
        frame,
        table,
        flags,
        slots,
        new Uint32Array(VSM_COUNTERS_WORDS),
        new Uint32Array(computeVsmWorkListsWords(capacity)),
      ].map((bytes, binding) => {
        const type = binding === 0 ? GPUBufferUsage.UNIFORM : GPUBufferUsage.STORAGE;
        const buffer = allocate(
          bytes.byteLength,
          type | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
        );
        native.queue.writeBuffer(buffer, 0, bytes);
        return { binding, resource: { buffer } };
      });
      const readback = allocate(capacity * 4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
      const encoder = native.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(
        0,
        native.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }),
      );
      pass.dispatchWorkgroups(1);
      pass.end();
      const output = entries[1]?.resource.buffer;
      if (!output) throw new Error('Missing page table');
      encoder.copyBufferToBuffer(output, capacity * 4, readback, 0, capacity * 4);
      native.queue.submit([encoder.finish()]);
      expect(await native.popErrorScope()).toBeNull();
      await readback.mapAsync(GPUMapMode.READ);
      const assigned = new Uint32Array(readback.getMappedRange());
      const free = capacity - occupied;
      // cs_vsm_pair_missing prioritizes near-center pages (|px-64|<24 && |py-64|<24) ahead of outer
      // pages before pairing free slots first and LRU-oldest occupied slots next.
      const order: number[] = [];
      for (let i = 0; i < capacity; i++) {
        const page = capacity + i;
        const px = page & 127;
        const py = page >> 7;
        if (Math.abs(px - 64) < 24 && Math.abs(py - 64) < 24) order.push(i);
      }
      for (let i = 0; i < capacity; i++) {
        const page = capacity + i;
        const px = page & 127;
        const py = page >> 7;
        if (!(Math.abs(px - 64) < 24 && Math.abs(py - 64) < 24)) order.push(i);
      }
      expect(
        order.every(
          (i, rank) => assigned[i] === (rank < free ? occupied + rank + 1 : capacity - rank),
        ),
      ).toBe(true);
      readback.unmap();
    } finally {
      for (const buffer of buffers) buffer.destroy();
      kernel.dispose();
    }
  });

  it('verifies zero disabled cost, cross-page PCF parity, positive-zero depth pool, cache hits, Old+New & unrequested dirty retention, material/removal/overflow invalidation', async () => {
    const width = 160;
    const height = 120;
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(device) {
        if (VERIFY_DIR) {
          recorder = (await attachGpuDeviceRecorder(device)).unwrap();
        }
      },
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 2048,
    }).unwrap();

    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });

      const pavementMesh = assets.create(createBoxGeometry(10, 0.4, 10).unwrap()).unwrap();
      const wallMesh = assets.create(createBoxGeometry(8, 3.5, 0.6).unwrap()).unwrap();
      const beamMesh = assets.create(createBoxGeometry(4.8, 0.55, 0.55).unwrap()).unwrap();
      const leafMesh = assets.create(createBoxGeometry(2.6, 0.08, 2.6).unwrap()).unwrap();
      const branchMesh = assets.create(createSphereGeometry(0.65, 18, 14).unwrap()).unwrap();

      const stoneMat = assets
        .create(
          Materials.standard({
            baseColor: [0.78, 0.77, 0.74, 1],
            roughness: 0.88,
            metallic: 0.0,
          }),
        )
        .unwrap();
      const woodMat = assets
        .create(
          Materials.standard({
            baseColor: [0.44, 0.31, 0.2, 1],
            roughness: 0.82,
            metallic: 0.0,
          }),
        )
        .unwrap();
      const leafTex = createLeafAlphaGradientTexture(assets);
      const leafMat = assets
        .create(
          Materials.standard({
            baseColor: [0.32, 0.56, 0.24, 1],
            baseColorTexture: { texture: leafTex },
            alphaCutoff: 0.35,
            doubleSided: true,
            roughness: 0.72,
            metallic: 0.0,
          }),
        )
        .unwrap();

      const mainEye: readonly [number, number, number] = [0, 4.6, 3.4];
      const mainTarget: readonly [number, number, number] = [0, 0.0, -3.2];
      const cam = world
        .spawn(
          {
            component: Transform,
            data: { pos: Float32Array.from(mainEye), quat: lookAtQuat(mainEye, mainTarget) },
          },
          {
            component: Camera,
            data: perspective({
              fov: Math.PI / 3,
              near: 0.1,
              far: 80,
              aspect: width / height,
            }),
          },
        )
        .unwrap();

      const rawSun = [-0.18, -0.88, -0.43] as const;
      const sunLen = Math.hypot(rawSun[0], rawSun[1], rawSun[2]);
      const sunDir = [rawSun[0] / sunLen, rawSun[1] / sunLen, rawSun[2] / sunLen] as const;
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: Float32Array.from(sunDir),
            color: Float32Array.of(1.0, 0.98, 0.94),
            intensity: 4.0,
            castShadow: true,
            cascadeCount: 2,
            mapSize: 2048,
            shadowDistance: 24,
            shadowFilter: DirectionalShadowFilterValue.pcf3,
          },
        })
        .unwrap();

      // Pavement & back wall
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, -0.2, -2.5) } },
          { component: MeshFilter, data: { assetHandle: pavementMesh } },
          { component: MeshRenderer, data: { materials: [stoneMat] } },
          { component: ShadowParticipation, data: { cast: false, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, 1.75, -7.5) } },
          { component: MeshFilter, data: { assetHandle: wallMesh } },
          { component: MeshRenderer, data: { materials: [stoneMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      // Long horizontal beam crossing multiple 128x128 VSM page boundaries above pavement
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(-0.8, 2.2, -3.2) } },
          { component: MeshFilter, data: { assetHandle: beamMesh } },
          { component: MeshRenderer, data: { materials: [woodMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      // Alpha-cutout leaf canopy on right side
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(1.8, 2.0, -2.5) } },
          { component: MeshFilter, data: { assetHandle: leafMesh } },
          { component: MeshRenderer, data: { materials: [leafMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      // Dynamic swaying branch on left side
      const branch = world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(-1.8, 1.6, -2.0) } },
          { component: MeshFilter, data: { assetHandle: branchMesh } },
          { component: MeshRenderer, data: { materials: [woodMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      let nextTicket = 1;
      const render = async (
        vsmOpt: Parameters<KernelRenderHost['renderWorld']>[1]['virtualShadowMap'],
        elapsed = 0,
      ) => {
        propagateTransforms(world);
        const ticket = nextTicket++;
        host
          .renderWorld(world, {
            width,
            height,
            renderPath: 'deferred',
            virtualShadowMap: vsmOpt,
            readbackTicketId: ticket,
            elapsedSeconds: elapsed,
            deltaSeconds: 0.016,
          })
          .unwrap();
        const rb = (await host.readbackTicket(ticket)).unwrap();
        const telemetry =
          vsmOpt !== undefined && vsmOpt !== false
            ? await host.readVirtualShadowMapTelemetry()
            : undefined;
        return {
          pixels: new Uint8Array(rb.pixels),
          diag: host.getVirtualShadowMapDiagnostics(),
          telemetry,
          passes: [...host.renderer.getExecutedPassNames()],
        };
      };

      // 1. Disabled baseline (Mode A): 0 VSM diagnostics & 0 VSM passes
      const refCsm = await render(undefined, 0);
      expect(refCsm.diag).toBeUndefined();
      expect(refCsm.passes.some((p) => p.startsWith('standard-shadow-csm-'))).toBe(true);
      expect(refCsm.passes.some((p) => p.startsWith('vsm-'))).toBe(false);
      savePngIfRequested('stage2-csm-ref.png', width, height, refCsm.pixels);

      // 2. Cold-start VSM (Mode C): cross-page PCF parity + positive-zero depth pool audit
      const vsmCfg = {
        enabled: true,
        firstLevelExtent: 48,
        maxPhysicalPages: 1024,
        maxRasterWindows: 32,
      } as const;
      await native.queue.onSubmittedWorkDone();
      const pendingCold = recorder?.captureFrame();
      if (recorder) (await recorder.frameBoundary()).unwrap();
      const cold = await render(vsmCfg, 0.016);
      await native.queue.onSubmittedWorkDone();
      if (recorder && pendingCold && VERIFY_DIR) {
        (await recorder.frameBoundary()).unwrap();
        mkdirSync(VERIFY_DIR, { recursive: true });
        writeFileSync(
          join(VERIFY_DIR, 'stage2-vsm-cold.rhitape'),
          (await pendingCold).unwrap().bytes,
        );
      }
      savePngIfRequested('stage2-vsm-cold.png', width, height, cold.pixels);

      expect(cold.diag?.active).toBe(true);
      expect(cold.passes.some((p) => p.includes('shadow-csm'))).toBe(false);
      expect(cold.diag?.csmFallbackBytes).toBe(0);
      expect(host.renderer.getPrimaryDirShadowTexture()).toBeUndefined();
      expect(cold.passes).toContain('vsm-prepare-invalidate');
      expect(cold.passes).toContain('vsm-mark-pages');
      expect(cold.passes).toContain('vsm-allocate-pages');
      expect(cold.passes).toContain('vsm-clear-slots');
      expect(cold.passes).toContain('vsm-cull-casters');
      expect(cold.passes).toContain('vsm-raster');
      expect(cold.passes).toContain('vsm-directional-projection');

      expect(cold.telemetry).toBeDefined();
      expect(cold.telemetry?.requestedPages).toBeGreaterThan(2);
      expect(cold.telemetry?.allocatedPages).toBe(cold.telemetry?.requestedPages);
      expect(cold.telemetry?.dirtySlotsCleared).toBe(cold.telemetry?.allocatedPages);
      expect(cold.telemetry?.hitPages).toBe(0);
      expect(cold.telemetry?.bidirectionalConsistencyErrors).toBe(0);
      expect(cold.telemetry?.vsmSampledPixels).toBeGreaterThan(1000);
      expect(cold.telemetry?.unmappedPixels).toBe(0);

      // Matched shadow ROI parity against CSM reference (beam shadow + lit pavement + leaf cutout)
      const fullDiff = computeRoiDiff(refCsm.pixels, cold.pixels, width, 16, 144, 30, 112);
      expect(fullDiff.meanAbsDiff).toBeLessThan(0.035);

      // Direct GPU buffer readback audit of ShadowDepthPool: finite [0, 1] & zero -0.0 (0x80000000)
      const bufs = cold.diag?.buffers;
      const readBuf = host.renderer.kernel.assets?.readBuffer;
      if (!bufs || !readBuf || !cold.diag) throw new Error('Missing VSM buffers or readBuffer');
      const poolSampleBytes = await readBuf(
        bufs.depthPoolBuffer,
        Math.min(cold.diag.poolBytes, 16 * 128 * 128 * 4),
      );
      if (!poolSampleBytes) throw new Error('Missing depthPool readback bytes');
      const poolU32 = new Uint32Array(
        poolSampleBytes.buffer,
        poolSampleBytes.byteOffset,
        poolSampleBytes.byteLength >>> 2,
      );
      const poolF32 = new Float32Array(
        poolSampleBytes.buffer,
        poolSampleBytes.byteOffset,
        poolSampleBytes.byteLength >>> 2,
      );
      let nonZeroDepthTexels = 0;
      for (let i = 0; i < poolU32.length; i++) {
        expect(poolU32[i]).not.toBe(0x8000_0000); // Strictly no -0.0!
        const z = poolF32[i] ?? 0;
        expect(Number.isFinite(z)).toBe(true);
        expect(z).toBeGreaterThanOrEqual(0);
        expect(z).toBeLessThanOrEqual(1);
        if (z > 0) nonZeroDepthTexels++;
      }
      expect(nonZeroDepthTexels).toBeGreaterThan(100);

      // 3. Stationary Frame 2 -> 100% cache hit, 0 cleared slots, 0 active windows
      const hit = await render(vsmCfg, 0.032);
      expect(hit.telemetry?.hitPages).toBe(hit.telemetry?.requestedPages);
      expect(hit.telemetry?.allocatedPages).toBe(0);
      expect(hit.telemetry?.invalidatedRedrawPages).toBe(0);
      expect(hit.telemetry?.dirtySlotsCleared).toBe(0);
      expect(hit.telemetry?.activeWindowCount).toBe(0);
      expect(hit.telemetry?.bidirectionalConsistencyErrors).toBe(0);
      const hitDiff = computeRoiDiff(cold.pixels, hit.pixels, width, 0, width, 0, height);
      expect(hitDiff.meanAbsDiff).toBeLessThan(0.001);

      // 4. Move dynamic branch -> Old + New AABB invalidation, untouched pages stay cache-hit, 0 ghosting
      // Branch at (-1.8, 1.6, -2.0) with sunDir (-0.18, -0.88, -0.43)/len casts onto pavement around (-2.13, 0, -2.78)
      const oldBranchShadowRoi = measureRoiLuma(hit.pixels, width, 24, 62, 58, 96);
      world.set(branch, Transform, { pos: Float32Array.of(0.4, 1.6, -1.2) }).unwrap();
      const moved = await render(vsmCfg, 0.048);
      expect(moved.diag?.invalidationReasons).toContain('bounds-update');
      expect(moved.diag?.invalidRectCount).toBeGreaterThanOrEqual(2);
      expect(moved.telemetry?.invalidatedRedrawPages).toBeGreaterThan(0);
      expect(moved.telemetry?.hitPages).toBeGreaterThan(0);
      expect(moved.telemetry?.dirtySlotsCleared).toBe(
        moved.telemetry?.allocatedPages + moved.telemetry?.invalidatedRedrawPages,
      );
      const clearedOldBranchRoi = measureRoiLuma(moved.pixels, width, 24, 62, 58, 96);
      expect(clearedOldBranchRoi.meanLuma).toBeGreaterThan(oldBranchShadowRoi.meanLuma + 0.03);

      // 5. Unrequested resident dirty-bit retention:
      //    Look high into the sky so pavement/branch pages are NOT requested while branch moves back,
      //    then look back at pavement without moving branch -> retained dirty bit forces refresh!
      const skyTarget: readonly [number, number, number] = [0, 4.6, 18.0];
      world
        .set(cam, Transform, {
          pos: Float32Array.from(mainEye),
          quat: lookAtQuat(mainEye, skyTarget),
        })
        .unwrap();
      world.set(branch, Transform, { pos: Float32Array.of(-1.8, 1.6, -2.0) }).unwrap();
      const skyFrame = await render(vsmCfg, 0.064);
      expect(skyFrame.telemetry?.requestedPages).toBe(0);

      // Look back at pavement without touching branch on this frame
      world
        .set(cam, Transform, {
          pos: Float32Array.from(mainEye),
          quat: lookAtQuat(mainEye, mainTarget),
        })
        .unwrap();
      const lookBack = await render(vsmCfg, 0.08);
      expect(lookBack.telemetry?.invalidatedRedrawPages).toBeGreaterThan(0);
      const restoredDiff = computeRoiDiff(hit.pixels, lookBack.pixels, width, 16, 144, 30, 112);
      expect(restoredDiff.meanAbsDiff).toBeLessThan(0.005);

      // 6. In-place material alphaCutoff update invalidates leaf canopy pages and changes shadow
      const canopyBefore = measureRoiLuma(lookBack.pixels, width, 90, 145, 52, 98);
      assets
        .replace(
          leafMat,
          Materials.standard({
            baseColor: [0.32, 0.56, 0.24, 1],
            baseColorTexture: { texture: leafTex },
            alphaCutoff: 0.94,
            doubleSided: true,
            roughness: 0.72,
            metallic: 0.0,
          }),
        )
        .unwrap();
      const highCutoff = await render(vsmCfg, 0.096);
      const canopyAfter = measureRoiLuma(highCutoff.pixels, width, 90, 145, 52, 98);
      expect(canopyAfter.meanLuma).toBeGreaterThan(canopyBefore.meanLuma + 0.015);

      // 7. Entity removal invalidates old caster bounds and leaves zero ghost shadow
      world.despawn(branch).unwrap();
      const afterDespawn = await render(vsmCfg, 0.112);
      expect(afterDespawn.diag?.invalidationReasons).toContain('bounds-update');
      const afterDespawnRoi = measureRoiLuma(afterDespawn.pixels, width, 24, 62, 58, 96);
      expect(afterDespawnRoi.meanLuma).toBeGreaterThan(oldBranchShadowRoi.meanLuma + 0.03);

      // 8. >64 dirty caster AABBs trigger bounds-history-overflow full-layer invalidation cleanly
      const pebbles: ReturnType<World['spawn']> extends { unwrap(): infer E } ? E[] : never = [];
      for (let i = 0; i < 70; i++) {
        const p = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: Float32Array.of(-3 + (i % 10) * 0.6, 1.2, -1.0 - Math.floor(i / 10) * 0.6),
                scale: Float32Array.of(0.15, 0.15, 0.15),
              },
            },
            { component: MeshFilter, data: { assetHandle: branchMesh } },
            { component: MeshRenderer, data: { materials: [woodMat] } },
            { component: ShadowParticipation, data: { cast: true, receive: false } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        pebbles.push(p);
      }
      const overflowBoundsFrame = await render(vsmCfg, 0.128);
      expect(overflowBoundsFrame.diag?.fullLayerInvalidated).toBe(true);
      expect(overflowBoundsFrame.diag?.invalidationReasons).toContain('bounds-history-overflow');
      for (const p of pebbles) world.despawn(p).unwrap();
      await render(vsmCfg, 0.144);

      // 9. Disable VSM -> deterministic retirement & 0 leaked VSM passes
      const disabledAgain = await render(false, 0.16);
      expect(disabledAgain.diag).toBeUndefined();
      expect(disabledAgain.passes.some((p) => p.startsWith('standard-shadow-csm-'))).toBe(true);
      // An unsupported request must stop before submission, never draw CSM.
      const rejected = host.renderWorld(world, {
        width,
        height,
        renderPath: 'forward',
        forwardPrepass: false,
        virtualShadowMap: vsmCfg,
      });
      expect(rejected.ok).toBe(false);
      expect(host.getVirtualShadowMapDiagnostics()?.fallbackReason).toBe('non-deferred-path');
      const retry = await render(vsmCfg, 0.17);
      expect(retry.diag?.active).toBe(true);
      expect(retry.passes.some((p) => p.includes('shadow-csm'))).toBe(false);
      expect(disabledAgain.passes.some((p) => p.startsWith('vsm-'))).toBe(false);
    } finally {
      recorder?.dispose();
      host.dispose();
      kernel.dispose();
      native.destroy();
    }
  });

  it('lights a Forward receiver through cached virtual pages with and without the decal atlas', async () => {
    const width = 224;
    const height = 160;
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const floor = assets.create(createBoxGeometry(12, 0.2, 12).unwrap()).unwrap();
      const source = createSphereGeometry(1, 32, 24).unwrap();
      const ball = assets
        .create({
          ...source,
          clusterLod: buildClusterLod(source, {
            targetClusterTriangles: 32,
            maxClusterTriangles: 64,
          }).unwrap().bytes,
        })
        .unwrap();
      const stone = assets
        .create(
          Materials.standard({
            baseColor: [0.68, 0.64, 0.55, 1],
            roughness: 0.8,
          }),
        )
        .unwrap();
      const eye = [0, 6, 7] as const;
      world
        .spawn(
          { component: Transform, data: { pos: eye, quat: lookAtQuat(eye, [0, 0, 0]) } },
          {
            component: Camera,
            data: perspective({ fov: 1, near: 0.1, far: 80, aspect: width / height }),
          },
        )
        .unwrap();
      const sun = world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: [-0.8, -1, -0.25],
            intensity: 4,
            castShadow: true,
            mapSize: 1024,
            cascadeCount: 3,
            shadowDistance: 47,
          },
        })
        .unwrap();
      const receiver = world
        .spawn(
          { component: Transform, data: { pos: [0, -0.1, 0] } },
          { component: MeshFilter, data: { assetHandle: floor } },
          { component: MeshRenderer, data: { materials: [stone] } },
          { component: ShadowParticipation, data: { cast: false, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      const caster = world
        .spawn(
          { component: Transform, data: { pos: [1, 2, 0] } },
          { component: MeshFilter, data: { assetHandle: ball } },
          { component: MeshRenderer, data: { materials: [stone] } },
          { component: ShadowParticipation, data: { cast: true, receive: false } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      const options = {
        enabled: true,
        clipmapLevels: 3,
        maxPhysicalPages: 2048,
        firstLevelExtent: 32,
        maxRasterWindows: 128,
        attributionStats: true,
        captureProjectedShadow: true,
      } as const;
      let ticket = 0;
      const draw = async (virtual: boolean) => {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        host
          .renderWorld(world, {
            width,
            height,
            renderPath: 'forward',
            mrtGBuffer: true,
            contactShadows: false,
            hwrtDirectionalShadow: false,
            clusterLod: { enabled: true, targetPixelsPerEdge: 1, shadowTargetPixelsPerEdge: 3 },
            virtualShadowMap: virtual ? options : false,
            elapsedSeconds: ticket / 60,
            deltaSeconds: 1 / 60,
            readbackTicketId: ++ticket,
          })
          .unwrap();
        const rb = (await host.readbackTicket(ticket)).unwrap();
        return {
          pixels: new Uint8Array(rb.pixels),
          passes: [...host.getExecutedPassNames()],
          stats: await host.readVirtualShadowMapTelemetry(),
        };
      };
      for (const atlas of [false, true]) {
        if (atlas) {
          const ink = assets.create(Materials.decal({ baseColor: [0.75, 0.12, 0.1, 1] })).unwrap();
          world
            .spawn(
              { component: Transform, data: { pos: [3, 0, 1], scale: [1, 1, 1] } },
              {
                component: ProjectedDecal,
                data: { material: ink, opacity: 1, normalOpacity: 0, roughnessOpacity: 0 },
              },
            )
            .unwrap();
        }
        const label = atlas ? 'atlas' : 'direct';
        const csm = await draw(false);
        const cold = await draw(true);
        const projection = (await host.readVirtualShadowMapAttribution())?.projectedShadow;
        savePngIfRequested(`${label}-csm.png`, width, height, csm.pixels);
        savePngIfRequested(`${label}-vsm.png`, width, height, cold.pixels);
        if (VERIFY_DIR && projection) {
          savePngIfRequested(`${label}-projection.png`, width, height, projection.rgba);
          const visibility = projection.rgba.slice();
          for (let px = 0; px < visibility.length; px += 4) {
            visibility[px + 1] = visibility[px + 2] = visibility[px] ?? 0;
            visibility[px + 3] = 255;
          }
          savePngIfRequested(`${label}-visibility.png`, width, height, visibility);
        }
        expect(csm.passes.filter((p) => p.startsWith('standard-shadow-csm-'))).toHaveLength(3);
        expect(cold.passes.some((p) => p.includes('shadow-csm'))).toBe(false);
        expect(cold.passes.includes('forward-screen-compose')).toBe(atlas);
        expect(cold.passes).toContain('vsm-directional-projection');
        expect(cold.stats?.clusterOutputCount).toBeGreaterThan(0);
        expect(cold.stats?.unmappedPixels).toBe(0);
        expect(cold.stats?.clusterWindowOverflowCount).toBe(0);
        expect(cold.stats?.windowOverflowCount).toBe(0);
        expect(cold.stats?.vsmSampledPixels).toBe(cold.stats?.receiverPixels);
        expect(projection?.width).toBe(width);
        const hit = await draw(true);
        expect(hit.stats?.hitPages).toBeGreaterThan(0);
        expect(hit.stats?.dirtySlotsCleared).toBe(0);
        expect(hit.stats?.clusterOutputCount).toBe(0);
        world.set(caster, Transform, { pos: [-1, 2, 0] }).unwrap();
        const moved = await draw(true);
        expect(moved.stats?.invalidatedRedrawPages).toBeGreaterThan(0);
        expect(moved.stats?.bidirectionalConsistencyErrors).toBe(0);
        world.set(caster, Transform, { pos: [1, 2, 0] }).unwrap();
        world.set(caster, ShadowParticipation, { cast: false }).unwrap();
        const unshadowed = await draw(true);
        // Only casting changed. Compare the same floor pixels with and without occlusion.
        let dark = 0,
          matched = 0;
        for (let i = 0; i < cold.pixels.length; i += 4) {
          if ((unshadowed.pixels[i] ?? 0) - (cold.pixels[i] ?? 0) > 32) {
            dark++;
            if ((unshadowed.pixels[i] ?? 0) - (csm.pixels[i] ?? 0) > 32) matched++;
          }
        }
        if (VERIFY_DIR) {
          writeFileSync(
            join(VERIFY_DIR, `${label}-stats.json`),
            JSON.stringify(
              {
                width,
                height,
                dark,
                matched,
                csm: csm.passes,
                vsm: cold.passes,
                cold: cold.stats,
                hit: hit.stats,
                moved: moved.stats,
                disabledCaster: unshadowed.stats,
              },
              null,
              2,
            ),
          );
          savePngIfRequested(`${label}-moved.png`, width, height, moved.pixels);
          savePngIfRequested(`${label}-disabled-caster.png`, width, height, unshadowed.pixels);
        }
        expect(dark).toBeGreaterThan(150);
        expect(matched / dark).toBeGreaterThan(0.8);
        world.set(caster, ShadowParticipation, { cast: true }).unwrap();
      }

      // With both surface receivers disabled, only the froxel illumination
      // can respond to the caster. Let temporal history settle on each side.
      world.set(receiver, ShadowParticipation, { cast: false, receive: false }).unwrap();
      world
        .spawn({
          component: VolumetricFog,
          data: {
            light: sun,
            sampling: VolumetricFogSamplingValue.uniform,
            boundsMin: [-5, 0, -5],
            boundsMax: [5, 4, 5],
            extinction: [0.24, 0.24, 0.24],
            albedo: [0.95, 0.82, 0.64],
            anisotropy: 0.2,
            maxDistance: 40,
          },
        })
        .unwrap();
      const fog = async (cast: boolean) => {
        world.set(caster, ShadowParticipation, { cast, receive: false }).unwrap();
        for (let i = 0; i < 4; ++i) await draw(true);
        const f = await draw(true);
        expect(f.passes).toContain('volume-inject');
        expect(f.passes).toContain('vsm-directional-projection');
        expect(f.stats?.unmappedPixels).toBe(0);
        savePngIfRequested(cast ? 'fog-shadow.png' : 'fog-lit.png', width, height, f.pixels);
        return f.pixels;
      };
      const shadowed = await fog(true);
      const lit = await fog(false);
      let occluded = 0;
      for (let px = 0; px < lit.length; px += 4) {
        if ((lit[px] ?? 0) - (shadowed[px] ?? 0) > 3) ++occluded;
      }
      expect(occluded).toBeGreaterThan(50);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('verifies Mode D Cluster Page-Window Culling, tiny-pool & worklist overflow inside VSM, pool resize, debug modes, and recover()', async () => {
    const width = 160;
    const height = 120;
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 1024,
    }).unwrap();

    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });

      const boughFine = createCurvedIrregularBridgeMesh({
        spanSegments: 64,
        crossSegments: 12,
      });
      const boughBuilt = buildClusterLod(boughFine, {
        targetClusterTriangles: 32,
        maxClusterTriangles: 64,
      }).unwrap();
      const boughHandle = assets
        .create({
          ...boughFine,
          clusterLod: boughBuilt.bytes,
        } satisfies MeshAsset)
        .unwrap();

      const pavementHandle = assets.create(createBoxGeometry(11, 0.4, 11).unwrap()).unwrap();
      const moverHandle = assets.create(createSphereGeometry(0.55, 16, 12).unwrap()).unwrap();
      const stoneMat = assets
        .create(
          Materials.standard({
            baseColor: [0.76, 0.75, 0.72, 1],
            roughness: 0.88,
            metallic: 0.0,
          }),
        )
        .unwrap();
      const barkMat = assets
        .create(
          Materials.standard({
            baseColor: [0.42, 0.3, 0.2, 1],
            roughness: 0.82,
            metallic: 0.0,
            doubleSided: true,
          }),
        )
        .unwrap();

      const eye: readonly [number, number, number] = [0, 5.2, 4.5];
      const target: readonly [number, number, number] = [0, 0, -3.2];
      world
        .spawn(
          {
            component: Transform,
            data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, target) },
          },
          {
            component: Camera,
            data: perspective({
              fov: Math.PI / 2.8,
              near: 0.1,
              far: 80,
              aspect: width / height,
            }),
          },
        )
        .unwrap();

      const rawSun = [-0.14, -0.9, -0.41] as const;
      const sunLen = Math.hypot(rawSun[0], rawSun[1], rawSun[2]);
      const sunDir = [rawSun[0] / sunLen, rawSun[1] / sunLen, rawSun[2] / sunLen] as const;
      const sun = world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: Float32Array.from(sunDir),
            color: Float32Array.of(1.0, 0.98, 0.94),
            intensity: 4.0,
            castShadow: true,
            cascadeCount: 2,
            mapSize: 1024,
            shadowDistance: 28,
            shadowFilter: DirectionalShadowFilterValue.pcf3,
          },
        })
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, -0.2, -2.5) } },
          { component: MeshFilter, data: { assetHandle: pavementHandle } },
          { component: MeshRenderer, data: { materials: [stoneMat] } },
          { component: ShadowParticipation, data: { cast: false, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      // Two separated Cluster LOD boughs (left & right, scaled cleanly) + one small dynamic mover on the far right
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: Float32Array.of(-3.8, 2.0, -3.2),
              scale: Float32Array.of(0.04, 0.04, 0.04),
            },
          },
          { component: MeshFilter, data: { assetHandle: boughHandle } },
          { component: MeshRenderer, data: { materials: [barkMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: Float32Array.of(3.6, 2.0, -3.2),
              scale: Float32Array.of(0.04, 0.04, 0.04),
            },
          },
          { component: MeshFilter, data: { assetHandle: boughHandle } },
          { component: MeshRenderer, data: { materials: [barkMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      const mover = world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(3.8, 1.4, -1.8) } },
          { component: MeshFilter, data: { assetHandle: moverHandle } },
          { component: MeshRenderer, data: { materials: [barkMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      let ticketSeq = 100;
      const runMode = async (
        clusterLod: boolean,
        vsm: Parameters<KernelRenderHost['renderWorld']>[1]['virtualShadowMap'],
        elapsed: number,
        renderPath: 'forward' | 'deferred' = 'deferred',
      ) => {
        propagateTransforms(world);
        const ticket = ticketSeq++;
        host
          .renderWorld(world, {
            width,
            height,
            renderPath,
            clusterLod: clusterLod
              ? { enabled: true, targetPixelsPerEdge: 1.5, shadowTargetPixelsPerEdge: 1.5 }
              : false,
            virtualShadowMap: vsm,
            readbackTicketId: ticket,
            elapsedSeconds: elapsed,
            deltaSeconds: 0.016,
          })
          .unwrap();
        const rb = (await host.readbackTicket(ticket)).unwrap();
        const tel = await host.readVirtualShadowMapTelemetry();
        return {
          pixels: new Uint8Array(rb.pixels),
          vsmDiag: host.getVirtualShadowMapDiagnostics(),
          clDiag: host.getClusterLodDiagnostics(),
          tel,
        };
      };

      // Mode C vs Mode D cold-start visual equivalence
      const baseVsm = {
        enabled: true,
        firstLevelExtent: 48,
        maxPhysicalPages: 1024,
        maxRasterWindows: 32,
      } as const;
      const modeC = await runMode(false, baseVsm, 0.016);
      await runMode(false, false, 0.02); // retire cleanly before Mode D cold start
      const modeD = await runMode(true, baseVsm, 0.032);

      expect(modeD.vsmDiag?.active).toBe(true);
      expect(modeD.vsmDiag?.clusterInstanceCandidateCount).toBe(2);
      expect(modeD.vsmDiag?.clusterInputCandidateCount).toBeGreaterThan(20);
      expect(modeD.tel?.clusterOutputCount).toBeGreaterThan(0);
      expect(modeD.tel?.bidirectionalConsistencyErrors).toBe(0);
      const cdDiff = computeRoiDiff(modeC.pixels, modeD.pixels, width, 10, 150, 24, 114);
      expect(cdDiff.meanAbsDiff).toBeLessThan(0.025);

      // Localized dirty window on right side -> left bough clusters are window-culled!
      world.set(mover, Transform, { pos: Float32Array.of(4.0, 1.4, -2.0) }).unwrap();
      const localized = await runMode(true, baseVsm, 0.048);
      expect(localized.tel?.clusterInputCount).toBeGreaterThan(0);
      expect(localized.tel?.clusterOutputCount).toBeLessThan(
        localized.vsmDiag?.clusterInputCandidateCount,
      );

      // Tiny physical page pool (2 pages) -> overflow inside VSM, 0 bidirectional errors, 0 black holes
      const tinyPool = await runMode(
        true,
        { enabled: true, firstLevelExtent: 24, maxPhysicalPages: 2, maxRasterWindows: 4 },
        0.064,
      );
      expect(tinyPool.tel?.missingPages).toBeGreaterThan(0);
      expect(tinyPool.tel?.coarseSampledPixels).toBeGreaterThan(0);
      expect(tinyPool.tel?.unmappedPixels).toBe(0);
      expect(tinyPool.tel?.outsideClipmapPixels).toBe(0);
      expect(tinyPool.tel?.vsmSampledPixels).toBe(tinyPool.tel?.receiverPixels);
      expect(tinyPool.tel?.bidirectionalConsistencyErrors).toBe(0);
      expect(tinyPool.vsmDiag?.replacementPeakBytes).toBeGreaterThan(tinyPool.vsmDiag?.poolBytes);
      const tinyPoolDiff = computeRoiDiff(modeD.pixels, tinyPool.pixels, width, 10, 150, 24, 114);
      expect(tinyPoolDiff.meanAbsDiff).toBeLessThan(0.035);

      // Tiny cluster window work-list capacity (96 indices = 32 tris).
      const tinyWorklist = await runMode(
        true,
        {
          enabled: true,
          firstLevelExtent: 48,
          maxPhysicalPages: 1024,
          maxRasterWindows: 32,
          maxWindowClusterIndices: 96,
        },
        0.08,
      );
      expect(tinyWorklist.tel?.clusterWindowOverflowCount).toBeGreaterThan(0);
      expect(tinyWorklist.tel?.bidirectionalConsistencyErrors).toBe(0);

      // Restore full capacity -> previously rolled-back pages re-render cleanly (0 false cache hits!)
      const recoveredPool = await runMode(true, baseVsm, 0.096);
      expect(recoveredPool.tel?.missingPages).toBe(0);
      expect(recoveredPool.tel?.clusterWindowOverflowCount).toBe(0);
      expect(recoveredPool.tel?.unmappedPixels).toBe(0);
      const recDiff = computeRoiDiff(
        localized.pixels,
        recoveredPool.pixels,
        width,
        10,
        150,
        24,
        114,
      );
      expect(recDiff.meanAbsDiff).toBeLessThan(0.01);

      // All 4 VSM debug viewport modes render distinct non-empty overlays
      const debugModes = ['vsm-pages', 'vsm-slots', 'vsm-invalidation', 'vsm-fallback'] as const;
      const debugImages: Uint8Array[] = [];
      for (const dm of debugModes) {
        const dbg = await runMode(true, { ...baseVsm, debugMode: dm }, 0.112);
        expect(dbg.vsmDiag?.debugMode).toBe(dm);
        const luma = measureRoiLuma(dbg.pixels, width, 16, 144, 24, 108);
        expect(luma.meanLuma).toBeGreaterThan(0.04);
        savePngIfRequested(`stage2-debug-${dm}.png`, width, height, dbg.pixels);
        debugImages.push(dbg.pixels);
      }
      expect(
        computeRoiDiff(
          debugImages[0] ?? new Uint8Array(0),
          debugImages[3] ?? new Uint8Array(0),
          width,
          16,
          144,
          24,
          108,
        ).meanAbsDiff,
      ).toBeGreaterThan(0.02);

      // Fog requests the entire outer level, including pages beyond the surface receivers.
      await runMode(false, false, 0.144);
      world
        .spawn({
          component: VolumetricFog,
          data: {
            light: sun,
            sampling: VolumetricFogSamplingValue.uniform,
            boundsMin: [-5, 0, -5],
            boundsMax: [5, 4, 5],
            extinction: [0.24, 0.24, 0.24],
            albedo: [0.95, 0.82, 0.64],
            anisotropy: 0.2,
            maxDistance: 40,
          },
        })
        .unwrap();
      // A separate clustered caster fits the budget in the same outer window.
      const box = createBoxGeometry(1, 1, 1).unwrap();
      const boxHandle = assets
        .create({
          ...box,
          clusterLod: buildClusterLod(box).unwrap().bytes,
        } satisfies MeshAsset)
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(12, 2, -8) } },
          { component: MeshFilter, data: { assetHandle: boxHandle } },
          { component: MeshRenderer, data: { materials: [stoneMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: false } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      const pressure = { ...baseVsm, maxWindowClusterIndices: 96, attributionStats: true };
      const cold = await runMode(true, pressure, 0.16);
      const stats = await host.readVirtualShadowMapAttribution();
      if (VERIFY_DIR) {
        writeFileSync(
          join(VERIFY_DIR, 'stage2-mixed-overflow.json'),
          JSON.stringify(stats, null, 2),
        );
      }
      const partial = stats?.windows.find(
        (w) => w.level === 'outer' && w.rolledBackByOverflow && w.clusterInstancesEmitted > 0,
      );
      expect(partial?.copiedIndices).toBe(box.indices?.length);
      expect(partial?.clusterPairFailures?.indexLimit).toBeGreaterThan(0);
      expect(partial?.writablePageCount).toBeGreaterThan(0);
      expect(stats?.outer.indexOverflowRollbackPages).toBeGreaterThan(0);
      expect(stats?.outer.servedPages).toBeGreaterThan(0);
      expect(cold.tel?.bidirectionalConsistencyErrors).toBe(0);

      // Only complete pages can hit. Retry every missing page, including after pressure lifts.
      const retry = await runMode(true, pressure, 0.176);
      expect(retry.tel?.outerHitPages).toBe(stats?.outer.servedPages);
      expect(retry.tel?.outerIndexOverflowRollbackPages).toBe(
        stats?.outer.indexOverflowRollbackPages,
      );
      const restored = await runMode(true, { ...baseVsm, attributionStats: true }, 0.192);
      expect(restored.tel?.outerHitPages).toBe(stats?.outer.servedPages);
      expect(restored.tel?.missingPages).toBe(0);
      expect(restored.tel?.unmappedPixels).toBe(0);
      expect(restored.tel?.bidirectionalConsistencyErrors).toBe(0);

      // Fog requests every outer page. Reproduce the indexed failure at
      // 65536 words, retry missing pages via references, then verify reuse.
      await runMode(false, false, 0.224);
      const { mesh, clusterLod } = createDenseCaster();
      const dense = world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(20, 5, -9) } },
          {
            component: MeshFilter,
            data: { assetHandle: assets.create({ ...mesh, clusterLod }).unwrap() },
          },
          { component: MeshRenderer, data: { materials: [stoneMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: false } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      const options = { ...baseVsm, clipmapLevels: 2 as const, attributionStats: true };
      const enabled = { ...options, fineClusterReferences: true };
      const indexed = await runMode(true, { ...enabled, maxWindowClusterIndices: 65536 }, 0.24);
      expect(indexed.tel?.outerIndexOverflowRollbackPages).toBeGreaterThan(0);
      expect((await host.readVirtualShadowMapAttribution())?.outer.cluster.referenceBytes).toBe(0);
      const pulled = await runMode(true, enabled, 0.256);
      const snapshot = await host.readVirtualShadowMapAttribution();
      expect(snapshot?.outer.cluster.referenceBytes).toBeGreaterThanOrEqual(191 * 8);
      expect(snapshot?.outer.cluster.duplicatedTriangles).toBeGreaterThanOrEqual(24320);
      expect(pulled.tel?.outerHitPages).toBe(
        256 - (indexed.tel?.outerIndexOverflowRollbackPages ?? 0),
      );
      expect(pulled.tel?.missingPages).toBe(0);
      expect(pulled.tel?.bidirectionalConsistencyErrors).toBe(0);
      const cached = await runMode(true, enabled, 0.272);
      expect(cached.tel?.outerHitPages).toBe(256);
      expect((await host.readVirtualShadowMapAttribution())?.outer.cluster.referenceBytes).toBe(0);

      // Compare the actual page contents in virtual order (slot assignment may
      // change). Only the dense caster switches to the regular mesh path.
      const virtualDepth = async (diag: typeof cached.vsmDiag, levels: 2 | 3) => {
        const read = host.renderer.kernel.assets?.readBuffer;
        if (!read || !diag?.buffers) throw new Error('Missing VSM buffers');
        const entries = (128 * (levels - 1) + 16) * 128;
        const table = await read(diag.buffers.pageTableBuffer, entries * 4);
        const pool = await read(diag.buffers.depthPoolBuffer, diag.poolBytes);
        if (!table || !pool) throw new Error('Missing depth readback');
        const pages = new Uint32Array(table.buffer, table.byteOffset, entries);
        const digest = createHash('sha256');
        const bytes = 128 * 128 * 4;
        const outer = (levels - 1) * 128 * 128;
        for (const [page, id] of pages.entries()) {
          if (page >= outer && page % 128 >= 16) continue;
          if (page < outer && !id) continue;
          if (!id || id * bytes > pool.byteLength) throw new Error('Invalid depth page');
          digest.update(Uint32Array.of(page));
          digest.update(pool.subarray((id - 1) * bytes, id * bytes));
        }
        return digest.digest('hex');
      };
      const pulledDepth = await virtualDepth(cached.vsmDiag, 2);
      await runMode(false, false, 0.288);
      const regularHandle = assets.create(mesh).unwrap();
      world.set(dense, MeshFilter, { assetHandle: regularHandle }).unwrap();
      const regular = await runMode(true, options, 0.304);
      expect(await virtualDepth(regular.vsmDiag, 2)).toBe(pulledDepth);

      // Bring the same caster into the fine levels. A failed window must retry
      // its pages while complete pages remain eligible for cache hits.
      await runMode(false, false, 0.306);
      world.set(dense, Transform, { pos: Float32Array.of(0, 2.8, -1.5) }).unwrap();
      world
        .set(dense, MeshFilter, { assetHandle: assets.create({ ...mesh, clusterLod }).unwrap() })
        .unwrap();
      const three = {
        ...options,
        clipmapLevels: 3,
        firstLevelExtent: 32,
        maxPhysicalPages: 2048,
        maxRasterWindows: 128,
      } as const;
      const fine = { ...three, fineClusterReferences: true };
      const limited = await runMode(true, three, 0.308, 'forward');
      expect(limited.tel?.nearIndexOverflowRollbackPages).toBeGreaterThan(0);
      expect(limited.tel?.middleIndexOverflowRollbackPages).toBeGreaterThan(0);
      expect(limited.tel?.outerIndexOverflowRollbackPages).toBeGreaterThan(0);
      const complete = await runMode(true, fine, 0.31, 'forward');
      const attribution = await host.readVirtualShadowMapAttribution();
      expect(attribution?.near.cluster.referenceBytes).toBeGreaterThan(0);
      expect(attribution?.middle?.cluster.referenceBytes).toBeGreaterThan(0);
      expect(attribution?.outer.cluster.referenceBytes).toBeGreaterThan(0);
      expect(complete.tel?.hitPages).toBe(limited.tel?.servedPages);
      expect(complete.tel?.missingPages).toBe(0);
      expect(complete.tel?.bidirectionalConsistencyErrors).toBe(0);
      const repeat = await runMode(true, fine, 0.312, 'forward');
      expect(repeat.tel?.hitPages).toBe(complete.tel?.requestedPages);
      const fineDepth = await virtualDepth(repeat.vsmDiag, 3);
      await runMode(false, false, 0.314);
      world.set(dense, MeshFilter, { assetHandle: regularHandle }).unwrap();
      const full = await runMode(true, fine, 0.316, 'forward');
      expect(await virtualDepth(full.vsmDiag, 3)).toBe(fineDepth);

      // Device-loss recovery (`host.renderer.recover()`) drops stale handles & cold-starts cleanly
      const origRecover = kernel.recoverDevice;
      (kernel as { recoverDevice?: () => { ok: true; value: number } }).recoverDevice = () =>
        origRecover !== undefined
          ? (origRecover.call(kernel) as { ok: true; value: number })
          : { ok: true, value: 2 };
      const recGen = host.renderer.recover();
      expect(recGen.ok).toBe(true);
      const postRecover = await runMode(true, baseVsm, 0.32);
      expect(postRecover.vsmDiag?.lifecycle.deviceRecoveryResets).toBe(1);
      expect(postRecover.tel?.bidirectionalConsistencyErrors).toBe(0);
      expect(postRecover.tel?.unmappedPixels).toBe(0);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it.skipIf(SKIP_DAWN)(
    'verifies P0/P1 hardening: dynamic maxRasterWindows 4->32, submit-failure rollback, shadow-only material edits, distant-mover culling, and 20-instance Cluster LOD <= 128 MiB + concurrent overflow',
    async () => {
      const width = 128;
      const height = 96;
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: 1024,
      }).unwrap();

      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const boughFine = createCurvedIrregularBridgeMesh({ spanSegments: 48, crossSegments: 10 });
        const boughBuilt = buildClusterLod(boughFine, {
          targetClusterTriangles: 32,
          maxClusterTriangles: 64,
        }).unwrap();
        const boughHandle = assets
          .create({ ...boughFine, clusterLod: boughBuilt.bytes } satisfies MeshAsset)
          .unwrap();
        const groundHandle = assets.create(createBoxGeometry(10, 0.4, 10).unwrap()).unwrap();
        const boxHandle = assets.create(createBoxGeometry(0.9, 0.9, 0.9).unwrap()).unwrap();

        const stoneMat = assets
          .create(Materials.standard({ baseColor: [0.75, 0.75, 0.72, 1], roughness: 0.85 }))
          .unwrap();
        const barkMat = assets
          .create(
            Materials.standard({
              baseColor: [0.45, 0.32, 0.22, 1],
              roughness: 0.8,
              doubleSided: true,
            }),
          )
          .unwrap();

        const eye: readonly [number, number, number] = [0, 5.5, 5.0];
        const target: readonly [number, number, number] = [0, 0, -3.0];
        world
          .spawn(
            {
              component: Transform,
              data: { pos: Float32Array.from(eye), quat: lookAtQuat(eye, target) },
            },
            {
              component: Camera,
              data: perspective({
                fov: Math.PI / 2.7,
                near: 0.1,
                far: 1200,
                aspect: width / height,
              }),
            },
          )
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: Float32Array.of(-0.15, -0.9, -0.4),
              color: Float32Array.of(1, 0.98, 0.95),
              intensity: 4.0,
              castShadow: true,
              cascadeCount: 2,
              mapSize: 1024,
              shadowDistance: 32,
              shadowFilter: DirectionalShadowFilterValue.pcf3,
            },
          })
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: Float32Array.of(0, -0.2, -3.0) } },
            { component: MeshFilter, data: { assetHandle: groundHandle } },
            { component: MeshRenderer, data: { materials: [stoneMat] } },
            { component: ShadowParticipation, data: { cast: false, receive: true } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        // 20 overlapping Cluster LOD instances inside the near layer + 2 regular movers (near & distant)
        for (let i = 0; i < 20; i++) {
          const gx = (i % 5) * 1.3 - 2.6;
          const gz = -1.8 - Math.floor(i / 5) * 1.1;
          world
            .spawn(
              {
                component: Transform,
                data: {
                  pos: Float32Array.of(gx, 1.8 + (i % 3) * 0.25, gz),
                  scale: Float32Array.of(0.035, 0.035, 0.035),
                },
              },
              { component: MeshFilter, data: { assetHandle: boughHandle } },
              { component: MeshRenderer, data: { materials: [barkMat] } },
              { component: ShadowParticipation, data: { cast: true, receive: true } },
              { component: Visibility, data: { state: VisibilityStateValue.visible } },
            )
            .unwrap();
        }
        const directMat = assets
          .create(Materials.standard({ baseColor: [0.5, 0.3, 0.2, 1], roughness: 0.8 }))
          .unwrap();
        host
          .registerMaterial({
            key: String(Number(directMat)),
            baseColor: [0.5, 0.3, 0.2, 1],
            roughness: 0.8,
          })
          .unwrap();
        const nearBox = world
          .spawn(
            { component: Transform, data: { pos: Float32Array.of(-1.2, 1.2, -2.2) } },
            { component: MeshFilter, data: { assetHandle: boxHandle } },
            { component: MeshRenderer, data: { materials: [directMat] } },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
        const farBox = world
          .spawn(
            { component: Transform, data: { pos: Float32Array.of(600, 2, -600) } },
            { component: MeshFilter, data: { assetHandle: boxHandle } },
            { component: MeshRenderer, data: { materials: [barkMat] } },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();

        let nextTicket = 1;
        const step = async (
          vsm: boolean | Record<string, unknown> | undefined,
          t: number,
          maxShadowInstances = 64,
        ) => {
          propagateTransforms(world);
          const ticket = nextTicket++;
          host
            .renderWorld(world, {
              width,
              height,
              renderPath: 'deferred',
              clusterLod: { enabled: true, maxShadowInstances },
              virtualShadowMap: vsm as never,
              readbackTicketId: ticket,
              elapsedSeconds: t,
              deltaSeconds: 0.016,
            })
            .unwrap();
          (await host.readbackTicket(ticket)).unwrap();
          return {
            diag: host.getVirtualShadowMapDiagnostics(),
            tel: vsm ? await host.readVirtualShadowMapTelemetry() : undefined,
          };
        };

        // P0-1 + P0-5: Start with maxRasterWindows=4, then dynamically grow to maxRasterWindows=32 across 20 Cluster LOD instances
        const f4 = await step(
          { enabled: true, firstLevelExtent: 48, maxPhysicalPages: 1024, maxRasterWindows: 4 },
          0.016,
        );
        expect(f4.diag?.clusterInstanceCandidateCount).toBe(20);
        expect(f4.diag?.activeBufferBytes).toBeLessThan(128 * 1024 * 1024);
        expect(f4.tel?.bidirectionalConsistencyErrors).toBe(0);

        const f32 = await step(
          { enabled: true, firstLevelExtent: 48, maxPhysicalPages: 1024, maxRasterWindows: 32 },
          0.032,
        );
        expect(f32.tel?.bidirectionalConsistencyErrors).toBe(0);
        expect(f32.tel?.unmappedPixels).toBe(0);

        // P1-1: Pure PBR roughness/albedo edit via ensureMaterial/registerMaterial does NOT dirty CSM or VSM pages
        host
          .registerMaterial({
            key: String(Number(directMat)),
            baseColor: [0.82, 0.22, 0.15, 1],
            roughness: 0.25,
            metallic: 0.4,
          })
          .unwrap();
        const nonShadowMatEdit = await step(
          { enabled: true, firstLevelExtent: 48, maxPhysicalPages: 1024, maxRasterWindows: 32 },
          0.048,
        );
        expect(nonShadowMatEdit.diag?.invalidationReasons).toEqual([]);
        expect(nonShadowMatEdit.tel?.invalidatedRedrawPages).toBe(0);
        expect(nonShadowMatEdit.tel?.allocatedPages).toBe(0);

        // Shadow-affecting doubleSided/cullMode edit on directMat DOES invalidate localized VSM pages
        host
          .registerMaterial({
            key: String(Number(directMat)),
            baseColor: [0.82, 0.22, 0.15, 1],
            roughness: 0.25,
            metallic: 0.4,
            doubleSided: true,
          })
          .unwrap();
        const shadowMatEdit = await step(
          { enabled: true, firstLevelExtent: 48, maxPhysicalPages: 1024, maxRasterWindows: 32 },
          0.056,
        );
        expect(shadowMatEdit.diag?.invalidationReasons).toContain('bounds-update');
        expect(shadowMatEdit.tel?.invalidatedRedrawPages).toBeGreaterThan(0);

        // P1-2: Distant mover outside near layer does not invalidate or overflow near layer
        world.set(farBox, Transform, { pos: Float32Array.of(640, 2, -640) }).unwrap();
        const farMove = await step(
          { enabled: true, firstLevelExtent: 48, maxPhysicalPages: 1024, maxRasterWindows: 32 },
          0.064,
        );
        expect(farMove.tel?.invalidatedRedrawPages).toBe(0);

        // P0-3: Simulate submitFrame failure after moving nearBox -> pending invalidation survives to next frame!
        world.set(nearBox, Transform, { pos: Float32Array.of(1.1, 1.2, -2.0) }).unwrap();
        propagateTransforms(world);
        const origBegin = kernel.beginFrame.bind(kernel);
        let failOnce = true;
        kernel.beginFrame = ((...args: Parameters<typeof origBegin>) => {
          if (failOnce) {
            failOnce = false;
            return {
              ok: false as const,
              error: {
                kind: 'kernel-backend-failed' as const,
                operation: 'mockBeginFrameFailureAfterPrepare',
                expected: 'ok',
                actual: 'injected',
              },
            };
          }
          return origBegin(...args);
        }) as typeof kernel.beginFrame;

        const failedRes = host.renderWorld(world, {
          width,
          height,
          renderPath: 'deferred',
          clusterLod: { enabled: true, maxShadowInstances: 64 },
          virtualShadowMap: {
            enabled: true,
            firstLevelExtent: 48,
            maxPhysicalPages: 1024,
            maxRasterWindows: 32,
          },
          elapsedSeconds: 0.08,
          deltaSeconds: 0.016,
        });
        expect(failedRes.ok).toBe(false);

        const afterRetry = await step(
          { enabled: true, firstLevelExtent: 48, maxPhysicalPages: 1024, maxRasterWindows: 32 },
          0.096,
        );
        expect(afterRetry.diag?.invalidationReasons).toContain('bounds-update');
        expect(afterRetry.tel?.invalidatedRedrawPages).toBeGreaterThan(0);
        expect(afterRetry.tel?.bidirectionalConsistencyErrors).toBe(0);

        // P0-2: Concurrent multi-instance cluster window overflow across 20 instances -> atomic single-winner rollback, 0 consistency errors
        host.renderer.invalidateShadowCache();
        const overflowFrame = await step(
          {
            enabled: true,
            firstLevelExtent: 48,
            maxPhysicalPages: 1024,
            maxRasterWindows: 32,
            maxWindowClusterIndices: 48,
          },
          0.112,
        );
        expect(overflowFrame.tel?.clusterWindowOverflowCount).toBeGreaterThan(0);
        expect(overflowFrame.tel?.bidirectionalConsistencyErrors).toBe(0);

        const recovered = await step(
          { enabled: true, firstLevelExtent: 48, maxPhysicalPages: 1024, maxRasterWindows: 32 },
          0.128,
        );
        expect(recovered.tel?.clusterWindowOverflowCount).toBe(0);
        expect(recovered.tel?.unmappedPixels).toBe(0);
        expect(recovered.tel?.bidirectionalConsistencyErrors).toBe(0);

        // One over-budget instance should not force every admitted mesh back to full geometry,
        // and crossing mixed: false -> true must stay cached with partial invalidation only.
        const mixed = await step(
          { enabled: true, firstLevelExtent: 48, maxPhysicalPages: 1024, maxRasterWindows: 32 },
          0.144,
          19,
        );
        expect(mixed.diag?.cacheMode).toBe('cached');
        expect(mixed.diag?.fullLayerInvalidated).toBe(false);
        expect(mixed.diag?.clusterInstanceCandidateCount).toBe(19);
        expect(mixed.diag?.regularCasterCandidateCount).toBe(
          (recovered.diag?.regularCasterCandidateCount ?? 0) + 1,
        );
        expect(mixed.tel?.hitPages).toBeGreaterThan(0);
        expect(mixed.tel?.clusterOutputCount).toBeGreaterThan(0);
        expect(mixed.tel?.unmappedPixels).toBe(0);
        expect(mixed.tel?.bidirectionalConsistencyErrors).toBe(0);

        // Changing the admitted subset (including mixed: true -> false) still leaves unrelated resident pages valid.
        const options = {
          enabled: true,
          firstLevelExtent: 48,
          maxPhysicalPages: 1024,
          maxRasterWindows: 32,
        };
        for (const [time, limit, expectedCluster] of [
          [0.16, 18, 18],
          [0.176, 19, 19],
          [0.184, 64, 20],
        ] as const) {
          const changed = await step(options, time, limit);
          expect(changed.diag?.cacheMode).toBe('cached');
          expect(changed.diag?.fullLayerInvalidated).toBe(false);
          expect(changed.diag?.clusterInstanceCandidateCount).toBe(expectedCluster);
          expect(changed.tel?.hitPages).toBeGreaterThan(0);
          expect(changed.tel?.invalidatedRedrawPages).toBeGreaterThan(0);
          expect(changed.tel?.unmappedPixels).toBe(0);
          expect(changed.tel?.bidirectionalConsistencyErrors).toBe(0);
        }
        const still = await step(options, 0.192, 64);
        expect(still.tel?.dirtySlotsCleared).toBe(0);
        expect(still.tel?.activeWindowCount).toBe(0);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    },
  );

  it('preserves scroll-invariant physical VSM depth pages and receiver shadow projection across clipmap shifts (cached reuse vs fresh redraw)', {
    timeout: 60_000,
  }, async () => {
    const width = 160;
    const height = 120;
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 2048,
    }).unwrap();

    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });

      const floorMesh = assets.create(createBoxGeometry(20, 0.4, 20).unwrap()).unwrap();
      const beamMesh = assets.create(createBoxGeometry(3.8, 0.45, 0.55).unwrap()).unwrap();
      const pillarMesh = assets.create(createBoxGeometry(0.65, 3.2, 0.65).unwrap()).unwrap();
      const sphereSource = createSphereGeometry(0.85, 24, 18).unwrap();
      const sphereMesh = assets
        .create({
          ...sphereSource,
          clusterLod: buildClusterLod(sphereSource, {
            targetClusterTriangles: 32,
            maxClusterTriangles: 64,
          }).unwrap().bytes,
        })
        .unwrap();

      const stoneMat = assets
        .create(
          Materials.standard({
            baseColor: [0.76, 0.75, 0.72, 1],
            roughness: 0.88,
            metallic: 0.0,
          }),
        )
        .unwrap();
      const casterMat = assets
        .create(
          Materials.standard({
            baseColor: [0.46, 0.34, 0.24, 1],
            roughness: 0.8,
            metallic: 0.0,
          }),
        )
        .unwrap();

      const rawSun = [-0.31, -0.87, -0.38] as const;
      const sunLen = Math.hypot(rawSun[0], rawSun[1], rawSun[2]);
      const sunDir = [rawSun[0] / sunLen, rawSun[1] / sunLen, rawSun[2] / sunLen] as const;
      const sunEntity = world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: Float32Array.from(sunDir),
            color: Float32Array.of(1.0, 0.98, 0.94),
            intensity: 4.0,
            castShadow: true,
            cascadeCount: 3,
            mapSize: 2048,
            shadowDistance: 48,
            shadowFilter: DirectionalShadowFilterValue.pcf3,
            shadowBiasMode: 0,
          },
        })
        .unwrap();

      const cam = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: Float32Array.of(0, 5.2, 5.5),
              quat: lookAtQuat([0, 5.2, 5.5], [0, 0, -2.5]),
            },
          },
          {
            component: Camera,
            data: perspective({
              fov: Math.PI / 3,
              near: 0.1,
              far: 120,
              aspect: width / height,
            }),
          },
        )
        .unwrap();

      // Static receiver floor + multi-page static casters (regular + Cluster LOD).
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(0, -0.2, -2.5) } },
          { component: MeshFilter, data: { assetHandle: floorMesh } },
          { component: MeshRenderer, data: { materials: [stoneMat] } },
          { component: ShadowParticipation, data: { cast: false, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      for (const [x, y, z] of [
        [-1.4, 1.6, -2.8],
        [2.1, 1.6, -4.1],
        [-3.2, 1.6, -5.0],
        [0.6, 1.6, -1.2],
        [0.5, 1.8, -10.2],
      ] as const) {
        world
          .spawn(
            { component: Transform, data: { pos: Float32Array.of(x, y, z) } },
            { component: MeshFilter, data: { assetHandle: pillarMesh } },
            { component: MeshRenderer, data: { materials: [casterMat] } },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
            { component: Visibility, data: { state: VisibilityStateValue.visible } },
          )
          .unwrap();
      }
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(-0.4, 2.35, -3.1) } },
          { component: MeshFilter, data: { assetHandle: beamMesh } },
          { component: MeshRenderer, data: { materials: [casterMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: Float32Array.of(1.5, 1.85, -2.2) } },
          { component: MeshFilter, data: { assetHandle: sphereMesh } },
          { component: MeshRenderer, data: { materials: [casterMat] } },
          { component: ShadowParticipation, data: { cast: true, receive: true } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();

      const vsmOpts = {
        enabled: true,
        clipmapLevels: 3 as const,
        firstLevelExtent: 48,
        maxPhysicalPages: 2048,
        maxRasterWindows: 128,
        captureProjectedShadow: true,
      };

      let nextTicket = 1;
      const renderAt = async (
        eye: readonly [number, number, number],
        target: readonly [number, number, number],
        elapsed: number,
      ) => {
        world
          .set(cam, Transform, {
            pos: Float32Array.from(eye),
            quat: lookAtQuat(eye, target),
          })
          .unwrap();
        propagateTransforms(world);
        const ticket = nextTicket++;
        host
          .renderWorld(world, {
            width,
            height,
            renderPath: 'deferred',
            clusterLod: { enabled: true },
            virtualShadowMap: vsmOpts,
            readbackTicketId: ticket,
            elapsedSeconds: elapsed,
            deltaSeconds: 0.016,
          })
          .unwrap();
        const rb = (await host.readbackTicket(ticket)).unwrap();
        const diag = host.getVirtualShadowMapDiagnostics();
        const tel = await host.readVirtualShadowMapTelemetry();
        const attr = await host.readVirtualShadowMapAttribution();
        return {
          pixels: new Uint8Array(rb.pixels),
          projectedRgba: attr?.projectedShadow?.rgba
            ? new Uint8Array(attr.projectedShadow.rgba)
            : undefined,
          diag,
          tel,
        };
      };

      const snapshotVsmBuffers = async (
        diag: NonNullable<ReturnType<typeof host.getVirtualShadowMapDiagnostics>>,
      ) => {
        const bufs = diag.buffers;
        const readBuf = host.renderer.kernel.assets?.readBuffer;
        if (!bufs || !readBuf) throw new Error('Missing VSM buffers or readBuffer');
        const tableEntries = 2 * VSM_PAGE_TABLE_DIM * VSM_PAGE_TABLE_DIM + 16 * VSM_PAGE_TABLE_DIM;
        const tableBytes = await readBuf(bufs.pageTableBuffer, tableEntries * 4);
        const flagsBytes = await readBuf(bufs.pageFlagsBuffer, tableEntries * 4);
        const poolBytes = await readBuf(bufs.depthPoolBuffer, diag.poolBytes);
        if (!tableBytes || !flagsBytes || !poolBytes) {
          throw new Error('Failed to read VSM GPU buffers');
        }
        return {
          pageTable: new Uint32Array(
            tableBytes.buffer,
            tableBytes.byteOffset,
            tableEntries,
          ).slice(),
          pageFlags: new Uint32Array(
            flagsBytes.buffer,
            flagsBytes.byteOffset,
            tableEntries,
          ).slice(),
          depthPool: new Uint32Array(
            poolBytes.buffer,
            poolBytes.byteOffset,
            poolBytes.byteLength >>> 2,
          ).slice(),
        };
      };

      const scrollPath: readonly (readonly [
        readonly [number, number, number],
        readonly [number, number, number],
      ])[] = [
        [
          [1.85, 5.2, 4.1],
          [0.5, 0, -3.5],
        ],
        [
          [3.45, 5.2, 6.4],
          [1.1, 0, -3.0],
        ],
        [
          [-2.25, 5.2, 3.65],
          [-0.4, 0, -3.4],
        ],
      ];

      const measureScrollParity = async (shadowBiasMode: 0 | 1, tBase: number) => {
        world
          .set(sunEntity, DirectionalLight, {
            direction: Float32Array.from(sunDir),
            color: Float32Array.of(1.0, 0.98, 0.94),
            intensity: 4.0,
            castShadow: true,
            cascadeCount: 3,
            mapSize: 2048,
            shadowDistance: 48,
            shadowFilter: DirectionalShadowFilterValue.pcf3,
            shadowBiasMode,
          })
          .unwrap();
        host.invalidateVirtualShadowMap('all');

        // 1. Cold-start at P0, then scroll across multiple clipmap page shifts P0 -> P1 -> P2 -> P3.
        const cold = await renderAt([0, 5.2, 5.5], [0, 0, -3.2], tBase);
        expect(cold.diag?.active).toBe(true);
        const gen0 = cold.diag?.projectionGeneration;

        let cached = cold;
        let totalNearShift = 0;
        let totalMiddleShift = 0;
        for (let i = 0; i < scrollPath.length; i++) {
          const step = scrollPath[i];
          if (!step) continue;
          cached = await renderAt(step[0], step[1], tBase + (i + 1) * 0.016);
          expect(cached.diag?.projectionGeneration).toBe(gen0);
          expect(cached.diag?.cacheMode).toBe('cached');
          expect(cached.diag?.fullLayerInvalidated).toBe(false);
          totalNearShift +=
            Math.abs(cached.diag?.deltaPageX ?? 0) + Math.abs(cached.diag?.deltaPageY ?? 0);
          totalMiddleShift +=
            Math.abs(cached.diag?.middleDeltaPageX ?? 0) +
            Math.abs(cached.diag?.middleDeltaPageY ?? 0);
        }
        expect(totalNearShift).toBeGreaterThanOrEqual(8);
        expect(totalMiddleShift).toBeGreaterThanOrEqual(4);
        expect(cached.tel?.hitPages).toBeGreaterThan(0);
        expect(cached.tel?.unmappedPixels).toBe(0);
        expect(cached.tel?.bidirectionalConsistencyErrors).toBe(0);
        if (!cached.diag || !cached.projectedRgba) throw new Error('Missing cached VSM snapshot');
        const cachedSnap = await snapshotVsmBuffers(cached.diag);

        // 2. Fresh full-redraw control at the EXACT SAME final scrolled camera pose P3.
        host.invalidateVirtualShadowMap('all');
        const finalPose = scrollPath[scrollPath.length - 1];
        if (!finalPose) throw new Error('Missing final pose');
        const fresh = await renderAt(finalPose[0], finalPose[1], tBase + 0.08);
        expect(fresh.diag?.fullLayerInvalidated).toBe(true);
        expect(fresh.tel?.hitPages).toBe(0);
        expect(fresh.tel?.allocatedPages).toBe(fresh.tel?.requestedPages);
        expect(fresh.tel?.unmappedPixels).toBe(0);
        if (!fresh.diag || !fresh.projectedRgba) throw new Error('Missing fresh VSM snapshot');
        const freshSnap = await snapshotVsmBuffers(fresh.diag);

        // 3. Compare EVERY cached-hit virtual page's raw 128x128 u32 depth words against fresh redraw.
        const pageDiff = compareCachedVsFreshVsmPages(cachedSnap, freshSnap);
        // 4. Compare receiver shadow projection output (16-bit visibility + final lit RGB).
        const projDiff = compareProjectedShadowVisibility(
          cached.projectedRgba,
          fresh.projectedRgba,
        );
        const finalDiff = computeRoiDiff(cached.pixels, fresh.pixels, width, 0, width, 0, height);
        return {
          ...pageDiff,
          ...projDiff,
          finalMeanAbsDiff: finalDiff.meanAbsDiff,
        };
      };

      // Pass A: Production receiver-plane geometric caster bias (regular + Cluster LOD across all 3 levels).
      const autoStats = await measureScrollParity(0, 0.016);
      const autoDiag = JSON.stringify(autoStats);
      const maxAutoTieBreakTexels = Math.max(4, Math.floor(autoStats.nonZeroTexels * 1e-5));
      expect(autoStats.comparedHitPages, autoDiag).toBeGreaterThan(0);
      expect(autoStats.levelNonZero[0], autoDiag).toBeGreaterThan(100);
      expect(autoStats.levelNonZero[1], autoDiag).toBeGreaterThan(100);
      expect(autoStats.levelNonZero[2], autoDiag).toBeGreaterThan(100);
      // Level 2 has zero clipmap shift across this scroll path so its cached pages stay 0-ULP bit-exact.
      // Scrolled levels 0 and 1 shift inside 8x8 raster windows; viewport-origin plane-equation
      // interpolation (e.g. Lavapipe/llvmpipe and desktop GPUs) can round float32 depth by <= 8 ULP,
      // and frustum clipping on triangles straddling an 8x8 raster window seam in software rasterizers
      // (without hardware guardbands) can flip isolated pixel-center tie-breaks (<= 0.001% of texels).
      expect(autoStats.levelDiffTexels[2], autoDiag).toBe(0);
      expect(autoStats.edgeFlipTexels, autoDiag).toBeLessThanOrEqual(maxAutoTieBreakTexels);
      expect(autoStats.levelEdgeFlipTexels[1], autoDiag).toBe(0);
      expect(autoStats.levelEdgeFlipTexels[2], autoDiag).toBe(0);
      // Isolated dpdx/dpdy crease tie-breaks stay <= 0.001% of non-zero texels across all levels.
      expect(autoStats.ulpHist.u17_plus, autoDiag).toBeLessThanOrEqual(maxAutoTieBreakTexels);
      expect(autoStats.projVisDiffPixels, autoDiag).toBe(0);
      expect(autoStats.maxProjVisQ16Diff, autoDiag).toBe(0);
      expect(autoStats.finalMeanAbsDiff, autoDiag).toBe(0);

      // Pass B: Constant bias (raw hardware/software in.pos.z, zero dpdx/dpdy crease tie-break).
      const constStats = await measureScrollParity(1, 0.2);
      const constDiag = JSON.stringify(constStats);
      const maxConstTieBreakTexels = Math.max(4, Math.floor(constStats.nonZeroTexels * 1e-5));
      expect(constStats.comparedHitPages, constDiag).toBeGreaterThan(0);
      expect(constStats.levelDiffTexels[2], constDiag).toBe(0);
      expect(constStats.edgeFlipTexels, constDiag).toBeLessThanOrEqual(maxConstTieBreakTexels);
      expect(constStats.levelEdgeFlipTexels[1], constDiag).toBe(0);
      expect(constStats.levelEdgeFlipTexels[2], constDiag).toBe(0);
      // Viewport-origin plane interpolation across shifted 1024x1024 raster windows bounds raw
      // depth rounding within <= 4 ULP across >99.999% of texels and strictly <= 16 ULP (~5e-7)
      // even at software-clipped L0 window seams (zero >16 ULP diffs across Metal/Lavapipe/4080).
      expect(constStats.maxUlpDiff, constDiag).toBeLessThanOrEqual(16);
      expect(constStats.levelMaxUlpDiff[0], constDiag).toBeLessThanOrEqual(16);
      expect(constStats.levelMaxUlpDiff[1], constDiag).toBeLessThanOrEqual(8);
      expect(constStats.ulpHist.u5_16, constDiag).toBeLessThanOrEqual(maxConstTieBreakTexels);
      expect(constStats.ulpHist.u17_plus, constDiag).toBe(0);
      // With zero geometric caster bias, an isolated software-clipped L0 seam texel can perturb
      // at most one 3x3 PCF tap (ceil(65535 / 9) = 7282) on its immediate neighborhood.
      expect(constStats.projVisDiffPixels, constDiag).toBeLessThanOrEqual(
        Math.max(16, Math.floor(width * height * 1e-3)),
      );
      expect(constStats.maxProjVisQ16Diff, constDiag).toBeLessThanOrEqual(Math.ceil(65535 / 9) + 1);
      expect(constStats.finalMeanAbsDiff, constDiag).toBeLessThanOrEqual(1e-3);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
