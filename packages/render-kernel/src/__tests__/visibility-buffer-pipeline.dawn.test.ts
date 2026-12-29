import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildFrameModel,
  decodeTape,
  kernelDeviceRecorder,
  openReplay,
  summarizePasses,
} from '@forgeax/engine-rhi-debug';
import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelStandardFrameInput,
  type KernelStandardLightInput,
  type KernelStandardRenderObjectInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshChannels,
  packKernelMeshVertices,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';
import {
  buildVisibilityBenchmarkWorkload,
  evaluateVisibilityParityMetrics,
} from './visibility-buffer-parity-helpers.js';

const EVIDENCE_DIR = '/tmp/visibility-buffer-v1-evidence';
const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const GPU_TEXTURE_USAGE_STORAGE_BINDING = 0x10;

function makeTransform(
  tx: number,
  ty: number,
  tz: number,
  sx = 1,
  sy = 1,
  sz = 1,
  rotZ = 0,
): Float32Array {
  const c = Math.cos(rotZ);
  const s = Math.sin(rotZ);
  return new Float32Array([
    c * sx,
    s * sx,
    0,
    0,
    -s * sy,
    c * sy,
    0,
    0,
    0,
    0,
    sz,
    0,
    tx,
    ty,
    tz,
    1,
  ]);
}

function buildCameraMatrices(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  aspect: number,
  fovDeg = 52,
  near = 0.1,
  far = 40,
): { view: Float32Array; proj: Float32Array; viewProj: Float32Array } {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective((fovDeg * Math.PI) / 180, aspect, near, far, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { view, proj, viewProj };
}

function buildPixelExactQuadInClip(
  x0: number,
  y0: number,
  w: number,
  h: number,
  screenW: number,
  screenH: number,
  depthNdc = 0.5,
): { vertices: Float32Array; indices: Uint16Array } {
  const lx = (x0 / screenW) * 2 - 1;
  const rx = ((x0 + w) / screenW) * 2 - 1;
  const ty = 1 - (y0 / screenH) * 2;
  const by = 1 - ((y0 + h) / screenH) * 2;
  const vertices = packKernelMeshVertices(
    [lx, by, depthNdc, rx, by, depthNdc, rx, ty, depthNdc, lx, ty, depthNdc],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 1, 1, 0, 1],
  );
  return { vertices, indices: new Uint16Array([0, 1, 2, 0, 2, 3]) };
}

function buildMultiSubmeshAndHighTriMesh(): {
  submeshVerts: Float32Array;
  submeshIndices: Uint16Array;
  highTriVerts: Float32Array;
  highTriIndices: Uint32Array;
} {
  // 3 dummy vertices (0..2) so signed baseVertex (+3 and -2) + odd firstIndex (3) are exercised.
  const positions: number[] = [99, 99, 99, 99, 99, 99, 99, 99, 99];
  const normals: number[] = [0, 0, 1, 0, 0, 1, 0, 0, 1];
  const uvs: number[] = [0, 0, 0, 0, 0, 0];
  // Shared-vertex quad A (vertices 3..6)
  positions.push(-0.9, -0.7, 0, -0.1, -0.7, 0, -0.1, 0.7, 0, -0.9, 0.7, 0);
  normals.push(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1);
  uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
  // Shared-vertex quad B (vertices 7..10)
  positions.push(0.1, -0.7, 0, 0.9, -0.7, 0, 0.9, 0.7, 0, 0.1, 0.7, 0);
  normals.push(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1);
  uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
  const submeshVerts = packKernelMeshVertices(positions, normals, uvs);
  // Padding 3 indices (0..2) so firstIndex = 3 is odd!
  // Submesh 0: firstIndex=3, indexCount=6, baseVertex=+3 -> local indices 0,1,2,0,2,3 -> actual verts 3..6
  // Submesh 1: firstIndex=9, indexCount=6, baseVertex=-2 -> local indices 9,10,11,9,11,12 -> actual verts 7..10
  const submeshIndices = new Uint16Array([0, 0, 0, 0, 1, 2, 0, 2, 3, 9, 10, 11, 9, 11, 12]);

  // 14x10 grid = 280 triangles -> covers triId 0, 127, 128, 255, 256!
  const cols = 15;
  const rows = 11;
  const hp: number[] = [];
  const hn: number[] = [];
  const hu: number[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      hp.push(-0.95 + (c / (cols - 1)) * 1.9, -0.85 + (r / (rows - 1)) * 1.7, 0);
      hn.push(0, 0, 1);
      hu.push(c / (cols - 1), r / (rows - 1));
    }
  }
  const hi: number[] = [];
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const v0 = r * cols + c;
      const v1 = v0 + 1;
      const v2 = v0 + cols;
      const v3 = v2 + 1;
      hi.push(v0, v1, v3, v0, v3, v2);
    }
  }
  return {
    submeshVerts,
    submeshIndices,
    highTriVerts: packKernelMeshVertices(hp, hn, hu),
    highTriIndices: new Uint32Array(hi),
  };
}

async function readU32Buffer(
  readBuffer: ((id: number, size: number) => Promise<Uint8Array | undefined>) | undefined,
  id: number,
  wordCount: number,
): Promise<Uint32Array> {
  if (readBuffer === undefined) throw new Error('kernel.assets.readBuffer unavailable');
  const bytes = await readBuffer(id, Math.max(4, wordCount * 4));
  if (bytes === undefined) throw new Error(`readBuffer(${id}) returned undefined`);
  return new Uint32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
}

const DEFAULT_LIGHTS: readonly KernelStandardLightInput[] = [
  {
    kind: 'directional',
    direction: [0.25, -0.4, -0.88],
    color: [1.0, 0.97, 0.92],
    intensity: 2.6,
  },
];

interface Unit1InspBuffers {
  readonly drawRowCount: number;
  readonly binCount: number;
  readonly drawRowsBuffer: number;
  readonly binMetaBuffer: number;
  readonly indirectArgsBuffer: number;
  readonly workBuffer: number;
}

async function verifyUnit1PixelTraceback(
  readBuffer: ((id: number, size: number) => Promise<Uint8Array | undefined>) | undefined,
  insp: Unit1InspBuffers,
  width: number,
  height: number,
  primMode: string | undefined,
  hitPx: Uint32Array,
  maskPx: Uint32Array,
  gbufA: Uint32Array,
  gbufC: Uint32Array,
  vbOut: Uint8Array,
): Promise<void> {
  const drawRows = await readU32Buffer(readBuffer, insp.drawRowsBuffer, insp.drawRowCount * 4);
  const binMetas = await readU32Buffer(readBuffer, insp.binMetaBuffer, insp.binCount * 4);
  const indirectArgs = await readU32Buffer(readBuffer, insp.indirectArgsBuffer, insp.binCount * 4);
  const pixelWorks = await readU32Buffer(readBuffer, insp.workBuffer, width * height);

  let tracePixel = -1;
  for (let p = 0; p < width * height; p++) {
    if ((hitPx[p * 2] ?? 0) === 3) {
      tracePixel = p;
      break;
    }
  }
  expect(tracePixel).toBeGreaterThanOrEqual(0);

  const drawId1 = hitPx[tracePixel * 2] ?? 0;
  const triInDraw = hitPx[tracePixel * 2 + 1] ?? 0;
  const maskVal = maskPx[tracePixel] ?? 0;
  expect(maskVal).toBe(drawId1);

  const rowBase = (drawId1 - 1) * 4;
  const rowBin = drawRows[rowBase] ?? 0;
  const metaBase = rowBin * 4;
  const binStart = binMetas[metaBase] ?? 0;
  const binCount = binMetas[metaBase + 1] ?? 0;
  const binGx = binMetas[metaBase + 2] ?? 0;
  expect(binCount).toBeGreaterThan(0);

  const binSlice = pixelWorks.subarray(binStart, binStart + binCount);
  expect(Array.from(binSlice)).toContain(tracePixel);

  const indBase = rowBin * 4;
  expect(indirectArgs[indBase]).toBe(binGx);
  expect(
    (indirectArgs[indBase] ?? 0) * (indirectArgs[indBase + 1] ?? 0) * 64,
  ).toBeGreaterThanOrEqual(binCount);

  const litRgba = Array.from(vbOut.slice(tracePixel * 4, tracePixel * 4 + 4));
  await writeFile(
    join(EVIDENCE_DIR, 'unit1-single-pixel-traceback.json'),
    JSON.stringify(
      {
        primMode,
        pixelLinear: tracePixel,
        pixelX: tracePixel % width,
        pixelY: Math.floor(tracePixel / width),
        hit: { drawId1Based: drawId1, triangleInDraw: triInDraw },
        mask: maskVal,
        drawRow: {
          bin: rowBin,
          meshSlice: drawRows[rowBase + 1],
          instanceRow: drawRows[rowBase + 2],
          materialRow: drawRows[rowBase + 3],
        },
        binMeta: { start: binStart, count: binCount, gx: binGx },
        indirectArgs: Array.from(indirectArgs.slice(indBase, indBase + 4)),
        gbufferA: gbufA[tracePixel],
        gbufferC: gbufC[tracePixel],
        litRgba8: litRgba,
      },
      null,
      2,
    ),
  );
}

describe('Visibility Buffer v1 — Real Engine Units 1-4 Dawn WebGPU & RHI Verification', {
  timeout: 180_000,
}, () => {
  it('Unit 1: shared vertices, odd firstIndex, signed baseVertex, multi-submesh, multi-instance, triId 0..256, moving occluder, LOD switch, primitive-index vs manual-index exact parity & single-pixel traceback', async () => {
    await mkdir(EVIDENCE_DIR, { recursive: true });
    const recording = kernelDeviceRecorder();
    const kernel = await createOwnedHeadlessKernel(recording.observer);
    const deviceErrors: string[] = [];
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const width = 96;
      const height = 72;
      const cam = buildCameraMatrices([0, 0, 2.5], [0, 0, 0], width / height);
      const geom = buildMultiSubmeshAndHighTriMesh();

      renderer
        .ensureMesh({
          key: 'multi-sub',
          vertices: geom.submeshVerts,
          indices: geom.submeshIndices,
          submeshes: [
            { firstIndex: 3, indexCount: 6, baseVertex: 3 },
            { firstIndex: 9, indexCount: 6, baseVertex: -2 },
          ],
        })
        .unwrap();
      renderer
        .ensureMesh({
          key: 'grid-280',
          vertices: geom.highTriVerts,
          indices: geom.highTriIndices,
        })
        .unwrap();
      renderer
        .ensureMesh({
          key: 'lod1-proxy',
          vertices: packKernelMeshVertices(
            [-0.7, -0.7, 0, 0.7, -0.7, 0, 0.7, 0.7, 0, -0.7, 0.7, 0],
            [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
            [0, 0, 1, 0, 1, 1, 0, 1],
          ),
          indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
        })
        .unwrap();

      renderer
        .ensureMaterial({ key: 'mat-red', baseColor: [0.9, 0.2, 0.15, 1], roughness: 0.4 })
        .unwrap();
      renderer
        .ensureMaterial({ key: 'mat-blue', baseColor: [0.15, 0.45, 0.92, 1], roughness: 0.35 })
        .unwrap();
      renderer
        .ensureMaterial({ key: 'mat-grid', baseColor: [0.25, 0.85, 0.35, 1], roughness: 0.5 })
        .unwrap();

      const makeObjects = (
        occluderX: number,
        useLod1: boolean,
      ): KernelStandardRenderObjectInput[] => [
        {
          entityId: 10,
          meshKey: useLod1 ? 'lod1-proxy' : 'grid-280',
          materialKey: 'mat-grid',
          worldMatrix: makeTransform(0, 0, -0.4, 1.1, 1.1, 1),
        },
        {
          entityId: 11,
          meshKey: 'multi-sub',
          submeshIndex: 0,
          materialKey: 'mat-red',
          worldMatrix: makeTransform(occluderX, -0.25, 0.2, 0.55, 0.55, 1),
        },
        {
          entityId: 12,
          meshKey: 'multi-sub',
          submeshIndex: 1,
          materialKey: 'mat-blue',
          worldMatrix: makeTransform(occluderX, 0.3, 0.25, 0.55, 0.55, 1),
        },
        // Second instance of submesh 0
        {
          entityId: 13,
          meshKey: 'multi-sub',
          submeshIndex: 0,
          materialKey: 'mat-red',
          worldMatrix: makeTransform(-occluderX * 0.6, 0.35, 0.15, 0.4, 0.4, 1),
        },
      ];

      // 1a. Verify high-triangle mesh exposes exact triangle IDs 0, 127, 128, 255, 256 in Hit.g
      const gridOnlyFrame = (
        manualRaster: boolean,
        outTicket: number,
        hitTicket: number,
        maskTicket: number,
      ): KernelStandardFrameInput => ({
        width,
        height,
        deferredPath: true,
        compactGbuffer: true,
        visibilityBuffer: true,
        visibilityForceManualIndexRaster: manualRaster,
        camera: {
          viewProj: cam.viewProj,
          view: cam.view,
          proj: cam.proj,
          position: [0, 0, 2.5],
          clearColor: [0.02, 0.03, 0.05, 1],
          tonemap: 'none',
          exposure: 1.0,
        },
        lights: DEFAULT_LIGHTS,
        objects: [
          {
            entityId: 10,
            meshKey: 'grid-280',
            materialKey: 'mat-grid',
            worldMatrix: makeTransform(0, 0, 0.1, 1.25, 1.25, 1),
          },
        ],
        readbackTicketId: outTicket,
        visibilityHitReadbackTicketId: hitTicket,
        visibilityMaskReadbackTicketId: maskTicket,
      });

      renderer.renderFrame(gridOnlyFrame(false, 101, 102, 103)).unwrap();
      const primMode = renderer.getVisibilityBufferDiagnostics()?.rasterMode;
      const hitPrimBytes = (await renderer.readbackTicket(102)).unwrap().pixels;
      const maskPrimBytes = (await renderer.readbackTicket(103)).unwrap().pixels;
      await renderer.readbackTicket(101);
      const hitPrim = new Uint32Array(
        hitPrimBytes.buffer,
        hitPrimBytes.byteOffset,
        width * height * 2,
      );
      const maskPrim = new Uint32Array(
        maskPrimBytes.buffer,
        maskPrimBytes.byteOffset,
        width * height,
      );

      const seenTris = new Set<number>();
      for (let p = 0; p < width * height; p++) {
        if ((hitPrim[p * 2] ?? 0) > 0) {
          seenTris.add(hitPrim[p * 2 + 1] ?? 0);
        }
      }
      for (const expectedTri of [0, 127, 128, 255, 256]) {
        expect(seenTris.has(expectedTri), `Hit.g must observe triId=${expectedTri}`).toBe(true);
      }

      // Compare primitive-index vs manual-index rasterization pixel-by-pixel!
      renderer.renderFrame(gridOnlyFrame(true, 104, 105, 106)).unwrap();
      expect(renderer.getVisibilityBufferDiagnostics()?.rasterMode).toBe('manual-index');
      const hitManBytes = (await renderer.readbackTicket(105)).unwrap().pixels;
      const maskManBytes = (await renderer.readbackTicket(106)).unwrap().pixels;
      await renderer.readbackTicket(104);
      const hitMan = new Uint32Array(
        hitManBytes.buffer,
        hitManBytes.byteOffset,
        width * height * 2,
      );
      const maskMan = new Uint32Array(maskManBytes.buffer, maskManBytes.byteOffset, width * height);
      expect(Array.from(hitMan)).toEqual(Array.from(hitPrim));
      expect(Array.from(maskMan)).toEqual(Array.from(maskPrim));

      // 1b. Multi-submesh + multi-instance + moving occluder + LOD switch + RHI single-pixel traceback
      for (const [stepIdx, [occX, lod1]] of [
        [-0.25, false],
        [0.35, false],
        [0.35, true],
      ].entries()) {
        const objs = makeObjects(occX as number, lod1 as boolean);
        const baseTicket = 200 + stepIdx * 20;

        // Reference standard Compact Deferred
        renderer
          .renderFrame({
            width,
            height,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: false,
            camera: {
              viewProj: cam.viewProj,
              view: cam.view,
              proj: cam.proj,
              position: [0, 0, 2.5],
              clearColor: [0.02, 0.03, 0.05, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: DEFAULT_LIGHTS,
            objects: objs,
            readbackTicketId: baseTicket,
          })
          .unwrap();
        const refOut = (await renderer.readbackTicket(baseTicket)).unwrap().pixels;

        // Candidate Visibility Buffer Compact Deferred (capture .rhitape on step 0)
        let step0Capture: ReturnType<typeof recording.recorder.captureFrame> | undefined;
        if (stepIdx === 0) {
          step0Capture = recording.recorder.captureFrame();
          (await recording.recorder.frameBoundary()).unwrap();
        }
        renderer
          .renderFrame({
            width,
            height,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: true,
            camera: {
              viewProj: cam.viewProj,
              view: cam.view,
              proj: cam.proj,
              position: [0, 0, 2.5],
              clearColor: [0.02, 0.03, 0.05, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: DEFAULT_LIGHTS,
            objects: objs,
            readbackTicketId: baseTicket + 1,
            visibilityHitReadbackTicketId: baseTicket + 2,
            visibilityMaskReadbackTicketId: baseTicket + 3,
            visibilityGbufferReadbackTickets: [
              baseTicket + 4,
              baseTicket + 5,
              baseTicket + 6,
              baseTicket + 7,
            ],
          })
          .unwrap();

        const vbOut = (await renderer.readbackTicket(baseTicket + 1)).unwrap().pixels;
        const hitPx = new Uint32Array(
          (await renderer.readbackTicket(baseTicket + 2)).unwrap().pixels.buffer,
        );
        const maskPx = new Uint32Array(
          (await renderer.readbackTicket(baseTicket + 3)).unwrap().pixels.buffer,
        );
        const gbufA = new Uint32Array(
          (await renderer.readbackTicket(baseTicket + 4)).unwrap().pixels.buffer,
        );
        const gbufC = new Uint32Array(
          (await renderer.readbackTicket(baseTicket + 6)).unwrap().pixels.buffer,
        );
        for (const extraT of [baseTicket + 5, baseTicket + 7]) {
          await renderer.readbackTicket(extraT);
        }

        const parity = evaluateVisibilityParityMetrics({
          width,
          height,
          channels: 4,
          reference: refOut,
          candidate: vbOut,
          referenceHit: hitPx,
          candidateHit: hitPx,
          backgroundLeakEpsilon: 0,
        });
        expect(parity.backgroundLeakPixels).toBe(0);
        expect(parity.foreground.mae).toBeLessThan(1.5);

        if (stepIdx === 0 && step0Capture !== undefined) {
          (await recording.recorder.frameBoundary()).unwrap();
          const captured = (await step0Capture).unwrap();
          await writeFile(join(EVIDENCE_DIR, 'unit1-visibility-dawn.rhitape'), captured.bytes);

          const insp = renderer.getVisibilityBufferInspectionBuffers();
          expect(insp).toBeDefined();
          if (insp !== undefined) {
            await verifyUnit1PixelTraceback(
              kernel.assets.readBuffer?.bind(kernel.assets),
              insp,
              width,
              height,
              primMode,
              hitPx,
              maskPx,
              gbufA,
              gbufC,
              vbOut,
            );
          }
        }
      }

      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('Unit 2: fixed-value binning invariants across empty screen, full coverage, odd 127x93, 1-pixel bin, same mesh 2 materials, 63/64/65 work items, and 4K 3840x2160 single-bin 2D indirect dispatch (>65535 groups)', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const deviceErrors: string[] = [];
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const readBuf = kernel.assets.readBuffer?.bind(kernel.assets);

    try {
      const fullQuad = buildPixelExactQuadInClip(0, 0, 100, 100, 100, 100, 0.5);
      renderer.ensureMesh({ key: 'full', ...fullQuad }).unwrap();
      renderer.ensureMaterial({ key: 'm0', baseColor: [0.8, 0.3, 0.2, 1] }).unwrap();
      renderer.ensureMaterial({ key: 'm1', baseColor: [0.2, 0.7, 0.4, 1] }).unwrap();
      renderer.ensureMaterial({ key: 'm2', baseColor: [0.2, 0.3, 0.9, 1] }).unwrap();

      const verifyBinningInvariants = async (
        w: number,
        h: number,
        objects: readonly KernelStandardRenderObjectInput[],
        expectedTotalVisible?: number,
        checkFullWorkUniqueness = true,
      ) => {
        renderer
          .renderFrame({
            width: w,
            height: h,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: true,
            visibilityBufferShadeMode: 'fixed-value',
            camera: {
              viewProj: IDENTITY,
              view: IDENTITY,
              proj: IDENTITY,
              position: [0, 0, 1],
              clearColor: [0.1, 0.2, 0.3, 1],
              tonemap: 'none',
            },
            lights: DEFAULT_LIGHTS,
            objects,
          })
          .unwrap();
        const diag = renderer.getVisibilityBufferDiagnostics();
        expect(diag?.active, JSON.stringify(diag)).toBe(true);
        const insp = renderer.getVisibilityBufferInspectionBuffers();
        expect(insp).toBeDefined();
        if (insp === undefined) throw new Error('missing inspection buffers');

        const state = await readU32Buffer(readBuf, insp.stateBuffer, 4);
        const allocator = state[0] ?? 0;
        const fault = state[1] ?? 0;
        expect(fault, `GPU fault flag must be 0 (${w}x${h})`).toBe(0);

        if (insp.binCount === 0) {
          expect(allocator).toBe(0);
          if (expectedTotalVisible !== undefined) expect(0).toBe(expectedTotalVisible);
          return {
            allocator,
            counts: new Uint32Array(0),
            metas: new Uint32Array(0),
            args: new Uint32Array(0),
          };
        }

        const counts = await readU32Buffer(readBuf, insp.countBuffer, insp.binCount);
        const cursors = await readU32Buffer(readBuf, insp.cursorBuffer, insp.binCount);
        const metas = await readU32Buffer(readBuf, insp.binMetaBuffer, insp.binCount * 4);
        const args = await readU32Buffer(readBuf, insp.indirectArgsBuffer, insp.binCount * 4);

        let sumCounts = 0;
        const intervals: Array<{ start: number; end: number }> = [];
        for (let b = 0; b < insp.binCount; b++) {
          const c = counts[b] ?? 0;
          const cur = cursors[b] ?? 0;
          expect(cur, `Cursor[${b}] must equal Count[${b}]`).toBe(c);
          const start = metas[b * 4] ?? 0;
          const metaCount = metas[b * 4 + 1] ?? 0;
          expect(metaCount).toBe(c);
          sumCounts += c;
          if (c > 0) intervals.push({ start, end: start + c });
        }
        expect(allocator).toBe(sumCounts);
        if (expectedTotalVisible !== undefined) {
          expect(sumCounts).toBe(expectedTotalVisible);
        }

        intervals.sort((a, b) => a.start - b.start);
        let cursorCheck = 0;
        for (const iv of intervals) {
          expect(iv.start).toBe(cursorCheck);
          cursorCheck = iv.end;
        }
        expect(cursorCheck).toBe(sumCounts);

        if (checkFullWorkUniqueness && sumCounts > 0) {
          const work = await readU32Buffer(readBuf, insp.workBuffer, sumCounts);
          const seen = new Set<number>();
          for (let i = 0; i < sumCounts; i++) {
            const q = work[i] ?? 0;
            expect(q).toBeLessThan(w * h);
            seen.add(q);
          }
          expect(seen.size).toBe(sumCounts);
        }
        return { allocator, counts, metas, args };
      };

      // 2.1 Empty screen
      await verifyBinningInvariants(64, 48, [], 0);

      // 2.2 Full-screen coverage + odd dimensions (127 x 93 = 11,811 pixels)
      await verifyBinningInvariants(
        127,
        93,
        [{ entityId: 1, meshKey: 'full', materialKey: 'm0', worldMatrix: IDENTITY }],
        127 * 93,
      );

      // 2.3 Single-pixel bin + same mesh with 2 different materials + exact 63 / 64 / 65 work items!
      const sw = 128;
      const sh = 64;
      const q1 = buildPixelExactQuadInClip(2, 2, 1, 1, sw, sh, 0.8); // 1 pixel!
      const q63 = buildPixelExactQuadInClip(10, 4, 9, 7, sw, sh, 0.7); // 9 * 7 = 63 pixels!
      const q64 = buildPixelExactQuadInClip(30, 4, 8, 8, sw, sh, 0.6); // 8 * 8 = 64 pixels!
      const q65 = buildPixelExactQuadInClip(50, 4, 13, 5, sw, sh, 0.5); // 13 * 5 = 65 pixels!
      renderer.ensureMesh({ key: 'px-1', ...q1 }).unwrap();
      renderer.ensureMesh({ key: 'px-63', ...q63 }).unwrap();
      renderer.ensureMesh({ key: 'px-64', ...q64 }).unwrap();
      renderer.ensureMesh({ key: 'px-65', ...q65 }).unwrap();
      renderer.ensureMaterial({ key: 'm3', baseColor: [0.9, 0.9, 0.2, 1] }).unwrap();

      const multiRes = await verifyBinningInvariants(
        sw,
        sh,
        [
          { entityId: 1, meshKey: 'px-1', materialKey: 'm0', worldMatrix: IDENTITY },
          { entityId: 2, meshKey: 'px-63', materialKey: 'm1', worldMatrix: IDENTITY },
          { entityId: 3, meshKey: 'px-64', materialKey: 'm2', worldMatrix: IDENTITY },
          { entityId: 4, meshKey: 'px-65', materialKey: 'm3', worldMatrix: IDENTITY },
        ],
        1 + 63 + 64 + 65,
      );
      expect(Array.from(multiRes.counts)).toEqual([1, 63, 64, 65]);

      // Same mesh ('px-64') drawn twice with 2 different materials ('m0', 'm1') at non-overlapping translations
      const sameMeshRes = await verifyBinningInvariants(
        sw,
        sh,
        [
          { entityId: 10, meshKey: 'px-64', materialKey: 'm0', worldMatrix: IDENTITY },
          {
            entityId: 11,
            meshKey: 'px-64',
            materialKey: 'm1',
            worldMatrix: makeTransform(0.5, 0, 0),
          },
        ],
        128,
      );
      expect(Array.from(sameMeshRes.counts)).toEqual([64, 64]);

      // 2.4 4K (3840 x 2160 = 8,294,400 pixels) single-bin 2D indirect dispatch (129,600 > 65,535 groups!)
      const res4k = await verifyBinningInvariants(
        3840,
        2160,
        [{ entityId: 99, meshKey: 'full', materialKey: 'm0', worldMatrix: IDENTITY }],
        3840 * 2160,
        false,
      );
      expect(res4k.counts[0]).toBe(3840 * 2160);
      expect(res4k.metas[2]).toBe(65535); // gx = min(129600, 65535) = 65535
      expect(res4k.args[0]).toBe(65535); // indirect gx = 65535
      expect(res4k.args[1]).toBe(2); // indirect gy = ceil(129600 / 65535) = 2
      expect(res4k.args[2]).toBe(1); // indirect gz = 1

      await writeFile(
        join(EVIDENCE_DIR, 'unit2-binning-and-4k-dispatch.json'),
        JSON.stringify(
          {
            odd127x93Pixels: 127 * 93,
            exactTailBinCounts: Array.from(multiRes.counts),
            sameMeshTwoMaterialsCounts: Array.from(sameMeshRes.counts),
            singleBin4K: {
              width: 3840,
              height: 2160,
              totalPixels: 3840 * 2160,
              count0: res4k.counts[0],
              meta0: Array.from(res4k.metas.subarray(0, 4)),
              indirectArgs0: Array.from(res4k.args.subarray(0, 4)),
            },
          },
          null,
          2,
        ),
      );

      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('Unit 3: multi-program, 2-texture-set, custom surface_v1, oblique checkerboard, near-plane w<=0 clip, mirrored det<0 normal map, emissive, moving camera parity & single-shader fallback for masked/unknown-derivative', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const deviceErrors: string[] = [];
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const workload = buildVisibilityBenchmarkWorkload('multi-material-showcase', {
        width: 128,
        height: 96,
      });
      for (const tex of workload.textures) renderer.ensureTexture(tex).unwrap();
      for (const mesh of workload.meshes) renderer.ensureMesh(mesh).unwrap();
      for (const mat of workload.materials) renderer.ensureMaterial(mat).unwrap();

      // Add a second texture set on the same Standard program + a Tier-1 iridescence program + a near-plane straddling triangle!
      // The asset bridge publishes the same explicit sampler on the material and its slot.
      const sampler = {
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        minFilter: 'linear',
        magFilter: 'linear',
        mipmapFilter: 'linear',
      } as const;
      renderer.ensureSampler('linear-repeat', sampler).unwrap();
      renderer
        .ensureMaterial({
          key: 'mat:show-standard-texB',
          samplerKey: 'linear-repeat',
          extendedMaps: {
            baseColorTexture: { textureKey: 'tex:albedo-b', samplerKey: 'linear-repeat', sampler },
          },
          baseColor: [1, 1, 1, 1],
          roughness: 0.35,
          metallic: 0.25,
          baseColorTextureKey: 'tex:albedo-b',
          normalTextureKey: 'tex:normal-wave',
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat:tier1-emissive',
          shadingModel: 'standard',
          triplanar: true,
          baseColor: [0.7, 0.75, 0.9, 1],
          roughness: 0.22,
          metallic: 0.6,
          emissive: [0.35, 0.12, 0.04],
          baseColorTextureKey: 'tex:albedo-a',
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat:fwd-iridescence',
          shadingModel: 'standard',
          baseColor: [0.65, 0.7, 0.95, 1],
          roughness: 0.2,
          metallic: 0.5,
          iridescence: 0.85,
        })
        .unwrap();

      // Near-plane straddling triangle: camera is around z ~ 4.2 looking toward z = 0, so z = +4.45 is BEHIND camera eye (w < 0)!
      const nearClipTri = packKernelMeshChannels(
        new Float32Array([-0.6, -0.8, 4.45, 0.8, -0.7, 0.5, 0.1, 0.85, -1.2]),
        new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        new Float32Array([0, 0, 3, 0, 1.5, 3]),
        new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
      );
      renderer
        .ensureMesh({
          key: 'mesh:near-clip-tri',
          vertices: nearClipTri.vertices,
          indices: new Uint16Array([0, 1, 2]),
        })
        .unwrap();

      const objects: KernelStandardRenderObjectInput[] = [
        ...workload.objects,
        {
          entityId: 20,
          meshKey: 'mesh:quad',
          materialKey: 'mat:show-standard-texB',
          worldMatrix: makeTransform(0.0, 0.75, -0.1, 0.65, 0.5, 1, 0.15),
        },
        {
          entityId: 21,
          meshKey: 'mesh:near-clip-tri',
          materialKey: 'mat:tier1-emissive',
          worldMatrix: IDENTITY,
        },
        {
          entityId: 22,
          meshKey: 'mesh:quad',
          materialKey: 'mat:fwd-iridescence',
          worldMatrix: makeTransform(1.05, 0.65, -0.2, 0.35, 0.35, 1, -0.2),
        },
      ];

      const trajectoryMetrics: Array<Record<string, unknown>> = [];
      let prevRefFrame: Uint8Array | undefined;
      let prevVbFrame: Uint8Array | undefined;
      let maxMotionDeltaDiff = 0;

      for (let step = 0; step < 4; step++) {
        const camX = -0.3 + step * 0.2;
        const camY = -0.55 + step * 0.12;
        const cam = buildCameraMatrices([camX, camY, 4.2], [0, 0, 0], 128 / 96);
        const baseT = 300 + step * 10;

        renderer
          .renderFrame({
            width: 128,
            height: 96,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: false,
            camera: {
              viewProj: cam.viewProj,
              view: cam.view,
              proj: cam.proj,
              position: [camX, camY, 4.2],
              clearColor: [0.03, 0.04, 0.06, 1],
              tonemap: 'aces',
              exposure: 1.0,
            },
            lights: workload.lights,
            objects,
            readbackTicketId: baseT,
          })
          .unwrap();
        const refPixels = (await renderer.readbackTicket(baseT)).unwrap().pixels;

        renderer
          .renderFrame({
            width: 128,
            height: 96,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: true,
            camera: {
              viewProj: cam.viewProj,
              view: cam.view,
              proj: cam.proj,
              position: [camX, camY, 4.2],
              clearColor: [0.03, 0.04, 0.06, 1],
              tonemap: 'aces',
              exposure: 1.0,
            },
            lights: workload.lights,
            objects,
            readbackTicketId: baseT + 1,
            visibilityHitReadbackTicketId: baseT + 2,
          })
          .unwrap();
        const vbDiag = renderer.getVisibilityBufferDiagnostics();
        expect(vbDiag?.active, JSON.stringify(vbDiag)).toBe(true);
        expect(
          vbDiag?.shaderProgramCount,
          JSON.stringify({ vbDiag, deviceErrors }),
        ).toBeGreaterThanOrEqual(3);
        expect(vbDiag?.finalBinCount).toBeGreaterThanOrEqual(4);

        const vbPixels = (await renderer.readbackTicket(baseT + 1)).unwrap().pixels;
        const hitWords = new Uint32Array(
          (await renderer.readbackTicket(baseT + 2)).unwrap().pixels.buffer,
        );

        const report = evaluateVisibilityParityMetrics({
          width: 128,
          height: 96,
          channels: 4,
          reference: refPixels,
          candidate: vbPixels,
          referenceHit: hitWords,
          candidateHit: hitWords,
          backgroundLeakEpsilon: 0,
        });
        expect(report.backgroundLeakPixels).toBe(0);
        expect(report.foreground.pixelCount).toBeGreaterThan(2000);
        expect(report.interior.mae).toBeLessThan(2.5);
        expect(report.foreground.mae).toBeLessThan(3.0);

        if (prevRefFrame !== undefined && prevVbFrame !== undefined) {
          let stepTemporalDiffSum = 0;
          for (let i = 0; i < refPixels.length; i++) {
            const dRef = (refPixels[i] ?? 0) - (prevRefFrame[i] ?? 0);
            const dVb = (vbPixels[i] ?? 0) - (prevVbFrame[i] ?? 0);
            stepTemporalDiffSum += Math.abs(dRef - dVb);
          }
          const meanTemporalDeltaDiff = stepTemporalDiffSum / refPixels.length;
          if (meanTemporalDeltaDiff > maxMotionDeltaDiff) {
            maxMotionDeltaDiff = meanTemporalDeltaDiff;
          }
        }
        prevRefFrame = new Uint8Array(refPixels);
        prevVbFrame = new Uint8Array(vbPixels);

        trajectoryMetrics.push({
          step,
          shaderProgramCount: vbDiag?.shaderProgramCount,
          finalBinCount: vbDiag?.finalBinCount,
          foregroundPixels: report.foreground.pixelCount,
          interiorPixels: report.interior.pixelCount,
          edgePixels: report.edge.pixelCount,
          foregroundMae: Number(report.foreground.mae.toFixed(4)),
          interiorMae: Number(report.interior.mae.toFixed(4)),
          edgeMae: Number(report.edge.mae.toFixed(4)),
          worstTileMae: Number(report.worstRegion.mae.toFixed(4)),
          worstTileMaxDiff: report.worstRegion.maxAbsDiff,
          backgroundLeakPixels: report.backgroundLeakPixels,
        });
      }
      expect(maxMotionDeltaDiff).toBeLessThan(2.0);

      // 3b. Single-source fallback when alpha-masked OR unknown-derivative surface_v1 is present
      renderer
        .ensureMaterial({
          key: 'mat:masked-cutout',
          baseColor: [0.9, 0.4, 0.2, 1],
          alphaMode: 'mask',
          alphaCutoff: 0.5,
          baseColorTextureKey: 'tex:albedo-a',
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat:implicit-deriv',
          shadingModel: 'standard',
          baseColor: [0.8, 0.8, 0.9, 1],
          surfaceModuleWgsl: /* wgsl */ `
            fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
              var d = default_surface_data(input);
              let fw = fwidth(input.uv0.x);
              d.roughness = clamp(0.2 + fw, 0.05, 1.0);
              return d;
            }
          `,
        })
        .unwrap();

      const cam0 = buildCameraMatrices([0, -0.45, 4.2], [0, 0, 0], 128 / 96);
      for (const [idx, extraMatKey, expectedReason] of [
        [0, 'mat:masked-cutout', 'alpha-masked-or-discard'],
        [1, 'mat:implicit-deriv', 'implicit-derivative-or-untraceable-sample'],
      ] as const) {
        const objsWithFallback: KernelStandardRenderObjectInput[] = [
          ...objects,
          {
            entityId: 50 + idx,
            meshKey: 'mesh:quad',
            materialKey: extraMatKey,
            worldMatrix: makeTransform(0, 0, 0.5, 0.4, 0.4, 1),
          },
        ];
        renderer
          .renderFrame({
            width: 128,
            height: 96,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: false,
            camera: {
              viewProj: cam0.viewProj,
              view: cam0.view,
              proj: cam0.proj,
              position: [0, -0.45, 4.2],
              tonemap: 'aces',
            },
            lights: workload.lights,
            objects: objsWithFallback,
            readbackTicketId: 380 + idx * 2,
          })
          .unwrap();
        const refFb = (await renderer.readbackTicket(380 + idx * 2)).unwrap().pixels;

        renderer
          .renderFrame({
            width: 128,
            height: 96,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: true,
            camera: {
              viewProj: cam0.viewProj,
              view: cam0.view,
              proj: cam0.proj,
              position: [0, -0.45, 4.2],
              tonemap: 'aces',
            },
            lights: workload.lights,
            objects: objsWithFallback,
            readbackTicketId: 381 + idx * 2,
          })
          .unwrap();
        const fbDiag = renderer.getVisibilityBufferDiagnostics();
        expect(fbDiag?.active).toBe(false);
        expect(fbDiag?.selectedPipeline).toBe('standard-deferred');
        expect(fbDiag?.reason).toBe(expectedReason);
        const candFb = (await renderer.readbackTicket(381 + idx * 2)).unwrap().pixels;
        expect(Array.from(candFb)).toEqual(Array.from(refFb));
      }

      await writeFile(
        join(EVIDENCE_DIR, 'unit3-material-parity-and-motion.json'),
        JSON.stringify({ trajectoryMetrics, maxMotionDeltaDiff }, null, 2),
      );
      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('Unit 4: zero residual textures/STORAGE_BINDING when disabled, RHI replay check, hot-swap, generation reuse & peakMeshRetiringBytes, resize, and device-loss capability downgrade recovery', async () => {
    const recording = kernelDeviceRecorder();
    const kernel = await createOwnedHeadlessKernel(recording.observer);
    const deviceErrors: string[] = [];
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const cam = buildCameraMatrices([0, 0, 2.6], [0, 0, 0], 1);
      const quad = buildPixelExactQuadInClip(8, 8, 48, 48, 64, 64, 0.5);
      renderer.ensureMesh({ key: 'm-dyn', ...quad }).unwrap();
      renderer
        .ensureTexture({
          key: 't-hot',
          width: 2,
          height: 2,
          data: new Uint8Array([
            255, 40, 40, 255, 255, 40, 40, 255, 255, 40, 40, 255, 255, 40, 40, 255,
          ]),
          srgb: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-hot',
          baseColor: [1, 1, 1, 1],
          baseColorTextureKey: 't-hot',
        })
        .unwrap();

      // 4a. Capture Default Compact Deferred (visibilityBuffer: false) -> verify ZERO visibility textures & ZERO STORAGE_BINDING on gbuffer-a..d
      const baseCap = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: false,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.6],
            tonemap: 'none',
          },
          lights: DEFAULT_LIGHTS,
          objects: [
            { entityId: 1, meshKey: 'm-dyn', materialKey: 'mat-hot', worldMatrix: IDENTITY },
          ],
        })
        .unwrap();
      (await recording.recorder.frameBoundary()).unwrap();
      const baseTapeBytes = (await baseCap).unwrap().bytes;
      const baseTape = decodeTape(baseTapeBytes).unwrap();
      const baseModel = buildFrameModel(baseTape);
      const basePasses = summarizePasses(baseModel).map((p) => p.label);
      expect(
        basePasses.some((l) => l?.includes('visibility-') || l?.includes('material-bin-')),
      ).toBe(false);
      for (const res of baseModel.resources) {
        if (res.kind !== 'texture') continue;
        const desc = (res.descriptor as { desc?: { label?: string; usage?: number } } | undefined)
          ?.desc;
        const lbl = desc?.label ?? '';
        expect(lbl.includes('visibility-hit') || lbl.includes('visibility-mask')).toBe(false);
        if (lbl.includes('gbuffer-')) {
          expect(((desc?.usage ?? 0) & GPU_TEXTURE_USAGE_STORAGE_BINDING) === 0).toBe(true);
        }
      }

      // 4b. Capture Visibility Buffer Compact Deferred -> verify 6 passes & Dawn openReplay pixel readback, then disable -> verify zero residual!
      const vbCap = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: true,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.6],
            tonemap: 'none',
          },
          lights: DEFAULT_LIGHTS,
          objects: [
            { entityId: 1, meshKey: 'm-dyn', materialKey: 'mat-hot', worldMatrix: IDENTITY },
          ],
          readbackTicketId: 401,
        })
        .unwrap();
      (await recording.recorder.frameBoundary()).unwrap();
      const vbTapeBytes = (await vbCap).unwrap().bytes;
      const liveRed = (await renderer.readbackTicket(401)).unwrap().pixels;
      const vbTape = decodeTape(vbTapeBytes).unwrap();
      const vbModel = buildFrameModel(vbTape);
      const vbPasses = summarizePasses(vbModel).map((p) => p.label);
      for (const requiredPass of [
        'visibility-init',
        'visibility-raster',
        'material-bin-count',
        'material-bin-reserve',
        'material-bin-scatter',
        'shade-compact-gbuffer',
      ]) {
        expect(vbPasses).toContain(requiredPass);
      }

      // Replay captured VB tape on fresh Dawn WebGPU device to prove RHI Debug replay compatibility!
      const rawGpu = (globalThis as { navigator?: { gpu?: GPU } }).navigator?.gpu;
      if (rawGpu !== undefined) {
        const adapter = await rawGpu.requestAdapter();
        if (adapter !== null) {
          const replayDevice = await adapter.requestDevice({
            requiredFeatures: Array.from(adapter.features) as GPUFeatureName[],
            requiredLimits: {
              maxStorageTexturesPerShaderStage: adapter.limits.maxStorageTexturesPerShaderStage,
              maxSampledTexturesPerShaderStage: adapter.limits.maxSampledTexturesPerShaderStage,
              maxSamplersPerShaderStage: adapter.limits.maxSamplersPerShaderStage,
              maxStorageBuffersPerShaderStage: adapter.limits.maxStorageBuffersPerShaderStage,
              maxUniformBuffersPerShaderStage: adapter.limits.maxUniformBuffersPerShaderStage,
              maxBindGroups: adapter.limits.maxBindGroups,
            },
          });
          const replayRes = await openReplay(vbTape, replayDevice);
          expect(replayRes.ok).toBe(true);
          if (replayRes.ok) {
            try {
              const shadePass = summarizePasses(vbModel).find(
                (p) => p.label === 'shade-compact-gbuffer',
              );
              expect(shadePass?.workRange).not.toBeNull();
              if (shadePass?.workRange !== null && shadePass?.workRange !== undefined) {
                const inspected = await replayRes.value.inspectWork(shadePass.workRange[1], [
                  'pipeline',
                  'bindings',
                  'outputs',
                ]);
                expect(inspected.ok).toBe(true);
              }
            } finally {
              await replayRes.value.dispose();
            }
          }
          replayDevice.destroy();
        }
      }

      // Disable VB -> verify zero residual VB passes on subsequent frame!
      const postCap = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: false,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.6],
            tonemap: 'none',
          },
          lights: DEFAULT_LIGHTS,
          objects: [
            { entityId: 1, meshKey: 'm-dyn', materialKey: 'mat-hot', worldMatrix: IDENTITY },
          ],
        })
        .unwrap();
      (await recording.recorder.frameBoundary()).unwrap();
      const postDisableTape = decodeTape((await postCap).unwrap().bytes).unwrap();
      const postDisablePasses = summarizePasses(buildFrameModel(postDisableTape)).map(
        (p) => p.label,
      );
      expect(
        postDisablePasses.some(
          (l) => l?.includes('visibility-') || l?.includes('shade-compact-gbuffer'),
        ),
      ).toBe(false);

      // 4c. Texture hot-swap, dynamic mesh vertex growth (peakMeshRetiringBytes > 0), destroy & slot generation reuse, and window resize
      renderer
        .ensureTexture({
          key: 't-hot-green',
          width: 2,
          height: 2,
          data: new Uint8Array([
            30, 240, 60, 255, 30, 240, 60, 255, 30, 240, 60, 255, 30, 240, 60, 255,
          ]),
          srgb: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-hot',
          baseColor: [1, 1, 1, 1],
          baseColorTextureKey: 't-hot-green',
        })
        .unwrap();

      // Grow mesh vertices in place -> exercises STORAGE usage preservation + peakMeshRetiringBytes tracking!
      const biggerVerts = new Float32Array(quad.vertices.length * 4);
      biggerVerts.set(quad.vertices);
      expect(renderer.updateMeshVertices('m-dyn', biggerVerts).unwrap()).toBe(true);

      // Remove & recreate material/mesh to test slot generation reuse
      renderer.removeMaterial('mat-hot');
      renderer
        .ensureMaterial({
          key: 'mat-hot',
          baseColor: [1, 1, 1, 1],
          baseColorTextureKey: 't-hot-green',
        })
        .unwrap();

      // Resize viewport 64x64 -> 113x79
      renderer
        .renderFrame({
          width: 113,
          height: 79,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: true,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.6],
            tonemap: 'none',
          },
          lights: DEFAULT_LIGHTS,
          objects: [
            { entityId: 1, meshKey: 'm-dyn', materialKey: 'mat-hot', worldMatrix: IDENTITY },
          ],
          readbackTicketId: 402,
        })
        .unwrap();
      const hotGreen = (await renderer.readbackTicket(402)).unwrap().pixels;
      const centerRed = liveRed[(32 * 64 + 32) * 4] ?? 0;
      const centerGreenAfter = hotGreen[(39 * 113 + 56) * 4 + 1] ?? 0;
      expect(centerRed).toBeGreaterThan(120);
      expect(centerGreenAfter).toBeGreaterThan(120);
      expect(renderer.getVisibilityBufferDiagnostics()?.peakMeshRetiringBytes).toBeGreaterThan(0);

      // 4d. Structured fallback diagnostics matrix (MSAA, Full Deferred, multi-view, <5 storage textures after simulated device-loss downgrade!)
      const checkDiag = (
        overrides: Partial<KernelStandardFrameInput>,
        expectedStage: string,
        expectedReason: string,
      ) => {
        renderer
          .renderFrame({
            width: 64,
            height: 64,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: true,
            camera: {
              viewProj: cam.viewProj,
              view: cam.view,
              proj: cam.proj,
              position: [0, 0, 2.6],
              tonemap: 'none',
            },
            lights: DEFAULT_LIGHTS,
            objects: [
              { entityId: 1, meshKey: 'm-dyn', materialKey: 'mat-hot', worldMatrix: IDENTITY },
            ],
            ...overrides,
          })
          .unwrap();
        const d = renderer.getVisibilityBufferDiagnostics();
        expect(d?.active).toBe(false);
        expect(d?.firstFailingStage).toBe(expectedStage);
        expect(d?.reason).toBe(expectedReason);
      };

      checkDiag({ compactGbuffer: false }, 'view-admission', 'non-compact-gbuffer');
      checkDiag({ visibilityMultiView: true }, 'view-admission', 'multi-view');
      checkDiag(
        {
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.6],
            sampleCount: 4,
          },
        },
        'view-admission',
        'msaa',
      );

      // Simulate post-recovery downgraded device limits (< 5 storage textures) -> verify re-negotiated fallback!
      const origLimitsFn = kernel.deviceLimits.bind(kernel);
      const origRecoverFn = kernel.recoverDevice;
      let downgraded = false;
      (kernel as { deviceLimits: typeof kernel.deviceLimits }).deviceLimits = () => {
        const base = origLimitsFn();
        return downgraded ? { ...base, maxStorageTexturesPerShaderStage: 4 } : base;
      };
      (kernel as { recoverDevice?: () => { ok: true; value: number } }).recoverDevice = () => {
        downgraded = true;
        return origRecoverFn !== undefined
          ? (origRecoverFn.call(kernel) as { ok: true; value: number })
          : { ok: true, value: 2 };
      };
      expect(renderer.recover().ok).toBe(true);
      checkDiag({}, 'view-admission', 'device-limits');
      const downDiag = renderer.getVisibilityBufferDiagnostics();
      expect(downDiag?.requiredLimits.storageTextures).toBe(5);
      expect(downDiag?.actualLimits.storageTextures).toBe(4);

      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
