# `@forgeax/engine-vfx`

GPU-simulated particle and VFX runtime supporting bursts, billboards, instanced meshes, ribbons, trails, beams, force fields, and Pack-authored effect descriptors.

## Feature Documentation

- [GPU VFX & Particle Systems](features/gpu-vfx.md) (`rendering.vfx`)
- Consumer guide: [VFX Skill](features/gpu-vfx.md)

## Package Responsibility

- Owns effect descriptor validation (`createVfxEffectContract`), data-interface resolution (`resolveVfxDataInterfaces`), GPU simulation/render pass submission, and bounded particle buffer residency.
- Translates authored VFX assets into compute/render workloads executed inside the standard render pipeline without leaking backend specifics to gameplay code.

## Managed force fields

- `VfxForceField` components (gravity, drag, vortex, point attractor/repulsor, wind turbulence) bind declaratively to GPU particle simulation buffers with explicit range bounds and structured `VfxForceFieldError` validation.

## Water-grid emission and translucent sphere billboards

- Supports surface-locked water-grid particle emission (spray, splash, mist sampled from active water zones) and soft depth-faded translucent sphere billboards lit by scene illumination and fog.

## Verification

- `pnpm --filter @forgeax/engine-vfx test`
