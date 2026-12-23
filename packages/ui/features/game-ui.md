# Game UI & HUD Authoring

## Overview

`@forgeax/engine/ui` mounts validated HTML/CSS `UiAsset` definitions into `gameHost.uiRoot` using an open ShadowRoot and `AbortSignal`. One portable HTML/CSS/TS source runs directly on native DOM in Browser/Tauri and on the engine's Blitz GPU UI renderer in WeChat Mini Game and native hosts without importing `@forgeax/engine/ui-blitz` in game code.

## Minimal Usage

```ts
import { inspectUi, mountUi, uiAssetContribution } from '@forgeax/engine/ui';

// In a frontend root plugin (`inject: ['assets', 'gameHost']`):
// 1. const lease = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
// 2. const handle = (await assets.load(uiGuid, 'ui')).unwrap();
// 3. const mounted = mountUi(assets.read(handle).unwrap(), {
//      root: gameHost.uiRoot!,
//      layer: 40,
//      onAction: (name) => port?.postMessage({ channel: 'ui', action: name }),
//    });
// 4. Read `const port = gameHost.presentationPort ?? gameHost.port; port?.start();`
// 5. Yield `mounted.value.dispose()` and `lease.dispose()` in `ctx.effect`.
void [inspectUi, mountUi, uiAssetContribution];
```

## Parameters & Defaults

| Surface / Contract | Rules & Defaults | Notes |
|:--|:--|:--|
| Paired UI source files | `*.ui.html` (fragment, no `<html>`/`<body>`/`<script>`/`on*`), `*.ui.css`, `*.ui.html.meta.json` (`importer: "ui"`) | Optional `importSettings.resources`, `localization`, and `browserExtensions` (`['backdrop-filter']` or `['css']`) |
| Reserved `data-ui-*` allowlist | Strictly `data-ui-part` (unique per asset), `data-ui-action`, `data-ui-template` (required on `<template>`), `data-ui-slot`, `data-ui-setting`, `data-framework-island` | Unlisted `data-ui-*` attributes fail with `invalid-ui-hook`; use `data-*` or CSS classes for custom metadata |
| Click-through defaults | Display wrappers default to `pointer-events: none`; standard interactive controls and `[data-ui-action]` default to `pointer-events: auto` | Add `pointer-events: auto` to custom cards/modal backdrops; mark inactive panels `hidden`, `inert`, `aria-hidden="true"` |
| Cross-realm messaging | Frontend reads `host.presentationPort ?? host.port`; Engine reads `host.port` | Always call `port.start()` and send structured-cloneable POD payloads only; support an explicit frontend `sync` request |
| Subpaths | `@forgeax/engine/ui/authoring` (`validateUiAuthoring`, `UI_AUTHORING_PROFILE`), `/localization` (offline `i18next`), `/preview` (`captureUiPreview`) | `mountUi` returns a plain `UiResult` (`{ ok, value \| error }`, no `.unwrap()`); `installDecoder` returns a plain lease |

## Limits & Diagnostics

- Portable CSS rejects `position: sticky`, `display: contents`, `subgrid`, `:focus-within`, `text-overflow: ellipsis`, chained filters, `backdrop-filter` (without `browserExtensions`), remote `http(s)://` URLs, and OS system fonts (ship relative WOFF2/TTF companions via `@font-face`).
- Inspect live DOM/Blitz layout, computed styles, and hit targets via `inspectUi(host.uiRoot, { selector, point })` or `__forgeaxGameInspection.ui(request)`.
- For HUD FPS readouts in split-worker mode, subscribe to `subscribeBrowserFrameCompleted(gameHost.canvas, ...)` from `@forgeax/engine/app` (`event.presentation === 'ready'`) instead of main-thread `requestAnimationFrame`.
- Validate headless with `validateUiAuthoring({ sourcePath, html, css })` and verify real clicks across viewports with `forgeax project play <script> --require-ui --json`.
- See `packages/engine/examples/ui-mount.ts`, `packages/engine/examples/authoring-plugin-hud.ts`, and `packages/ui/README.md`.
