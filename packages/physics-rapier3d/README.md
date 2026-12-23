# `@forgeax/engine-physics-rapier3d`

Rapier 3D WASM physics backend implementing `@forgeax/engine-physics` rigid-body dynamics, collision detection, ray/shape queries, compact voxel shapes, and kinematic character stepping.

## Feature Documentation

- [Rigid-Body Physics & Character Controller](../physics/features/physics-rapier.md) (`simulation.physics`)
- Consumer guide: [Physics Skill](../physics/features/physics-rapier.md)

## Package Responsibility

- Wraps the pinned Rapier 3D WASM payload for browser, worker, and Node/native hosts behind the `@forgeax/engine-physics` adapter contract.
- Call `synchronizeCharacter(entity, { position, grounded })` after writing a kinematic character's collider to reconcile stance or authoritative motion before the next sweep. Position denotes its center. This updates one body and the ECS pose without stepping simulation or consuming pending edits on other bodies.
- Owns incremental body motion sync, contact load reporting, compact voxel / compound collider construction, and deterministic fixed-step execution.
- Isolates WASM memory lifecycle and numerical guardrails so invalid transforms or degenerate collider dimensions fail explicitly rather than panicking in WASM.

## Contracts & Boundaries

- **Patched WASM delivery**: Content-keyed WASM artifacts are verified against pinned hashes; runtime consumers never fetch unverified remote WASM binaries.
- **Static residency**: Static level colliders stay resident across frames without per-frame re-upload; dynamic/kinematic body deltas stream incrementally.
- **Character stepping**: Implements `moveAndSlide` sweeps and contact queries consumed by `@forgeax/engine-physics`.

- Derived contacts retain up to 256 observations. Multiple colliders for a spatially grouped hull produce one logical contact per shape pair. Use the collision ledger for sequenced gameplay events. A body-type change stages native shapes and commits on the fixed step, so query the committed type after admission.

## Verification

- `pnpm --filter @forgeax/engine-physics-rapier3d test`
