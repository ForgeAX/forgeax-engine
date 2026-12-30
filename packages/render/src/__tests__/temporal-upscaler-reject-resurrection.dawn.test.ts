import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat, quat } from '@forgeax/engine-math';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeEncodedJacobianWord,
  decodeEncodedVelocityWord,
  decodeTape,
  type RecorderAttachment,
  summarizePasses,
  TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED,
  traceSinglePixelOnGrid,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import {
  TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY,
  TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY,
} from '@forgeax/engine-shader/feature-temporal-upscaler';
import { TEXTURE_FORMAT_RGBA16_FLOAT, type TextureId } from '@forgeax/engine-shader/kernel-frame';
import { ok } from '@forgeax/engine-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { Camera, perspective, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight, Fog, MeshFilter, MeshRenderer } from '../components/index';
import { Materials } from '../index';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import {
  captureHostGrid,
  createShaderAwareRegistry,
} from './temporal-upscaler-occlusion-reprojection.fixture';
import {
  runComposeTranslucencyGpu,
  runLumaMeasureGpu,
  runRejectTileLab,
  runSnapshotOverwriteLab,
} from './temporal-upscaler-reject-resurrection.fixture';
import type { RhiDevice } from './test-rhi-types.fixture';

const ANIMATED_SURFACE_WGSL = `
#define_import_path stage233::animated_surface
#import forgeax_material::surface_v1::{SurfaceInput, SurfaceData}
#import forgeax_material::parameters::{material}

fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  let stripe = sin((input.positionWS.x + material.phase) * 28.0) * 0.5 + 0.5;
  let c = mix(vec3<f32>(0.05, 0.12, 0.25), vec3<f32>(0.95, 0.78, 0.2), stripe) * material.gain;
  return SurfaceData(
    c,
    normalize(input.vertexNormalWS),
    0.0,
    0.5,
    c,
    1.0,
    1.0,
    0.0,
    0.0,
  );
}
`;

function linearToGcsCpu(v: number): number {
  return v / (v + 0.17);
}

describe('TemporalUpscaler Stage 23.3 (Part 0.5 + Part A + Part B + Part C) Dawn GPU suite', () => {
  let rhiDevice: RhiDevice;

  beforeAll(async () => {
    rhiDevice = (await (await webgpu.rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  });

  afterAll(() => {
    if (rhiDevice !== undefined) webgpu.disposeDevice(rhiDevice);
  });

  it('Part 0.5: dual-channel float snapshot depth in rf.w preserves far Reverse-Z lateral translation, updates Jacobian and sampled non-uniform color, and fails immediately when overwrite is removed', {
    timeout: 240_000,
  }, async () => {
    // Perspective Reverse-Z near=0.1, far=10000, fovX=90 deg (P00=1), inW=64, inH=16.
    // Camera translated laterally by dx = +300 since the snapshot:
    // clipToResClip translates clip.x by +300 * P00 = +300 => resClip.x = clip.x - 300 = vd * ndc.x - 300.
    // At center pixel x=32 (unjittered uv.x = 32.5/64, ndc.x = 1/64):
    // - Far layer (y < 8, viewZ = 1000 => currDeviceZ = 0.000090001):
    //   ndcShift = +300 / 1000 = +0.30 => uvShift = +0.15 => +9.6002 px (resUv lands at col ~22.9 -> R ~ 0.358).
    //   Old 12-bit uniform quantization rounded currDeviceZ=0.000090001 to 0 (far=10000), yielding 0.96 px (col ~31.5 -> R ~ 0.493)!
    // - Near layer (y >= 8, viewZ = 600 => currDeviceZ = 0.000150002):
    //   ndcShift = +300 / 600 = +0.50 => uvShift = +0.25 => +16.0 px (resUv lands at col ~16.5 -> R ~ 0.258).
    const inW = 64;
    const inH = 16;
    const dxWorld = 300;
    // Column-major mat4: col0=[1,0,0,0], col1=[0,1,0,0], col2=[0,0,1,0], col3=[-dxWorld, 0, 0, 1]
    // Wait: clip.w = -viewZ = +vd > 0! For clip = (ndc.x * vd, ndc.y * vd, clip.z, vd),
    // resClip.x = clip.x - dxWorld = ndc.x * vd - dxWorld => col2 or constant?
    // In view->clip with camera translated +dxWorld relative to snapshot:
    // P_prev = P_curr + dxWorld => x_res = x_curr + dxWorld. Wait: if camera moved +dxWorld,
    // world point has x_cam_curr = X - dxWorld, x_cam_res = X => x_cam_res = x_cam_curr + dxWorld!
    // Since clip.z = p22 * viewZ + p32 and clip.w = -viewZ = vd, viewZ = -clip.w!
    // Expressing +dxWorld (a constant offset in camera X independent of clip.w!) from clip=(x,y,z,w):
    // clip.z + p22 * clip.w = p22 * (-vd) + p32 + p22 * vd = p32 (a pure constant!).
    // Therefore adding (dxWorld / p32) * clip.z + (dxWorld * p22 / p32) * clip.w equals +dxWorld identically for ALL depths!
    const near = 0.1;
    const far = 10000;
    const p22 = near / (far - near);
    const p32 = (far * near) / (far - near);
    // resClip.x = clip.x - (dxWorld / p32) * clip.z - (dxWorld * p22 / p32) * clip.w = clip.x - dxWorld
    const kZ = -dxWorld / p32;
    const kW = (-dxWorld * p22) / p32;
    const zoom = 0.85; // 0.85x clip scale induces +0.15 resurrection Jacobian d(motion)/d(px)
    const clipToResClip = [zoom, 0, 0, 0, 0, zoom, 0, 0, kZ, 0, 1, 0, kW, 0, 0, 1];

    const viewDepthAt = (_x: number, y: number) => (y < 8 ? 1000 : 600);
    const resLinearAt = (x: number, y: number): readonly [number, number, number, number] => [
      (x + 0.5) / inW,
      ((x * 5 + 3) % inW) / inW,
      y < 8 ? 0.25 : 0.75,
      1,
    ];
    const currLinearAt = (x: number, y: number): readonly [number, number, number, number] => {
      const ndcX = ((x + 0.5) / inW) * 2 - 1;
      const vd = viewDepthAt(x, y);
      const resNdcX = zoom * ndcX - dxWorld / vd;
      const resUvX = resNdcX * 0.5 + 0.5;
      const sx = Math.max(0, Math.min(inW - 1, Math.round(resUvX * inW - 0.5)));
      return resLinearAt(sx, y);
    };

    const runCase = (skipOverwriteMutation: boolean) =>
      runSnapshotOverwriteLab(rhiDevice, {
        inW,
        inH,
        near,
        far,
        fovXRad: Math.PI / 2,
        clipToResClip,
        skipOverwriteMutation,
        viewDepthAt,
        sceneColorAt: currLinearAt,
        // Corrupt previous history guide so previous history is strongly rejected (< 0.25) while snapshot matches!
        prevGuideAt: () => [0.92, 0.02, 0.92, 0.5],
        prevColorAt: () => [0.95, 0.02, 0.95, 1],
        resGuideAt: (x, y) => {
          const c = resLinearAt(x, y);
          return [linearToGcsCpu(c[0]), linearToGcsCpu(c[1]), linearToGcsCpu(c[2]), 0.5];
        },
        resColorAt: resLinearAt,
      });

    const active = await runCase(false);
    const pxFar = 4 * inW + 32;
    const pxNear = 12 * inW + 32;

    // 1. Pre-overwrite RF from analyze stores FP16 currDeviceZ in high 16 bits of rf.w (not 0!), zero motion, no resurrected bit:
    const preCurrZFar = halfFloat.f16ToF32(((active.rfBefore[pxFar * 4 + 3] ?? 0) >>> 16) & 0xffff);
    expect(preCurrZFar).toBeCloseTo(0.00009, 6);
    expect(decodeEncodedVelocityWord(active.rfBefore[pxFar * 4] ?? 0)[0] * inW).toBeCloseTo(0, 2);
    expect((active.rfBefore[pxFar * 4 + 2] ?? 0) & TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED).toBe(
      0,
    );

    // 2. Post-overwrite RF after reject writes ~9.6002 px on far layer (not 0.96 px!), ~16.0 px on near layer, Jacobian, and RESURRECTED flag:
    expect((active.decisionU8[pxFar * 4 + 3] ?? 0) & 2).toBe(2);
    expect((active.rfAfter[pxFar * 4 + 2] ?? 0) & TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED).toBe(
      TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED,
    );
    const preJacFar = decodeEncodedJacobianWord(active.rfBefore[pxFar * 4 + 1] ?? 0);
    expect(preJacFar[0]).toBeCloseTo(0, 3);
    expect(preJacFar[3]).toBeCloseTo(0, 3);

    const postVecFarPx = decodeEncodedVelocityWord(active.rfAfter[pxFar * 4] ?? 0)[0] * inW;
    const postVecNearPx = decodeEncodedVelocityWord(active.rfAfter[pxNear * 4] ?? 0)[0] * inW;
    // At x=32 (ndcX = 1/64): shift = 9.6002 + 0.15 * 0.5 = 9.675 px on far layer (vs broken 12-bit 1.035 px!), 16.075 px on near layer:
    expect(postVecFarPx).toBeCloseTo(9.675, 1);
    expect(Math.abs(postVecFarPx - 1.035)).toBeGreaterThan(8.0);
    expect(postVecNearPx).toBeCloseTo(16.075, 1);

    const postJacFar = decodeEncodedJacobianWord(active.rfAfter[pxFar * 4 + 1] ?? 0);
    expect(postJacFar[0]).toBeCloseTo(0.15, 1);
    expect(postJacFar[3]).toBeCloseTo(0.15, 1);

    // 3. Final reconstructed color samples the non-uniform snapshot gradient at col ~22.9 (R ~ 0.358) and col ~16.5 (R ~ 0.258):
    const colFarR = active.colorRgba[pxFar * 4] ?? Number.NaN;
    const colNearR = active.colorRgba[pxNear * 4] ?? Number.NaN;
    expect(colFarR).toBeCloseTo(22.9 / 64, 1);
    expect(colNearR).toBeCloseTo(16.5 / 64, 1);
    expect(Math.abs(colFarR - colNearR)).toBeGreaterThan(0.07);

    // 4. Negative control: deleting temporalUpscalerOverwriteReprojectionFieldWithResurrection leaves RF vector & Jacobian at 0 and samples wrong column!
    const withoutOverwrite = await runCase(true);
    const brokenVecFarPx =
      decodeEncodedVelocityWord(withoutOverwrite.rfAfter[pxFar * 4] ?? 0)[0] * inW;
    const brokenJacFar = decodeEncodedJacobianWord(withoutOverwrite.rfAfter[pxFar * 4 + 1] ?? 0);
    const brokenColFarR = withoutOverwrite.colorRgba[pxFar * 4] ?? Number.NaN;
    const brokenColNearR = withoutOverwrite.colorRgba[pxNear * 4] ?? Number.NaN;
    expect(
      (withoutOverwrite.rfAfter[pxFar * 4 + 2] ?? 0) & TEMPORAL_UPSCALER_DIAG_RF_FLAG_RESURRECTED,
    ).toBe(0);
    expect(brokenVecFarPx).toBeCloseTo(0, 2);
    expect(brokenJacFar[0]).toBeCloseTo(0, 3);
    expect(Math.abs(brokenColFarR - colFarR)).toBeGreaterThan(0.07);
    expect(Math.abs(brokenColNearR - colNearR)).toBeGreaterThan(0.11);
  });

  it('Part A: pre-fog/pre-translucency opaque measure timing, RMS GLuma ((0.17,0.17,0.17)->0.5 & Rec.709 counterexample), and exposure-only jumps vs emissive pulse vs stationary flicker', {
    timeout: 240_000,
  }, async () => {
    // 1. Exact RMS GLuma in rgba8unorm:
    const colors = [
      [0.17, 0.17, 0.17],
      [10.0, 0.0, 0.0],
      [0.0, 10.0, 0.0],
      [0.0, 0.0, 10.0],
      [0.169, 0.169, 0.169],
      [0.1715, 0.1715, 0.1715],
    ] as const;
    const lumaU8 = await runLumaMeasureGpu(rhiDevice, colors);
    // Ideal gray maps to 127.5. Keep the half-code bound at the rounding boundary
    // and check both neighboring codes exactly away from that boundary.
    expect(Math.abs((lumaU8[0] ?? 0) - 127.5)).toBe(0.5);
    expect(lumaU8[4]).toBe(127);
    expect(lumaU8[5]).toBe(128);
    // Pure red (10,0,0), green (0,10,0), blue (0,0,10) -> G_c = 10 / 10.17 = 0.983284 -> RMS = 0.983284 / sqrt(3) = 0.5677 -> 145/255
    // Rec.709 weights (0.2126, 0.7152, 0.0722) would diverge massively across R/G/B; RMS GLuma keeps all three identical!
    expect(lumaU8[1]).toBe(145);
    expect(lumaU8[2]).toBe(145);
    expect(lumaU8[3]).toBe(145);

    // Exposure cancellation must preserve every byte, including the gray boundary.
    const preExposedLumaU8 = await runLumaMeasureGpu(rhiDevice, colors, 1.0, 4.0);
    expect(preExposedLumaU8).toEqual(lumaU8);

    // 2. Continuous & cross-snapshot exposure-only jumps produce zero false rejection, whereas emissive pulse rejects immediately:
    const identMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const baseSurface = (x: number): readonly [number, number, number, number] => {
      const v = 0.2 + 0.3 * ((x % 8) / 7);
      return [v, v * 0.8, v * 0.6, 1];
    };
    // Exposure jumps 0.5 -> 4.0 (8x jump!) while surface radiance is unchanged:
    const expJump = await runSnapshotOverwriteLab(rhiDevice, {
      inW: 16,
      inH: 16,
      near: 0.1,
      far: 100,
      fovXRad: Math.PI / 3,
      clipToResClip: identMat,
      exposure: 4.0,
      preExposure: 4.0,
      prevExposure: 0.5,
      prevPreExposure: 0.5,
      resExposure: 0.5,
      resPreExposure: 0.5,
      viewDepthAt: () => 5,
      sceneColorAt: (x) => baseSurface(x),
      prevGuideAt: (x) => {
        const c = baseSurface(x);
        return [
          linearToGcsCpu(c[0] * 0.5),
          linearToGcsCpu(c[1] * 0.5),
          linearToGcsCpu(c[2] * 0.5),
          0.5,
        ];
      },
      prevColorAt: (x) => baseSurface(x),
      resGuideAt: (x) => {
        const c = baseSurface(x);
        return [
          linearToGcsCpu(c[0] * 0.5),
          linearToGcsCpu(c[1] * 0.5),
          linearToGcsCpu(c[2] * 0.5),
          0.5,
        ];
      },
      resColorAt: (x) => baseSurface(x),
    });
    const centerIdx = 8 * 16 + 8;
    expect((expJump.decisionU8[centerIdx * 4] ?? 0) / 255).toBeGreaterThanOrEqual(0.98);

    // Cross-snapshot exposure jump: previous frame occluded, snapshot stored at exp=0.5 & preExp=0.5, resurrected at exp=4.0 & preExp=4.0:
    const crossSnapExpJump = await runSnapshotOverwriteLab(rhiDevice, {
      inW: 16,
      inH: 16,
      near: 0.1,
      far: 100,
      fovXRad: Math.PI / 3,
      clipToResClip: identMat,
      exposure: 4.0,
      preExposure: 4.0,
      prevExposure: 4.0,
      prevPreExposure: 4.0,
      resExposure: 0.5,
      resPreExposure: 0.5,
      viewDepthAt: () => 5,
      sceneColorAt: (x) => baseSurface(x),
      prevGuideAt: () => [0.98, 0.01, 0.98, 0.5],
      prevColorAt: () => [3.0, 0.01, 3.0, 1],
      resGuideAt: (x) => {
        const c = baseSurface(x);
        return [
          linearToGcsCpu(c[0] * 0.5),
          linearToGcsCpu(c[1] * 0.5),
          linearToGcsCpu(c[2] * 0.5),
          0.5,
        ];
      },
      resColorAt: (x) => baseSurface(x),
    });
    expect((crossSnapExpJump.decisionU8[centerIdx * 4 + 3] ?? 0) & 2).toBe(2);
    expect((crossSnapExpJump.decisionU8[centerIdx * 4] ?? 0) / 255).toBeGreaterThanOrEqual(0.95);
    expect(crossSnapExpJump.colorRgba[centerIdx * 4]).toBeCloseTo(baseSurface(8)[0], 2);

    // Emissive pulse at constant exposure=1.0: surface jumps from 0.08 to 4.0 -> immediate rejection (< 0.15) & rapid radiance response:
    const emissivePulse = await runSnapshotOverwriteLab(rhiDevice, {
      inW: 16,
      inH: 16,
      near: 0.1,
      far: 100,
      fovXRad: Math.PI / 3,
      clipToResClip: identMat,
      viewDepthAt: () => 5,
      sceneColorAt: () => [4.0, 3.2, 1.5, 1],
      prevGuideAt: () => [linearToGcsCpu(0.08), linearToGcsCpu(0.08), linearToGcsCpu(0.08), 0.5],
      prevColorAt: () => [0.08, 0.08, 0.08, 1],
      resGuideAt: () => [linearToGcsCpu(0.08), linearToGcsCpu(0.08), linearToGcsCpu(0.08), 0.5],
      resColorAt: () => [0.08, 0.08, 0.08, 1],
    });
    expect((emissivePulse.decisionU8[centerIdx * 4] ?? 255) / 255).toBeLessThan(0.15);
    expect(emissivePulse.colorRgba[centerIdx * 4] ?? 0).toBeGreaterThan(3.5);

    // 3. Pre-fog & pre-translucency timing audit + stationary high-frequency flicker suppression on real KernelRenderHost:
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    if (!recorder) throw new Error('Expected Dawn recorder');
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      host.enableTemporalUpscaler({ renderScale: 0.5, resurrection: true }).unwrap();
      host.enableVolumetricFog({ froxelWidth: 16, froxelHeight: 16, froxelSlices: 16 }).unwrap();
      const box = assets.create(createBoxGeometry(6, 6, 0.2).unwrap()).unwrap();
      const barBox = assets.create(createBoxGeometry(0.05, 4, 0.1).unwrap()).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, -1]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.17, 0.17, 0.17, 1])).unwrap()] },
          },
        )
        .unwrap();
      for (let i = -12; i <= 12; i++) {
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([i * 0.14, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: barBox } },
            {
              component: MeshRenderer,
              data: {
                materials: [
                  assets
                    .create(
                      Materials.unlit(i % 2 === 0 ? [0.95, 0.9, 0.85, 1] : [0.05, 0.06, 0.08, 1]),
                    )
                    .unwrap(),
                ],
              },
            },
          )
          .unwrap();
      }
      // Additive transparent pane + volumetric fog volume in front of opaque geometry:
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 1.5]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: {
              materials: [
                assets
                  .create(Materials.unlit([0.25, 0.05, 0.2, 1], { blendMode: 'additive' }))
                  .unwrap(),
              ],
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: Fog,
          data: { color: new Float32Array([0.3, 0.35, 0.4]), density: 0.08 },
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 2, 5]),
              quat: quat.fromLookAt(quat.create(), [0, 2, 5], [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: DirectionalLight,
            data: { color: new Float32Array([1, 1, 1]), intensity: 2 },
          },
        )
        .unwrap();
      const camEnt = world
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
      propagateTransforms(world);

      // Audit recorded GPU pass ordering: temporal-upscaler-measure-opaque runs strictly before volumetric fog and transparent pass!
      await native.queue.onSubmittedWorkDone();
      const cap = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      host.renderWorld(world, { width: 64, height: 64 }).unwrap();
      await native.queue.onSubmittedWorkDone();
      (await recorder.frameBoundary()).unwrap();
      const tape = decodeTape((await cap).unwrap().bytes).unwrap();
      const labels = summarizePasses(buildFrameModel(tape)).map((p) => p.label ?? '');
      const opaqueMeasureIdx = labels.findIndex((l) =>
        l.includes('temporal-upscaler-measure-opaque'),
      );
      const fogIdx = labels.findIndex((l) => l.includes('volumetric-fog'));
      const transIdx = labels.findIndex((l) => l.includes('transparent'));
      expect(opaqueMeasureIdx).toBeGreaterThanOrEqual(0);
      if (fogIdx >= 0) expect(opaqueMeasureIdx).toBeLessThan(fogIdx);
      if (transIdx >= 0) expect(opaqueMeasureIdx).toBeLessThan(transIdx);

      // Stationary subpixel bar flicker across 6 jittered frames converges cleanly; exposure-only step preserves stability:
      const centerLumas: number[] = [];
      for (let f = 0; f < 6; f++) {
        const tid = 8100 + f;
        host.renderWorld(world, { width: 64, height: 64, readbackTicketId: tid }).unwrap();
        const rb = (await host.readbackTicket(tid)).unwrap();
        const u16 = new Uint16Array(rb.pixels.buffer, rb.pixels.byteOffset, 64 * 64 * 4);
        centerLumas.push(halfFloat.f16ToF32(u16[(32 * 64 + 32) * 4] ?? 0));
      }
      const earlySpan = Math.abs((centerLumas[1] ?? 0) - (centerLumas[0] ?? 0));
      const convergedSpan = Math.abs((centerLumas[5] ?? 0) - (centerLumas[4] ?? 0));
      expect(convergedSpan).toBeLessThanOrEqual(earlySpan + 0.04);

      // Exposure-only change on converged host scene:
      world
        .set(camEnt, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 2.0,
        })
        .unwrap();
      const gridExp = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64 }).unwrap();
      });
      const trExp = traceSinglePixelOnGrid(gridExp, undefined, 1, 'primary', 32, 32);
      expect(trExp.validityAndRejection.disoccluded).toBe(false);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('Part B: bound split-pass audit (zero post-reject pass), identical-reactive hasPixelAnimation false vs true divergence, pre-rejection composeTranslucency, 8x8/16x16 seam parity, and 5 isolated single-variable cases', {
    timeout: 240_000,
  }, async () => {
    // 1. Pre-rejection composeTranslucency GPU check (color + transmittance + validRect + pixelAnimation blur):
    const comp = await runComposeTranslucencyGpu(rhiDevice, {
      inW: 16,
      inH: 16,
      validRect: [4, 4, 12, 12],
      hasSeparateOpaque: true,
      hasTransAnim: true,
      opaqueAt: () => [0.2, 0.4, 0.6, 1.0],
      transAt: () => [0.3, 0.1, 0.05, 0.5], // transmittance = 0.5 -> composed = [0.4, 0.3, 0.35]
      pixelAnimAt: (x, y) => x === 14 && y === 14,
      transAnimAt: () => false,
    });
    const inRectIdx = (8 * 16 + 8) * 4;
    const outRectIdx = (2 * 16 + 2) * 4;
    // Inside validRect [4, 12): transmittance alpha = 0.5, composed scene = opaque * 0.5 + trans.rgb = [0.4, 0.3, 0.35]
    expect(comp.gcsRgba[inRectIdx + 3]).toBeCloseTo(0.5, 3);
    expect(comp.sceneRgba[inRectIdx]).toBeCloseTo(0.4, 3);
    expect(comp.sceneRgba[inRectIdx + 1]).toBeCloseTo(0.3, 3);
    // Outside validRect: transmittance alpha = 1.0, opaque untouched = [0.2, 0.4, 0.6]
    expect(comp.gcsRgba[outRectIdx + 3]).toBeCloseTo(1.0, 3);
    expect(comp.sceneRgba[outRectIdx]).toBeCloseTo(0.2, 3);

    // 2. 8x8 and 16x16 workgroup seam + viewport border consistency across clamp -> measure -> reject:
    const motifVal = (dx: number, dy: number): readonly [number, number, number, number] => {
      const v = dx === 0 && dy === 0 ? 0.85 : 0.25;
      return [v, v * 0.9, v * 0.8, 1];
    };
    const anchors: readonly (readonly [number, number])[] = [
      [0, 0],
      [7, 7],
      [8, 8],
      [11, 11],
      [15, 15],
      [16, 16],
      [31, 31],
    ];
    const atMotif = (x: number, y: number): readonly [number, number, number, number] => {
      for (const [ax, ay] of anchors) {
        if (Math.abs(x - ax) <= 1 && Math.abs(y - ay) <= 1) {
          return motifVal(x - ax, y - ay);
        }
      }
      return [0.25, 0.225, 0.2, 1];
    };
    const seamRes = await runSnapshotOverwriteLab(rhiDevice, {
      inW: 32,
      inH: 32,
      near: 0.1,
      far: 50,
      fovXRad: Math.PI / 3,
      clipToResClip: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      viewDepthAt: () => 4,
      sceneColorAt: atMotif,
      prevGuideAt: (x, y) => {
        const c = atMotif(x, y);
        return [
          linearToGcsCpu(c[0] * 0.5),
          linearToGcsCpu(c[1] * 0.5),
          linearToGcsCpu(c[2] * 0.5),
          0.5,
        ];
      },
      resGuideAt: () => [0.1, 0.1, 0.1, 0.5],
      resColorAt: () => [0.1, 0.1, 0.1, 1],
    });
    const rejAt = (x: number, y: number) => seamRes.decisionU8[(y * 32 + x) * 4] ?? 0;
    const refInterior = rejAt(11, 11);
    // 8x8 seam (7,7)/(8,8) and 16x16 workgroup seam (15,15)/(16,16) match interior (11,11) within <= 1 LSB:
    expect(Math.abs(rejAt(7, 7) - refInterior)).toBeLessThanOrEqual(1);
    expect(Math.abs(rejAt(8, 8) - refInterior)).toBeLessThanOrEqual(1);
    expect(Math.abs(rejAt(15, 15) - refInterior)).toBeLessThanOrEqual(1);
    expect(Math.abs(rejAt(16, 16) - refInterior)).toBeLessThanOrEqual(1);
    expect(Number.isFinite(seamRes.colorRgba[0])).toBe(true);
    expect(Number.isFinite(seamRes.colorRgba[(31 * 32 + 31) * 4])).toBe(true);

    // 3. Real KernelRenderHost Dawn GPU verification:
    //    - Bound split-pass route audit (temporal-upscaler-reject-fused absent, post-reject temporal-upscaler-translucent-response retired)
    //    - Identical reactive=0.5 with hasPixelAnimation: false vs true divergence
    //    - 5 isolated single-variable experiments (static bg, moving glass via temporalUpscalerSeparateTranslucency,
    //      scrolling pixel-animated texture, unmarked custom material conservative response, emissive pulse)
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    if (!recorder) throw new Error('Expected Dawn recorder');

    const runAnimatedMaterialCase = async (hasPixelAnimation: boolean, reactive: number) => {
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const { base, proxy, registerCustomMaterial, updateCustomMaterialValues } =
        createShaderAwareRegistry({
          'stage233::animated_surface': ANIMATED_SURFACE_WGSL,
        });
      const world = new World({ assets: proxy });
      const temporalUpscaler = host
        .enableTemporalUpscaler({ renderScale: 1.0, resurrection: true })
        .unwrap();
      try {
        const wall = base.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
        const animMat = registerCustomMaterial(
          Materials.standard({
            surfaceModule: 'stage233::animated_surface',
            parameters: [
              { name: 'phase', type: 'f32', default: 0.0 },
              { name: 'gain', type: 'f32', default: 1.0 },
              { name: 'reactive', type: 'f32', default: reactive },
              { name: 'hasPixelAnimation', type: 'f32', default: hasPixelAnimation ? 1.0 : 0.0 },
            ],
            values: {
              phase: 0.0,
              gain: 1.0,
              reactive,
              hasPixelAnimation: hasPixelAnimation ? 1.0 : 0.0,
            },
          }),
        );
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: wall } },
            { component: MeshRenderer, data: { materials: [animMat] } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([0, 0, 3.5]),
                quat: quat.fromLookAt(quat.create(), [0, 0, 3.5], [0, 0, 0], [0, 1, 0]),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
                exposure: 1.0,
              },
            },
          )
          .unwrap();
        propagateTransforms(world);

        for (let f = 0; f < 3; f++) {
          updateCustomMaterialValues(animMat, {
            phase: f * 0.08,
            gain: 1.0,
            reactive,
            hasPixelAnimation: hasPixelAnimation ? 1.0 : 0.0,
          });
          host.renderWorld(world, { width: 32, height: 32, renderScale: 1.0 }).unwrap();
        }
        updateCustomMaterialValues(animMat, {
          phase: 0.55,
          gain: 1.0,
          reactive,
          hasPixelAnimation: hasPixelAnimation ? 1.0 : 0.0,
        });
        await native.queue.onSubmittedWorkDone();
        const pending = recorder.captureFrame();
        (await recorder.frameBoundary()).unwrap();
        host
          .renderWorld(world, { width: 32, height: 32, renderScale: 1.0, readbackTicketId: 8301 })
          .unwrap();
        const rb = (await host.readbackTicket(8301)).unwrap();
        await native.queue.onSubmittedWorkDone();
        (await recorder.frameBoundary()).unwrap();
        const tape = decodeTape((await pending).unwrap().bytes).unwrap();
        const passLabels = summarizePasses(buildFrameModel(tape)).map((p) => p.label ?? '');
        const grid = await captureHostGrid(native, recorder, () => {
          host.renderWorld(world, { width: 32, height: 32, renderScale: 1.0 }).unwrap();
        });
        const trace = traceSinglePixelOnGrid(grid, undefined, 1, 'primary', 16, 16);
        const u16 = new Uint16Array(rb.pixels.buffer, rb.pixels.byteOffset, 32 * 32 * 4);
        const rgb = new Float32Array(32 * 32 * 3);
        for (let i = 0; i < 32 * 32; i++) {
          rgb[i * 3] = halfFloat.f16ToF32(u16[i * 4] ?? 0);
          rgb[i * 3 + 1] = halfFloat.f16ToF32(u16[i * 4 + 1] ?? 0);
          rgb[i * 3 + 2] = halfFloat.f16ToF32(u16[i * 4 + 2] ?? 0);
        }
        return { rgb, trace, passLabels, translucency: temporalUpscaler.inspectTranslucency() };
      } finally {
        host.dispose();
      }
    };

    try {
      const caseFalse = await runAnimatedMaterialCase(false, 0.5);
      const caseTrue = await runAnimatedMaterialCase(true, 0.5);

      // Bound split-pass execution audit: temporal-upscaler-reject-fused is never dispatched, and post-reject translucent-response is gone:
      expect(caseTrue.passLabels.some((l) => l.includes('temporal-upscaler-reject-fused'))).toBe(
        false,
      );
      expect(caseTrue.passLabels.some((l) => l.includes('translucent-response'))).toBe(false);
      const composeIdx = caseTrue.passLabels.findIndex((l) =>
        l.includes('temporal-upscaler-compose-translucency'),
      );
      const clampIdx = caseTrue.passLabels.findIndex(
        (l) =>
          l.includes('temporal-upscaler-clamp') && !l.includes('moire') && !l.includes('resurrect'),
      );
      const rejectIdx = caseTrue.passLabels.findIndex((l) =>
        l.includes('temporal-upscaler-reject'),
      );
      expect(composeIdx).toBeGreaterThanOrEqual(0);
      expect(clampIdx).toBeGreaterThan(composeIdx);
      expect(rejectIdx).toBeGreaterThan(clampIdx);

      // Identical reactive=0.5 differs strictly by explicit hasPixelAnimation bit:
      expect(caseFalse.trace.stage233.pixelAnimationActive).toBe(false);
      expect(caseFalse.trace.stage233.pixelAnimationSource).toBe('none');
      expect(caseTrue.trace.stage233.pixelAnimationActive).toBe(true);
      expect(caseTrue.trace.stage233.pixelAnimationSource).toBe('reprojection-field-bit');

      let maxDiff = 0;
      for (let i = 0; i < caseFalse.rgb.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs((caseTrue.rgb[i] ?? 0) - (caseFalse.rgb[i] ?? 0)));
      }
      expect(maxDiff).toBeGreaterThan(0.015);

      // Isolated experiment #4 (unmarked custom material with reactive=0.25 conservative response):
      const unmarkedConservative = await runAnimatedMaterialCase(false, 0.25);
      expect(unmarkedConservative.trace.stage233.pixelAnimationActive).toBe(false);
      expect(unmarkedConservative.translucency.capabilityStatus).toBe('opaque-only');

      // Isolated experiments #1 (static background) & #2 (moving separate-translucency glass pane):
      const glassHost = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba16float',
      }).unwrap();
      const gAssets = new AssetRegistry();
      const gWorld = new World({ assets: gAssets });
      let sepTransTex: TextureId | undefined;
      let sepOpaqueTex: TextureId | undefined;
      try {
        const opU16 = new Uint16Array(32 * 32 * 4);
        for (let i = 0; i < 32 * 32; i++) {
          opU16[i * 4] = halfFloat.f32ToF16(0.15);
          opU16[i * 4 + 1] = halfFloat.f32ToF16(0.25);
          opU16[i * 4 + 2] = halfFloat.f32ToF16(0.45);
          opU16[i * 4 + 3] = halfFloat.f32ToF16(1.0);
        }
        sepOpaqueTex = kernel.assets
          .createTexture(
            {
              width: 32,
              height: 32,
              format: TEXTURE_FORMAT_RGBA16_FLOAT,
              usage: 0x02 | 0x04,
              label: 'test-sep-opaque',
            },
            new Uint8Array(opU16.buffer),
          )
          .unwrap();

        const uploadGlass = (xMin: number, xMax: number) => {
          const u16 = new Uint16Array(32 * 32 * 4);
          for (let y = 0; y < 32; y++) {
            for (let x = 0; x < 32; x++) {
              const inside = x >= xMin && x < xMax && y >= 8 && y < 24;
              const o = (y * 32 + x) * 4;
              u16[o] = halfFloat.f32ToF16(inside ? 0.55 : 0.0);
              u16[o + 1] = halfFloat.f32ToF16(inside ? 0.1 : 0.0);
              u16[o + 2] = halfFloat.f32ToF16(inside ? 0.05 : 0.0);
              u16[o + 3] = halfFloat.f32ToF16(inside ? 0.45 : 1.0);
            }
          }
          if (sepTransTex !== undefined) kernel.assets.destroyTexture(sepTransTex);
          sepTransTex = kernel.assets
            .createTexture(
              {
                width: 32,
                height: 32,
                format: TEXTURE_FORMAT_RGBA16_FLOAT,
                usage: 0x02 | 0x04,
                label: 'test-sep-trans',
              },
              new Uint8Array(u16.buffer),
            )
            .unwrap();
        };
        uploadGlass(0, 0);

        glassHost
          .installKernelFeature({
            name: 'test.separate-translucency-producer',
            stage: 'before-post',
            before: ['kernel.temporalUpscaler'],
            enabled: true,
            install(builder, targets) {
              const tr = builder.importTexture(
                'test-sep-trans-imp',
                { format: 'rgba16float' },
                () => sepTransTex as TextureId,
              );
              const op = builder.importTexture(
                'test-sep-opaque-imp',
                { format: 'rgba16float' },
                () => sepOpaqueTex as TextureId,
              );
              if (!tr.ok) return tr;
              if (!op.ok) return op;
              targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_TRANSLUCENCY_EXTRA_KEY, tr.value);
              targets.setExtra?.(TEMPORAL_UPSCALER_SEPARATE_OPAQUE_COLOR_EXTRA_KEY, op.value);
              return ok(undefined);
            },
          })
          .unwrap();
        const gTemporalUpscaler = glassHost
          .enableTemporalUpscaler({ renderScale: 1.0, resurrection: true })
          .unwrap();
        gTemporalUpscaler.setTranslucencyValidRect({ minX: 4, minY: 6, maxX: 28, maxY: 26 });

        const wall = gAssets.create(createBoxGeometry(8, 8, 0.2).unwrap()).unwrap();
        gWorld
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: wall } },
            {
              component: MeshRenderer,
              data: {
                materials: [gAssets.create(Materials.unlit([0.15, 0.25, 0.45, 1])).unwrap()],
              },
            },
          )
          .unwrap();
        gWorld
          .spawn(
            {
              component: Transform,
              data: {
                pos: new Float32Array([0, 0, 3.5]),
                quat: quat.fromLookAt(quat.create(), [0, 0, 3.5], [0, 0, 0], [0, 1, 0]),
              },
            },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
                exposure: 1.0,
              },
            },
          )
          .unwrap();
        propagateTransforms(gWorld);

        const readFrameR = async (tid: number) => {
          glassHost
            .renderWorld(gWorld, { width: 32, height: 32, renderScale: 1.0, readbackTicketId: tid })
            .unwrap();
          const rb = (await glassHost.readbackTicket(tid)).unwrap();
          const u16 = new Uint16Array(rb.pixels.buffer, rb.pixels.byteOffset, 32 * 32 * 4);
          return (x: number, y: number) => halfFloat.f16ToF32(u16[(y * 32 + x) * 4] ?? 0);
        };

        // Baseline static background (no glass):
        uploadGlass(0, 0);
        const bgF0 = await readFrameR(8400);
        const bgF1 = await readFrameR(8401);
        expect(Math.abs(bgF1(2, 2) - bgF0(2, 2))).toBeLessThan(0.01);

        // Glass covers x in [6..14) for 2 frames:
        uploadGlass(6, 14);
        await readFrameR(8402);
        const covered = await readFrameR(8403);
        // Glass slides right to x in [16..24): x=10 is newly uncovered (departed), x=20 is newly covered, x=2 is exterior opaque!
        uploadGlass(16, 24);
        const moved = await readFrameR(8404);

        expect(gTemporalUpscaler.inspectTranslucency()).toMatchObject({
          hasSeparateTranslucency: true,
          hasSeparateOpaqueScene: true,
          capabilityStatus: 'separate-translucency-composed-pre-rejection',
          validRect: [4, 6, 28, 26],
        });
        // Interior newly covered pixel (20, 16) picks up warm glass tint immediately:
        expect(moved(20, 16)).toBeGreaterThan(covered(20, 16) + 0.15);
        // Newly uncovered departed pixel (10, 16) drops stale glass tint cleanly without ghost trail:
        expect(moved(10, 16)).toBeLessThan(covered(10, 16) - 0.12);
        // Exterior opaque pixel (2, 2) outside validRect stays flicker-free:
        expect(Math.abs(moved(2, 2) - covered(2, 2))).toBeLessThan(0.008);
      } finally {
        if (sepTransTex !== undefined) kernel.assets.destroyTexture(sepTransTex);
        if (sepOpaqueTex !== undefined) kernel.assets.destroyTexture(sepOpaqueTex);
        glassHost.dispose();
      }
    } finally {
      kernel.dispose();
    }
  });

  it('Part C: >=72-frame 2-slot ring (interval 31) with failed-submission zero-advance atomicity, same-tile A+B counterexample (compute & raster), 3-point quantized 0.1 boundary, and Stage 23.3 diagnostics', {
    timeout: 240_000,
  }, async () => {
    // 1. Same-tile dual-pixel A+B counterexample on BOTH compute and raster:
    //    Tile [0..15, 0..15]:
    //    - Pixel A at (3, 3): prevRejection = 0.25 (< 0.5), resRejection = 0.875, closer = true.
    //    - Pixel B at (12, 12): prevRejection = 0.625 (>= 0.5), resRejection = 0.875 (gain 0.25 > 0.1), closer = true.
    //    - Other pixels: prevRejection = 1.0 (not rejected).
    for (const raster of [false, true]) {
      const withA = await runRejectTileLab(rhiDevice, {
        inW: 16,
        inH: 16,
        raster,
        rawPrev: (x, y) => {
          if (Math.abs(x - 3) <= 1 && Math.abs(y - 3) <= 1) return [1 - 0.25, 0, 0, 1];
          if (Math.abs(x - 12) <= 1 && Math.abs(y - 12) <= 1) return [1 - 0.625, 0, 0, 1];
          return [0, 0, 0, 1];
        },
        rawRes: () => [1 - 0.875, 0, 0, 1],
      });
      // With A present: A triggers the 16x16 tile (< 0.5), so BOTH A and B resurrect!
      expect(withA.pixelAt(3, 3).resurrected).toBe(true);
      expect(withA.pixelAt(12, 12).resurrected).toBe(true);
      expect(withA.pixelAt(12, 12).rejection).toBeCloseTo(0.875, 2);

      const withoutA = await runRejectTileLab(rhiDevice, {
        inW: 16,
        inH: 16,
        raster,
        rawPrev: (x, y) => {
          // A raised to 1.0 (>= 0.5); B unchanged at 0.625 (>= 0.5)
          if (Math.abs(x - 12) <= 1 && Math.abs(y - 12) <= 1) return [1 - 0.625, 0, 0, 1];
          return [0, 0, 0, 1];
        },
        rawRes: () => [1 - 0.875, 0, 0, 1],
      });
      // Without A: no pixel in the 16x16 tile has prevRejection < 0.5, so B MUST keep previous frame!
      expect(withoutA.pixelAt(3, 3).resurrected).toBe(false);
      expect(withoutA.pixelAt(12, 12).resurrected).toBe(false);
      expect(withoutA.pixelAt(12, 12).rejection).toBeCloseTo(0.625, 2);
    }

    // 2. Exact FP16 3-point quantized 0.1 (temporalUpscalerHalf(0.1) = 819 / 8192 = 0x2e66) boundary test on compute & raster:
    //    Uniform 3x3, prevQ = 0 (rawPrev.r = 1, deltaPrev.rgb = 1), rawRes.r & deltaRes.r in {(1226,1362), (927,1030), (1843,2048)} / 2048.
    //    Verify actual shader pre-comparison FP16 values (0x2e64 = 818/8192, 0x2e66 = 819/8192, 0x2e68 = 820/8192)
    //    and prove negative `>=` shader mutation flips ONLY the equality sample 819/8192!
    const exactCases = [
      { num: 1226, den: 1362, expectedNum8192: 818, expectedU16: 0x2e64 },
      { num: 927, den: 1030, expectedNum8192: 819, expectedU16: 0x2e66 },
      { num: 1843, den: 2048, expectedNum8192: 820, expectedU16: 0x2e68 },
    ] as const;
    for (const raster of [false, true]) {
      const preCompMutator = (code: string) =>
        raster
          ? code.replace(
              'return TemporalUpscalerRejectResult(vec4<f32>(guide, inputUncertainty),',
              'return TemporalUpscalerRejectResult(vec4<f32>(temporalUpscalerHalf(temporalUpscalerRejectionBlend(rawTex, deltaTex, pixel).rejection), temporalUpscalerHalf(temporalUpscalerRejectionBlend(resurrectedRawTex, resurrectedDeltaTex, pixel).rejection), temporalUpscalerHalf(temporalUpscalerRejectionBlend(resurrectedRawTex, resurrectedDeltaTex, pixel).rejection) - temporalUpscalerHalf(temporalUpscalerRejectionBlend(rawTex, deltaTex, pixel).rejection), temporalUpscalerHalf(0.1)),',
            )
          : code.replace(
              'textureStore(guideOutput, pixel, vec4<f32>(guide, inputUncertainty));',
              'let dbgCand = rjMaxMin3x3(cx, cy, minL, maxL, temporalUpscalerLoadIn(temporalUpscalerResurrectedDelta, pixel).rgb).rejection; textureStore(guideOutput, pixel, vec4<f32>(0.0, temporalUpscalerHalf(dbgCand), temporalUpscalerHalf(dbgCand), temporalUpscalerHalf(0.1)));',
            );
      const geMutator = (code: string) =>
        code.replaceAll(
          '- prevQ > temporalUpscalerHalf(0.1)',
          '- prevQ >= temporalUpscalerHalf(0.1)',
        );

      for (const c of exactCases) {
        const preProbe = await runRejectTileLab(rhiDevice, {
          inW: 16,
          inH: 16,
          raster,
          codeMutator: preCompMutator,
          rawPrev: () => [1, 0, 0, 1],
          deltaPrev: () => [1, 1, 1, 1],
          rawRes: () => [c.num / 2048, 0, 0, 1],
          deltaRes: () => [c.den / 2048, 1, 1, 1],
        });
        const pxPre = preProbe.pixelAt(8, 8);
        if (c.expectedNum8192 === 818) {
          // Software rasterizers using fast reciprocal approximations (1 - 613 * rcp(681)) can land 1 FP16 ULP below 0x2e64 (0x2e63), still strictly < 0x2e66.
          expect(pxPre.guideU16[2]).toBeGreaterThanOrEqual(c.expectedU16 - 1);
          expect(pxPre.guideU16[2]).toBeLessThanOrEqual(c.expectedU16);
        } else {
          expect(pxPre.guideU16[2]).toBe(c.expectedU16);
        }
        expect(pxPre.guideU16[3]).toBe(0x2e66);

        const strictGt = await runRejectTileLab(rhiDevice, {
          inW: 16,
          inH: 16,
          raster,
          rawPrev: () => [1, 0, 0, 1],
          deltaPrev: () => [1, 1, 1, 1],
          rawRes: () => [c.num / 2048, 0, 0, 1],
          deltaRes: () => [c.den / 2048, 1, 1, 1],
        });
        const nonStrictGe = await runRejectTileLab(rhiDevice, {
          inW: 16,
          inH: 16,
          raster,
          codeMutator: geMutator,
          rawPrev: () => [1, 0, 0, 1],
          deltaPrev: () => [1, 1, 1, 1],
          rawRes: () => [c.num / 2048, 0, 0, 1],
          deltaRes: () => [c.den / 2048, 1, 1, 1],
        });
        expect(strictGt.pixelAt(8, 8).resurrected).toBe(c.expectedNum8192 > 819);
        expect(nonStrictGe.pixelAt(8, 8).resurrected).toBe(c.expectedNum8192 >= 819);
      }
    }

    // 3. >= 72-frame 2-slot resurrection ring (interval = 31, crossing frames 31 & 62) + injected failed submission
    //    + Stage 23.3 rhi-debug diagnostics & zero-overhead unarmed check:
    let recorder: RecorderAttachment | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      async deviceCreated(dev) {
        recorder = (await attachGpuDeviceRecorder(dev, {})).unwrap();
      },
    });
    if (!recorder) throw new Error('Expected Dawn recorder');
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba16float',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const temporalUpscaler = host
        .enableTemporalUpscaler({ renderScale: 0.5, resurrection: true, resurrectionInterval: 31 })
        .unwrap();
      // Zero diagnostic overhead when unarmed:
      expect(temporalUpscaler.getDiagnosticCaptureStatus()).toMatchObject({
        armed: false,
        activePassInstalled: false,
        capturedFrames: 0,
        allocatedBytes: 0,
      });

      const box = assets.create(createBoxGeometry(6, 6, 0.2).unwrap()).unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: box } },
          {
            component: MeshRenderer,
            data: { materials: [assets.create(Materials.unlit([0.35, 0.55, 0.8, 1])).unwrap()] },
          },
        )
        .unwrap();
      const camEnt = world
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
      propagateTransforms(world);

      // Frame 0 commits into slot 0:
      host.renderWorld(world, { width: 64, height: 64 }).unwrap();
      const afterF0 = temporalUpscaler.inspectResurrection();
      expect(afterF0.snapshots).toBe(1);
      expect(afterF0.slots[0]).toMatchObject({
        slotIndex: 0,
        storedAt: 0,
        age: 1,
        hasMetadata: true,
      });
      expect(afterF0.slots[1].storedAt).toBeUndefined();
      // At age=1 (identical to previousFrame), activeSourceSlot is null; once age>=2 (from Frame 1 onward), slot 0 activates:
      expect(afterF0.activeSourceSlot).toBeNull();
      expect(afterF0.nextStoreSlot).toBe(1);

      // Run committed frames 1..30 (total 31 committed frames so far: resFrame reaches 31):
      for (let f = 1; f <= 30; f++) {
        host.renderWorld(world, { width: 64, height: 64 }).unwrap();
      }
      const beforeF31 = temporalUpscaler.inspectResurrection();
      expect(beforeF31.snapshots).toBe(1);
      expect(beforeF31.slots[0]).toMatchObject({ storedAt: 0, age: 31 });
      expect(beforeF31.slots[1].storedAt).toBeUndefined();
      expect(beforeF31.nextStoreSlot).toBe(1);

      // Inject a failed submission right at frame 31 (where slot 1 WOULD be captured and exposure/pose changes!):
      world
        .set(camEnt, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 3.5,
        })
        .unwrap();
      let failOnce = true;
      (
        kernel as unknown as {
          submitFault?: () => { readonly code: string; readonly hint: string } | undefined;
        }
      ).submitFault = () => {
        if (failOnce) {
          failOnce = false;
          return { code: 'injected-pre-submit-fault', hint: 'pre-queue-submit failure' };
        }
        return undefined;
      };

      // Also flip renderPath + deferredSsr on the failed submission so leanTemporal=false is staged in pendingFrameCommit:
      const failedRes = host.renderWorld(world, {
        width: 64,
        height: 64,
        renderPath: 'deferred',
        deferredSsr: { enabled: true },
      });
      expect(failedRes.ok).toBe(false);

      // Failed submission MUST advance ZERO committed TemporalUpscaler state, resurrection slots, ages, exposure, or prevLeanTemporal:
      const afterFailedF31 = temporalUpscaler.inspectResurrection();
      expect(afterFailedF31.snapshots).toBe(1);
      expect(afterFailedF31.captures).toBe(1);
      expect(afterFailedF31.slots[0]).toMatchObject({ storedAt: 0, age: 31, exposure: 1.0 });
      expect(afterFailedF31.slots[1].storedAt).toBeUndefined();
      expect(afterFailedF31.activeSourceSlot).toBe(0);
      expect(afterFailedF31.nextStoreSlot).toBe(1);

      // Restore exposure=2.0 on forward lean path and commit frame 31 cleanly -> slot 1 stores atomically at storedAt=31,
      // and captured diagnostic grid proves prevLeanTemporal stayed true (inputDilatedPrev=true) & frameIndex=31 (no skip to 32)!
      world
        .set(camEnt, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 2.0,
        })
        .unwrap();
      const gridF31 = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64 }).unwrap();
      });
      expect(gridF31.params.dilatedPrev).toBe(true);
      expect(gridF31.params.frameIndex).toBe(31);
      const afterCommittedF31 = temporalUpscaler.inspectResurrection();
      expect(afterCommittedF31.snapshots).toBe(2);
      expect(afterCommittedF31.slots[0]).toMatchObject({ storedAt: 0, age: 32, exposure: 1.0 });
      expect(afterCommittedF31.slots[1]).toMatchObject({
        storedAt: 31,
        age: 1,
        exposure: 2.0,
        hasMetadata: true,
      });
      // Older valid snapshot (slot 0, age 32 <= 62) remains preferred oldest reference until age > 62, nextStoreSlot wraps to 0:
      expect(afterCommittedF31.nextStoreSlot).toBe(0);

      // Run committed frames 32..61 (reaching resFrame = 62):
      for (let f = 32; f <= 61; f++) {
        host.renderWorld(world, { width: 64, height: 64 }).unwrap();
      }
      // Frame 62 commits -> wraps around and overwrites oldest slot 0 atomically (storedAt = 62)!
      world
        .set(camEnt, Camera, {
          ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
          tonemap: TONEMAP_NONE,
          exposure: 1.5,
        })
        .unwrap();
      host.renderWorld(world, { width: 64, height: 64 }).unwrap();
      const afterF62 = temporalUpscaler.inspectResurrection();
      expect(afterF62.snapshots).toBe(2);
      expect(afterF62.slots[0]).toMatchObject({
        storedAt: 62,
        age: 1,
        exposure: 1.5,
        hasMetadata: true,
      });
      expect(afterF62.slots[1]).toMatchObject({
        storedAt: 31,
        age: 32,
        exposure: 2.0,
        hasMetadata: true,
      });
      // At resFrame=63, slot 1 (storedAt=31, age=32, non-reset) is older than newly stored slot 0 (storedAt=62, age=1):
      expect(afterF62.activeSourceSlot).toBe(1);
      expect(afterF62.nextStoreSlot).toBe(1);

      // Continue through committed frame 72 (73 committed frames + 1 failed submission):
      for (let f = 63; f <= 71; f++) {
        host.renderWorld(world, { width: 64, height: 64 }).unwrap();
      }
      const grid72 = await captureHostGrid(native, recorder, () => {
        host.renderWorld(world, { width: 64, height: 64 }).unwrap();
      });
      const afterF72 = temporalUpscaler.inspectResurrection();
      expect(afterF72.slots[0]).toMatchObject({ storedAt: 62, age: 11 });
      expect(afterF72.slots[1]).toMatchObject({ storedAt: 31, age: 42 });

      // Stage 23.3 rhi-debug diagnostic trace verification on frame 72:
      const tr72 = traceSinglePixelOnGrid(grid72, undefined, 1, 'primary', 32, 32);
      expect(tr72.stage233.candidateTileOrigin).toEqual([16, 16]);
      expect(tr72.stage233.pixelWinner).toBe('previous-frame');
      expect(tr72.stage233.projectionUsed).toBe('reprojection-field');
      expect(tr72.stage233.sampledColorSource).toBe('previous-color');
      expect(tr72.stage233.prevPreExposureRatio).toBeCloseTo(1.0, 3);
      expect(tr72.stage233.resurrectionPreExposureRatio).toBeGreaterThan(0);
      expect(tr72.stage233.pixelAnimationActive).toBe(false);
      expect(tr72.stage233.translucencyInputState).toBe('opaque-only');
      expect(tr72.stage233.translucencyValidRect).toEqual([0, 0, 32, 32]);

      // Zero diagnostic overhead remains true after capture replay:
      expect(temporalUpscaler.getDiagnosticCaptureStatus().allocatedBytes).toBe(0);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
