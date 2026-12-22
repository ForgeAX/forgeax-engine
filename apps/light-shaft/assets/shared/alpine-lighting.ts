import type { CameraPose, Vec3 } from '../systems/protocol.ts';

const rgb = (r: number, g: number, b: number): Vec3 => [r, g, b];

export const alpineCameras: Record<'A1' | 'A6', CameraPose> = {
  A1: { position: [0, 72, 235], target: [0, 138, 0], fovDeg: 46 },
  A6: { position: [-40, 128, 255], target: [85, 62, 15], fovDeg: 48 },
};

export const alpineExposure = 0.75;

export function alpinePrimarySun() {
  const direction: Vec3 = [-0.108, -0.199, 0.9740];
  const bloomTint: Vec3 = [0.98, 0.90, 0.43];
  return {
    direction,
    intensity: 14.6,
    shafts: {
      lightShaftOcclusion: true,
      occlusionMaskDarkness: 0.012,
      occlusionDepthRange: 4000,
      lightShaftBloom: true,
      bloomScale: 0.136,
      bloomThreshold: 0.41,
      bloomMaxBrightness: 16,
      bloomTint,
    },
  };
}

export const alpineEnvironment = {
  sunColor: rgb(1.0, 0.93, 0.79),
  shadowDistance: 450,
  cascadeCount: 3,
  atmosphere: {
    mieScattering: 2.5e-6,
    mieAnisotropy: 0.875,
    sunAngularRadius: 0.0056,
  },
  skylightIntensity: 0.97,
  fog: {
    color: rgb(0.004, 0.090, 0.156),
    density: 0.0025,
    heightFalloff: 0.0044,
    maxOpacity: 0.83,
    skyOpacity: 0.80,
    sunScatter: 0.045,
  },
  valleyVolume: {
    pos: rgb(125, 38, 28),
    scale: rgb(255, 66, 205),
  },
};
