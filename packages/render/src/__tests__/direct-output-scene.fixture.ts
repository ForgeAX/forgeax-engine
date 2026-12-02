import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPrimitiveMesh,
  createSphereGeometry,
} from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  SkyboxBackground,
  Skylight,
} from '@forgeax/engine-render';
import { SPRITE_PREMULTIPLIED_ALPHA_BLEND } from '@forgeax/engine-render/authoring';
import { Transform } from '@forgeax/engine-scene';
import type { EquirectAsset } from '@forgeax/engine-types';

const SPRITE_PARAMETERS = [
  { name: 'colorTint', type: 'vec4' },
  { name: 'region', type: 'vec4' },
  { name: 'pivotAndSize', type: 'vec4' },
  { name: 'slicesAndMode', type: 'vec4' },
  { name: 'baseColorTexture', type: 'texture' },
] as const;

/** 64x32 procedural HDR sky: deep blue zenith, bright gold-white horizon, warm terracotta ground. */
function buildProceduralHdrSky(): EquirectAsset {
  const width = 64;
  const height = 32;
  const texels = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const t = y / (height - 1);
    let r: number;
    let g: number;
    let b: number;
    if (t < 0.44) {
      const k = t / 0.44;
      r = 0.06 + 0.55 * k * k;
      g = 0.22 + 0.78 * k * k;
      b = 1.35 + 0.35 * k;
    } else if (t < 0.54) {
      const k = 1 - Math.abs(t - 0.49) / 0.05;
      r = 1.1 + 1.1 * k;
      g = 0.95 + 0.95 * k;
      b = 0.85 + 0.75 * k;
    } else {
      const k = (t - 0.54) / 0.46;
      r = 0.85 * (1 - 0.55 * k);
      g = 0.32 * (1 - 0.55 * k);
      b = 0.12 * (1 - 0.4 * k);
    }
    for (let x = 0; x < width; x++) {
      const sunAzimuth = Math.cos(((x / width) * 2 - 0.5) * Math.PI);
      const sunBoost = t > 0.32 && t < 0.52 ? Math.max(0, sunAzimuth) ** 8 * 2.5 : 0;
      const offset = (y * width + x) * 4;
      texels[offset] = r + sunBoost;
      texels[offset + 1] = g + sunBoost * 0.85;
      texels[offset + 2] = b + sunBoost * 0.55;
      texels[offset + 3] = 1;
    }
  }
  return {
    kind: 'equirect',
    width,
    height,
    format: 'rgba32float',
    data: new Uint8Array(texels.buffer),
    colorSpace: 'linear',
  };
}

function buildCheckerboardRgba(side: number): Uint8Array {
  const bytes = new Uint8Array(side * side * 4);
  const palette: readonly (readonly [number, number, number, number])[] = [
    [235, 115, 45, 255],
    [70, 215, 105, 255],
    [55, 175, 235, 255],
    [225, 110, 210, 255],
  ];
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const q = (y < side / 2 ? 0 : 2) + (x < side / 2 ? 0 : 1);
      const cell = ((Math.floor(x / 2) + Math.floor(y / 2)) & 1) === 0 ? 1 : 0.72;
      const c = palette[q] ?? [255, 255, 255, 255];
      const i = (y * side + x) * 4;
      bytes[i] = Math.round(c[0] * cell);
      bytes[i + 1] = Math.round(c[1] * cell);
      bytes[i + 2] = Math.round(c[2] * cell);
      bytes[i + 3] = 255;
    }
  }
  return bytes;
}

export interface DirectOutputShowcaseOptions {
  readonly width: number;
  readonly height: number;
  readonly tonemap: number;
  readonly antialias: number;
  readonly exposure?: number;
  readonly skybox?: boolean;
  readonly castShadow?: boolean;
}

/**
 * Rich visual parity showcase covering all built-in Forward scene shaders:
 * - SkyboxBackground + Skylight HDR IBL (or clearColor when skybox=false)
 * - DirectionalLight (castShadow) + PointLight
 * - PBR matte floor (shadow receiver), metallic chrome sphere, rough dielectric sphere,
 *   high-HDR slanted emissive pillar (MSAA diagonal silhouette + highlight rolloff)
 * - Unlit emerald box
 * - Premultiplied-alpha unlit sprite (`forgeax::sprite`) and lit sprite (`forgeax::sprite-lit`)
 * - Straight-alpha translucent glass pane
 */
export function buildDirectOutputShowcaseScene(
  world: World,
  assets: AssetRegistry,
  options: DirectOutputShowcaseOptions,
) {
  const useSkybox = options.skybox ?? true;
  const floorMat = assets
    .create(
      Materials.standard({
        baseColor: [0.34, 0.36, 0.42, 1],
        metallic: 0.05,
        roughness: 0.78,
      }),
    )
    .unwrap();
  const chromeMat = assets
    .create(
      Materials.standard({
        baseColor: [0.95, 0.96, 0.99, 1],
        metallic: 1.0,
        roughness: 0.08,
      }),
    )
    .unwrap();
  const pillarMat = assets
    .create(
      Materials.standard({
        baseColor: [0.85, 0.22, 0.12, 1],
        emissive: [1.0, 0.38, 0.08],
        emissiveIntensity: 3.0,
        roughness: 0.35,
      }),
    )
    .unwrap();
  const terracottaMat = assets
    .create(
      Materials.standard({
        baseColor: [0.82, 0.3, 0.16, 1],
        metallic: 0.08,
        roughness: 0.5,
      }),
    )
    .unwrap();
  const unlitMat = assets.create(Materials.unlit([0.16, 0.76, 0.34, 1])).unwrap();
  const glassMat = assets
    .create(
      Materials.standard({
        baseColor: [0.14, 0.52, 0.92, 0.42],
        queue: 3000,
        renderState: {
          depthWriteEnabled: false,
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          },
        },
      }),
    )
    .unwrap();

  const checkerTex = assets
    .create({
      kind: 'texture',
      shape: { viewDimension: '2d', extent: { width: 16, height: 16 } },
      format: 'rgba8unorm-srgb',
      data: buildCheckerboardRgba(16),
      colorSpace: 'srgb',
      mips: { kind: 'none' },
    })
    .unwrap();
  const unlitSpriteMat = assets
    .create({
      kind: 'material',
      passes: [
        {
          name: 'Forward',
          program: { module: 'forgeax::sprite' },
          renderState: {
            blend: SPRITE_PREMULTIPLIED_ALPHA_BLEND,
            depthWriteEnabled: false,
            tags: { LightMode: 'Forward' },
            queue: 3000,
          },
        },
      ],
      parameters: SPRITE_PARAMETERS,
      values: {
        colorTint: [1.0, 0.9, 0.55, 0.9],
        baseColorTexture: checkerTex,
        region: [0, 0, 1, 1],
        pivotAndSize: [0.5, 0.5, 1, 1],
        slicesAndMode: [0, 0, 0, 0],
      },
    })
    .unwrap();
  const litSpriteMat = assets
    .create({
      kind: 'material',
      passes: [
        {
          name: 'Forward',
          program: { module: 'forgeax::sprite-lit' },
          renderState: {
            blend: SPRITE_PREMULTIPLIED_ALPHA_BLEND,
            depthWriteEnabled: false,
            tags: { LightMode: 'Forward' },
            queue: 3000,
          },
        },
      ],
      parameters: SPRITE_PARAMETERS,
      values: {
        colorTint: [0.95, 0.95, 1.0, 0.92],
        baseColorTexture: checkerTex,
        region: [0, 0, 1, 1],
        pivotAndSize: [0.5, 0.5, 1, 1],
        slicesAndMode: [0, 0, 0, 0],
      },
    })
    .unwrap();

  const sphereHi = assets.create(createSphereGeometry(0.72, 28, 20).unwrap()).unwrap();
  const sphereMid = assets.create(createSphereGeometry(0.65, 28, 20).unwrap()).unwrap();
  const quadMesh = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();

  const spawn = (
    mesh: typeof sphereHi,
    mat: typeof floorMat,
    pos: readonly [number, number, number],
    quat: readonly [number, number, number, number] = [0, 0, 0, 1],
    scale: readonly [number, number, number] = [1, 1, 1],
  ) => {
    world
      .spawn(
        { component: Transform, data: { pos, quat, scale } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [mat] } },
      )
      .unwrap();
  };

  // Floor
  spawn(assets.create(createBoxGeometry(14, 0.2, 12).unwrap()).unwrap(), floorMat, [0, -1.1, -0.5]);
  // Chrome metallic sphere (left)
  spawn(sphereHi, chromeMat, [-2.1, -0.28, -0.6]);
  // Slanted high-HDR emissive pillar (left-center, 18 deg tilt)
  const tilt = 0.314;
  spawn(
    assets.create(createBoxGeometry(0.55, 2.0, 0.55).unwrap()).unwrap(),
    pillarMat,
    [-0.85, -0.05, -0.8],
    [0, 0, Math.sin(tilt / 2), Math.cos(tilt / 2)],
  );
  // Rough dielectric sphere (right-center)
  spawn(sphereMid, terracottaMat, [0.55, -0.35, -0.4]);
  // Unlit emerald box (right)
  spawn(
    assets.create(createBoxGeometry(0.85, 1.1, 0.85).unwrap()).unwrap(),
    unlitMat,
    [1.95, -0.45, -0.9],
  );
  // Unlit sprite (top-left) and Lit sprite (top-right)
  spawn(quadMesh, unlitSpriteMat, [-1.55, 1.05, 0.4], [0, 0, 0, 1], [0.85, 0.85, 1]);
  spawn(quadMesh, litSpriteMat, [1.35, 1.05, 0.4], [0, 0, 0, 1], [0.85, 0.85, 1]);
  // Translucent glass pane (foreground center-right)
  spawn(
    assets.create(createBoxGeometry(1.15, 1.05, 0.06).unwrap()).unwrap(),
    glassMat,
    [0.15, -0.4, 1.25],
  );

  // Environment: HDR Skybox + IBL or plain Skylight + clearColor
  if (useSkybox) {
    const equirect = assets.create(buildProceduralHdrSky()).unwrap();
    world.spawn({ component: Skylight, data: { equirect, intensity: 0.9 } as never }).unwrap();
    world.spawn({ component: SkyboxBackground, data: { equirect } as never }).unwrap();
  } else {
    world
      .spawn({ component: Skylight, data: { color: [0.55, 0.7, 0.95], intensity: 0.45 } })
      .unwrap();
  }

  // Lights: shadow-casting DirectionalLight + magenta PointLight
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [-0.5, -0.85, -0.45],
        color: [1.0, 0.95, 0.86],
        intensity: 2.6,
        castShadow: options.castShadow ?? true,
        mapSize: 512,
        cascadeCount: 1,
      },
    })
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [1.8, 1.2, 1.4] } },
      {
        component: PointLight,
        data: { color: [1.0, 0.35, 0.85], intensity: 8.0, range: 8.0 },
      },
    )
    .unwrap();

  // Camera pitched down ~10 degrees toward origin
  const pitch = -0.175;
  const camera = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: [0, 1.25, 5.2],
          quat: [Math.sin(pitch / 2), 0, 0, Math.cos(pitch / 2)],
        },
      },
      {
        component: Camera,
        data: {
          near: 0.1,
          far: 60,
          fov: (50 * Math.PI) / 180,
          aspect: options.width / options.height,
          tonemap: options.tonemap,
          exposure: options.exposure ?? 1.2,
          antialias: options.antialias,
          clearColor: [0.12, 0.18, 0.28, 1],
        },
      },
    )
    .unwrap();

  return camera;
}
