# WeChat Mini Game Target & Host Adapters

## Overview

`@forgeax/engine/platform-wechat` provides WeChat Mini Game host facts, packaged catalog loading, native `WXWebAssembly` / WebGL2 graphics initialization, native audio/socket adapters, and Blitz GPU UI integration so ordinary ForgeAX games package and run cleanly on WeChat DevTools and physical phones.

## Minimal Usage

Build the WeChat Mini Game bundle from the game root using the Engine CLI (`pnpm exec forgeax help project package --json` for exact target flags):

```bash
pnpm exec forgeax project package --format wechat --json
```

```ts
import type * as platformWechat from '@forgeax/engine/platform-wechat';

type WechatSurface = typeof platformWechat;
void (undefined as unknown as WechatSurface);
```

## Parameters & Defaults

| Concern | Contract | Notes |
|:--|:--|:--|
| Packaging & catalog | Packaged Catalog + compressed binary/WASM closure | Produced by `forgeax project package` so WASM glue, Blitz UI, and asset manifests stay aligned |
| UI rendering | Portable `@forgeax/engine/ui` Profile on Blitz WASM | Browser-only `browserExtensions` fail explicitly (`ui-browser-extension-unavailable`); bundle WOFF2/TTF fonts as companions |
| Local execution & channels | Same-realm message channels and explicit execution scope | Avoid unsupported browser Worker assumptions on constrained Mini Game runtimes |
| Native audio, sockets & cache | Native WeChat audio, multiplayer sockets, and disposable remote disk cache | Configured through `@forgeax/engine/platform-wechat` adapters |

## Limits & Diagnostics

- Debug in the cheapest environment that reproduces the issue: desktop browser WebGL for gameplay logic, WeChat simulator for native Host/UI/bundle startup, and a physical phone for GPU drivers, touch, network, and frame-rate checks.
- Keep AppIDs, account state, QR images, and raw logs out of tracked sources.
- See `packages/platform-wechat/README.md` and `packages/devkit/README.md` for packaged catalog and WeChat DevTools workflows.
