// @forgeax/engine-physics -- CharacterMotor: gravity, jump and ground handling
// for a kinematic character, on top of PhysicsWorld.moveAndSlide.
//
// The game decides intent (planar velocity, jump request) and facing. The motor
// owns the vertical integration every game otherwise rewrites, and records the
// velocity the collision solve actually produced.

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { type Vec3, vec3 } from '@forgeax/engine-math';
import { CharacterController, CharacterMotor } from './components.js';
import type { PhysicsWorld } from './physics-world.js';

/** What the game wants this fixed step. */
export interface CharacterMotorIntent {
  /** Desired planar velocity in world space (m/s). */
  readonly velocityX: number;
  readonly velocityZ: number;
  /** Request a jump; it is taken only on ground or inside the coyote window. */
  readonly jump: boolean;
}

/** Marks the coyote window as used until the character lands again. */
const WINDOW_SPENT = 1e9;
/** An upward move that resolves to less than this share of its request hit a ceiling. */
const CEILING_SHARE = 0.5;

const desired = vec3.create();
const STILL: Vec3 = vec3.create();

/**
 * Advance one character by one fixed step and return the displacement applied.
 *
 * Call it once per fixed tick from the game's own `FixedUpdate` system, where a
 * direct `moveAndSlide` call would go. The entity needs a kinematic `RigidBody`, a
 * `Collider`, `CharacterController` and `CharacterMotor`. Before physics has built
 * the body the call does nothing and returns a zero displacement.
 *
 * - A jump is taken while grounded or within `coyoteSeconds` of leaving ground.
 * - Standing on ground keeps one step of downward velocity so ground snap and
 *   slopes keep contact; landing clears the fall speed.
 * - An upward move blocked by geometry clears the upward speed.
 * - `velocityX/Y/Z` hold applied displacement / `dt`, the speed to show or animate.
 *
 * The returned vector is owned by the physics world; read it before the next call.
 */
export function stepCharacterMotor(
  world: World,
  physics: PhysicsWorld,
  entity: EntityHandle,
  intent: CharacterMotorIntent,
  dt: number,
): Vec3 {
  if (!(dt > 0) || !physics.hasBody(entity)) return STILL;
  const motor = world.get(entity, CharacterMotor).unwrap();
  const wasGrounded = world.get(entity, CharacterController).unwrap().grounded;
  let airSeconds = wasGrounded ? 0 : motor.airSeconds + dt;
  let vertical = motor.verticalVelocity;
  if (intent.jump && airSeconds <= motor.coyoteSeconds) {
    vertical = motor.jumpSpeed;
    airSeconds = WINDOW_SPENT;
  }
  vertical -= motor.gravity * dt;
  if (wasGrounded && vertical < 0) vertical = -motor.gravity * dt;
  desired[0] = intent.velocityX * dt;
  desired[1] = vertical * dt;
  desired[2] = intent.velocityZ * dt;
  const applied = physics.moveAndSlide(entity, desired);
  const appliedY = applied[1] ?? 0;
  if (world.get(entity, CharacterController).unwrap().grounded) {
    if (vertical < 0) vertical = 0;
  } else if (vertical > 0 && appliedY < vertical * dt * CEILING_SHARE) vertical = 0;
  world
    .set(entity, CharacterMotor, {
      verticalVelocity: vertical,
      airSeconds,
      velocityX: (applied[0] ?? 0) / dt,
      velocityY: appliedY / dt,
      velocityZ: (applied[2] ?? 0) / dt,
    })
    .unwrap();
  return applied;
}
