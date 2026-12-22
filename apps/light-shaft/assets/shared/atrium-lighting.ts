import type { CameraPose, Vec3 } from '../systems/protocol.ts';

const rgb = (r: number, g: number, b: number): Vec3 => [r, g, b];

export const atriumCameraB1: CameraPose = {
  position: [0, 2.5, 14.8],
  target: [0, 5.2, -2],
  fovDeg: 54,
};

export function atriumPrimarySun() {
  // Elevation 25.6 deg: projects to screen UV ~(0.479, 0.209) behind dense upper-middle
  // broadleaf clusters so thick dark-emerald foliage genuinely occludes the sun while filtering
  // 12-16 delicate, silky warm-white Tyndall shafts downward across the crown.
  const direction: Vec3 = [0.036, -0.432, 0.9011];
  const bloomTint: Vec3 = [1, 0.97, 0.89];
  return {
    direction,
    intensity: 20.5,
    shafts: {
      lightShaftOcclusion: false,
      occlusionMaskDarkness: 0.05,
      occlusionDepthRange: 58,
      lightShaftBloom: true,
      bloomScale: 0.55,
      bloomThreshold: 0.49,
      bloomMaxBrightness: 5.5,
      bloomTint,
    },
  };
}

export const atriumEnvironment = {
  cameraBloom: {
    bloomThreshold: 6.0,
    bloomIntensity: 0.012,
    compensationEv: 0.14,
    rangeEv: [-6, 6] as [number, number],
    rates: [3, 1.5] as [number, number],
  },
  sunColor: rgb(1, 0.96, 0.86),
  shadowDistance: 45,
  cascadeCount: 2,
  atmosphere: {
    mieScattering: 2.65e-5,
    mieAnisotropy: 0.89,
    sunAngularRadius: 0.0050,
  },
  skylightIntensity: 1.16,
  fog: {
    color: rgb(0.62, 0.78, 0.96),
    density: 0.0024,
    heightFalloff: 0.0034,
    maxOpacity: 0.88,
    skyOpacity: 0.10,
    sunScatter: 0.07,
  },
};
