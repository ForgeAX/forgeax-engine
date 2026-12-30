# ForgeAX DevKit CLI & Live Observation

## Overview

`@forgeax/engine/devkit` provides the agent-first `forgeax` CLI (`pnpm exec forgeax <command> --json`) covering project scaffolding, asset verification, persistent headless dev hosting, multi-camera `dev look` PNG/luminance captures, `dev eval`, scripted `project play` browser verification, production builds, and release packaging.

## Minimal Usage

```bash
pnpm exec forgeax project check --json
pnpm exec forgeax dev start --headless true --json
pnpm exec forgeax dev look --hide-ui true --viewports 1280x720 \
  --cameras '[{"name":"hero","position":[10,6,14],"target":[0,2,0],"lens":{"fov":0.8,"near":0.1,"far":4000}}]' --json
pnpm exec forgeax dev look --view luminance --samples '[[640,360]]' --regions '[[0,0,320,180]]' --json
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
| `api [query] [--facade <name>] [--search <term>] [--wgsl [term]] [--limit N]` | Exact public TypeScript `.d.ts` signature, WGSL contract, & component default lookup | Resolves canonical `@forgeax/engine/<facade>` import path, dotted `typeof` members (e.g. `Materials.standard`), compact flat ECS `Component` field blocks with inline defaults (`= ...`), WGSL contracts (`--wgsl <symbol>`, `--wgsl list`, or `--search <pattern> --wgsl`), and related option types directly from installed declarations (`--docs` keeps JSDoc; `--values` prints runtime values for non-Component constants/objects; all batched text outputs stay `<= 8.8 KB` with clean omitted-symbol footers) |
| `project check` / `asset verify` / `asset list` / `asset inspect <guid>` / `asset guid <packageId> <key>` / `asset plugin inspect` | Static, GUID, & asset closure checks | Validates Node/pnpm, manifests, registry or integrity-locked local `.tgz` `@forgeax/engine` installs, derives deterministic Pack/plugin GUIDs (`asset guid`), inspects plugin roots (`asset plugin inspect`), and verifies Pack closure |
| `dev start [--headless true] [--backend auto] [--rhi-capture true]` | Persistent warm dev owner | Headed by default; `--rhi-capture true` must be set at startup (cannot toggle on a running device) |
| `dev status [--detail]` / `dev reload` / `dev stop` | Owner health & lifecycle | Every observation returns a `revision`. `dev look` automatically reconciles file edits and waits for live reload when needed, so a separate `dev reload` before `dev look` is unnecessary for normal edits; use `dev reload` to recover from a fault or force a reload (`dev reload` is idempotent on current fault-free inputs and returns `reused: true` or awaits an in-flight matching reload; `--force` refreshes the page without duplicating a matching backend build, and `--rebuild` forces a cold backend rebuild) |
| `dev look [--hide-ui true] [--viewports WxH,...] [--cameras '[…]'] [--flat-names] [--settle-frames N] [--view luminance] [--samples '[[x,y]]'] [--regions '[[x0,y0,x1,y1]]']` | Multi-camera look-dev & HDR probe | Automatically reconciles edited files, waits for live reload when needed, awaits reflection probes, and settles frames (`--settle-frames N` overrides the post-cut settle frame count). `lens.fov` MUST be vertical **radians** strictly in `(0, Math.PI)` (`live-look-invalid-camera` on invalid values). `--flat-names` writes `<name>.png` without viewport-size prefixes, and each camera entry accepts an optional `file` field to specify its exact output filename. `--view luminance` additionally writes an EV-stop pre-tonemap HDR heatmap PNG and JSON stats (`min`/`max`/`mean`, `bloomFraction`, `counts.{below,knee,above}`). `--samples` reads up to 32 pixels returning per-pixel pre-tonemap `hdr.{rgb,luminance,ev}`, `bloomClass`, and frontmost `entity`/`material`/`point` |
| `dev eval --revision <rev> --code '<js>'` | Live inspection script | Async body with `world`, `renderer`, `assets`, `_import` in scope; `world.query({ read: [...] })` returns `Result<Query>` — call `.unwrap()` before iterating or calling `.forEach(...)`; `_import('@forgeax/engine/<facade>')` resolves public facades only |
| `dev find --name <n>` / `dev focus` / `dev camera set\|release` | Temporary observation camera | `find --limit` defaults to `20` (max `100`); makes no scene edits |
| `dev verify [--require-ui]` / `project play <script>` | Runtime & scripted input acceptance | Blocking single call; waits for `html[data-forgeax-input="open"]` and checks zero console/page/renderer errors |
| `project build` / `project preview` / `project package` | Production build & delivery | `project preview` binds `http://127.0.0.1:<port>/` explicitly (matching `project play --release`, whose `--dist` defaults to `dist` — pass `--dist release` for custom `--out-dir release` builds); `package` supports `web-zip`, `single-html`, `tauri`, `native`, and `wechat` targets |
| `project view` / `dev profile` | Interactive View & CPU profiling | Opens ForgeAX View or captures timed JS/Worker CPU profiles |

`--regions` accepts 1–32 nonempty integer rectangles per view. Bounds are final PNG pixels from the top left, with `x1` and `y1` exclusive. Each rectangle must fit every view. `views[].regions` follows request order and is absent when omitted. The values come from the saved PNG bytes, including visible UI, independently of pre-tonemap `--samples` and `--view luminance`. Alpha is ignored.

| Field | Definition |
|:--|:--|
| `bounds`, `pixels` | Requested rectangle and pixel count |
| `meanLinearRgb`, `meanY` | Mean sRGB-decoded RGB and relative luminance Y with weights (0.2126, 0.7152, 0.0722) |
| `p10Y`, `p90Y`, `contrast` | Sorted Y at zero-based rank `floor(p × (pixels − 1))` for p = 0.1 and 0.9. Contrast is `(p90Y − p10Y) / (p90Y + p10Y)`, or `null` for a zero denominator |
| `meanOklabChroma` | Mean per-pixel `sqrt(a² + b²)` in OKLab |
| `meanAbsLumaResidual8` | Mean absolute difference between a pixel and the mean of its four axial neighbours in encoded 0–255 luma with the same weights. Neighbours may lie outside the rectangle. PNG edge pixels are excluded as centres, with `null` for no eligible centres |

## Limits & Diagnostics

- **Local Engine installs**: `project check` accepts both registry versions and integrity-locked `file:...tgz` tarballs without `.forgeax/engine-binding.json` (verifying SHA-512 lockfile integrity and virtual-store placement). Mutable local `workspace:*`, `link:`, and `file:<dir>` Engine checkouts still require an explicit healthy `.forgeax/engine-binding.json`.
- **Registry plugins with an Engine peer**. After `project engine use-local <checkout>`, run `project engine check` and `project check`. The latter follows the plugin's peer-qualified pnpm snapshot and verifies its virtual-store link and installed Engine version before applying the local binding. Install the game with pnpm so its manifest, lockfile and installation agree.
- **Imported component schemas**. Project-owned import manifests contribute their subasset kinds to the build closure. This registers the skinning vocabulary for scenes with imported skins even if only an external plugin references `Skin`. Unused shared libraries remain excluded.
- **Build-plugin app options**: Configure optional runtime addons (e.g. Water) and startup presentation from a `kind: 'plugin'` build plugin bound in `forge.json#roots.build` via `ctx.provide('devkitAppOptions', { water: true, startupUi: { loading: 'default' | 'none' | { html, css?, script? }, failure: 'default' | 'none' | { html, css?, script? } } })`. `startupUi.loading` and `startupUi.failure` each accept `'default'`, `'none'`, or an inline `{ html, css?, script? }` template (place JavaScript in `script`, not HTML `<script>` tags).
- **Worker frame budgets**: `package.json#forgeax.startupTimeoutMs` defaults to `null` (unbounded cold start); `frameTimeoutMs` defaults to `2000` ms steady-state. Run `pnpm typecheck` separately from cold `dev start` so TypeScript checking and initial dev-host startup do not compound inside one command timeout.
- **Owner browser rule**: Only the owner browser page holds the App bridge token; extra tabs play normally and receive close code `4403` (`live-bridge-not-owner`).
- **Compact JSON**: Large fields are omitted by default (`omitted.fields`); pass `--detail` when needed. Always stop background daemons with `forgeax dev stop --json` when finished.
- See `packages/devkit/README.md` and `skills/forgeax-engine-authoring/references/api/play.md`.
