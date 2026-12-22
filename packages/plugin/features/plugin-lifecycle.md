# Cordis Plugin Lifecycle & Effects

## Overview

`@forgeax/engine/plugin` exposes ForgeAX's native DeepSeek Cordis plugin runtime (`Context`, `Plugin.Object`, `ctx.effect`, `ctx.provide`, `ctx.inject`, `mountPluginAsset`). Game logic and engine subsystems assemble through plugins whose `ctx.effect` generators own deterministic setup and teardown across hot reload, worker rebuild, and disposal.

## Minimal Usage

```ts
import type { Plugin } from '@forgeax/engine/plugin';

export const myPlugin: Plugin.Object<{ speed: number }> = {
  name: 'my-game/movement',
  inject: ['world'],
  apply(ctx, config) {
    ctx.effect(function* () {
      const speed = config.speed;
      yield () => {
        void speed;
      };
    });
  },
};
```

## Parameters & Defaults

| API / Field | Role | Semantics |
|:--|:--|:--|
| `Plugin.Object<Config>` | Plugin descriptor | Declares `name`, optional `inject: [...]` service dependencies, and `apply(ctx, config)` |
| `ctx.effect(function* () { ... yield cleanup })` | Scoped resource lifecycle | Teardown yields run automatically in reverse order when the fiber disposes or hot-reloads |
| `ctx.provide(key, value)` | Service publication | Exposes typed services on the Cordis `Context` (e.g. `devkitAppOptions` in a `roots.build` plugin) |
| `startNativePlugin` / `mountPluginAsset` | Programmatic mounting | Starts a native plugin or mounts a Pack-cooked `kind: 'plugin'` asset onto a `Context` |
| `forge.json#roots` | Project entry selection | Selects `engine` (Worker/simulation), `frontend` (DOM/UI/WebAudio), `build` (build options), and `host` plugin GUIDs |

## Limits & Diagnostics

- Export small game behaviors directly from `*.pack.ts` (`plugins: true`, `kind: 'plugin'`); split complex logic into regular TypeScript modules imported by the Pack.
- Keep all entity spawns, system registrations, `assets.create`/`assets.load` handles, DOM nodes, and port listeners paired with `yield` cleanup inside `ctx.effect` so `dev reload` and `app.dispose()` leave zero leaks.
- Inspect cooked plugin `sourceKey` and definitions with `pnpm exec forgeax asset plugin inspect --json`.
- See `packages/engine/examples/authoring-plugin-hud.ts` and `packages/plugin/README.md`.
