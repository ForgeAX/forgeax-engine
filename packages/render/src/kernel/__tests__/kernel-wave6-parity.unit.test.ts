import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  createPlaneGeometry,
  createPrimitiveMesh,
  createSphereGeometry,
} from '@forgeax/engine-geometry';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type {
  AssetHandle,
  GpuTextureAsset,
  MaterialAsset,
  TextureAsset,
  TextureGeneratorAsset,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, orthographic, perspective, TONEMAP_NONE } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { Layer } from '../../components/layer';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { SpriteInstances } from '../../components/sprite-instances';
import { SpriteRegionOverride } from '../../components/sprite-region-override';
import { Materials } from '../../materials';
import { createKernelRenderHost } from '../kernel-render-host';

const REPO_ROOT = resolve(__dirname, '../../../../..');
const RUSTED_IRON_WGSL = readFileSync(
  resolve(REPO_ROOT, 'templates/game-3d/assets/shaders/rusted-iron.wgsl'),
  'utf8',
);
const PAVING_TEXTURE_WGSL = readFileSync(
  resolve(REPO_ROOT, 'templates/game-3d/assets/shaders/paving-texture.wgsl'),
  'utf8',
);

function createQuadrantAtlasTexture(): TextureAsset {
  const size = 32;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const off = (y * size + x) * 4;
      const right = x >= size / 2;
      const bottom = y >= size / 2;
      if (!bottom && !right) {
        data[off] = 240;
        data[off + 1] = 20;
        data[off + 2] = 20;
      } else if (!bottom && right) {
        data[off] = 20;
        data[off + 1] = 230;
        data[off + 2] = 20;
      } else if (bottom && !right) {
        data[off] = 20;
        data[off + 1] = 40;
        data[off + 2] = 240;
      } else {
        data[off] = 240;
        data[off + 1] = 220;
        data[off + 2] = 20;
      }
      data[off + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: 'rgba8unorm-srgb',
    data,
    colorSpace: 'srgb',
    mips: { kind: 'none' },
  };
}

function makeSpriteMat(
  texture: AssetHandle,
  opts?: {
    readonly colorTint?: readonly [number, number, number, number];
    readonly region?: readonly [number, number, number, number];
    readonly flipX?: number;
    readonly flipY?: number;
  },
): MaterialAsset {
  return {
    kind: 'material',
    passes: [
      {
        name: 'Forward',
        program: { module: 'forgeax::sprite' },
        renderState: { queue: 3000 },
      },
    ],
    values: {
      colorTint: opts?.colorTint ?? [1, 1, 1, 1],
      baseColorTexture: texture,
      region: opts?.region ?? [0, 0, 1, 1],
      pivotAndSize: [0.5, 0.5, 1, 1],
      flipX: opts?.flipX ?? 0,
      flipY: opts?.flipY ?? 0,
    },
  };
}

function samplePixel(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const i = (y * width + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0, pixels[i + 3] ?? 0];
}

function makeTranslationMat4(tx: number, ty: number, tz: number, sx = 1, sy = 1): Float32Array {
  return new Float32Array([sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1]);
}

describe('KernelRenderHost Wave 6 parity (ViewportOutput, 2D Sprites, Custom WGSL Surface & GpuTexture)', () => {
  it('renders ViewportOutputMode (base-color, world-normal, metallic, roughness, depth, overview, lit) on Metal GPU', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
    const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const sphere = assets.create(createSphereGeometry(1, 24, 16).unwrap()).unwrap();
      const mat = assets
        .create(
          Materials.standard({
            baseColor: [0.9, 0.1, 0.1, 1],
            metallic: 0.85,
            roughness: 0.25,
          }),
        )
        .unwrap();
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: sphere } },
        { component: MeshRenderer, data: { materials: [mat] } },
      );
      // Secondary far sphere outside the near sphere's silhouette (x=119 vs near sphere edge x=112)
      // to verify Reverse-Z depth monotonicity (near bright, far darker).
      world.spawn(
        {
          component: Transform,
          data: { pos: [6.8, 0, -16], quat: [0, 0, 0, 1], scale: [2.5, 2.5, 2.5] },
        },
        { component: MeshFilter, data: { assetHandle: sphere } },
        { component: MeshRenderer, data: { materials: [mat] } },
      );
      world.spawn({
        component: DirectionalLight,
        data: {
          direction: [-0.4, -0.5, -0.8],
          color: [1, 1, 1],
          intensity: 2.5,
          castShadow: false,
        },
      });
      const cameraEnt = world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, 0, 3.2], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();

      const renderMode = async (
        mode: Parameters<typeof host.setViewportOutputMode>[0],
        ticketId: number,
      ) => {
        const insp = host.setViewportOutputMode(mode);
        expect(insp.effectiveMode).toBe(mode);
        const sub = host.renderWorld(world, {
          width: 128,
          height: 128,
          readbackTicketId: ticketId,
        });
        if (!sub.ok) throw new Error(`renderWorld(${mode}) failed: ${JSON.stringify(sub.error)}`);
        const rb = await host.readbackTicket(ticketId);
        expect(rb.ok).toBe(true);
        return rb.unwrap().pixels;
      };

      const baseColorPx = await renderMode('base-color', 601);
      const [br, bg, bb] = samplePixel(baseColorPx, 128, 64, 64);
      expect(br).toBeGreaterThan(200);
      expect(bg).toBeLessThan(120);
      expect(bb).toBeLessThan(120);

      const normalPx = await renderMode('world-normal', 602);
      const [nr, ng, nb] = samplePixel(normalPx, 128, 64, 64);
      // Center of sphere facing +Z camera => world normal ~(0, 0, +1) => RGB ~(128, 128, 255).
      expect(nb).toBeGreaterThan(220);
      expect(Math.abs(nr - 128)).toBeLessThan(35);
      expect(Math.abs(ng - 128)).toBeLessThan(35);

      const metalPx = await renderMode('metallic', 603);
      const [mr, mg, mb] = samplePixel(metalPx, 128, 64, 64);
      expect(mr).toBeGreaterThan(190);
      expect(Math.abs(mr - mg)).toBeLessThan(8);
      expect(Math.abs(mr - mb)).toBeLessThan(8);

      const roughPx = await renderMode('roughness', 604);
      const [rr] = samplePixel(roughPx, 128, 64, 64);
      expect(rr).toBeGreaterThan(40);
      expect(rr).toBeLessThan(100);

      const depthPx = await renderMode('depth', 605);
      const [nearDr] = samplePixel(depthPx, 128, 64, 64);
      const [farDr] = samplePixel(depthPx, 128, 119, 64);
      expect(nearDr).toBeGreaterThan(170);
      expect(farDr).toBeGreaterThan(40);
      expect(farDr).toBeLessThan(150);
      expect(nearDr - farDr).toBeGreaterThan(50);

      const overviewPx = await renderMode('overview', 606);
      // Tile (1,0) is BASE (red sphere center at x~64, y~21); Tile (2,0) is NORM (blue center at x~106, y~21).
      const [obR, , obB] = samplePixel(overviewPx, 128, 64, 21);
      const [, , onB] = samplePixel(overviewPx, 128, 106, 21);
      expect(obR).toBeGreaterThan(180);
      expect(obR - obB).toBeGreaterThan(80);
      expect(onB).toBeGreaterThan(200);

      // Verify all Lumen diagnostic modes (including 3D RC spheres, surface RC, and 2D RC atlas)
      // render cleanly even with dummy fallback bindings when Lumen is inactive.
      for (const [idx, diagMode] of (
        [
          'indirect-gi',
          'reflections',
          'screen-probes',
          'radiance-cache',
          'radiance-cache-surface',
          'radiance-cache-atlas',
        ] as const
      ).entries()) {
        const px = await renderMode(diagMode, 608 + idx);
        expect(px.byteLength).toBe(128 * 128 * 4);
      }

      // With Lumen inactive, gi-history reads 0 accumulated frames -> red/orange fresh heatmap on sphere.
      const giHistPx = await renderMode('gi-history', 615);
      const [ghR, ghG, ghB] = samplePixel(giHistPx, 128, 64, 64);
      expect(ghR).toBeGreaterThan(180);
      expect(ghR - ghB).toBeGreaterThan(120);
      expect(ghG).toBeLessThan(120);

      // Capture manual-exposure lighting-only baseline before enabling AutoExposure.
      const loManualPx = await renderMode('lighting-only', 616);
      const [loManualR] = samplePixel(loManualPx, 128, 64, 64);

      // Move camera horizontally and verify velocity visualizer shows motion on the sphere.
      world.set(cameraEnt, Transform, {
        pos: [0.35, 0, 3.2],
        quat: [0, 0, 0, 1],
        scale: [1, 1, 1],
      });
      propagateTransforms(world).unwrap();
      const velPx = await renderMode('velocity', 617);
      const [vR, vG, vB] = samplePixel(velPx, 128, 64, 64);
      expect(Math.max(vR, vG, vB)).toBeGreaterThan(30);

      // Verify AutoExposure decoupling:
      // 1. Non-photometric views (gi-history) bypass AE and stay un-clipped red/orange.
      // 2. Photometric views (lighting-only) consume adapted AE from real lit HDR.
      host.enableAutoExposure({ mode: 'ue-eye-adaptation', rangeEv: [-10, 8], fallback: 32 });
      const giHistAutoPx = await renderMode('gi-history', 618);
      const [ghaR, ghaG, ghaB] = samplePixel(giHistAutoPx, 128, 64, 64);
      expect(ghaR).toBeGreaterThan(180);
      expect(ghaG).toBeLessThan(120);
      expect(ghaB).toBeLessThan(120);

      const loAutoPx = await renderMode('lighting-only', 619);
      const [loAutoR] = samplePixel(loAutoPx, 128, 64, 64);
      expect(loAutoR).toBeGreaterThan(loManualR + 20);

      const litPx = await renderMode('lit', 607);
      const [lr] = samplePixel(litPx, 128, 64, 64);
      expect(lr).toBeGreaterThan(60);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders forgeax::sprite flipX/flipY, SpriteRegionOverride, Layer, and SpriteInstances on Metal GPU', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
    const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
    try {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const quad = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
      const atlas = assets.create(createQuadrantAtlasTexture()).unwrap();
      const normalMat = assets.create(makeSpriteMat(atlas)).unwrap();
      const flipXMat = assets.create(makeSpriteMat(atlas, { flipX: 1 })).unwrap();

      const spriteEnt = world
        .spawn(
          {
            component: Transform,
            data: { pos: [-1, 0, 0], quat: [0, 0, 0, 1], scale: [1.8, 1.8, 1] },
          },
          { component: MeshFilter, data: { assetHandle: quad } },
          { component: MeshRenderer, data: { materials: [normalMat] } },
          { component: SpriteRegionOverride, data: { region: new Float32Array([0, 0, 0.5, 0.5]) } },
          { component: Layer, data: { value: 10 } },
        )
        .unwrap();
      world.spawn(
        {
          component: Transform,
          data: { pos: [1, 0, 0], quat: [0, 0, 0, 1], scale: [1.8, 1.8, 1] },
        },
        { component: MeshFilter, data: { assetHandle: quad } },
        { component: MeshRenderer, data: { materials: [flipXMat] } },
      );
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 10], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...orthographic({ left: -2, right: 2, bottom: -2, top: 2, near: 0.1, far: 50 }),
            tonemap: TONEMAP_NONE,
          },
        },
      );

      const r1 = host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 610 });
      if (!r1.ok) throw new Error(`sprite render1 failed: ${JSON.stringify(r1.error)}`);
      const px1 = (await host.readbackTicket(610)).unwrap().pixels;
      // Left sprite shows [0,0,0.5,0.5] => top-left RED quadrant.
      const [lr1, lg1, lb1] = samplePixel(px1, 128, 32, 64);
      expect(lr1).toBeGreaterThan(180);
      expect(lg1).toBeLessThan(60);
      expect(lb1).toBeLessThan(60);
      // Right sprite has flipX=1 => under sprite.wgsl V-flip (`uv_eff.y = 1 - in.uv.y`),
      // its bottom-left (x=82, y=82) samples atlas top-right GREEN!
      const [rr1, rg1, rb1] = samplePixel(px1, 128, 82, 82);
      expect(rg1).toBeGreaterThan(170);
      expect(rr1).toBeLessThan(60);
      expect(rb1).toBeLessThan(60);

      // Update SpriteRegionOverride to top-right GREEN quadrant [0.5, 0, 0.5, 0.5].
      world.set(spriteEnt, SpriteRegionOverride, {
        region: new Float32Array([0.5, 0, 0.5, 0.5]),
      });
      expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 611 }).ok).toBe(
        true,
      );
      const px2 = (await host.readbackTicket(611)).unwrap().pixels;
      const [lr2, lg2, lb2] = samplePixel(px2, 128, 32, 64);
      expect(lg2).toBeGreaterThan(170);
      expect(lr2).toBeLessThan(60);
      expect(lb2).toBeLessThan(60);

      // Spawn SpriteInstances entity with 2 instances: left=BLUE [0,0.5,0.5,0.5], right=YELLOW [0.5,0.5,0.5,0.5].
      const instTransforms = new Float32Array(32);
      instTransforms.set(makeTranslationMat4(-1, 0, 1, 1.8, 1.8), 0);
      instTransforms.set(makeTranslationMat4(1, 0, 1, 1.8, 1.8), 16);
      const instRegions = new Float32Array([0, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        { component: MeshFilter, data: { assetHandle: quad } },
        { component: MeshRenderer, data: { materials: [normalMat] } },
        { component: SpriteInstances, data: { transforms: instTransforms, regions: instRegions } },
        { component: Layer, data: { value: 50 } },
      );
      expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 612 }).ok).toBe(
        true,
      );
      const px3 = (await host.readbackTicket(612)).unwrap().pixels;
      const [irL, , ibL] = samplePixel(px3, 128, 32, 64);
      const [irR, igR, ibR] = samplePixel(px3, 128, 96, 64);
      expect(ibL).toBeGreaterThan(170);
      expect(irL).toBeLessThan(60);
      expect(irR).toBeGreaterThan(170);
      expect(igR).toBeGreaterThan(160);
      expect(ibR).toBeLessThan(60);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });

  it('renders custom WGSL surfaceModule (rusted-iron.wgsl) and GpuTextureAsset (paving-texture.wgsl) on Metal GPU', async () => {
    if (!isNativeRenderKernelAvailable()) return;
    const kernel = createNativeRenderKernel({ width: 128, height: 128 }).unwrap();
    const host = createKernelRenderHost(kernel, { headless: true }).unwrap();
    try {
      const baseRegistry = new AssetRegistry();
      const guidMap = new Map<string, AssetHandle>();
      const syntheticMap = new Map<number, unknown>();
      const genHandle = 990001 as unknown as AssetHandle;
      const gpuTexHandle = 990002 as unknown as AssetHandle;
      const genGuid = '019e0000-0000-7000-8000-000000000001';
      const generatorAsset: TextureGeneratorAsset = {
        kind: 'texture-generator',
        values: { tileColor: [0.55, 0.52, 0.46, 1], tileContrast: 0.28 },
        inputs: {},
        transient: {},
        outputs: {
          albedo: {
            shape: { viewDimension: '2d', extent: { width: 128, height: 128 } },
            format: 'rgba8unorm-srgb',
            colorSpace: 'srgb',
            mips: { kind: 'none' },
          },
        },
        passes: [
          {
            kind: 'raster',
            program: { module: 'game_3d::paving_texture', fragmentEntry: 'paving' },
            reads: {},
            writes: ['albedo'],
          },
        ],
      };
      const gpuTexAsset: GpuTextureAsset = {
        kind: 'gpu-texture',
        source: { kind: 'generated', generator: genGuid, output: 'albedo' },
      };
      syntheticMap.set(Number(genHandle), generatorAsset);
      syntheticMap.set(Number(gpuTexHandle), gpuTexAsset);
      guidMap.set(genGuid, genHandle);

      const syntheticAssets = new Proxy(baseRegistry, {
        get(target, prop, receiver) {
          if (prop === 'shaderRegistry') {
            return {
              shaderTemplateSources: () => ({
                'game_3d::rusted_iron_surface': RUSTED_IRON_WGSL,
                'game_3d::paving_texture': PAVING_TEXTURE_WGSL,
              }),
            };
          }
          if (prop === 'findByGuid') {
            return (guid: string) => guidMap.get(guid);
          }
          if (prop === 'validate' || prop === 'retain' || prop === 'release') {
            return (handle: AssetHandle) =>
              syntheticMap.has(Number(handle))
                ? { ok: true as const, value: undefined, unwrap: () => undefined }
                : (target[prop] as (h: AssetHandle) => unknown)(handle);
          }
          if (prop === 'revision') {
            return (handle: AssetHandle) =>
              syntheticMap.has(Number(handle))
                ? { ok: true as const, value: 1 }
                : target.revision(handle);
          }
          if (prop === 'snapshot') {
            return (handle: AssetHandle) => {
              const synth = syntheticMap.get(Number(handle));
              if (synth !== undefined) {
                return {
                  ok: true as const,
                  value: {
                    read: () => ({ ok: true as const, value: synth }),
                    dispose: () => {},
                  },
                };
              }
              return target.snapshot(handle);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const world = new World({ assets: syntheticAssets });

      // 2) Material using custom surfaceModule (rusted-iron.wgsl) on right half,
      //    and Material using GpuTextureAsset (paving-texture.wgsl) on left half.
      const rustedIronMat = 990003 as unknown as AssetHandle;
      syntheticMap.set(
        Number(rustedIronMat),
        Materials.standard({
          surfaceModule: 'game_3d::rusted_iron_surface',
          parameters: [
            { name: 'ironColor', type: 'color' },
            { name: 'rustDark', type: 'color' },
            { name: 'rustBright', type: 'color' },
            { name: 'noiseScale', type: 'f32' },
          ],
          values: {
            ironColor: [0.4, 0.45, 0.47, 1],
            rustDark: [0.42, 0.085, 0.018, 1],
            rustBright: [0.95, 0.34, 0.055, 1],
            noiseScale: 2.2,
          },
        }),
      );
      const pavingMat = 990004 as unknown as AssetHandle;
      syntheticMap.set(
        Number(pavingMat),
        Materials.standard({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: {
            texture: gpuTexHandle,
            coordinates: { transform: { scale: [2, 2] } },
          },
          metallic: 0,
          roughness: 0.85,
        }),
      );

      const plane = baseRegistry.create(createPlaneGeometry(2.2, 2.2).unwrap()).unwrap();
      const sphere = baseRegistry.create(createSphereGeometry(1.0, 28, 18).unwrap()).unwrap();

      world
        .spawn(
          {
            component: Transform,
            data: { pos: [-1.25, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
          },
          { component: MeshFilter, data: { assetHandle: plane } },
          { component: MeshRenderer, data: { materials: [pavingMat] } },
        )
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: [1.2, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
          },
          { component: MeshFilter, data: { assetHandle: sphere } },
          { component: MeshRenderer, data: { materials: [rustedIronMat] } },
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: [-0.2, -0.3, -1],
            color: [1, 1, 1],
            intensity: 2.8,
            castShadow: false,
          },
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: { pos: [0, 0, 4.4], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 50 }),
              tonemap: TONEMAP_NONE,
            },
          },
        )
        .unwrap();

      // Frame 1 bakes GpuTextureAsset in before-opaque and renders both objects.
      const rA = host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 620 });
      if (!rA.ok) throw new Error(`track6A render1 failed: ${JSON.stringify(rA.error)}`);
      const px1 = (await host.readbackTicket(620)).unwrap().pixels;

      // Verify paving tile checker contrast on left plane (x in 14..54, y in 36..92).
      let minTileLuma = 255;
      let maxTileLuma = 0;
      for (let y = 40; y < 88; y += 2) {
        for (let x = 16; x < 52; x += 2) {
          const [r, g, b] = samplePixel(px1, 128, x, y);
          const l = (r + g + b) / 3;
          if (l < minTileLuma) minTileLuma = l;
          if (l > maxTileLuma) maxTileLuma = l;
        }
      }
      expect(maxTileLuma).toBeGreaterThan(80);
      expect(maxTileLuma - minTileLuma).toBeGreaterThan(25);

      // Verify rusted-iron sphere on right half has both metallic/cool & warm-rust hue variation!
      let maxWarmDiff = -255;
      let minWarmDiff = 255;
      let maxSphereLuma = 0;
      for (let y = 44; y < 84; y += 2) {
        for (let x = 78; x < 112; x += 2) {
          const [r, g, b] = samplePixel(px1, 128, x, y);
          const l = (r + g + b) / 3;
          if (l > maxSphereLuma) maxSphereLuma = l;
          if (l > 25) {
            const warm = r - b;
            if (warm > maxWarmDiff) maxWarmDiff = warm;
            if (warm < minWarmDiff) minWarmDiff = warm;
          }
        }
      }
      expect(maxSphereLuma).toBeGreaterThan(60);
      expect(maxWarmDiff - minWarmDiff).toBeGreaterThan(20);

      // Frame 2 must keep the baked paving texture alive with bake feature disabled (zero rebake).
      expect(host.renderWorld(world, { width: 128, height: 128, readbackTicketId: 621 }).ok).toBe(
        true,
      );
      const px2 = (await host.readbackTicket(621)).unwrap().pixels;
      const graphPasses = host.inspectGraph()?.passes.map((p) => p.name) ?? [];
      expect(graphPasses.some((n) => n.startsWith('gpu-texture-bake-'))).toBe(false);
      const [f2r, f2g, f2b] = samplePixel(px2, 128, 34, 64);
      expect((f2r + f2g + f2b) / 3).toBeGreaterThan(40);
    } finally {
      host.dispose();
      kernel.dispose();
    }
  });
});
