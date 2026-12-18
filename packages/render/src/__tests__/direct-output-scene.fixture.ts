import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createSphereGeometry } from '@forgeax/engine-geometry';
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
import { Transform } from '@forgeax/engine-scene';
import type { EquirectAsset } from '@forgeax/engine-types';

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

  const sphereHi = assets.create(createSphereGeometry(0.72, 28, 20).unwrap()).unwrap();
  const sphereMid = assets.create(createSphereGeometry(0.65, 28, 20).unwrap()).unwrap();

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
