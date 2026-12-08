import { defineResource, type World } from '@forgeax/engine-ecs';
import { PhysicsError } from '@forgeax/engine-types';

/** Application-owned automatic-step policy. No resource means normal simulation. */
export interface PhysicsSimulationControl {
  paused: boolean;
}
export const PhysicsSimulationControl = defineResource<PhysicsSimulationControl>(
  'PhysicsSimulationControl',
);

/**
 * Application-owned switch for physics debug drawing. While `enabled`, the backend publishes
 * colliders, joints and deformables as the `physics` layer of the World's `DebugLines`.
 */
export interface PhysicsDebugLines {
  enabled: boolean;
}
export const PhysicsDebugLines = defineResource<PhysicsDebugLines>('PhysicsDebugLines');

/**
 * Application-owned wind. While the resource exists, every simulated `Cloth` feels air moving at
 * `velocity` (m/s, world space) as drag and lift on each triangle; a zero velocity is still air.
 */
export interface Wind {
  velocity: [number, number, number];
  /** 0 is steady; 1 varies the speed by up to its full value in travelling gusts. Default 0. */
  turbulence?: number;
}
export const Wind = defineResource<Wind>('Wind');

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
