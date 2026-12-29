export const degrees = Math.PI / 180;

// Frozen Simulation Blank camera, UE centimeters. UE (+X forward, +Y right,
// +Z up) to ForgeaX (+X right, +Y up, -Z forward); measured floor top is UE Z=-0.5 cm.
export const REFERENCE_EYE = [157.17355489, 0.35069365, 36.17745191] as const;
export const REFERENCE_YAW = 121.540557 * degrees;
export const REFERENCE_PITCH = 11.521956 * degrees;

import { CLOUD_DEMO_VERTICAL_FOV_RAD } from './camera-controller.ts';
export const REFERENCE_VERTICAL_FOV = CLOUD_DEMO_VERTICAL_FOV_RAD;

export interface GroundCamera {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
}

export function referenceCamera(): GroundCamera {
  return {
    x: REFERENCE_EYE[0],
    y: REFERENCE_EYE[1],
    z: REFERENCE_EYE[2],
    yaw: REFERENCE_YAW,
    pitch: REFERENCE_PITCH,
  };
}

export function viewDirection(yaw: number, pitch: number): [number, number, number] {
  return [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
}

export const SECONDARY_SUN_DIRECTION = [
  -Math.sin(-135 * degrees) * Math.cos(22 * degrees),
  -Math.sin(22 * degrees),
  -Math.cos(-135 * degrees) * Math.cos(22 * degrees),
] as const;

export const SLW_LAKE_BOUNDS = Object.freeze({
  minX: -250,
  maxX: -10,
  minZ: -250,
  maxZ: -10,
  centerX: -130,
  centerZ: -130,
  surfaceY: -1.5,
  bedY: -19.5,
});

export const TRANSLUCENT_TOWER_POS = [420, 725, -680] as const;
export const GLASS_MONOLITH_POS = [260, 90, -380] as const;
export const SILHOUETTE_SPIRE_POS = [65, 0, -140] as const;
export const BEACON_TOWER_POS = [-450, 440, -520] as const;
export const SPOT_LIGHT_POS = [-450, 925, -520] as const;
export const SPOT_LIGHT_DIRECTION = [0.08, 0.985319, -0.150814] as const;
export const POINT_LIGHT_POS = [-370, 935, -540] as const;
export const RECT_LIGHT_POS = [-530, 930, -500] as const;

// These names are also the stable wire keys of the shared HUD.
export const sceneViews = {
  reflection: {
    label: '倒影',
    pose: { x: -112, y: 4, z: -201, yaw: 211.541 * degrees, pitch: -6 * degrees },
  },
  panorama: {
    label: '全景',
    pose: { x: -165, y: 9, z: -82, yaw: 64 * degrees, pitch: 8 * degrees },
  },
  ground: { label: '远景', pose: referenceCamera() },
  storm: {
    label: '风暴',
    pose: {
      x: 120,
      y: 45,
      z: 80,
      yaw: 118 * degrees,
      pitch: 18 * degrees,
    },
  },
  lake: {
    label: '水面',
    pose: {
      x: SLW_LAKE_BOUNDS.centerX,
      y: -0.35,
      z: -80,
      yaw: 0,
      pitch: 4 * degrees,
    },
  },
  underwater: {
    label: '水下',
    pose: {
      x: SLW_LAKE_BOUNDS.centerX,
      y: -4.2,
      z: SLW_LAKE_BOUNDS.centerZ,
      yaw: 0,
      pitch: 34 * degrees,
    },
  },
  glass: {
    label: '玻璃',
    pose: {
      x: 190,
      y: 36,
      z: -190,
      yaw: 25 * degrees,
      pitch: 18 * degrees,
    },
  },
  lights: {
    label: '夜景',
    pose: {
      x: -450,
      y: 760,
      z: -180,
      yaw: 0,
      pitch: 24 * degrees,
    },
  },
  spire: {
    label: '尖塔',
    pose: {
      x: 65,
      y: 32,
      z: -35,
      yaw: 0,
      pitch: 20 * degrees,
    },
  },
  overlook: {
    label: '俯瞰',
    pose: {
      x: 0,
      y: 3200,
      z: 4200,
      yaw: 0,
      pitch: -34 * degrees,
    },
  },
} as const satisfies Record<string, { label: string; pose: GroundCamera }>;
