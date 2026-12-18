---
name: forgeax-engine-cli
description: >-
  ForgeAX project CLI, authoring-operation, preview, and live-inspection entrypoint. Use when
  creating or validating games, running tools, managing plugins, capturing evidence, or inspecting a live engine.
---

# forgeax-engine-cli

[Simplified Chinese](SKILL.zh-CN.md)

## Quick contract

Run commands from the game root as `pnpm exec forgeax <path> ... --json` (or pass `--root <dir>`). Exact flags come from `forgeax help <path> --json` (`help --tree --json` lists the full command tree).

| Step | Command | Notes |
|:--|:--|:--|
| Validate setup | `project check` | Node/pnpm, manifest, dependencies, dry-cooks JSON assets |
| Unit/type checks | `pnpm test`, `pnpm typecheck` | `project test` runs the project test gate ([App skill](../forgeax-engine-app/SKILL.md)) |
| Assets | `asset verify`, `asset list`, `asset inspect <guid>`, `asset plugin inspect` | GUIDs, sidecars, Packs, closure, plugin root GUIDs |
| Start live game | `dev start [--headless true] [--backend auto]` | Persistent warm owner; headed by default; `--backend auto` prefers hardware |
| Status | `dev status [--detail]` | `phase`, `revision`, `url`, frame stats, `workers`/`execution` with `--detail` |
| Accept runtime | `dev verify [--revision <rev>] [--require-ui]` | Runtime acceptance gate; blocked means fail |
| Scripted playthrough | `project play <script>` | Real-input run in an isolated runtime |
| Screenshot | `dev capture [--output <png>] [--checkpoint <name>]` | Inspect the PNG file directly |
| Look-dev loop | `dev look [--hide-ui true] [--viewports WxH,...] [--cameras '[…]']` | Waits for latest edit + reflection probes + 2 fresh frames (`lens.fov` is vertical radians strictly in `(0, Math.PI)`) |
| HDR / Bloom probe | `dev look --view luminance`, `dev look --samples '[[x,y]]'` | Pre-tonemap luminance stops vs bloom threshold + per-pixel HDR/surface readback (up to 32 pixels) |
| Live evaluation | `dev eval --revision <rev> --code '<js>'` | Revision required; `_import('@forgeax/engine/<facade>')` resolves public facades |
| Camera / entity | `dev find --name <n>`, `dev focus --name <n>`, `dev camera set/release` | Temporary observation camera; no scene edits |
| Reload / stop | `dev reload`, `dev stop` | Reload invalidates old revisions and entity refs |
| Production build | `project build`, `project preview` | Builds and serves verified `dist/` over HTTP |
| Release package | `project package [--format web-zip\|single-html\|tauri\|native] [--output <file>]` | Only when release packaging is requested |
| Interactive viewer | `project view`, `backend status`, `backend stop` | Opens interactive scene & asset inspection view |

- **Revisions & readiness**: Every observation returns a `revision`; pass `--revision` to `eval` (and optionally `verify`). Live commands automatically wait for self-resolving reloads/rebuilds within `--ready-timeout-ms` (default `120000`; `0` fails immediately).
- **Worker frame budgets**: `package.json#forgeax.startupTimeoutMs` (DevKit default `null`, unbounded) and `package.json#forgeax.frameTimeoutMs` (default `2000` ms steady-state; cold-start scene population and material shader compilation automatically use the startup budget).
- **Canvas resolution**: Configure `devkitAppOptions.canvasPixelRatio` (positive finite scale or `'device'`; omitted defaults to `1`).
- **Owner browser rule**: Only the owner browser page holds the App bridge token (`dev status.url` omits the token; other tabs play normally and receive close code `4403` / `live-bridge-not-owner`).
- **Compact JSON**: Large fields are omitted by default and listed in `omitted.fields`; pass `--detail` when needed. Errors carry `code`, `expected`, `hint`, and `detail`.

## Look-dev loop and live inspection

Keep one warm `dev start --headless true --json` owner during lighting/material/camera iteration:

```bash
pnpm exec forgeax dev start --headless true --json
pnpm exec forgeax dev look --hide-ui true --viewports 1280x720 \
  --cameras '[{"name":"hero","position":[10,6,14],"target":[0,2,0],"lens":{"fov":0.8,"near":0.1,"far":4000}}]' --json
pnpm exec forgeax dev look --view luminance --samples '[[640,360]]' --json
pnpm exec forgeax dev stop --json
```

- `dev look` camera contract: `{ name?, position, target, up?, lens?: { fov?, near?, far? } }`. `lens.fov` MUST be vertical radians strictly in `(0, Math.PI)` (convert degrees via `deg * Math.PI / 180`), `near > 0`, `far > near`; invalid values fail fast with `live-look-invalid-camera`.
- `dev eval`: use `_import('@forgeax/engine/render')` (always `@forgeax/engine/<facade>`, never internal `@forgeax/engine-*` packages). Canceling a wait does not terminate already-running code; `dev reload` or `dev stop` tears down the runtime.
- `dev find` / `dev focus`: `find --limit` defaults to `20` (max `100`); `focus --name` requires an exact unique name (use `--ref` from `find` when ambiguous).

## Browser compositor capture

For gameplay acceptance (`project play <script>`):
1. Wait for `html[data-forgeax-input="open"]` before sending input when the host publishes it.
2. Drive real keyboard/mouse inputs and set `document.documentElement.dataset.forgeaxCaptureReady = '<checkpoint>'` before calling `capture(name)`.
3. Run `project play` / `dev verify` as one blocking call; never poll in a loop.

## External builds and packaging

- `project build --json`: runs strict production bundling and emits `dist/` plus `dist/forgeax-dist.json` artifact digests.
- `project preview --json`: serves `dist/` over local HTTP for production verification.
- `project package`: supports `web-zip` (static web archive), `single-html` (self-contained offline HTML bundle), `tauri`, and `native` targets; inspect exact flags with `forgeax help project package --json`.

### rhiCapture: single-frame capture

For unexplained or shader-level rendering defects (never for routine delivery):
1. Start the owner with `pnpm exec forgeax dev start --headless true --rhi-capture true --json` (`rhiCapture` attaches at device creation and cannot be toggled on a running device).
2. Reproduce the target view (`dev camera set` / `dev look`).
3. Capture one GPU frame with `pnpm exec forgeax rhi capture --json`, then inspect passes, bindings, shaders, and readback textures via [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md).
4. Stop the capture owner (`dev stop --json`) when done.

### CPU profile artifacts

Capture timed JS/worker CPU profiles via `dev profile` (check `forgeax help dev profile --json`) when investigating CPU stalls or frame-time regressions.
