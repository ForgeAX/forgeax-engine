---
name: forgeax-engine-app
description: >-
  ForgeAX App assembly, worker policies, and browser frame ownership. Use when
  bootstrapping a game, selecting time or worker policy, wiring plugins/input/profiling,
  or diagnosing execution and rebuild reports.
---

# forgeax-engine-app

[Simplified Chinese](SKILL.zh-CN.md)

> **`createApp` is a host adapter, not a second scheduler.** It measures one native host delta, calls `world.update(deltaSeconds)`, then draws. Game behavior belongs in ECS `Update` or `FixedUpdate` systems.

## One-screen takeoff

Import browser construction from `@forgeax/engine/app/browser` (the root `@forgeax/engine/app` entry requires an explicit borrowed `platform`, `renderer`, and `world`). Browser `createApp` creates the World, renderer, default plugins, browser input backend, and frame loop; `app.start()` arms the browser loop after the factory `Result` succeeds. Register systems on `Update` / `FixedUpdate` and read `Time` / `FixedTime` resources from ECS. See the compiled example in [`app-takeoff.ts`](../../packages/engine/examples/app-takeoff.ts).

## Configuration route

Declare project settings in a build configuration plugin providing `devkitAppOptions.configuration`; see [App configuration](../../packages/app/README.md#engine-configuration). Use `app.configuration.setQuality` for quality preset/group updates. A texture-residency change returns `configuration-recreate-required` before hot fields apply, and switching `settings.rendering.renderPath` requires recreating the App with the new configuration.

## Render and recovery route

The app host follows `RenderScene -> Standard Pipeline -> DeviceScope -> FrameReceipt`. For system ordering, use exported tokens (`PhysicsSync`/`PhysicsSimulation` around fixed motion, `InputFrameStartScan` before camera input, `WaterSceneReconcile`/`WaterBuoyancy` from `@forgeax/engine/water/scene` when using Water). Keep the same `defineSystem` token for registration and removal.

Renderer recovery follows `renderer.state() -> renderer.inspect() -> renderer.recover() -> FrameReceipt`:
- App only admits frames while the renderer is `alive`. Under `device-lost` / `recovering`, World update freezes when co-located or waits for a replacement Render Worker.
- After renderer replacement, re-read `app.canvas` if you bound caller-owned DOM listeners.
- `recover()` is single-flight; `faulted` requires dispose + recreate; `disposed` is terminal. Branch on `RenderError.code` (`expected`, `hint`, `detail`).
- Display consumers can subscribe via `subscribeBrowserFrameSubmitted(canvas, listener)` for frame/output mapping.

For mounted HUD layout and actions, see [`forgeax-engine-ui`](../forgeax-engine-ui/SKILL.md).

CSS-sized drawing buffers default to a 720-pixel short side on Android and iOS
browsers, preserving the canvas aspect ratio without multiplying by DPR. Desktop
browsers default to one physical pixel per CSS pixel. An explicit
`canvasPixelRatio` overrides either default; use `1` for CSS resolution or
`window.devicePixelRatio` for device resolution. Render's
authored `DynamicResolution` remains a separate opt-in. Device texture limits
still clamp the resulting physical extent proportionally.

Choose `animation: { cadence: 'fixed' }` at App assembly when using skeletal
motion. Ordinary DevKit projects forward that same option through
`forgeax dev start --animation '{"cadence":"fixed"}'` and
`forgeax project build --animation '{"cadence":"fixed"}'`; public
`startLiveDev` and `buildCommand` accept `animation` unchanged. Main and Worker
use one App-installed animation owner. A Pack behavior must consume it rather
than installing a second playback plugin with a different cadence.

## Worker execution

Pass `execution: { bootstrap, workers }` to `createApp` (omitted worker policies default to `'auto'`), call `start()`, and inspect `app.execution.report()`. See `startWorkerApp` in [`app-takeoff.ts`](../../packages/engine/examples/app-takeoff.ts).

| Need | Action |
|:--|:--|
| Default parallel execution | Omit `workers`; inspect each `report.workers` decision |
| Fixed skeletal animation | Set `animation: { cadence: 'fixed' }` and World fixed time; App forwards the Animation-owned POD to Host/Engine Worker, including rebuild. Add the motion plugin without duplicating default animation. |
| Require a worker | Set its policy to `true`; handle `app-execution-worker-unavailable` |
| Disable independent rendering | Set `render: false`; configure the co-located Renderer |
| WebGPU adapter cannot be acquired | Keep `auto`; usable Worker WebGL2 remains eligible. Inspect `report.capabilities.workerWebGpu` for admission and `report.render.capabilities.backendKind` for the actual backend |
| Shared numeric kernels | Leave `kernels: 'auto'`, serve COOP/COEP and inspect actual `kernelDispatch` |
| Host-only bootstrap | Set `engine: false`; leave dependent policies auto or false |
| Immutable native local carrier | With `engine: false`, pass the same-graph `localBootstrap` entry to preserve decoder/component identity; retain `bootstrap` as the Worker URL. See the [execution contract](../../packages/app/README.md#worker-execution). |
| Partial Kernel write | Call `app.execution.rebuild()` and use the new World identity |
| Fixed presentation rate (e.g. 30 FPS) | `app.execution.setFrameRateLimit(30)`; `null` removes it. Admission stays on display callbacks and World time is unchanged |
| Select render backend (startup-only) | Set `rendering.renderBackend: 'auto' \| 'webgpu' \| 'webgl2'` or pass `?forgeax-render-backend=webgpu\|webgl2\|auto` in the browser host URL; switching requires reload |
| Measure presented Render FPS | Subscribe on the browser canvas with `subscribeBrowserFrameCompleted` from `@forgeax/engine/app` and count `event.presentation === 'ready'`; do not measure Render FPS from ECS `Update` ticks (in split-worker mode, `Update` keeps ticking while rendering is GPU-bound) |

World and Assets stay in the Engine Worker. With `render` enabled, a child owns
Renderer/WebGPU; source plugins inject World/Assets and use bootstrap
`configureRenderer` for GPU setup. Declare Feature implementations through the
bootstrap. Native Worker and Host display callbacks serve one frame demand; the
first callback cancels the other lease. A delayed Worker clock does not hold a
live Host clock, and frame credit, input sampling and time remain Host-owned.
A healthy split session continues simulation with full Render slots. Level
visibility and physics membership wait for a frame admitted for a picture.
The next picture uses the latest World state and resets temporal history.
Kernel workers receive eligible shared numeric spans, independently of render
placement. Their initialization and module preflight inherit App `startupTimeoutMs`;
the first source frame uses that same startup policy. Later source admissions retain
their `frameTimeoutMs` bound, and running kernel dispatch retains its own deadline.
Missing isolation disables auto kernels only. Canvas/assemble calls
without a bootstrap explicitly construct local objects and remain local. DevKit generates that bootstrap for ordinary projects automatically; both templates therefore default to auto with browser UI (`roots.frontend`) and Engine gameplay (`roots.engine`) assets. `roots.host` remains the resident Node backend.
Use the [App contract](../../packages/app/README.md#worker-execution) for placement,
recovery and the report schema, and [ECS](../forgeax-engine-ecs/SKILL.md) for kernel eligibility.

When a host temporarily hands the presentation surface to another carrier
(for example, a disposable Play iframe or Tauri WebView), use
`await app.releaseSurfacePreserveWorld()` before mounting the new owner and
`await app.restoreSurface()` after it is destroyed. This preserves the exact
Edit World and Renderer identity; `app.stop()` and `renderer.dispose()` are
not relocation APIs. `app.stop()` only stops frame scheduling; `app.dispose()`
drains the plugin realm and releases the renderer.

## WebGPU stub for GPU-less CPU diagnostics

`createApp(canvas, { gpuStub: profile })` installs App's WebGPU stub in the main
realm before execution capability probing and forwards the profile to the Engine
and Render Workers, which install it before their Renderer exists. Worker WebGPU
counts as available, so the selected topology matches a GPU host. Generated hosts
map `?forgeax-gpu-stub=1` to `DEFAULT_WEBGPU_STUB_PROFILE`. CPU attribution only;
see [WebGPU stub](../../packages/app/README.md#webgpu-stub) and the [performance skill](../forgeax-engine-performance/SKILL.md#qualify-allocation-and-performance-evidence).

## Optional CPU profiling

Attach `@forgeax/engine/profiler` (`createProfiler()`) to `createApp(..., { profiler })` or renderer assembly when a bounded CPU artifact is needed (`profiler.startCapture({ frameLimit, eventLimit })`, then `capture.value.finish()` — see [`app-takeoff.ts`](../../packages/engine/examples/app-takeoff.ts) and [`packages/profiler/README.md`](../../packages/profiler/README.md)). The default is off: no profiler means no capture records or profiler-owned event objects.

Read `profiler.phaseCatalog` for the App/Render owner relation. Use
`validateProfileCapture` and `buildProfileModel` from the profiler package for offline analysis;
do not recreate phase lists or turn this capability into an ECS, GPU, UI, or RPC surface.

## Load timeline

Loading is recorded by default at negligible cost; nothing needs to be attached.
Mark game milestones with `markLoadTimeline('home-ready')` / `markLoadTimeline('map-ready')`
from `@forgeax/engine/app` in any realm, and read every realm with
`await collectLoadTimeline()` or `globalThis.__forgeaxLoadTimeline.collect()`.
Record kinds and limits: see [Load progress](../../packages/app/README.md#load-progress) and the [performance skill](../forgeax-engine-performance/SKILL.md#drive-the-optimization).

## Render-owned evidence boundary

Render inspection and profiling are the evidence boundary. App exposes the
renderer `inspect` and `observe` projections and forwards the opt-in profiler;
it does not define a timing controller, timestamp vocabulary, or
membership-specific option.

`gpuPassTiming` is a transparent option projection to Runtime and Render. The
App does not admit the capability, own the `frameId`, create a timing session,
or own a `FrameReceipt`; it only keeps the existing realm and worker gate. The
Render route is `gpuPassTiming` opt-in -> `draw()` receipt ->
`observe(receipt, { include: ['timings'] })` -> status/code/hint. Membership
timing remains producer-specific and is not generic accepted evidence. Link to
the Render contract and validator before adding any new diagnostic surface.

## Renderer feature assembly

When a producer owns an optional render contribution, pass it through the
single renderer assembly seam: `createRenderer(canvas, { features: [feature] })`. Game-author code uses the public umbrella
facades (`@forgeax/engine/<package-directory>`); the physical
`@forgeax/engine-*` names are repository ownership units for package source and
tests. `RenderFeature` and its plan declarations come from
`@forgeax/engine/render` (and `createFullscreenRenderFeature` from `@forgeax/engine/render/authoring`); `createRenderer` comes from `@forgeax/engine/runtime`. See [`render-pipeline.ts`](../../packages/engine/examples/render-pipeline.ts) and the [RenderFeature producer contract](../../packages/render/README.md#renderfeature-the-producer-seam).

`createApp(canvas, { outputColorSpace: 'display-p3' })` forwards the same option unchanged,
including under Worker execution. App owns no colour policy: read the negotiated result, or the
structured sRGB fallback, from `renderer.inspect().output.colorSpace` in the Renderer's realm.

### Declarative graphics and recovery

For a producer that needs graphics or compute, declare resources (`graphics-program`, buffers, targets) and passes inside `feature.plan(data, context)` using `@forgeax/engine/render` declarations and register the feature through `createRenderer(canvas, { features })`. The host derives opaque GPU resources and graph access from this declaration.
The producer owns extracted facts; it never receives a device, encoder, queue,
or submit callback.

Use `renderer.inspect()` and the single `renderer.subscribe()` stream as the
recovery surface. Branch on the closed `RenderError` code and read its
structured detail; do not parse console messages or import a private assembly
seam. Call `renderer.recover()` after device loss and treat `disposed` as
terminal. `renderer.dispose()` is idempotent.

For terminology and the public context boundary, use
[`@forgeax/engine/render`](../../packages/render/README.md) and its
[`declarative feature plan`](../../packages/render/src/features/plan.ts).
For the runtime host contract, use
[`packages/runtime/README.md`](../../packages/runtime/README.md). For code-first
GPU particles, use [`packages/vfx/src/render/README.md`](../../packages/vfx/src/render/README.md).

## Frame-loop contract

Each frame has one host-owned sequence:

```text
measured deltaSeconds -> world.update(deltaSeconds) -> renderer.draw({ source: lease })
```

`createApp` measures the delta once. A `World` owns time integration, fixed-step catch-up, and `Time` / `FixedTime` resources. Do not add a callback list, app-owned elapsed clock, app-side time clamp, or a second requestAnimationFrame loop.

The frame loop reports a failed world update or draw through `app.onError`. It does not swallow structured failures.

Native startup Hosts with screen UI return `ui-only` from `sceneAdmission` until the
existing root activation transaction commits. This submits UI-only pending frames
even after shader initialization. Return `scene` to admit the primary source,
and withdraw it on failure; take readiness from this return value, not from Camera
presence or opaque UI pixels.
The same App loop keeps World updates, UI, input, and Reload alive. Subscribe via `app.onError((error) => ...)` before `app.start()`, and tear down the listener before `app.stop()` (see [`app-takeoff.ts`](../../packages/engine/examples/app-takeoff.ts)).

## Time policy wiring

Canvas-form callers pass `time: { fixedDeltaSeconds, maxStepsPerUpdate, maxDeltaSeconds }` to `createApp(canvas, { time })` (see [`app-takeoff.ts`](../../packages/engine/examples/app-takeoff.ts)); the policy lives with the World, not with App.

`Time.delta` is the validated variable delta, `Time.elapsed` is its accumulated time, and `FixedTime` exposes the fixed delta, tick count, and truncation metrics. Read those resources in systems. `FixedTime.droppedSeconds` and `FixedTime.droppedUpdates` report a capped catch-up; they are not an invitation to restore an app-level clamp.

For the assemble form (`createApp({ platform, renderer, world, plugins })`), the host constructs `new World({ time })` first and its policy stays authoritative.

## Callback deletion migration

The former `registerUpdate` callback surface is deleted. Convert variable-rate callbacks into named `Update` systems reading `Time`, and deterministic simulation into `FixedUpdate` systems reading `FixedTime` (see [`app-takeoff.ts`](../../packages/engine/examples/app-takeoff.ts)). Use schedule edges or sets for ordering; never recreate an app callback queue.

## Input and plugin wiring

For ordinary gamepad dual-rumble, read `feedbackTarget` and `dualRumble` from the
frozen gamepad reader, then use the optional `GamepadFeedback` World resource
under `GAMEPAD_FEEDBACK_KEY`. Poll its bounded results and branch on admission
capacity. Host input owns the actuator; App transports POD through existing
Worker frames. Read the [Input feedback contract](../../packages/input/README.md#gamepad-feedback)
for target fencing, replacement, cancellation and native timeout. API completion
does not establish physical vibration; acceptance needs a real controller.

The canvas form inserts the input backend and activates the input scan on `Update` before user systems. User systems read the frozen `InputSnapshot`; they do not install gameplay DOM listeners.

Pointer-lock FPS / mouse look (reference: `templates/game-3d/assets/camera/camera.pack.ts`):

- Gate from the Engine realm with `gameHost.setPointerLockAllowed(allowed)` (send it on
  change, e.g. `allowed = phase === 'playing'`). The Host requests the lock on the next
  trusted canvas click; gameplay never calls `requestPointerLock` or listens for DOM events.
- The gate defaults to allowed. A cursor game (top-down, RTS, tower defense, UI-driven)
  closes it once with `gameHost.setPointerLockAllowed(false)` in its plugin `apply`; the
  latest command is the effective state whenever the browser input backend is created,
  including during Worker startup and after canvas replacement.
- Consume `input.mouse.movementDelta` and fire buttons only while
  `input.mouse.pointerLocked`; the click that acquires the lock is not a shot. Clicks while
  locked keep the lock, so left-button fire is safe.
- Treat `pointerLocked` turning false (Esc, window blur, tab hide) as pause; resume
  needs a new click. Browsers refuse a relock shortly after a user Esc, so close the
  gate for about one second after a loss instead of relying on the refusal.
- A refusal is `app-pointer-lock-failed`, recoverable: the game keeps running unlocked
  and the next click retries. Never route it to a fatal handler.
- Hover and click on world entities: add `Pickable` from `@forgeax/engine/runtime/picking` to the entity (or the root of a model) and read the `PointerTargets` resource in a system ordered `after: [PointerTargetSet]`. Each pointer reports `entity`, `held` and the one-frame facts `entered`, `left`, `pressed`, `released`, `clicked`; do not rebuild that memory from `pick` and mouse buttons. A cursor game must close the lock gate first, because a locked cursor points at nothing. See [Pointer targets](../../packages/runtime/src/picking/README.md#pointer-targets).
- A game crosshair must admit touch gameplay as well as pointer lock; touch mode
  does not acquire a mouse pointer lock.
- A third-person orbit needs no camera math of its own: `@forgeax/engine/scene` exports
  `integratePointerLook`, `cameraRelativeMove`, `orbitClearDistance` and `stepOrbitFollow`.
  Pass them `movementDelta`, the follow target and a physics ray, then write the result
  with `setTransformLookAt` ("Camera rigs" in `packages/scene/README.md`).
- Desktop touch overlays (look pad, virtual stick) must not cover the canvas under the
  cursor, or they swallow the locking click; hide them unless the last pointer was touch.
- Declare controls once as actions: `yield installInputMap(world, map)` in the Engine
  plugin, then read `input.action(name)` / `input.getVector(...)`. Bind keys by position
  (`{ type: 'code', code: 'KeyW' }`), gamepads, and on-screen controls
  (`virtualAxis`, `virtualButton`). UI writes those through `gameHost.virtualControls`
  (`setAxis`, `addAxis`, `setButton`, `reset`); no port protocol is needed
  ("On-screen controls" in `packages/input/README.md`).
- World state for the HUD and UI commands for the World go through one typed
  channel: `defineGameChannel<State, Command>(name, { command: guard })` in a shared
  file, `channel.publish(host.port).set(state)` in the Engine plugin (call every
  frame; it posts only on change) and `channel.subscribe(host.presentationPort ?? host.port)`
  in the UI plugin. Do not hand-write `postMessage` shapes
  ("Game channel" in `packages/app/README.md`).
- Persist progress through `gameHost.saves` with a declared format:
  `defineGameSaveFormat<Data>({ version, schema, migrations })`, then
  `format.read(host.saves, slot)` / `format.write(host.saves, slot, data)`. Raise
  `version` and add `migrations[previous]` whenever the stored shape changes
  ("Game saves and save formats" in `packages/app/README.md`).

Read `INPUT_SNAPSHOT_RESOURCE_KEY` inside an `Update` system (`input.keyboard.downCode('KeyW')` / `input.keyboard.down(...)`, `input.mouse.movementDelta.x` / `.y`, scalar `input.mouse.wheelDelta`, `input.mouse.button(0)`), use `row.mut(Component)` (not read-only `row.get(Component)`) for scalar writes and call `world.markComponentChanged(cameraEntity, Transform)` after in-place TypedArray camera writes in Split-Worker mode, and compose optional capability packages such as physics and audio as native Cordis plugins (`inject`, `provide`, `ctx.effect` cleanup) installed via `createApp(..., { plugins })` or `app.pluginContext.plugin(...)`. See [`app-takeoff.ts`](../../packages/engine/examples/app-takeoff.ts) for verified input and plugin wiring.

`app.stop()` only stops frame scheduling. `app.dispose()` drains the Cordis realm and then releases simulation/Host/renderer ownership. An assemble-form host supplies its own World, renderer, input backend, and plugin set explicitly; the App still owns the Context it assembled around them.

## Boundaries

- `createApp` returns `Result`; handle `.ok`, `.error.code`, and `.error.hint` before starting.
- `createRenderer` is lower level. A host using it directly owns `world.update(deltaSeconds)` and `renderer.draw` itself.
- The app owns browser lifecycle and error fan-out; the World owns game scheduling and time.
- A demo that freezes after migration exposes an engine or schedule integration failure. Fix the engine or schedule integration instead of a demo-side callback or manual loop.

For exact option, Result, lifecycle, input, and renderer contracts, read `packages/app/README.md`, `packages/app/src/types.ts`, and `packages/app/src/internal/frame-loop.ts`.

## Simulation inspection

Pass already-created, ready simulation participants to `createApp`; App
registers them with the World and exposes one read-only inspection summary.
Use `app.simulationInspection()` for participant/readiness, baseline, trace,
report, tolerance, and structured error diagnostics. The schema is
`packages/app/schema/simulation-inspection.schema.json`.

App does not define record/schema/component state or restore policy. Preview and
Remote only consume the summary through existing read/eval paths. Expose only the summary; restore/replay actions and raw World, Rapier, or Web Audio objects stay out of transport.

## Gameplay tests without a browser

`createGameTest({ plugins })` builds a World with the scene hierarchy, the
input scan and the plugins you pass, and no renderer, window or assets. It is the
same World, schedules and plugin realm a running game uses, so a rule written as
a system or a `world` / `physics` plugin runs unchanged.

See [the verified gameplay test](../../packages/engine/examples/game-test.ts) for
installing a game plugin and Rapier, pressing a key, advancing 60 fixed steps,
checking the player's position, and disposing the test World.

| Member | Meaning |
|:--|:--|
| `world`, `context` | The World and its plugin realm (`context.plugin(...)` adds more) |
| `input` | Scripted input: `press`, `release`, `setButton`, `addMovement`, `addWheel` |
| `step(frames = 1)` | Runs that many updates of exactly one fixed step; a failed update throws |
| `dispose()` | Disposes every plugin in reverse order |

Run these with `pnpm test` or `forgeax project test`. They cover rules and
simulation only. Plugins that need a canvas, loaded assets, UI or audio are not
activated by it, and pixels, loading and browser input still need `project play`
and `dev verify`; a passing gameplay test never replaces those.

## Plugin asset authoring

Create functional Packs: export small native behaviors from the same file, and split
complex implementations into ordinary TypeScript modules. Follow the
[Plugin contract](../../packages/plugin/README.md): persistent definitions live in
Pack, and schema-v3 project `roots` select their GUIDs. Use `asset plugin inspect`
to check sourceKey and definitions, then inspect native Fiber state to confirm
activation. Verify a new session after code or configuration changes; engine and
frontend effects own scene and DOM cleanup respectively. For source reuse, read
`help asset source import` or `help asset source clone` and transfer the author closure.
