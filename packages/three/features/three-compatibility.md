# Three.js Compatibility Interface

## Overview

`@forgeax/engine/three` exposes a Three.js r187-compatible scene graph and renderer facade that translates standard Three.js objects, materials, lights, cameras, and render targets into native ForgeAX ECS publication and WebGPU/WebGL2 rendering.

## Minimal Usage

```ts
import * as THREE from '@forgeax/engine/three';

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 200);
void [scene, camera];
```

Choose `@forgeax/engine/three` when porting existing Three.js applications or libraries; choose native `@forgeax/engine/ecs` + `@forgeax/engine/render` for ForgeAX-first projects using Pack cooking, Cordis plugins, and native observation tools.

## Parameters & Defaults

| Aspect | Behavior | Notes |
|:--|:--|:--|
| Object retention & disposal | Matches Three.js lifecycle | In-place transform/material edits sync into native render inputs; call `.dispose()` on geometries, materials, textures, and targets to release kernel GPU resources |
| RenderTargets & mipmaps | 2D color targets sample mip 0 by default | Sampling a mipmap `minFilter` requires `generateMipmaps: true` (refreshed automatically after level-0 draws in the same submission) |
| Custom surface expressions | `cookThreeSurface` (build) + `bindThreeSurface` (runtime) | Supported r187 Standard/Basic `NodeMaterial` subset lowers onto native cooked shaders; arbitrary `Material.onBeforeCompile` hooks fail explicitly with `three-migration-required` |
| Error reporting | `ThreeCompatibilityError` (`ThreeCompatibilityErrorCode`) | Unsupported Three.js options fail explicitly rather than silently dropping state |

## Limits & Diagnostics

- Do not mix raw Three.js `requestAnimationFrame` loops with ForgeAX's native app host on the same canvas.
- Never invoke `NodeMaterial.build`, `NodeBuilder`, or runtime GLSL translation from the player; use cooked `cookThreeSurface` or author native `MaterialAsset` WGSL modules instead.
- Check unsupported feature diagnostics via `ThreeCompatibilityErrorCode` and `packages/three/README.md`.

### Ambient lighting

Camera-visible `AmbientLight` colors add equally to both halves of the
native Skylight. The adapter converts linear RGB times intensity to radiance
once by dividing by pi. When the scene binds an environment map, its
diffuse lighting combines with this input. The map retains sole ownership of
its specular reflection. No per-light shader loop is needed.
