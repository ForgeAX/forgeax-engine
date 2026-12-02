import type { PhysicsWasmHost } from '@forgeax/engine-physics';
import { createNativeRapierLoader } from '@forgeax/engine-physics/rapier';
import type { PhysicsError } from '@forgeax/engine-types';
import type { Rapier2DModule } from './wasm-browser.js';

const loader = createNativeRapierLoader<Rapier2DModule>(
  'Rapier 2D',
  () => import('../pkg/rapier-native.mjs'),
);

export const initializeNativeRapier2D = (
  host: PhysicsWasmHost,
): Promise<Rapier2DModule | PhysicsError> => loader.initialize(host);

/** Selected by the explicit forgeax-native build condition. */
export const loadRapier2D = (): Promise<Rapier2DModule | PhysicsError> => loader.load();
