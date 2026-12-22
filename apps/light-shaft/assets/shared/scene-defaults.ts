import type { CameraPose } from '../systems/protocol.ts';
import { alpineCameras, alpineExposure, alpinePrimarySun } from './alpine-lighting.ts';
import { atriumCameraB1, atriumPrimarySun } from './atrium-lighting.ts';

export { alpineExposure };

export const cameras: Record<'A1' | 'A6' | 'B1', CameraPose> = {
  A1: alpineCameras.A1,
  A6: alpineCameras.A6,
  B1: atriumCameraB1,
};

export function primarySun(alpine: boolean) {
  return alpine ? alpinePrimarySun() : atriumPrimarySun();
}
