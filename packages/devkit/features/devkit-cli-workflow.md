# ForgeAX DevKit CLI & Live Observation

## Overview

`@forgeax/engine/devkit` provides the agent-first `forgeax` CLI (`pnpm exec forgeax <command> --json`) covering project scaffolding, asset verification, persistent headless dev hosting, multi-camera `dev look` PNG/luminance captures, `dev eval`, scripted `project play` browser verification, production builds, and release packaging.

## Minimal Usage

```bash
pnpm exec forgeax project check --json
pnpm exec forgeax dev start --headless true --json
pnpm exec forgeax dev look --hide-ui true --viewports 1280x720 \
  --cameras '[{"name":"hero","position":[10,6,14],"target":[0,2,0],"lens":{"fov":0.8,"near":0.1,"far":4000}}]' --json
pnpm exec forgeax dev look --view luminance --samples '[[640,360]]' --json
pnpm exec forgeax dev eval --revision <rev> --code '
  const r = await _import("@forgeax/engine/render");
  const rows = [];
  for (const row of world.query({ read: [r.DirectionalLight] }).unwrap()) {
    rows.push({ entity: row.entity, intensity: row.get(r.DirectionalLight).intensity });
  }
  return rows;
' --json
pnpm exec forgeax dev stop --json
```

Discover exact flags for any subcommand via `pnpm exec forgeax help --tree --json` or `pnpm exec forgeax help <path> --json`.

## Parameters & Defaults

| Command | Purpose | Key Rules & Defaults |
|:--|:--|:--|
| `project new <dir> --template empty\|game-3d` | Scaffold game outside Engine install | Omitting `--template` fails with `engine-template-required` |
| `api [query] [--facade <name>] [--search <term>] [--limit N]` | Exact public TypeScript `.d.ts` signature lookup | Resolves canonical `@forgeax/engine/<facade>` import path, dotted `typeof` members (e.g. `Materials.standard`), and related option types directly from installed declarations |
| `project check` / `asset verify` / `asset list` / `asset inspect <guid>` / `asset plugin inspect` | Static & asset closure checks | Validates Node/pnpm, manifests, registry or integrity-locked local `.tgz` `@forgeax/engine` installs, Pack GUIDs, and plugin root definitions |
| `dev start [--headless true] [--backend auto] [--rhi-capture true]` | Persistent warm dev owner | Headed by default; `--rhi-capture true` must be set at startup (cannot toggle on a running device) |
| `dev status [--detail]` / `dev reload` / `dev stop` | Owner health & lifecycle | Every observation returns a `revision`; reload invalidates prior revisions and entity refs |
| `dev look [--hide-ui true] [--viewports WxH,...] [--cameras '[…]'] [--view luminance] [--samples '[[x,y]]']` | Multi-camera look-dev & HDR probe | Waits for latest edit + reflection probes + 2 fresh frames; `lens.fov` MUST be vertical **radians** strictly in `(0, Math.PI)` (`live-look-invalid-camera` on invalid values); `--samples` reads up to 32 HDR/surface pixels |
| `dev eval --revision <rev> --code '<js>'` | Live inspection script | Async body with `world`, `renderer`, `assets`, `_import` in scope; `world.query({ read: [...] })` returns `Result<Query>` — call `.unwrap()` before iterating or calling `.forEach(...)`; `_import('@forgeax/engine/<facade>')` resolves public facades only |
| `dev find --name <n>` / `dev focus` / `dev camera set\|release` | Temporary observation camera | `find --limit` defaults to `20` (max `100`); makes no scene edits |
| `dev verify [--require-ui]` / `project play <script>` | Runtime & scripted input acceptance | Blocking single call; waits for `html[data-forgeax-input="open"]` and checks zero console/page/renderer errors |
| `project build` / `project preview` / `project package` | Production build & delivery | `package` supports `web-zip`, `single-html`, `tauri`, `native`, and `wechat` targets |
| `project view` / `dev profile` | Interactive View & CPU profiling | Opens ForgeAX View or captures timed JS/Worker CPU profiles |

## Limits & Diagnostics

- **Local Engine installs**: `project check` accepts both registry versions and integrity-locked `file:...tgz` tarballs without `.forgeax/engine-binding.json` (verifying SHA-512 lockfile integrity and virtual-store placement). Mutable local `workspace:*`, `link:`, and `file:<dir>` Engine checkouts still require an explicit healthy `.forgeax/engine-binding.json`.
- **Build-plugin app options**: Enable optional runtime addons (e.g. Water) from a `kind: 'plugin'` build plugin bound in `forge.json#roots.build` via `ctx.provide('devkitAppOptions', { water: true })`.
- **Worker frame budgets**: `package.json#forgeax.startupTimeoutMs` defaults to `null` (unbounded cold start); `frameTimeoutMs` defaults to `2000` ms steady-state.
- **Owner browser rule**: Only the owner browser page holds the App bridge token; extra tabs play normally and receive close code `4403` (`live-bridge-not-owner`).
- **Compact JSON**: Large fields are omitted by default (`omitted.fields`); pass `--detail` when needed. Always stop background daemons with `forgeax dev stop --json` when finished.
- See `packages/devkit/README.md` and `skills/forgeax-engine-authoring/references/api/play.md`.
