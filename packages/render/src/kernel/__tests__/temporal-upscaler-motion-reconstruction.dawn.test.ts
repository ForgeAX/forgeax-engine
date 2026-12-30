import { performance } from 'node:perf_hooks';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat, quat } from '@forgeax/engine-math';
import type { ShaderSourceProviderLike } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import type { MaterialAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  ANTIALIAS_NONE,
  ANTIALIAS_TEMPORAL_UPSCALER,
  Camera,
  orthographic,
  perspective,
  TONEMAP_NONE,
} from '../../components/camera';
import { DirectionalLight, MeshFilter, MeshRenderer, Skylight } from '../../components/index';
import { Materials } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import {
  createOwnedHeadlessKernel,
  createOwnedHeadlessKernelWithDevice,
} from './owned-kernel.fixture';

function mustDef<T>(val: T | undefined | null): T {
  if (val === undefined || val === null) {
    throw new Error('Expected defined test value');
  }
  return val;
}

const UNMARKED_SCROLL_SHADER_WGSL = `
#define_import_path test::unmarked_scroll

#import forgeax_view::common::{view, meshes}

struct VsIn {
  @location(0) pos : vec3<f32>,
  @location(1) normal : vec3<f32>,
  @location(2) uv : vec2<f32>,
}

struct VsOut {
  @builtin(position) clip : vec4<f32>,
  @location(0) uv : vec2<f32>,
}

@vertex
fn vs_main(in : VsIn, @builtin(instance_index) idx : u32) -> VsOut {
  let world = meshes[idx].worldFromLocal * vec4<f32>(in.pos, 1.0);
  var out : VsOut;
  out.clip = view.worldViewProj * world;
  out.uv = in.uv;
  return out;
}

@fragment
fn fs_main(in : VsOut) -> @location(0) vec4<f32> {
  let band = fract(in.uv.x * 5.0 - material.phase);
  let on = select(0.0, 1.0, band < 0.45);
  let col = mix(vec3<f32>(0.08, 0.10, 0.16), vec3<f32>(0.96, 0.82, 0.18), on);
  return vec4<f32>(col, 1.0);
}
`;

function attachCustomShaderRegistry(assets: AssetRegistry, id: string, wgsl: string): void {
  const provider: ShaderSourceProviderLike & { materialParamSchemaProjection: () => undefined } = {
    materialParamSchemaProjection: () => undefined,
    materialShaderManifestEntry(queryId) {
      return queryId === id ? { composedWgsl: wgsl } : undefined;
    },
  };
  Object.defineProperty(assets, 'shaderRegistry', {
    value: provider,
    configurable: true,
    writable: true,
  });
}

function decodeFp16Downsampled(
  bytes: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Float32Array {
  const rowBytes = Math.floor(bytes.byteLength / srcH);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fx = Math.max(1, Math.floor(srcW / dstW));
  const fy = Math.max(1, Math.floor(srcH / dstH));
  const out = new Float32Array(dstW * dstH * 4);
  const inv = 1 / (fx * fy);
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < fy; dy++) {
        const rowOff = (y * fy + dy) * rowBytes;
        for (let dx = 0; dx < fx; dx++) {
          const off = rowOff + (x * fx + dx) * 8;
          r += halfFloat.f16ToF32(view.getUint16(off, true));
          g += halfFloat.f16ToF32(view.getUint16(off + 2, true));
          b += halfFloat.f16ToF32(view.getUint16(off + 4, true));
        }
      }
      const dst = (y * dstW + x) * 4;
      out[dst] = r * inv;
      out[dst + 1] = g * inv;
      out[dst + 2] = b * inv;
      out[dst + 3] = 1;
    }
  }
  return out;
}

function roiMae(
  a: Float32Array,
  b: Float32Array,
  w: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      sum +=
        (Math.abs((a[i] ?? 0) - (b[i] ?? 0)) +
          Math.abs((a[i + 1] ?? 0) - (b[i + 1] ?? 0)) +
          Math.abs((a[i + 2] ?? 0) - (b[i + 2] ?? 0))) /
        3;
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

function roiContrastSpan(
  img: Float32Array,
  w: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      const luma = 0.2126 * (img[i] ?? 0) + 0.7152 * (img[i + 1] ?? 0) + 0.0722 * (img[i + 2] ?? 0);
      if (luma < lo) lo = luma;
      if (luma > hi) hi = luma;
    }
  }
  return Number.isFinite(hi - lo) ? hi - lo : 0;
}

function roiFlickerDelta(
  prevOut: Float32Array,
  prevRef: Float32Array,
  currOut: Float32Array,
  currRef: Float32Array,
  w: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      const ePrev =
        ((prevOut[i] ?? 0) -
          (prevRef[i] ?? 0) +
          ((prevOut[i + 1] ?? 0) - (prevRef[i + 1] ?? 0)) +
          ((prevOut[i + 2] ?? 0) - (prevRef[i + 2] ?? 0))) /
        3;
      const eCurr =
        ((currOut[i] ?? 0) -
          (currRef[i] ?? 0) +
          ((currOut[i + 1] ?? 0) - (currRef[i + 1] ?? 0)) +
          ((currOut[i + 2] ?? 0) - (currRef[i + 2] ?? 0))) /
        3;
      sum += Math.abs(eCurr - ePrev);
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

function makeStripeTexture(): TextureAsset {
  const w = 32;
  const h = 8;
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const on = x % 8 < 4;
      const o = (y * w + x) * 4;
      data[o] = on ? 245 : 22;
      data[o + 1] = on ? 225 : 28;
      data[o + 2] = on ? 55 : 42;
      data[o + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: w, height: h } },
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data,
  };
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
  return sorted[idx] ?? 0;
}

function summarizeTimings(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50Ms: Number(quantile(sorted, 0.5).toFixed(3)),
    p95Ms: Number(quantile(sorted, 0.95).toFixed(3)),
    p99Ms: Number(quantile(sorted, 0.99).toFixed(3)),
  };
}

describe('TemporalUpscaler 10 (P1 & P2) Motion Reconstruction A/B Ablations & Phase 3 Cost / Zero-Disable Overhead [dawn]', () => {
  it('pre-verifies velocity/depth/history-reset invariants and Visibility Buffer (vb-controller) admission with TemporalUpscaler', {
    timeout: 120_000,
  }, async () => {
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const litMat = assets
      .create(
        Materials.standard({ baseColor: [0.85, 0.35, 0.2, 1], roughness: 0.55, metallic: 0.1 }),
      )
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: { pos: new Float32Array([0, 0, -3]), scale: new Float32Array([8, 8, 0.2]) },
        },
        { component: MeshFilter, data: { assetHandle: box } },
        {
          component: MeshRenderer,
          data: {
            materials: [
              assets
                .create(
                  Materials.standard({
                    baseColor: [0.12, 0.15, 0.22, 1],
                    roughness: 0.9,
                    metallic: 0,
                  }),
                )
                .unwrap(),
            ],
          },
        },
      )
      .unwrap();
    const _mover = world
      .spawn(
        {
          component: Transform,
          data: { pos: new Float32Array([-0.5, 0, 0]), scale: new Float32Array([0.9, 1.4, 0.4]) },
        },
        { component: MeshFilter, data: { assetHandle: box } },
        { component: MeshRenderer, data: { materials: [litMat] } },
      )
      .unwrap();
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([2, 4, 3]),
            quat: quat.fromLookAt(quat.create(), [2, 4, 3], [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: DirectionalLight,
          data: { color: new Float32Array([1, 0.98, 0.95]), intensity: 2.5 },
        },
      )
      .unwrap();
    world.spawn({ component: Skylight, data: { intensity: 0.35 } }).unwrap();
    const cam = world
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array([0, 0, 5]),
            quat: quat.fromLookAt(quat.create(), [0, 0, 5], [0, 0, 0], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
            tonemap: TONEMAP_NONE,
            exposure: 1.0,
          },
        },
      )
      .unwrap();

    const temporalUpscaler = host
      .enableTemporalUpscaler({ renderScale: 0.5, resurrection: false })
      .unwrap();
    try {
      // 1a. Visibility Buffer admission check on Forward view (`vb-controller.ts` rejects non-deferred view cleanly)
      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          visibilityBuffer: true,
          deltaSeconds: 1 / 60,
        })
        .unwrap();
      const vbForwardDiag = host.getVisibilityBufferDiagnostics();
      expect(vbForwardDiag?.requested).toBe(true);
      expect(vbForwardDiag?.active).toBe(false);
      expect(vbForwardDiag?.reason).toBe('not-deferred-path');

      // 1b. Deferred GBuffer (`enableGtao`) + TemporalUpscaler active (`withTemporal === true`):
      // `vb-controller.ts` (`classifyVisibilityViewEligibility`) rejects `temporal-attachment` and falls back to `standard-deferred`.
      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          renderPath: 'deferred',
          compactGbuffer: true,
          visibilityBuffer: true,
          deltaSeconds: 1 / 60,
        })
        .unwrap();
      const vbDeferredTemporalUpscalerDiag = host.getVisibilityBufferDiagnostics();
      expect(vbDeferredTemporalUpscalerDiag?.requested).toBe(true);
      expect(vbDeferredTemporalUpscalerDiag?.active).toBe(false);
      expect(vbDeferredTemporalUpscalerDiag?.reason).toBe('velocity-primed-depth');
      expect(vbDeferredTemporalUpscalerDiag?.selectedPipeline).toBe('standard-deferred');

      // 1c. Disable TemporalUpscaler (`withTemporal === false`) on the same Deferred view -> `vb-controller.ts` admits `visibility-buffer`, then re-enable TemporalUpscaler.
      host.setFeatureEnabled(temporalUpscaler.feature.name, false);
      host
        .renderWorld(world, {
          width: 64,
          height: 64,
          renderPath: 'deferred',
          compactGbuffer: true,
          visibilityBuffer: true,
          deltaSeconds: 1 / 60,
        })
        .unwrap();
      const vbAdmittedDiag = host.getVisibilityBufferDiagnostics();
      expect(vbAdmittedDiag?.requested).toBe(true);
      expect(vbAdmittedDiag?.active).toBe(true);
      expect(vbAdmittedDiag?.selectedPipeline).toBe('visibility-buffer');
      expect(vbAdmittedDiag?.finalBinCount).toBeGreaterThanOrEqual(1);
      host.setFeatureEnabled(temporalUpscaler.feature.name, true);

      // 2. Camera cut reset detection
      world
        .set(cam, Transform, {
          pos: new Float32Array([20, 15, 25]),
          quat: quat.fromLookAt(quat.create(), [20, 15, 25], [20, 15, 0], [0, 1, 0]),
        })
        .unwrap();
      host.renderWorld(world, { width: 64, height: 64, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getLastResetReason()).toBeDefined();

      // 3. Explicit resetHistory & resize reset
      temporalUpscaler.resetHistory();
      expect(temporalUpscaler.getLastResetReason()).toBe('discontinuity');
      host.renderWorld(world, { width: 80, height: 64, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBeGreaterThanOrEqual(10);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('10.1 (P1) evaluates motion-edge reprojection field A/B across wheel rotation, looming zoom, edge crossing, and isolated fallback', {
    timeout: 180_000,
  }, async () => {
    const outSize = 64;
    const refSize = 256;
    const frameCount = 12;

    const buildMotionEdgeWorld = () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, 0, -3]), scale: new Float32Array([18, 18, 0.2]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.07, 0.08, 0.11, 1])).unwrap()] },
          },
        )
        .unwrap();
      // Top-left quadrant: 6 rotating wheel spokes
      const spokes: number[] = [];
      for (let i = 0; i < 6; i++) {
        const e = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([-0.95, 0.95, -0.3]),
                scale: new Float32Array([1.35, 0.075, 0.08]),
              },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: {
                materials: [
                  assets
                    .create(
                      Materials.unlit(i % 2 === 0 ? [0.95, 0.92, 0.82, 1] : [0.22, 0.8, 0.95, 1]),
                    )
                    .unwrap(),
                ],
              },
            },
          )
          .unwrap();
        spokes.push(e);
      }
      // Top-right quadrant: looming / approaching concentric frame bars
      const loomingBars: number[] = [];
      for (let i = -2; i <= 2; i++) {
        const e = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([0.95 + i * 0.2, 0.95, -1.2]),
                scale: new Float32Array([0.07, 1.2, 0.08]),
              },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: { materials: [assets.create(Materials.unlit([0.92, 0.72, 0.22, 1])).unwrap()] },
            },
          )
          .unwrap();
        loomingBars.push(e);
      }
      // Bottom-left quadrant: foreground bar crossing stationary background stripes
      for (let i = -3; i <= 3; i++) {
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([-0.95 + i * 0.24, -0.95, -0.8]),
                scale: new Float32Array([0.08, 1.25, 0.06]),
              },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: { materials: [assets.create(Materials.unlit([0.28, 0.58, 0.92, 1])).unwrap()] },
            },
          )
          .unwrap();
      }
      const crossingBar = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([-1.35, -0.95, 0.9]),
              scale: new Float32Array([0.28, 1.15, 0.1]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.95, 0.24, 0.2, 1])).unwrap()] },
          },
        )
        .unwrap();
      // Bottom-right quadrant: isolated thin depth pillar (unreliable cross-surface neighbors -> fallback test)
      const isolatedPillar = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0.8, -0.95, 1.4]),
              scale: new Float32Array([0.055, 1.1, 0.08]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.9, 0.95, 0.3, 1])).unwrap()] },
          },
        )
        .unwrap();

      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 3.6]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 3.6], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 2.6, aspect: 1, near: 0.1, far: 40 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      return { world, spokes, loomingBars, crossingBar, isolatedPillar };
    };

    const applyPose = (scene: ReturnType<typeof buildMotionEdgeWorld>, f: number) => {
      const angleBase = f * 0.11;
      for (let i = 0; i < scene.spokes.length; i++) {
        const theta = angleBase + (i * Math.PI) / 6;
        const q = quat.fromAxisAngle(quat.create(), [0, 0, 1], theta);
        scene.world
          .set(mustDef(scene.spokes[i]), Transform, {
            pos: new Float32Array([-0.95, 0.95, -0.3 + i * 0.002]),
            quat: q,
            scale: new Float32Array([1.35, 0.075, 0.08]),
          })
          .unwrap();
      }
      const zoomZ = -1.2 + f * 0.16;
      const loomScale = 1 + f * 0.04;
      for (let i = 0; i < scene.loomingBars.length; i++) {
        const idx = i - 2;
        scene.world
          .set(mustDef(scene.loomingBars[i]), Transform, {
            pos: new Float32Array([0.95 + idx * 0.2 * loomScale, 0.95, zoomZ]),
            scale: new Float32Array([0.07 * loomScale, 1.2, 0.08]),
          })
          .unwrap();
      }
      scene.world
        .set(scene.crossingBar, Transform, {
          pos: new Float32Array([-1.35 + f * 0.085, -0.95, 0.9]),
          scale: new Float32Array([0.28, 1.15, 0.1]),
        })
        .unwrap();
      scene.world
        .set(scene.isolatedPillar, Transform, {
          pos: new Float32Array([0.65 + f * 0.045, -0.95, 1.4]),
          scale: new Float32Array([0.055, 1.1, 0.08]),
        })
        .unwrap();
    };

    // 4x spatial supersampled reference
    const refs: Float32Array[] = [];
    {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const scene = buildMotionEdgeWorld();
      try {
        for (let f = 0; f < frameCount; f++) {
          applyPose(scene, f);
          const t = 50_000 + f;
          host
            .renderWorld(scene.world, {
              width: refSize,
              height: refSize,
              readbackTicketId: t,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          const rb = (await host.readbackTicket(t)).unwrap();
          refs.push(decodeFp16Downsampled(rb.pixels, refSize, refSize, outSize, outSize));
        }
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }

    const runReprojVariant = async (reprojectionField: boolean) => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const scene = buildMotionEdgeWorld();
      host
        .enableTemporalUpscaler({
          renderScale: 0.5,
          reprojectionField,
          pixelAnimationClamping: false,
          thinGeometryDetection: false,
          historyScale: 1,
          resurrection: false,
        })
        .unwrap();
      let wheelMae = 0;
      let loomingMae = 0;
      let crossingMae = 0;
      let fallbackMae = 0;
      let measuredFrames = 0;
      try {
        for (let f = 0; f < frameCount; f++) {
          applyPose(scene, f);
          const t = 51_000 + f;
          host
            .renderWorld(scene.world, {
              width: outSize,
              height: outSize,
              renderScale: 0.5,
              readbackTicketId: t,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          const rb = (await host.readbackTicket(t)).unwrap();
          const out = decodeFp16Downsampled(rb.pixels, outSize, outSize, outSize, outSize);
          if (f >= 4) {
            const ref = mustDef(refs[f]);
            wheelMae += roiMae(out, ref, outSize, 2, 2, 30, 30);
            loomingMae += roiMae(out, ref, outSize, 34, 2, 62, 30);
            crossingMae += roiMae(out, ref, outSize, 2, 34, 30, 62);
            fallbackMae += roiMae(out, ref, outSize, 34, 34, 62, 62);
            measuredFrames += 1;
          }
        }
      } finally {
        host.dispose();
        kernel.dispose();
      }
      return {
        wheelMae: wheelMae / measuredFrames,
        loomingMae: loomingMae / measuredFrames,
        crossingMae: crossingMae / measuredFrames,
        fallbackMae: fallbackMae / measuredFrames,
      };
    };

    const off = await runReprojVariant(false);
    const on = await runReprojVariant(true);

    for (const v of [on.wheelMae, on.loomingMae, on.crossingMae, on.fallbackMae]) {
      expect(Number.isFinite(v)).toBe(true);
    }
    // Isolated cross-surface fallback must never destabilize or blow up error
    expect(on.fallbackMae).toBeLessThanOrEqual(off.fallbackMae * 1.04 + 0.002);
    // Combined motion-edge reconstruction error stays <= baseline (or improves on rotational/edge boundaries)
    const totalOff = off.wheelMae + off.loomingMae + off.crossingMae;
    const totalOn = on.wheelMae + on.loomingMae + on.crossingMae;
    expect(totalOn).toBeLessThanOrEqual(totalOff * 1.02);
  });

  it('10.2 (P1) separates moving geometry, marked UV scroll, unmarked custom shader scroll, and translucent glass without worsening background flicker', {
    timeout: 180_000,
  }, async () => {
    const outSize = 64;
    const refSize = 256;
    const frameCount = 14;

    const buildAnimGlassWorld = () => {
      const assets = new AssetRegistry();
      attachCustomShaderRegistry(assets, 'test::unmarked_scroll', UNMARKED_SCROLL_SHADER_WGSL);
      const world = new World({ assets });
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      const stripeTex = assets.create(makeStripeTexture()).unwrap();

      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, 0, -3]), scale: new Float32Array([12, 12, 0.2]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.07, 0.08, 0.12, 1])).unwrap()] },
          },
        )
        .unwrap();

      // Top-left: Marked UV-scroll quad (`coordinates.transform.scroll` -> SCENE_VELOCITY_PIXEL_ANIM_BIT)
      const markedScrollMat = assets
        .create(
          Materials.unlit([1, 1, 1, 1], {
            baseColorTexture: {
              texture: stripeTex,
              coordinates: { transform: { scale: [2, 1], scroll: [2.4, 0] } },
            },
          }),
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([-0.95, 0.95, 0]),
              scale: new Float32Array([1.5, 1.3, 0.1]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [markedScrollMat] } },
        )
        .unwrap();

      // Top-right: Unmarked custom WGSL animated stripes (`reactive = 0`, no `textureScroll`)
      const customMatValues = { phase: 0 };
      const unmarkedCustomMat = assets
        .create<MaterialAsset>({
          kind: 'material',
          passes: [
            {
              name: 'Forward',
              program: { module: 'test::unmarked_scroll' },
              renderState: { queue: 2000 },
            },
          ],
          parameters: [{ name: 'phase', type: 'f32' }],
          values: customMatValues,
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0.95, 0.95, 0]),
              scale: new Float32Array([1.5, 1.3, 0.1]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [unmarkedCustomMat] } },
        )
        .unwrap();

      // Bottom half: High-contrast stationary background bars + sweeping foreground translucent glass pane
      for (let i = -8; i <= 8; i++) {
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([i * 0.2, -0.95, -0.8]),
                scale: new Float32Array([0.085, 1.5, 0.08]),
              },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: {
                materials: [
                  assets
                    .create(
                      Materials.unlit(i % 2 === 0 ? [0.92, 0.92, 0.96, 1] : [0.16, 0.22, 0.34, 1]),
                    )
                    .unwrap(),
                ],
              },
            },
          )
          .unwrap();
      }
      const glassMat = assets
        .create(
          Materials.unlit([0.25, 0.85, 0.95, 0.48], {
            queue: 3000,
            renderState: {
              depthWriteEnabled: false,
              blend: {
                color: {
                  operation: 'add',
                  srcFactor: 'src-alpha',
                  dstFactor: 'one-minus-src-alpha',
                },
                alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
              },
            },
          }),
        )
        .unwrap();
      const glassPane = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([-1.2, -0.95, 0.8]),
              scale: new Float32Array([0.85, 1.35, 0.06]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [glassMat] } },
        )
        .unwrap();

      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 5]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 5], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 30 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      return { world, assets, unmarkedCustomMat, customMatValues, glassPane };
    };

    const stepWorld = (s: ReturnType<typeof buildAnimGlassWorld>, f: number) => {
      s.customMatValues.phase = f * 0.19;
      s.assets.update(s.unmarkedCustomMat, (prev) => ({
        ...(prev as MaterialAsset),
        values: { phase: f * 0.19 },
      }));
      const gx = -1.4 + f * 0.11;
      s.world
        .set(s.glassPane, Transform, {
          pos: new Float32Array([gx, -0.95, 0.8]),
          scale: new Float32Array([0.85, 1.35, 0.06]),
        })
        .unwrap();
    };

    const refs: Float32Array[] = [];
    {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const s = buildAnimGlassWorld();
      try {
        for (let f = 0; f < frameCount; f++) {
          stepWorld(s, f);
          const t = 52_000 + f;
          host
            .renderWorld(s.world, {
              width: refSize,
              height: refSize,
              readbackTicketId: t,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          const rb = (await host.readbackTicket(t)).unwrap();
          refs.push(decodeFp16Downsampled(rb.pixels, refSize, refSize, outSize, outSize));
        }
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }

    const runAnimVariant = async (pixelAnimationClamping: boolean) => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const s = buildAnimGlassWorld();
      host
        .enableTemporalUpscaler({
          renderScale: 0.5,
          reprojectionField: true,
          pixelAnimationClamping,
          thinGeometryDetection: false,
          historyScale: 1,
          resurrection: false,
        })
        .unwrap();
      let markedScrollMae = 0;
      let unmarkedCustomMae = 0;
      let glassTrailMae = 0;
      let bgFlicker = 0;
      let prevOut: Float32Array | undefined;
      let n = 0;
      let flickerN = 0;
      try {
        for (let f = 0; f < frameCount; f++) {
          stepWorld(s, f);
          const t = 53_000 + f;
          host
            .renderWorld(s.world, {
              width: outSize,
              height: outSize,
              renderScale: 0.5,
              readbackTicketId: t,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          const rb = (await host.readbackTicket(t)).unwrap();
          const out = decodeFp16Downsampled(rb.pixels, outSize, outSize, outSize, outSize);
          const ref = mustDef(refs[f]);
          if (f >= 4) {
            markedScrollMae += roiMae(out, ref, outSize, 3, 3, 29, 28);
            unmarkedCustomMae += roiMae(out, ref, outSize, 35, 3, 61, 28);
            glassTrailMae += roiMae(out, ref, outSize, 4, 36, 28, 60);
            n += 1;
            if (prevOut !== undefined) {
              // Static uncovered background region on bottom-right after/before glass sweep
              bgFlicker += roiFlickerDelta(
                prevOut,
                mustDef(refs[f - 1]),
                out,
                ref,
                outSize,
                43,
                36,
                62,
                60,
              );
              flickerN += 1;
            }
          }
          prevOut = out;
        }
      } finally {
        host.dispose();
        kernel.dispose();
      }
      return {
        markedScrollMae: markedScrollMae / Math.max(1, n),
        unmarkedCustomMae: unmarkedCustomMae / Math.max(1, n),
        glassTrailMae: glassTrailMae / Math.max(1, n),
        staticBgFlicker: bgFlicker / Math.max(1, flickerN),
      };
    };

    const off = await runAnimVariant(false);
    const on = await runAnimVariant(true);

    // Strict 10.2 gate: static background flicker MUST NOT worsen when pixelAnimationClamping / translucent filter is active
    expect(on.staticBgFlicker).toBeLessThanOrEqual(off.staticBgFlicker * 1.03 + 1e-4);
    expect(on.glassTrailMae).toBeLessThanOrEqual(off.glassTrailMae * 1.03 + 1e-3);
    expect(on.unmarkedCustomMae).toBeLessThanOrEqual(off.unmarkedCustomMae * 1.02 + 1e-3);
  });

  it('10.3 (P2) & 10.4 (P2) measures thin-geometry stability + raster disable gate and 100% vs 200% higher-res history VRAM & sharpness', {
    timeout: 180_000,
  }, async () => {
    const outSize = 64;
    const refSize = 256;
    const frameCount = 12;

    const buildThinWireWorld = () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: new Float32Array([0, 0, -3]), scale: new Float32Array([12, 12, 0.2]) },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.07, 0.08, 0.11, 1])).unwrap()] },
          },
        )
        .unwrap();
      // Subpixel wires, foliage-like thin slats, and distant window frame
      const wires: number[] = [];
      for (let i = -5; i <= 5; i++) {
        const w = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([i * 0.24, 0.5, -0.3]),
                scale: new Float32Array([0.075, 1.5, 0.05]),
              },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: { materials: [assets.create(Materials.unlit([0.94, 0.92, 0.86, 1])).unwrap()] },
            },
          )
          .unwrap();
        wires.push(w);
      }
      const exitingWire = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, -0.9, 0.6]),
              scale: new Float32Array([0.09, 1.1, 0.08]),
            },
          },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.96, 0.3, 0.18, 1])).unwrap()] },
          },
        )
        .unwrap();
      const cam = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 5]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 5], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 30 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      return { world, wires, exitingWire, cam };
    };

    const stepThinPose = (s: ReturnType<typeof buildThinWireWorld>, f: number) => {
      const camX = f < 4 ? f * 0.015 : 0.06;
      s.world
        .set(s.cam, Transform, {
          pos: new Float32Array([camX, 0, 5]),
          quat: quat.fromLookAt(quat.create(), [camX, 0, 5], [camX, 0, 0], [0, 1, 0]),
        })
        .unwrap();
      const ex = f < 6 ? camX : camX + 10.0;
      s.world
        .set(s.exitingWire, Transform, {
          pos: new Float32Array([ex, -0.9, 0.6]),
          scale: new Float32Array([0.09, 1.1, 0.08]),
        })
        .unwrap();
    };

    const refs: Float32Array[] = [];
    {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const s = buildThinWireWorld();
      try {
        for (let f = 0; f < frameCount; f++) {
          stepThinPose(s, f);
          const t = 54_000 + f;
          host
            .renderWorld(s.world, {
              width: refSize,
              height: refSize,
              readbackTicketId: t,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          const rb = (await host.readbackTicket(t)).unwrap();
          refs.push(decodeFp16Downsampled(rb.pixels, refSize, refSize, outSize, outSize));
        }
      } finally {
        host.dispose();
        kernel.dispose();
      }
    }

    const evalConfig = async (opts: {
      readonly thinGeometryDetection: boolean;
      readonly historyScale: 1 | 2;
      readonly supportsCompute?: boolean;
    }) => {
      const kernel = await createOwnedHeadlessKernel();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const s = buildThinWireWorld();
      const temporalUpscaler = host
        .enableTemporalUpscaler({
          renderScale: 0.5,
          thinGeometryDetection: opts.thinGeometryDetection,
          historyScale: opts.historyScale,
          ...(opts.supportsCompute === undefined ? {} : { supportsCompute: opts.supportsCompute }),
          resurrection: true,
        })
        .unwrap();
      let wireMae = 0;
      let wireContrast = 0;
      let wireFlicker = 0;
      let exitTrailPeak = 0;
      let prevOut: Float32Array | undefined;
      let n = 0;
      let fn = 0;
      let hasResolvePass = false;
      const budget1080p = temporalUpscaler.inspectHistoryBudget(1920, 1080, 0.5);
      const effectiveThinFlag = temporalUpscaler.getThinGeometryDetection();
      try {
        for (let f = 0; f < frameCount; f++) {
          stepThinPose(s, f);
          const t = 55_000 + f;
          host
            .renderWorld(s.world, {
              width: outSize,
              height: outSize,
              renderScale: 0.5,
              readbackTicketId: t,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          if (f === frameCount - 1) {
            hasResolvePass =
              host.inspectGraph()?.passes.some((p) => p.name === 'temporal-upscaler-resolve') ??
              false;
          }
          const rb = (await host.readbackTicket(t)).unwrap();
          const out = decodeFp16Downsampled(rb.pixels, outSize, outSize, outSize, outSize);
          const ref = mustDef(refs[f]);
          if (f >= 3) {
            wireMae += roiMae(out, ref, outSize, 4, 4, 60, 28);
            wireContrast += roiContrastSpan(out, outSize, 4, 4, 60, 28);
            n += 1;
            if (prevOut !== undefined) {
              wireFlicker += roiFlickerDelta(
                prevOut,
                mustDef(refs[f - 1]),
                out,
                ref,
                outSize,
                4,
                4,
                60,
                28,
              );
              fn += 1;
            }
          }
          if (f >= 6) {
            exitTrailPeak = Math.max(exitTrailPeak, roiMae(out, ref, outSize, 26, 36, 38, 58));
          }
          prevOut = out;
        }
      } finally {
        host.dispose();
        kernel.dispose();
      }
      return {
        effectiveThinFlag,
        hasResolvePass,
        wireMae: wireMae / Math.max(1, n),
        wireContrast: wireContrast / Math.max(1, n),
        wireFlicker: wireFlicker / Math.max(1, fn),
        exitTrailPeak,
        budget1080p,
      };
    };

    const thinOff = await evalConfig({ thinGeometryDetection: false, historyScale: 1 });
    const thinOn = await evalConfig({ thinGeometryDetection: true, historyScale: 1 });
    const thinRaster = await evalConfig({
      thinGeometryDetection: true,
      historyScale: 1,
      supportsCompute: false,
    });
    const hist200 = await evalConfig({ thinGeometryDetection: false, historyScale: 2 });

    // Reduced-Web / raster platform MUST keep thin-geometry shader disabled even when requested
    expect(thinRaster.effectiveThinFlag).toBe(false);
    expect(thinOn.effectiveThinFlag).toBe(true);

    // 10.4: historyScale=1 omits temporal-upscaler-resolve; historyScale=2 installs temporal-upscaler-resolve and allocates 4x output-domain history pixels
    expect(thinOff.hasResolvePass).toBe(false);
    expect(hist200.hasResolvePass).toBe(true);
    expect(hist200.budget1080p.historyExtent.width).toBe(3840);
    expect(hist200.budget1080p.historyExtent.height).toBe(2160);
    expect(hist200.budget1080p.colorHistoryBytes).toBe(thinOff.budget1080p.colorHistoryBytes * 4);
    expect(hist200.budget1080p.stabilityHistoryBytes).toBe(
      thinOff.budget1080p.stabilityHistoryBytes * 4,
    );
    expect(hist200.budget1080p.gpuInFlightResizeCoexistencePeakBytes).toBeGreaterThan(
      hist200.budget1080p.totalPersistentBytes,
    );
  });

  it('Phase 3 measures native 100% vs 50% TemporalUpscaler & per-variant p50/p95/p99 cost, 0 diagnostic overhead when off, and full history release when TemporalUpscaler is disabled', {
    timeout: 180_000,
  }, async () => {
    const buildBenchWorld = () => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const box = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
      for (let i = 0; i < 24; i++) {
        const col: [number, number, number, number] = [
          0.2 + ((i * 37) % 70) / 100,
          0.25 + ((i * 53) % 65) / 100,
          0.3 + ((i * 19) % 60) / 100,
          1,
        ];
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([
                  ((i % 6) - 2.5) * 0.9,
                  (Math.floor(i / 6) - 1.5) * 0.9,
                  -0.5 - (i % 3) * 0.4,
                ]),
                scale: new Float32Array([0.55, 0.55, 0.55]),
              },
            },
            { component: MeshFilter, data: { assetHandle: box } },
            {
              component: MeshRenderer,
              data: {
                materials: [
                  assets
                    .create(Materials.standard({ baseColor: col, roughness: 0.5, metallic: 0.2 }))
                    .unwrap(),
                ],
              },
            },
          )
          .unwrap();
      }
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([3, 5, 4]),
              quat: quat.fromLookAt(quat.create(), [3, 5, 4], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: DirectionalLight,
            data: { color: new Float32Array([1, 0.97, 0.92]), intensity: 2.4 },
          },
        )
        .unwrap();
      world.spawn({ component: Skylight, data: { intensity: 0.3 } }).unwrap();
      const cam = world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 5]),
              quat: quat.fromLookAt(quat.create(), [0, 0, 5], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
              exposure: 1.0,
            },
          },
        )
        .unwrap();
      return { world, cam };
    };

    const benchMode = async (
      label: string,
      cfg: null | {
        readonly renderScale: number;
        readonly reprojectionField: boolean;
        readonly pixelAnimationClamping: boolean;
        readonly thinGeometryDetection: boolean;
        readonly historyScale: 1 | 2;
        readonly supportsCompute?: boolean;
      },
    ) => {
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const s = buildBenchWorld();
      const temporalUpscaler =
        cfg === null
          ? undefined
          : host
              .enableTemporalUpscaler({
                renderScale: cfg.renderScale,
                reprojectionField: cfg.reprojectionField,
                pixelAnimationClamping: cfg.pixelAnimationClamping,
                thinGeometryDetection: cfg.thinGeometryDetection,
                historyScale: cfg.historyScale,
                ...(cfg.supportsCompute === undefined
                  ? {}
                  : { supportsCompute: cfg.supportsCompute }),
                resurrection: true,
              })
              .unwrap();

      const cpuSamples: number[] = [];
      const frameSamples: number[] = [];
      try {
        for (let f = 0; f < 22; f++) {
          const cx = Math.sin(f * 0.15) * 0.4;
          s.world
            .set(s.cam, Transform, {
              pos: new Float32Array([cx, 0, 5]),
              quat: quat.fromLookAt(quat.create(), [cx, 0, 5], [cx, 0, 0], [0, 1, 0]),
            })
            .unwrap();
          const t0 = performance.now();
          host
            .renderWorld(s.world, {
              width: 128,
              height: 128,
              ...(cfg === null ? { renderScale: 1.0 } : { renderScale: cfg.renderScale }),
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          const tCpu = performance.now() - t0;
          await native.queue.onSubmittedWorkDone();
          const tFrame = performance.now() - t0;
          if (f >= 4) {
            cpuSamples.push(tCpu);
            frameSamples.push(tFrame);
          }
        }
        const passNames = host.inspectGraph()?.passes.map((p) => p.name) ?? [];
        const temporalUpscalerPasses = passNames.filter((n) => n.startsWith('temporal-upscaler-'));
        const diagPasses = passNames.filter((n) => n.startsWith('temporal-upscaler-diagnostic-'));
        const budget1080p = temporalUpscaler?.inspectHistoryBudget(
          1920,
          1080,
          cfg?.renderScale ?? 1.0,
        );
        const diagBytes = temporalUpscaler?.getDiagnosticCaptureStatus().allocatedBytes ?? 0;
        const residentTextures = temporalUpscaler?.getResidentHistoryTextureCount() ?? 0;

        let postDisableTemporalUpscalerPasses = 0;
        let postDisableResidentTextures = 0;
        if (temporalUpscaler !== undefined) {
          expect(diagPasses.length).toBe(0);
          expect(diagBytes).toBe(0);
          expect(residentTextures).toBeGreaterThanOrEqual(10);
          // Toggle TemporalUpscaler off and render one frame: verify full history release and 0 TemporalUpscaler passes
          host.setFeatureEnabled(temporalUpscaler.feature.name, false);
          host
            .renderWorld(s.world, {
              width: 128,
              height: 128,
              renderScale: 1.0,
              deltaSeconds: 1 / 60,
            })
            .unwrap();
          await native.queue.onSubmittedWorkDone();
          postDisableResidentTextures = temporalUpscaler.getResidentHistoryTextureCount();
          postDisableTemporalUpscalerPasses =
            host.inspectGraph()?.passes.filter((p) => p.name.startsWith('temporal-upscaler-'))
              .length ?? 0;
          expect(postDisableResidentTextures).toBe(0);
          expect(postDisableTemporalUpscalerPasses).toBe(0);
        }

        return {
          label,
          cpu: summarizeTimings(cpuSamples),
          gpuFrame: summarizeTimings(frameSamples),
          temporalUpscalerPassCount: temporalUpscalerPasses.length,
          diagPassCount: diagPasses.length,
          diagAllocatedBytes: diagBytes,
          residentTexturesActive: residentTextures,
          postDisableResidentTextures,
          postDisableTemporalUpscalerPasses,
          persistentVram1080pBytes: budget1080p?.totalPersistentBytes ?? 0,
          resizePeak1080pBytes: budget1080p?.gpuInFlightResizeCoexistencePeakBytes ?? 0,
        };
      } finally {
        host.dispose();
        kernel.dispose();
      }
    };

    const rows = [
      await benchMode('native-100-no-temporal-upscaler', null),
      await benchMode('temporal-upscaler-50-baseline-10-off', {
        renderScale: 0.5,
        reprojectionField: false,
        pixelAnimationClamping: false,
        thinGeometryDetection: false,
        historyScale: 1,
      }),
      await benchMode('temporal-upscaler-50-p1.1-reproj-only', {
        renderScale: 0.5,
        reprojectionField: true,
        pixelAnimationClamping: false,
        thinGeometryDetection: false,
        historyScale: 1,
      }),
      await benchMode('temporal-upscaler-50-p1.2-anim-translucent-only', {
        renderScale: 0.5,
        reprojectionField: false,
        pixelAnimationClamping: true,
        thinGeometryDetection: false,
        historyScale: 1,
      }),
      await benchMode('temporal-upscaler-50-default-p1.1+p1.2', {
        renderScale: 0.5,
        reprojectionField: true,
        pixelAnimationClamping: true,
        thinGeometryDetection: false,
        historyScale: 1,
      }),
      await benchMode('temporal-upscaler-50-p2.3-thin-geo-optin', {
        renderScale: 0.5,
        reprojectionField: true,
        pixelAnimationClamping: true,
        thinGeometryDetection: true,
        historyScale: 1,
      }),
      await benchMode('temporal-upscaler-50-p2.4-history-200-optin', {
        renderScale: 0.5,
        reprojectionField: true,
        pixelAnimationClamping: true,
        thinGeometryDetection: false,
        historyScale: 2,
      }),
      await benchMode('temporal-upscaler-50-raster-fallback', {
        renderScale: 0.5,
        reprojectionField: true,
        pixelAnimationClamping: true,
        thinGeometryDetection: false,
        historyScale: 1,
        supportsCompute: false,
      }),
    ];
    expect(rows[0]?.temporalUpscalerPassCount).toBe(0);
    expect(rows[4]?.diagAllocatedBytes).toBe(0);
    expect(rows[4]?.postDisableResidentTextures).toBe(0);
    expect(rows[4]?.postDisableTemporalUpscalerPasses).toBe(0);
  });

  it('preserves sibling explicit TemporalUpscaler camera history across default-camera non-TemporalUpscaler submissions', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });
    const geo = assets.create(createBoxGeometry(1, 1, 1).unwrap()).unwrap();
    const mat = assets.create(Materials.unlit([0.8, 0.4, 0.2, 1])).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
        { component: MeshFilter, data: { assetHandle: geo } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
    // Default camera (first camera entity) uses ANTIALIAS_NONE
    const defaultCam = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 4]) } },
        {
          component: Camera,
          data: {
            ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 20 }),
            antialias: ANTIALIAS_NONE,
            tonemap: TONEMAP_NONE,
          },
        },
      )
      .unwrap();
    // Sibling explicit camera uses ANTIALIAS_TEMPORAL_UPSCALER
    const siblingTemporalUpscalerCam = world
      .spawn(
        { component: Transform, data: { pos: new Float32Array([0, 0, 4]) } },
        {
          component: Camera,
          data: {
            ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 20 }),
            antialias: ANTIALIAS_TEMPORAL_UPSCALER,
            tonemap: TONEMAP_NONE,
          },
        },
      )
      .unwrap();
    expect(Number(defaultCam)).not.toBe(Number(siblingTemporalUpscalerCam));

    try {
      for (let i = 0; i < 3; i++) {
        host
          .renderWorld(world, {
            width: 32,
            height: 32,
            renderScale: 0.5,
            cameraEntity: siblingTemporalUpscalerCam,
            deltaSeconds: 1 / 60,
          })
          .unwrap();
      }
      type TemporalUpscalerHandleType = Exclude<
        ReturnType<KernelRenderHost['enableTemporalUpscaler']> extends { ok: true; value: infer V }
          ? V
          : never,
        undefined
      >;
      const temporalUpscaler = mustDef(
        (host as unknown as { readonly temporalUpscalerHandle?: TemporalUpscalerHandleType })
          .temporalUpscalerHandle,
      );
      const residentBefore = temporalUpscaler.getResidentHistoryTextureCount();
      expect(residentBefore).toBeGreaterThanOrEqual(10);

      // Default-camera render without options.cameraEntity runs defaultCam (ANTIALIAS_NONE)
      host.renderWorld(world, { width: 32, height: 32, deltaSeconds: 1 / 60 }).unwrap();
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(residentBefore);

      // Arm 1-frame diagnostic capture to verify siblingTemporalUpscalerCam still sees seeded historyValid=true
      temporalUpscaler.armDiagnosticCapture({
        region: { x: 8, y: 8, width: 4, height: 4 },
        maxFrames: 1,
        maxBytes: 4 * 6 * 4 * 8,
        baseTicketId: 962_100,
      });
      host
        .renderWorld(world, {
          width: 32,
          height: 32,
          renderScale: 0.5,
          cameraEntity: siblingTemporalUpscalerCam,
          deltaSeconds: 1 / 60,
        })
        .unwrap();
      expect(temporalUpscaler.getResidentHistoryTextureCount()).toBe(residentBefore);
      const ticketAfter = mustDef(temporalUpscaler.getDiagnosticCaptureStatus().tickets[0]);
      expect(ticketAfter.historyValid).toBe(true);
      expect(ticketAfter.temporalUpscalerFrameIndex).toBeGreaterThanOrEqual(3);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
