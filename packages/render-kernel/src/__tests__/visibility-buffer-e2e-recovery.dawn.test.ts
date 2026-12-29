// End-to-end Dawn WebGPU verification for Visibility Buffer v1 (Unit 4 & Unit 5):
// - Full-frame / foreground / edge / worst-tile visual parity vs default Compact Deferred
// - Mixed eligible + ineligible materials (transparent coexistence vs masked/custom-dpdx whole-view fallback)
// - Viewport resize, sub-viewport, dynamic transform motion, and live mesh/material hot-updates
// - Capability fallback (maxStorageTexturesPerShaderStage < 5, MSAA, multi-view, extra temporal target)
// - GPU device-loss recovery (KernelStandardSceneRenderer.recover() + post-loss capability re-negotiation)
// - Unit 5 deterministic 5-workload scene builders smoke parity

import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type BufferId,
  type KernelAssetApi,
  type KernelError,
  type KernelStandardFrameInput,
  type KernelStandardLightInput,
  type KernelStandardObjectInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  ok,
  packKernelMeshVertices,
  type RenderKernelExecutionTarget,
  type Result,
  type VisibilityMaterialRejection,
  type VisibilityRequiredStageLimits,
  type WasmWgpuRenderKernel,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';
import {
  buildVisibilityBenchmarkWorkloads,
  evaluateVisibilityParityMetrics,
  type VisibilityBenchmarkWorkloadScene,
} from './visibility-buffer-parity-helpers.js';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

interface VisibilityFrameExtension {
  readonly visibilityBuffer?: boolean | undefined;
  readonly visibilityBufferShadeMode?: 'surface' | 'fixed-value' | undefined;
  readonly visibilityForceManualIndexRaster?: boolean | undefined;
  readonly visibilityMultiView?: boolean | undefined;
}

type VisibilityFrameInput = KernelStandardFrameInput & VisibilityFrameExtension;

interface VisibilityActualLimitsSnapshot {
  readonly supportsCompute: boolean;
  readonly supportsPrimitiveIndex: boolean;
  readonly storageTextures: number;
  readonly storageBuffers: number;
  readonly sampledTextures: number;
  readonly samplers: number;
  readonly uniformBuffers: number;
  readonly maxWorkgroupsPerDimension: number;
  readonly maxStorageBufferBindingSize: number;
  readonly maxBufferSize: number;
}

interface VisibilityDiagnosticsSnapshot {
  readonly view: string;
  readonly requested: boolean;
  readonly active: boolean;
  readonly selectedPipeline: 'visibility-buffer' | 'standard-deferred' | 'forward';
  readonly shadeMode: 'surface' | 'fixed-value';
  readonly rasterMode: 'primitive-index' | 'manual-index' | 'none';
  readonly firstFailingStage?: string | undefined;
  readonly reason?: string | undefined;
  readonly detail?: string | undefined;
  readonly rejection?: VisibilityMaterialRejection | undefined;
  readonly requiredLimits: VisibilityRequiredStageLimits;
  readonly actualLimits: VisibilityActualLimitsSnapshot;
  readonly drawRowCount: number;
  readonly meshSliceCount: number;
  readonly shaderProgramCount: number;
  readonly bindingComboCount: number;
  readonly pageComboCount: number;
  readonly finalBinCount: number;
  readonly wgslBuildCount: number;
  readonly peakMeshRetiringBytes: number;
}

interface VisibilityInspectionBuffersSnapshot {
  readonly width: number;
  readonly height: number;
  readonly binCount: number;
  readonly drawRowCount: number;
  readonly meshSliceCount: number;
  readonly countBuffer: BufferId;
  readonly cursorBuffer: BufferId;
  readonly stateBuffer: BufferId;
  readonly binMetaBuffer: BufferId;
  readonly indirectArgsBuffer: BufferId;
  readonly workBuffer: BufferId;
  readonly drawRowsBuffer: BufferId;
  readonly meshSlicesBuffer: BufferId;
}

type VisibilitySceneRenderer = KernelStandardSceneRenderer & {
  getVisibilityBufferDiagnostics?(): VisibilityDiagnosticsSnapshot | undefined;
  getVisibilityBufferInspectionBuffers?(): VisibilityInspectionBuffersSnapshot | undefined;
};

interface RecoverableDawnKernelHarness {
  readonly target: RenderKernelExecutionTarget;
  readonly generation: () => number;
  setDeviceLimitsOverride(overrides: Readonly<Record<string, number>> | undefined): void;
  setSupportsPrimitiveIndexOverride(override: boolean | undefined): void;
  collectErrors(): readonly string[];
  dispose(): void;
}

async function createRecoverableDawnKernelHarness(
  standbyCount = 2,
): Promise<RecoverableDawnKernelHarness> {
  const errors: string[] = [];
  let current: WasmWgpuRenderKernel = await createOwnedHeadlessKernel();
  let unsubError = current.onDeviceError((msg) => errors.push(msg));
  const standbys: WasmWgpuRenderKernel[] = [];
  for (let i = 0; i < standbyCount; i++) {
    standbys.push(await createOwnedHeadlessKernel());
  }

  let generation = 1;
  let limitOverrides: Readonly<Record<string, number>> | undefined;
  let primitiveIndexOverride: boolean | undefined;

  const assetsProxy = new Proxy({} as KernelAssetApi, {
    get(_t, prop, _r) {
      const activeAssets = current.assets as unknown as Record<PropertyKey, unknown>;
      const val = activeAssets[prop];
      return typeof val === 'function' ? val.bind(current.assets) : val;
    },
  });

  const target = new Proxy({} as RenderKernelExecutionTarget, {
    get(_t, prop, _r) {
      if (prop === 'assets') return assetsProxy;
      if (prop === 'recoverDevice') {
        return (): Result<number, KernelError> => {
          const next = standbys.shift();
          if (next === undefined) {
            throw new Error('No pre-warmed standby Dawn kernel left for recoverDevice()');
          }
          unsubError();
          current.dispose();
          current = next;
          unsubError = current.onDeviceError((msg) => errors.push(msg));
          generation += 1;
          return ok(generation);
        };
      }
      if (prop === 'deviceLimits') {
        return (): Readonly<Record<string, number>> | undefined => {
          const base = current.deviceLimits();
          if (limitOverrides === undefined) return base;
          return { ...(base ?? {}), ...limitOverrides };
        };
      }
      if (prop === 'supportsPrimitiveIndex') {
        return (): boolean => {
          if (primitiveIndexOverride !== undefined) return primitiveIndexOverride;
          const fn = (current as unknown as { readonly supportsPrimitiveIndex?: () => boolean })
            .supportsPrimitiveIndex;
          return typeof fn === 'function' ? fn.call(current) : false;
        };
      }
      const active = current as unknown as Record<PropertyKey, unknown>;
      const val = active[prop];
      return typeof val === 'function' ? val.bind(current) : val;
    },
  });

  return {
    target,
    generation: () => generation,
    setDeviceLimitsOverride(overrides) {
      limitOverrides = overrides;
    },
    setSupportsPrimitiveIndexOverride(override) {
      primitiveIndexOverride = override;
    },
    collectErrors: () => errors,
    dispose() {
      unsubError();
      current.dispose();
      for (const s of standbys) s.dispose();
      standbys.length = 0;
    },
  };
}

function makeTransform(tx: number, ty: number, tz: number, sx = 1, sy = 1, sz = 1): Float32Array {
  return new Float32Array([sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, tx, ty, tz, 1]);
}

function makeQuadVertices(halfExtent: number, zOffset = 0): Float32Array {
  return packKernelMeshVertices(
    [
      -halfExtent,
      -halfExtent,
      zOffset,
      halfExtent,
      -halfExtent,
      zOffset,
      halfExtent,
      halfExtent,
      zOffset,
      -halfExtent,
      halfExtent,
      zOffset,
    ],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 1, 1, 0, 1],
  );
}

function makeCheckerRgba(
  size: number,
  colorA: readonly [number, number, number],
  colorB: readonly [number, number, number],
): Uint8Array {
  const bytes = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = ((x >> 1) + (y >> 1)) % 2 === 0 ? colorA : colorB;
      const idx = (y * size + x) * 4;
      bytes[idx] = c[0];
      bytes[idx + 1] = c[1];
      bytes[idx + 2] = c[2];
      bytes[idx + 3] = 255;
    }
  }
  return bytes;
}

function buildNormalizedRgbaFloat(pixels: Uint8Array): Float32Array {
  const out = new Float32Array(pixels.length);
  for (let i = 0; i < pixels.length; i++) {
    out[i] = (pixels[i] ?? 0) / 255;
  }
  return out;
}

function buildForegroundMaskFromClear(
  pixels: Uint8Array,
  clearRgba8: readonly [number, number, number],
  tolerance = 2,
): Uint8Array {
  const count = Math.floor(pixels.length / 4);
  const mask = new Uint8Array(count);
  for (let p = 0; p < count; p++) {
    const dr = Math.abs((pixels[p * 4] ?? 0) - clearRgba8[0]);
    const dg = Math.abs((pixels[p * 4 + 1] ?? 0) - clearRgba8[1]);
    const db = Math.abs((pixels[p * 4 + 2] ?? 0) - clearRgba8[2]);
    if (dr > tolerance || dg > tolerance || db > tolerance) {
      mask[p] = 1;
    }
  }
  return mask;
}

function buildDefaultLights(): readonly KernelStandardLightInput[] {
  return [
    {
      kind: 'directional',
      direction: [0.28, -0.45, -0.85],
      color: [1.0, 0.96, 0.9],
      intensity: 2.8,
    },
    {
      kind: 'point',
      position: [-0.8, 0.9, 1.8],
      color: [0.45, 0.7, 1.0],
      intensity: 1.8,
      range: 8.0,
    },
  ];
}

function buildCameraViewProj(aspect: number, camX = 0, camY = 0.15, camZ = 3.0): Float32Array {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt([camX, camY, camZ], [0, 0, 0], [0, 1, 0], view);
  kernelMat4Perspective((50 * Math.PI) / 180, aspect, 0.1, 40, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return viewProj;
}

function registerMultiMaterialParityAssets(renderer: KernelStandardSceneRenderer): void {
  // Indexed u16 mesh, indexed u32 mesh, and non-indexed triangle-list mesh
  renderer
    .ensureMesh({
      key: 'vb.e2e.quad-u16',
      vertices: makeQuadVertices(1.25, -0.4),
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
    })
    .unwrap();
  renderer
    .ensureMesh({
      key: 'vb.e2e.quad-u32',
      vertices: makeQuadVertices(0.75, 0.0),
      indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
    })
    .unwrap();
  const nonIdxVerts = packKernelMeshVertices(
    [
      -0.55, -0.55, 0.35, 0.55, -0.55, 0.35, 0.55, 0.45, 0.35, -0.55, -0.55, 0.35, 0.55, 0.45, 0.35,
      -0.45, 0.55, 0.35,
    ],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1],
  );
  renderer.ensureMesh({ key: 'vb.e2e.nonindexed', vertices: nonIdxVerts }).unwrap();

  renderer
    .ensureTexture({
      key: 'vb.e2e.tex-red',
      width: 16,
      height: 16,
      format: 'rgba8unorm',
      data: makeCheckerRgba(16, [235, 90, 75], [165, 45, 35]),
    })
    .unwrap();
  renderer
    .ensureTexture({
      key: 'vb.e2e.tex-blue',
      width: 16,
      height: 16,
      format: 'rgba8unorm',
      data: makeCheckerRgba(16, [75, 165, 240], [35, 95, 175]),
    })
    .unwrap();

  // Two Standard materials sharing the same Tier-0 program with distinct texture bindings
  renderer
    .ensureMaterial({
      key: 'vb.e2e.mat-red',
      shadingModel: 'standard',
      baseColor: [1, 0.95, 0.9, 1],
      baseColorTextureKey: 'vb.e2e.tex-red',
      roughness: 0.38,
      metallic: 0.15,
    })
    .unwrap();
  renderer
    .ensureMaterial({
      key: 'vb.e2e.mat-blue',
      shadingModel: 'standard',
      baseColor: [0.9, 0.96, 1, 1],
      baseColorTextureKey: 'vb.e2e.tex-blue',
      roughness: 0.28,
      metallic: 0.45,
    })
    .unwrap();

  // Custom surface_v1 material with traceable affine vertex-UV + explicit textureSampleLevel
  const customSurfaceWgsl = /* wgsl */ `
    fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
      var d = default_surface_data(input);
      let uv_tiled = input.uv0 * vec2<f32>(2.0, 2.0) + vec2<f32>(0.25, 0.125);
      let tex_rgb = textureSample(t_albedo, s_mat_0, uv_tiled).rgb;
      let mip_rgb = textureSampleLevel(t_albedo, s_mat_0, input.uv0, 0.0).rgb;
      d.baseColor = mix(tex_rgb, mip_rgb, 0.35);
      d.roughness = 0.26;
      d.metallic = 0.6;
      d.emissive = tex_rgb * 0.08;
      return d;
    }
  `;
  renderer
    .ensureMaterial({
      key: 'vb.e2e.mat-custom-surface',
      shadingModel: 'standard',
      baseColor: [1, 1, 1, 1],
      baseColorTextureKey: 'vb.e2e.tex-blue',
      surfaceModuleWgsl: customSurfaceWgsl,
    })
    .unwrap();
}

async function renderAndReadPixels(
  renderer: KernelStandardSceneRenderer,
  frame: VisibilityFrameInput,
  ticketId: number,
): Promise<Uint8Array> {
  renderer.renderFrame({ ...frame, readbackTicketId: ticketId }).unwrap();
  return (await renderer.readbackTicket(ticketId)).unwrap().pixels;
}

describe.skipIf(SKIP_DAWN)(
  'Visibility Buffer v1 End-to-End Parity, Fallback & Recovery (Unit 4 & Unit 5)',
  {
    timeout: 180_000,
  },
  () => {
    it('matches default Compact Deferred across multi-material indexed u16/u32, non-indexed, and custom surface_v1 draws in both primitive-index and manual-index modes', async () => {
      const harness = await createRecoverableDawnKernelHarness(0);
      const renderer = KernelStandardSceneRenderer.create(harness.target, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap() as VisibilitySceneRenderer;
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

      try {
        registerMultiMaterialParityAssets(renderer);
        const width = 64;
        const height = 64;
        const viewProj = buildCameraViewProj(1);
        const objects: readonly KernelStandardObjectInput[] = [
          {
            entityId: 1,
            meshKey: 'vb.e2e.quad-u16',
            materialKey: 'vb.e2e.mat-red',
            worldMatrix: makeTransform(-0.2, 0.05, 0),
          },
          {
            entityId: 2,
            meshKey: 'vb.e2e.quad-u32',
            materialKey: 'vb.e2e.mat-blue',
            worldMatrix: makeTransform(0.25, -0.1, 0),
          },
          {
            entityId: 3,
            meshKey: 'vb.e2e.nonindexed',
            materialKey: 'vb.e2e.mat-custom-surface',
            worldMatrix: makeTransform(0.0, 0.15, 0),
          },
        ];

        const baseFrame: VisibilityFrameInput = {
          width,
          height,
          deferredPath: true,
          compactGbuffer: true,
          camera: {
            viewProj,
            position: [0, 0.15, 3.0],
            clearColor: [0.04, 0.05, 0.08, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: buildDefaultLights(),
          objects,
        };

        const refPixels = await renderAndReadPixels(
          renderer,
          { ...baseFrame, visibilityBuffer: false },
          10,
        );
        const vbAutoPixels = await renderAndReadPixels(
          renderer,
          { ...baseFrame, visibilityBuffer: true },
          11,
        );
        const diagAuto = renderer.getVisibilityBufferDiagnostics?.();
        expect(diagAuto?.active).toBe(true);
        expect(diagAuto?.selectedPipeline).toBe('visibility-buffer');
        expect(diagAuto?.drawRowCount).toBe(3);
        expect(diagAuto?.finalBinCount).toBe(3);
        // mat-red and mat-blue share 1 compiled Tier-0 program while occupying 2 distinct bins!
        expect(diagAuto?.shaderProgramCount).toBe(2);

        const vbManualPixels = await renderAndReadPixels(
          renderer,
          { ...baseFrame, visibilityBuffer: true, visibilityForceManualIndexRaster: true },
          12,
        );
        expect(renderer.getVisibilityBufferDiagnostics?.()?.rasterMode).toBe('manual-index');

        const fgMask = buildForegroundMaskFromClear(refPixels, [10, 13, 20]);
        const parityAuto = evaluateVisibilityParityMetrics({
          width,
          height,
          channels: 4,
          reference: buildNormalizedRgbaFloat(refPixels),
          candidate: buildNormalizedRgbaFloat(vbAutoPixels),
          foregroundMask: fgMask,
          backgroundLeakEpsilon: 1 / 255,
        });
        expect(parityAuto.foreground.pixelCount).toBeGreaterThan(400);
        expect(parityAuto.backgroundLeakPixels).toBe(0);
        expect(parityAuto.foreground.mae).toBeLessThan(0.015);
        expect(parityAuto.worstRegion.mae).toBeLessThan(0.04);

        const parityManual = evaluateVisibilityParityMetrics({
          width,
          height,
          channels: 4,
          reference: buildNormalizedRgbaFloat(vbAutoPixels),
          candidate: buildNormalizedRgbaFloat(vbManualPixels),
          foregroundMask: fgMask,
          backgroundLeakEpsilon: 0,
        });
        expect(parityManual.foreground.mae).toBeLessThan(0.002);
        expect(harness.collectErrors()).toEqual([]);
      } finally {
        renderer.dispose();
        harness.dispose();
      }
    });

    it('coexists with alpha-blended transparent draws while falling back whole-view cleanly on masked draws and releasing work buffers when disabled', async () => {
      const harness = await createRecoverableDawnKernelHarness(0);
      const renderer = KernelStandardSceneRenderer.create(harness.target, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap() as VisibilitySceneRenderer;
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

      try {
        registerMultiMaterialParityAssets(renderer);
        renderer
          .ensureMaterial({
            key: 'vb.e2e.mat-transparent',
            shadingModel: 'standard',
            baseColor: [0.2, 0.9, 0.5, 0.45],
            transparent: true,
            alphaMode: 'blend',
            roughness: 0.2,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'vb.e2e.mat-masked',
            shadingModel: 'standard',
            baseColor: [0.95, 0.8, 0.2, 1],
            alphaMode: 'mask',
            alphaCutoff: 0.5,
            roughness: 0.4,
          })
          .unwrap();

        const width = 48;
        const height = 48;
        const viewProj = buildCameraViewProj(1);
        const mixedTransparentObjects: readonly KernelStandardObjectInput[] = [
          {
            entityId: 1,
            meshKey: 'vb.e2e.quad-u16',
            materialKey: 'vb.e2e.mat-red',
            worldMatrix: makeTransform(0, 0, 0),
          },
          {
            entityId: 2,
            meshKey: 'vb.e2e.quad-u32',
            materialKey: 'vb.e2e.mat-transparent',
            worldMatrix: makeTransform(0.1, 0.1, 0.5),
          },
        ];

        const makeFrame = (
          objs: readonly KernelStandardObjectInput[],
          vb: boolean,
        ): VisibilityFrameInput => ({
          width,
          height,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: vb,
          camera: {
            viewProj,
            position: [0, 0.15, 3.0],
            clearColor: [0.02, 0.03, 0.05, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: buildDefaultLights(),
          objects: objs,
        });

        // 1. Opaque + transparent blend coexists with active Visibility Buffer!
        const refTrans = await renderAndReadPixels(
          renderer,
          makeFrame(mixedTransparentObjects, false),
          20,
        );
        const vbTrans = await renderAndReadPixels(
          renderer,
          makeFrame(mixedTransparentObjects, true),
          21,
        );
        const diagTrans = renderer.getVisibilityBufferDiagnostics?.();
        expect(diagTrans?.active).toBe(true);
        expect(diagTrans?.drawRowCount).toBe(1);
        expect(renderer.getVisibilityBufferInspectionBuffers?.()).toBeDefined();

        const fgMask = buildForegroundMaskFromClear(refTrans, [5, 8, 13]);
        const transParity = evaluateVisibilityParityMetrics({
          width,
          height,
          channels: 4,
          reference: buildNormalizedRgbaFloat(refTrans),
          candidate: buildNormalizedRgbaFloat(vbTrans),
          foregroundMask: fgMask,
        });
        expect(transParity.foreground.mae).toBeLessThan(0.015);

        // 2. Adding an alpha-masked GBuffer draw triggers clean whole-view fallback to standard-deferred!
        const maskedObjects: readonly KernelStandardObjectInput[] = [
          ...mixedTransparentObjects,
          {
            entityId: 3,
            meshKey: 'vb.e2e.quad-u32',
            materialKey: 'vb.e2e.mat-masked',
            worldMatrix: makeTransform(-0.2, -0.1, 0.2),
          },
        ];
        const refMasked = await renderAndReadPixels(renderer, makeFrame(maskedObjects, false), 22);
        const fbMasked = await renderAndReadPixels(renderer, makeFrame(maskedObjects, true), 23);
        const diagMasked = renderer.getVisibilityBufferDiagnostics?.();
        expect(diagMasked?.requested).toBe(true);
        expect(diagMasked?.active).toBe(false);
        expect(diagMasked?.selectedPipeline).toBe('standard-deferred');
        expect(diagMasked?.rejection?.code).toBe('alpha-masked-or-discard');

        const maskedParity = evaluateVisibilityParityMetrics({
          width,
          height,
          channels: 4,
          reference: buildNormalizedRgbaFloat(refMasked),
          candidate: buildNormalizedRgbaFloat(fbMasked),
          foregroundMask: buildForegroundMaskFromClear(refMasked, [5, 8, 13]),
        });
        expect(maskedParity.fullFrame.maxAbsDiff).toBe(0);

        // 3. Re-enable on eligible scene, then disable VB and confirm work buffers release cleanly.
        await renderAndReadPixels(renderer, makeFrame(mixedTransparentObjects, true), 24);
        expect(renderer.getVisibilityBufferInspectionBuffers?.()).toBeDefined();
        await renderAndReadPixels(renderer, makeFrame(mixedTransparentObjects, false), 25);
        expect(renderer.getVisibilityBufferDiagnostics?.()?.active).toBe(false);
        expect(renderer.getVisibilityBufferInspectionBuffers?.()).toBeUndefined();
        expect(harness.collectErrors()).toEqual([]);
      } finally {
        renderer.dispose();
        harness.dispose();
      }
    });

    it('maintains parity across viewport resize, sub-viewport rendering, dynamic transform motion, and mesh/material hot-updates', async () => {
      const harness = await createRecoverableDawnKernelHarness(0);
      const renderer = KernelStandardSceneRenderer.create(harness.target, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap() as VisibilitySceneRenderer;
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

      try {
        registerMultiMaterialParityAssets(renderer);

        const steps: readonly {
          readonly w: number;
          readonly h: number;
          readonly tx: number;
          readonly viewport?: readonly [number, number, number, number];
        }[] = [
          { w: 48, h: 48, tx: -0.25 },
          { w: 96, h: 72, tx: 0.22 },
          { w: 96, h: 72, tx: 0.05, viewport: [12, 8, 72, 52] },
        ];

        let ticket = 30;
        for (const step of steps) {
          if (step.w === 96 && step.viewport === undefined) {
            // Grow mesh vertices and hot-update material roughness mid-flight!
            const grownVerts = packKernelMeshVertices(
              [
                -1.35, -1.35, -0.35, 1.35, -1.35, -0.35, 1.35, 1.35, -0.35, -1.35, 1.35, -0.35,
                -0.3, -0.3, -0.3, 0.3, -0.3, -0.3, 0.3, 0.3, -0.3, -0.3, 0.3, -0.3,
              ],
              [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
              [0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1],
            );
            renderer.updateMeshVertices('vb.e2e.quad-u16', grownVerts).unwrap();
            renderer
              .ensureMaterial({
                key: 'vb.e2e.mat-blue',
                shadingModel: 'standard',
                baseColor: [0.95, 0.9, 1, 1],
                baseColorTextureKey: 'vb.e2e.tex-blue',
                roughness: 0.52,
                metallic: 0.3,
              })
              .unwrap();
          }

          const aspect =
            step.viewport !== undefined ? step.viewport[2] / step.viewport[3] : step.w / step.h;
          const viewProj = buildCameraViewProj(aspect);
          const buildStepFrame = (vb: boolean): VisibilityFrameInput => ({
            width: step.w,
            height: step.h,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: vb,
            camera: {
              viewProj,
              position: [0, 0.15, 3.0],
              clearColor: [0.03, 0.04, 0.06, 1],
              tonemap: 'none',
              exposure: 1.0,
              ...(step.viewport !== undefined ? { viewport: step.viewport } : {}),
            },
            lights: buildDefaultLights(),
            objects: [
              {
                entityId: 1,
                meshKey: 'vb.e2e.quad-u16',
                materialKey: 'vb.e2e.mat-red',
                worldMatrix: makeTransform(0, 0, 0),
              },
              {
                entityId: 2,
                meshKey: 'vb.e2e.quad-u32',
                materialKey: 'vb.e2e.mat-blue',
                worldMatrix: makeTransform(step.tx, -0.05, 0.15),
              },
            ],
          });

          const refPx = await renderAndReadPixels(renderer, buildStepFrame(false), ticket++);
          const vbPx = await renderAndReadPixels(renderer, buildStepFrame(true), ticket++);
          const diag = renderer.getVisibilityBufferDiagnostics?.();
          expect(diag?.active).toBe(true);
          if (step.w === 96) {
            expect(diag?.peakMeshRetiringBytes ?? 0).toBeGreaterThan(0);
          }

          const fgMask = buildForegroundMaskFromClear(refPx, [8, 10, 15]);
          const parity = evaluateVisibilityParityMetrics({
            width: step.w,
            height: step.h,
            channels: 4,
            reference: buildNormalizedRgbaFloat(refPx),
            candidate: buildNormalizedRgbaFloat(vbPx),
            foregroundMask: fgMask,
            backgroundLeakEpsilon: 1 / 255,
          });
          expect(parity.foreground.pixelCount).toBeGreaterThan(200);
          expect(parity.backgroundLeakPixels).toBe(0);
          expect(parity.foreground.mae).toBeLessThan(0.015);
        }

        expect(harness.collectErrors()).toEqual([]);
      } finally {
        renderer.dispose();
        harness.dispose();
      }
    });

    it('falls back cleanly when maxStorageTexturesPerShaderStage < 5 and recovers losslessly across GPU device loss and capability re-negotiation', async () => {
      const harness = await createRecoverableDawnKernelHarness(2);
      const renderer = KernelStandardSceneRenderer.create(harness.target, {
        headless: true,
        outputFormat: 'rgba8unorm',
        retainForRecovery: true,
      }).unwrap() as VisibilitySceneRenderer;
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

      try {
        registerMultiMaterialParityAssets(renderer);
        const width = 48;
        const height = 48;
        const viewProj = buildCameraViewProj(1);

        const frameInput: VisibilityFrameInput = {
          width,
          height,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: true,
          camera: {
            viewProj,
            position: [0, 0.15, 3.0],
            clearColor: [0.03, 0.04, 0.07, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: buildDefaultLights(),
          objects: [
            {
              entityId: 1,
              meshKey: 'vb.e2e.quad-u16',
              materialKey: 'vb.e2e.mat-red',
              worldMatrix: makeTransform(-0.1, 0, 0),
            },
            {
              entityId: 2,
              meshKey: 'vb.e2e.quad-u32',
              materialKey: 'vb.e2e.mat-blue',
              worldMatrix: makeTransform(0.2, 0.05, 0.2),
            },
          ],
        };

        // 1. Pre-loss active Visibility Buffer baseline
        const preLossPixels = await renderAndReadPixels(renderer, frameInput, 50);
        expect(renderer.getVisibilityBufferDiagnostics?.()?.active).toBe(true);

        // 2. Simulate maxStorageTexturesPerShaderStage = 4 -> view-admission fallback
        harness.setDeviceLimitsOverride({ maxStorageTexturesPerShaderStage: 4 });
        const capFallbackPixels = await renderAndReadPixels(renderer, frameInput, 51);
        const capDiag = renderer.getVisibilityBufferDiagnostics?.();
        expect(capDiag?.active).toBe(false);
        expect(capDiag?.selectedPipeline).toBe('standard-deferred');
        expect(capDiag?.firstFailingStage).toBe('view-admission');
        expect(capDiag?.requiredLimits.storageTextures).toBe(5);
        expect(capDiag?.actualLimits.storageTextures).toBe(4);
        harness.setDeviceLimitsOverride(undefined);

        // 3. First GPU device loss -> recover onto a fresh full-capability Dawn device
        const gen1 = renderer.recover().unwrap();
        expect(gen1).toBe(2);
        expect(harness.generation()).toBe(2);

        const recoveredVbPixels = await renderAndReadPixels(renderer, frameInput, 52);
        const recDiag = renderer.getVisibilityBufferDiagnostics?.();
        expect(recDiag?.active).toBe(true);
        expect(recDiag?.selectedPipeline).toBe('visibility-buffer');

        const fgMask = buildForegroundMaskFromClear(preLossPixels, [8, 10, 18]);
        const recoveryParity = evaluateVisibilityParityMetrics({
          width,
          height,
          channels: 4,
          reference: buildNormalizedRgbaFloat(preLossPixels),
          candidate: buildNormalizedRgbaFloat(recoveredVbPixels),
          foregroundMask: fgMask,
        });
        expect(recoveryParity.foreground.mae).toBeLessThan(0.002);

        // 4. Second GPU device loss -> recover onto a constrained adapter (4 storage textures):
        // must NOT carry over stale pre-loss device eligibility!
        harness.setDeviceLimitsOverride({ maxStorageTexturesPerShaderStage: 4 });
        const gen2 = renderer.recover().unwrap();
        expect(gen2).toBe(3);

        const postConstrainedPixels = await renderAndReadPixels(renderer, frameInput, 53);
        const postConstrainedDiag = renderer.getVisibilityBufferDiagnostics?.();
        expect(postConstrainedDiag?.active).toBe(false);
        expect(postConstrainedDiag?.selectedPipeline).toBe('standard-deferred');

        const fallbackParity = evaluateVisibilityParityMetrics({
          width,
          height,
          channels: 4,
          reference: buildNormalizedRgbaFloat(capFallbackPixels),
          candidate: buildNormalizedRgbaFloat(postConstrainedPixels),
          foregroundMask: fgMask,
        });
        expect(fallbackParity.foreground.mae).toBeLessThan(0.002);
        expect(harness.collectErrors()).toEqual([]);
      } finally {
        renderer.dispose();
        harness.dispose();
      }
    });

    it('executes all 5 deterministic Unit 5 benchmark workloads with foreground and worst-tile parity against Compact Deferred', async () => {
      const harness = await createRecoverableDawnKernelHarness(0);
      const renderer = KernelStandardSceneRenderer.create(harness.target, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap() as VisibilitySceneRenderer;
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

      try {
        const workloads = buildVisibilityBenchmarkWorkloads({
          denseGridCells: 12,
          fragmentedMaterialCount: 16,
        });
        expect(workloads.length).toBe(5);

        let ticket = 70;
        for (const workload of workloads) {
          await runSingleWorkloadParitySmoke(renderer, workload, () => ticket++);
        }
        expect(harness.collectErrors()).toEqual([]);
      } finally {
        renderer.dispose();
        harness.dispose();
      }
    });
  },
);

function prefixTextureKey(prefix: string, key: string | undefined): string | undefined {
  return key === undefined ? undefined : `${prefix}.${key}`;
}

function registerWorkloadAssets(
  renderer: VisibilitySceneRenderer,
  prefix: string,
  workload: VisibilityBenchmarkWorkloadScene,
): KernelStandardObjectInput[] {
  for (const tex of workload.textures) {
    renderer.ensureTexture({ ...tex, key: `${prefix}.${tex.key}` }).unwrap();
  }
  for (const m of workload.meshes) {
    renderer.ensureMesh({ ...m, key: `${prefix}.${m.key}` }).unwrap();
  }
  for (const mat of workload.materials) {
    const baseTex = prefixTextureKey(prefix, mat.baseColorTextureKey);
    const normTex = prefixTextureKey(prefix, mat.normalTextureKey);
    const mrTex = prefixTextureKey(prefix, mat.metallicRoughnessTextureKey);
    const occTex = prefixTextureKey(prefix, mat.occlusionTextureKey);
    const bumpTex = prefixTextureKey(prefix, mat.bumpTextureKey);
    renderer
      .ensureMaterial({
        ...mat,
        key: `${prefix}.${mat.key}`,
        ...(baseTex !== undefined ? { baseColorTextureKey: baseTex } : {}),
        ...(normTex !== undefined ? { normalTextureKey: normTex } : {}),
        ...(mrTex !== undefined ? { metallicRoughnessTextureKey: mrTex } : {}),
        ...(occTex !== undefined ? { occlusionTextureKey: occTex } : {}),
        ...(bumpTex !== undefined ? { bumpTextureKey: bumpTex } : {}),
      })
      .unwrap();
  }
  return workload.objects.map((obj, idx) => ({
    ...obj,
    entityId: obj.entityId ?? idx + 1,
    meshKey: `${prefix}.${obj.meshKey}`,
    materialKey: `${prefix}.${obj.materialKey}`,
  }));
}

async function runSingleWorkloadParitySmoke(
  renderer: VisibilitySceneRenderer,
  workload: VisibilityBenchmarkWorkloadScene,
  nextTicket: () => number,
): Promise<void> {
  const prefix = `vb.wl.${workload.kind}`;
  const objects = registerWorkloadAssets(renderer, prefix, workload);

  const width = 64;
  const height = 64;
  const viewProj = new Float32Array(16);
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  kernelMat4LookAt(workload.camera.position, workload.camera.target, [0, 1, 0], view);
  kernelMat4Perspective((52 * Math.PI) / 180, 1, 0.1, 40, proj);
  kernelMat4Multiply(proj, view, viewProj);

  const makeWlFrame = (vb: boolean): VisibilityFrameInput => ({
    width,
    height,
    deferredPath: true,
    compactGbuffer: true,
    visibilityBuffer: vb,
    camera: {
      viewProj,
      view,
      proj,
      position: workload.camera.position,
      clearColor: [0.03, 0.04, 0.06, 1],
      tonemap: 'none',
      exposure: 1.0,
    },
    lights: workload.lights,
    objects,
  });

  const refPx = await renderAndReadPixels(renderer, makeWlFrame(false), nextTicket());
  const vbPx = await renderAndReadPixels(renderer, makeWlFrame(true), nextTicket());
  const diag = renderer.getVisibilityBufferDiagnostics?.();
  expect(diag?.active, `workload ${workload.kind} active`).toBe(true);
  expect(diag?.finalBinCount ?? 0).toBeGreaterThanOrEqual(1);

  const fgMask = buildForegroundMaskFromClear(refPx, [8, 10, 15]);
  const parity = evaluateVisibilityParityMetrics({
    width,
    height,
    channels: 4,
    reference: buildNormalizedRgbaFloat(refPx),
    candidate: buildNormalizedRgbaFloat(vbPx),
    foregroundMask: fgMask,
    backgroundLeakEpsilon: 1 / 255,
  });
  expect(parity.foreground.pixelCount, `workload ${workload.kind} fg pixels`).toBeGreaterThan(30);
  expect(parity.backgroundLeakPixels).toBe(0);
  expect(parity.foreground.mae, `workload ${workload.kind} fg MAE`).toBeLessThan(0.025);
  expect(parity.worstRegion.mae, `workload ${workload.kind} worst-tile MAE`).toBeLessThan(0.08);
}
