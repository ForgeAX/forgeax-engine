import type { PhysicsWasmHost } from '@forgeax/engine-physics';
import {
  createNativeRapierLoader,
  getFxp1Rapier2DModule,
  shouldUseNativeFxp1Backend,
} from '@forgeax/engine-physics/rapier';
import type { PhysicsError } from '@forgeax/engine-types';
import type { Rapier2DModule } from './wasm-browser.js';

const loader = createNativeRapierLoader<Rapier2DModule>(
  'Rapier 2D',
  () => import('../pkg/rapier-native.mjs'),
);

let fxp1Ready: Promise<Rapier2DModule> | undefined;

export const initializeNativeRapier2D = (
  host?: PhysicsWasmHost,
): Promise<Rapier2DModule | PhysicsError> => {
  if (shouldUseNativeFxp1Backend()) {
    if (!fxp1Ready) fxp1Ready = Promise.resolve(getFxp1Rapier2DModule());
    return fxp1Ready;
  }
  if (!host) return loader.load();
  return loader.initialize(host);
};

/** Selected by the explicit forgeax-native build condition. */
export const loadRapier2D = (): Promise<Rapier2DModule | PhysicsError> => {
  if (shouldUseNativeFxp1Backend()) {
    if (!fxp1Ready) fxp1Ready = Promise.resolve(getFxp1Rapier2DModule());
    return fxp1Ready;
  }
  return loader.load();
};
