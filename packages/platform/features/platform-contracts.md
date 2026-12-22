# Realm-Neutral Host Platform Contracts

## Overview

`@forgeax/engine/platform` defines the internal realm-neutral host clock, display surface, frame scheduling, and lifecycle contracts implemented by browser, WeChat Mini Game, and native desktop/mobile platform adapters.

## Minimal Usage

Internal platform SPI consumed by `@forgeax/engine/app` and host adapters:

```ts
import type * as platform from '@forgeax/engine/platform';

type PlatformSurface = typeof platform;
void (undefined as unknown as PlatformSurface);
```

## Parameters & Defaults

| Subpath | Role | Notes |
|:--|:--|:--|
| `@forgeax/engine/platform` | Core host clock, display geometry, and lifecycle SPI types | Realm-neutral; zero DOM or Node globals |
| `@forgeax/engine/platform/browser` | Browser host adapter implementation | Supplies `requestAnimationFrame` frame callbacks, canvas metrics, and page visibility events |

## Limits & Diagnostics

- Runtime packages must consume explicit host inputs through platform contracts rather than sniffing ambient globals or bundler environment variables (`pnpm check:runtime-boundaries`).
- See `packages/platform/README.md` for full SPI interfaces.
