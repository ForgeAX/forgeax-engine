// Real Dawn GPU end-to-end verification for procedural GPU material atoms:
//   1. `GpuTextures.bakePbr` full height-first procedural PBR DAG (height -> slopeBlur -> heightToNormal ->
//      heightToAo -> normalToCurvature -> colorize MRT -> Toksvig co-mipmaps) + live re-bake.
//   2. GPU Toksvig/LEADR roughness conservation proof (bumpy mip 4 widens roughness monotonically
//      relative to mip 0 while flat control preserves roughness across mip levels).
//   3. Class 1 runtime `surfaceWgsl` built-in `proc*` WGSL atoms (`procFbm3`, `procMacroVariation`,
//      `procWorldWetness`, `procUpwardLayerMask`) across Forward and Deferred paths.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPlaneGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Materials } from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  orthographic,
  perspective,
  Skylight,
  TONEMAP_LINEAR,
} from '../../components/index';
import { GpuTextures } from '../../gpu-textures';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

async function createDawnKernel() {
  const uncapturedErrors: unknown[] = [];
  const { kernel } = await createOwnedHeadlessKernelWithDevice({
    deviceCreated(device) {
      device.addEventListener('uncapturederror', (e) => uncapturedErrors.push(e.error));
    },
  });
  return { kernel, uncapturedErrors };
}

function registerBasicComponents(world: World): void {
  world.components.register(Transform).unwrap();
  world.components.register(Camera).unwrap();
  world.components.register(DirectionalLight).unwrap();
  world.components.register(Skylight).unwrap();
  world.components.register(MeshFilter).unwrap();
  world.components.register(MeshRenderer).unwrap();
}

function regionStats(
  pixels: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
) {
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      r += pixels[i] ?? 0;
      g += pixels[i + 1] ?? 0;
      b += pixels[i + 2] ?? 0;
      n++;
    }
  }
  const meanR = r / Math.max(1, n);
  const meanG = g / Math.max(1, n);
  const meanB = b / Math.max(1, n);
  let varSum = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      const lum =
        0.2126 * (pixels[i] ?? 0) + 0.7152 * (pixels[i + 1] ?? 0) + 0.0722 * (pixels[i + 2] ?? 0);
      const meanLum = 0.2126 * meanR + 0.7152 * meanG + 0.0722 * meanB;
      varSum += (lum - meanLum) * (lum - meanLum);
    }
  }
  return { meanR, meanG, meanB, stdLum: Math.sqrt(varSum / Math.max(1, n)) };
}

describe('GPU procedural material atoms and GpuTextures.bakePbr [dawn]', () => {
  it('bakes height-first procedural PBR maps on GPU and updates live via assets.update', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const size = 96;
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: size,
      height: size,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      registerBasicComponents(world);

      const brick = GpuTextures.bakePbr(assets, {
        size: 256,
        slopeBlur: { intensity: 0.4, mode: 'min', noiseScale: 12, seed: 3, samples: 6 },
        normalStrength: 3.0,
        ao: { radius: 10, strength: 1.3, bias: 0.008 },
        curvature: { radius: 2, strength: 1.5 },
        toksvigMips: true,
        params: { seed: 5, tint: [0.78, 0.14, 0.06] },
        heightWgsl: /* wgsl */ `
          fn fs_height(uv: vec2<f32>) -> vec4<f32> {
            let t = procTileGrid(uv, vec2<f32>(4.0, 6.0), 0.5, vec2<f32>(0.08, 0.10), 0.08, params.seed);
            let grain = procFbm2Tile(uv, vec2<f32>(12.0, 12.0), 3u, params.seed + 3.0);
            let h = mix(0.12 + grain * 0.05, 0.58 + t.tilt * 0.16 + grain * 0.12, t.mask);
            return vec4<f32>(h, t.mask, t.tileId, grain);
          }
        `,
        colorizeWgsl: /* wgsl */ `
          fn fs_pbr(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrOut {
            let brickCol = params.tint * (0.78 + h.z * 0.44);
            let wear = smoothstep(0.55, 0.80, curv) * h.y;
            let albedo = mix(vec3<f32>(0.25, 0.24, 0.22), brickCol + vec3<f32>(wear * 0.08), h.y);
            let rough = mix(0.92, clamp(0.68 - wear * 0.14, 0.35, 0.92), h.y);
            return GpuPbrOut(albedo, ao, rough, 0.0);
          }
        `,
      }).unwrap();

      const quad = assets.create(createPlaneGeometry(2.6, 2.6, 1, 1).unwrap()).unwrap();
      const mat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            ...GpuTextures.pbrBindings(brick),
          }),
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 2.2] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 20 }),
              clearColor: [0.05, 0.05, 0.05, 1],
              tonemap: TONEMAP_LINEAR,
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [-0.35, -0.5, -0.78], color: [1, 0.98, 0.95], intensity: 2.8 },
        })
        .unwrap();
      world
        .spawn({ component: Skylight, data: { color: [0.6, 0.65, 0.72], intensity: 0.45 } })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      propagateTransforms(world);

      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7101 }).unwrap();
      await host.readbackTicket(7101);
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7102 }).unwrap();
      const redShot = (await host.readbackTicket(7102)).unwrap();
      const red = regionStats(redShot.pixels, size, 16, 16, size - 16, size - 16);
      expect(red.meanR).toBeGreaterThan(red.meanB * 1.6);
      expect(red.stdLum).toBeGreaterThan(6);

      // Live re-bake to cool blue tint without recreating materials or textures.
      const gen = assets.read(brick.generator).unwrap();
      assets
        .update(brick.generator, {
          values: { ...gen.values, tint: [0.06, 0.24, 0.82] },
        })
        .unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7103 }).unwrap();
      await host.readbackTicket(7103);
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7104 }).unwrap();
      const blueShot = (await host.readbackTicket(7104)).unwrap();
      const blue = regionStats(blueShot.pixels, size, 16, 16, size - 16, size - 16);
      expect(blue.meanB).toBeGreaterThan(blue.meanR * 1.5);
      expect(uncapturedErrors).toEqual([]);
      brick.dispose();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('conserves sub-texel normal variance across mip levels via GPU Toksvig co-mipmaps', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const size = 64;
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: size,
      height: size,
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      registerBasicComponents(world);

      const makeTestSet = (bumpy: boolean) =>
        GpuTextures.bakePbr(assets, {
          size: 128,
          normalStrength: 6.0,
          ao: false,
          curvature: false,
          toksvigMips: true,
          heightWgsl: bumpy
            ? /* wgsl */ `
                fn fs_height(uv: vec2<f32>) -> vec4<f32> {
                  let wave = 0.5 + 0.45 * sin(uv.x * 6.2831853 * 24.0) * sin(uv.y * 6.2831853 * 24.0);
                  return vec4<f32>(wave, 1.0, 0.0, 0.0);
                }
              `
            : /* wgsl */ `
                fn fs_height(uv: vec2<f32>) -> vec4<f32> {
                  return vec4<f32>(0.5, 1.0, 0.0, 0.0);
                }
              `,
          colorizeWgsl: /* wgsl */ `
            fn fs_pbr(uv: vec2<f32>, h: vec4<f32>, n: vec3<f32>, ao: f32, curv: f32) -> GpuPbrOut {
              return GpuPbrOut(vec3<f32>(0.5), 1.0, 0.12, 0.0);
            }
          `,
        }).unwrap();

      const bumpy = makeTestSet(true);
      const flat = makeTestSet(false);

      let nextTicket = 7200;
      const inspectRoughnessAtMip = async (ormHandle: typeof bumpy.orm, mip: number) => {
        const quad = assets.create(createPlaneGeometry(3.2, 3.2, 1, 1).unwrap()).unwrap();
        const mat = assets
          .create(
            Materials.standard({
              parameters: [
                { name: 'ormMap', type: 'texture' },
                { name: 'sampleMip', type: 'f32', default: mip },
              ],
              values: { ormMap: ormHandle, sampleMip: mip },
              surfaceWgsl: /* wgsl */ `
                fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
                  var s = default_surface_data(input);
                  let orm = textureSampleLevel(ormMap, ormMap_sampler, input.uv0, material.sampleMip);
                  s.baseColor = vec3<f32>(0.0);
                  s.emissive = vec3<f32>(orm.g, orm.g, orm.g);
                  s.roughness = 1.0;
                  return s;
                }
              `,
            }),
          )
          .unwrap();
        const cam = world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 2.0] } },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 20 }),
                clearColor: [0, 0, 0, 1],
                tonemap: TONEMAP_LINEAR,
              },
            },
          )
          .unwrap();
        const mesh = world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: quad } },
            { component: MeshRenderer, data: { materials: [mat] } },
          )
          .unwrap();
        propagateTransforms(world);
        const t1 = ++nextTicket;
        const t2 = ++nextTicket;
        host.renderWorld(world, { width: size, height: size, readbackTicketId: t1 }).unwrap();
        await host.readbackTicket(t1);
        host.renderWorld(world, { width: size, height: size, readbackTicketId: t2 }).unwrap();
        const shot = (await host.readbackTicket(t2)).unwrap();
        world.despawn(mesh).unwrap();
        world.despawn(cam).unwrap();
        assets.release(mat).unwrap();
        assets.release(quad).unwrap();
        // sRGB output encodes linear emissive (roughness) via sRGB OETF; decode back to linear [0..1].
        const stats = regionStats(shot.pixels, size, 16, 16, size - 16, size - 16);
        const srgb = stats.meanG / 255;
        return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
      };

      const flatMip0 = await inspectRoughnessAtMip(flat.orm, 0);
      const flatMip4 = await inspectRoughnessAtMip(flat.orm, 4);
      const bumpyMip0 = await inspectRoughnessAtMip(bumpy.orm, 0);
      const bumpyMip4 = await inspectRoughnessAtMip(bumpy.orm, 4);

      expect(Math.abs(flatMip0 - 0.12)).toBeLessThan(0.03);
      expect(Math.abs(flatMip4 - flatMip0)).toBeLessThan(0.03);
      expect(Math.abs(bumpyMip0 - 0.12)).toBeLessThan(0.03);
      // High-frequency normal variance at mip 4 must substantially widen GGX roughness.
      expect(bumpyMip4).toBeGreaterThan(bumpyMip0 + 0.2);
      expect(uncapturedErrors).toEqual([]);
      bumpy.dispose();
      flat.dispose();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('auto-injects procedural_v1 atoms into Class 1 runtime surfaceWgsl in Deferred mode', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const size = 96;
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: size,
      height: size,
      renderPath: 'deferred',
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      registerBasicComponents(world);

      const box = assets.create(createBoxGeometry(1.6, 1.6, 1.6).unwrap()).unwrap();
      const mat = assets
        .create(
          Materials.standard({
            parameters: [{ name: 'waterY', type: 'f32', default: -0.3 }],
            values: { waterY: -0.25 },
            surfaceWgsl: /* wgsl */ `
              fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
                var s = default_surface_data(input);
                let wp = surfaceAbsolutePositionWS(input);
                let macroVar = procMacroVariation(wp, 1.2, 0.6);
                let moss = procUpwardLayerMask(wp, input.vertexNormalWS, 0.5, 4.0, 1.6);
                let baseCol = mix(vec3<f32>(0.42, 0.36, 0.30) * macroVar.x, vec3<f32>(0.10, 0.36, 0.08), moss);
                let wet = procWorldWetness(wp, material.waterY, 0.55, baseCol, 0.78);
                s.baseColor = wet.rgb;
                s.roughness = wet.a;
                return s;
              }
            `,
          }),
        )
        .unwrap();

      world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, 1.4, 2.6], quat: [...quat.fromEuler(quat.create(), -0.42, 0, 0)] },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
              clearColor: [0.04, 0.05, 0.07, 1],
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [-0.4, -0.75, -0.5], color: [1, 0.98, 0.94], intensity: 3.0 },
        })
        .unwrap();
      world
        .spawn({ component: Skylight, data: { color: [0.6, 0.72, 0.9], intensity: 0.6 } })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: box } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      propagateTransforms(world);

      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7301 }).unwrap();
      await host.readbackTicket(7301);
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7302 }).unwrap();
      const shot = (await host.readbackTicket(7302)).unwrap();
      // Top mossy face (upper center) should be noticeably greener than dry/wet front face (lower center).
      const topFace = regionStats(shot.pixels, size, 32, 24, 64, 42);
      const lowerFace = regionStats(shot.pixels, size, 32, 58, 64, 76);
      expect(topFace.meanG).toBeGreaterThan(topFace.meanR * 1.15);
      expect(lowerFace.meanR).toBeGreaterThan(lowerFace.meanB);
      expect(uncapturedErrors).toEqual([]);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('decodes tangent-space normal maps directionally via surfaceSampleNormalWS and degrades safely on degenerate tangents', async () => {
    const { kernel, uncapturedErrors } = await createDawnKernel();
    const size = 96;
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      width: size,
      height: size,
      renderPath: 'deferred',
    }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      registerBasicComponents(world);

      const planePayload = createPlaneGeometry(4, 4, 1, 1).unwrap();
      const planeWithTangents = assets.create(planePayload).unwrap();
      const degenerateVertices = new Float32Array(planePayload.vertices);
      for (let i = 0; i < degenerateVertices.length; i += 12) {
        degenerateVertices[i + 8] = 0;
        degenerateVertices[i + 9] = 0;
        degenerateVertices[i + 10] = 0;
        degenerateVertices[i + 11] = 0;
      }
      const degeneratePlane = assets
        .create({
          ...planePayload,
          vertices: degenerateVertices,
          attributes: {
            ...planePayload.attributes,
            tangent: new Float32Array(planePayload.attributes.tangent?.length ?? 16),
          },
        })
        .unwrap();

      // Side light from (+X, 0, +Z) toward (-X, 0, -Z):
      // Left half (uv.x < 0.5) normal tilts toward -X (0.15, 0.5, 0.86) => DARKER
      // Right half (uv.x >= 0.5) normal tilts toward +X (0.85, 0.5, 0.86) => BRIGHTER
      const mat = assets
        .create(
          Materials.standard({
            surfaceWgsl: /* wgsl */ `
              fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
                var s = default_surface_data(input);
                let nRgb = select(
                  vec3<f32>(0.85, 0.5, 0.86),
                  vec3<f32>(0.15, 0.5, 0.86),
                  input.uv0.x < 0.5,
                );
                s.baseColor = vec3<f32>(0.7, 0.7, 0.7);
                s.roughness = 0.9;
                s.metallic = 0.0;
                s.normalWS = surfaceSampleNormalWS(input, nRgb, 1.0);
                return s;
              }
            `,
          }),
        )
        .unwrap();

      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 6] } },
          {
            component: Camera,
            data: {
              ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 20 }),
              clearColor: [0, 0, 0, 1],
              tonemap: TONEMAP_LINEAR,
            },
          },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: { direction: [-0.8, 0.0, -0.6], color: [1, 1, 1], intensity: 3.5 },
        })
        .unwrap();
      world
        .spawn({ component: Skylight, data: { color: [0.05, 0.05, 0.05], intensity: 0.05 } })
        .unwrap();
      const meshEntity = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: planeWithTangents } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      propagateTransforms(world);

      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7401 }).unwrap();
      await host.readbackTicket(7401);
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7402 }).unwrap();
      const tangentShot = (await host.readbackTicket(7402)).unwrap();
      const leftHalf = regionStats(tangentShot.pixels, size, 12, 24, 38, 72);
      const rightHalf = regionStats(tangentShot.pixels, size, 58, 24, 84, 72);
      expect(rightHalf.meanR).toBeGreaterThan(leftHalf.meanR + 35);

      // Degenerate zero-tangent mesh falls back cleanly to vertexNormalWS (finite & uniform).
      world.set(meshEntity, MeshFilter, { assetHandle: degeneratePlane }).unwrap();
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7403 }).unwrap();
      await host.readbackTicket(7403);
      host.renderWorld(world, { width: size, height: size, readbackTicketId: 7404 }).unwrap();
      const degenShot = (await host.readbackTicket(7404)).unwrap();
      const degenLeft = regionStats(degenShot.pixels, size, 12, 24, 38, 72);
      const degenRight = regionStats(degenShot.pixels, size, 58, 24, 84, 72);
      expect(degenLeft.meanR).toBeGreaterThan(50);
      expect(Math.abs(degenLeft.meanR - degenRight.meanR)).toBeLessThan(3);
      expect(uncapturedErrors).toEqual([]);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
