import {
  buildFrameModel,
  decodeTape,
  kernelDeviceRecorder,
  summarizePasses,
} from '@forgeax/engine-rhi-debug';
import { describe, expect, it } from 'vitest';
import type { KernelGpuDeviceObserver } from '../contract.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelStandardLightInput,
  type KernelStandardRenderObjectInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  MAX_CACHED_SURFACE_SHADE_PROGRAMS,
  packKernelMeshVertices,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

const REVIEW_LIGHTS: readonly KernelStandardLightInput[] = [
  {
    kind: 'directional',
    direction: [0, 0, -1],
    color: [1, 1, 1],
    intensity: 2.5,
  },
];

function buildOrthoLikeCamera(aspect = 1): {
  view: Float32Array;
  proj: Float32Array;
  viewProj: Float32Array;
} {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt([0, 0, 2.5], [0, 0, 0], [0, 1, 0], view);
  kernelMat4Perspective((48 * Math.PI) / 180, aspect, 0.1, 20, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { view, proj, viewProj };
}

function buildWorldQuad(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  z = 0,
): { vertices: Float32Array; indices: Uint16Array } {
  const vertices = packKernelMeshVertices(
    [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z],
    [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
    [0, 0, 1, 0, 1, 1, 0, 1],
  );
  return { vertices, indices: new Uint16Array([0, 1, 2, 0, 2, 3]) };
}

function distinctColor(programIndex: number): readonly [number, number, number, number] {
  const r = (((programIndex * 37) % 180) + 55) / 255;
  const g = (((programIndex * 73) % 180) + 55) / 255;
  const b = (((programIndex * 109) % 180) + 55) / 255;
  return [r, g, b, 1];
}

function distinctSurfaceWgsl(programIndex: number): string {
  const scale = (1 - ((programIndex % 512) + 1) * 1e-6).toFixed(7);
  return /* wgsl */ `
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var d = default_surface_data(input);
  d.baseColor = d.baseColor * vec3<f32>(1.0, 1.0, ${scale});
  return d;
}
`;
}

function maxChannelAbsDiff(a: Uint8Array, b: Uint8Array): number {
  let maxDiff = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
    if (d > maxDiff) maxDiff = d;
  }
  return maxDiff;
}

function sampleRgba(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const off = (y * width + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0, pixels[off + 3] ?? 0];
}

interface TrackedVisibilityGpuBuffers {
  device: GPUDevice | undefined;
  createdCount: number;
  destroyedCount: number;
  peakBytes: number;
  liveBytes: number;
  readonly liveLabels: Map<GPUBuffer, { label: string; size: number }>;
}

function createVisibilityBufferLifecycleObserver(delegate?: KernelGpuDeviceObserver): {
  readonly observer: KernelGpuDeviceObserver;
  readonly tracked: TrackedVisibilityGpuBuffers;
} {
  const tracked: TrackedVisibilityGpuBuffers = {
    device: undefined,
    createdCount: 0,
    destroyedCount: 0,
    peakBytes: 0,
    liveBytes: 0,
    liveLabels: new Map(),
  };

  const observer: KernelGpuDeviceObserver = {
    async deviceCreated(device: GPUDevice) {
      tracked.device = device;
      const origCreateBuffer = device.createBuffer.bind(device);
      device.createBuffer = ((descriptor: GPUBufferDescriptor): GPUBuffer => {
        const buf = origCreateBuffer(descriptor);
        const label = descriptor.label ?? '';
        if (label.startsWith('visibility.')) {
          const size = descriptor.size;
          tracked.createdCount += 1;
          tracked.liveBytes += size;
          if (tracked.liveBytes > tracked.peakBytes) {
            tracked.peakBytes = tracked.liveBytes;
          }
          tracked.liveLabels.set(buf, { label, size });
          const origDestroy = buf.destroy.bind(buf);
          let destroyed = false;
          buf.destroy = () => {
            if (!destroyed) {
              destroyed = true;
              tracked.destroyedCount += 1;
              const rec = tracked.liveLabels.get(buf);
              if (rec !== undefined) {
                tracked.liveBytes -= rec.size;
                tracked.liveLabels.delete(buf);
              }
            }
            origDestroy();
          };
        }
        return buf;
      }) as typeof device.createBuffer;
      await delegate?.deviceCreated(device);
    },
    frameSubmitted() {
      delegate?.frameSubmitted?.();
    },
    deviceRetired(reason: string) {
      delegate?.deviceRetired?.(reason);
    },
  };

  return { observer, tracked };
}

describe('Visibility Buffer v1 Post-Merge Review Hardening (Dawn WebGPU)', () => {
  it('Repro 1A: full cache + earliest program A + brand-new program B in the same frame keeps both valid and matches Compact Deferred', async () => {
    expect(MAX_CACHED_SURFACE_SHADE_PROGRAMS).toBe(256);

    const kernel = await createOwnedHeadlessKernel();
    const deviceErrors: string[] = [];
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      // Verify default controller cache capacity is strictly MAX_CACHED_SURFACE_SHADE_PROGRAMS (256),
      // then use a controlled capacity (8) so full-cache saturation + eviction runs in <15s even on
      // software Vulkan (Lavapipe LLVM JIT) while exercising the exact same GPU cache & retirement path.
      expect(renderer._getVisibilityBufferShadeCacheState()).toEqual({
        maxPrograms: 256,
        cachedCount: 0,
        pendingRetiredCount: 0,
      });
      const controlledCacheCap = 8;
      renderer._setVisibilityBufferMaxCachedShadePrograms(controlledCacheCap);
      expect(renderer._getVisibilityBufferShadeCacheState().maxPrograms).toBe(controlledCacheCap);

      const cam = buildOrthoLikeCamera(1);
      renderer.ensureMesh({ key: 'm-left', ...buildWorldQuad(-0.92, -0.8, -0.06, 0.8) }).unwrap();
      renderer.ensureMesh({ key: 'm-right', ...buildWorldQuad(0.06, -0.8, 0.92, 0.8) }).unwrap();

      // Register controlledCacheCap + 2 (0..9) genuinely distinct surface_v1 compute programs.
      for (let i = 0; i <= controlledCacheCap + 1; i++) {
        renderer
          .ensureMaterial({
            key: `mat-prog-${i}`,
            baseColor: distinctColor(i),
            roughness: 0.65,
            metallic: 0.0,
            visibilitySurfaceSpec: {
              surfaceModuleWgsl: distinctSurfaceWgsl(i),
              forceTier0Layout: true,
            },
          })
          .unwrap();
      }

      // Pre-fill all 8 cache slots across warm-up batches of 4 distinct programs
      // so mat-prog-0 is strictly the oldest LRU entry in surfaceShadeCache.
      const batchSize = 4;
      for (let base = 0; base < controlledCacheCap; base += batchSize) {
        const objects: KernelStandardRenderObjectInput[] = [];
        for (let k = 0; k < batchSize; k++) {
          const idx = base + k;
          objects.push({
            entityId: idx + 1,
            meshKey: k % 2 === 0 ? 'm-left' : 'm-right',
            materialKey: `mat-prog-${idx}`,
            worldMatrix: IDENTITY,
          });
        }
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
              position: [0, 0, 2.5],
              tonemap: 'none',
            },
            lights: REVIEW_LIGHTS,
            objects,
          })
          .unwrap();
        expect(renderer.getVisibilityBufferDiagnostics()?.active).toBe(true);
        expect(renderer.getVisibilityBufferDiagnostics()?.wgslBuildCount).toBe(batchSize);
      }
      expect(renderer._getVisibilityBufferShadeCacheState()).toEqual({
        maxPrograms: controlledCacheCap,
        cachedCount: controlledCacheCap,
        pendingRetiredCount: 0,
      });

      // Critical Repro 1A frame: simultaneously render visible left quad with earliest cached
      // program A (mat-prog-0) and visible right quad with brand-new program B (mat-prog-8).
      const pairObjects: readonly KernelStandardRenderObjectInput[] = [
        { entityId: 501, meshKey: 'm-left', materialKey: 'mat-prog-0', worldMatrix: IDENTITY },
        {
          entityId: 502,
          meshKey: 'm-right',
          materialKey: `mat-prog-${controlledCacheCap}`,
          worldMatrix: IDENTITY,
        },
      ];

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
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects: pairObjects,
          readbackTicketId: 101,
        })
        .unwrap();
      const diag1a = renderer.getVisibilityBufferDiagnostics();
      expect(diag1a?.active).toBe(true);
      expect(diag1a?.selectedPipeline).toBe('visibility-buffer');
      expect(diag1a?.shaderProgramCount).toBe(2);
      expect(diag1a?.finalBinCount).toBe(2);
      // Program A hit the structural cache (0 rebuilds); only brand-new Program B built WGSL (1),
      // evicting mat-prog-1 into deferred retiredShaders without destroying it mid-frame.
      expect(diag1a?.wgslBuildCount).toBe(1);
      expect(renderer._getVisibilityBufferShadeCacheState()).toEqual({
        maxPrograms: controlledCacheCap,
        cachedCount: controlledCacheCap,
        pendingRetiredCount: 1,
      });
      const vbPixels = (await renderer.readbackTicket(101)).unwrap().pixels;

      // Steady-state repeat of [A, B] -> 0 WGSL builds and deferred evicted shader (#1) retires cleanly.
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
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects: pairObjects,
        })
        .unwrap();
      expect(renderer.getVisibilityBufferDiagnostics()?.wgslBuildCount).toBe(0);
      expect(renderer._getVisibilityBufferShadeCacheState()).toEqual({
        maxPrograms: controlledCacheCap,
        cachedCount: controlledCacheCap,
        pendingRetiredCount: 0,
      });

      // Reference Compact Deferred render of exact same [A, B] scene.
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
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects: pairObjects,
          readbackTicketId: 102,
        })
        .unwrap();
      const refPixels = (await renderer.readbackTicket(102)).unwrap().pixels;

      const leftVb = sampleRgba(vbPixels, 64, 16, 32);
      const rightVb = sampleRgba(vbPixels, 64, 48, 32);
      const leftRef = sampleRgba(refPixels, 64, 16, 32);
      const rightRef = sampleRgba(refPixels, 64, 48, 32);

      // Both quad A and quad B must be non-black, distinct from each other, and match Compact Deferred!
      expect(leftVb[0] + leftVb[1] + leftVb[2]).toBeGreaterThan(80);
      expect(rightVb[0] + rightVb[1] + rightVb[2]).toBeGreaterThan(80);
      expect(leftVb).not.toEqual(rightVb);
      expect(Math.abs(leftVb[0] - leftRef[0])).toBeLessThanOrEqual(2);
      expect(Math.abs(rightVb[0] - rightRef[0])).toBeLessThanOrEqual(2);
      expect(maxChannelAbsDiff(vbPixels, refPixels)).toBeLessThanOrEqual(2);

      // Also verify reverse draw order [brand-new C first, oldest remaining cached mat-prog-2 second].
      const reversePair: readonly KernelStandardRenderObjectInput[] = [
        {
          entityId: 503,
          meshKey: 'm-left',
          materialKey: `mat-prog-${controlledCacheCap + 1}`,
          worldMatrix: IDENTITY,
        },
        { entityId: 504, meshKey: 'm-right', materialKey: 'mat-prog-2', worldMatrix: IDENTITY },
      ];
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
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects: reversePair,
          readbackTicketId: 103,
        })
        .unwrap();
      expect(renderer.getVisibilityBufferDiagnostics()?.active).toBe(true);
      expect(renderer.getVisibilityBufferDiagnostics()?.wgslBuildCount).toBe(1);
      expect(renderer._getVisibilityBufferShadeCacheState()).toEqual({
        maxPrograms: controlledCacheCap,
        cachedCount: controlledCacheCap,
        pendingRetiredCount: 1,
      });
      const revVbPixels = (await renderer.readbackTicket(103)).unwrap().pixels;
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
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects: reversePair,
          readbackTicketId: 104,
        })
        .unwrap();
      const revRefPixels = (await renderer.readbackTicket(104)).unwrap().pixels;
      expect(maxChannelAbsDiff(revVbPixels, revRefPixels)).toBeLessThanOrEqual(2);
      expect(renderer._getVisibilityBufferShadeCacheState().pendingRetiredCount).toBe(0);
      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  }, 120_000);

  it('Repro 1B: 257 genuinely distinct compute programs in a single frame cleanly falls back before graph admission and renders all 257 objects', async () => {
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
      const cam = buildOrthoLikeCamera(1);
      const cols = 17;
      const rows = 16;
      const totalDistinct = MAX_CACHED_SURFACE_SHADE_PROGRAMS + 1; // 257
      const objects: KernelStandardRenderObjectInput[] = [];

      for (let i = 0; i < totalDistinct; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x0 = -0.95 + (col / cols) * 1.9 + 0.008;
        const x1 = -0.95 + ((col + 1) / cols) * 1.9 - 0.008;
        const y0 = -0.95 + (row / rows) * 1.9 + 0.008;
        const y1 = -0.95 + ((row + 1) / rows) * 1.9 - 0.008;
        renderer.ensureMesh({ key: `m-cell-${i}`, ...buildWorldQuad(x0, y0, x1, y1) }).unwrap();
        renderer
          .ensureMaterial({
            key: `mat-cell-${i}`,
            baseColor: distinctColor(i + 17),
            roughness: 0.65,
            metallic: 0.0,
            visibilitySurfaceSpec: {
              surfaceModuleWgsl: distinctSurfaceWgsl(i + 17),
              forceTier0Layout: true,
            },
          })
          .unwrap();
        objects.push({
          entityId: i + 1,
          meshKey: `m-cell-${i}`,
          materialKey: `mat-cell-${i}`,
          worldMatrix: IDENTITY,
        });
      }

      const cap = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: true,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects,
          readbackTicketId: 201,
        })
        .unwrap();
      (await recording.recorder.frameBoundary()).unwrap();
      const tapeBytes = (await cap).unwrap().bytes;
      const fallbackPixels = (await renderer.readbackTicket(201)).unwrap().pixels;

      const diag = renderer.getVisibilityBufferDiagnostics();
      expect(diag?.requested).toBe(true);
      expect(diag?.active).toBe(false);
      expect(diag?.selectedPipeline).toBe('standard-deferred');
      expect(diag?.firstFailingStage).toBe('shader-compilation');
      expect(diag?.reason).toBe('shade-program-cache-exhausted');
      expect(renderer.getVisibilityBufferInspectionBuffers()).toBeUndefined();

      // Fallback occurred BEFORE graph admission: 0 VB passes emitted in captured frame.
      const passes = summarizePasses(buildFrameModel(decodeTape(tapeBytes).unwrap())).map(
        (p) => p.label,
      );
      expect(
        passes.some(
          (l) =>
            l?.includes('visibility-') ||
            l?.includes('material-bin-') ||
            l?.includes('shade-compact-gbuffer'),
        ),
      ).toBe(false);

      // Compare against explicit standard Compact Deferred (visibilityBuffer: false) to verify all 257 objects rendered cleanly.
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: false,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects,
          readbackTicketId: 202,
        })
        .unwrap();
      const refPixels = (await renderer.readbackTicket(202)).unwrap().pixels;

      expect(maxChannelAbsDiff(fallbackPixels, refPixels)).toBe(0);
      // Spot-check non-black lit shading across earliest (#0), middle (#128), and 257th (#256) objects.
      let litPixels = 0;
      for (let p = 0; p < fallbackPixels.length; p += 4) {
        if (
          (fallbackPixels[p] ?? 0) + (fallbackPixels[p + 1] ?? 0) + (fallbackPixels[p + 2] ?? 0) >
          40
        ) {
          litPixels += 1;
        }
      }
      expect(litPixels).toBeGreaterThan(4000);
      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('Repro 2: 3-frame Active -> Mask Fallback -> Disable sequence destroys all working GPU buffers (0 live bytes) and emits 0 VB passes', async () => {
    const recording = kernelDeviceRecorder();
    const { observer, tracked } = createVisibilityBufferLifecycleObserver(recording.observer);
    const kernel = await createOwnedHeadlessKernel(observer);
    const deviceErrors: string[] = [];
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const cam = buildOrthoLikeCamera(1);
      renderer.ensureMesh({ key: 'm-opaque', ...buildWorldQuad(-0.8, -0.8, 0.0, 0.8) }).unwrap();
      renderer.ensureMesh({ key: 'm-mask', ...buildWorldQuad(0.1, -0.8, 0.8, 0.8) }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-opaque',
          baseColor: [0.85, 0.35, 0.2, 1],
          roughness: 0.5,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-mask',
          baseColor: [0.2, 0.8, 0.35, 1],
          alphaMode: 'mask',
          alphaCutoff: 0.5,
        })
        .unwrap();

      // Frame 1: VB enabled & active -> working GPU buffers created (> 0 bytes) & all 6 VB passes executed.
      const f1Cap = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: true,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects: [
            { entityId: 1, meshKey: 'm-opaque', materialKey: 'mat-opaque', worldMatrix: IDENTITY },
          ],
        })
        .unwrap();
      (await recording.recorder.frameBoundary()).unwrap();
      const f1Passes = summarizePasses(
        buildFrameModel(decodeTape((await f1Cap).unwrap().bytes).unwrap()),
      ).map((p) => p.label);

      const diag1 = renderer.getVisibilityBufferDiagnostics();
      expect(diag1?.requested).toBe(true);
      expect(diag1?.active).toBe(true);
      expect(diag1?.selectedPipeline).toBe('visibility-buffer');
      expect(renderer.getVisibilityBufferInspectionBuffers()).toBeDefined();
      expect(tracked.createdCount).toBe(9);
      expect(tracked.liveBytes).toBeGreaterThan(64 * 1024);
      for (const passName of [
        'visibility-init',
        'visibility-raster',
        'material-bin-count',
        'material-bin-reserve',
        'material-bin-scatter',
        'shade-compact-gbuffer',
      ]) {
        expect(f1Passes).toContain(passName);
      }

      // Frame 2: VB still enabled, Mask material introduced -> whole-view fallback to standard-deferred.
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: true,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects: [
            { entityId: 1, meshKey: 'm-opaque', materialKey: 'mat-opaque', worldMatrix: IDENTITY },
            { entityId: 2, meshKey: 'm-mask', materialKey: 'mat-mask', worldMatrix: IDENTITY },
          ],
        })
        .unwrap();
      const diag2 = renderer.getVisibilityBufferDiagnostics();
      expect(diag2?.requested).toBe(true);
      expect(diag2?.active).toBe(false);
      expect(diag2?.selectedPipeline).toBe('standard-deferred');
      expect(diag2?.reason).toBe('alpha-masked-or-discard');
      expect(renderer.getVisibilityBufferInspectionBuffers()).toBeUndefined();

      // Frame 3: VB disabled (visibilityBuffer: false) -> MUST enter cleanup, destroy all 9 working GPU buffers,
      // reset diagnostics to requested=false/active=false, and emit 0 VB passes!
      const f3Cap = recording.recorder.captureFrame();
      (await recording.recorder.frameBoundary()).unwrap();
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: false,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects: [
            { entityId: 1, meshKey: 'm-opaque', materialKey: 'mat-opaque', worldMatrix: IDENTITY },
            { entityId: 2, meshKey: 'm-mask', materialKey: 'mat-mask', worldMatrix: IDENTITY },
          ],
        })
        .unwrap();
      (await recording.recorder.frameBoundary()).unwrap();
      if (tracked.device !== undefined) {
        await tracked.device.queue.onSubmittedWorkDone();
      }
      const f3Passes = summarizePasses(
        buildFrameModel(decodeTape((await f3Cap).unwrap().bytes).unwrap()),
      ).map((p) => p.label);

      const diag3 = renderer.getVisibilityBufferDiagnostics();
      expect(diag3?.requested).toBe(false);
      expect(diag3?.active).toBe(false);
      expect(diag3?.reason).toBe('disabled');
      expect(renderer.getVisibilityBufferInspectionBuffers()).toBeUndefined();
      expect(tracked.destroyedCount).toBe(tracked.createdCount);
      expect(tracked.liveLabels.size).toBe(0);
      expect(tracked.liveBytes).toBe(0);
      expect(
        f3Passes.some(
          (l) =>
            l?.includes('visibility-') ||
            l?.includes('material-bin-') ||
            l?.includes('shade-compact-gbuffer'),
        ),
      ).toBe(false);
      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('Repro 3: eliminates per-frame WGSL string rebuilds (wgslBuildCount === 0 on steady-state frames even across 64 distinct textures)', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const deviceErrors: string[] = [];
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const cam = buildOrthoLikeCamera(1);
      renderer.ensureMesh({ key: 'm-shared', ...buildWorldQuad(-0.1, -0.1, 0.1, 0.1) }).unwrap();

      const objects: KernelStandardRenderObjectInput[] = [];
      for (let i = 0; i < 64; i++) {
        const col = i % 8;
        const row = Math.floor(i / 8);
        const tx = -0.82 + col * 0.235;
        const ty = -0.82 + row * 0.235;
        const r = ((i * 29) % 200) + 55;
        const g = ((i * 61) % 200) + 55;
        const b = ((i * 97) % 200) + 55;
        renderer
          .ensureTexture({
            key: `tex-${i}`,
            width: 2,
            height: 2,
            data: new Uint8Array([r, g, b, 255, r, g, b, 255, r, g, b, 255, r, g, b, 255]),
            srgb: true,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: `mat-tex-${i}`,
            baseColor: [1, 1, 1, 1],
            baseColorTextureKey: `tex-${i}`,
            roughness: 0.6,
          })
          .unwrap();
        objects.push({
          entityId: i + 1,
          meshKey: 'm-shared',
          materialKey: `mat-tex-${i}`,
          worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1]),
        });
      }

      // Cold Frame 1: 64 materials with distinct textures share 1 Standard shader -> wgslBuildCount === 1!
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: true,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects,
        })
        .unwrap();
      const diagCold = renderer.getVisibilityBufferDiagnostics();
      expect(diagCold?.active).toBe(true);
      expect(diagCold?.shaderProgramCount).toBe(1);
      expect(diagCold?.finalBinCount).toBe(64);
      expect(diagCold?.wgslBuildCount).toBe(1);

      // Steady-state Frames 2 & 3 -> wgslBuildCount === 0!
      for (let frame = 2; frame <= 3; frame++) {
        renderer
          .renderFrame({
            width: 128,
            height: 128,
            deferredPath: true,
            compactGbuffer: true,
            visibilityBuffer: true,
            camera: {
              viewProj: cam.viewProj,
              view: cam.view,
              proj: cam.proj,
              position: [0, 0, 2.5],
              tonemap: 'none',
            },
            lights: REVIEW_LIGHTS,
            objects,
            ...(frame === 3 ? { readbackTicketId: 301 } : {}),
          })
          .unwrap();
        const diagSteady = renderer.getVisibilityBufferDiagnostics();
        expect(diagSteady?.active).toBe(true);
        expect(diagSteady?.shaderProgramCount).toBe(1);
        expect(diagSteady?.finalBinCount).toBe(64);
        expect(diagSteady?.wgslBuildCount).toBe(0);
      }

      const vbPixels = (await renderer.readbackTicket(301)).unwrap().pixels;
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          deferredPath: true,
          compactGbuffer: true,
          visibilityBuffer: false,
          camera: {
            viewProj: cam.viewProj,
            view: cam.view,
            proj: cam.proj,
            position: [0, 0, 2.5],
            tonemap: 'none',
          },
          lights: REVIEW_LIGHTS,
          objects,
          readbackTicketId: 302,
        })
        .unwrap();
      const refPixels = (await renderer.readbackTicket(302)).unwrap().pixels;
      expect(maxChannelAbsDiff(vbPixels, refPixels)).toBeLessThanOrEqual(2);
      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
