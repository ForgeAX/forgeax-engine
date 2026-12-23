# Native Blitz HTML/CSS UI Renderer

## Overview

`@forgeax/engine/ui-blitz` is the internal headless Blitz (`Stylo` + `Taffy` + `Parley` + `Vello`) DOM facade and GPU UI rasterizer used on WeChat Mini Game (linked Vello and wgpu) and native desktop/mobile hosts (`vello_gpu` zero-copy into `RenderKernel`). Consumer games author against `@forgeax/engine/ui` without importing this package directly.

## Minimal Usage

Internal runtime host integration paired with `UI_AUTHORING_PROFILE` from `@forgeax/engine/ui`:

```ts
import type * as uiBlitz from '@forgeax/engine/ui-blitz';

type BlitzSurface = typeof uiBlitz;
void (undefined as unknown as BlitzSurface);
```

## Parameters & Defaults

| Capability | Behavior | Notes |
|:--|:--|:--|
| Document-local standard DOM facade | Open ShadowRoot, Flex/Grid, form controls, pointer/keyboard defaults, companion CSS/images, WOFF2 fonts | Rejects closed roots, `<slot>`, delegated focus, and browser-only `browserExtensions` (`ui-browser-extension-unavailable`) |
| WASM & Native carriers | `wgpu.wasm.br` (WeChat), `ui_blitz_bg.wasm` (standalone) and `NativeUiDocument` + `NativeCanvas2D` (`FXU1`/`FXC2` batches) | Static frames cache raster output; inspect GPU passes via `screen-native-ui` and `screen-ui-composite` on WeChat, or `ui-raster-*` for portable strips labels in `rhi-debug` |
| Shared inspection | Compatible with `inspectUi(root, request, blitzReader)` | Produces identical node/rect/hit-test snapshots as browser DOM |

## Limits & Diagnostics

- Source validation (`validateUiAuthoring`) checks portable HTML/CSS compliance; target/device rendering and glyph coverage require simulator/device verification.
- See `packages/ui-blitz/README.md` and `packages/ui/README.md` for supported CSS/DOM tables and WASM provenance.
