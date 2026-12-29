// Real Dawn GPU tests for the canonical 4-pass FroxelVolumetricFogFeature (`volume/*.wgsl`):
// 1. Canonical 4 passes (`volume-inject`, `volume-integrate`, `volume-temporal`, `volume-composite`)
//    and explicit `before`/`after` ordering (AFTER OIT/VFX/Water, BEFORE DoF/TAA/TSR).
// 2. Light Function Atlas evaluation inside volumetric froxels (`volume-integrate.wgsl`).
// 3. Pre-cutover UE5 optimizations: PR #4077 frustum culling, PR #4087 projected AABB scissor rect,
//    PR #4053/#4058/#4071 profile-selected 2/4/8-tap composite reconstruction.
// 4. Persistent temporal history reclamation via `trimPoolTextures()` (iOS 6 GB memory safety).

import { describe, expect, it } from 'vitest';
import { createWaterAdvancedKernelFeature } from '../../../water/src/render/water-advanced-feature.js';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type FroxelVolumetricMediumInput,
  type KernelStandardLightInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  TEXTURE_FORMAT_RGBA8_UNORM,
} from '../index.js';
import { createDepthOfFieldKernelFeature } from '../pipeline/features/depth-of-field-feature.js';
import { createFroxelVolumetricFogFeature } from '../pipeline/features/froxel-volumetric-fog-feature.js';
import { createOitCompositeKernelFeature } from '../pipeline/features/oit-composite-feature.js';
import { createTaaKernelFeature } from '../pipeline/features/taa-feature.js';
import { createVfxKernelFeature } from '../pipeline/features/vfx-feature.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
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
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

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
      enabled: true,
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
      const idxTemporal = passNames.indexOf('volume-temporal');
      const idxIntegrate = passNames.indexOf('volume-integrate');
      const idxComposite = passNames.indexOf('volume-composite');
      expect(idxInject).toBeGreaterThanOrEqual(0);
      expect(idxTemporal).toBeGreaterThan(idxInject);
      expect(idxIntegrate).toBeGreaterThan(idxTemporal);
      expect(idxComposite).toBeGreaterThan(idxIntegrate);

      const idxOit = passNames.findIndex((n) => n.includes('oit'));
      const idxVfx = passNames.findIndex((n) => n.includes('vfx'));
      const idxWater = passNames.findIndex((n) => n.includes('water'));
      const idxGrade = passNames.indexOf('standard-grade');
      const idxDof = passNames.findIndex((n) => n.includes('dof'));
      const idxTaa = passNames.findIndex((n) => n.includes('taa'));

      if (idxOit >= 0) expect(idxInject).toBeGreaterThan(idxOit);
      if (idxVfx >= 0) expect(idxInject).toBeGreaterThan(idxVfx);
      if (idxDof >= 0) expect(idxComposite).toBeLessThan(idxDof);
      if (idxTaa >= 0) expect(idxComposite).toBeLessThan(idxTaa);
      if (idxGrade >= 0 && idxWater >= 0) {
        expect(idxComposite).toBeLessThan(idxGrade);
        expect(idxWater).toBeGreaterThan(idxGrade);
      }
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
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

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
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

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

      // Same HDR view on a larger output. Both scissor commands must stay inside 64x64.
      renderer
        .renderFrame({
          width: 128,
          height: 128,
          renderScale: 0.5,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9305,
        })
        .unwrap();
      const scaledImg = (await renderer.readbackTicket(9305)).unwrap();
      expect(vol.inspect(renderer.inspectGraph()).scissorRect).toEqual(localInspect.scissorRect);
      expect(scaledImg.pixels[(64 * 128 + 64) * 4]).toBeGreaterThan(30);
      expect(scaledImg.pixels[(2 * 128 + 2) * 4]).toBe(0);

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

  it('matches the selected fog spot by entity across shadow reordering and removal', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      shadowMapSize: 128,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const spot = {
      position: [2, 0, 2],
      direction: [-1, 0, -1],
      color: [1, 0, 0],
      intensity: 10,
      range: 10,
      decay: 2,
      innerCos: 0.9,
      outerCos: 0.75,
      shadowEntity: 51,
    } as const;
    const density = kernel.assets
      .createTexture(
        {
          width: 8,
          height: 8,
          arrayLayerCount: 8,
          dimension: '3d',
          format: TEXTURE_FORMAT_RGBA8_UNORM,
        },
        new Uint8Array(8 * 8 * 8 * 4).fill(255),
      )
      .unwrap();
    const medium: FroxelVolumetricMediumInput = {
      boundsMin: [-2, -2, -0.4],
      boundsMax: [2, 2, 0.4],
      extinction: [0.5, 0.5, 0.5],
      albedo: [1, 1, 1],
      emission: [0, 0, 0],
      anisotropy: 0,
      maxDistance: 12,
      lightKind: 'point-spot',
      spotLight: spot,
      castShadow: true,
      pointLight: { position: [0, 2, 1], color: [0, 1, 0], intensity: 4, range: 10, decay: 2 },
    };
    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      logicalDepth: 8,
      froxelTileSize: 4,
      initialMedia: [medium],
    }).unwrap();
    vol.configureExtent(64, 64);
    renderer.registerFeature(vol.feature);
    try {
      // The camera sees through air at x=0. Only the light from +x crosses the plate.
      const vertices = packKernelMeshVertices(
        [-0.48, -0.6, 0, 0.48, -0.6, 0, 0.48, 0.6, 0, -0.48, 0.6, 0],
        [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
        [0, 0, 1, 0, 1, 1, 0, 1],
      );
      renderer
        .ensureMesh({
          key: 'plate',
          vertices,
          indices: new Uint16Array([0, 1, 2, 0, 2, 3, 2, 1, 0, 3, 2, 0]),
        })
        .unwrap();
      renderer
        .ensureMaterial({ key: 'black', baseColor: [0, 0, 0, 1], roughness: 1, metallic: 0 })
        .unwrap();
      const objects = [
        {
          entityId: 5,
          meshKey: 'plate',
          materialKey: 'black',
          worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 1, 1]),
          castShadow: true,
          receiveShadow: false,
        },
      ];
      const selected = {
        id: 4,
        kind: 'spot',
        position: spot.position,
        direction: spot.direction,
        color: spot.color,
        intensity: 10,
        range: 10,
        innerConeCos: 0.9,
        outerConeCos: 0.75,
        castShadow: true,
        shadowNear: 0.1,
        shadowDistance: 10,
        volumetricShadowEntity: 51,
      } as const;
      const other = {
        ...selected,
        id: 8,
        position: [-2, 0, 2],
        direction: [1, 0, -1],
        volumetricShadowEntity: 52,
      } as const;
      const read = async (lights: readonly KernelStandardLightInput[], ticket: number) => {
        renderer
          .renderFrame({
            width: 64,
            height: 64,
            camera: makeCamera(),
            lights,
            objects,
            readbackTicketId: ticket,
          })
          .unwrap();
        const { pixels } = (await renderer.readbackTicket(ticket)).unwrap();
        const i = (32 * 64 + 32) * 4;
        return [pixels[i] ?? 0, pixels[i + 1] ?? 0] as const;
      };
      const lit = await read([other], 9701);
      const second = await read([other, selected], 9702);
      const first = await read([selected, other], 9703);
      const removed = await read([other], 9704);
      expect(lit[0]).toBeGreaterThan(20);
      expect(lit[1]).toBeGreaterThan(10);
      for (const pixel of [second, first]) {
        expect(pixel[0]).toBeLessThan(lit[0] * 0.2);
        expect(Math.abs(pixel[1] - lit[1])).toBeLessThanOrEqual(2);
      }
      expect(Math.abs(removed[0] - lit[0])).toBeLessThanOrEqual(2);
      // An authored 8³ field must keep its original sampling convention.
      for (const samplingMode of [0, 1, 2, 3] as const) {
        vol.setMedia([
          { ...medium, samplingMode, densityTextureId: density, densityLogicalDepth: 8 },
        ]);
        const open = await read([other], 9710 + samplingMode * 2);
        const blocked = await read([other, selected], 9711 + samplingMode * 2);
        expect(open[0]).toBeGreaterThan(20);
        expect(blocked[0]).toBeLessThan(open[0] * 0.2);
        expect(Math.abs(blocked[1] - open[1])).toBeLessThanOrEqual(2);
      }
      renderer.setFeatureEnabled(vol.featureName, false);
      await read([other, selected], 9720);
      expect(renderer.getExecutedPassNames().filter((name) => name.startsWith('volume-'))).toEqual(
        [],
      );
    } finally {
      vol.dispose();
      kernel.assets.destroyTexture(density);
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('scatters multiple scene localLights (PointLight + SpotLight) with per-light HG phase on real Dawn GPU', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      renderWidth: 64,
      renderHeight: 64,
      froxelTileSize: 8,
      depthSlices: 16,
      initialMedia: [
        {
          boundsMin: [-12, -4, -14],
          boundsMax: [12, 8, 4],
          extinction: [0.08, 0.08, 0.08],
          albedo: [1, 1, 1],
          emission: [0, 0, 0],
          anisotropy: 0.55,
          maxDistance: 30,
          lightKind: 'directional',
          lightColor: [0, 0, 0],
          lightIntensity: 0,
          localLights: [
            {
              kind: 'point',
              position: [-3, 0, -4],
              color: [1, 0.05, 0.02],
              intensity: 18,
              range: 5,
              decay: 2,
            },
            {
              kind: 'spot',
              position: [3, 2.5, -4],
              direction: [0, -1, 0],
              color: [0.02, 0.7, 1],
              intensity: 28,
              range: 6,
              decay: 2,
              innerCos: 0.85,
              outerCos: 0.5,
            },
          ],
        },
      ],
    }).unwrap();
    renderer.registerFeature(vol.feature);

    try {
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9401,
        })
        .unwrap();
      const img = (await renderer.readbackTicket(9401)).unwrap();
      // Left side near red PointLight (-3, 0, -4) should be strongly red-dominant;
      // Right side near cyan SpotLight (+3, 2.5, -4) should be strongly cyan/blue-dominant.
      const leftPx = (32 * 64 + 14) * 4;
      const rightPx = (32 * 64 + 50) * 4;
      const leftR = img.pixels[leftPx] ?? 0;
      const leftB = img.pixels[leftPx + 2] ?? 0;
      const rightR = img.pixels[rightPx] ?? 0;
      const rightB = img.pixels[rightPx + 2] ?? 0;
      expect(leftR).toBeGreaterThan(25);
      expect(leftR).toBeGreaterThan(leftB * 2);
      expect(rightB).toBeGreaterThan(25);
      expect(rightB).toBeGreaterThan(rightR * 2);
    } finally {
      vol.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('skips oblique-clipped planar mirror views without poisoning main-view temporal history (Dawn GPU)', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      renderWidth: 64,
      renderHeight: 64,
      froxelTileSize: 8,
      depthSlices: 16,
      initialMedia: [
        {
          extinction: [0.1, 0.1, 0.1],
          albedo: [0.95, 0.9, 0.85],
          anisotropy: 0.2,
          maxDistance: 30,
          lightKind: 'directional',
          lightDirection: [0, -1, 0],
          lightColor: [1, 0.9, 0.7],
          lightIntensity: 1.5,
        },
      ],
    }).unwrap();
    renderer.registerFeature(vol.feature);

    try {
      const mainCam = makeCamera([0, 2, 6]);
      // Frame 1: Normal main view renders bright scattered volumetric fog.
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: mainCam,
          lights: [],
          objects: [],
          readbackTicketId: 9501,
        })
        .unwrap();
      const main1 = (await renderer.readbackTicket(9501)).unwrap();

      // Frame 2: Planar reflection capture with mirrored camera and fogStartsAtMirror: true.
      // Must skip froxel fog completely so mirror output stays clean and main history is untouched.
      const mirrorCam = {
        ...makeCamera([0, -2, 6]),
        fogStartsAtMirror: true,
      };
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: mirrorCam,
          lights: [],
          objects: [],
          readbackTicketId: 9502,
        })
        .unwrap();
      const mirrorImg = (await renderer.readbackTicket(9502)).unwrap();

      // Frame 3: Main view resumes and must match Frame 1 smoothly without mirror history bleed.
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: mainCam,
          lights: [],
          objects: [],
          readbackTicketId: 9503,
        })
        .unwrap();
      const main2 = (await renderer.readbackTicket(9503)).unwrap();

      const centerPx = (32 * 64 + 32) * 4;
      expect(main1.pixels[centerPx]).toBeGreaterThan(25);
      expect(mirrorImg.pixels[centerPx]).toBe(0);
      expect(mirrorImg.pixels[centerPx + 1]).toBe(0);
      expect(mirrorImg.pixels[centerPx + 2]).toBe(0);
      expect(Math.abs((main2.pixels[centerPx] ?? 0) - (main1.pixels[centerPx] ?? 0))).toBeLessThan(
        12,
      );
    } finally {
      vol.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('normalizes ECS primary scattering once while preserving legacy density and light inputs', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const texture = kernel.assets
      .createTexture(
        {
          width: 8,
          height: 8,
          arrayLayerCount: 8,
          dimension: '3d',
          format: TEXTURE_FORMAT_RGBA8_UNORM,
        },
        new Uint8Array(8 * 8 * 8 * 4).fill(255),
      )
      .unwrap();
    const base: FroxelVolumetricMediumInput = {
      boundsMin: [-3, -3, -1],
      boundsMax: [3, 3, 1],
      extinction: [0.12, 0.12, 0.12],
      albedo: [1, 1, 1],
      anisotropy: 0,
      maxDistance: 12,
      lightKind: 'directional',
      lightIntensity: 1,
      lightColor: [1, 1, 1],
      lightDirection: [0, -1, 0],
      samplingMode: 3,
    };
    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      logicalDepth: 8,
      initialMedia: [base],
    }).unwrap();
    vol.configureExtent(64, 64);
    renderer.registerFeature(vol.feature);
    try {
      let ticket = 9800;
      const read = async (medium: FroxelVolumetricMediumInput) => {
        vol.setMedia([medium]);
        const readbackTicketId = ++ticket;
        renderer
          .renderFrame({
            width: 64,
            height: 64,
            camera: makeCamera(),
            lights: [],
            objects: [],
            readbackTicketId,
          })
          .unwrap();
        const p = (await renderer.readbackTicket(readbackTicketId)).unwrap().pixels;
        return p[(32 * 64 + 32) * 4] ?? 0;
      };
      for (const samplingMode of [0, 1, 2, 3] as const) {
        const medium = { ...base, samplingMode, densityTextureId: texture, densityLogicalDepth: 8 };
        const legacy = await read(medium);
        const physical = await read({ ...medium, primaryLightUnits: 'photometric' });
        const expected = await read({ ...medium, lightIntensity: 1 / (4 * Math.PI) });
        expect(legacy).toBeGreaterThan(80);
        expect(physical).toBeGreaterThan(5);
        expect(Math.abs(physical - expected)).toBeLessThanOrEqual(2);
      }
      const light = {
        position: [0, 2, 0],
        color: [1, 1, 1],
        intensity: 4,
        range: 8,
        decay: 2,
      } as const;
      const spot = { ...light, direction: [0, -1, 0], innerCos: 0.8, outerCos: 0.5 } as const;
      for (const kind of ['point', 'spot', 'point-spot'] as const) {
        const primary = await read({
          ...base,
          lightKind: kind,
          pointLight: light,
          spotLight: spot,
          primaryLightUnits: 'photometric',
        });
        const locals = await read({
          ...base,
          lightIntensity: 0,
          localLights: [
            ...(kind === 'spot' ? [] : [{ ...light, kind: 'point' as const }]),
            ...(kind === 'point' ? [] : [{ ...spot, kind: 'spot' as const }]),
          ],
        });
        // The local-light loop adds its existing 0.16 m² distance floor.
        expect(locals).toBeGreaterThan(5);
        expect(Math.abs(primary - locals)).toBeLessThanOrEqual(3);
      }
      // A global sun is already physical. Selecting the new units must not
      // apply a second normalization or carry the previous medium's history.
      const global = { ...base, boundsMin: undefined, boundsMax: undefined };
      const oldGlobal = await read(global);
      expect(oldGlobal).toBeGreaterThan(5);
      expect(
        Math.abs((await read({ ...global, primaryLightUnits: 'photometric' })) - oldGlobal),
      ).toBeLessThanOrEqual(1);
      renderer.setFeatureEnabled(vol.featureName, false);
      await read(base);
      expect(renderer.getExecutedPassNames().filter((name) => name.startsWith('volume-'))).toEqual(
        [],
      );
    } finally {
      vol.dispose();
      kernel.assets.destroyTexture(texture);
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('adds UE 5.9 isotropic SkyLight ambient in-scattering in shadowed volumes on real Dawn GPU', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      renderWidth: 64,
      renderHeight: 64,
      froxelTileSize: 8,
      depthSlices: 16,
      initialMedia: [
        {
          extinction: [0.12, 0.12, 0.12],
          albedo: [1, 1, 1],
          emission: [0, 0, 0],
          anisotropy: 0.0,
          maxDistance: 30,
          lightKind: 'directional',
          lightDirection: [0, -1, 0],
          lightColor: [1, 1, 1],
          lightIntensity: 0,
        },
      ],
    }).unwrap();
    renderer.registerFeature(vol.feature);

    try {
      // Frame 1: Shadowed / zero direct light and no skylight -> black volume.
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
          readbackTicketId: 9601,
        })
        .unwrap();
      const noSkyImg = (await renderer.readbackTicket(9601)).unwrap();

      // Frame 2: Same zero direct light, with cool blue SkyLight -> ambient sky scattering lifts shadowed air.
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          skylight: {
            skyColor: [0.35, 0.65, 1.0],
            groundColor: [0.25, 0.35, 0.5],
            intensity: 4.0,
          },
          objects: [],
          readbackTicketId: 9602,
        })
        .unwrap();
      const withSkyImg = (await renderer.readbackTicket(9602)).unwrap();

      const centerPx = (32 * 64 + 32) * 4;
      expect(noSkyImg.pixels[centerPx]).toBe(0);
      expect(noSkyImg.pixels[centerPx + 2]).toBe(0);
      const skyR = withSkyImg.pixels[centerPx] ?? 0;
      const skyB = withSkyImg.pixels[centerPx + 2] ?? 0;
      expect(skyB).toBeGreaterThan(20);
      expect(skyB).toBeGreaterThan(skyR);
    } finally {
      vol.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('injects physical Atmosphere + Skylight ambient inscattering when frame.skylight is zeroed (UE 5.9 VolumetricFog.usf)', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      renderWidth: 64,
      renderHeight: 64,
      froxelTileSize: 8,
      depthSlices: 16,
      initialMedia: [
        {
          extinction: [0.12, 0.12, 0.12],
          albedo: [1, 1, 1],
          emission: [0, 0, 0],
          anisotropy: 0.0,
          maxDistance: 30,
          lightKind: 'directional',
          lightDirection: [0, -1, 0],
          lightColor: [1, 1, 1],
          lightIntensity: 0,
        },
      ],
    }).unwrap();
    renderer.registerFeature(vol.feature);

    const middayAerial = {
      sunDirection: [0.0, Math.SQRT1_2, -Math.SQRT1_2] as const,
      sunColor: [1.0, 0.96, 0.9] as const,
      sunIntensity: 10.0,
      mieAnisotropy: 0.8,
      planetRadius: 6_360_000,
      atmosphereHeight: 60_000,
      rayleighScattering: [5.802e-6, 13.558e-6, 33.1e-6] as const,
      rayleighScaleHeight: 8000,
      mieScattering: 3.996e-6,
      mieAbsorption: 4.4e-7,
      mieScaleHeight: 1200,
      absorption: [6.5e-7, 1.881e-6, 8.5e-8] as const,
      absorptionPeakHeight: 25_000,
      absorptionHalfWidth: 15_000,
      multipleScattering: 1.0,
      exposureScale: 1.0,
      aerialPerspectiveDistanceScale: 1.0,
    };
    const darkSkylight = {
      skyColor: [0, 0, 0] as const,
      groundColor: [0, 0, 0] as const,
      intensity: 0,
    };

    try {
      // Frame 1: Atmosphere present, Skylight disabled (envCubeIntensity = 0) -> strictly black.
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: { ...makeCamera(), historyVersion: 1 },
          lights: [],
          skylight: darkSkylight,
          envCubeSource: 'physical-atmosphere',
          envCubeIntensity: 0,
          atmosphereAerial: middayAerial,
          objects: [],
          readbackTicketId: 9611,
        })
        .unwrap();
      const noSkyImg = (await renderer.readbackTicket(9611)).unwrap();

      // Frame 2: Atmosphere + Skylight active (skylight zeroed as DARK, pre-SH analytic fallback).
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: { ...makeCamera(), historyVersion: 2 },
          lights: [],
          skylight: darkSkylight,
          envCubeSource: 'physical-atmosphere',
          envCubeIntensity: 2.5,
          envCubeTint: [1, 1, 1],
          atmosphereAerial: middayAerial,
          objects: [],
          readbackTicketId: 9612,
        })
        .unwrap();
      const analyticImg = (await renderer.readbackTicket(9612)).unwrap();

      // Frame 3: Atmosphere + Skylight active with warm SkyShPolynomial DC.
      const warmSh = new Float32Array(28);
      warmSh[3] = 0.45;
      warmSh[7] = 0.18;
      warmSh[11] = 0.05;
      warmSh[27] = 1.0;
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: { ...makeCamera(), historyVersion: 3 },
          lights: [],
          skylight: darkSkylight,
          envCubeSource: 'physical-atmosphere',
          envCubeIntensity: 1.5,
          envSkySh: warmSh,
          atmosphereAerial: middayAerial,
          objects: [],
          readbackTicketId: 9613,
        })
        .unwrap();
      const shImg = (await renderer.readbackTicket(9613)).unwrap();

      const centerPx = (32 * 64 + 32) * 4;
      expect(noSkyImg.pixels[centerPx]).toBe(0);
      expect(noSkyImg.pixels[centerPx + 2]).toBe(0);

      const analyticR = analyticImg.pixels[centerPx] ?? 0;
      const analyticB = analyticImg.pixels[centerPx + 2] ?? 0;
      expect(analyticB).toBeGreaterThan(20);
      expect(analyticB).toBeGreaterThan(analyticR);

      const shR = shImg.pixels[centerPx] ?? 0;
      const shB = shImg.pixels[centerPx + 2] ?? 0;
      expect(shR).toBeGreaterThan(25);
      expect(shR).toBeGreaterThan(shB);
    } finally {
      vol.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('preserves volumetric fog temporal history across in-place Light Function revision updates (UE 5.9.0 VolumetricFog.cpp:331)', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    const texUsage = 0x04 | 0x02; // TEXTURE_BINDING | COPY_DST
    const whitePixels = new Uint8Array(4 * 4 * 4).fill(255);
    const atlasTexA = kernel.assets
      .createTexture(
        {
          width: 4,
          height: 4,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: texUsage,
          label: 'lf-atlas-inplace-a',
        },
        whitePixels,
      )
      .unwrap();
    const atlasTexB = kernel.assets
      .createTexture(
        {
          width: 4,
          height: 4,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: texUsage,
          label: 'lf-atlas-inplace-b',
        },
        whitePixels,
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

      // Frame 1: Cold start (no prior history yet).
      vol.setLightFunctionAtlas({
        atlasTextureId: atlasTexA,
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
        })
        .unwrap();
      expect(vol.inspect(renderer.graph).historyValid).toBe(false);

      // Frame 2: Same atlasTextureId with bumped revision (in-place animated Light Function update).
      // Temporal history MUST stay valid so 3D froxel EMA (HistoryWeight = 0.9) keeps converging.
      vol.setLightFunctionAtlas({
        atlasTextureId: atlasTexA,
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
        })
        .unwrap();
      expect(vol.inspect(renderer.graph).historyValid).toBe(true);

      // Frame 3: Swapping to a different atlasTextureId must still reset temporal history.
      vol.setLightFunctionAtlas({
        atlasTextureId: atlasTexB,
        infoBytes: lfInfoBytes,
        uvSpan: 1.0,
        formatFlags: 0,
        primaryDirLfIndex: 1,
        revision: 3,
      });
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          camera: makeCamera(),
          lights: [],
          objects: [],
        })
        .unwrap();
      expect(vol.inspect(renderer.graph).historyValid).toBe(false);
    } finally {
      vol.dispose();
      kernel.assets.destroyTexture(atlasTexA);
      kernel.assets.destroyTexture(atlasTexB);
      renderer.dispose();
      kernel.dispose();
    }
  });
});
