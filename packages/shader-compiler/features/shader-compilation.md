# Build-Time WGSL Shader Compiler

## Overview

`@forgeax/engine/shader-compiler` is the internal build-time shader composition, `naga` validation, and reflection pipeline that compiles WGSL modules into runtime-ready WGSL/GLSL/binding artifacts and `BindGroupLayout` metadata for Pack cooking and Vite builds.

## Minimal Usage

Consumer projects use Vite/DevKit cooking automatically; internal compiler entrypoints live under `@forgeax/engine/shader-compiler`:

```ts
import type * as shaderCompiler from '@forgeax/engine/shader-compiler';

type CompilerSurface = typeof shaderCompiler;
void (undefined as unknown as CompilerSurface);
```

## Parameters & Defaults

| Subpath | Role | Notes |
|:--|:--|:--|
| `@forgeax/engine/shader-compiler` | Module import graph composition & variant compilation | Resolves `#define_import_path` and `#import` directives across engine and project WGSL |
| `@forgeax/engine/shader-compiler/program` | Program specialization & material reflection derivation | Verifies WGSL bindings match `MaterialAsset.parameters` |
| `@forgeax/engine/shader-compiler/naga` | Naga WGSL validation & GLSL/WebGL2 cross-compilation | Extracts selected-entry side-effect facts (`depth`, `sample-mask`, `storage`) |

## Limits & Diagnostics

- Build-time Node only; browser/Worker runtimes consume cooked artifacts via `@forgeax/engine/shader` without bundling a runtime compiler.
- Reflection mismatches fail fast at cook time with `material-reflection-binding-mismatch`; never infer binding layouts by regex parsing WGSL source.
- See `packages/shader-compiler/README.md` for specialization matrices and compiler worker budgets (`FORGEAX_SHADER_COMPILE_WORKERS`).
