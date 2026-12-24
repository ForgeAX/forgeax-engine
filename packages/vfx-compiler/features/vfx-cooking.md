# Build-Time VFX Graph Compiler

## Overview

`@forgeax/engine/vfx-compiler` is the internal build-time compiler that validates schema-v3 code-first GPU VFX sources, composes WGSL modules with `forgeax_vfx::prelude`, runs `naga` reflection, and cooks deterministic `forgeax-vfx-program-5` Pack artifacts plus build-time vector-field textures (`createVfxVectorFieldTexture`).

## Minimal Usage

Invoked by Pack cookers (`createParticleCodeNativeCooker`) at build time:

```ts
import type * as vfxCompiler from '@forgeax/engine/vfx-compiler';

type VfxCompilerSurface = typeof vfxCompiler;
void (undefined as unknown as VfxCompilerSurface);
```

## Parameters & Defaults

| Export | Role | Notes |
|:--|:--|:--|
| `createParticleCodeNativeCooker(modules)` | Pack v2 cooker for `particle-effect` assets | Emits atomic `particle-effect/program.json` using the sole cooked GPU ABI (`forgeax-vfx-program-5`) |
| `createVfxVectorFieldTexture` | Build-time constant/radial/vortex 3D field generator | Outputs ordinary cooked texture GUIDs consumed by emitter `forceFields` |
| Closed source validation | Rejects unknown emitter/module fields fail-fast | Surfaces structured `code`, `detail`, and `hint` before runtime load |

## Limits & Diagnostics

- Build-time Node only; browser and Worker runtimes consume cooked `ParticleEffectAssetV3` payloads through `@forgeax/engine/vfx` with zero runtime compilation.
- See `packages/vfx-compiler/README.md` for reflection rules and cook error codes.
