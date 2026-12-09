// Thin Three.js adapter translating `ThreeVolumetricFogOptions` into the unified canonical
// `@forgeax/engine-render-kernel` `createFroxelVolumetricFogFeature` (zero duplicated WGSL/passes).

import {
  createFroxelVolumetricFogFeature,
  type FroxelVolumetricFogFeatureHandle,
  type FroxelVolumetricMediumInput,
  type KernelAssetApi,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  MAX_FROXEL_VOLUMETRIC_OWNERS,
  type TemporalHistoryPool,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import {
  type DirectionalLight,
  type PointLight,
  type SpotLight,
  Vector3,
} from 'three/src/Three.Core.js';
import type { ThreeVolumetricFogOptions } from '../volumetric-fog-validate';

const VOL_FOG_FEATURE_NAME = 'three.direct.volumetric-fog';
const tmpPos = new Vector3();
const tmpTarget = new Vector3();

function resolveThreeMediumInput(
  medium: ThreeVolumetricFogOptions & {
    readonly densityTextureId?: TextureId | undefined;
    readonly samplingMode?: 0 | 1 | 2 | 3 | undefined;
  },
): FroxelVolumetricMediumInput {
  const light = medium.light as DirectionalLight | PointLight | SpotLight;
  light.updateMatrixWorld();
  tmpPos.setFromMatrixPosition(light.matrixWorld);
  let lightKind: FroxelVolumetricMediumInput['lightKind'] = 'point';
  let dx = 0;
  let dy = -1;
  let dz = 0;
  let lightRange = 1e9;
  let lightOuterCos = 0.5;
  let lightInnerCos = 0.7;
  let lightDecay = 2;
  let castShadow = false;

  if ('isDirectionalLight' in light && light.isDirectionalLight) {
    lightKind = 'directional';
    castShadow = light.castShadow === true;
    light.target.updateMatrixWorld();
    tmpTarget.setFromMatrixPosition(light.target.matrixWorld);
    const vx = tmpTarget.x - tmpPos.x;
    const vy = tmpTarget.y - tmpPos.y;
    const vz = tmpTarget.z - tmpPos.z;
    const len = Math.hypot(vx, vy, vz);
    if (len > 1e-5) {
      dx = vx / len;
      dy = vy / len;
      dz = vz / len;
    }
  } else if ('isSpotLight' in light && light.isSpotLight) {
    lightKind = 'spot';
    castShadow = light.castShadow === true;
    light.target.updateMatrixWorld();
    tmpTarget.setFromMatrixPosition(light.target.matrixWorld);
    const vx = tmpTarget.x - tmpPos.x;
    const vy = tmpTarget.y - tmpPos.y;
    const vz = tmpTarget.z - tmpPos.z;
    const len = Math.hypot(vx, vy, vz);
    if (len > 1e-5) {
      dx = vx / len;
      dy = vy / len;
      dz = vz / len;
    }
    lightRange = light.distance > 0 ? light.distance : 1e9;
    lightOuterCos = Math.cos(light.angle);
    lightInnerCos = Math.cos(light.angle * (1 - light.penumbra));
    lightDecay = light.decay;
  } else if ('isPointLight' in light && light.isPointLight) {
    lightKind = 'point';
    lightRange = light.distance > 0 ? light.distance : 1e9;
    lightDecay = light.decay;
  }

  return {
    boundsMin: medium.bounds.min,
    boundsMax: medium.bounds.max,
    extinction: medium.extinction,
    albedo: medium.albedo,
    emission: medium.emission,
    anisotropy: medium.anisotropy,
    maxDistance: medium.maxDistance,
    samplingMode: medium.densityTextureId !== undefined ? (medium.samplingMode ?? 1) : 3,
    ...(medium.densityTextureId === undefined ? {} : { densityTextureId: medium.densityTextureId }),
    lightKind,
    lightPosition: [tmpPos.x, tmpPos.y, tmpPos.z],
    lightDirection: [dx, dy, dz],
    lightColor: [light.color.r, light.color.g, light.color.b],
    lightIntensity: light.intensity,
    lightRange,
    lightDecay,
    lightOuterCos,
    lightInnerCos,
    castShadow,
  };
}

export class DirectVolumetricFogController {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  private readonly handle: FroxelVolumetricFogFeatureHandle;
  private readonly mappedScratch: FroxelVolumetricMediumInput[] = [];

  private constructor(handle: FroxelVolumetricFogFeatureHandle) {
    this.handle = handle;
    this.feature = handle.feature;
  }

  static create(
    assets: KernelAssetApi,
    hdrFormat: GPUTextureFormat,
    historyPool?: TemporalHistoryPool | undefined,
  ): DirectVolumetricFogController | undefined {
    const res = createFroxelVolumetricFogFeature(assets, {
      name: VOL_FOG_FEATURE_NAME,
      stage: 'after-transparent',
      hdrFormat,
      historyPool,
      enabled: false,
    });
    if (!res.ok) return undefined;
    return new DirectVolumetricFogController(res.value);
  }

  get featureName(): string {
    return this.handle.featureName;
  }

  setActiveMedia(media: readonly ThreeVolumetricFogOptions[] | undefined): boolean {
    const src = media ?? [];
    const count = Math.min(src.length, MAX_FROXEL_VOLUMETRIC_OWNERS);
    this.mappedScratch.length = 0;
    for (let i = 0; i < count; i++) {
      this.mappedScratch.push(resolveThreeMediumInput(src[i] as ThreeVolumetricFogOptions));
    }
    return this.handle.setMedia(this.mappedScratch);
  }

  configureExtent(width: number, height: number): boolean {
    return this.handle.configureExtent(width, height);
  }

  dispose(): void {
    this.handle.dispose();
  }
}
