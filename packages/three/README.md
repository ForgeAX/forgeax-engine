# `@forgeax/engine-three`

Public Three.js-compatible scene graph and renderer interface (`@forgeax/engine/three`) translating standard Three.js objects, materials, lights, cameras, and render targets into native ForgeAX ECS publication and WebGPU/WebGL2 rendering.

## Feature Documentation

- [Three.js Compatibility Interface](features/three-compatibility.md) (`rendering.three-compat`)

## Package Responsibility

- Preserves observable Three.js API semantics (object identity retention, in-place transform/material edits, `RenderTarget` mip policies, disposal) while delegating ECS publication, resource lifetimes, and Worker execution to ForgeAX native internals.
- Surfaces unsupported Three.js options explicitly via `ThreeCompatibilityError` (`ThreeCompatibilityErrorCode`) rather than silently dropping state.

## Cooked surface expressions

- Supports compiling Three.js `onBeforeCompile` / custom surface shader expressions into ForgeAX's cooked material program contract so custom Three materials participate cleanly in HDR lighting, shadows, and WebGPU/WebGL2 portability without ad-hoc raw shader patching.

## RenderTarget & Resource Contracts

- 2D color targets sample mip 0 by default; sampling a mipmap minFilter requires `generateMipmaps: true` (refreshed automatically after level-0 draws in the same submission).
- Dispose geometries, materials, textures, and render targets explicitly so retained kernel GPU resources reclaim promptly.

## Direct renderer submission

The direct facade uses the kernel receipt to select draw counts. A queued
display may report counts later, once the render thread has completed that
frame. A synchronous fallback uses its own counts immediately.
`waitForGPU()` propagates failures from the kernel flush barrier. Check the
result of `inspect().receipt.completed` before accepting a queued frame.

The render target pool owns the attachment registration and releases it on
resize, disposal or failed allocation. A memory trim clears the direct and
offscreen scene rows and retires unused shader programs. Live materials and
render targets remain usable on the next draw.

## Verification

- `pnpm --filter @forgeax/engine-three test`

See [ambient lighting](features/three-compatibility.md#ambient-lighting) for the conversion of `AmbientLight` and `HemisphereLight` in the adapter.
