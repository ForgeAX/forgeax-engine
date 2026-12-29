// Real Dawn WebGPU + @forgeax/engine-rhi-debug v7 .rhitape capture, FrameModel pass topology,
// fresh-device replay, storage-texture finite-value verification, and end-to-end pixel lineage
// verification for Visibility Buffer v1 in Compact Deferred.

import {
  attachGpuDeviceRecorder,
  type BufferRecordLayout,
  buildFrameModel,
  decodeTape,
  type FrameModel,
  imageStats,
  inspectBufferRecords,
  openReplay,
  type PassSummary,
  type RecorderAttachment,
  type ReplaySession,
  readbackImage,
  requestReplayBackend,
  summarizePasses,
  type Tape,
  type WorkEntry,
} from '@forgeax/engine-rhi-debug';
import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelStandardFrameInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  VISIBILITY_SHADE_BINDING_BIN_META,
  VISIBILITY_SHADE_BINDING_DRAW_ROWS,
  VISIBILITY_SHADE_BINDING_HIT_TEXTURE,
  VISIBILITY_SHADE_BINDING_MATERIAL_BASE,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C,
  VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D,
  VISIBILITY_SHADE_BINDING_OUT_HDR,
  VISIBILITY_SHADE_BINDING_WORK_ITEMS,
  type VisibilityMaterialRejection,
  type VisibilityRequiredStageLimits,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';
const CAPTURE_WIDTH = 48;
const CAPTURE_HEIGHT = 48;

const EXPECTED_VB_PASS_ORDER = [
  'visibility-init',
  'visibility-raster',
  'material-bin-count',
  'material-bin-reserve',
  'material-bin-scatter',
  'shade-compact-gbuffer',
] as const;

const DRAW_ROW_RECORD_LAYOUT: BufferRecordLayout = {
  stride: 16,
  fields: [
    { name: 'bin', offset: 0, type: 'u32', components: 1 },
    { name: 'meshSlice', offset: 4, type: 'u32', components: 1 },
    { name: 'instanceRow', offset: 8, type: 'u32', components: 1 },
    { name: 'materialRow', offset: 12, type: 'u32', components: 1 },
  ],
};

const BIN_META_RECORD_LAYOUT: BufferRecordLayout = {
  stride: 16,
  fields: [
    { name: 'start', offset: 0, type: 'u32', components: 1 },
    { name: 'count', offset: 4, type: 'u32', components: 1 },
    { name: 'gx', offset: 8, type: 'u32', components: 1 },
    { name: 'flags', offset: 12, type: 'u32', components: 1 },
  ],
};

const WORK_ITEM_RECORD_LAYOUT: BufferRecordLayout = {
  stride: 4,
  fields: [{ name: 'linearCoord', offset: 0, type: 'u32', components: 1 }],
};

interface VisibilityFrameExtension {
  readonly visibilityBuffer?: boolean | undefined;
  readonly visibilityBufferShadeMode?: 'surface' | 'fixed-value' | undefined;
  readonly visibilityForceManualIndexRaster?: boolean | undefined;
}

type VisibilityFrameInput = KernelStandardFrameInput & VisibilityFrameExtension;

interface VisibilityDiagnosticsSnapshot {
  readonly active: boolean;
  readonly requested: boolean;
  readonly selectedPipeline: 'visibility-buffer' | 'standard-deferred' | 'forward';
  readonly shadeMode: 'surface' | 'fixed-value';
  readonly rasterMode: 'primitive-index' | 'manual-index' | 'none';
  readonly firstFailingStage?: string | undefined;
  readonly reason?: string | undefined;
  readonly rejection?: VisibilityMaterialRejection | undefined;
  readonly requiredLimits: VisibilityRequiredStageLimits;
  readonly drawRowCount: number;
  readonly meshSliceCount: number;
  readonly shaderProgramCount: number;
  readonly bindingComboCount: number;
  readonly finalBinCount: number;
}

type VisibilitySceneRenderer = KernelStandardSceneRenderer & {
  getVisibilityBufferDiagnostics?(): VisibilityDiagnosticsSnapshot | undefined;
};

interface CapturedVisibilityTape {
  readonly bytes: Uint8Array;
  readonly tape: Tape;
  readonly model: FrameModel;
  readonly passes: readonly PassSummary[];
  readonly diagnostics: VisibilityDiagnosticsSnapshot | undefined;
  readonly deviceErrors: readonly string[];
}

function buildQuadVertices(halfExtent: number, z: number): Float32Array {
  return packKernelMeshVertices(
    [
      -halfExtent,
      -halfExtent,
      z,
      halfExtent,
      -halfExtent,
      z,
      halfExtent,
      halfExtent,
      z,
      -halfExtent,
      halfExtent,
      z,
    ],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 1, 1, 0, 1],
  );
}

function buildTranslationMatrix(tx: number, ty: number, tz: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

function buildCheckerRgba8(size: number, colorA: readonly number[], colorB: readonly number[]) {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const pick = ((x >> 1) + (y >> 1)) % 2 === 0 ? colorA : colorB;
      const off = (y * size + x) * 4;
      out[off] = pick[0] ?? 255;
      out[off + 1] = pick[1] ?? 255;
      out[off + 2] = pick[2] ?? 255;
      out[off + 3] = 255;
    }
  }
  return out;
}

function installMultiBinOpaqueScene(renderer: KernelStandardSceneRenderer): Float32Array {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt([0, 0.15, 2.8], [0, 0, 0], [0, 1, 0], view);
  kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 25, proj);
  kernelMat4Multiply(proj, view, viewProj);

  renderer
    .ensureMesh({
      key: 'vb.rhi.quad-bg',
      vertices: buildQuadVertices(1.35, -0.35),
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
      label: 'vb.rhi.quad-bg',
    })
    .unwrap();
  renderer
    .ensureMesh({
      key: 'vb.rhi.quad-fg',
      vertices: buildQuadVertices(0.65, 0.25),
      indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      label: 'vb.rhi.quad-fg',
    })
    .unwrap();

  renderer
    .ensureTexture({
      key: 'vb.rhi.tex-warm',
      width: 8,
      height: 8,
      format: 'rgba8unorm',
      data: buildCheckerRgba8(8, [235, 110, 70], [180, 65, 45]),
      label: 'vb.rhi.tex-warm',
    })
    .unwrap();
  renderer
    .ensureTexture({
      key: 'vb.rhi.tex-cool',
      width: 8,
      height: 8,
      format: 'rgba8unorm',
      data: buildCheckerRgba8(8, [70, 175, 240], [45, 110, 195]),
      label: 'vb.rhi.tex-cool',
    })
    .unwrap();

  renderer
    .ensureMaterial({
      key: 'vb.rhi.mat-warm',
      shadingModel: 'standard',
      baseColor: [1, 0.92, 0.86, 1],
      baseColorTextureKey: 'vb.rhi.tex-warm',
      roughness: 0.35,
      metallic: 0.15,
      emissive: [0.06, 0.02, 0.01],
    })
    .unwrap();
  renderer
    .ensureMaterial({
      key: 'vb.rhi.mat-cool-coat',
      shadingModel: 'standard',
      baseColor: [0.85, 0.95, 1, 1],
      baseColorTextureKey: 'vb.rhi.tex-cool',
      roughness: 0.24,
      metallic: 0.55,
      triplanar: true,
      emissive: [0.01, 0.04, 0.08],
    })
    .unwrap();

  return viewProj;
}

function buildCaptureFrameInput(
  viewProj: Float32Array,
  ticketId: number,
  options: VisibilityFrameExtension,
): VisibilityFrameInput {
  return {
    width: CAPTURE_WIDTH,
    height: CAPTURE_HEIGHT,
    deferredPath: true,
    compactGbuffer: true,
    ...options,
    camera: {
      viewProj,
      position: [0, 0.15, 2.8],
      clearColor: [0.03, 0.04, 0.06, 1],
      tonemap: 'none',
      exposure: 1.0,
    },
    lights: [
      {
        kind: 'directional',
        direction: [0.25, -0.45, -0.86],
        color: [1.0, 0.97, 0.92],
        intensity: 2.6,
      },
    ],
    objects: [
      {
        entityId: 1,
        meshKey: 'vb.rhi.quad-bg',
        materialKey: 'vb.rhi.mat-warm',
        worldMatrix: buildTranslationMatrix(-0.15, 0, 0),
      },
      {
        entityId: 2,
        meshKey: 'vb.rhi.quad-fg',
        materialKey: 'vb.rhi.mat-cool-coat',
        worldMatrix: buildTranslationMatrix(0.2, -0.05, 0),
      },
    ],
    readbackTicketId: ticketId,
  };
}

async function captureVisibilityFrameTape(
  options: VisibilityFrameExtension,
): Promise<CapturedVisibilityTape> {
  const deviceErrors: string[] = [];
  let attachedRecorder: RecorderAttachment | undefined;
  let capturedDevice: GPUDevice | undefined;

  const kernel = await createOwnedHeadlessKernel({
    async deviceCreated(device: GPUDevice) {
      capturedDevice = device;
      attachedRecorder = (await attachGpuDeviceRecorder(device)).unwrap();
    },
  });
  const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap() as VisibilitySceneRenderer;
  mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

  try {
    if (attachedRecorder === undefined || capturedDevice === undefined) {
      throw new Error('Expected attachGpuDeviceRecorder to attach during kernel device creation');
    }
    const viewProj = installMultiBinOpaqueScene(renderer);

    // Warm up frame 1 so bootstrap shaders/PSOs/textures exist before the capture window.
    renderer.renderFrame(buildCaptureFrameInput(viewProj, 1, options)).unwrap();
    await renderer.readbackTicket(1);
    await capturedDevice.queue.onSubmittedWorkDone();

    const pendingCapture = attachedRecorder.captureFrame();
    (await attachedRecorder.frameBoundary()).unwrap();

    renderer.renderFrame(buildCaptureFrameInput(viewProj, 2, options)).unwrap();
    await renderer.readbackTicket(2);
    await capturedDevice.queue.onSubmittedWorkDone();

    (await attachedRecorder.frameBoundary()).unwrap();
    const captured = (await pendingCapture).unwrap();
    const tape = decodeTape(captured.bytes).unwrap();
    const model = buildFrameModel(tape);
    const passes = summarizePasses(model);
    return {
      bytes: captured.bytes,
      tape,
      model,
      passes,
      diagnostics: renderer.getVisibilityBufferDiagnostics?.(),
      deviceErrors,
    };
  } finally {
    unsub();
    if (attachedRecorder !== undefined) {
      await attachedRecorder.dispose();
    }
    renderer.dispose();
    kernel.dispose();
  }
}

function findBindingResourceId(work: WorkEntry, bindingSlot: number): string {
  const entry = work.bindings.find((b) => b.groupIndex === 0 && b.binding === bindingSlot);
  if (entry?.resourceId == null) {
    throw new Error(
      `Missing @group(0) @binding(${bindingSlot}) on workIndex=${work.workIndex} (${work.kind})`,
    );
  }
  return entry.resourceId;
}

async function assertAllShadeStorageOutputsFinite(
  session: ReplaySession,
  shadeWork: WorkEntry,
): Promise<void> {
  const inspected = (
    await session.inspectWork(shadeWork.workIndex, ['pipeline', 'bindings', 'outputs'])
  ).unwrap();
  expect(inspected.pipeline?.status).toBe('available');
  if (inspected.pipeline?.status === 'available') {
    expect(inspected.pipeline.kind).toBe('compute');
  }

  const expectedStorageBindings = [
    VISIBILITY_SHADE_BINDING_OUT_HDR,
    VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A,
    VISIBILITY_SHADE_BINDING_OUT_GBUFFER_B,
    VISIBILITY_SHADE_BINDING_OUT_GBUFFER_C,
    VISIBILITY_SHADE_BINDING_OUT_GBUFFER_D,
  ];
  for (const slot of expectedStorageBindings) {
    const resourceId = findBindingResourceId(shadeWork, slot);
    const read = (await session.readResourceAtWork(resourceId, shadeWork.workIndex)).unwrap();
    const img = readbackImage(read).unwrap();
    const stats = imageStats(img);
    expect(stats.nonFinite, `storage target @binding(${slot}) nonFinite`).toBe(0);
    if (slot === VISIBILITY_SHADE_BINDING_OUT_HDR) {
      expect(stats.max[3]).toBeGreaterThan(0);
    } else if (slot === VISIBILITY_SHADE_BINDING_OUT_GBUFFER_A) {
      expect(stats.max[0]).toBeGreaterThan(0);
    }
  }
}

async function assertPixelLineageAcrossCapturedBuffers(
  session: ReplaySession,
  shadeWork: WorkEntry,
  finalBinCount: number,
  drawRowCount: number,
): Promise<void> {
  const hitTexId = findBindingResourceId(shadeWork, VISIBILITY_SHADE_BINDING_HIT_TEXTURE);
  const binMetaId = findBindingResourceId(shadeWork, VISIBILITY_SHADE_BINDING_BIN_META);
  const workBufId = findBindingResourceId(shadeWork, VISIBILITY_SHADE_BINDING_WORK_ITEMS);
  const drawRowsId = findBindingResourceId(shadeWork, VISIBILITY_SHADE_BINDING_DRAW_ROWS);

  const hitRead = (await session.readResourceAtWork(hitTexId, shadeWork.workIndex)).unwrap();
  const hitImg = readbackImage(hitRead).unwrap();
  expect(imageStats(hitImg).nonFinite).toBe(0);

  let coveredCount = 0;
  let samplePixel = -1;
  let sampleDrawId1Based = 0;
  for (let p = 0; p < CAPTURE_WIDTH * CAPTURE_HEIGHT; p++) {
    const drawId1 = Math.round(hitImg.data[p * 4] ?? 0);
    if (drawId1 > 0) {
      coveredCount += 1;
      if (samplePixel < 0) {
        samplePixel = p;
        sampleDrawId1Based = drawId1;
      }
    }
  }
  expect(coveredCount).toBeGreaterThan(64);
  expect(samplePixel).toBeGreaterThanOrEqual(0);

  const drawRows = (
    await inspectBufferRecords(session, drawRowsId, shadeWork.workIndex, DRAW_ROW_RECORD_LAYOUT, {
      first: 0,
      count: drawRowCount,
    })
  ).unwrap();
  const binMetas = (
    await inspectBufferRecords(session, binMetaId, shadeWork.workIndex, BIN_META_RECORD_LAYOUT, {
      first: 0,
      count: finalBinCount,
    })
  ).unwrap();

  // Sum of GPU Reserve counts across all bins must equal total covered pixels in Hit!
  let totalReserved = 0;
  const intervals: Array<readonly [number, number]> = [];
  for (const rec of binMetas.records) {
    const start = Number(rec.fields.start?.[0] ?? 0);
    const count = Number(rec.fields.count?.[0] ?? 0);
    totalReserved += count;
    if (count > 0) intervals.push([start, start + count]);
  }
  expect(totalReserved).toBe(coveredCount);

  intervals.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < intervals.length; i++) {
    const prev = intervals[i - 1];
    const cur = intervals[i];
    if (prev !== undefined && cur !== undefined) {
      expect(prev[1]).toBeLessThanOrEqual(cur[0]);
    }
  }

  // Trace samplePixel -> Hit.r -> DrawRow.bin -> BinMeta[bin].[start, start+count) -> Work item!
  const sampleRow = drawRows.records[sampleDrawId1Based - 1];
  expect(sampleRow).toBeDefined();
  const sampleBin = Number(sampleRow?.fields.bin?.[0] ?? 0);
  const sampleMeta = binMetas.records[sampleBin];
  expect(sampleMeta).toBeDefined();
  const binStart = Number(sampleMeta?.fields.start?.[0] ?? 0);
  const binCount = Number(sampleMeta?.fields.count?.[0] ?? 0);
  expect(binCount).toBeGreaterThan(0);

  const workSlice = (
    await inspectBufferRecords(session, workBufId, shadeWork.workIndex, WORK_ITEM_RECORD_LAYOUT, {
      first: binStart,
      count: binCount,
    })
  ).unwrap();
  const coordsInBin = workSlice.records.map((r) => Number(r.fields.linearCoord?.[0] ?? -1));
  expect(coordsInBin).toContain(samplePixel);
}

describe.skipIf(SKIP_DAWN)(
  'Visibility Buffer v1 RHI Debug v7 capture & fresh-device replay',
  {
    timeout: 180_000,
  },
  () => {
    it('records all 6 VB passes with exact producer labels, replays on a fresh Dawn device with zero nonFinite texels, and traces pixel-to-bin lineage', async () => {
      const gpu = (globalThis.navigator as { readonly gpu?: GPU } | undefined)?.gpu;
      if (gpu === undefined) return;

      const captured = await captureVisibilityFrameTape({ visibilityBuffer: true });
      expect(captured.deviceErrors).toEqual([]);
      expect(captured.diagnostics?.active).toBe(true);
      expect(captured.diagnostics?.selectedPipeline).toBe('visibility-buffer');
      expect(captured.diagnostics?.finalBinCount).toBe(2);
      expect(captured.diagnostics?.drawRowCount).toBe(2);

      // 1. All 6 VB passes must appear in FrameModel in exact producer order, ahead of deferred lighting.
      const labels = captured.passes
        .map((p) => p.label)
        .filter((l): l is string => typeof l === 'string');
      let prevIdx = -1;
      for (const expectedLabel of EXPECTED_VB_PASS_ORDER) {
        const idx = labels.indexOf(expectedLabel);
        expect(idx, `expected pass '${expectedLabel}' in [${labels.join(', ')}]`).toBeGreaterThan(
          prevIdx,
        );
        prevIdx = idx;
      }
      expect(labels).not.toContain('standard-gbuffer');
      const lightingIdx = labels.indexOf('standard-deferred-lighting');
      expect(lightingIdx).toBeGreaterThan(prevIdx);

      // Verify pass kinds and indirect compute dispatch work kind on shade-compact-gbuffer.
      const shadePass = captured.passes.find((p) => p.label === 'shade-compact-gbuffer');
      expect(shadePass?.kind).toBe('compute');
      expect(shadePass?.workCounts.dispatchWorkgroupsIndirect).toBe(2);

      // 2. Verify no unexpected unseeded bootstrap resources block fresh-device replay.
      const unexpectedUnseeded = captured.model.unseededResources.filter((u) => {
        if (u.omitted || u.kind !== 'buffer') return false;
        const res = captured.model.resources.find((r) => r.resourceId === u.resourceId);
        const desc = (
          res?.descriptor as { readonly desc?: { readonly usage?: number } } | undefined
        )?.desc;
        // WebGPU forbids COPY_SRC on MAP_READ (0x1) ticket-readback staging buffers.
        return ((desc?.usage ?? 0) & 0x1) === 0;
      });
      expect(unexpectedUnseeded).toEqual([]);

      // 3. Replay on a brand-new Dawn GPUDevice and inspect GBuffer/HDR outputs + buffer lineage.
      const replayBackend = (await requestReplayBackend(captured.tape, gpu)).unwrap();
      try {
        const session = (await openReplay(captured.tape, replayBackend)).unwrap();
        try {
          const shadeWorks = captured.model.works.filter(
            (w) => w.passIndex === shadePass?.passIndex && w.kind === 'dispatchWorkgroupsIndirect',
          );
          expect(shadeWorks.length).toBe(2);
          // The fixed layout binds five textures and a sampler. The synthesized
          // triplanar material only needs its albedo and one sampler.
          expect(
            shadeWorks
              .map(
                (work) =>
                  work.bindings.filter(
                    (binding) =>
                      binding.groupIndex === 0 &&
                      binding.binding >= VISIBILITY_SHADE_BINDING_MATERIAL_BASE,
                  ).length,
              )
              .sort((a, b) => a - b),
          ).toEqual([2, 6]);
          const lastShadeWork = shadeWorks[shadeWorks.length - 1];
          if (lastShadeWork === undefined) throw new Error('Missing shade-compact-gbuffer work');

          await assertAllShadeStorageOutputsFinite(session, lastShadeWork);
          await assertPixelLineageAcrossCapturedBuffers(
            session,
            lastShadeWork,
            captured.diagnostics?.finalBinCount ?? 2,
            captured.diagnostics?.drawRowCount ?? 2,
          );

          // Also inspect post-lighting HDR attachment output for nonFinite === 0.
          const lightingPass = captured.passes.find(
            (p) => p.label === 'standard-deferred-lighting',
          );
          const lightingWork = captured.model.works.find(
            (w) => w.passIndex === lightingPass?.passIndex,
          );
          expect(lightingWork).toBeDefined();
          if (lightingWork !== undefined) {
            const litInspected = (
              await session.inspectWork(lightingWork.workIndex, ['pixels'])
            ).unwrap();
            expect(litInspected.attachment).toBeDefined();
            if (litInspected.attachment !== undefined) {
              const litImg = readbackImage(litInspected.attachment).unwrap();
              const litStats = imageStats(litImg);
              expect(litStats.nonFinite).toBe(0);
              expect(litStats.max[0] + litStats.max[1] + litStats.max[2]).toBeGreaterThan(0.05);
            }
          }
        } finally {
          (await session.dispose()).unwrap();
        }
      } finally {
        replayBackend.dispose();
      }
    });

    it('records zero Visibility Buffer passes when disabled, leaving default Compact Deferred untouched', async () => {
      const captured = await captureVisibilityFrameTape({ visibilityBuffer: false });
      expect(captured.deviceErrors).toEqual([]);

      const labels = captured.passes
        .map((p) => p.label)
        .filter((l): l is string => typeof l === 'string');
      for (const vbLabel of EXPECTED_VB_PASS_ORDER) {
        expect(labels).not.toContain(vbLabel);
      }
      expect(labels).toContain('standard-gbuffer');
      expect(labels).toContain('standard-deferred-lighting');
    });

    it('captures manual-index raster fallback and fixed-value shading mode cleanly through RHI Debug replay', async () => {
      const gpu = (globalThis.navigator as { readonly gpu?: GPU } | undefined)?.gpu;
      if (gpu === undefined) return;

      const captured = await captureVisibilityFrameTape({
        visibilityBuffer: true,
        visibilityForceManualIndexRaster: true,
        visibilityBufferShadeMode: 'fixed-value',
      });
      expect(captured.deviceErrors).toEqual([]);
      expect(captured.diagnostics?.active).toBe(true);
      expect(captured.diagnostics?.rasterMode).toBe('manual-index');
      expect(captured.diagnostics?.shadeMode).toBe('fixed-value');

      const rasterPass = captured.passes.find((p) => p.label === 'visibility-raster');
      expect(rasterPass?.workCounts.draw).toBe(2);
      expect(rasterPass?.workCounts.drawIndexed ?? 0).toBe(0);

      const shadePass = captured.passes.find((p) => p.label === 'shade-compact-gbuffer');
      const lastShadeWork = captured.model.works
        .filter((w) => w.passIndex === shadePass?.passIndex)
        .at(-1);
      expect(lastShadeWork).toBeDefined();

      const replayBackend = (await requestReplayBackend(captured.tape, gpu)).unwrap();
      try {
        const session = (await openReplay(captured.tape, replayBackend)).unwrap();
        try {
          if (lastShadeWork !== undefined) {
            await assertAllShadeStorageOutputsFinite(session, lastShadeWork);
          }
        } finally {
          (await session.dispose()).unwrap();
        }
      } finally {
        replayBackend.dispose();
      }
    });
  },
);
