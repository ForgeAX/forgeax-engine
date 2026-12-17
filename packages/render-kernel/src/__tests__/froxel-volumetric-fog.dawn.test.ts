// Real Dawn GPU tests for the canonical 4-pass FroxelVolumetricFogFeature (`volume/*.wgsl`):
// 1. Canonical 4 passes (`volume-inject`, `volume-integrate`, `volume-temporal`, `volume-composite`)
//    and explicit `before`/`after` ordering (AFTER OIT/VFX/Water, BEFORE DoF/TAA/TSR).
// 2. Light Function Atlas evaluation inside volumetric froxels (`volume-integrate.wgsl`).
// 3. Pre-cutover UE5 optimizations: PR #4077 frustum culling, PR #4087 projected AABB scissor rect,
//    PR #4053/#4058/#4071 profile-selected 2/4/8-tap composite reconstruction.
// 4. Persistent temporal history reclamation via `trimPoolTextures()` (iOS 6 GB memory safety).

import { describe, expect, it } from 'vitest';
import {
  createDepthOfFieldKernelFeature,
  createFroxelVolumetricFogFeature,
  createOitCompositeKernelFeature,
  createTaaKernelFeature,
  createVfxKernelFeature,
  createWaterAdvancedKernelFeature,
  type FroxelVolumetricMediumInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  TEXTURE_FORMAT_RGBA8_UNORM,
} from '../index.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

async function createDawnKernel() {
  return createOwnedHeadlessKernel();
}

function makeCamera(pos: readonly [number, number, number] = [0, 0, 6]) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(pos, [0, 0, 0], [0, 1, 0], view);
  kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 60, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return {
    viewProj,
    view,
    proj,
    position: pos,
    near: 0.1,
    far: 60,
    clearColor: [0, 0, 0, 1] as const,
    tonemap: 'none' as const,
    exposure: 1.0,
  };
}

/**
 * Packs a 2-slot LightFunctionAtlasLightInfo SSBO (index 0 = sentinel, index 1 = directional LF).
 * Layout matches `packages/shader/src/lighting-light-function.wgsl` (80 bytes per entry).
 */
function packDirectionalLightFunctionInfoBytes(scaleX = 0.25, scaleY = 0.25): Uint8Array {
  const buf = new ArrayBuffer(2 * 80);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  // Slot 1 at float offset 20:
  const base = 20;
  f32[base + 0] = 0; // fadeDist = 0 (disabled)
  // lightType = 3 (LF_TYPE_DIRECTIONAL), uvMode = 0 (REPEAT), disabledBrightness f16(1.0) = 0x3c00
  u32[base + 1] = 3 | (0 << 8) | (0x3c00 << 16);
  u32[base + 2] = 0; // minU = 0, minV = 0
  f32[base + 3] = 0; // tanOuter = 0 (ortho)
  // worldToLight column-major: scale X/Y so world coords project across atlas UV [0..1]
  f32[base + 4] = scaleX;
  f32[base + 9] = scaleY;
  f32[base + 14] = 1;
  f32[base + 19] = 1;
  return new Uint8Array(buf);
}

describe('FroxelVolumetricFogFeature canonical 4-pass pipeline (Dawn GPU)', () => {
  it('orders volume-{inject,integrate,temporal,composite} AFTER OIT/VFX/Water and BEFORE DoF/TAA', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    // Register in deliberately scrambled order to verify soft `before`/`after` topological ordering.
    const dof = createDepthOfFieldKernelFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
    }).unwrap();
    const taa = createTaaKernelFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
    }).unwrap();
    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      renderWidth: 64,
      renderHeight: 64,
      density: 0.05,
      far: 32,
    }).unwrap();
    const oit = createOitCompositeKernelFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
    }).unwrap();
    const vfx = createVfxKernelFeature(kernel.assets, { maxParticles: 16 }).unwrap();
    const water = createWaterAdvancedKernelFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
    }).unwrap();

    try {
      renderer.registerFeature(dof.feature);
      renderer.registerFeature(taa.feature);
      renderer.registerFeature(vol.feature);
      renderer.registerFeature(oit.feature);
      renderer.registerFeature(vfx.feature);
      renderer.registerFeature(water.feature);

      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9101,
        })
        .unwrap();
      await renderer.readbackTicket(9101);

      const graph = renderer.inspectGraph();
      expect(graph).toBeDefined();
      const passNames = (graph?.passes ?? []).map((p) => p.name);

      const idxInject = passNames.indexOf('volume-inject');
      const idxIntegrate = passNames.indexOf('volume-integrate');
      const idxTemporal = passNames.indexOf('volume-temporal');
      const idxComposite = passNames.indexOf('volume-composite');
      expect(idxInject).toBeGreaterThanOrEqual(0);
      expect(idxIntegrate).toBeGreaterThan(idxInject);
      expect(idxTemporal).toBeGreaterThan(idxIntegrate);
      expect(idxComposite).toBeGreaterThan(idxTemporal);

      const idxOit = passNames.findIndex((n) => n.includes('oit'));
      const idxVfx = passNames.findIndex((n) => n.includes('vfx'));
      const idxWater = passNames.findIndex((n) => n.includes('water'));
      const idxDof = passNames.findIndex((n) => n.includes('dof'));
      const idxTaa = passNames.findIndex((n) => n.includes('taa'));

      if (idxOit >= 0) expect(idxInject).toBeGreaterThan(idxOit);
      if (idxVfx >= 0) expect(idxInject).toBeGreaterThan(idxVfx);
      if (idxWater >= 0) expect(idxInject).toBeGreaterThan(idxWater);
      if (idxDof >= 0) expect(idxComposite).toBeLessThan(idxDof);
      if (idxTaa >= 0) expect(idxComposite).toBeLessThan(idxTaa);
    } finally {
      vol.dispose();
      dof.dispose();
      taa.dispose();
      oit.dispose();
      vfx.dispose();
      water.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('modulates volumetric fog froxel scattering via Light Function Atlas on real Dawn GPU', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    // Create two 4x4 Light Function Atlas textures: white (all 255) vs black/masked (all 0).
    const texUsage = 0x04 | 0x02; // TEXTURE_BINDING | COPY_DST
    const whitePixels = new Uint8Array(4 * 4 * 4).fill(255);
    const blackPixels = new Uint8Array(4 * 4 * 4).fill(0);
    const whiteAtlasTex = kernel.assets
      .createTexture(
        {
          width: 4,
          height: 4,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: texUsage,
          label: 'test.lf-atlas.white',
        },
        whitePixels,
      )
      .unwrap();
    const blackAtlasTex = kernel.assets
      .createTexture(
        {
          width: 4,
          height: 4,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: texUsage,
          label: 'test.lf-atlas.black',
        },
        blackPixels,
      )
      .unwrap();

    const lfInfoBytes = packDirectionalLightFunctionInfoBytes();

    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      renderWidth: 64,
      renderHeight: 64,
      initialMedia: [
        {
          extinction: [0.12, 0.12, 0.12],
          albedo: [0.9, 0.9, 0.9],
          anisotropy: 0.0,
          maxDistance: 30,
          samplingMode: 3,
          lightKind: 'directional',
          lightDirection: [0, -1, 0],
          lightColor: [1, 1, 1],
          lightIntensity: 1.2,
          lightFunctionIndex: 1,
        },
      ],
    }).unwrap();

    try {
      renderer.registerFeature(vol.feature);

      // Frame 1: Bright white Light Function Atlas -> bright scattered fog.
      vol.setLightFunctionAtlas({
        atlasTextureId: whiteAtlasTex,
        infoBytes: lfInfoBytes,
        uvSpan: 1.0,
        formatFlags: 0,
        primaryDirLfIndex: 1,
        revision: 1,
      });
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9201,
        })
        .unwrap();
      const brightImg = (await renderer.readbackTicket(9201)).unwrap();

      // Frame 2: Black/masked Light Function Atlas -> light function zeroes direct scattering!
      vol.setLightFunctionAtlas({
        atlasTextureId: blackAtlasTex,
        infoBytes: lfInfoBytes,
        uvSpan: 1.0,
        formatFlags: 0,
        primaryDirLfIndex: 1,
        revision: 2,
      });
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9202,
        })
        .unwrap();
      const darkImg = (await renderer.readbackTicket(9202)).unwrap();

      const center = (32 * 64 + 32) * 4;
      const brightLuma = (brightImg.pixels[center] ?? 0) + (brightImg.pixels[center + 1] ?? 0);
      const darkLuma = (darkImg.pixels[center] ?? 0) + (darkImg.pixels[center + 1] ?? 0);

      expect(brightLuma).toBeGreaterThan(80);
      expect(darkLuma).toBeLessThan(10);
      expect(brightLuma - darkLuma).toBeGreaterThan(70);
    } finally {
      vol.dispose();
      kernel.assets.destroyTexture(whiteAtlasTex);
      kernel.assets.destroyTexture(blackAtlasTex);
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('honors PR #4077 frustum culling, PR #4087 projected scissor rect, PR #4053 quality profiles, and trimPoolTextures()', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    const smallLocalVolume: FroxelVolumetricMediumInput = {
      boundsMin: [-0.8, -0.8, -0.8],
      boundsMax: [0.8, 0.8, 0.8],
      extinction: [0.6, 0.6, 0.6],
      albedo: [0.95, 0.85, 0.75],
      anisotropy: 0.0,
      maxDistance: 20,
      samplingMode: 3,
      lightKind: 'directional',
      lightDirection: [0, -1, 0],
      lightColor: [1, 1, 1],
      lightIntensity: 1.5,
    };

    const offscreenVolume: FroxelVolumetricMediumInput = {
      ...smallLocalVolume,
      boundsMin: [40, 40, -10],
      boundsMax: [42, 42, -8],
    };

    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      renderWidth: 64,
      renderHeight: 64,
      quality: 'low',
      initialMedia: [smallLocalVolume],
    }).unwrap();

    try {
      renderer.registerFeature(vol.feature);

      // 1. PR #4087 projected scissor + PR #4053 low quality (2 neighbors, tile 8)
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9301,
        })
        .unwrap();
      const localImg = (await renderer.readbackTicket(9301)).unwrap();
      const localInspect = vol.inspect(renderer.inspectGraph());

      expect(localInspect.quality).toBe('low');
      expect(localInspect.compositeNeighbors).toBe(2);
      expect(localInspect.frustumCulled).toBe(false);
      expect(localInspect.scissorRect).toBeDefined();
      const [sx, sy, sw, sh] = localInspect.scissorRect as readonly [
        number,
        number,
        number,
        number,
      ];
      expect(sw).toBeGreaterThan(0);
      expect(sh).toBeGreaterThan(0);
      expect(sw).toBeLessThan(64);
      expect(sh).toBeLessThan(64);
      expect(sx).toBeGreaterThan(0);
      expect(sy).toBeGreaterThan(0);

      // Center inside bounded volume has fog; far corner outside scissor rect remains black (0).
      const centerPx = (32 * 64 + 32) * 4;
      const cornerPx = (2 * 64 + 2) * 4;
      expect(localImg.pixels[centerPx]).toBeGreaterThan(30);
      expect(localImg.pixels[cornerPx]).toBe(0);

      // 2. PR #4077 frustum culling skips passes when all volumes are outside view frustum.
      vol.setMedia([offscreenVolume]);
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9302,
        })
        .unwrap();
      const culledImg = (await renderer.readbackTicket(9302)).unwrap();
      const culledInspect = vol.inspect(renderer.inspectGraph());
      expect(culledInspect.frustumCulled).toBe(true);
      expect(culledImg.pixels[centerPx]).toBe(0);

      // 3. Switch quality profile to 'medium' (4-tap) & restore visible volume + verify trimPoolTextures() safety.
      vol.setMedia([smallLocalVolume]);
      vol.setQuality('medium');
      renderer.setFeatureEnabled(vol.featureName, false);
      renderer.setFeatureEnabled(vol.featureName, true);
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9303,
        })
        .unwrap();
      await renderer.readbackTicket(9303);
      expect(vol.inspect(renderer.inspectGraph()).compositeNeighbors).toBe(4);

      // iOS 6 GB memory trim reclaims persistent froxel temporal history cleanly, and next frame re-acquires it.
      renderer.trimPoolTextures();
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9304,
        })
        .unwrap();
      const postTrimImg = (await renderer.readbackTicket(9304)).unwrap();
      expect(postTrimImg.pixels[centerPx]).toBeGreaterThan(30);
    } finally {
      vol.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
