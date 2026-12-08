import type { PhysicsWasmHost } from '@forgeax/engine-physics';
import { createNativeRapierLoader } from '@forgeax/engine-physics/rapier';
import type { PhysicsError } from '@forgeax/engine-types';
import type { Rapier3DModule } from './wasm-browser.js';

const loader = createNativeRapierLoader<Rapier3DModule>(
  'Rapier 3D',
  () => import('../pkg/rapier-native.mjs'),
);

export const initializeNativeRapier3D = (
  host: PhysicsWasmHost,
): Promise<Rapier3DModule | PhysicsError> => loader.initialize(host);

/** Selected by the explicit forgeax-native build condition. */
export const loadRapier3D = (): Promise<Rapier3DModule | PhysicsError> => loader.load();
