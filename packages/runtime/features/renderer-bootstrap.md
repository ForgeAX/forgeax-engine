# Renderer Assembly, Backends & Recovery

## Overview

`@forgeax/engine/runtime` is the async renderer assembly and replication boundary connecting ECS Worlds, `AssetRegistry` publication, `RenderFeature` composition, and WebGPU/WebGL2 backend selection. Most games use `@forgeax/engine/app` (which wraps `createRenderer`); call `createRenderer` directly only when building a custom standalone host.

## Minimal Usage

```ts
import { createRenderer } from '@forgeax/engine/runtime';

async function initStandalone(canvas: HTMLCanvasElement) {
  const created = await createRenderer(canvas, { backend: 'auto' });
  if (!created.ok) throw created.error;
  const renderer = created.value;
  const info = renderer.inspect();
  void info;
  renderer.dispose();
}
void initStandalone;
```

## Parameters & Defaults

| Option / Method | Default | Semantics |
|:--|:--|:--|
| `backend` | `'auto'` | Prefers WebGPU when available, falls back to WebGL2 (`'webgpu'` / `'webgl2'` force a backend; startup-only) |
| `features` | `[]` | Single assembly seam for optional `RenderFeature` producers (e.g. custom fullscreen post passes, VFX, Water, Cloth/Flesh) |
| `outputColorSpace` | `'srgb'` | Optional `'display-p3'` wide-gamut output when supported; inspect negotiated result in `renderer.inspect().output.colorSpace` |
| `gpuPassTiming` | `false` | Opt-in per-pass GPU timestamps read through `renderer.observe(receipt, { include: ['timings'] })` |
| `renderer.state()` / `inspect()` / `subscribe()` | Lifecycle diagnostics | Reports `alive`, `device-lost`, `recovering`, `faulted`, or `disposed`, active backend, GI status, and structured `RenderError` |
| `renderer.recover()` / `dispose()` | Recovery & teardown | `recover()` is single-flight after device loss; `dispose()` is idempotent and terminal |

## Limits & Diagnostics

- A host calling `createRenderer` directly owns `world.update(dt)` and `renderer.draw({ source })` itself; do not combine with `createApp` on the same canvas.
- Switch on closed `RenderError.code` and inspect `.expected`, `.hint`, and `.detail`; never parse console strings.
- See `packages/runtime/README.md` for `RenderPublication` replication, `WorldReplica`, and public recovery sequences.
