# `@forgeax/engine-physics`

ECS physics components, fixed-step rigid-body dynamics, collision events, ray/shape queries, and kinematic character controller contracts implemented by `@forgeax/engine-physics-rapier3d`.

## Feature Documentation

- [Rigid-Body Physics & Character Controller](features/physics-rapier.md) (`simulation.physics`)
- Consumer guide: [Physics Skill](features/physics-rapier.md)

## Package Responsibility

- Defines physics component schemas, collision pair/event records (`CollisionEventRecord`), contact queries, capability inspection (`inspectPhysicsCapabilities`), and closed `PhysicsError` (`PHYSICS_ERROR_HINTS`) failure semantics.
- Runs simulation steps deterministically in `FixedUpdate` using SI units (meters, seconds, kilograms).

## Solver participants

- Bodies participate as static level geometry, dynamic rigid bodies, or kinematic controllers; sensor colliders emit overlap/trigger events without applying impulse responses.

## Solver precision

- Uses bounded step sub-stepping and realistic meter scales (`0.05m–100m`) to keep contacts stable; degenerate zero-extent colliders or non-finite impulses fail explicitly.

## Derived shape candidates 3D

- Supports building collider shapes from mesh/hull/heightfield/voxel candidates (`buildWaterPhysicsCandidateInput`, derived physics shapes) validated prior to backend admission.

- For destructible bodies, prepare a complete replacement before committing its geometry. A single-candidate guard and guarded batch admission both run against detached current body states before native mutation. Use committed source keys and revisions for impulses and constraint endpoints. Inspect a detached physics snapshot when a replay needs the corresponding geometry.

## Transform pose projection

- Syncs accepted physics body poses back onto ECS `Transform` after each fixed step while keeping authored presentation smoothing separate from authoritative simulation poses.

## Character movement (`moveAndSlide`)

- Kinematic character controllers sweep capsules/shapes through static and dynamic obstacles with slope limits, step-up climbing, slide projection, and grounded contact reporting.

## Verification

- `pnpm --filter @forgeax/engine-physics test`
