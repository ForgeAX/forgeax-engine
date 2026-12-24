import { mkdirSync, writeFileSync } from 'node:fs';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  Atmosphere,
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  REFLECTION_PROBE_UPDATE_ON_CHANGE,
  ReflectionProbe,
  Skylight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine-render';
import { buildFrameModel, decodeTape, openReplayOnGpu } from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { PNG } from 'pngjs';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { compactTape } from './compact-tape.fixture';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { captureForwardGtaoLinearHdr } from './helpers/forward-gtao-capture';
import { testAssets } from './helpers/runtime-assets';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const PROOF_DIR = process.env.FORGEAX_SAVE_IBL_PROOF_DIR;
const WIDTH = 256;
const HEIGHT = 256;

function maybeSaveHdrPng(
  fileName: string,
  width: number,
  height: number,
  rgb: Float32Array,
  exposure = 1,
): void {
  if (!PROOF_DIR) return;
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < 3; c++) {
      const lin = Math.max(0, (rgb[i * 3 + c] ?? 0) * exposure);
      const mapped = lin / (1 + lin);
      const srgb = mapped <= 0.0031308 ? mapped * 12.92 : 1.055 * mapped ** (1 / 2.4) - 0.055;
      png.data[i * 4 + c] = Math.max(0, Math.min(255, Math.round(srgb * 255)));
    }
    png.data[i * 4 + 3] = 255;
  }
  mkdirSync(PROOF_DIR, { recursive: true });
  writeFileSync(`${PROOF_DIR}/${fileName}`, PNG.sync.write(png));
}

function decodeRgba16f(
  bytes: Uint8Array,
  width: number,
  height: number,
  bytesPerRow: number,
): Float32Array {
  const out = new Float32Array(width * height * 3);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 3; c++) {
        out[(y * width + x) * 3 + c] = halfFloat.f16ToF32(
          view.getUint16(y * bytesPerRow + x * 8 + c * 2, true),
        );
      }
    }
  }
  return out;
}

function countNonFinite(rgb: Float32Array): number {
  let bad = 0;
  for (let i = 0; i < rgb.length; i++) {
    if (!Number.isFinite(rgb[i])) bad += 1;
  }
  return bad;
}

function samplePatch(
  rgb: Float32Array,
  width: number,
  cx: number,
  cy: number,
  radius = 6,
): readonly [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = cy - radius; y <= cy + radius; y++) {
    for (let x = cx - radius; x <= cx + radius; x++) {
      const idx = (y * width + x) * 3;
      r += rgb[idx] ?? 0;
      g += rgb[idx + 1] ?? 0;
      b += rgb[idx + 2] ?? 0;
      count += 1;
    }
  }
  return [r / count, g / count, b / count];
}

function makeSkyGroundEquirect(width: number, height: number): Uint8Array {
  const u16 = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const isSky = y < height / 2;
    const hr = halfFloat.f32ToF16(isSky ? 0.15 : 0.65);
    const hg = halfFloat.f32ToF16(isSky ? 0.55 : 0.25);
    const hb = halfFloat.f32ToF16(isSky ? 1.8 : 0.06);
    const ha = halfFloat.f32ToF16(1.0);
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      u16[i] = hr;
      u16[i + 1] = hg;
      u16[i + 2] = hb;
      u16[i + 3] = ha;
    }
  }
  return new Uint8Array(u16.buffer);
}

it('reflects +Y sky on the upper hemisphere and -Y ground on the lower hemisphere across Atmosphere, ReflectionProbe, and Equirect IBL on Dawn', {
  timeout: 180_000,
}, async () => {
  const target = offscreenCanvas(WIDTH, HEIGHT);
  const recorder = attachRecorder(webgpu).unwrap();
  const created = await constructRuntimeRendererHost(
    target.canvas,
    { rhi: recorder.backend.rhi },
    {
      shaderManifestUrl: shaderManifestUrl(
        await buildEngineShaderTemplateManifest({ pointShadows: true }),
      ),
    },
  );
  if (!created.ok) throw created.error;
  const { renderer } = created.value;

  try {
    // 1. Atmosphere + Skylight (no ReflectionProbe): direct sampling of atmosphere.ibl-cube
    const world = new World();
    const assets = testAssets(world);
    const sphereMesh = assets.create(createSphereGeometry(1, 64, 48).unwrap()).unwrap();
    const metalMat = assets
      .create(
        Materials.standard({ baseColor: [0.85, 0.85, 0.85, 1], metallic: 1.0, roughness: 0.12 }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 0] } },
        { component: MeshFilter, data: { assetHandle: sphereMesh } },
        { component: MeshRenderer, data: { materials: [metalMat], lightingChannels: 1 } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 3.2] } },
        {
          component: Camera,
          data: {
            aspect: 1,
            fov: Math.PI / 4,
            near: 0.1,
            far: 2000,
            antialias: 0,
            bloom: 0,
            exposure: 1,
            tonemap: TONEMAP_ACES_FILMIC,
          },
        },
      )
      .unwrap();
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [0.45, -0.65, -0.6],
          color: [1, 0.95, 0.87],
          intensity: 12,
          lightingChannels: 2,
          castShadow: false,
        },
      })
      .unwrap();
    world
      .spawn({ component: Atmosphere, data: { mieScattering: 1.998e-6, mieAbsorption: 0.222e-6 } })
      .unwrap();
    world.spawn({ component: Skylight, data: { intensity: 1 } }).unwrap();

    const lease = renderer.attach(world).unwrap();
    const draw = async () => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      return drawReadyFrame(renderer, { source: lease });
    };

    // Capture the first frame (includes atmosphere.ibl-face-* and ibl-mipgen)
    const pendingFirst = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    await draw();
    (await recorder.frameBoundary()).unwrap();
    const firstTape = compactTape((await pendingFirst).unwrap());
    if (PROOF_DIR) {
      mkdirSync(PROOF_DIR, { recursive: true });
      writeFileSync(`${PROOF_DIR}/after-atmo-first.rhitape`, firstTape.bytes);
    }

    for (let i = 0; i < 4; i++) await draw();
    const atmoCap = await captureForwardGtaoLinearHdr(renderer, draw);
    const atmoRgb = decodeRgba16f(
      atmoCap.bytes,
      atmoCap.width,
      atmoCap.height,
      atmoCap.bytesPerRow,
    );
    maybeSaveHdrPng('after-dawn-atmo-sphere.png', atmoCap.width, atmoCap.height, atmoRgb, 1);

    expect(countNonFinite(atmoRgb)).toBe(0);
    const topSky = samplePatch(atmoRgb, atmoCap.width, 128, 76);
    const botGround = samplePatch(atmoRgb, atmoCap.width, 128, 180);
    // Top of the metallic sphere must reflect bright saturated blue +Y sky; bottom reflects dimmer
    // horizon-derived lower-hemisphere bounce (less blue-saturated and dimmer than +Y sky).
    expect(topSky[2]).toBeGreaterThan(0.05);
    expect(topSky[2]).toBeGreaterThan(topSky[0] * 1.5);
    expect(topSky[2]).toBeGreaterThan(botGround[2] * 1.3);
    expect(topSky[2] / Math.max(topSky[0], 1e-4)).toBeGreaterThan(
      (botGround[2] / Math.max(botGround[0], 1e-4)) * 1.5,
    );

    // Verify the atmosphere IBL cubemap faces directly via RHI Debug replay at mip 0 and mip 1
    const decoded = decodeTape(firstTape.bytes).unwrap();
    const model = buildFrameModel(decoded);
    const cubeTex = decoded.bootstrap.find(
      (r) =>
        r.create.kind === 'createTexture' &&
        String((r.create.desc as { label?: string }).label ?? '').includes('ibl-cube'),
    );
    expect(cubeTex).toBeDefined();
    if (cubeTex !== undefined) {
      const lastWorkIndex = model.works.length - 1;
      const replay = (await openReplayOnGpu(decoded, navigator.gpu)).unwrap();
      const cubeBaseSize =
        (cubeTex.create.desc as { readonly size?: { readonly width?: number } }).size?.width ?? 64;
      try {
        for (const mipLevel of [0, 1]) {
          const sz = cubeBaseSize >> mipLevel;
          const faceStats: Array<{
            top: readonly [number, number, number];
            mid: readonly [number, number, number];
            bot: readonly [number, number, number];
          }> = [];
          for (let face = 0; face < 6; face++) {
            const read = (
              await replay.replay.readResourceAtWork(cubeTex.handleId, lastWorkIndex, {
                mipLevel,
                arrayLayer: face,
              })
            ).unwrap();
            const faceRgb = decodeRgba16f(read.bytes, sz, sz, sz * 8);
            expect(countNonFinite(faceRgb), `mip=${mipLevel} face=${face} finite`).toBe(0);
            faceStats.push({
              top: samplePatch(faceRgb, sz, Math.floor(sz / 2), Math.max(2, Math.floor(sz / 6)), 1),
              mid: samplePatch(faceRgb, sz, Math.floor(sz / 2), Math.floor(sz / 2), 1),
              bot: samplePatch(
                faceRgb,
                sz,
                Math.floor(sz / 2),
                Math.min(sz - 3, Math.floor((5 * sz) / 6)),
                1,
              ),
            });
          }
          // Face 2 (+Y zenith) must be bright saturated blue sky; Face 3 (-Y nadir) must be dimmer lower-hemisphere bounce.
          const plusY = faceStats[2];
          const minusY = faceStats[3];
          expect(plusY).toBeDefined();
          expect(minusY).toBeDefined();
          if (plusY && minusY) {
            expect(plusY.mid[2], `mip=${mipLevel} +Y blue`).toBeGreaterThan(0.1);
            expect(plusY.mid[2], `mip=${mipLevel} +Y blue > red`).toBeGreaterThan(
              plusY.mid[0] * 1.5,
            );
            expect(plusY.mid[2], `mip=${mipLevel} +Y brighter than -Y`).toBeGreaterThan(
              Math.max(minusY.mid[2], 1e-4) * 1.5,
            );
          }
          // Side faces (0=+X, 1=-X, 4=+Z, 5=-Z) must have sky at top (v near 0) and dimmer bounce at bottom (v near 1).
          for (const sideFace of [0, 1, 4, 5]) {
            const s = faceStats[sideFace];
            expect(s).toBeDefined();
            if (!s) continue;
            expect(s.top[2], `mip=${mipLevel} face=${sideFace} top sky blue`).toBeGreaterThan(0.08);
            expect(s.top[2], `mip=${mipLevel} face=${sideFace} top > bot`).toBeGreaterThan(
              Math.max(s.bot[2], 1e-4) * 1.4,
            );
            expect(
              s.top[2] / Math.max(s.top[0], 1e-4),
              `mip=${mipLevel} face=${sideFace} top bluer than bot`,
            ).toBeGreaterThan((s.bot[2] / Math.max(s.bot[0], 1e-4)) * 1.5);
          }
        }
      } finally {
        await replay.dispose();
      }
    }

    // 2. ReflectionProbe over a warm tan ground plane
    const groundMesh = assets.create(createBoxGeometry(100, 0.2, 100).unwrap()).unwrap();
    const groundMat = assets
      .create(
        Materials.standard({ baseColor: [0.75, 0.35, 0.08, 1], metallic: 0, roughness: 0.85 }),
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, -0.1, 0] } },
        { component: MeshFilter, data: { assetHandle: groundMesh } },
        { component: MeshRenderer, data: { materials: [groundMat], lightingChannels: 3 } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 0] } },
        {
          component: ReflectionProbe,
          data: {
            halfExtents: [3, 3, 3],
            resolution: 128,
            boxProjection: true,
            updateIntent: REFLECTION_PROBE_UPDATE_ON_CHANGE,
          },
        },
      )
      .unwrap();

    for (let i = 0; i < 60; i++) await draw();
    const probeCap = await captureForwardGtaoLinearHdr(renderer, draw);
    const probeRgb = decodeRgba16f(
      probeCap.bytes,
      probeCap.width,
      probeCap.height,
      probeCap.bytesPerRow,
    );
    maybeSaveHdrPng('after-dawn-probe-sphere.png', probeCap.width, probeCap.height, probeRgb, 1);

    expect(countNonFinite(probeRgb)).toBe(0);
    const probeTop = samplePatch(probeRgb, probeCap.width, 128, 76);
    const probeBot = samplePatch(probeRgb, probeCap.width, 128, 180);
    expect(probeTop[2]).toBeGreaterThan(probeTop[0] * 1.5);
    expect(probeBot[0]).toBeGreaterThan(probeBot[2] * 2);

    // 3. Equirect Skylight (blue upper hemisphere, warm brown lower hemisphere)
    const eqWorld = new World();
    const eqAssets = testAssets(eqWorld);
    const eqSphere = eqAssets.create(createSphereGeometry(1, 64, 48).unwrap()).unwrap();
    const eqMat = eqAssets
      .create(
        Materials.standard({ baseColor: [0.85, 0.85, 0.85, 1], metallic: 1.0, roughness: 0.12 }),
      )
      .unwrap();
    const eqHandle = eqAssets
      .create({
        kind: 'equirect',
        width: 64,
        height: 32,
        format: 'rgba16float',
        colorSpace: 'linear',
        data: makeSkyGroundEquirect(64, 32),
      })
      .unwrap();
    eqWorld
      .spawn(
        { component: Transform, data: { pos: [0, 1, 0] } },
        { component: MeshFilter, data: { assetHandle: eqSphere } },
        { component: MeshRenderer, data: { materials: [eqMat] } },
      )
      .unwrap();
    eqWorld
      .spawn(
        { component: Transform, data: { pos: [0, 1, 3.2] } },
        {
          component: Camera,
          data: {
            aspect: 1,
            fov: Math.PI / 4,
            near: 0.1,
            far: 2000,
            antialias: 0,
            bloom: 0,
            exposure: 1,
            tonemap: TONEMAP_ACES_FILMIC,
          },
        },
      )
      .unwrap();
    eqWorld.spawn({ component: Skylight, data: { equirect: eqHandle, intensity: 1 } }).unwrap();
    lease.dispose();
    const eqLease = renderer.attach(eqWorld).unwrap();
    const eqDraw = async () => {
      eqWorld.update(1 / 60).unwrap();
      propagateTransforms(eqWorld).unwrap();
      return drawReadyFrame(renderer, { source: eqLease });
    };
    for (let i = 0; i < 4; i++) await eqDraw();
    const eqCap = await captureForwardGtaoLinearHdr(renderer, eqDraw);
    const eqRgb = decodeRgba16f(eqCap.bytes, eqCap.width, eqCap.height, eqCap.bytesPerRow);
    maybeSaveHdrPng('after-dawn-equirect-sphere.png', eqCap.width, eqCap.height, eqRgb, 1);

    expect(countNonFinite(eqRgb)).toBe(0);
    const eqTop = samplePatch(eqRgb, eqCap.width, 128, 76);
    const eqBot = samplePatch(eqRgb, eqCap.width, 128, 180);
    expect(eqTop[2]).toBeGreaterThan(eqTop[0] * 2);
    expect(eqBot[0]).toBeGreaterThan(eqBot[2] * 2);
    eqLease.dispose();
  } finally {
    (await renderer.dispose()).unwrap();
    (await recorder.dispose()).unwrap();
    target.destroy();
  }
});
