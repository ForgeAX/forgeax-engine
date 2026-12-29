# Rapier 3D WASM Physics Backend

## Overview

`@forgeax/engine/physics-rapier3d` is the internal Rapier 3D WebAssembly/SIMD and native backend implementing `@forgeax/engine/physics`'s `PhysicsWorld` contract, rigid-body solver, kinematic character controller, scene queries, joints, and deformable cloth/flesh stepping.

## Minimal Usage

Install the backend plugin into an App or root plugin (`createApp(canvas, { plugins: [physics3d] })`):

```ts
import physics3d from '@forgeax/engine/physics-rapier3d';

void physics3d;
```

## Parameters & Defaults

| Export / Payload | Role | Notes |
|:--|:--|:--|
| `physics3d` | Cordis plugin registering `PhysicsWorldResource` and three-phase fixed systems (`physicsSyncBackend`, `physicsStepSimulation`, `physicsWriteback`) | Accepts `{ solverIterations }` (`[1, 32]`, default `4`) |
| `createRapier3DPhysicsWorld` | Manual async `PhysicsWorld` factory | Used for custom standalone harnesses and tests |
| SIMD / scalar WASM selection | Automatic WebAssembly SIMD probe in browser/Node | Loads external `rapier-simd.wasm` when SIMD is supported, otherwise falls back cleanly to scalar `rapier.wasm`; explicit native hosts keep scalar transport |

## Limits & Diagnostics

- Do not substitute a separately compiled Rapier WASM binary into a published game; `packages/physics-rapier3d/pkg/provenance.json` governs producer-owned binaries.
- Probe optional capabilities with `inspectPhysicsCapabilities(world)` (`sceneQueries`, `deformable`, `softBody`).
- See `packages/physics-rapier3d/README.md` for WASM provenance and patched delivery details.
