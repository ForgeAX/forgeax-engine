# Vite WGSL Shader Build Plugin

## Overview

`@forgeax/engine/vite-plugin-shader` is the internal thin Vite forwarding shell over `@forgeax/engine/shader-compiler` (`forgeaxShader`) that prepares built-in and project WGSL modules during `buildStart`, reports per-source compilation progress (`onProgress`), and publishes the native shader library for runtime lookup.

## Minimal Usage

Mounted automatically by DevKit's Vite configuration (`forgeaxShader()`):

```ts
import type * as vitePluginShader from '@forgeax/engine/vite-plugin-shader';

type ViteShaderSurface = typeof vitePluginShader;
void (undefined as unknown as ViteShaderSurface);
```

## Parameters & Defaults

| Option / Behavior | Role | Notes |
|:--|:--|:--|
| `forgeaxShader({ onProgress })` | Vite plugin entry | Reports observed per-source WGSL compilation counts; observer exceptions never interrupt compilation |
| Native source library publication | Publishes shared engine shader modules once | Runtime `@forgeax/engine/shader` prepares selected programs without re-bundling a compiler |

## Limits & Diagnostics

- After modifying shader profiles or global WGSL macros, restart or reload the dev server before visual verification.
- See `packages/vite-plugin-shader/README.md` and `packages/shader-compiler/README.md` for compilation and reflection rules.
