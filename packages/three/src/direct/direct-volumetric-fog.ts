// Thin Three.js adapter translating `ThreeVolumetricFogOptions` into the unified
// `@forgeax/engine-render-kernel` `createBoundedVolumetricMediaFeature` (zero duplicated WGSL/passes).

import {
  type BoundedVolumetricMediaFeatureHandle,
  type BoundedVolumetricMediumInput,
  createBoundedVolumetricMediaFeature,
  type KernelAssetApi,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  MAX_BOUNDED_VOLUMETRIC_MEDIA,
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

function resolveThreeMediumInput(medium: ThreeVolumetricFogOptions): BoundedVolumetricMediumInput {
  const light = medium.light as DirectionalLight | PointLight | SpotLight;
  light.updateMatrixWorld();
  tmpPos.setFromMatrixPosition(light.matrixWorld);
  let lightKind: BoundedVolumetricMediumInput['lightKind'] = 'point';
  let dx = 0;
  let dy = -1;
  let dz = 0;
  let lightRange = 1e9;
  let lightOuterCos = 0.5;
  let lightInnerCos = 0.7;
  let lightDecay = 2;

  if ('isDirectionalLight' in light && light.isDirectionalLight) {
    lightKind = 'directional';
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
    lightKind,
    lightPosition: [tmpPos.x, tmpPos.y, tmpPos.z],
    lightDirection: [dx, dy, dz],
    lightColor: [light.color.r, light.color.g, light.color.b],
    lightIntensity: light.intensity,
    lightRange,
    lightDecay,
    lightOuterCos,
    lightInnerCos,
  };
}

export class DirectVolumetricFogController {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  private readonly handle: BoundedVolumetricMediaFeatureHandle;
  private readonly mappedScratch: BoundedVolumetricMediumInput[] = [];

  private constructor(handle: BoundedVolumetricMediaFeatureHandle) {
    this.handle = handle;
    this.feature = handle.feature;
  }

  static create(
    assets: KernelAssetApi,
    hdrFormat: GPUTextureFormat,
  ): DirectVolumetricFogController | undefined {
    const res = createBoundedVolumetricMediaFeature(assets, {
      name: VOL_FOG_FEATURE_NAME,
      stage: 'after-transparent',
      hdrFormat,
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
    const count = Math.min(src.length, MAX_BOUNDED_VOLUMETRIC_MEDIA);
    this.mappedScratch.length = 0;
    for (let i = 0; i < count; i++) {
      this.mappedScratch.push(resolveThreeMediumInput(src[i] as ThreeVolumetricFogOptions));
    }
    return this.handle.setMedia(this.mappedScratch);
  }
}
