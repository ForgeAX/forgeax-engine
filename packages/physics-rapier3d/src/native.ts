import type { PhysicsWasmHost } from '@forgeax/engine-physics';
import {
  createNativeRapierLoader,
  getFxp1Rapier3DModule,
  shouldUseNativeFxp1Backend,
} from '@forgeax/engine-physics/rapier';
import type { PhysicsError } from '@forgeax/engine-types';
import type { Rapier3DModule } from './wasm-browser.js';

const loader = createNativeRapierLoader<Rapier3DModule>(
  'Rapier 3D',
  () => import('../pkg/rapier-native.mjs'),
);

let fxp1Ready: Promise<Rapier3DModule> | undefined;

export const initializeNativeRapier3D = (
  host?: PhysicsWasmHost,
): Promise<Rapier3DModule | PhysicsError> => {
  if (shouldUseNativeFxp1Backend()) {
    if (!fxp1Ready) fxp1Ready = Promise.resolve(getFxp1Rapier3DModule());
    return fxp1Ready;
  }
  if (!host) return loader.load();
  return loader.initialize(host);
};

/** Selected by the explicit forgeax-native build condition. */
export const loadRapier3D = (): Promise<Rapier3DModule | PhysicsError> => {
  if (shouldUseNativeFxp1Backend()) {
    if (!fxp1Ready) fxp1Ready = Promise.resolve(getFxp1Rapier3DModule());
    return fxp1Ready;
  }
  return loader.load();
};
