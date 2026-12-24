# GPU VFX & Particle Systems

## Overview

`@forgeax/engine/vfx` supports two complementary particle paths: lightweight CPU `Points` sprites (via `writeRange` for up to a few thousand particles with zero shader/cook setup) and code-first cooked GPU VFX (`ParticleEffectPlayer`, `forgeax-vfx-program-5`) for tens of thousands of particles, GPU scene-SDF collision, force fields, water-grid emission, ribbons, trails, beams, billboards, and mesh particles.

## Minimal Usage

```ts
import {
  loadVfxGpuEffect,
  ParticleEffectPlayer,
  vfxPlayerParameters,
} from '@forgeax/engine/vfx';

// Load a cooked GPU particle effect by GUID and spawn ParticleEffectPlayer:
// const handle = (await loadVfxGpuEffect(assets, effectGuid)).unwrap();
// world.spawn(
//   { component: Transform, data: { pos: [0, 1, 0] } },
//   { component: ParticleEffectPlayer, data: { effect: handle, parameters: vfxPlayerParameters({ tint: [1, 0.6, 0.2, 1] }) } },
// );
void [loadVfxGpuEffect, ParticleEffectPlayer, vfxPlayerParameters];
```

## Parameters & Defaults

| Path / Capability | API / Mechanism | Semantics |
|:--|:--|:--|
| Lightweight CPU particles | `Points` component (`sizeUnits: 'world' \| 'pixel'`, square/circle/`soft` glow sprites, per-point `color` + `uv1.x` size) | Best for rain, snow, sparks, dust, fire, or motes up to a few thousand particles; no shader cook required |
| Cooked GPU VFX | Schema-v3 emitter + WGSL `vfx_spawn` / `vfx_update` (`#import forgeax_vfx::prelude`) + `ParticleEffectPlayer` | Ordinary DevKit games install one VFX host per realm automatically; supports billboard, mesh, ribbon, trail, and beam topologies |
| One-shot bursts | `schedule: { rate: 0, bursts: [{ time: 0, count }] }` + additive billboard | Spawn one `ParticleEffectPlayer` per burst with distinct `seed` and despawn after tail completes |
| Time & per-player overrides | `ctx.time_whole` + `ctx.time_fract`, `vfx_loop_phase`, `vfx_forever()`, `vfxPlayerParameters({...})` (max 32 parameters) | Avoid `lifetime = 1e9` with f32 `age`; never smuggle position/scale through `seed` |
| Scene SDF, force fields & water emission | `forgeax_vfx::data::scene_sdf`, `force_fields` (`vfx_apply_force_fields`), `water_surface` (`waterGridEmission`) | Opt-in GPU collision, vector fields, and water-crest particle spawning |
| Capture faces & fog | `RenderFeature.capture` (`'all'` by default for GPU particles; `'display-only'` to opt out) | All topologies apply shared `translucent_fog` automatically at particle depth |

## Limits & Diagnostics

- Behavior lives in WGSL code (not a node graph); never add CPU particle mirrors or runtime shader compilers.
- Players advance at render rate (`Time.delta * timeScale`); retire effects on frame time rather than fixed ticks.
- Inspect live diagnostics via `world.getResource(VFX_GPU_RUNTIME_RESOURCE_KEY).diagnostics()` or `host.inspect(world)`; validate parameter JSON offline with `validateVfxPlayerParameters`.
- See `packages/vfx/README.md` and `packages/vfx/src/render/README.md`.
