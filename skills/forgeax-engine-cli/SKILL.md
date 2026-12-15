---
name: forgeax-engine-cli
description: >-
  ForgeAX project CLI, authoring-operation, preview, and live-inspection entrypoint. Use when
  creating or validating games, running tools, managing plugins, capturing evidence, or inspecting a live engine.
---

# forgeax-engine-cli

[Simplified Chinese](SKILL.zh-CN.md)

## Quick contract

Covers routine game work; stop here unless a task needs a section below. Run from the
game root as `pnpm exec forgeax <path> ... --json`. Exact flags come from
`forgeax help <path> --json` (`help --tree --json` lists all); take inputs from that help output.

| Step | Command | Notes |
|:--|:--|:--|
| Validate setup | `project check` | Node/pnpm, manifest, dependencies |
| Unit/type checks | `pnpm test`, `pnpm typecheck` | `project test` runs the project test gate; rules and physics run in Node with `createGameTest` ([App skill](../forgeax-engine-app/SKILL.md)) |
| Assets | `asset verify`, `asset list`, `asset inspect <guid>` | GUIDs, sidecars, Packs, closure |
| Start live game | `dev start [--headless true] [--backend auto]` | Optional warm owner; headed by default |
| Status | `dev status` | `phase`, `revision`, frame, unfinished eval; `stopped`/`unreachable` |
| Accept runtime | `dev verify [--revision <rev>] [--require-ui]` | The acceptance gate; blocked means fail |
| Scripted playthrough | `project play <script>` | Same gate on a real-input run in its own runtime |
| Screenshot | `dev capture [--output <png>] [--checkpoint <name>]` | Open the PNG; a path is not evidence |
| Look-dev loop | `dev look [--hide-ui true] [--viewports WxH,...] [--cameras '[…]']` | After each light/material/camera edit: waits for the edit, returns the PNG and its size |
| Bloom / HDR | `dev look --view luminance`, `dev look --samples '[[x,y]]'` | Pre-tonemap luminance heat map in stops vs the bloom threshold; HDR value + frontmost surface under pixels of the returned view |
| Inspect live state | `dev eval --revision <rev> --code '<js>'` | Revision required; `_import()` for tokens |
| Observe | `dev find --name <n>`, `dev focus --name <n>`, `dev camera set/release` | Temporary camera, no scene edits |
| Reload / stop | `dev reload`, `dev stop` | Reload invalidates revisions and refs |
| Production output | `project build`, `project preview` | Serves verified `dist/` over HTTP |
| Release | `project package [--format web-zip\|single-html\|tauri\|native] [--output <file>]` | Only when release is requested |

- Observations return `revision`; pass it to `eval` (optionally `verify`) so stale
  runtimes fail. Disk edits invalidate the runtime; `dev reload` after dependency or Engine changes.
- Service upkeep is only `dev start`/`dev stop`; `look`/`capture`/`verify`/`eval` start
  the owner on demand with the same results.
- Errors keep `code`, `expected`, `hint`, `detail`; repair the named owner. When a result
  lists `omitted.fields`, add `--detail` only if a decision needs them.
- For an explicit browser resolution policy, the project's native build root can
  provide `devkitAppOptions.canvasPixelRatio` (positive finite scale or `'device'`).
  Omission stays 1x. Canvas width/height limits are ceilings, not requested output
  dimensions; inspect completed-frame extents on the target device before reporting 720p.
- `dev status` only reports; `dev start` with other browser options replaces the owner.
  `--backend auto` prefers hardware and reports any software fallback.
- Playthrough scripts: wait for `html[data-forgeax-input="open"]` before the first input
  when the host publishes it, then write checkpoint names to
  `document.documentElement.dataset.forgeaxCaptureReady` for `capture(name)`; see
  [Browser compositor capture](#browser-compositor-capture).
- Evidence comes from the owner browser only; hand over the `dev status` URL. Never drive
  another tab for acceptance: it may be backgrounded, and its `live-bridge-not-owner` is expected.
- Run `project play`/`dev verify` blocking in one call with a large exec yield; never poll.
- Hard rendering failures only (never for delivery): `dev start --rhi-capture true`,
  reproduce, `rhi capture`, then [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md).

> [!IMPORTANT]
> **forgeax is the Engine command entry.** Discover commands progressively with forgeax help;
> forgeax help --tree --json returns the complete structured command tree. ToolContribution, ToolClient,
> and ToolRun are internal composition contracts behind the CLI, not additional product entries.

Run `forgeax project view --json` from the game root for interactive scene and
asset review. Open the returned URL and confirm the selected project and its
readiness. Use the same root with `forgeax backend status` and `backend stop`.

`--json` output is compact by default: large owner fields are summarized and listed in
`omitted.fields`. Add `--detail` only when a decision needs one of them, for example
`project build --detail --json` for every artifact digest (also in `dist/forgeax-dist.json`)
or `dev status --detail --json` for the full execution report.

For difficult or unexplained rendering failures, start with
[`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md). Use live
control to reproduce and capture the failing frame; let tape evidence select
further state queries and the repair owner.

## Persistent live control

Run commands from a game project root, or pass `--root`. The live owner keeps
one actual game running between CLI calls. Use `help dev` for discovery.

```bash
forgeax dev start --headless false --json
forgeax dev find --name Player --json
forgeax dev focus --name Player --distance 6 --json
forgeax dev camera set --position '[8,6,8]' --target '[0,1,0]' --json
forgeax dev capture --json
forgeax dev camera release --json
forgeax dev stop --json
```

Observation commands default to the current runtime. Every successful
observation returns its `revision`; pass `--revision` to require that exact
runtime on the next command. Reload or World replacement invalidates old
revisions and entity refs. `find` returns refs usable with `focus --ref` when
names are ambiguous. Focus frames the selected subtree from Renderer bounds using the current camera projection; `--distance` overrides automatic distance. `focus --name` uses an exact name and never chooses the
first duplicate. `find --limit` defaults to 20 (maximum 100).

Live commands absorb self-resolving readiness states instead of failing:
a runtime being replaced after an edit or reload, a startup generation
superseded by a save during its compilation, a replaced World, or another
eval or capture still running. `--ready-timeout-ms` bounds the wait (default
120000; `0` returns the original error immediately). A result after waiting
carries `waitedMs` beside the `revision` it ran against; a failure after
waiting adds `detail.waitedMs`. A failed runtime with unchanged or unreadable
inputs, an eval past its caller wait (`live-eval-continuing`) and invalid
arguments fail without waiting; a stopped owner returns `live-not-running`. A startup superseded by newer inputs reports
`live-startup-superseded: <cause>` in status `error` until its replacement is
ready. A disconnected caller is never admitted later. Waiting never
re-targets a pinned identity: when the runtime of a `--revision` or `--ref`
is replaced, the command returns `live-revision-stale` with the current
revision. `eval`, `camera set`, `camera release` and `focus` are retried only
when rejected before execution; observations without a pinned revision re-run
against the replacement runtime. `dev start` against an owner that is still
starting, waiting or reloading waits within the project startup budget; it
replaces a dead, failed, stale or differently configured owner.

`dev eval --revision <revision> --code '…'` requires a revision because
arbitrary code can hold old entity handles.
Canceling its wait does not stop already-running code; reload/stop destroys
its execution environment. Camera control is temporary: set/focus acquires
an observation camera, get reports `control`, and release returns control to
the game. These operations do not save scene edits.

The App bridge belongs to the page the owner launched. The owner mints a
token per opened page and passes it only in that page's URL; `dev status.url`
omits it. Any other page served by the same Vite (a human tab, your own
Playwright script opening `dev status.url`) runs the game normally, but the
owner refuses its bridge connection with close code `4403`
(`live-bridge-not-owner`); that page logs one warning and does not reconnect.
If the owner page itself is reloaded, its newest instance takes over: the
displaced socket is closed with `4409` (`live-bridge-displaced`) and its pending
calls fail at once with `live-app-bridge-disconnected`. `dev reload` mints a new
token, so pages from an earlier generation are refused. `dev` commands therefore
keep targeting the owner page while other pages play.

### Look-dev loop: `dev look`

For lighting, material, fog, post and camera work, keep one `dev start --headless true`
owner and run `dev look --hide-ui true --json` after every edit; use `project play` only
for gameplay acceptance. The look waits for the edited revision (`waitedMs`), the
startup fade, the first capture of every `ReflectionProbe` (up to 30 s; a non-zero
`pendingReflectionProbes` means glossy surfaces in the PNG still reflect the skylight
alone) and two fresh frames, then captures in the owner's warm page: one view
per `--viewports` (`WxH[,WxH...]`, headless only) x `--cameras` (fixed
`{name?, position, target, up?, lens?}` poses, released afterwards). Each view
returns its `name`, PNG path (`screenshot`) and pixel `width` and `height`. A look only
captures: it does not judge the picture or report renderer state, so open the PNG, then
edit and look again. When no new frame arrives the look fails with
`live-look-frame-stalled`; read runtime and renderer state from `dev status` or `dev verify`.

`--view luminance` also writes `<view>-luminance.png` and `.json`: the Renderer's
linear HDR frame before exposure and tonemapping (the values bloom thresholds),
false-coloured in whole stops around the camera bloom threshold, the smoothstep knee
hatched, plus min/max/mean and the shares below, in the knee and above. Use it to
see which surfaces actually feed bloom. `--samples '[[x,y],...]'` (up to 32) takes pixels
of each returned view PNG and adds `samples` to that view: each pixel's HDR `rgb`,
`luminance`, `ev`, bloom class and weight, and the frontmost surface under it (entity,
path, mesh, material slot with emissive values, world point). Samples are read through
the same camera and size as the PNG they belong to, so a look with `--cameras` samples
those cameras and a look without samples the current view. The HDR value is the composited pixel; the entity is only the
nearest surface, so behind smoke or glass it names the transparent layer, not the
light source.

`dev capture` returns PNG and JSON report references with absolute paths and
digests. Default artifacts live in the user's data directory and survive
stop or temporary-project deletion. `--output` selects an explicit PNG path;
relative paths resolve against the project. `--checkpoint` waits for an exact
game-provided ready marker; it is not an image label and is unnecessary for
ordinary screenshots. The frame number confirms a submission before capture,
not the exact frame represented by the PNG.
Validated captures also wait for the startup cover to become hidden within
the capture deadline before accepting DOM pixels. Observation keeps the current
surface, including startup or failure diagnostics.
A white or transparent canvas under a working HUD is usually a renderer error: the JSON
then carries `rendererError` (`code`, `message`, `frame`, `framesAgo`, `count`),
`pixels.rendered: false` with `pixels.reason: "renderer-error"` and a one-line `hint`; the
development host also logs each distinct renderer error once as a console warning. Follow
`forgeax-engine-rhi-debug` from that error instead of guessing at materials or lights.

The default `--backend auto` prefers hardware and allows software fallback;
status reports the requested policy, actual backend, and fallback reason.
Explicit `hardware` or `software` must match the selected adapter. Stop an
existing owner before changing its browser options. Headed live windows use
the native display density; fixed-size capture keeps its declared resolution.

Use `--headless true` for unattended operation and `--workers '{}'` for automatic
Engine, Render and eligible Kernel Workers. Override individual fields with
`auto`, `true` or `false`, such as `--workers '{"kernels":false}'`; inspect actual
`workers` decisions in status. Omitted `workers` selects auto for Engine, Render and Kernel Workers, including newly created projects. Declare DOM/UI entries as `realm: "frontend"` (Node backend plugins use `host`) and gameplay as `realm: "engine"`; `{"engine":false}` runs the same bootstrap locally. `dev reload` rereads project inputs;
Live periodically checks author file metadata and checks again around operations
and reloads, independent of filesystem event delivery. Direct disk edits invalidate
the runtime; failed input reads block observation until recovery. `revision` is a
runtime identity, not a disk-content digest or an atomic multi-file snapshot.
Installed dependencies and generated output are excluded; explicitly reload after
changing installed Engine/dependency builds. `dev status`
reports stopped when no owner is registered, and unreachable when an existing
owner cannot be contacted; it never silently replaces that owner.

## Authored-game acceptance

After game edits, select the delivery scope in the generated game `AGENTS.md`
**Run, test, build, and release** section. Inspect `dev status` and capture reports for
readiness/errors, view the screenshot and drive core input. Verify served `dist`
when the selected scope needs production output; a local playable handoff does not
authorize publication or stress/performance work. `project preview` serves files;
browser behavior still needs observation. `plugin-startup-failed` fails even with an active root;
repair the named descendant and verify a fresh session. Keep original pinned-release,
new-release, and post-fix evidence distinct when diagnosing across releases.
Use the game's local-playable evidence table for completion and blocked-check handling.
Run `dev verify --json` (or `engine.run.verify`; `--revision` pins one execution) for
runtime acceptance; `dev capture` preserves observations and is not that gate.
`project play <script> --json` applies the same runtime gate to the final frame of a
scripted real-input playthrough in its own temporary runtime, with no revision.
Evidence from a different execution diagnoses the owner; it does not accept the
user's delivery target.

## Route by intent

| Intent | Entry |
|:--|:--|
| Build an external forge.json game into static output | `forgeax project build --root <project> --base <url> --out-dir <dir> --json` |
| Install Engine and its CLI | `npm install -g @forgeax/engine` |
| Create from an Engine template or initialize an existing project | `forgeax project new [dir] --template empty\|game-2d\|game-3d` / `forgeax project init` / `forgeax project check` |
| Install/verify project-local Engine skills | `forgeax project skill install` / `forgeax project skill verify` |
| Package a hosted Web ZIP including Engine runtime (large JSON documents zstd-stored; `--compress=false` keeps plain JSON) | `forgeax project package --format web-zip [--output release/game-web.zip] [--compress=false]` |
| Build native WebView installers | `forgeax project package --format tauri --platform windows\|macos\|linux\|android\|ios --json` |
| Build a native desktop installer with the Engine's own Host: Windows x64 MSI (the default platform on every build host) or Apple Silicon DMG | `forgeax project package --format native --platform windows --publisher <name> --version <x.y.z> --node-dist <dir> --vc-runtime <dir> --json` / `forgeax project package --format native --platform macos --arch arm64 --bundle-id <reverse.dns.id> --version <x.y.z> --node-dist <dir> --json` |
| Export a Tauri project for another host | `forgeax project package --format tauri --platform ios --prepare-only --json` |
| Create a single-HTML offline candidate | `forgeax project package --format single-html --output release/game-offline.html --json` |
| Browser compositor screenshot including Canvas and HTML/Shadow DOM | `forgeax project capture --backend auto --require-ui --output <png> --json` |
| Headless software compositor capture | `forgeax project capture --headless true --backend software --require-ui --output <png> --json` |
| Drive a scripted playthrough and verify the final frame in one command | `forgeax project play scripts/playthrough.mjs [--require-ui] --json` |
| Compose a custom browser session with multiple checkpoints | `node <scenario.mjs>` + `createBrowserCapture(root).open()` / `session.capture()` |
| Discover commands and arguments | `forgeax help [path] [--tree] [--json]` |
| Execute build/resource-preview/authoring operations | `forgeax project ...` / `forgeax asset ...` / `forgeax rhi ...` / `forgeax profile ...` / `forgeax preview analyze` |
| Scaffold/inspect plugin assets or select roots | `forgeax asset plugin create\|inspect` / `forgeax project root set` |
| Query or mutate live World/Renderer | `forgeax dev eval --revision <rev> --code '<js>'` |
| Analyze an offline RHI tape | `forgeax-engine-rhi-debug` |

Tauri packaging requires a new output directory (`--output`, default
`release/<id>-tauri-<platform>`). Desktop builds run on the matching OS; iOS needs
macOS, Xcode/XcodeGen and signing; Android needs JDK and Android SDK/NDK.
`--prepare-only` seals and exports the project without native tools. Generated
`pnpm build:<platform>` scripts initialize mobile targets and forward Tauri flags.
Use these package-manager scripts for mobile builds; direct Node invocation loses
the generated IDE callback entry. Windows/Android use the packaged Host's exact
loopback origin; retain its IPC scope and Android loopback-only network policy.
Android's document uses the registered native `forgeax.localhost:<port>` origin;
keep it aligned with the real Worker listener. Test cold restarts and startup
state as well as frame progress; an error overlay can coexist with a live Renderer.
Separate ForgeAX export/build work from platform-tool setup and human consent.
Account login, signing credentials, phone trust/Developer Mode and initial keychain
prompts remain operator prerequisites; configured platform tools can automate
later signing and deployment. ADB testing and ordinary APK installation differ;
iOS developer testing and App Store/TestFlight installation differ. Describe
agent-assisted installation/shortcut setup separately from engine capability.
See the platform setup guide.
Check Android ELF and APK alignment for 16 KB pages before device acceptance.
Native packages are under `artifacts/`; the result distinguishes prepared/built
and leaves runtime acceptance `not-run`. Run the packaged desktop smoke separately
(60 completed frames and Host cleanup); Android/iOS require device acceptance.
An occluded WebView reports `visibility: hidden` and runs no scripts or frames.
On macOS the smoke Host turns off WKWebView occlusion detection, so it runs in a
locked or covered session (`native.occlusionIgnored` in the report); elsewhere,
keep the window on screen.
The macOS `native` format calls `/usr/bin/lipo`, `codesign` and `xcrun`, which
require the Xcode licence to be accepted on the build host.
See [DevKit Tauri contract](../../packages/devkit/README.md) for signing and output paths.

> [!IMPORTANT]
> `project new` requires an explicit template (`--template game-3d`, `--template game-2d` or `--template empty`). game-2d is a playable 2D platformer on 2D physics with Node gameplay tests and a browser playthrough. Targets must be outside the Engine installation; its root/subdirectories return `project-target-inside-engine`. `project init` handles existing external projects.

> [!IMPORTANT]
> game-3d copies a runnable third-person reference with scene content, visible objects/colliders, character/material/animation packs, and UI. Read its generated README before retaining, adapting, replacing, or removing content; update scene, runtime code, and pack references together.

Project creation uses the template from the installed Engine and pins that Engine
version in the generated project. Keep the project lockfile with the game source.

For project operations, composition, preview evidence, and optional service acceleration, read
`references/authoring-operations.md` when those tasks apply.

Resource preview operations are Engine-owned host-realm plugins. Discover the exact request with
`forgeax help asset preview --json`; `forgeax asset preview --kind material --guid <guid> --json`
selects the existing material preview operation. Material, mesh, texture, VFX and scene subjects are
supported. To look at a scene without playing, use
`forgeax asset preview --kind scene --guid <guid> --json` (GUIDs from `forgeax asset list --type scene --json`):
it renders the SceneAsset through its authored camera without running gameplay. Mesh framing derives from the asset
AABB; texture preview uses an aspect-preserving unlit presentation. A Standard material result also
carries `sampledTextureBudget` (`limit`, `required`, `transmission`, `conflicts`) at the portable
16-texture limit; `transmission: "exceeded"` means refraction drops on 16-texture devices.
`forgeax dev start` runs the source-development asset path. `forgeax project preview` verifies and
serves built `dist/`; it does not start a source-development server. Live control and next-frame RHI capture need the owning dev/run session for the same project. A static browser picture alone cannot accept those commands. Offline RHI summary/inspect retain their artifact identity; GPU replay/read additionally require the named native provider.

## Browser compositor capture

> [!IMPORTANT]
> This development visual-evidence path supports available browser adapters through backend auto.
> Select `--headless true` without X11; select `--backend software` for software validation. A missing monitor does not require a software adapter. Ordinary preview, player paths, and
> release acceptance do not silently switch to software.

```bash
forgeax project capture --backend auto --require-ui \
  --output artifacts/capture/game-ui.png \
  --width 1280 --height 720 --wait-ms 4000 --json
```

The command uses the source-development host, adds Xvfb on Linux without DISPLAY, and calls real Chromium
page.screenshot(). The PNG includes Canvas, ordinary HTML, and open
ShadowRoot UI; canvas pixel reads/toDataURL omit DOM UI. The adjacent JSON sidecar
records GPUAdapterInfo, Chrome version, X display, lavapipe ICD, canvas/UI witnesses, and
console/page errors. A visible Engine fatal diagnostic fails capture even with retained
frame pixels and no browser errors; the report preserves it in `runtime.fatalError`.
Only an accepted image is written to `--output` (or the default `artifacts/` path). A
rejected capture (fatal/startup page, loading frame, flat canvas) and the provisional
witness go to `.forgeax/diag/<same relative path>` as `*.failure.png`; `error.detail.output`
names that file.
--require-ui requires a game UI child beneath the generated host's #game-ui;
Engine/browser ShadowRoots do not count as game UI. A game that mounts no UI fails with
`browser-capture-ui-missing`; omit --require-ui for a canvas-only game.

backend auto falls back to software when a WebGPU adapter is unavailable; hardware requires a non-software adapter;
software pins SwiftShader/lavapipe-compatible flags.
The CLI waits for non-flat canvas pixels before additional --wait-ms settling. A uniform black frame fails even
when Canvas, adapter, and ShadowRoot exist. Sidecar pixels record canvas-only sampled
luma range; witness screenshots temporarily hide non-canvas elements, preventing HUD color changes from
masking a black 3D frame. The final PNG still includes full page composition.

Browser context fixes viewport/screen, DPR 1, sRGB, light color scheme, en-US, UTC, and waits for
document.fonts.ready. Projects must bundle the same Web fonts; system font fallback cannot define layout/color
parity.

Use --deterministic for local/remote pixel or color comparisons. The CLI opens ?forgeaxCapture=1;
App retains the submitted frame facts on canvas.forgeaxFrameProgress after an actual renderer submission
and dispatches forgeax:frame-submitted on Canvas as a future-only notification. The CLI reads the snapshot
and waits for a non-flat canvas crop before accepting the game's
`document.documentElement.dataset.forgeaxCaptureReady = 'true'` checkpoint. Before readiness, the game must pin
random seed, logical frame, state, and project fonts. Viewport, DPR, and elapsed time alone do not establish parity.

### Scripted playthrough

`forgeax project play <script> --json` is the default interaction loop: it starts a
temporary game and a private sandboxed browser, waits for the first ready frame with
`html[data-forgeax-input="open"]`, calls the module's default export with the play helper,
then applies the `dev verify` gate to the final frame (no fatal, no console/page errors,
non-uniform canvas, healthy execution; `--require-ui` adds a `#game-ui` child). No
`dev start`, `--revision`, polling or hand-written readiness waits are needed.
Each strict capture gets 15 seconds by default. A longer numeric
`package.json#forgeax.frameTimeoutMs` can extend it up to 120 seconds.
Startup is a fixed cost per play: `timings.openMs` is the play's own Vite runtime (Pack
cooking for Packs the project added or changed, often 10–30 s, else a few seconds; the
browser launches meanwhile), `timings.readyMs` the Engine's startup until input opens.
Every play gets an empty browser profile; Pack products and Vite's optimized
dependencies (`.forgeax/play/vite`) carry over, so cover several checks in one script.
Pack products are keyed by content and Engine release, not location: a copied project
keeps them with its `.forgeax/ddc`, `project new` starts with the template's and Engine
Content's products shipped in the Engine package, and `FORGEAX_BUILD_CACHE_DIR` shares them between projects.

See the compiled playthrough script example in [`playthrough.ts`](../../packages/engine/examples/playthrough.ts) (new `empty` projects also include an editable `scripts/playthrough.mjs`).

The helper is `PlayContext` from `@forgeax/engine/devkit`. Its full signatures are generated from source in
[api/play.md](../forgeax-engine-authoring/references/api/play.md)
(also `pnpm exec forgeax help project play --json`).

Helpers: `step(name, run)`, `state(read?)`, `waitFor(predicate, { read, timeoutMs })`,
`advance(seconds, { stepSeconds, read })`,
`keyboard.press(key)`, `keyboard.hold(keys, ms | predicate)`, `mouse.click/move(point)`,
`mouse.look(dx, dy)` (pixels of `movementDelta`; sent directly under pointer lock),
`mouse.drag(from, to, { button })`, `screenshot(name)`, `reload()`, `wait(ms)`, the raw `page`
and the run's abort `signal`. `press` and `click` hold until three more Engine frames complete.
`state` reads `gameHost.gameProjection.registerRead({ id, read })` (the id defaults to the
only read). Script `console` output goes to the report, keeping `--json` stdout one document.
The default result (at most 900 bytes, plus up to 2400 bytes of `warnings`) has `passed`, step count, bounded `state`/`returned`,
screenshot paths, `rendered`, error counts, `warnings` (script usage: a `mouse.move` under
pointer lock, a `mouse.click` that hit page content instead of the canvas or a control; nothing
judges how a frame looks, so open the screenshots) and the report path under
`artifacts/play/<script path>/` (for example `artifacts/play/scripts/playthrough/play.json`);
the failure screenshot is a diagnostic under `.forgeax/diag/artifacts/play/<script path>/`;
`--detail` returns the full report. `warnings` has one shape in the success value, the failure
`detail` and `play.json`: `{ kind, count, screenshots, message, others? }` per kind, in the order
first seen, `message` the first occurrence with its cause and fix whole; the compact forms list at most
four kinds, six screenshot names and no `others`, and `moreWarningKinds` counts the rest. On `--timeout-ms` (`play-timeout`) or cancellation
(`tool-run-cancelled`) helpers reject and the browser closes; a synchronous infinite loop in the
script cannot be interrupted. A press lasts three frames; use `keyboard.hold(key, ms)` when a game
distinguishes tap from hold. `advance` pauses the App, steps whole frames of explicit game
time (default 1/60 s, at most 0.1 s per frame, 600 s and 36000 frames per call), resumes and
returns `state`; frames before the last run the World update only (`advance(180)` takes about
a second) and the last one renders. `{ render: true }` draws every stepped frame, for logic that
reads the submitted picture (GPU picking, submitted terrain height). It sends no input (held keys
stay held per stepped frame) and fails as
`play-step-failed` reason `advance-invalid` or `advance-failed`. Use `play.advance` for any in-game timer, day/night cycle or long wait instead of `play.wait`/long `waitFor` timeouts. Failures are `play-script-invalid`, `play-not-ready` (`busy` included), `play-step-failed`
(with `step`, `action`, failure screenshot, state, first browser error), `play-timeout` and
`play-runtime-failed` (`detail.reason`: `fatal`, `renderer-error` (the report keeps `rendererError`), `browser-errors`, `flat-canvas`, `ui-missing`,
`execution-unhealthy`, `execution-unavailable`, `final-frame-timeout`). The unchanged `empty`
template draws no content, so its example reports `flat-canvas` until the game renders;
`dev verify` rejects the same scene for its missing camera. Headless or unfocused Chromium rejects pointer lock; script mouse-look
through a game control path such as `mouse.drag(a, b, { button: 'right' })`.

Agent contract: `project play` usually takes 1–3 minutes; wait for it in a single call (use
your shell tool's longest wait) instead of re-checking it; use `play.advance` for any in-game
timer. stdout prints one JSON result when it ends; stderr prints a start line and the
expected duration (the previous run of the script), then at most one progress line per 30 s,
also while queued. Give the harness a timeout of at least
21 minutes at default budgets (14 for one play, up to 7 more when queued), or lower
`--timeout-ms`. Plays of one project run
one at a time under `.forgeax/play/lock.json`: a second play waits (one stderr line,
`timings.lockMs`) and fails as `play-not-ready` reason `busy` (naming the holder and lock
file) after one play budget; an invalid script fails at once. `--viewports` (default
`1280x720,1280x600`) runs the script in the first viewport, then resizes and applies the
final-frame gate to a screenshot per further viewport; look at those screenshots for
HUD text that overlaps, clips or hides behind panels.

For a worker-backed in-repository release example, see `apps/showcase/tide-gate-09`. Its standard `forgeax project build` entry preserves the selected worker policy. Run its `smoke:browser` script after building for landmark recall, walking and final-frame validation.

`project play <script> --release [--dist <dir>] [--headers isolated|none]` runs the same playthrough against the built
static release, so development and release testing share one script: iterate on the dev runtime
(with `--time-scale`), then run that script once with `--release` as the check of the built
output. It does not replace the development runs. Run `forgeax project build` first (a missing
build is `play-not-ready` reason `release-missing`); play serves that distribution on its own
loopback server to a private browser without development WebGPU flags. `--headers isolated`
(default) sends the `project preview` COOP/COEP/CORP headers; `--headers none` sends none, like a
plain static host (`crossOriginIsolated` false, so the App runs its non-isolated path). Use `none`
when the game will be served by an ordinary static host; the result's `headers` names the mode. Every request to a host other than this machine is blocked and listed in the report's
`externalRequests`; any such request fails the run as `play-runtime-failed` reason
`external-request`. Input, `page`, screenshots, `--viewports`, `--require-ui` and the final-frame
gate (no fatal, no browser errors, non-uniform canvas) work as in development. A release build
keeps the read-only projection the game registers with `registerRead`, so `state`, `waitFor` and
predicate holds work unchanged (that data is visible in a shipped build). It omits the development
host, so `advance` fails (`advance-failed`), execution health is not checked, and `--time-scale`
and `--session` are refused (`tool-invalid-args`). Guard `advance` with `play.release` (true under
`--release`); otherwise the one script runs in both.

For a custom composition, reuse one `createBrowserCapture(root)` session (`browser.open({ backend: 'auto', deterministic: true, requireUi: true, outputDir })`, drive `session.page`, call `session.capture(name)`, and close both session and browser in `finally` — see [`packages/devkit/README.md`](../../packages/devkit/README.md)); repeated one-shot capture restarts the page and World.

Before the first real input after a page load or reload, wait for
`document.documentElement.dataset.forgeaxInput === 'open'` (`html[data-forgeax-input="open"]`): the
generated startup owner sets it with the first ready frame, its 150 ms fade does not block input, and it
stays `closed` while loading or after a fatal startup error. A game state or HUD read alone can precede
that frame.

Games write checkpoint names to document.documentElement.dataset.forgeaxCaptureReady. capture('arena') waits
for the Engine frame signal, exact marker, and non-flat crop before compositor capture. session.page retains native Playwright input and
assertions without another DSL. DevKit owns Vite/Xvfb/Chrome lifetime, stabilization, PNG/evidence,
and ordered run.json. Node/Bun programs return only JSON-safe values and release their own
Pages/sessions in finally.

| Path | Backend | Evidence boundary |
|:--|:--|:--|
| Dawn/Node smoke | Mesa lavapipe | GPUTexture readback without DOM. |
| forgeax project capture --backend auto | Chrome hardware, software fallback when unavailable | Final Canvas + DOM/Shadow DOM composition. |
| forgeax project capture --backend software / persistent Engine command-client session | Chrome SwiftShader, headless or Xvfb | Final Canvas + DOM/Shadow DOM composition; persistent sessions retain game state across captures. |

> [!CAUTION]
> Software pixels support screenshot iteration and deterministic regression, not physical GPU performance, vendor-driver compatibility, HDR displays, or release acceptance.

## External game static builds

```bash
forgeax project build --root ./games/my-game \
  --base /games/my-game/ \
  --out-dir ./website-staging/games/my-game \
  --json
```

| Input | Contract |
|:--|:--|
| `--root` | External game directory containing `forge.json` and its entry; defaults to current working directory. |
| --base | Hosting URL prefix passed to Vite, Pack index, and runtime resource URLs. |
| --html-head | Project-relative HTML head fragment applied before Vite and distribution sealing; use for platform script integration instead of editing dist afterward. |
| --out-dir | Dedicated derived directory, resolved relative to project and cleared before build. |
| --json | Complete artifact/digest closure corresponding to forgeax-dist.json. |

For platform integration, locate the emitted `assets/index-*.js` page entry in
`index.html`; `engine-*` files are internal groups. Keep sealed names and bytes
intact instead of renaming chunks after the build.

For loading/failure customization, set the build root's
`ctx.devkitAppOptions.startupUi`; each of `loading` and `failure` accepts
`'default'`, `'none'`, or `{ html, css?, script? }`. Use inline/data-URI resources
before game modules load. Read the DevKit README "Project-owned loading and
failure screens" for the `screen` state/actions and native portability boundary;
keep readiness and input ownership in Host.

DevKit owns generated hosts, Vite, shader/Pack cooking, and dist manifests.
`forge.json#roots` selects plugin assets; DevKit compiles static program tables and installs
native Cordis Fibers. Configuration belongs to Pack. Discover authoring with `help asset plugin`
and `help project root set`. Source and configuration updates compile before replacing the session.

## Web game delivery

```bash
forgeax project package --format web-zip --json
forgeax project package --format web-zip --output release/my-game-web.zip --json
```

package rebuilds production output with relative base URLs, verifies every forgeax-dist.json size/SHA-256,
then emits the selected format; web-zip is the default. The ZIP root contains
index.html, hashed JS/WASM, shader manifest, pack index, and cooked assets, including Engine runtime.
It excludes Engine source, node_modules, authored source, and remote debugging services.

| Action | Entry | Evidence |
|:--|:--|:--|
| Local development | forgeax dev start | HMR/development catalog, not release evidence. |
| Local acceptance | forgeax project preview | Serves verified dist over HTTP. |
| Build Web release | forgeax project package --format web-zip | release/*-web.zip and SHA-256; JSON reports `files` and `bundles`. |
| Share with players | Upload ZIP to HTTPS static/HTML-game hosting | Players open the URL, not index.html directly. |

Browser `project build` and both package formats share Pack artifact preparation in Asset Bundles: one Pack never splits across
Bundles, bytes shared by several Bundles are stored once, and streaming artifacts keep their
files. Group Packs that load together with the build root's
`ctx.devkitDelivery = { bundles: { <name>: ['<source path prefix>/'] } }`; unmatched Packs
fall into automatic Bundles of at most 8 MiB. Build `dist/` preserves diagnostic Catalog fields and
cook receipts; packaging omits them and reuses existing encoded Bundle entries. Catalog, Pack,
shader and pipeline documents use the same Codec reader; read delivered files through that Codec. See the DevKit README section
"Player Asset Bundles".

> [!CAUTION]
> The HTTP(S) requirement applies to web-zip: its index.html cannot be opened through file://.
> single-html is an explicit alternative artifact; file:// is supported only after its acceptance gate below passes.

## Single-HTML offline delivery

```bash
forgeax project package --format single-html \
  --output release/my-game-offline.html --json
```

single-html and web-zip share project facts, relative-base production builds, and
complete forgeax-dist.json verification. DevKit then embeds real entry/dynamic modules, Engine/Kernel
Workers, WASM, Pack, Shader, media, and fonts into one HTML outside dist, with
an adjacent release/my-game-offline.html.sha256. JSON html.path, HTML SHA-256,
distManifestSha256, and embeddedAssets identify the candidate; acceptance/promotion use that same absolute path.

Pass generic checks before running the game's own gameplay scenario:

| Layer | Required proof |
|:--|:--|
| Structure | One HTML closes the verified dist resources, without adjacent JS/CSS/Worker/WASM files. |
| Offline | Target Chrome opens file:// with zero HTTP(S) requests, failed requests, or missing resources. |
| Engine | No console/page errors; correct Canvas size, real submission/non-flat output, functioning Worker/WASM/Pack/Shader. |
| Playability | Project scenario proves input, state changes, and key gameplay; readiness or Canvas existence is insufficient. |

browser.open({ target: { kind: 'single-html', path }, launchProfile: 'release' }) reuses browser
lifecycle for generic checks. The release profile omits unsafe flags such as --allow-file-access-from-files.
If target hardware/headed Chrome is unavailable, preserve the candidate and completed evidence, mark player conditions
not-run, and keep single-file player acceptance on target hardware/headed Chrome evidence, not software screenshots or HTTP preview.

## Live evaluation (`forgeax dev eval`)

Use `forgeax dev eval --revision <rev> --code '<js>' --json` (with `revision` from `dev status`) to inspect or mutate the live Engine World (including Engine Worker). Inside `eval`, five live roots are injected: `world`, `renderer`, `assets`, `rhiCapture` (only when started with `--rhi-capture true`), and `profiler` (when enabled).

Import component tokens with injected `_import('<facade>')` using public `@forgeax/engine/<subpath>` specifiers (bare `import` syntax is unavailable inside `eval`):

```bash
forgeax dev eval --revision <rev> --json --code \
  "const { Transform } = await _import('@forgeax/engine/scene'); const q = world.query({ read: [Transform] }).unwrap(); return Array.from(q, (r) => ({ entity: r.entity, pos: Array.from(r.get(Transform).pos) }));"
```

- Return JSON-serializable values.
- A caller timeout stops waiting without aborting an already admitted script (`live-eval-continuing` shows `unfinishedEval` in `dev status`; `dev reload` or `dev stop` resets the session).
- `eval` executes directly without a denylist (development only; production builds omit the remote server).

### rhiCapture: single-frame capture

For games, prefer `forgeax dev start --rhi-capture true` followed by `forgeax rhi capture --json`, then analyze offline with `forgeax rhi summary`, `rhi inspect`, `rhi read`, and `rhi timing` (see [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md)). Embedded hosts can invoke `rhiCapture.captureFrame()` directly inside `eval` and persist `capture.value.bytes` alongside its digest.

### CPU profile artifacts

When the host enables `profiler`, start a bounded capture (`profiler.startCapture({ frameLimit: 120, eventLimit: 1024 })`), finish it, save the JSON artifact, and inspect offline with `forgeax profile summary|frame|phase --artifact <file> --json`.

### Further reading

- GPU frame capture & pass analysis: [`forgeax-engine-rhi-debug`](../forgeax-engine-rhi-debug/SKILL.md)
- Remote protocol & error details: [`packages/remote/README.md`](../../packages/remote/README.md)
