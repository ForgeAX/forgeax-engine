// Generic Blitz UI overlay feature and frame readback capture controller for NativeRenderKernel.
import {
  type DynamicTextureId,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  type SamplerId,
  type ShaderProgramId,
  SURFACE_SWAPCHAIN_HANDLE,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureOrTempId,
  WGSL_KERNEL_UI_LAYER_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY,
  WGSL_KERNEL_UI_OVERLAY_STRAIGHT,
} from '@forgeax/engine-render-kernel';
import type { createNativeRenderKernel } from '@forgeax/engine-render-kernel/native-cabi';
import type { BlitzCanvasLayer, BlitzUi } from '@forgeax/engine-ui-blitz';
import type { NativeHostSpi } from '../spi.js';

export type NativeRenderKernelLike = Extract<
  ReturnType<typeof createNativeRenderKernel>,
  { ok: true }
>['value'];

export interface BlitzUiOverlayOptions {
  readonly kernel: NativeRenderKernelLike;
  readonly blitzUi: BlitzUi;
  readonly width: number;
  readonly height: number;
  /** Physical swapchain pixel dimensions for `presentUiOnly`; defaults to `width`/`height`. */
  readonly surfaceWidth?: number;
  readonly surfaceHeight?: number;
  readonly backdropSupported: boolean;
  readonly surfaceFormat?: GPUTextureFormat;
  readonly uiOverlayStraight?: boolean;
  readonly clearColor?: readonly [number, number, number, number];
  readonly passPrefix?: string;
  readonly onBeforeSync?: (nowMs: number) => void;
}

export interface BlitzUiOverlayController {
  readonly uiDynTexId: DynamicTextureId;
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  readonly presentedFrames: number;
  readonly uiOnlyPresentedFrames: number;
  readonly activeCanvasLayerCount: number;
  /** Marks a new host rAF tick so UI sync runs lazily only when a real 3D frame renders. */
  beginTick(nowMs: number): void;
  tick(nowMs: number): void;
  /** Updates tracked presentation dimensions after a window resize / DPI change. */
  resize(width: number, height: number): void;
  /**
   * Renders and presents Blitz UI directly to the native window swapchain without requiring
   * an active 3D scene or Three.js renderer (used for main menus, loading screens, and boot).
   */
  presentUiOnly(nowMs?: number, force?: boolean): boolean;
  dispose(): void;
}

export function createBlitzUiOverlayController(
  options: BlitzUiOverlayOptions,
): BlitzUiOverlayController {
  const { kernel, blitzUi, backdropSupported } = options;
  const initialTexWidth = Math.max(1, options.width | 0);
  const initialTexHeight = Math.max(1, options.height | 0);
  let surfaceWidth = Math.max(1, (options.surfaceWidth ?? initialTexWidth) | 0);
  let surfaceHeight = Math.max(1, (options.surfaceHeight ?? initialTexHeight) | 0);
  const fallbackSurfaceFormat: GPUTextureFormat = options.surfaceFormat ?? 'rgba8unorm';
  const uiOverlayWgsl = options.uiOverlayStraight
    ? WGSL_KERNEL_UI_OVERLAY_STRAIGHT
    : WGSL_KERNEL_UI_OVERLAY;
  const clearColor: readonly [number, number, number, number] = options.clearColor ?? [
    0.05, 0.055, 0.07, 1.0,
  ];
  const prefix = options.passPrefix ?? 'forgeax-blitz';
  const isVelloGpuCompositor =
    typeof blitzUi.paintBackend === 'function' && blitzUi.paintBackend() === 'vello_gpu';
  const supportsFusedNativeUiBg = (() => {
    if (!isVelloGpuCompositor || typeof kernel.getThreadStats !== 'function') return false;
    const statsRes = kernel.getThreadStats();
    return (
      statsRes.ok &&
      (statsRes.value as { readonly supportsFusedNativeUiBg?: boolean }).supportsFusedNativeUiBg ===
        true
    );
  })();
  const useNativeUiCompositor = (): boolean =>
    isVelloGpuCompositor &&
    (typeof blitzUi.isCompositorActive === 'function' ? blitzUi.isCompositorActive() : true);
  const dynTexRes = kernel.assets.createDynamicTexture({
    width: isVelloGpuCompositor ? 1 : initialTexWidth,
    height: isVelloGpuCompositor ? 1 : initialTexHeight,
    format: TEXTURE_FORMAT_RGBA8_UNORM,
  });
  if (!dynTexRes.ok) throw dynTexRes.error;
  const uiDynTexId: DynamicTextureId = dynTexRes.value;

  let uiRevision = 1;
  let presentedFrames = 0;
  let uiOnlyPresentedFrames = 0;
  let lastUiOnlyPresentMs = -1000;
  let uiOnlyFrameId = 1;
  let uiOnlySamplerId: SamplerId | undefined;
  let uiOnlyOverlayShaderId: ShaderProgramId | undefined;
  let uiOnlyLayerShaderId: ShaderProgramId | undefined;
  let activeCanvasLayers: readonly BlitzCanvasLayer[] = [];
  let pendingTickNowMs: number | undefined;
  let pendingTickSynced = true;
  const layerUboF32 = new Float32Array(8);
  const layerUboBytes = new Uint8Array(layerUboF32.buffer);

  const resolveLiveSurfaceFormat = (): GPUTextureFormat => {
    if (typeof kernel.getThreadStats === 'function') {
      const statsRes = kernel.getThreadStats();
      if (statsRes.ok && statsRes.value.surfaceFormat) {
        return statsRes.value.surfaceFormat as GPUTextureFormat;
      }
    }
    return fallbackSurfaceFormat;
  };

  const ensureUiOnlyResources = (): boolean => {
    if (uiOnlySamplerId !== undefined && uiOnlyOverlayShaderId !== undefined) return true;
    if (
      typeof kernel.beginFrame !== 'function' ||
      typeof kernel.submitFrame !== 'function' ||
      typeof kernel.assets.createSampler !== 'function' ||
      typeof kernel.assets.registerShaderProgram !== 'function'
    ) {
      return false;
    }
    const surfaceFormat = resolveLiveSurfaceFormat();
    const smpRes = kernel.assets.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      label: `${prefix}.ui-only.sampler`,
    });
    if (!smpRes.ok) return false;
    const overlayRes = kernel.assets.registerShaderProgram({
      code: uiOverlayWgsl,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [surfaceFormat],
      blendMode: 'alpha',
      label: `${prefix}.ui-only.overlay`,
    });
    if (!overlayRes.ok) {
      kernel.assets.destroySampler?.(smpRes.value);
      return false;
    }
    const layerRes = kernel.assets.registerShaderProgram({
      code: WGSL_KERNEL_UI_LAYER_OVERLAY,
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_main',
      layoutFamilyId: 0,
      colorFormats: [surfaceFormat],
      blendMode: 'alpha',
      label: `${prefix}.ui-only.layer`,
    });
    uiOnlySamplerId = smpRes.value;
    uiOnlyOverlayShaderId = overlayRes.value;
    if (layerRes.ok) {
      uiOnlyLayerShaderId = layerRes.value;
    }
    return true;
  };

  const allocCanvasLayerTex = (w: number, h: number): number => {
    const res = kernel.assets.createDynamicTexture({
      width: Math.max(1, w | 0),
      height: Math.max(1, h | 0),
      format: TEXTURE_FORMAT_RGBA8_UNORM,
    });
    if (!res.ok) throw res.error;
    return res.value as number;
  };
  const destroyCanvasLayerTex = (texId: number): void => {
    kernel.assets.destroyDynamicTexture(texId as DynamicTextureId);
  };

  const runOverlaySync = (nowMs: number): void => {
    pendingTickSynced = true;
    options.onBeforeSync?.(nowMs);
    if (typeof blitzUi.syncPromotedCanvases === 'function') {
      activeCanvasLayers = blitzUi.syncPromotedCanvases(
        kernel.rawNativeHandle,
        allocCanvasLayerTex,
        destroyCanvasLayerTex,
        nowMs,
      );
    }
    blitzUi.paintIntoKernel(
      nowMs,
      kernel.rawNativeHandle,
      uiDynTexId,
      uiRevision++,
      backdropSupported,
    );
  };

  const syncIfPendingForRender = (): void => {
    if (!pendingTickSynced && pendingTickNowMs !== undefined) {
      runOverlaySync(pendingTickNowMs);
    }
  };

  blitzUi.paintIntoKernel(0, kernel.rawNativeHandle, uiDynTexId, uiRevision++, backdropSupported);

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: `${prefix}-ui-overlay`,
    stage: 'before-present',
    ...(supportsFusedNativeUiBg ? { consumesUnblittedSceneColor: true } : {}),
    install(builder, targets) {
      const fusedBg =
        supportsFusedNativeUiBg &&
        targets.currentColor !== undefined &&
        targets.currentColor.id !== targets.outputTarget.id
          ? targets.currentColor
          : undefined;
      const target =
        fusedBg !== undefined
          ? targets.outputTarget
          : (targets.currentColor ?? targets.outputTarget);
      const colorAttachments = [{ target, loadOp: 'load', storeOp: 'store' }] as const;
      const layerBgs: number[] = [];
      const externalCanvasLayers = (): readonly BlitzCanvasLayer[] =>
        useNativeUiCompositor()
          ? activeCanvasLayers.filter((layer) => !layer.compositedInNativeUi)
          : activeCanvasLayers;
      const addPromotedCanvasesPass = () =>
        builder.addRasterPass(`${prefix}-promoted-canvases`, {
          colorAttachments,
          when: () => {
            syncIfPendingForRender();
            return externalCanvasLayers().length > 0;
          },
          prepare(frame, r) {
            layerBgs.length = 0;
            for (const layer of externalCanvasLayers()) {
              layerUboF32.set(layer.viewportRect);
              layerUboF32[4] = layer.width;
              layerUboF32[5] = layer.height;
              layerUboF32[6] = layer.borderRadius;
              layerUboF32[7] = 1.0;
              const u = r.writeUniform(layerUboBytes);
              layerBgs.push(
                r
                  .beginBindingSet()
                  .bindDynamicTexture(0, layer.texId as DynamicTextureId)
                  .bindSampler(1, frame.postSampler)
                  .bindUniformSlice(2, u.offset, u.length)
                  .finish(),
              );
            }
          },
          encode(pass, frame) {
            for (const layerBg of layerBgs) {
              pass.drawFullscreen(frame.shaders.uiLayerOutput, layerBg as never);
            }
          },
        });
      if (fusedBg === undefined) {
        const promoted = addPromotedCanvasesPass();
        if (!promoted.ok) return promoted;
      }
      const uiTexture = builder.importTexture(
        `${prefix}-ui-texture`,
        { format: 'rgba8unorm' },
        () => uiDynTexId,
      );
      if (!uiTexture.ok) return uiTexture;
      if (backdropSupported || isVelloGpuCompositor) {
        const uiPass = builder.addNativeUiPass(`${prefix}-ui-raster`, {
          backdrop: target,
          output: uiTexture.value,
          ...(fusedBg !== undefined
            ? {
                background: fusedBg,
                when: () => {
                  syncIfPendingForRender();
                  return true;
                },
              }
            : {}),
        });
        if (!uiPass.ok) return uiPass;
      }
      if (fusedBg !== undefined) {
        targets.setCurrentColor?.(target);
        const promoted = addPromotedCanvasesPass();
        if (!promoted.ok) return promoted;
      }
      let bg = 0;
      return builder.addRasterPass(`${prefix}-ui-composite`, {
        colorAttachments,
        reads: [uiTexture.value],
        ...(isVelloGpuCompositor
          ? {
              when: () => {
                if (useNativeUiCompositor()) {
                  presentedFrames++;
                  return false;
                }
                return true;
              },
            }
          : {}),
        prepare(frame, r) {
          presentedFrames++;
          bg = r
            .beginBindingSet()
            .bindDynamicTexture(0, r.texture(uiTexture.value))
            .bindSampler(1, frame.postSampler)
            .finish();
        },
        encode(pass, frame) {
          pass.drawFullscreen(frame.shaders.uiOverlayOutput, bg as never);
        },
      });
    },
  };

  return {
    uiDynTexId,
    feature,
    get presentedFrames() {
      return presentedFrames;
    },
    get uiOnlyPresentedFrames() {
      return uiOnlyPresentedFrames;
    },
    get activeCanvasLayerCount() {
      return activeCanvasLayers.length;
    },
    beginTick(nowMs: number): void {
      pendingTickNowMs = nowMs;
      pendingTickSynced = false;
    },
    tick(nowMs: number): void {
      pendingTickNowMs = nowMs;
      runOverlaySync(nowMs);
    },
    resize(nextWidth: number, nextHeight: number): void {
      surfaceWidth = Math.max(1, nextWidth | 0);
      surfaceHeight = Math.max(1, nextHeight | 0);
    },
    presentUiOnly(nowMs = performance.now(), force = false): boolean {
      if (!force && nowMs - lastUiOnlyPresentMs < 16) return false;
      pendingTickNowMs = nowMs;
      runOverlaySync(nowMs);
      if (
        !ensureUiOnlyResources() ||
        uiOnlySamplerId === undefined ||
        uiOnlyOverlayShaderId === undefined
      ) {
        return false;
      }
      const recRes = kernel.beginFrame(uiOnlyFrameId++, surfaceWidth, surfaceHeight);
      if (!recRes.ok) return false;
      const rec = recRes.value;
      const swapchainTarget = SURFACE_SWAPCHAIN_HANDLE as TextureOrTempId;

      const fallbackCanvasLayers = useNativeUiCompositor()
        ? activeCanvasLayers.filter((layer) => !layer.compositedInNativeUi)
        : activeCanvasLayers;
      const layerBgs: number[] = [];
      if (uiOnlyLayerShaderId !== undefined && fallbackCanvasLayers.length > 0) {
        for (const layer of fallbackCanvasLayers) {
          layerUboF32.set(layer.viewportRect);
          layerUboF32[4] = layer.width;
          layerUboF32[5] = layer.height;
          layerUboF32[6] = layer.borderRadius;
          layerUboF32[7] = 1.0;
          const u = rec.writeUniform(layerUboBytes);
          layerBgs.push(
            rec
              .beginBindingSet()
              .bindDynamicTexture(0, layer.texId as DynamicTextureId)
              .bindSampler(1, uiOnlySamplerId)
              .bindUniformSlice(2, u.offset, u.length)
              .finish(),
          );
        }
      }

      rec.beginRenderPass({
        colorAttachments: [
          {
            texture: swapchainTarget,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor,
            isSurface: true,
          },
        ],
      });
      if (uiOnlyLayerShaderId !== undefined) {
        for (const layerBg of layerBgs) {
          rec.drawFullscreen(uiOnlyLayerShaderId, layerBg as never);
        }
      }
      rec.endRenderPass();

      if (backdropSupported || isVelloGpuCompositor) {
        rec.rasterNativeUi(swapchainTarget, uiDynTexId);
      }

      if (!useNativeUiCompositor()) {
        const uiBg = rec
          .beginBindingSet()
          .bindDynamicTexture(0, uiDynTexId)
          .bindSampler(1, uiOnlySamplerId)
          .finish();
        rec.beginRenderPass({
          colorAttachments: [
            {
              texture: swapchainTarget,
              loadOp: 'load',
              storeOp: 'store',
              isSurface: true,
            },
          ],
        });
        rec.drawFullscreen(uiOnlyOverlayShaderId, uiBg as never);
        rec.endRenderPass();
      }

      const submitRes = kernel.submitFrame(rec);
      if (!submitRes.ok) return false;
      lastUiOnlyPresentMs = nowMs;
      uiOnlyPresentedFrames++;
      return true;
    },
    dispose(): void {
      try {
        if (uiOnlyLayerShaderId !== undefined) {
          kernel.assets.destroyShaderProgram?.(uiOnlyLayerShaderId);
          uiOnlyLayerShaderId = undefined;
        }
        if (uiOnlyOverlayShaderId !== undefined) {
          kernel.assets.destroyShaderProgram?.(uiOnlyOverlayShaderId);
          uiOnlyOverlayShaderId = undefined;
        }
        if (uiOnlySamplerId !== undefined) {
          kernel.assets.destroySampler?.(uiOnlySamplerId);
          uiOnlySamplerId = undefined;
        }
        kernel.assets.destroyDynamicTexture(uiDynTexId);
      } catch {
        // Kernel may already be tearing down.
      }
    },
  };
}

export interface NativeCaptureRendererLike {
  readonly directHost?: {
    render?: (scene: unknown, camera: unknown, opts?: Record<string, unknown>) => unknown;
  };
}

export interface NativeCaptureControllerOptions {
  readonly kernel: Pick<NativeRenderKernelLike, 'readbackTicketSync'>;
  readonly spi: Pick<NativeHostSpi, 'writeDataAtomic'>;
  readonly blitzUi?: Pick<BlitzUi, 'paint'> & {
    readonly document?: {
      readonly documentElement?: {
        setAttribute?(name: string, value: string): void;
        removeAttribute?(name: string): void;
      } | null;
    };
  };
  readonly getPixelSize: () => { width: number; height: number };
}

export interface NativeCaptureController {
  readonly summary: string;
  reset(): void;
  arm(label: string): void;
  attach(renderer: NativeCaptureRendererLike | undefined): void;
  captureUiFallback(label: string, nowMs?: number): string;
}

function summarizeRgbaPixels(
  pixels: Uint8Array,
  width: number,
  height: number,
  isBgra: boolean,
): { avgLuma: string; nonBlackPct: string } {
  let lumaSum = 0;
  let nonBlack = 0;
  const totalPx = Math.max(1, width * height);
  for (let i = 0; i < pixels.byteLength; i += 4) {
    const c0 = pixels[i] ?? 0;
    const c1 = pixels[i + 1] ?? 0;
    const c2 = pixels[i + 2] ?? 0;
    const r = isBgra ? c2 : c0;
    const g = c1;
    const b = isBgra ? c0 : c2;
    lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (r + g + b > 6) nonBlack++;
  }
  return {
    avgLuma: (lumaSum / totalPx).toFixed(1),
    nonBlackPct: ((nonBlack * 100) / totalPx).toFixed(1),
  };
}

export function createNativeCaptureController(
  options: NativeCaptureControllerOptions,
): NativeCaptureController {
  const { kernel, spi, blitzUi, getPixelSize } = options;
  let armed = false;
  let label = 'frame';
  let summary = 'none';
  let nextTicketId = 900001;
  const hookedHosts = new WeakSet<object>();

  return {
    get summary() {
      return summary;
    },
    reset() {
      armed = false;
      summary = 'none';
    },
    arm(nextLabel: string) {
      label = nextLabel;
      armed = true;
    },
    attach(renderer) {
      const host = renderer?.directHost;
      if (!host || typeof host.render !== 'function' || hookedHosts.has(host)) return;
      hookedHosts.add(host);
      const origRender = host.render.bind(host);
      host.render = (scene: unknown, camera: unknown, opts?: Record<string, unknown>) => {
        const isMainPresentPass = opts?.renderTarget == null;
        if (!armed || !isMainPresentPass) return origRender(scene, camera, opts);
        armed = false;
        const ticketId = nextTicketId++;
        const res = origRender(scene, camera, { ...(opts ?? {}), readbackTicketId: ticketId });
        try {
          const rbRes = kernel.readbackTicketSync?.(ticketId);
          if (rbRes?.ok) {
            const { width: rw, height: rh, format: rfmt, pixels } = rbRes.value;
            const stats = summarizeRgbaPixels(pixels, rw, rh, rfmt.toLowerCase().includes('bgra'));
            const fileName = `capture_${label}_${rw}x${rh}_${rfmt}.rgba`;
            spi.writeDataAtomic(fileName, pixels);
            summary = `${fileName} avgLuma=${stats.avgLuma} nonBlack=${stats.nonBlackPct}%`;
          } else {
            summary = `readback-failed:${rbRes && !rbRes.ok ? rbRes.error.message : 'unavailable'}`;
          }
        } catch (err) {
          summary = `readback-exception:${err instanceof Error ? err.message : String(err)}`;
        }
        return res;
      };
    },
    captureUiFallback(fallbackLabel: string, nowMs = performance.now()): string {
      if (!blitzUi) return summary;
      try {
        // Nudge documentElement dirty flag so vello_gpu re-rasterizes UI-only scenes (e.g. menus).
        const docEl = blitzUi.document?.documentElement;
        if (docEl?.setAttribute && docEl?.removeAttribute) {
          docEl.setAttribute('data-forgeax-capture', String(Math.floor(nowMs)));
          docEl.removeAttribute('data-forgeax-capture');
        }
        const uiBytes = blitzUi.paint(nowMs);
        if (!uiBytes || uiBytes.byteLength === 0) return summary;
        const { width, height } = getPixelSize();
        const stats = summarizeRgbaPixels(uiBytes, width, height, false);
        const fileName = `capture_${fallbackLabel}_${width}x${height}_rgba8unorm.rgba`;
        spi.writeDataAtomic(fileName, uiBytes);
        summary = `${fileName} (ui-only) avgLuma=${stats.avgLuma} nonBlack=${stats.nonBlackPct}%`;
      } catch (err) {
        summary = `ui-fallback-unavailable:${err instanceof Error ? err.message : String(err)}`;
      }
      return summary;
    },
  };
}
