import { defineResource, type World } from '@forgeax/engine-ecs';
import { PhysicsError } from '@forgeax/engine-types';

/** Application-owned automatic-step policy. No resource means normal simulation. */
export interface PhysicsSimulationControl {
  paused: boolean;
}
export const PhysicsSimulationControl = defineResource<PhysicsSimulationControl>(
  'PhysicsSimulationControl',
);

/** Backend scheduling condition; sync, writeback and entity retirement remain active. */
export function physicsSimulationRunning(world: World): boolean {
  if (!world.hasResource(PhysicsSimulationControl)) return true;
  const control = world.getResource<PhysicsSimulationControl>(PhysicsSimulationControl);
  if (typeof control?.paused !== 'boolean')
    throw PhysicsError.fromDetail(
      'PhysicsSimulationControl.paused is a boolean',
      {
        code: 'invalid-body-config',
        field: 'PhysicsSimulationControl.paused',
        value: control?.paused,
      },
      'provide a valid application-owned physics simulation policy',
    );
  return !control.paused;
}
