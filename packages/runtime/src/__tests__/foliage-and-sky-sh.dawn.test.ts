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
  Skylight,
  TONEMAP_ACES_FILMIC,
} from '@forgeax/engine-render';
import { buildFrameModel, decodeTape, openReplayOnGpu } from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { describe, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { compactTape } from './compact-tape.fixture';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { captureForwardGtaoLinearHdr } from './helpers/forward-gtao-capture';
import { testAssets } from './helpers/runtime-assets';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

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
      const off = y * bytesPerRow + x * 8;
      const dst = (y * width + x) * 3;
      out[dst] = halfFloat.f16ToF32(view.getUint16(off, true));
      out[dst + 1] = halfFloat.f16ToF32(view.getUint16(off + 2, true));
      out[dst + 2] = halfFloat.f16ToF32(view.getUint16(off + 4, true));
    }
  }
  return out;
}

function samplePatch(
  rgb: Float32Array,
  width: number,
  cx: number,
  cy: number,
  radius = 3,
): readonly [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = cy - radius; y <= cy + radius; y++) {
    for (let x = cx - radius; x <= cx + radius; x++) {
      const i = (y * width + x) * 3;
      r += rgb[i] ?? 0;
      g += rgb[i + 1] ?? 0;
      b += rgb[i + 2] ?? 0;
      count++;
    }
  }
  return [r / count, g / count, b / count];
}

function quatFromAxisAngle(
  ax: number,
  ay: number,
  az: number,
  angle: number,
): readonly [number, number, number, number] {
  const s = Math.sin(angle * 0.5);
  const c = Math.cos(angle * 0.5);
  const len = Math.hypot(ax, ay, az) || 1;
  return [(ax / len) * s, (ay / len) * s, (az / len) * s, c];
}

describe('Two-Sided Foliage & Atmosphere Sky SH / PMREM IBL on Dawn', () => {
  it('preserves full diffuse color and backlit Sky SH irradiance for shadowed two-sided-foliage on Forward and Deferred', {
    timeout: 180_000,
  }, async () => {
    const manifestUrl = shaderManifestUrl(
      await buildEngineShaderTemplateManifest({ pointShadows: true }),
    );
    const width = 160;
    const height = 96;
    const target = offscreenCanvas(width, height);
    const created = await constructRuntimeRendererHost(
      target.canvas,
      { rhi: webgpu.rhi },
      { shaderManifestUrl: manifestUrl },
    );
    if (!created.ok) {
      target.destroy();
      throw created.error;
    }
    const { renderer } = created.value;
    const errors: unknown[] = [];
    const unsub = renderer.subscribe((ev) => {
      if (ev.kind === 'error') errors.push(ev.error);
    });
    const world = new World();
    const assets = testAssets(world);
    const cardMesh = assets.create(createBoxGeometry(0.55, 0.55, 0.04).unwrap()).unwrap();

    // Tilt cards +35 deg around X so front normal faces downward-forward (N = (0, -0.57, +0.82))
    // and back normal -N = (0, +0.57, -0.82) faces straight into the bright upper sky hemisphere!
    const tiltQuat = quatFromAxisAngle(1, 0, 0, 0.61);

    const mapleFoliageMat = assets
      .create(
        Materials.surface({
          shadingModel: 'two-sided-foliage',
          baseColor: [0.82, 0.12, 0.08, 1],
          roughness: 0.65,
          metallic: 0,
          diffuseTransmission: 0.55,
          diffuseTransmissionColor: [0.88, 0.22, 0.1],
          renderState: { cullMode: 'none' },
        }),
      )
      .unwrap();
    const mapleDefaultMat = assets
      .create(
        Materials.surface({
          shadingModel: 'default-lit',
          baseColor: [0.82, 0.12, 0.08, 1],
          roughness: 0.65,
          metallic: 0,
        }),
      )
      .unwrap();
    const palmFoliageMat = assets
      .create(
        Materials.surface({
          shadingModel: 'two-sided-foliage',
          baseColor: [0.16, 0.62, 0.12, 1],
          roughness: 0.55,
          metallic: 0,
          diffuseTransmission: 0.55,
          diffuseTransmissionColor: [0.45, 0.85, 0.18],
          renderState: { cullMode: 'none' },
        }),
      )
      .unwrap();
    const palmDefaultMat = assets
      .create(
        Materials.surface({
          shadingModel: 'default-lit',
          baseColor: [0.16, 0.62, 0.12, 1],
          roughness: 0.55,
          metallic: 0,
        }),
      )
      .unwrap();

    for (const [x, mat] of [
      [-1.05, mapleFoliageMat],
      [-0.35, mapleDefaultMat],
      [0.35, palmFoliageMat],
      [1.05, palmDefaultMat],
    ] as const) {
      world
        .spawn(
          { component: Transform, data: { pos: [x, 1, 0], quat: tiltQuat } },
          { component: MeshFilter, data: { assetHandle: cardMesh } },
          { component: MeshRenderer, data: { materials: [mat], lightingChannels: 1 } },
        )
        .unwrap();
    }

    world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 3.2] } },
        {
          component: Camera,
          data: {
            aspect: width / height,
            fov: 0.75,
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

    // Sun on channel 2 only -> cards on channel 1 are 100% shadowed (pure Atmosphere + Skylight IBL).
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [0.35, -0.75, -0.55],
          color: [1, 0.96, 0.9],
          intensity: 12,
          lightingChannels: 2,
          castShadow: false,
        },
      })
      .unwrap();
    world.spawn({ component: Atmosphere, data: { aerialPerspectiveDistanceScale: 0 } }).unwrap();
    world.spawn({ component: Skylight, data: { intensity: 1 } }).unwrap();

    const lease = renderer.attach(world).unwrap();
    try {
      const draw = async () => {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        return drawReadyFrame(renderer, { source: lease }, undefined, { stageTimeoutMs: 45_000 });
      };

      for (const renderPath of ['forward', 'deferred'] as const) {
        renderer
          .setProfile({
            ...renderer.inspect().profile,
            renderPath,
            ambientOcclusion: { enabled: false },
          })
          .unwrap();

        // Run 8 frames so async GPU L2 Sky SH readback settles and binds into u_view.env_sky_sh.
        for (let f = 0; f < 8; f++) await draw();
        const cap = await captureForwardGtaoLinearHdr(renderer, draw);
        const rgb = decodeRgba16f(cap.bytes, cap.width, cap.height, cap.bytesPerRow);
        expect(errors).toEqual([]);
        expect(Array.from(rgb).every(Number.isFinite)).toBe(true);

        const mapleFol = samplePatch(rgb, width, 32, 48, 2);
        const mapleDef = samplePatch(rgb, width, 64, 48, 2);
        const palmFol = samplePatch(rgb, width, 96, 48, 2);
        const palmDef = samplePatch(rgb, width, 128, 48, 2);

        // 1. Both default-lit downward-tilted cards still receive non-trivial smooth Sky SH irradiance!
        expect(mapleDef[0], `${renderPath} mapleDef R`).toBeGreaterThan(0.05);
        expect(palmDef[1], `${renderPath} palmDef G`).toBeGreaterThan(0.05);

        // 2. two-sided-foliage keeps 100% front DiffuseColor + backlit Sky SH from -N,
        //    so it MUST be brighter than default-lit (never halved by 1 - diff_trans_factor!).
        expect(mapleFol[0], `${renderPath} mapleFol R > mapleDef R`).toBeGreaterThan(
          mapleDef[0] * 1.15,
        );
        expect(palmFol[1], `${renderPath} palmFol G > palmDef G`).toBeGreaterThan(
          palmDef[1] * 1.15,
        );

        // 3. Vivid chromatic foliage colors (never washed-out grey or metallic blue-white!).
        expect(mapleFol[0], `${renderPath} mapleFol red > green`).toBeGreaterThan(
          mapleFol[1] * 2.0,
        );
        expect(mapleFol[0], `${renderPath} mapleFol red > blue`).toBeGreaterThan(mapleFol[2] * 1.5);
        expect(palmFol[1], `${renderPath} palmFol green > red`).toBeGreaterThan(palmFol[0] * 1.5);
        expect(palmFol[1], `${renderPath} palmFol green > blue`).toBeGreaterThan(palmFol[2] * 1.5);
      }
    } finally {
      unsub();
      lease.dispose();
      expect((await renderer.dispose()).ok).toBe(true);
      target.destroy();
    }
  });

  it('produces GGX-prefiltered specular roughness progression and cosine-hemisphere irradiance in Atmosphere + Skylight IBL', {
    timeout: 180_000,
  }, async () => {
    const manifestUrl = shaderManifestUrl(
      await buildEngineShaderTemplateManifest({ pointShadows: true }),
    );
    const width = 192;
    const height = 128;
    const target = offscreenCanvas(width, height);
    const recorder = attachRecorder(webgpu).unwrap();
    const created = await constructRuntimeRendererHost(
      target.canvas,
      { rhi: recorder.backend.rhi },
      { shaderManifestUrl: manifestUrl },
    );
    if (!created.ok) {
      target.destroy();
      (await recorder.dispose()).unwrap();
      throw created.error;
    }
    const { renderer } = created.value;
    const world = new World();
    const assets = testAssets(world);
    const sphereMesh = assets.create(createSphereGeometry(0.6, 32, 16).unwrap()).unwrap();
    const smoothMetal = assets
      .create(
        Materials.standard({ baseColor: [0.95, 0.95, 0.95, 1], metallic: 1, roughness: 0.05 }),
      )
      .unwrap();
    const roughMetal = assets
      .create(
        Materials.standard({ baseColor: [0.95, 0.95, 0.95, 1], metallic: 1, roughness: 0.78 }),
      )
      .unwrap();

    world
      .spawn(
        { component: Transform, data: { pos: [-0.85, 1, 0] } },
        { component: MeshFilter, data: { assetHandle: sphereMesh } },
        { component: MeshRenderer, data: { materials: [smoothMetal], lightingChannels: 1 } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0.85, 1, 0] } },
        { component: MeshFilter, data: { assetHandle: sphereMesh } },
        { component: MeshRenderer, data: { materials: [roughMetal], lightingChannels: 1 } },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 1, 2.8] } },
        {
          component: Camera,
          data: {
            aspect: width / height,
            fov: 0.75,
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
    const atmosphere = world
      .spawn({ component: Atmosphere, data: { aerialPerspectiveDistanceScale: 0 } })
      .unwrap();
    const skylight = world.spawn({ component: Skylight, data: { intensity: 1 } }).unwrap();

    const lease = renderer.attach(world).unwrap();
    try {
      const draw = async () => {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        return drawReadyFrame(renderer, { source: lease });
      };

      async function captureIrradiance() {
        const pending = recorder.captureFrame();
        (await recorder.frameBoundary()).unwrap();
        await draw();
        (await recorder.frameBoundary()).unwrap();
        const tape = compactTape((await pending).unwrap());
        const decoded = decodeTape(tape.bytes).unwrap();
        const model = buildFrameModel(decoded);
        const cubeTex = decoded.bootstrap.find(
          (r) =>
            r.create.kind === 'createTexture' &&
            String((r.create.desc as { label?: string }).label ?? '').includes('ibl-cube'),
        );
        if (!cubeTex) throw new Error('Missing captured IBL cube');
        const lastWork = model.works.length - 1;
        const replay = (await openReplayOnGpu(decoded, navigator.gpu)).unwrap();
        try {
          const readPixel = async (face: number, mipLevel: number) => {
            const read = (
              await replay.replay.readResourceAtWork(cubeTex.handleId, lastWork, {
                mipLevel,
                arrayLayer: face,
              })
            ).unwrap();
            const px = decodeRgba16f(read.bytes, 1, 1, 8);
            return [px[0] ?? 0, px[1] ?? 0, px[2] ?? 0] as const;
          };
          // Mip zero is the actual source; the last mip is the L2 projection of E(N)/pi.
          return {
            ground: await readPixel(3, 0),
            up: await readPixel(2, 7),
            side: await readPixel(0, 7),
            down: await readPixel(3, 7),
          };
        } finally {
          await replay.dispose();
        }
      }

      // USkyLightComponent defaults to a solid black lower hemisphere. L2
      // truncation can have nonzero side lobes, so check black before projection.
      const defaultSky = await captureIrradiance();
      expect(defaultSky.ground).toEqual([0, 0, 0]);
      expect(defaultSky.up[2]).toBeGreaterThan(0.15);
      expect(defaultSky.side[2]).toBeGreaterThan(defaultSky.up[2] * 0.35);
      // Evaluate roughness under the unmodified default black ground.
      for (let f = 0; f < 6; f++) await draw();
      const cap = await captureForwardGtaoLinearHdr(renderer, draw);
      const rgb = decodeRgba16f(cap.bytes, cap.width, cap.height, cap.bytesPerRow);
      expect(Array.from(rgb).every(Number.isFinite)).toBe(true);

      // Left sphere (smooth r=0.05) vs Right sphere (rough r=0.78):
      // GGX prefilter blurs sky + ground across the horizon on rough metal, lowering top/bottom contrast.
      const smoothTop = samplePatch(rgb, width, 54, 42, 2);
      const smoothBot = samplePatch(rgb, width, 54, 86, 2);
      const roughTop = samplePatch(rgb, width, 138, 42, 2);
      const roughBot = samplePatch(rgb, width, 138, 86, 2);

      const smoothContrast = smoothTop[2] / Math.max(smoothBot[2], 1e-4);
      const roughContrast = roughTop[2] / Math.max(roughBot[2], 1e-4);
      if (process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1') {
        process.stdout.write(
          `sky-sphere-readback ${JSON.stringify({ smoothTop, smoothBot, roughTop, roughBot, smoothContrast, roughContrast })}\n`,
        );
      }
      expect(smoothTop[2]).toBeGreaterThan(0.1);
      expect(roughBot[2]).toBeGreaterThan(0.05);
      expect(smoothContrast).toBeGreaterThan(1.8);
      expect(roughContrast).toBeLessThan(smoothContrast * 0.85);

      // A diffuse horizontal receiver on channel 1 sees no direct channel-2 sun.
      // Its outgoing radiance is albedo times the captured upper E(+Y)/pi.
      const { groundAlbedo } = world.get(atmosphere, Atmosphere).unwrap();
      const lowerHemisphereColor = defaultSky.up.map(
        (radiance, i) => radiance * (groundAlbedo[i] ?? 0),
      );
      world.set(skylight, Skylight, { lowerHemisphereColor }).unwrap();
      const reflectedSky = await captureIrradiance();
      for (const [i, radiance] of lowerHemisphereColor.entries()) {
        expect(reflectedSky.ground[i]).toBeCloseTo(radiance, 3);
      }
      const { up: irrPlusY, side: irrPlusX, down: irrMinusY } = reflectedSky;
      if (process.env.FORGEAX_CLOUD_REQUIRE_HARDWARE === '1') {
        process.stdout.write(
          `sky-irradiance-readback ${JSON.stringify({ defaultSky, lowerHemisphereColor, reflectedSky })}\n`,
        );
      }
      expect(irrPlusY[2]).toBeGreaterThan(0.15);
      expect(irrPlusX[2]).toBeGreaterThan(irrPlusY[2] * 0.35);
      expect(irrMinusY[2]).toBeGreaterThan(0.01);
      expect(irrPlusY[2]).toBeGreaterThan(irrMinusY[2]);
    } finally {
      lease.dispose();
      expect((await renderer.dispose()).ok).toBe(true);
      (await recorder.dispose()).unwrap();
      target.destroy();
    }
  });
});
