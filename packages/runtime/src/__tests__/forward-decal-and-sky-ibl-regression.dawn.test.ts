import { mkdirSync, writeFileSync } from 'node:fs';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  AmbientOcclusion,
  Atmosphere,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  ProjectedDecal,
  type Renderer,
  Skylight,
} from '@forgeax/engine-render';
import { propagateTransforms, setTransformLookAt, Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { PNG } from 'pngjs';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

function encodeRgbaPng(rgba: Uint8Array, width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  return PNG.sync.write(png);
}

function hdrToSrgbRgba(
  bytes: Uint8Array,
  width: number,
  height: number,
  bytesPerRow: number,
): {
  linear: Float32Array;
  rgba: Uint8Array;
} {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const linear = new Float32Array(width * height * 4);
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      for (let c = 0; c < 4; c++) {
        const val = halfFloat.f16ToF32(view.getUint16(y * bytesPerRow + (x * 4 + c) * 2, true));
        linear[dst + c] = val;
        if (c === 3) {
          rgba[dst + 3] = 255;
        } else {
          const clamped = Math.max(0, Math.min(1, val / (1 + Math.max(0, val))));
          const srgb =
            clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
          rgba[dst + c] = Math.round(srgb * 255);
        }
      }
    }
  }
  return { linear, rgba };
}

function sampleRegionMean(
  rgba: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): [number, number, number] {
  let r = 0;
  let g = 0;
  let b = 0;
  let count = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const idx = (y * width + x) * 4;
      r += (rgba[idx] ?? 0) / 255;
      g += (rgba[idx + 1] ?? 0) / 255;
      b += (rgba[idx + 2] ?? 0) / 255;
      count += 1;
    }
  }
  return [r / count, g / count, b / count];
}

async function renderAndObserveHdr(
  renderer: Renderer,
  world: World,
  lease: ReturnType<Renderer['attach']> extends { ok: true; value: infer L } ? L : never,
  width: number,
  height: number,
  warmupFrames = 4,
) {
  for (let i = 0; i < warmupFrames; i++) {
    world.update(1 / 60).unwrap();
    propagateTransforms(world).unwrap();
    await drawReadyFrame(renderer, { source: lease });
  }
  world.update(1 / 60).unwrap();
  propagateTransforms(world).unwrap();
  const receipt = await drawReadyFrame(renderer, { source: lease }, ['linear-hdr']);
  const observed = await renderer.observe(receipt, { include: ['linear-hdr'] });
  if (!observed.ok) throw observed.error;
  const hdr = observed.value.observations?.find((o) => o.domain === 'linear-hdr');
  if (!hdr) throw new Error('missing linear-hdr observation');
  return hdrToSrgbRgba(hdr.bytes, width, height, hdr.metadata.bytesPerRow);
}

it('renders Forward ProjectedDecals with DirectionalLight shadow (both automatic Route B and explicit screen Route A fallback)', {
  timeout: 180_000,
}, async () => {
  const size = 128;
  const target = offscreenCanvas(size);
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
  if (!created.ok) {
    target.destroy();
    (await recorder.dispose()).unwrap();
    throw created.error;
  }

  const { renderer } = created.value;
  const evidenceDir = process.env.FORGEAX_1222_EVIDENCE_DIR;
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });

  const world = new World();
  const assets = testAssets(world);
  const leaseRes = renderer.attach(world);
  if (!leaseRes.ok) throw leaseRes.error;
  const lease = leaseRes.value;

  try {
    const wallMesh = assets.create(createBoxGeometry(4, 4, 0.4).unwrap()).unwrap();
    const wallMat = assets
      .create(
        Materials.standard({
          baseColor: [0.65, 0.65, 0.65, 1],
          metallic: 0,
          roughness: 0.7,
        }),
      )
      .unwrap();

    const decalTexBytes = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < 16; i++) {
      decalTexBytes[i * 4] = 245;
      decalTexBytes[i * 4 + 1] = 25;
      decalTexBytes[i * 4 + 2] = 210;
      decalTexBytes[i * 4 + 3] = 255;
    }
    const decalTex = assets
      .create({
        kind: 'texture',
        shape: { viewDimension: '2d', extent: { width: 4, height: 4 } },
        format: 'rgba8unorm-srgb',
        colorSpace: 'srgb',
        mips: { kind: 'none' },
        data: decalTexBytes,
      })
      .unwrap();
    const decalMat = assets
      .create(
        Materials.decal({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: decalTex,
          roughness: 0.4,
        }),
      )
      .unwrap();

    const cam = world
      .spawn(
        {
          component: Camera,
          data: {
            aspect: 1,
            fov: Math.PI / 3,
            near: 0.1,
            far: 40,
            antialias: 0,
            bloom: 0,
            clearColor: [0.05, 0.05, 0.08, 1],
            tonemap: 0,
            exposure: 1,
          },
        },
        { component: Transform, data: { pos: [0, 0, 3.2] } },
      )
      .unwrap();
    setTransformLookAt(world, cam, [0, 0, 3.2], [0, 0, 0]);

    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.3, -0.4, -0.85],
          intensity: 3.2,
          color: [1, 1, 1],
          castShadow: true,
        },
      })
      .unwrap();

    world
      .spawn({ component: Skylight, data: { intensity: 0.4, color: [0.8, 0.85, 0.9] } })
      .unwrap();
    world.spawn({ component: AmbientOcclusion, data: { enabled: true, intensity: 1 } }).unwrap();

    world
      .spawn(
        { component: MeshFilter, data: { assetHandle: wallMesh } },
        { component: MeshRenderer, data: { materials: [wallMat] } },
        { component: Transform, data: { pos: [0, 0, 0] } },
      )
      .unwrap();

    const decalEntity = world
      .spawn(
        {
          component: ProjectedDecal,
          data: {
            material: decalMat,
            opacity: 0.95,
            colorOpacity: 1,
            normalOpacity: 0,
            roughnessOpacity: 0,
          },
        },
        { component: Transform, data: { pos: [0, 0, 0.2], scale: [1.4, 1.4, 1.2] } },
      )
      .unwrap();

    // 1. Default Forward profile (auto Route B pre-lighting decals with directional shadow + AO)
    renderer
      .setProfile({
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        forwardPrepass: true,
        ambientOcclusion: { enabled: true },
      })
      .unwrap();
    const autoOn = await renderAndObserveHdr(renderer, world, lease, size, size);
    if (evidenceDir) {
      writeFileSync(`${evidenceDir}/decal-auto-on.png`, encodeRgbaPng(autoOn.rgba, size, size));
    }
    const [onR, onG, onB] = sampleRegionMean(autoOn.rgba, size, 52, 52, 76, 76);
    expect(onR - onG).toBeGreaterThan(0.2);
    expect(onB - onG).toBeGreaterThan(0.15);

    // Toggle colorOpacity off -> decal tint disappears
    world.set(decalEntity, ProjectedDecal, { colorOpacity: 0 }).unwrap();
    const autoOff = await renderAndObserveHdr(renderer, world, lease, size, size);
    if (evidenceDir) {
      writeFileSync(`${evidenceDir}/decal-auto-off.png`, encodeRgbaPng(autoOff.rgba, size, size));
    }
    const [offR, offG, offB] = sampleRegionMean(autoOff.rgba, size, 52, 52, 76, 76);
    expect(Math.abs(offR - offG)).toBeLessThan(0.08);
    expect(Math.abs(offB - offG)).toBeLessThan(0.08);

    // 2. Explicit Route A ('screen') -> post-opaque HDR fallback still renders decal
    world.set(decalEntity, ProjectedDecal, { colorOpacity: 1 }).unwrap();
    renderer
      .setProfile({
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        forwardPrepass: true,
        forwardDirectionalShadowReceiver: 'screen',
        ambientOcclusion: { enabled: true },
      })
      .unwrap();
    const screenOn = await renderAndObserveHdr(renderer, world, lease, size, size);
    if (evidenceDir) {
      writeFileSync(
        `${evidenceDir}/decal-screen-fallback.png`,
        encodeRgbaPng(screenOn.rgba, size, size),
      );
    }
    const [sR, sG, sB] = sampleRegionMean(screenOn.rgba, size, 52, 52, 76, 76);
    expect(sR - sG).toBeGreaterThan(0.2);
    expect(sB - sG).toBeGreaterThan(0.15);
  } finally {
    lease.dispose();
    assets.dispose();
    expect((await renderer.dispose()).ok).toBe(true);
    (await recorder.dispose()).unwrap();
    target.destroy();
  }
});

it('renders smooth sky cubemap IBL across cube-face seams on Forward metallic floor with Atmosphere, Skylight, DirectionalLight shadow, and AO', {
  timeout: 180_000,
}, async () => {
  const size = 160;
  const target = offscreenCanvas(size);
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
  if (!created.ok) {
    target.destroy();
    (await recorder.dispose()).unwrap();
    throw created.error;
  }

  const { renderer } = created.value;
  const evidenceDir = process.env.FORGEAX_1222_EVIDENCE_DIR;
  if (evidenceDir) mkdirSync(evidenceDir, { recursive: true });

  const world = new World();
  const assets = testAssets(world);
  const leaseRes = renderer.attach(world);
  if (!leaseRes.ok) throw leaseRes.error;
  const lease = leaseRes.value;

  try {
    const floorMesh = assets.create(createBoxGeometry(40, 0.2, 40).unwrap()).unwrap();
    const floorMat = assets
      .create(
        Materials.standard({
          baseColor: [0.55, 0.57, 0.6, 1],
          metallic: 0.85,
          roughness: 0.28,
        }),
      )
      .unwrap();

    // Camera positioned to view the floor diagonally across the |r_dir.x| == |r_dir.z| cubemap face seam.
    const cam = world
      .spawn(
        {
          component: Camera,
          data: {
            aspect: 1,
            fov: Math.PI / 3,
            near: 0.1,
            far: 80,
            antialias: 0,
            bloom: 0,
            tonemap: 0,
            exposure: 1,
          },
        },
        { component: Transform, data: { pos: [-3.5, 1.65, 5.5] } },
      )
      .unwrap();
    setTransformLookAt(world, cam, [-3.5, 1.65, 5.5], [1.2, 0.1, -2.0]);

    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.45, -0.75, -0.45],
          intensity: 3.5,
          color: [1, 0.96, 0.9],
          castShadow: true,
        },
      })
      .unwrap();

    world.spawn({ component: Atmosphere }, { component: Transform }).unwrap();
    world
      .spawn({ component: Skylight, data: { intensity: 1.0 } }, { component: Transform })
      .unwrap();
    world.spawn({ component: AmbientOcclusion, data: { enabled: true, intensity: 1.0 } }).unwrap();

    world
      .spawn(
        { component: MeshFilter, data: { assetHandle: floorMesh } },
        { component: MeshRenderer, data: { materials: [floorMat] } },
        { component: Transform, data: { pos: [0, -0.1, 0] } },
      )
      .unwrap();

    renderer
      .setProfile({
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'forward',
        forwardPrepass: true,
        ambientOcclusion: { enabled: true },
      })
      .unwrap();

    const frame = await renderAndObserveHdr(renderer, world, lease, size, size, 6);
    const { rgba } = frame;

    if (evidenceDir) {
      writeFileSync(`${evidenceDir}/sky-ibl-floor-fixed.png`, encodeRgbaPng(rgba, size, size));
    }

    // Check horizontal scanlines across the lower half (the metallic floor):
    // Before the fix, slicing cubemap face 0 into samplePmrem caused a sharp >0.35 luminance cliff
    // across |r_dir.x| == |r_dir.z|. After the fix, reflection across the floor must be smooth.
    let maxStep = 0;
    let minLuma = 1;
    let maxLuma = 0;
    for (const y of [104, 120, 136]) {
      let prev = -1;
      for (let x = 16; x < size - 16; x++) {
        const idx = (y * size + x) * 4;
        const luma =
          0.2126 * ((rgba[idx] ?? 0) / 255) +
          0.7152 * ((rgba[idx + 1] ?? 0) / 255) +
          0.0722 * ((rgba[idx + 2] ?? 0) / 255);
        if (luma < minLuma) minLuma = luma;
        if (luma > maxLuma) maxLuma = luma;
        if (prev >= 0) {
          const step = Math.abs(luma - prev);
          if (step > maxStep) maxStep = step;
        }
        prev = luma;
      }
    }
    expect(minLuma).toBeGreaterThan(0.15);
    expect(maxStep).toBeLessThan(0.06);
    expect(maxLuma - minLuma).toBeLessThan(0.25);
  } finally {
    lease.dispose();
    assets.dispose();
    expect((await renderer.dispose()).ok).toBe(true);
    (await recorder.dispose()).unwrap();
    target.destroy();
  }
});
