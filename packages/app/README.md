# @forgeax/engine-app

## Contract

- **Owns** the frame loop and the execution layout: it drives a World and a Renderer on
  the main thread or in Engine and Render Workers, admits frames and reports their
  progress. `createApp(canvas, options, bundler)` from `./browser` is the browser entry;
  `.` is host-neutral and takes native host facts from the caller.
- **Lifecycle**: `start()`, `pause()`, `stepFrame(dt)` and `stop()` return a `Result`.
  `app.execution.report()` is the current frame, Worker and fault state.
  `app.execution.inspectRenderer({ fields })` reads renderer facts from whichever thread
  owns the Renderer.
- **Entries** are the `exports` of [package.json](package.json): `.`, `./browser`,
  `./configuration`, `./host-adapter` and `./texture-view`; `./internal` serves other
  Engine packages. Games import through `@forgeax/engine`.
- **Below** are topic notes in the order they were added, not a reading order. Start from
  [Frame-loop responsibility](#frame-loop-responsibility),
  [Worker execution](#worker-execution) and [Level streaming](#level-streaming).

When an Engine Worker stops on a gameplay system error, the Host exposes
`app-system-update-failed` with the qualified system name and original cause.
The World remains poisoned after a possible partial write and must be rebuilt
before execution resumes. Shared kernel failures retain their kernel name.

## Engine configuration

Build configuration plugins provide `devkitAppOptions.configuration` through the
existing build root. See the [game-3d configuration plugin](../../templates/game-3d/assets/project-configuration.ts).
Generated Hosts resolve device facts and saved quality choices before canvas
sizing, Worker selection, World, Renderer and audio construction.

| Declaration | Owner and meaning |
|:--|:--|
| `settings.presentation` | Host drawing-buffer ratio and output color space |
| `settings.execution` | Worker policies, task pool size and publication capacity |
| `settings.assets` | AssetRegistry content capacity per owned Registry |
| `settings.audio` | Independent Host cache/pending and source publication limits |
| `settings.simulation` | World time, animation cadence and physics solver inputs |
| `settings.rendering` | Render requirements, view limits and distinct resource capacities |
| `quality` | A device recommendation or low/medium/high preset, then explicit group changes |
| `deviceProfiles` | Single-parent inheritance, explicit matches/priorities and quality ceilings |

```ts
const result = await createApp(canvas, {
  configuration: {
    settings: { rendering: { renderPath: 'deferred' } },
    quality: { base: { kind: 'device-default' } },
  },
}, hostAdapter);
const app = result.unwrap();
await app.configuration?.setQuality({
  base: { kind: 'preset', preset: 'medium' },
  groups: { textures: 'high' },
});
const status = app.configuration?.inspect();
```

Constructor bindings, bootstrap modules, callbacks and native objects stay in the
Host. An explicit `configurationHost` supplies facts and optional preference
storage. Browser defaults read the observable platform without guessing a model,
and use the URL pathname as the default preference scope. Generated project Hosts
use `createBrowserConfigurationHost(projectId)` with the stable project identity.
Built-in Host storage uses `createEngineConfigurationStore` to save versioned
user intent; unavailable storage or invalid saved data reports a warning and
uses project defaults. Explicit custom stores retain their error contract.
WeChat supplies its actual platform/model and project-scoped storage. Its inherited `Default` baseline keeps
the existing 720 scene short-axis policy, including custom descendants of IOS or
Android; Browser gets no new DPR or 720 cap.

`resolveEngineStartup` is the pure composition entry. Device settings are merged
root-to-leaf, then project settings. A saved/project preset replaces device group
defaults; explicit groups follow. Inherited `maximumQuality` ceilings cannot be
relaxed by a child. Missing parents, cycles, duplicate definitions, ambiguous
matches, unknown fields and invalid owner parameters fail before construction.
`rendering.qualityLimits` retains precise ceilings; it cannot increase a tier's
work. Definitions, constructor plans and realm copies are immutable.

> [!IMPORTANT]
> `inspect().applied` means owners accepted the parameters. Match its revision to
> `rendering.submittedRevision` and `completedRevision` for actual ready scene
> evidence. Loading/UI-only and old-revision pictures cannot acknowledge a change.
> Texture mip residency is constructor-only: a request that changes it returns
> `configuration-recreate-required`, applies no hot fields, exposes `pendingRestart`
> and saves the next-start choice. Restoring device defaults cancels that request.
> `settings.rendering.renderPath` (`'forward' | 'deferred' | 'auto'`) is likewise
> startup/project-configuration owned rather than a runtime `app.configuration`
> toggle: to switch render paths on a managed `App`, dispose and recreate the `App`
> with the new configuration instead of calling `renderer.setProfile`.

For native assembly, call `prepareEngineStartup` and `projectEngineStartup`
before constructing owned domains; generated WeChat code already does this.
A borrowed Registry cannot adopt a constructor capacity. Explicit `taskWorkers`
requires the selected Engine Worker dispatcher. Native WeChat rejects
Host-audio publication/cache settings and Worker requests that it does not own.
Legacy App/DevKit scatter fields are mutually exclusive with `configuration`;
DevKit converts old project declarations in one direction. The mixed
`settings.rendering.profile` bridge and legacy bootstrap `configureRenderer` are
deprecated for removal in 0.7. A managed App rejects the late bootstrap hook.

## Level streaming

Use `app.levels` on a local App or inject `levels` in a gameplay plugin in
the World realm. Both expose the same service. The Host side of an Engine
Worker App obtains application results through its existing game transport.

```ts
const level = levels.create({ scene: sceneGuid }).unwrap();
const prepared = level.request('prepared').unwrap();
(await prepared.done).unwrap();
const activated = level.request('active').unwrap();
(await activated.done).unwrap();
console.log(level.inspect().current);
```

Submit requests while the App is running so preparation and participation can
advance. Creating a handle does not load the Scene. Two handles for the same
Scene own independent members and participation. A request to `prepared` hides
an active Level and retains eligible preparation. An `unloaded` request settles
after this instance retires its members and leases. A later request can prepare
the same handle.

Same-target in-flight requests share a receipt. A new target settles the old
receipt with `level-request-superseded`. Check the returned `Result` before
using a receipt. `done` records completion of that request. Read `inspect()`
for current readiness and lifecycle failures. Active completion records source
and Render participation. Use the separate `picture` when the execution route
reports a completed selection frame. On shutdown, outstanding requests settle
and the App drains its Level owners before destroying their asset context.

Only a request changes what participates. When the Renderer's Views change, an
active Level with a valid source stays `active`, with its rows and its
collision in place, while its View preparation is made again; `current` is
`false` until that completes. A Level whose source is no longer valid retires
and is prepared from the start.

`level.prioritize(n)` orders the preparation and retirement work of Levels
against each other: the lowest number runs first. Levels start at 0.
`levels.exchangeVisual({ show, hide })` replaces prepared Levels with active
ones at one participation boundary. Exchanges that arrive together run in
arrival order, one boundary each, and a Level takes part in one at a time.

The initial content contract covers cooked static Scene assets with supported
opaque or masked rendering and the existing Rapier3D static shapes. Scene
source, actual Renderer-native demand, and required colliders qualify together.
An admitted Runtime Pack Scene uses the same GUID and request contract.
A poisoned World or lost cleanup receipt can leave retirement unconfirmed.
The result retains the failure and its owning cause.
Render recovery requalifies retained Level targets. After an explicit World
rebuild, the new gameplay plugin instance creates its own Level handles.

### World streaming

A streamed world is cooked at build time from one ordinary Scene and opened at
run time by the GUID of its manifest.

```ts
// In a Pack build (`*.pack.ts`): the cook returns assets by source key.
import { cookWorld } from '@forgeax/engine-app/world-cook';

const cooked = cookWorld({
  packageId,
  scene: authoredWorld,
  resolve: (guid) => assetsByGuid.get(guid),
  cellSize: 64,
  detail: { activeRadius: 150, preparedRadius: 300, hysteresis: 40 },
  proxies: {
    activeRadius: 4000,
    preparedRadius: 4500,
    scenes: { town: { scene: townProxy, region: [0, 0, 512, 512] } },
  },
  limits: { cellBytes: 32 << 20, cellEntities: 20_000 },
}).unwrap();
return { ...otherOutputs, ...cooked.outputs };
```

```ts
// In the game: stream it around every StreamingAnchor.
import { StreamingAnchor, worldStreamingPlugin } from '@forgeax/engine-app';

const streaming = worldStreamingPlugin({ world: worldGuid, contentByteBudget: 512 << 20 });
world.addComponent(camera, { component: StreamingAnchor, data: {} });
```

The cook divides the Scene by its root entities. A root and everything
parented under it stay together, and so do roots that refer to each other
through a field named in `entityReferences` (`ChildOf.parent` always counts).
Their bounds come from mesh bounds, `Instances` transforms, collider shapes and
nested Scenes; an entity's own origin counts only when its group places nothing
else. Static content goes to a grid level by its size (`cellSize * 2^level`
covers its larger ground extent) and to the cell under its bounds centre.
Content wider than the highest level (`maxLevel`, default 4), roots without a
`Transform` and roots `persistent` selects go to one Scene that stays loaded
with the world. A trimesh collider wider than a cell is divided: each triangle
goes to the level-0 cell under its centroid as a collision-only mesh, and the
entity keeps what it draws.

A root group is a gameplay object when any entity carries `WorldObject`, a
component outside the static Level vocabulary, a non-static `RigidBody`,
non-static `Mobility`, a sensor, or a material static streaming refuses. Objects
go to the level-0 cell under them, in that cell's object Scene, and their roots
carry `WorldObject { id }`: the key of the group's first root.

Objects are kept across streaming. A point is supported when every detail cell
whose bounds hold it is active (a proxy supports nothing). An object is placed
only on supported ground. When a cell under it is about to leave, or it moves
onto ground that is not supported, its state is collected with
`rootsToSceneAsset` into a record and it is removed; the record waits for that
cell and is placed again, as a new entity, once its ground is supported. An
object the game despawns stays destroyed. Every object of a cell's object Scene
keeps that Scene's assets loaded while it is placed.

```ts
// In a plugin with `inject: ['worldStreaming']`:
const world = ctx.worldStreaming;
await world.settle([x - 32, z - 32, x + 32, z + 32]); // behind a covered screen
const id = world.adopt(spawnedRoot).unwrap(); // a runtime spawn becomes 'spawn/<n>'
const save = world.snapshot(); // JSON: records, destroyed ids, the spawn count
world.restore(save).unwrap();
```

`ready(region)` holds when every detail cell over the ground rectangle is
active and drawn and every object that belongs there is placed; `settle`
resolves `true` once it does, or `false` if the world closes first. Only
cells near an anchor become active, so move an anchor there first.
`snapshot()` lists every object that has left its authored state; objects not
listed come back as authored. `restore` removes the placed objects and places
the snapshot's. `adopt` makes a root entity the game spawned an object; its
assets stay the game's to keep loaded. `inspect().objects` counts placed,
waiting and destroyed objects.

Each authored proxy becomes a cell on its own layer. A detail cell whose bounds
centre lies over a proxy's `region` (default: the ground under the proxy
Scene) replaces it. The manifest lists every cell's bounds and the weight of
every asset any cell holds, so streaming never loads a cell to learn its place
or its size. Identical input gives identical output, byte for byte; a cell over
a limit fails the cook with the cell and the measured value.

A cell's distance is measured from the nearest anchor to its bounds. A cell is
made `active` at or inside its layer's `activeRadius` and kept `prepared` at or
inside `preparedRadius`; it keeps either state for a further `hysteresis`
meters after leaving. Cells beyond that unload.

`maxPreparing` bounds the cells loading at once and admits the nearest first.
`maxActivationsPerUpdate` bounds the prepared cells shown per update. Level
work follows the same order through `Level.prioritize`: cells that must show
come first, nearest first, then cells that are leaving, then cells that are
only kept prepared.

A cell whose Level fails is reported in `cell(id).failure` and tried again
while it stays wanted: after half a second, then after twice as long each
time, up to thirty seconds. `cell(id).attempts` counts the failures since the
cell last succeeded, and `inspect().failed` the cells waiting to be tried.
Leaving range forgets the failure. The manifest, the persistent Scene and a
cell's object Scene are retried the same way; `inspect().manifest` is present
until the world is open.

`contentByteBudget` bounds the bytes of cell assets the world keeps, by the
manifest's weights (the binary buffers of each asset's payload, as the cook
measured them). An asset several kept cells hold counts once. Cells that must
be active, or are held for a group swap, always stay; `inspect().budget`
reports `overBudget` when they alone exceed the limit. Cells that are only kept
prepared stay nearest first while what they add fits, and the rest are not
loaded, or are unloaded, and marked `cell(id).evicted`; they return when they
fit or must be shown. `inspect().evictions` counts loaded cells unloaded this
way. Because every weight is known before loading, a first visit stays inside
the budget.

Cells that replace the same proxy form its replacement group. When any of them
comes inside its active radius, all of them are prepared while the proxy stays
visible, and the whole group is then swapped with `LevelService.exchangeVisual`
at one participation boundary. Leaving reverses the swap once the proxy is
prepared. The picture therefore shows the proxy or its whole group, never both
and never neither. A cell that fails keeps the proxy visible until a later
attempt succeeds. An exchange the Level service refuses, for example because
the Views changed after the group was prepared, leaves the visible side in
place and is asked again with the same delays; `inspect().exchangeRefusals`
counts them and `inspect().exchangeFailure` holds the latest cause until an
exchange completes.

Inject `worldStreaming` to read `inspect()` and `cell(id)`. Without the plugin,
`createWorldStreaming({ levels, world, objects })` returns the scheduler for a
manifest you already hold; call `update(anchorPositions)` once per frame with
`[x, y, z]` per anchor, and pass a `WorldObjectHost` to place objects.

Acceptance under movement: `node scripts/bench/level-streaming-world-drive.mjs <report.json>`
drives the Pine Basin world on cruise and checks completed-frame intervals, waits for
streaming and memory on each return to the start against `level-streaming-profile.json`.

Renderer inspection field selection reaches the Render owner before inventory
production and structured cloning. Use `execution.inspectRenderer({ fields:
['state', 'frame'] })` for status; omission preserves the full detached export.
Scalar capability, canvas-limit and point-shadow consumers request their fields
without materializing unrelated Scene, instance, material or LOD inventories.

## Interactive material previews

The optional native `workspaceMaterialPreviewPlugin` owns one preview object's
generated mesh and quaternion. `createWorkspaceMaterialPreview(app, entity)`
isolates its service per preview App. Removal restores the borrowed MeshFilter
and orientation before releasing owned resources; reinstall starts at Sphere.
`engine.preview.material.get/set/rotate/reset` use the existing exact target and
generation guards. Set selects sphere/cylinder/plane/cube, rotate accepts finite
yaw/pitch radians, and reset restores orientation while retaining the selected
mesh. Replies return mesh, rotation, center and radius. The four geometry
factories share a unit bounding sphere; Registry replacement retains the handle.
The material, assetBinding publication, camera, lighting and game state remain
with their existing owners. View owns mouse bindings, sensitivity and camera
reset policy and consumes ordinary camera transactions for pan/dolly.

The consuming View plugin and accepted browser/native evidence are documented
in the paired material preview design.
## Audio observation contract

Execution report schema version 4 admits unavailable Host audio observation (`contextState: 'unavailable'`, `activeSourceCount: null`). Running/suspended/closed observations carry a non-negative count. Worker frame feedback carries the complete serialized Host audio snapshot, replacing separate preparation/music mirrors. The Worker reconstructs structured AudioError fields; its observations refer to the last admitted frame. Report consumers must select schema version 4 rather than treating unknown state as silence.

## Optional Pack author preview capabilities

Workspace previews expose `writeAssetField`, `prepareAssetContent` and
`commitAssetContent` through the existing browser command transport. A live
material value uses the Registry's managed update; a Scene component field uses
the exact instantiated root and Scene binding. An existing nested instance
override addresses its authored target within that same root. These operations
do not enumerate entities or mirror SceneAsset changes into other instances.
Generated content uses private publication preparation; a successful scene
replacement retires this preview's previous instance. Preview close releases
field holds and pending preparations. Domain execution remains available without
View; UI labels, selection and field controls remain frontend policy.

> **App uses an explicit native platform to measure frame deltas, advance the World and draw.** Game scheduling, time resources, fixed-step policy, and gameplay behavior belong to the ECS World.

Both local and Worker canvas hosts admit the same gameplay input options from
`BrowserInputBackendOptions`: `uiRoot`, `pointerLockAllowed`,
`virtualJoysticks` and `lockProvider`. App projects these once before attaching
browser listeners. A supplied `input` backend retains its host-owned lifetime;
DOM test overrides and pointer-lock error dispatch remain with their owners.

## One-screen takeoff

```ts
import { createApp } from '@forgeax/engine-app/browser';
import { defineSystem, Time, Update } from '@forgeax/engine-ecs';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';

const result = await createApp(canvas, {}, forgeaxBundlerAdapter());
if (!result.ok) {
  console.error(result.error.code, result.error.hint);
  throw result.error;
}

const app = result.value;
app.world.addSystem(Update, defineSystem({
  name: 'move-player',
  queries: [],
  fn: (world) => {
    const delta = world.getResource(Time).delta;
    movePlayer(delta);
  },
})).unwrap();
app.start().unwrap();
```

`forgeaxBundlerAdapter()` returns the App host adapter. It carries renderer
build inputs and, when the configured host provides them, explicit RHI recorder
and browser relay capabilities. The App consumes those capabilities without
reading bundler metadata itself. Hosts that assemble a Node App opt into the
remote server with `remoteServe: true` in the `createApp` arguments.
The App releases relay capabilities once across stop, disposal and host cleanup.
With execution bootstrapping, provide `shaderManifestUrl`; host-side
`readShaderManifest` callbacks cannot cross that execution boundary.

The canvas form creates a World, renderer, default plugins, browser input backend, and rAF loop. Handle the `Result` before calling `start`. On Android and iOS browsers, CSS-sized drawing buffers default to a 720-pixel short side; the long side follows the canvas aspect ratio. Desktop browsers default to one physical pixel per CSS pixel. Set `canvasPixelRatio` explicitly to override either default, for example `1` for CSS resolution or `window.devicePixelRatio` for device resolution. The mobile default does not multiply by DPR. Render's authored `DynamicResolution` remains a separate opt-in. Dimensions clamp proportionally to the active renderer's `maxTextureDimension2D`; camera aspect follows the resulting buffer.

The browser form installs `canvasAspectPlugin` automatically. Native presentation
hosts using the assemble form install `canvasAspectPlugin(() => canvas)` in
`plugins`, reading the current physical width and height on each World `Update`.
The shared policy updates perspective cameras with `autoAspect: true`, skips
zero-sized surfaces and unchanged f32 values, and retires with the App plugin
lifecycle. Engine Workers use the same policy with their accepted frame extent.
Bare Renderer construction does not mutate `Camera.aspect`; CameraView continues
to derive its own per-view projection extent.

Canvas drawing buffers preserve their CSS aspect ratio within a conservative
2048-pixel dimension limit before device creation, then use the active device's
`maxTextureDimension2D`. Device loss restores the conservative limit; recovery
refreshes it. `syncCanvasDrawingBuffer` and `measureCanvasDrawingBuffer` share
this policy. Optional `data-forgeax-render-width-limit` and
`data-forgeax-render-height-limit` attributes supply an aspect-preserving host
budget, oriented to landscape or portrait. Hidden canvases retain their size
unless a lower device limit requires shrinking it. An explicit physical extent
passed to `syncCanvasDrawingBuffer` applies those same budgets without requiring
visible layout or multiplying the requested pixels by DPR again. Non-finite or
non-positive extents retain the existing buffer within the device limit.

Worker Hosts with native resize observation consume Platform display notifications
when sizing each admitted frame. They seed the current dimensions on subscription
and reseed after canvas replacement. The configured canvas pixel ratio and render
budgets remain live; native resize/visibility notifications update logical
dimensions. Browsers without native resize observation and direct sizing calls
continue to measure current layout.

### Fixed animation assembly

For spring bones or managed physical skeletons, select the existing Animation
playback cadence in the canvas options:

```ts
const result = await createApp(canvas, {
  time: { fixedDeltaSeconds: 1 / 60, maxStepsPerUpdate: 4 },
  animation: { cadence: 'fixed' },
}, forgeaxBundlerAdapter());
```

`animation` is the Animation-owned `AnimationPlaybackOptions` POD. App forwards
it to the default Host or Engine Worker profile and retains it across Worker
rebuilds; Animation owns validation and scheduling. Omission keeps `Update`.
Render-only frames advance neither fixed playback nor bone simulation. Install
the motion contribution through ordinary plugins without duplicating default
animation. An explicitly assembled World selects
`animationPlugin(lookup, { cadence: 'fixed' })` in its own plugin list instead.

## Engine workspace provider

`@forgeax/engine/app/workspace` (`@forgeax/engine-app/workspace`) is the Engine-owned
seam consumed by tool Hosts such as DevKit and View. It is a separate entry: the
game entry `@forgeax/engine/app` exports none of it, and a game does not import it.

```ts
import {
  createEngineWorkspaceProvider,
  createEngineWorkspaceRuntime,
} from '@forgeax/engine-app/workspace';

const provider = createEngineWorkspaceProvider({
  openProjectSession: ({ root, signal }) => projectHost.openHeadedSession({ root, signal }),
});
const workspace = createEngineWorkspaceRuntime(provider);
// Bind workspace sessions through the embedding host's normal assembly.
```

`openProjectSession` is an explicit integration boundary. This package owns the
common project/asset/SceneAsset/camera lifecycle after the factory returns an
`App`, `AssetRegistry`, `World`, and a headed `target`; it does not guess a
project loader or create a second runtime. Node project hosts use DevKit `createDevKitWorkspaceProvider` for the production
Vite/browser bridge. Other environments supply the session constructor.

`projectEngineWorkspaceAssets` projects Catalog `particle-effect` entries into
the existing workspace `vfx` preview kind; ordinary Preview and cached thumbnails
consume this same capability projection.

`createTextureWorkspacePreview(world, assets, handle, options)` retains the
managed source handle and validates initial options before allocating its
ordinary preview resources. DevKit's retained thumbnail batch selects
transparent flat output through this same owner; interactive previews keep their
channel, mip and directional environment controls. Renderer owns both outputs.

For asset kinds other than `scene`, the session may expose `openPreview` to
dispatch the existing Engine type-preview capability. A session's optional
`presentation.attach`/`detach` owns the exact headed target surface, while
`applyInput` receives continuous input samples with the same `App` and `World`.
These are provider contracts, not consumer-side substitutes or mock readiness.

Preview `assetBinding` contains the consumer's captured publication and bounded
payload metadata. `captureEngineWorkspaceAssetBinding(assets, handle)` reads
current runtime content and its adopted source publication from the same owner.
Later Catalog changes cannot relabel already adopted content; explicit `reload`
adopts a newer source without changing the runtime handle. The preview retains
its captured binding.
An explicit Scene open reconciles the Catalog and, when its saved publication
differs from the retained SceneAsset, reloads that source closure before creating
entities and capturing the new binding. Ordinary repeated asset loads continue
to preserve runtime edits; unchanged Scene publications are not reloaded.
Mesh topology counts, bounds, slots, UV channels, declared LODs and collision
attachment facts describe that same payload. Texture shape/format/mip policy and
payload bytes, and material pass/parameter/render-state facts are also captured
as typed metadata. Missing material contracts remain null, not invented zeroes.
Payload bytes are not GPU allocation measurements. Current project
`asset.inspect` remains a separate read; it does not identify an old preview's
binding. These facts contain no World handles or vertex buffers.

App assembly installs Runtime's default domain decoders even when the asset
Registry and Renderer are supplied separately. Water is an addon an App installs
only when asked (since 0.8): pass `water: appWater` from `@forgeax/engine/water/app`
to `createApp`, or return it as `water` from the execution bootstrap, which every
Worker realm reads for itself. App then installs the Water Scene plugin, which leases
the water decoders from that Registry, gives each Renderer `water.kernel`, publishes
the water source features to a render Worker and reconciles water on the World that
Worker receives. Without it App loads no water module, draws no water, and the
Registry refuses water content with an error naming the missing decoder. Concurrent preview material
loads return asset handles directly, wait for every load to settle, and release
all acquired grants on failure. No World asset registration is required.

Resource preview owners may expose `display.get/set`, available as
`engine.preview.display.get/set` through the same workspace ToolApi and browser
transport. Both require exact targetId/targetGeneration. The optional
`workspaceMeshDisplayPlugin` is a native child of the preview App; it retains
the source bindings, reuses Geometry wireframe generation and Render line
carriers, and owns temporary wireframe/collision/bounds resources. It restores
source bindings on removal. Collision is only the existing cooked attachment,
not an inferred instance Collider. Missing capabilities fail explicitly.
`display.set({ overlays })` adds or replaces caller geometry by key (`null`
removes a key): a JSON vertex-colored `triangle-list` or `line-list` in the
subject's local space, drawn with an unlit carrier beside the subject. At most
16 keys and 200000 vertices per overlay; every payload is validated before any
visible change, and the state lists shown keys. Overlay carriers use the same
canonical position/normal/uv/tangent layout as the wireframe and bounds carriers,
plus `color`, so the shared unlit material compiles one vertex state on WebGPU.
Producers such as the modeling `model.overlay` tool own the geometry meaning; the
display owns only placement and lifetime.
`createWorkspaceMeshDisplay` mounts this plugin for the DevKit resource owner
in a native isolated service scope for each preview. Simultaneous previews
cannot register or consume another preview's display service, and closing one
preserves the others. Generated startup only wires the owner and forwards its
display capability.
UI labels, defaults and statistics visibility remain consumer policy. Scene,
Play and independent run owners do not acquire resource display behavior.

Mesh display queries also return optional `uv.channels`, containing the actual
base-LOD UV channel indices (`uv` is channel 0, followed by `uv1` through `uv7`).
`engine.preview.display.get({ targetId, targetGeneration, uvChannel })` returns
that channel's optional `uv.layout`: finite UV coordinates, triangle-list indices,
`channel`, `lod: 0`, and the preview owner's captured `assetBinding`. The display
owner decodes canonical vertex storage through Geometry and traverses the same
declared triangles as its other mesh projections. Missing channels fail instead
of adopting a shader's UV fallback. Ordinary reads and all display writes omit
the layout; no UV data is retained in workspace snapshots. Layout responses are
limited to 8 MiB of UTF-8 JSON and fail explicitly rather than truncating geometry.
The operation is a read: it changes no asset, material, camera or display setting.
Consumers own channel selection and 2D presentation, including showing UVs outside
the unit square without wrapping them. Hidden consumers cancel reads; target
generation and captured publication identity still govern result admission.

`createEngineWorkspaceTools(runtime)` supplies the domain Tool contributions;
`snapshotEngineWorkspace(runtime)` projects current owners without surface handles.
Register these tools once with the existing ToolApi. No View plugin, tab, or
panel is required to call them.

A Host may provide the optional `engineWorkspaceForCaller(caller, targetId)`
assembly capability. It resolves a trusted transport caller or explicit target
identity to one of these ordinary runtimes. It does not add modes or page state
to World/App/Renderer, and one runtime's project replacement does not retire
another runtime's owners.

Guarded `project.open` accepts `expectedTargetId`: null requires an empty
workspace; a string requires that exact current project target. The optional
`expectedTargetState: 'lost'` precondition requires a nonempty target identity
and the session owner's current `failure.code === 'engine-workspace-page-lost'`.
Missing lifecycle information fails closed; asset queries are never liveness probes.
Checks and replacement run in the workspace queue. Preconditions belong to the
runtime, not the provider's project-construction input. A replacement receives fresh
identities; this never revives an old page, replays writes or starts Play.

Workspace camera input is semantic, independent of DOM keys, buttons and wheels:

| Input | Execution |
|:--|:--|
| `{ type: 'move', velocity: [right, up, backward] }` | World units/second; camera-relative right/backward and world-up, integrated by World Update until replaced or the interaction ends |
| `{ type: 'look' or 'orbit', yaw, pitch, pitchLimit? }` | Angles in radians; only an explicit pitch limit requests upright constrained rotation |
| `{ type: 'pan', x, y, distance? }` | Camera-plane displacement as fractions of pivot distance |
| `{ type: 'dolly', amount, distance? }` | Relative view-axis displacement; orthographic lens scales by `exp(amount)` |

Input adapters own bindings, sensitivity, speed curves, default distance and
pitch-limit preferences. Engine owns the pose and target-local orbit pivot.
`distance` supplies the initial pivot distance when no focus/pan pivot exists.
Focus returns its resolved pivot; the workspace target retains it, not generic
App observation. Camera snapshots include a nullable pivot; abort restores pose,
lens, exposure and pivot together. Lens snapshots retain both projection ranges
so cancelling a projection switch also restores the inactive range.
Commit without a camera value commits the
current draft, including motion since the last input response.

The canvas owner keeps an internal immutable frame baseline; reset clears it.
Public subscriptions still deliver future events only. Display picking uses
its accepted matrices, World identity and physical output extent, not a live
ActiveCamera gate. Missing or mismatched frames fail with a specific reason.
`target.pick` returns query facts or a normal request failure. The browser
workspace plugin installs no selection click listener and publishes no pick
events. Presentation consumers own clicks, selection, cancellation and error
display; a query does not choose a UI target or alter its selection. These
tools remain callable with the presentation plugin absent.

`engine.target.pick` accepts `granularity: 'bounds' | 'triangle'`. Omitting it
keeps the existing bounds query; triangle mode uses the accepted display frame
and the exact current CPU mesh surface. It tests every intersecting bounds
candidate and returns the nearest triangle hit, so an empty foreground mesh does
not occlude a rear entity. If any potentially occluding candidate has no
supported current CPU geometry or pose, triangle mode returns a normal capability
failure instead of a bounds hit. Direct queries remain read-only; View's Scene
selection workflow consumes the returned entity identity.

| Operation family | Explicit identity / owner |
|:--|:--|
| `engine.project.open/close`, `engine.assets.list`, `engine.asset.open` | Project root or `projectId`; existing workspace runtime |
| `engine.assets.list` asset rows | Engine projects Catalog `sourceKey`, `packageId` and lifecycle when present, alongside GUID, kind, name and source path; consumers choose display labels |
| `engine.assets.search` | Project identity plus optional query/kind and offset/limit; returns at most 50 GUID/kind/source identities with publication state and `hasMore`/`nextOffset`, without returning the full catalog |
| `engine.preview.close/capture/resize`, `engine.camera.get/begin/update/commit/abort` | `targetId` and `targetGeneration` from `preview.target.generation` |
| `engine.asset.inspect`, `engine.asset.source.rebuild/cold-cook` | Registered only when the provider supplies the corresponding capability |

`engine.asset.open` returns its exact accepted owner in `preview`, including
`target.generation` and the owner's immutable `assetBinding`. The `previews`
collection may also contain other live owners; consumers must not search by GUID
or use the most recently opened owner to identify this response. Preview close
retains that owner until native cleanup acknowledges success. A failed close can
be retried; delayed cleanup only removes the same owner, never its replacement.

Bound Texture and Equirect facts use the same `textureViewSource` projection as
their preview owner. Equirect dimensions, format, color space and source bytes
are available without exposing its pixels; its source mip policy is `none`,
independent of internal lighting prefilter mips.

`engine.entity.inspect` optionally includes `assetReferences: { references,
truncated }` when its target-tools realm provides `assets`. Missing means the
capability is unavailable; an empty list is a supported query with no references.
The existing target/generation and entity World checks apply. The target-tools
Fiber validates schema-declared `asset<kind>` references through the realm's
AssetRegistry and reads each handle's adopted source GUID. It includes
effective mesh material defaults from the current runtime content and preserves
nonzero instance overrides. Raw component fields are unchanged. Reads return at
most 128 entries per collection/default-slot list and 256 references per entity,
with explicit truncation. Unbound, stale and unregistered references remain
explicit; the neutral engine material is `builtin`. The exported
`EngineWorkspaceAssetReference` and `EngineWorkspaceAssetReferences` types carry
facts only. Primary-asset selection and navigation belong to consumers. No
presentation plugin or runtime Pack installation is required.

Concrete App sessions inspect assets through their existing AssetRegistry. Browser
sessions forward the same operation into their App realm. Mesh, Material, Texture
and Equirect inspection reads current payloads and publication identities as
bounded JSON facts. Mesh facts include vertex/index counts, bounds, submeshes and
material slots; no geometry or pixel buffers are transported or reconstructed.

Cloud material inspection uses the registered cloud decoder and returns
`WorkspaceCloudMaterialInspection`: the selected asset's adopted publication,
model, optional instance parent, and up to 256 parameter definitions with current
values and override flags. `truncated` reports additional parameters. Instance
values resolve through the Render authoring owner. Optional authored `label` and
`group` fields are presentation metadata, each bounded to 128 characters. Handles
are released on success, failure and cancellation; inspection opens no renderer.
The same result includes `cookIdentity`, optional `densityKernelIdentity`, and
all cooked `variants` (at most 16). Each variant carries its program identity,
program and optional renderer artifact digests, compiler identity, static values,
and whether those static values match the Registry-resolved selection. No WGSL,
reflection bindings, or GPU adoption claim is included.
`declaredDependencies` includes material-default texture GUIDs and, for instances,
the parent material plus explicitly overridden texture GUIDs. `declaredBy`
distinguishes material and instance declarations; a material default remains a
declaration when an instance overrides it. Entries are deduplicated by declaring
owner, kind and GUID, then sorted by those fields. This collection uses all
parameters before the 256-parameter display limit and returns at most 512 entries;
`dependenciesTruncated` independently reports an incomplete dependency list.
These are asset declarations, not effective component overrides or sampled GPU
bindings. Uniform materials without cooked programs return an empty variant list.
Inspection preserves project identity and cancellation; each existing preview
continues to own its independently acquired result.
Inspection `meta` and top-level `publication` describe the current runtime handle,
including local edits. `source.publication` separately describes the current
Catalog publication. Consumers can compare that source tuple before reopening
without reloading or relabeling a live runtime asset.

The workspace runtime owns its preview collection and one optional Play. Opening
a distinct preview preserves other targets; closing the project drains them all.
Play remains the presented owner until its close acknowledgment succeeds; a failed
close retains that identity. Public stop uses the existing workspace mutation queue,
so concurrent stop, start and project replacement cannot remove its browser before
cleanup settles. A real disconnect settles pending close requests as lost transport,
with unconfirmed cleanup; it is never a completed native cleanup acknowledgment.
`preview.resize` uses positive integer output pixels, preserves World and generation,
and requires the target owner's resize capability, including for an isolated Play target. It rejects
unfinished camera interactions; consumers submit measured dimensions without
mutating target metadata. Capture waits for a completed `ready` frame submitted after
the size or camera change. Browser resize requests set the DPR-aware CSS extent;
their explicit physical extent follows the shared device and host budgets even
after UI removal leaves the canvas hidden. Automatic sizing then retains that
hidden buffer. Capture reports its actual extent. A completed `pending`
fallback does not qualify. An older in-flight completion cannot satisfy that
barrier. PNG pixels and returned dimensions must describe the same surface.
Completed frame notifications retain their receipt's output mapping. Capture
also checks that mapping against the current drawing buffer, so a ready frame
from before an automatic resize cannot qualify the new surface.
The browser preview plugin pauses continuous rendering while its canvas has no
visible intersection. Synchronous target queries remain available while another
independent preview initializes, retaining the current target and preview-owner
checks. Lifecycle changes and writes keep their accepted order; disposal cancels
and drains every accepted command, including pending result delivery. Explicit
capture steps the same paused App with zero elapsed time. Revealing the surface resumes it; game
targets keep their own execution policy and do not use this preview behavior.
Preview replacement increments the Engine generation even when the surface's
`targetId` remains stable. Old requests fail before reaching the replacement.
Closing a project rejects an obsolete handle and cleans the current provider
handle, so an old caller cannot clear a replacement project.
Camera begin/update/commit/abort and disconnect rollback share one Engine
transaction owner. Trusted transport `connectionId` fences callers that reuse a
client name; commit idempotency is scoped to that connection, target, and
operation. Disconnect rolls back only the disconnected owner's unfinished draft.

`engineWorkspaceTargetToolsPlugin` is an optional native Cordis plugin. Install
it in the actual World realm, through the existing development assembly or
`app.pluginContext.plugin(...)`; creating an App does not activate it. It
provides `engineWorkspaceTargetTools.tree({ limit?, offset?, revision? })` and
`inspect({ entityId })`. These project actual entities (including unnamed and
disabled entities), hierarchy and component schemas/values. References include
the target, World identity, and the generational entity handle. Missing Name
components return `name: null`; display labels, row types, icons, and filter
counts belong to the consuming UI. Pagination carries the first
page's structural revision and rejects changes between pages; sample timestamps
do not imply a cross-frame snapshot. Values are bounded and read-only.

On a native Play target, a game may opt in a registered read with
`gameHost.gameProjection.registerRead({ id, title, read, workspace: { entity, read } })`.
`workspace.entity()` returns the current handle owned by that Play World;
`workspace.read()` returns a synchronous JSON snapshot for that entity. Inspect
adds `gameObservations` entries with `id`, `targetId`, `worldId` and `value`
only for matching registrations. Unavailable, invalid, or oversized observations
are omitted (128 KiB total JSON budget). The data is detached from the game;
readers cannot invoke an action or request an arbitrary game read through inspect.

The tool Fiber borrows the World. Disposal withdraws the service and invalidates
retained tool references, without destroying game entities or stopping the App.
These are Engine capability methods; View panels and transport adapters must
consume the common domain operations rather than reading World directly.
`entity.highlight` projects the selected entity and its descendants through the
Render `Outline` component on the active camera, using a 4-pixel width when
the camera has no authored Outline style. It does not change materials
or draw a bounds box. The tools Fiber removes only the Outline members it added
when selection clears, the camera changes, or the plugin unloads; authored
Outline members and style remain owned by the game.

`engineWorkspaceBrowserPlugin` composes the target tools and command consumer
as native child Fibers. It borrows an existing App, returns its exact surface,
and uses the Host transport; it does not construct another Host. Concurrent
inline previews use isolated Cordis service scopes, one App/World per allocated
target, and the same tools. Their assembly callback supplies only platform/App
construction. Closing a preview disposes its Fiber and owned resources.
Controlled previews close the App's default gameplay input gate for the plugin
lifetime and reopen it on removal; their consumers submit semantic camera input.
This prevents automatic click-to-lock and duplicate observation movement.

An explicit game target uses `engineWorkspaceInputPlugin` to own the physical
input backend and the existing CanvasInputBoundary. The game App borrows the
game view; the tools hand control to App observation without stopping the World.
The observation adapter owns canvas focus, events and camera transactions, and
restores its changes when unloaded. It captures observer right-button gestures
in the game document over the canvas area, including game UI overlays; input
outside that area and player-owned input retain their existing owner.
App/World/Renderer contain no View mode.

## Recovery frame contract

Use `renderer.state() -> renderer.inspect() -> renderer.recover() ->
FrameReceipt` as the shortest recovery route. App is only the frame-admission
owner: it advances the World and calls `draw` when the Renderer is `alive`.
During `device-lost` or `recovering`, App preserves the rAF heartbeat and
refreshes its time baseline, but does not advance the World or submit. Renderer
owns the single recovery flight; concurrent callers share it. An Engine Worker
keeps a frame dispatched during loss pending until explicit recovery, then updates
the World once. If loss interrupts an already submitted draw, it retains that
completed World update and retries only the draw at the same sample time. Only
the new generation's completed receipt releases presentation credit. A `faulted`
Renderer must be disposed and recreated, and `disposed` is terminal.

Split rendering admits a source frame only when the current Render Worker is
ready and has publication capacity. Recheck both after every asynchronous wait,
before any World update: clearing a lost session's queue does not make the
replacement ready. The same pending Host frame resumes after replacement without
advancing its World twice.

A submitted queue completion rejection faults its Renderer generation and fails
the sibling receipts with the first cause. App observes the existing Renderer
state, stops World updates and submissions, and keeps its timing baseline fresh;
there is no independent App fault latch. This is an unconfirmed completion, not
a hardware device-loss notification. Unaccepted submit failures remain retryable.

Local App assembly samples the World's existing execution state once per
`execution.report()`. A poisoned World projects `engine.health: 'faulted'` and
the sealed first cause as `fault.source: 'world'`, with the World's original
code, partial-write and retryability facts. This is already observable inside
`onError`, and remains observable after `stop()` or `dispose()`; creating a new
healthy World clears it. The report does not maintain another fault ledger.
Recoverable Renderer device loss and native-clock errors that leave the World
healthy remain on the ordinary error channel with `fault: null`.

Branch on the closed error `code`, then read `expected`, `hint`, and typed
`detail` to decide whether to wait, explicitly retry, repair the named owner,
or rebuild. After success, retry the same frame request and treat the returned
`FrameReceipt` as the only submitted proof for the new device generation. Target
and history fallback preserves logical identity but is uninitialized until a
successful receipt; structural output, Browser/Dawn readback, and PNG evidence
must not be substituted for one another. App does not expose devices, graph
nodes, history textures, or a second retry manager.

Browser consumers can subscribe to `subscribeBrowserFrameSubmitted(canvas,
listener)` to receive the accepted `frameId`, device/graph generations, output
extent, and deeply frozen barrel mapping. The event is the worker-safe
publication of the submitted frame context, so display picking and overlays use
the same picture. The canvas retains the latest accepted submitted and completed
facts in `canvas.forgeaxFrameProgress`; subscriptions remain future-only, with
events notifying new frames. App clears this snapshot when its execution retires.
For an asynchronous display-pick request, `retainBrowserFrameSubmitted(canvas,
frameId)` performs a synchronous handoff to the native workspace target. It holds
one exact input frame until the caller releases it; completion, abort and input
disposal release the hold. It does not widen ordinary history or wait for the GPU.
The target still rejects retired devices, changed extents and retired entity handles.

The built root and browser entries share one runtime module identity for canvas
frame state and App errors; publication, picking and reset must remain coherent
when consumers import both entries. Remove the subscription when the canvas is
retired. Ignore stale events after device loss or zero-size output and follow
`Renderer.state() -> inspect() -> recover()` before accepting a new context.

Use `renderer.inspect().barrelDistortion` to inspect the matching
`effectiveMapping`, `extent`, `frameId`, `deviceGeneration`, `graphGeneration`,
and `lastKnownGood`. A pending or failed distortion candidate keeps the prior
mapping with the displayed picture; a successful disable publishes an explicit
identity mapping. Never infer identity from an absent event field.

## RHI capture

Native hosts attach the existing recorder to their selected RHI, pass its backend
and `createRhiInstrumentation(attachment)` to the Renderer, and supply
`createRhiCapture(attachment)` as `createApp({ ..., rhiCapture })`. The App binds
that same capability to its frame transaction; the host disposes the recorder
after the App and Renderer. Both helpers are exported by `@forgeax/engine/app`.

When the development RHI-debug flag is enabled, `app.rhiCapture` exposes one
single-frame `captureFrame()` capability. A successful call returns one
self-contained `rhi-tape` artifact; pass that same artifact to DevKit's
`rhi.summary` and `rhi.inspect` operations, using the summary's
`FrameModel.works[].workIndex` for selection.

In an Engine Worker, `artifact.submittedFrame` contains clone-safe receipt facts
only when the recorder's capture generation was observed at exactly one real
draw boundary and that same receipt completed. Captures without a matching draw,
with multiple submissions, cancellation or receipt failure carry an explicit
unavailable reason. Worker metadata copies the receipt identity and optional
timing observation; it never transports the live `FrameReceipt` promise.

The browser publishes `globalThis.__forgeax.captureFrame` only after App
assembly has bound that same capture to its frame driver. Initialization never
exposes a bare recorder; failed assembly leaves no public capture entry.

Local browser and Worker recorder assembly probe a usable native adapter before
selecting WebGPU. API presence alone does not establish availability; a failed
probe retains the normal wgpu/WebGL2 fallback. Explicit RHI selection remains
authoritative. Recorder assembly consumes its backend-selection adapter only for startup.
Renderer recovery requests a fresh adapter from the same backend; the capture
wrapper never retains a lost generation's adapter for later device acquisition.

The artifact is lazy: `byteLength` and `chunks(n)` are free, while `digest` and
`bytes` are computed on first access. `captureFrame({ seed: { maxResourceBytes } })`
omits oversized initial contents. `app.rhiCapture.upload(artifact, { runId,
endpoint?, signal?, chunkBytes?, chunkAttempts? })` streams the tape to the
`@forgeax/engine-rhi-debug/vite` chunk routes with bounded memory and per-chunk digests,
resumes by `runId`, and resolves to the server-verified path and digest.

App owns only the optional capture capability. Replay, readback, PNG output,
and artifact/file handling remain in the RHI-debug core and DevKit shells, so
the live App surface does not grow a second replay cache or inspection API.

## WebGPU stub

`createApp(canvas, { gpuStub: profile })` installs App's WebGPU stub (`installWebGpuStub`)
in the main realm before capability probing and forwards the same profile to the
Engine and Render Worker realms, which install it before creating a Renderer.
Execution selection treats Worker WebGPU as available. The App keeps the ordinary
WebGPU backend and Worker topology without GPU work, so CPU diagnostics stay
comparable across GPU-less hosts; pixels, GPU timing and FPS are not evidence.
Generated hosts enable the default profile with `?forgeax-gpu-stub=1`.

## Worker execution

`execution.workers` selects Engine and Render Workers and shared numeric kernels
independently. Every omitted policy is `auto`: supported Engine and Render
Workers run alongside shared kernels on the task pool. The World remains the
only simulation authority; pool Workers operate only on eligible numeric
`QuerySpan` row ranges.

Auto GPU Worker selection probes a WebGPU adapter, then a disposable OffscreenCanvas
WebGL2 context when the native adapter is unavailable, before transferring the
presentation canvas. `capabilities.workerWebGpu` is the GPU Worker admission fact
and includes the wgpu/WebGL2 fallback; `render.capabilities.backendKind` names the
selected renderer backend. Auto retains Host execution when neither Worker backend
is usable or the probe exceeds its deadline. The explicit GPU stub preserves its topology.

The Host creates and retires the physical pool Workers as siblings of the
Engine Worker; the Engine Worker owns the task pool that dispatches to them.
Each SharedKernel dispatch cuts its rows into slices (about six per
participant) that the Engine Worker and every started pool Worker claim from
one atomic cursor; the Engine Worker blocks until the last slice finished.
Kernels are pure per row, so the result does not depend on who ran which
slice. Startup failure, Engine failure and final App disposal retire these
native Workers and ports.
The World retains scheduling and shared-storage authority. A disposed realm
cannot leave a nested Worker thread retaining its module graph.

Game plugins may install `createFullscreenRenderFeature` through
`renderFeaturePlugin` with both Engine and Render Workers enabled. Its optional
`enabled(context)` callback executes beside the source World. The first accepted
publication carries the data-only shader declaration; subsequent frames carry
only the enable value. Disposing the plugin retires the receiver feature.
Arbitrary producer callbacks still require realm-local bootstrap `features`.

The bootstrap module constructs renderer features and native Cordis plugins
inside the selected realm. Those plugins receive the real owners through
`inject`; there is no parallel `run(context)` or cleanup ledger.

```ts
// game-bootstrap.ts
import type { ExecutionBootstrapEntry } from '@forgeax/engine-app';
import { audioPlugin } from '@forgeax/engine-audio';

const bootstrap: ExecutionBootstrapEntry = (data) => ({
  features: [createGameRenderFeature(data)],
  plugins: [
    audioPlugin(),
    createGamePhysicsPlugin(data),
    {
      name: 'game-session',
      inject: ['world', 'assets', 'executionBootstrapHost'],
      async apply(ctx) {
        const session = await createGameSession({
          world: ctx.world,
          assets: ctx.assets,
          port: ctx.executionBootstrapHost.port,
        });
        ctx.effect(() => () => session.dispose(), 'game/session');
      },
    },
  ],
});

export default bootstrap;
```

```ts
const result = await createApp(canvas, {
  execution: {
    bootstrap: new URL('./game-bootstrap.mjs', import.meta.url),
    bootstrapData: { gameId: 'example' },
    bootstrapPort: realmPort,
  },
}, forgeaxBundlerAdapter());
if (!result.ok) throw result.error;

const app = result.value;
app.start().unwrap();
const report = app.execution.report();
console.log(report.workers);

if (report.world.health === 'poisoned') {
  const rebuilt = await app.execution.rebuild();
  if (!rebuilt.ok) throw rebuilt.error;
}
```

| Setting | `auto` (default) | `true` | `false` |
|:--|:--|:--|:--|
| `workers.engine` | Move the bootstrap into a supported Engine Worker | Require Engine Worker capabilities | Run the bootstrap on the Host |
| `workers.render` | Give rendering its own supported Worker | Require independent rendering | Co-locate Renderer with World |
| `workers.kernels` | Run shared numeric kernels on the task pool where supported | Require isolation, SAB and Atomics | Run numeric kernels inline |

For immutable local carriers, `execution.localBootstrap` can carry the imported
`ExecutionBootstrapEntry` from the same native module graph. App uses it only when
the Engine Worker is disabled; it keeps object identity for shared decoders and
components, validates the same bootstrap data/result, and never transfers the
function to a Worker. `bootstrap` remains the Worker URL and diagnostic locator.

Render Workers and shared kernels require an enabled Engine Worker. With `engine: false`,
auto children are disabled; explicitly requiring either child is an error.
Missing isolation disables only auto kernels, preserving independent rendering.
Worker scripts must share the document origin: an opaque `CSP: sandbox` page
reports `worker` unavailable and auto runs every realm on the Host.
Each `report.workers` entry exposes `requested`, `enabled`, `reason`, and
`missingCapabilities`; schema version 2 replaces the old mutually exclusive tier.
The task pool grows to full size once an eligible kernel is warmed.

```ts
// Default: Engine + Render + shared kernels when supported.
execution: { bootstrap: new URL('./game-bootstrap.mjs', import.meta.url) }
// Keep render isolation, execute numeric kernels inline.
execution: { bootstrap, workers: { kernels: false } }
// Keep World and Renderer together, retain automatic numeric parallelism.
execution: { bootstrap, workers: { render: false } }
// Explicit Host execution, including automatic dependent policies.
execution: { bootstrap, workers: { engine: false } }
```

> [!IMPORTANT]
> A canvas or assemble call without `execution.bootstrap` constructs local
> World/Renderer/plugin objects. Those objects cannot be moved to another realm;
> this form reports Engine Workers disabled. Use a bootstrap module for auto
> placement, and declare renderer requirements in the build configuration plugin.

Measured responsiveness, baseline costs and recovery evidence are documented in
Render Worker validation. The
Laya source comparison distinguishes native command
consumption from the browser GPU receipt boundary.

An enabled Render Worker keeps World, asset loading, gameplay, input consumption, and audio
intent production in the source Worker. A child Worker owns the Renderer and
GPU. It isolates simulation/message responsiveness under rendering pressure;
it does not imply higher FPS.
GameHost exposes `app.world`, `app.assets`, and the project's optional
`startupTimeoutMs` policy in source game realms. `null` means no startup deadline;
omission leaves each Engine surface's default in place. A separate
presentation Host exposes `ExecutionApp` controls and its own asset catalog.
`canvas` is optional and may be an OffscreenCanvas; `renderer` is
optional. A local Host may supply its full App; consumers must check for those
additional capabilities before using them.
`GameHost.drawingBufferSize()` reads the current physical input-coordinate extent
without requiring canvas ownership. Presentation-backed hosts supply this optional
capability; gameplay with no presentation receives no extent. The execution
bootstrap always supplies it: local execution reads its canvas, and an Engine
Worker uses the dimensions already transported with its accepted input frame,
before World update. Resize and replacement reads do not retain an old canvas or
require a separate display message or World resource.

Presentation UI mounts into `GameHost.uiRoot` and creates nodes through its
`ownerDocument`; source-only realms have no UI mount. The optional
`GameHost.controlMode` reads the actual `pointer`, `pointer-locked` or `touch`
mode and subscribes to its changes. Browser hosts observe their canvas's real
pointer lock; native touch hosts never synthesize a locked state. This observation
creates no input acquisition or frame loop.

The source bootstrap injects `world` and `assets`; a `renderer` service belongs
to the child realm. Native change evidence publishes a baseline and deltas to
one persistent RenderScene; the child never constructs a World.

Source plugins use `executionBootstrapHost.dynamicGeometry` for asynchronous
mesh preparation in either execution layout. Same-realm execution adapts the
actual Renderer; split execution transports source/epoch, request/entity
identity, mesh handle, cloned Mesh POD and the real candidate's material/pass
projection to the child Renderer. A replacement uses its candidate mesh layout
while the live MeshFilter still refers to the accepted mesh. Immutable programs
already known through ordinary publication or a successful preparation ACK are
omitted from this preparation. The existing publisher records only ACKs from the
current source epoch and device generation; concurrent unacknowledged requests
may safely repeat programs, while failed or cancelled preparations do not mark
them known.
Candidate budgets, World bindings and synchronous FixedUpdate admission stay in
the source realm. The service exists before plugin startup; preparation before
child readiness returns `dynamic-geometry-gpu-not-ready`, so startup does not
wait on a child whose initialization depends on that startup finishing.
Rigid candidates await accepted same-queue mesh writes and the pipelines required by the
current view's actual scene passes. Their ready response permits later drawing on
that queue; it does not acknowledge GPU completion. This wait does not occupy frame credit or
the drawing chain: the accepted scene continues to render. A current view graph
must exist; a missing graph returns a structured readiness refusal. Standalone
mesh residency without an entity has no material or pipeline preparation.

Mesh readiness reports the actual device generation. Cancellation and release
retain source ownership until the receiver acknowledges its GPU release fence.
That original held fence also retains an early-ready allocation. A later queue
completion failure invalidates the prepared lease and reaches the existing Renderer
fault and Worker error owners; it never becomes a successful completion receipt.
Both endpoints bound unresolved preparations, pending release fences and
standalone leases to 32. Ready dynamic geometry leases remain governed by the
source Render candidate and mesh-byte budgets; retaining published geometry
does not consume another preparation slot. Capacity checks read the requests
still holding those credits, without scanning already-ready retained meshes.
A declared complete geometry roster uses `prepareDynamicGeometryCandidates`;
the source retains its whole transaction
and prepares physical members concurrently within those same shared request bounds.
Competing rosters wait only for existing preparations or release fences; credits
held entirely by standalone leases still return capacity refusal. Every started
member settles before batch failure is returned, and cancellation/recovery retains
physical release ownership. No member enters the scene before complete synchronous
admission. Capacity refusal is
`dynamic-geometry-budget-exceeded`; content and native failures retain their
structured cause. Unknown physical ownership or a rejected release faults the
paired owner instead of reporting a completed preparation refusal.
A committed standalone preparation remains reserved until its publication is
accepted; cancellation or disposal can escalate it to eviction. Completed draw
evidence retains the Renderer receipt's frame ID, record-stage lane and source
publication FixedTime tick, even when Host frame IDs differ or simulation has
advanced. Topology changes use the existing publication temporal reset. Worker
replacement invalidates the source candidate owner even if the new device uses
the same numeric generation; `isDynamicGeometryCurrent(candidate)` exposes that
owner check without inventing another device generation.
For confirmed ready-time device loss with resident meshes, App freezes source
admission and requests the receiver's existing bounded disposal handshake.
A successful `disposed` acknowledgment proves mesh, Renderer and recorder
cleanup before the existing epoch/baseline replacement retains the source World.

Concurrent App disposal joins that same handshake instead of requesting mesh
releases from the failed receiver.

> [!IMPORTANT]
> Unexpected transport loss, cleanup failure and disposal timeout leave GPU
> release unconfirmed. They retain the fatal execution fault with
> `meshReleaseUnconfirmed` and require rebuilding the paired World/Engine owner.
> Worker termination alone is not a release acknowledgment.

| Report fact | Meaning |
|:--|:--|
| `frame.completed` | Source simulation completed; releases the next simulation credit |
| `render.submittedFrame` | Full Renderer submitted work for that source frame |
| `render.completedFrame` | The frame receipt completed on the GPU |
| `render.epoch` | Current Render Worker generation; stale messages cannot advance it |
| `render.lastLoss` | Epoch and serialized cause of the most recent recoverable Renderer loss |

`render.completedFrame` identifies the completed source publication; differences
between identifiers do not count pictures. For visible-frame acceptance, count
`forgeax:frame-completed` events with `presentation: 'ready'` on the current
canvas and World. Reattach the listener after canvas replacement.

The configured publication slots bound transferred storage and unfinished
pictures across Source, Render Worker and GPU. Logic can advance while those
slots are full in a healthy split session. The Host uses the same browser
tick and simulation credit to run input, World updates and fixed steps without
sending a picture. Source can continue preparing hidden Levels. Level visibility
and physics membership change at a fixed boundary on a frame admitted for picture
publication. The next picture uses the latest World state and resets temporal
render history across the skipped pictures.

The Host requests the next browser tick when it admits a frame. If simulation
still holds its credit at that tick, the Host retains one due demand. The matching
completion can consume it immediately, sampling current input and elapsed time.
Pause/resume discards the old demand and starts from a new browser tick.
When rendering runs in its own Worker, the Engine Worker can carry the requested
native animation tick over its existing Host channel. Its callback and the owning
Window's callback serve one demand: the first native callback cancels the other
lease, so a delayed Worker clock cannot stall a live Host clock. No clock Worker,
timer heartbeat, additional admission or publication slot is created. Host time,
input, visibility and admission remain authoritative; unsupported or replaced
Engine providers retain the owning Window callback.
After submitting N, the Render Worker can prepare and submit N+1 while N remains
in flight. CPU draws stay serial; GPU completion no longer blocks the next draw.
The published frames share one capacity across the entire source-to-GPU pipeline,
including queued and preparing work. Each admitted picture is published once, in
order. The synchronous postMessage clone seals frame metadata, assets and Feature
input, and four numeric buffers transfer ownership. Later asynchronous World
writes affect the next picture. The Source rechecks publication capacity before
updating the World for a picture. Render recovery retires the lost epoch's outstanding publications;
an already admitted simulation request keeps its credit through replacement.
Duplicate readiness cannot replace a live publisher or extend an active frame's
deadline, and stale completion messages cannot move reported progress backward.

```mermaid
sequenceDiagram
    participant H as Host
    participant S as Source Worker
    participant R as Render Worker
    participant G as GPU
    H->>S: Update N
    S->>R: Seal and transfer N
    R->>G: Submit N
    loop While all publication slots are occupied
        H->>S: Update with render disabled
        S-->>H: Return simulation credit
    end
    G-->>R: N completes
    R-->>H: Return picture credit
    H->>S: Update for the next picture
    S->>R: Seal current World and transfer
```

Feature feedback and recycled buffers belong to their exact publication revision.
Completed mesh-consumption evidence is grouped by source entity. Candidate lookup
checks only that entity's retained requests and exact mesh handle, so unrelated
entities do not multiply receipt work. Duplicate leases retain their own release
fences; each new completion replaces the prior frame's evidence.
Completion notifications and buffer returns retire in publication order, even if
a later receipt or timing readback finishes first. A failed receipt stops new
work immediately; disposal still drains all accepted draws and GPU receipts.
VFX recognizes previously submitted ordered intents in an early successor snapshot;
it retains their drawable result without executing those ticks twice. Replacement
retires the lost epoch, freezes admission until the new renderer is ready, and
starts a baseline from the preserved World. Old epochs cannot release new capacity.
The submitted browser event carries graph generation and display mapping, including
the submitted camera matrices and output extent, from that same receipt.

Engine-only Worker device recovery retains its World, assets and Renderer leases.
The existing Renderer recovery flight asks the Host for a fresh DOM canvas and
transferred OffscreenCanvas. App rebinds its own DOM input and clears injected
input without creating a new World or a child Render Worker epoch. Replies are
fenced to both the World and recovery request; cancellation and realm disposal
reject pending transfers, and late replies cannot replace the active realm's
canvas. Read `app.canvas` or `executionBootstrapHost.canvas` when consuming the
current surface rather than retaining the retired canvas.

`await app.dispose()` waits for the child renderer and source Cordis realm to clean
up before terminating their Workers. Pending inspections are rejected. Child cleanup
has a 5-second deadline and the outer realm has a 10-second deadline; forced
termination returns `app-execution-deadline-exceeded` with `detail.phase = 'dispose'`.
`stop()` remains terminal and begins the same shutdown; a subsequent `dispose()`
awaits its result. Device/transport loss can request one replacement; deterministic
producer failures retain their structured code, expected input, hint, stage and
publication identity in `execution.report().fault` without attempting replacement.

The [publication contract](../render/README.md#render-publication) covers geometry,
animation, materials, lighting, environments, targets and declarative features.
Bootstrap `features` constructs the same declared implementations in both
realms: `extract` reads the source World, while `plan` and graphics work execute
in the child. `onSourceFrameSubmitted(data, feedback)` receives only the matching
submitted frame's feedback. `onSourceFrameCompleted` receives the actual Renderer receipt
facts through the same revision-scoped completion notice before storage return;
it never derives GPU evidence from the Host's frame ID. Feature plugins may lease these declared
implementations; functions created solely in the source realm cannot be sent.
CameraView travels in the same camera publication: split screens, held minimaps,
and camera targets use the same Renderer pipeline in either execution tier.
Each view keeps private writable state and history; source intents are
acknowledged once after the shared submission.

Use constructor `configuration.settings.rendering` for render requirements in
the Renderer realm. Source plugins use `executionBootstrapHost.renderTargets`
for logical target creation, resizing, texture sources and destruction. The
child owns physical targets and receipt-bound readback. The source has no
synchronous `renderer` service: APIs requiring both World mutation and immediate
GPU admission must be assembled in one realm. Ordinary runtime geometry edits
cross through the published asset/change evidence.

`execution.diagnostics.geometryLane: 'direct'` selects the Renderer's existing
direct geometry submission lane for comparisons with the same scene and Worker
topology. Omission or `'automatic'` preserves ordinary lane selection. The local
loop, Engine Worker renderer and child Render Worker honor the same option; the
child receives it once at initialization, outside per-frame publications.

`diagnostics.rhiCapture: true` creates the recorder in the child. The source
inspection `rhiCapture.captureFrame()` capability returns the actual child tape
through the existing inspection channel; cancellation and Worker loss settle
pending captures. The child waits for the recorder snapshot boundary before
consuming its next publication, preserving a stable resource seed and one
complete frame in the tape. The frame loop must supply the captured frame.

The App `startupTimeoutMs` policy also bounds child Renderer initialization and
replacement, plus SharedKernel module preflight; a child does not impose a
separate shorter startup limit. Every module preflight shares one deadline,
while running kernel dispatch keeps its separate 5-second deadline. The first source frame uses this startup policy too: deferred
source preparation must not inherit the shorter steady-frame admission budget.
After its first accepted source completion, `frameTimeoutMs` bounds subsequent
source execution (default two seconds). A split frame waiting for Render Worker
publication credit uses the existing `startupTimeoutMs` boundary so GPU loss
detection and replacement can finish before source execution resumes. That wait
neither advances the World nor qualifies a submitted picture; matching World/frame
phase facts restore the original steady deadline, and duplicate or stale notices
cannot extend it. Set `frameTimeoutMs: null` to retain the pending admission,
including render-credit waits, until completion, an actual execution fault,
cancellation or disposal.
The Render Worker's GPU completion watchdog follows the same policy: it waits at
least `frameTimeoutMs` and at least 30 seconds, and never with `null`, so a slow
(software) frame inside the budget does not replace the Renderer.
No successor frame is issued while its credit is outstanding; a late receipt is
accepted normally. This is useful when a loading workflow already owns progress
and cancellation deadlines. It does not retry a partially executed World or
suppress Worker/device errors. Each rebuilt World starts again at its first
source frame; visibility and identity fencing retain the existing watchdog rules.
Set `startupTimeoutMs` to `null` to remove these startup deadlines while
retaining explicit cancellation and disposal. The preliminary DedicatedWorker
capability probe also uses an explicit `startupTimeoutMs`; omission keeps its
short probe default, and `null` leaves the probe unbounded.

After startup, device/transport loss or a 30-second frame deadline makes App
terminate that GPU owner, replace the canvas, and publish a fresh baseline
with the same source World. A replacement must complete a frame before another
replacement is allowed. Initial or replacement initialization uses `startupTimeoutMs`; failure is terminal for that creation/recovery attempt. `app.canvas`
returns the current canvas; external DOM
listeners attached to the old element must be rebound by their owner. App
rebinds its own input backend. Simulation admission pauses during this replacement;
a source World failure still follows the existing stop/rebuild contract.

Loss of the Engine Worker closes its World and asset scope: the active World
identity becomes `null`, and later inspections reject immediately. Asset edits
committed in that Worker but not yet published can be lost; App does not persist
or replay them. Create a new App to obtain fresh World and asset-owner identities.
Old World-scoped references reject against that new owner. A poisoned World whose
Worker is still alive retains its identity for inspection and explicit rebuild.

Explicit Worker World rebuild transfers a fresh Host canvas for both Engine-only
and split execution. Read `app.canvas` again and rebind caller-owned DOM listeners;
App detaches and reattaches its input backend. The replacement Renderer uses that
new surface rather than inheriting the failed World's transferred canvas.

An unavailable `true` policy returns `app-execution-worker-unavailable`; only `auto` falls back. Serve shared kernels with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` or `credentialless`, then verify the Worker-realm facts in `app.execution.report()`. Every SharedKernel module is imported, export-checked, and retained in the Engine Worker before it reports ready, and announced to every pool Worker; frame jobs invoke the retained module synchronously, so an invalid module fails before the first shared write without adding a dynamic-import Promise to each dispatch. A pool Worker that has not loaded the module yet leaves its slices to the others. A partial Kernel write poisons the World, stops update/draw, and requires explicit rebuild to obtain a new World identity.

`bootstrapData` must be structured-cloneable and is validated before a canvas is
transferred. `bootstrapPort` is the realm side of a host-created
`MessageChannel`; `executionBootstrapHostPlugin` borrows it. The App/Worker
session closes it on final disposal, so World rebuild preserves the channel. Keep DOM UI on the Host side of that typed channel.
`startEngineWorker` also opens a second channel for page video: its page end
runs `createVideoFrameHost` (one `<video>` per Worker consumer) and its Worker
end installs `installWorkerVideoSourceProvider` on every World, so a
`VideoPlayer` material renders in the Engine Worker with no game code. The
channel closes on terminate and on final disposal.
`ExecutionBootstrapHost.setPointerLockAllowed` is the one built-in
realm-to-Host control because browser input ownership remains on the Host.
It is a latest-wins state: a command sent while Engine-realm plugins apply,
before the Host has attached its browser input backend, is retained through the
ready handoff and applied to that backend; replacement canvases inherit it.

> [!IMPORTANT]
> Runtime asset delivery in an execution realm uses `execution.assetCatalog`,
> a serializable `{ url, expectedScope? }` descriptor. Engine constructs the
> `CatalogSource` and `AssetRegistry` inside the selected realm, so an Engine
> Worker never captures a Host-side registry. `expectedScope` keeps a scoped
> game catalog tied to its `scopeId` and `generation`; `CreateAppOptions.assetCatalog`
> remains realm-bound and is rejected when `execution` is requested.

For a browser App without an explicit catalog, the initial shipped catalog is
`pack-index.json` resolved against `document.baseURI`, including a deployment
subpath or an authored HTML `<base>`. A configured registry URL, explicit
`CatalogSource`, or `RuntimeAssetBinding` retains its own source. Realms without
a document base, including native DOM shims, retain `/pack-index.json`; Worker
hosts use `execution.assetCatalog` to supply the deployed catalog URL.

When `execution` is present, realm-bound `CreateAppOptions` (`features`,
`plugins`, RHI injection, draw source, membership
timing, and bundler import transport) are rejected instead of working only in a
Host fallback. Construct them in the bootstrap module so `auto` has one
game assembly path in every selected placement.

The machine-readable report contract is [`schema/execution-report.schema.json`](./schema/execution-report.schema.json). Shared Kernel eligibility and storage rules are owned by [`@forgeax/engine-ecs`](../ecs). The production reference and benchmark commands are in [`hello/multithreaded-execution`](../../apps/hello/multithreaded-execution).

`report.frame` is the host-owned frame-credit projection. Ordinary local
loops admit at most two unresolved renderer receipts; a saturated loop defers
World update and draw. A successful current-generation completion can resume
that blocked frame before the next Host callback, using the actual elapsed
interval. Several blocked callbacks coalesce into one continuation; completions
without a blocked frame do not schedule extra work. The World owns clamping and
fixed-step catch-up. Pauses and device-loss recovery freeze simulation; split
rendering also freezes admission while its Render Worker is replaced.
`submitted`, `completed`, and
`inFlight` satisfy `inFlight = submitted - completed`; `highWater` records the
maximum in-flight depth and `throttledTicks` records intentional skips. A
receipt rejection is settled before its structured error is fanned out, so a
throwing listener cannot leak an unhandled Promise rejection. The Engine Worker
keeps its existing one-credit protocol and reports the same shape with
`inFlight` in `{0, 1}`.

## Renderer feature passthrough

`CreateAppOptions.membershipTiming` is a transparent Render option. App does
not timestamp frames or own timing reasons; it forwards the value to Runtime
and Render. Omit it for zero timing work, use `cpu-control` for the independent
CPU control path, or use `gpu` for bounded backend-aware evidence.

`CreateAppOptions.captureReflectionFallbackReadback` forwards the explicit
Render pixel-diagnostic option. Omit it during gameplay to avoid full-frame HDR
readback; source receipts still publish after GPU completion.

`CreateAppOptions.gpuPassTiming` follows the same transparent projection. App
does not admit a timing capability, create a session, allocate a `frameId`, or
own a receipt. The host uses the Render-owned sequence `gpuPassTiming` opt-in
-> `draw()` receipt -> `observe(receipt, { include: ['timings'] })`, then reads
the Render status, closed reason/error `code`, and recovery `hint`. When App
drives `draw`, a plugin obtains that same receipt from the Render-owned
`frame-submitted` event. Membership
timing remains producer-specific and is not generic accepted GPU evidence.
Under a Render Worker, frame credit returns at GPU completion; the receipt's
timing follows in its own message once readback resolves, so the latest timing
can trail the latest completed frame. It carries `skippedFrames`, the frames
the Worker rendered untimed because every timing slot was in flight.

`CreateAppOptions.outputColorSpace` (`'srgb'` default | `'display-p3'`) is forwarded to
Render without App policy. Under Worker execution it reaches both the local Renderer and the
split render worker. App does not probe `matchMedia` and does not own a fallback. The negotiated
result is Render's `inspect().output.colorSpace` in the realm that owns the Renderer, and
`renderer.setOutputColorSpace(space)` switches it at the next draw. See
[Render §Display-P3 output colour space](../render/README.md#display-p3-output-colour-space).

`CreateAppOptions.features` is the transparent app seam for producer-owned
renderer features. The array is forwarded to the existing renderer options
without reordering, copying, or adding an App-level VFX branch. A feature host
therefore remains the owner of its feature and lifecycle:

```ts
import { createApp } from '@forgeax/engine-app/browser';
import { createVfxRuntimeHost } from '@forgeax/engine-vfx/render';

declare const canvas: HTMLCanvasElement;
declare const camera: import('@forgeax/engine-vfx/render').ParticleRenderCameraSource;
declare const bundler: import('@forgeax/engine-app').BundlerOptions;

const vfxHost = createVfxRuntimeHost({ camera });
const result = await createApp(canvas, { features: [vfxHost.feature] }, bundler);
if (!result.ok) {
  console.error(result.error.code, result.error.hint);
  throw result.error;
}
result.value.start().unwrap();
```

The app does not attach a VFX World or registry. Call
`vfxHost.attachWorld({ world, assets })` before the first update and
`vfxHost.detachWorld({ world })` during teardown. Inspect structured Result
errors by `code`, `expected`, `hint`, and `detail`; do not treat a successful App
construction as proof that a particle asset is ready or visible.

## Point-shadow recipe

The optional `pointShadowPlugin()` is the App recipe for consuming the
renderer-owned point-shadow capability. It injects the existing `renderer`
provider and publishes `ctx.pointShadow`; it does not create a second renderer,
atlas, or frame loop. `ctx.pointShadow.inspect()` returns detached
`PointShadowInspection` facts from the last completed frame, and
`ctx.pointShadow.admit(requested)` returns a structured Result before a game
publishes a request. Capacity is derived from Render's
`SHADOW_ATLAS_DEFAULT_LAYERS` SSOT, and missing `storageBuffer` support, a
shader build without `pointShadows: true` (`detail.capability:
'pointShadowShader'`, inspection status `unavailable`), or an over-budget
request is an actionable error rather than a silent fallback.

```ts
import { pointShadowPlugin } from '@forgeax/engine-app';
import { createApp } from '@forgeax/engine-app/browser';

const result = await createApp(canvas, { plugins: [pointShadowPlugin()] }, bundler);
if (!result.ok) throw result.error;
const admission = result.value.pluginContext.pointShadow?.admit(requestedShadows);
if (admission !== undefined && !admission.ok) throw admission.error;
```

## Frame-loop responsibility

Every frame follows one host-owned sequence:

```text
measured deltaSeconds -> world.update(deltaSeconds) -> renderer.draw({ source: lease })
```

The host measures the delta once and forwards that same value to its World. A `World` validates the delta, owns `Time` and `FixedTime`, runs its `Update` and `FixedUpdate` schedules, and applies its own time policy. App does not maintain an elapsed clock, clamp time, register frame callbacks, or offer a second scheduling surface.

`pause()` cancels frame scheduling without changing World time or submitting a
replacement frame. `resume()` resets the host timestamp before the next frame,
so the paused wall-clock interval is not added to `Time.elapsed`. A paused
`stepFrame(deltaSeconds)` deliberately runs the complete World update and draw
sequence with that delta; use it for deterministic tools and expiry journeys,
not as proof that ordinary pause keeps time frozen. `stepFrame(deltaSeconds, {
render: false })` runs the same World update (input, `Time`, `Update`,
`FixedUpdate`, host camera reconciliation) but submits no picture and needs no
receipt credit, on the local loop and in the Worker composition (the Engine
Worker settles it with `simulation-complete` and publishes nothing to the Render
Worker). Level visibility and physics membership transitions wait for a
frame admitted for a picture. The next drawn frame carries the advanced
sample time and a temporal reset. Picture-derived answers such as GPU picking
and submitted terrain height stay at the last drawn frame until then.

The co-located frame loop checks receipt credit before an automatic update and
draw. Split execution tracks separate simulation and picture credits. Use
`app.execution.report().frame` for simulation progress and
`app.execution.report().render` for split picture progress.
The loop reserves its single next Host callback before synchronous World/render
work, so a Host whose delay starts at the request does not add that work to every
frame interval. Pause and stop cancel that reservation; a synchronous resume
owns exactly one replacement. This does not change the two-receipt limit or
promise a particular Host callback cadence. A credit-return continuation keeps
that same reservation, and pause, stop or observed device recovery retires the
blocked frame.

`app.execution.setFrameRateLimit(fps)` caps admitted frames on both the local
loop and the Worker Host; `null` (the default) admits every display callback.
The limit selects display callbacks, so a 30 FPS limit on a 60 Hz display admits
every second callback with an even interval instead of alternating short and
long frames. A due frame that waits for credit keeps the cadence anchored to its
display callback. Each admitted frame still measures its real delta, so World
time, `TimePolicy.maxDeltaSeconds` and fixed-step catch-up are unchanged. A
value that is not `null` or a finite positive number throws `RangeError`.

`app.onError` receives structured failures from the World update and renderer draw paths.

```ts
const unlisten = app.onError((error) => {
  console.error(error.code, error.hint);
});

const started = app.start();
if (!started.ok) console.error(started.error.code, started.error.hint);

// Pause scheduling without destroying the realm:
unlisten();
app.stop();

// Final ownership release:
await app.dispose();
```

`App.lastError` retains the most recent dispatch failure after the listener
callback runs, so an AI host can inspect the same object without scraping
console output:

| Fact | Recovery surface |
|:--|:--|
| `app-system-update-failed` | `detail.cause` preserves the original failure and `detail.systemName` identifies the owner when known. |
| Renderer or device failure | `app.onError` and `lastError` expose the closed error code with `expected`, `hint`, and discriminated `detail`. |
| No failure observed | `lastError` is `undefined`; do not infer readiness from App construction alone. |

Scene admission is sampled after the App's source World update. An optional
`sceneAdmission: () => 'scene' | 'ui-only'` getter belongs to that source realm.
It changes frame content without adding another World or frame loop. UI-only
frames preserve pending scene edits and the next scene's temporal reset.

## Opt-in CPU profiling

Performance tooling passes one `Profiler` capability through the canvas or assemble options. App
and Render write bounded records into that capability only while a capture is active; default App
construction has no profiler work and no capture artifact.

```ts
import { createProfiler } from '@forgeax/engine-profiler';

const profiler = createProfiler();
const result = await createApp({ renderer, world, profiler });
if (!result.ok) throw result.error;

const started = profiler.startCapture({ frameLimit: 120, eventLimit: 1024 });
if (!started.ok) throw started.error;
// Run the App for the requested frames, then finish the bounded session.
const capture = started.value.finish();
if (!capture.ok) throw capture.error;
```

Read `profiler.phaseCatalog` for the owner-declared App and Render relation. Use
`validateProfileCapture(capture.value)` before persisting or passing an artifact to the CLI. The
profiler is a CPU diagnostic capability; it does not replace ECS schedules, GPU timestamps, or a
browser UI.

## Time policy

Canvas-form callers configure the World time policy when they create the App.

```ts
const result = await createApp(canvas, {
  time: {
    fixedDeltaSeconds: 1 / 60,
    maxStepsPerUpdate: 4,
    maxDeltaSeconds: 0.1,
  },
});
```

Systems read time through ECS resources:

- `Time.delta`: validated variable-rate seconds for the current frame. The first frame after `start()` or `resume()` has no measured interval and advances by one nominal frame (1/60 s), so `Time.delta` is always positive on a running loop.
- `Time.elapsed`: accumulated validated variable-rate seconds.
- `FixedTime.delta`: fixed simulation interval.
- `FixedTime.tick`: completed fixed updates.
- `FixedTime.overstep`: seconds accrued toward the next fixed update.
- `FixedTime.droppedSeconds` and `FixedTime.droppedUpdates`: explicit metrics when the configured catch-up cap truncates work.

The assemble form preserves the injected World's policy. Create that World before assembly instead of passing a competing app option.

```ts
import { World } from '@forgeax/engine-ecs';
import { createApp } from '@forgeax/engine-app';

const world = new World({ time: { fixedDeltaSeconds: 1 / 120, maxStepsPerUpdate: 8 } });
const result = await createApp({ renderer, world, plugins: [myPlugin] });
if (!result.ok) throw result.error;
result.value.start().unwrap();
```

## Callback deletion migration

`registerUpdate` is deleted. Convert each former callback into a named ECS system and select its schedule explicitly.

```ts
import { Time, Update, defineSystem } from '@forgeax/engine-ecs';

const AnimateHud = defineSystem({
  name: 'animate-hud',
  queries: [],
  fn: (world) => updateHud(Math.sin(world.getResource(Time).elapsed)),
});

app.world.addSystem(Update, AnimateHud).unwrap();
```

Use `FixedUpdate` for deterministic simulation.

```ts
import { defineSystem, FixedUpdate } from '@forgeax/engine-ecs';

app.world.addSystem(FixedUpdate, defineSystem({
  name: 'step-combat',
  queries: [],
  fn: () => stepCombat(),
})).unwrap();
```

Schedule ordering is ECS data. Use `before`, `after`, system sets, and token-first mutation APIs rather than a callback list.

## Input and plugins

The canvas form inserts the input backend and activates its scan system on `Update` before user systems. Gameplay systems consume the frozen `InputSnapshot`; they do not install raw browser event listeners.

```ts
import { INPUT_SNAPSHOT_RESOURCE_KEY, type InputSnapshot } from '@forgeax/engine-input';
import { Update, defineSystem } from '@forgeax/engine-ecs';

const ReadInput = defineSystem({
  name: 'read-input',
  queries: [],
  fn: (world) => {
    const input = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
    if (input.keyboard.down('KeyW')) moveForward();
  },
});
app.world.addSystem(Update, ReadInput).unwrap();
```

Pass optional capabilities as native Cordis plugins. Providers are explicit:

```ts
import { audioPlugin } from '@forgeax/engine-audio';
import { webAudioPlugin } from '@forgeax/engine-audio/webaudio';
import physics3d from '@forgeax/engine-physics-rapier3d';

const result = await createApp(canvas, {
  plugins: [webAudioPlugin(), audioPlugin(), physics3d],
});
if (!result.ok) throw result.error;

const feature = await result.value.pluginContext.plugin(optionalGameplayFeature);
await feature.dispose();
await result.value.dispose();
```

Each App uses one `pluginContext`. The canvas form may borrow an existing
Context, including a native isolated service scope; it disposes only the Fibers
it installed. App uses native `ctx.get(name)` for optional capabilities in a
borrowed plugin scope, retaining Cordis's active-provider check. Ordinary plugins
declare `inject` and read `ctx.service`; App does not require its caller to inject
unused audio/physics or escape to the root. Cordis `inject`, `provide`, `effect`, and
`Fiber` are the only composition lifecycle. `stop()` controls frame scheduling;
`dispose()` drains plugin effects and releases Host/renderer ownership. An
assemble-form host still owns the World and renderer objects it supplied, while
the App owns the Cordis realm it assembled around them.

## Gameplay tests without a browser

`createGameTest({ plugins })` builds a World with the scene hierarchy, the
input scan and the plugins you pass, and no renderer, window or assets. It is the
same World, schedules and plugin realm a running game uses, so a rule written as
a system or a `world` / `physics` plugin runs unchanged.

```ts
import { createGameTest } from '@forgeax/engine/app';
import physics3d from '@forgeax/engine/physics-rapier3d';

const game = await createGameTest({ plugins: [physics3d, myGamePlugin] });
game.input.press('d');
game.step(60); // 60 fixed steps, the same on every machine
expect(game.world.get(player, Transform).unwrap().pos[0]).toBeGreaterThan(3);
await game.dispose();
```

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

## API index

Canvas construction uses `@forgeax/engine-app/browser`; the package root exposes
the realm-neutral assembly with an explicit platform lease.

| Entry | Shape | Purpose |
|:--|:--|:--|
| `createGameTest(options?)` | `Promise<GameTest>` | A renderer-free World with scene, scripted input and the given plugins, for gameplay tests in Node. |
| `createApp(canvas, options?, bundler?)` | `Promise<Result<App, CanvasAppError>>` | Creates the canvas-form World, renderer, plugins, input, and frame loop. |
| `createApp({ platform, renderer, world, plugins?, ... })` | `Promise<Result<App, AssembleAppError>>` | Assembles host-owned renderer and World without replacing their policy. |
| `CreateAppOptions.time` | `TimePolicy` | Policy used only for the newly created canvas-form World. |
| `CreateAppOptions.features` | `readonly RenderFeature<unknown>[]` | Existing renderer feature seam, forwarded by reference and order. |
| `CreateAppOptions.ssrIdentity` | `SsrAdmissionIdentity` | Optional exact source/tree/lock/build binding for the renderer-owned SSR M0 inspection; omission means SSR is not requested. |
| `CreateAppOptions.execution` | `ExecutionOptions` | Names the bootstrap module and composes independent Engine Worker, Render Worker and shared-kernel policies (`auto`, `true`, or `false`). |
| `ExecutionOptions.assetCatalog` | `ExecutionAssetCatalog` | Supplies the serializable catalog URL and optional scope fence to the selected Engine realm. |
| `App.execution.report()` | `ExecutionReport` | Returns schema-valid worker decisions, Host capability observations, the actual Render Worker backend/storage-buffer capability and limit, health, frame-credit, performance, audio, and fault projection. |
| `App.execution.rebuild()` | `Promise<Result<ExecutionReport, AppError>>` | Rebuilds only a poisoned Worker World with a new identity. |
| `App.execution.setFrameRateLimit(fps)` | `void` | Caps admitted frames to `fps` on display callbacks with an even cadence; `null` removes the cap. Throws `RangeError` for other non-positive or non-finite values. |
| `App.start()` | `Result<void, AppError>` | Arms the rAF loop. |
| `App.stop()` / `pause()` / `resume()` | `Result<void, AppError>` | Controls the rAF lifecycle. |
| `App.dispose()` | `Promise<Result<void, AppError>>` | Drains the Cordis realm, Host resources, and renderer ownership. |
| `App.pluginContext` | `Context` | Native Cordis realm for runtime and asset-resident game plugins. |
| `App.stepFrame(deltaSeconds, { render? })` | `Result<void, AppDispatchError>` | While paused, advances one deterministic update/draw frame through the same App frame authority used by rAF; `render: false` runs the update only. |
| `App.releaseSurfacePreserveWorld()` / `restoreSurface()` | `Promise<Result<void, RhiError>>` | Temporarily pauses presentation and relinquishes the canvas surface while preserving the same World, Renderer, registry, and execution authority; restore resumes only a loop that was running before release. |
| `App.onError(callback)` | `() => void` | Subscribes to structured World and renderer failures. |
| `App.world` / `App.renderer` | readonly | Exposes the assembled ECS and renderer instances. |

For split rendering, `report.render.capabilities` and
`report.render.limits.maxStorageBuffersPerShaderStage` are copied from the
Render Worker's ready message. They describe its actual device and remain
separate from Host worker feature detection. The fields follow the
[`RenderInspection`](../render/src/render-contract.ts) capability contract and
are checked by the [ExecutionReport validator](src/execution/schema.ts) and
[JSON schema](schema/execution-report.schema.json).

## Load progress

One page-level model reports what is loading and how far it is. Engine
producers add work in whichever realm does it; Worker realms post cumulative
counters to their page (bound by `ExecutionInitMessage.loadProgressScope`) at
most every 100 ms, so the stub and a real GPU report the same work.

| Phase | Producer | Units |
|:--|:--|:--|
| `engine-code` | Generated host module start (the cover counts page script bytes before it) | 1 |
| `workers` | Engine Worker spawn/start, Renderer creation, Render Worker start | workers and renderers started |
| `downloads` | Every package read (catalog, Pack, artifact, Bundle range, loader binary) | files; bytes from `Content-Length` (transfer size) |
| `assets` | Every new `AssetRegistry.load` (decode, programs and adoption included) | assets loaded |
| `pipelines` | Pipeline-library preparation (whole batch upfront) and every async pipeline compilation | pipelines compiled |
| `scene` | Plugin bootstrap, root activation and World commit | 1 per realm creation |
| `first-frame` | Startup cover `prepare()` until it has entered | 1 |

| Entry | Purpose |
|:--|:--|
| `beginLoadSession(id, phases, { startedAt? })` | Start measuring on the page; work unfinished at that moment, including work in flight, belongs to the session. |
| `addLoadPhases(phases)` | Add App phases and weights to the active session. |
| `addLoadWork(phase, { total?, done?, totalBytes?, bytes?, item? })` | Report increments from any realm. Undeclared phases are shown with weight 0. |
| `beginLoadWork(phase, item?)` | One indeterminate unit; returns its idempotent completion. |
| `endLoadSession(id)` | Finish at 100% and notify subscribers at once. |
| `readLoadProgress()` / `subscribeLoadProgress(listener)` | Current `LoadProgressSnapshot`; subscribers are coalesced to 10 Hz. |
| `describeLoadProgress(snapshot, labels?)` / `resolveLoadProgressLabels(input)` | Plain-words view (`activity`, `detail`, `percent`, `elapsed`) with English defaults and App labels. |

Phase state is derived from counters: no work is `pending`, unfinished work is
`active`, finished work is `done`. A phase may still discover work until it is
settled, so its fraction is `done / (total + 1)` (the smaller of that and byte
completion). It settles when its known work is finished and it is declared
`bounded` (the producer reports its whole total first), when the session's last
declared phase gets work, or when the session ends; phases without any work
also settle at the last phase. Fractions are held at their session maximum;
overall progress is their weighted mean and never decreases while totals grow. The
current phase is the most recently activated phase with unfinished work; a
shown phase that is still active stays at least 1 s before a newer one replaces
it, so overlapping work (downloads during a map stage) stays readable.
The generated host renders the `startup` session (`ENGINE_STARTUP_PHASES`) on
its cover; games run their own sessions for later loads.

## Boundaries

- `createApp` returns `Result`; inspect `.ok`, `.error.code`, and `.error.hint` rather than swallowing failures.
- `createRenderer` is the lower-level route. Its host is responsible for `world.update(deltaSeconds)` and renderer drawing.
- Demo motion failures are engine or schedule integration failures. Do not restore a demo-local callback or manual frame loop workaround.
- Deterministic preview and tooling seeks must pause the App and use `stepFrame`; they must not call `world.update` or `renderer.draw` as a parallel frame path.
- `Camera.clearColor` belongs to the Camera component, and bundler wiring belongs to `BundlerOptions`; neither is an App time responsibility.

See `packages/app/src/types.ts` for option and Result types, `packages/app/src/internal/frame-loop.ts` for the frame-loop implementation, `packages/plugin/README.md` for the Cordis lifecycle, and `packages/ecs/README.md` for World schedule and time semantics.

### SSR M0 identity binding

SSR dependency inspection is opt-in. Pass the exact four-field identity when the
host requests the fallback projection:

```ts
const result = await createApp(canvas, {
  ssrIdentity: { sourceHead, sourceTree, lockSha256, buildSha256 },
});
```

With `execution`, return `PreparedExecutionBootstrap.ssrIdentity` instead of
passing a top-level option. App validates the four string fields and transports
the same value to the local, Engine Worker or Render Worker constructor. App
does not derive or certify provenance; the bootstrap owner defines its scope.

Then read `result.value.renderer.inspect().ssrDependencies`. Without
`ssrIdentity`, the projection is explicitly `requested: false` with
`failure.code === 'ssr-not-requested'` and zero SSR work; it is not an unknown
device or an admitted result. For a requested but unbound renderer, the
projection keeps `identity: undefined` and returns a closed failure whose
`detail.action` tells the AI user to bind/rebuild the owning receipt. Every
other blocked result exposes the same owner-directed `detail.action` alongside
`code`, `expected`, and `hint`.

The identity opt-in enables the inspection seam; the current frame still has to
contain at least one validated Standard PBR renderable before the renderer asks
the producer for the fallback MRT. A frame with no such renderable therefore
reports `requested: false` and zero work even when `ssrIdentity` is present.
Treat that as a consumer-demand fact, not as proof that the device or producer
is unavailable. After the first draw completes, inspect again so the asynchronous
format probe and temporal submit receipt have had a chance to publish.

## Remote component discovery

Quick start in a Node (`upstream-webgpu`) host:

```ts
import { createApp } from '@forgeax/engine-app';

const result = await createApp({ world, renderer, remoteServe: true });
// Use the existing WS client to call the existing introspect method.
```

The app host derives JSON-safe descriptors from the global ECS component
registry after plugins build. It injects those descriptors into the existing
remote `introspect` response; app does not define, validate, or own a component.

| Boundary | Contract | Recovery |
|:--|:--|:--|
| App -> remote | `startServer({ introspection })` carries data only | If remote is absent, pass `remoteServe: true` from the host that owns startup policy |
| Remote -> consumer | Existing `eval` and `introspect` methods remain the full surface | Use the returned `RemoteError` fields, never message parsing |
| ECS/render | Registry and `Visibility` remain package-owned | Use `_import('@forgeax/engine/render')` in eval, not app-local labels |

The descriptor is a transport projection, not a live token: it contains schema,
field reflection, labels, and JSON-safe metadata, but no methods or validator
functions. Camera, picking, lifecycle, assets, and VFX shadow policy remain
outside the app host.

## Live observation

`App.observation` operates on the actual World in its Engine realm. `find({ name?,
limit? })` returns bounded named entities and world positions; `focus({ name,
distance? })` requires an exact unique name, or an internal entity handle may be
provided. Focus is asynchronous so an Engine Worker can request bounds from its
Render Worker. DevKit projects handles into revision-bound public references.
Find and camera state remain source-World operations; bounds stay with the
renderer projection. Pending bounds reads fail when the render session ends,
and the observer camera is reasserted before either drawing or publishing.

`camera.set({ position?, target? })` acquires a transient observation camera from
the current game camera. It does not write the authored camera. `camera.get()`
reports `control: game | observer`; `release()` removes observation control and
restores a live game camera. Focus unions the selected entity subtree bounds from the Renderer and fits the observation camera projection. Plain transform targets retain point focus. A mesh whose renderer bounds are unavailable is rejected before camera acquisition; explicit position, target and distance remain overrides. All changes remain
runtime-only and disappear when the World is replaced.

An observer borrows its source camera's declared `CameraView` and companion
effects through the native ActiveCamera viewpoint selection. It replaces that
one composition slot, preserves other views and restores the original roster on
release. The source camera's transform, view budget and effect components are
never rewritten; lens-dependent effects resolve against the observer's lens.

## Project plugin roots

DevKit supplies one plugin asset root and program table per realm. The existing asset provider owns `pluginPrograms` and the optional `runtimePacks` capability. `activateExecutionRoot` only mounts the selected root through the native startup barrier, after game Host readiness. Engine main and Worker use the same contract; `PreparedExecutionBootstrap.pluginPrograms` and `.runtimePacks` are constructed inside the target realm, never cloned over MessagePort, while `.root` only selects its GUID. Host DOM/audio plugins use the Host root and existing POD bridges. Code/config changes replace the session; World state is not restored by a failed replacement.

Root mount failures cross Cordis as native Errors carrying the original `code`,
`expected`, `hint` and `detail`, including the original nested cause. The native
startup barrier retains that Error in `PluginStartupError.detail.cause`; preserving
these diagnostics does not repair the underlying asset or activation failure.

### Game channel: World state to UI, UI commands to World

A game's World plugin and UI plugin may run in different realms (Engine Worker and
page). `GameHost.port` (World) and `GameHost.presentationPort ?? GameHost.port`
(UI) are the two ends of one `MessagePort` pair. `defineGameChannel` gives that
pair one typed contract instead of hand-written message shapes:

```ts
// shared/hud.ts -- imported by both plugins
import { defineGameChannel } from '@forgeax/engine/app';
export type HudCommand = { readonly kind: 'pause' };
export const Hud = defineGameChannel<{ health: number; score: number }, HudCommand>('my-game/hud', {
  command: (value): value is HudCommand =>
    typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'pause',
});

// World plugin
const hud = Hud.publish(host.port);            // dispose() in the plugin's cleanup
hud.set({ health, score });                    // call every frame; posts only on change
hud.onCommand((command) => { /* validated */ });

// UI plugin
const hud = Hud.subscribe(host.presentationPort ?? host.port);
hud.onState((state) => { /* current state now, then every change */ });
hud.send({ kind: 'pause' });
```

- State is one flat record of structured-cloneable values. `set` compares each
  field with `Object.is` against its own copy, so the caller may reuse or rebuild
  the record freely; round numbers the UI shows rounded, or every frame differs.
- Nothing is posted until a UI subscribes. A UI that mounts late or remounts is
  sent the current state.
- Commands arrive as untyped data from another realm. Only values the `command`
  guard accepts reach `onCommand`; the rest are counted in `rejectedCommands`.
  A channel declared without a guard delivers no commands.
- Several channels can share the port; each sees only its own name. The port is
  borrowed: `dispose()` stops listening and leaves it open for the Host.
- On-screen controls do not need a channel; they write `GameHost.virtualControls`.

### Game saves and save formats

`GameHost.saves` stores one JSON record per slot for the project (IndexedDB in a
browser, the platform record store on desktop and Player hosts). A slot holds
`{ version, data }`; slot names match `[a-z0-9][a-z0-9_-]{0,63}` and a record is at
most 1 MiB. `read` and `write` return a `Result` with `invalid-slot`,
`invalid-save` or `storage-unavailable`.

Declare the shape once with `defineGameSaveFormat` instead of checking `data` by
hand. The format validates what is read and written and upgrades older saves:

```ts
import { defineGameSaveFormat } from '@forgeax/engine/app';

const Progress = defineGameSaveFormat<{ level: number; coins: number }>({
  version: 2,
  schema: {
    type: 'object',
    required: ['level', 'coins'],
    properties: { level: { type: 'integer', minimum: 1 }, coins: { type: 'integer', minimum: 0 } },
  },
  // migrations[n] turns version n data into version n + 1 data.
  migrations: { 1: (old) => ({ ...(old as { level: number }), coins: 0 }) },
});

const loaded = await Progress.read(host.saves, 'progress'); // Result<data | null, failure>
await Progress.write(host.saves, 'progress', { level: 3, coins: 40 });
```

- `schema` is the JSON Schema subset tools use: `type`, `properties`, `required`,
  `additionalProperties`, `items`, `enum`, `const`, `minimum`, `maximum`,
  `minLength`, `minItems`, `maxItems`.
- Shipping a changed shape means raising `version` and adding the migration from
  the previous one. Migrations must cover every version from the oldest supported
  one without a gap; a gap throws when the format is defined.
- `read` upgrades in memory and does not rewrite the slot. A save newer than the
  format, or older than its first migration, is `unsupported-version` with the
  stored `version`. Data that does not match, or a migration that throws, is
  `invalid-save` with `reason` naming the field. Decide what the player sees for
  each; do not overwrite an unsupported save without asking.
- `write` refuses data outside the schema before touching storage.

### Runtime Pack assembly

`assembleRuntimePacks(context, assetAssembly, options)` returns
`{ producer, catalog, fetcher }`. The Catalog joins delivered and runtime outputs;
use this returned Catalog and fetcher for additional readers, including the
five-action reader. Pass the Host's existing `scopeId` explicitly when creating
that reader. `assetAssembly.catalogSource` continues to denote the delivered base.
The owning Registry reuses its privately prepared CPU payload; it does not read
back the encoded package. An independent preview App needs only the returned `catalog`: its existing
`openPackage` method binds publication bytes and artifacts. The preview owns its
Registry and World, follows subsequent publications, and has no producer.
The merged Catalog preserves each source's captured root revisions alongside its
rows and forwards the corresponding delta windows. This keeps publication order
independent of Runtime Pack's stable content generation through fresh readers and
offline restoration.

When `assetSource` is omitted, the existing base Catalog supplies fixed dependency
captures owned by assets-runtime. Original bytes are retained once and requested
domain inputs decode lazily;
restoration uses its original GUIDs, output set and generation in the new scope.
Mesh and cooked Material dependencies can therefore survive loss of the original
transport. App verifies every stored artifact and uses the ordinary domain loaders.
A delivered plugin sibling still requires its owner's portable program closure;
a load-only program entry is insufficient for durable capture.
The assembly derives that closure from the existing `pluginPrograms` provider,
including tool declarations, executor artifacts and version evidence. It inherits
the provider's Host imports and program host unless options replace them. Restored
contracts enter the same native tool registration path; withdrawal retires only
unreferenced owned programs, while existing Fibers retain their captured executors.
For runtime-authored sources, App derives inline tool contracts through Import and
selects commands for the current target after full contract validation. Fixed
publications retain `executions` for all prepared targets; App derives the target
from its Context, keeps every definition readable, and registers only that group's
programs and tool memberships. Other groups survive a snapshot unchanged and do
not require their Host imports here. A mixed publication needs the complete
producer archive through `assetSource.exportSource` when the current provider
alone cannot cover every sibling; missing groups never become empty contracts.

App installs this capability in the existing asset provider using `pluginPrograms`
and optional `runtimePacks` options; execution bootstraps supply the same inputs
in their own realm. Game plugins can inject `runtimePacks`; an App owner can
read it through `app.pluginContext.get('runtimePacks')`. The caller of the
low-level assembly function is the `pluginPrograms` providing Fiber, so publication can
update that provider through native Cordis ownership. Allow one runtime assembly
per realm Registry. Create downstream readers after assembly, and dispose them
before the providing Fiber. Withdrawing runtime content keeps base content available
while that provider lives. Disposing the provider withdraws its producer and detaches
the Catalog without restarting source IO; dispose the asset assembly in that same
lifetime. Plugin activation still uses `mountPluginAsset` / `startPluginAsset`;
reading a definition does not evaluate its module or create another installer.

The existing live inspector exposes the same native Context through
`simulation.pluginContext` in Node, browser main and Engine Worker projections:

```js
const runtime = simulation.pluginContext.get('runtimePacks');
return runtime.producer.inspect();
```

The Node remote server loads only when its native startup path executes. Browser
module preparation must not crawl that server or optimize its `ws` dependency;
the browser remote bridge uses its native WebSocket transport.

Node eval resolves configured public module specifiers through the same Host
import bindings, with native Host import for other requests. This is the existing
full-access agent route; it does not grant frontend callers access to
`engine.run.eval`. Workspace UI operations use their authorized command channel,
which also works before the preview frame loop starts.

Filesystem project metadata includes the resolved `assetRoots` from the project
owner. Catalog sources may include builtins or dependencies outside those roots;
consumers use the roots to present authored files without changing runtime identity.

The project session exposes `runtimePack(input)` through existing Workspace
ToolApi contributions. Callers use `projectId`, `targetId` and `worldId` from
`engine.workspace.get`; the project target follows the session's actual World
after readiness. These operations target the project App. Independent preview
and Play targets are not implicitly selected.

Workspace capture requires a new completed `ready` frame from its own canvas
within ten seconds. A timeout retains the requested target's frame floor,
submitted/ready counts, presentation extent, Renderer environment inspection,
execution report and bounded errors. A healthy editor target does not qualify
an independent resource preview; diagnose the target named in the failure.

| Tool suffix under `engine.runtime-pack` | Input and behavior |
|:--|:--|
| `inspect`, `snapshot` | Inspect admitted definitions/import identities, or export durable source JSON. |
| `admit`, `generate`, `restore`, `withdraw` | Pass `content`, `instance`, `snapshot` or `packageId` to the existing producer. No frame or open preview is required. |
| `plugin-install`, `plugin-inspect`, `plugin-dispose` | Install by `guid`, inspect this connection's native Fibers, or dispose by native `uid`. |
| `prepare` | Optional Host producer accepts `source`; JS validation and TS conversion produce a program without executing or admitting it. |

Plugin ownership comes from the trusted ToolApi caller connection, not payload
fields. Each connection owns a native Workspace child scope; UID lookup is
restricted to its direct installations. Disconnect releases that scope. Closing
the project asks the old browser session to release all Workspace installation
scopes before the result channel is removed, including before the first preview.
Game Fibers and admitted Pack definitions remain owned by the borrowed App.
Closing a preview does not revoke project-level installations belonging to other
connections. A reported native cleanup failure remains a failed close.
Workspace disposal uses Plugin's bounded native cleanup observation, including
effect errors that Cordis logs without rejecting `dispose()`. The existing
target failure state blocks repeated release, installation and successful close
after incomplete cleanup; an empty native scope does not clear that failure.

| Closing evidence | Recovery |
|:--|:--|
| Native `completed` response | Close the Workspace session. |
| Known native `failed` or `timeout` | Preserve and propagate the failure through replacement and disposal; later disconnect does not erase it. |
| Lost transport without a known native cleanup failure | Retire the old session with `cleanup: 'unconfirmed'`. Existing exact lost-target reopen remains available; `project.open`/`project.close` tool results include `retiredTarget`. |

A close acknowledgment timeout retains observation of the original connection;
later loss permits the same unconfirmed retirement. Closing immediately stops
admitting replacement connections. A transport timeout is not a native cleanup
timeout.

The browser's existing transport-disconnect callback aborts its pending operations
and releases Workspace installation scopes locally. It preserves the App and game
Fibers. The backend cannot infer completed cleanup from that callback's existence.

The workspace runtime keeps an adopted Play target alive while its initial
readiness is pending. Stop waits for that handshake before asking the browser
to clean up, so loading modules retain their server. The presentation must preserve
native frame scheduling until cleanup acknowledgment; an unselected iframe can
be transparent and pointer-inert, but CSS visibility must not suspend its startup.
Failed readiness preserves
the target and rejects Stop; unpublished preparation still cancels directly.
Play forwards the provider's existing browser generation, so retiring a previously
connected game during refresh never waits for a replacement game document.
The parent's refresh also retires a Play still in its first startup: the old
parent document has discarded that game, so no first handshake can arrive.

Transport cancellation can end a ToolRun before native cleanup finishes. A
cancelled terminal is not cleanup evidence: inspect the connection's installations
after the pending operation drains. An install cancelled during result delivery
disposes only that newly created Fiber. Explicit successful disposal reports
`cleanup: 'completed'`; failures preserve the native cleanup diagnostic.

## Host streaming audio observations

`execution.report().audio.streaming`, when available, carries aggregate encoded/PCM/pending bytes, pending reads and underruns from the existing Host consumer. Main and Engine Worker frame paths share the same closed intents. Pool Workers receive no audio objects. Rebuild replaces the consumer and fences old reads; [the audio owner](../audio/src/webaudio/README.md#long-audio-through-source-meta-and-guid) defines buffering/control/failure semantics.

`AppHostAdapter.createHostAudio` is the Host-only consumer factory for shared native bus effects, including local Apps without an execution bootstrap. App passes the resolved device/project `settings.audio.host` after startup configuration, calls it again on rebuild, and never serializes it into Worker initialization. Return a fresh consumer per generation; read [the Host assembly example](../audio/src/webaudio/README.md#app-host-effect-assembly). The legacy `execution.createHostAudio` binding is deprecated for removal in 0.7; supplying both bindings fails before construction.

Generated game Hosts expose the current consumer's engine through borrowed
`GameHost.audio` and resolve the native `executionHostAudioFactory` service for
each replacement. A frontend plugin configures the initial engine in place and
provides a synchronous factory that returns a fresh, configured consumer. Await
that native provider's activation before installing play UI, including when the
frontend itself awaits child UI plugins. App owns all consumer disposal. Read `host.audio` again
after rebuild; never retain the old engine or send native audio objects to Workers.
App starts before awaited frontend activation so runtime asset work can proceed;
this ordering supports games that send play commands after frontend configuration,
and does not delay Engine startup audio until the frontend is ready.

For [quantized music](../audio/README.md#quantized-layered-music), load ordinary
clips on the Host and call `consumer.prepareMusic` in that factory. Engine Worker
frames receive the bounded Host music state and send ordered controls; music
preparation bytes and native objects stay on the Host. `audio.music` and
`audio.cache` in the execution report retain the owning consumer's observations.
Worker `performance.hostAudioMs` includes state snapshot creation and synchronous
frame publication as well as Host intent consumption, so the feedback cost is
charged to the same audio frame budget.

### Host gamepad feedback

The existing input provider owns browser haptics. Gameplay uses the optional
`GamepadFeedback` World resource and targets from the frozen input scan; see the
[Input feedback contract](../input/README.md#gamepad-feedback). A composite input
backend forwards the same feedback owner. App creates no media bus or second
plugin tree.

Engine Workers create a bounded producer for each World realm. Accepted
frame/simulation completion carries `feedbackIntents` to the Host input owner;
its next `InputBackendSample` carries terminal results and loss count back.
Frame credit, World identity and the input target's attachment/generation fence
old and duplicate output. Candidate failure disposes its producer. Rebuild
revokes the old Host input attachment, and input Fiber cleanup releases only its
owned effect. Render and pool Workers receive no actuator or native Promise.

`app.stop()` stops scheduling; effects already dispatched retain their finite
native duration. Use `feedback.stop(target)` before stopping to request cancel,
or `app.dispose()` to release the owner. Native reset failure is a structured
result, not a physical stop guarantee.

## Native platform injection

Assemble hosts can receive `onFrameSubmitted` and `onFrameCompleted` callbacks.
They use the same receipt identity, World identity and completed presentation
projection as the browser Host. A UI-only completed frame remains `pending`, so
startup controllers cannot mistake a loading screen for game readiness.
`sceneAdmission: () => 'ui-only'` admits only the configured screen UI while
keeping the same App loop and source World updates. Return `'scene'` once the
current activation transaction commits; return `'ui-only'` again
on failure or retirement. This is explicit frame content, not Camera detection.
UI-only receipts cannot consume the next scene's temporal reset after resume.

The root `createApp({ platform, renderer, world })` requires a borrowed `platform` from `@forgeax/engine/platform`.
App requests native callbacks, reads monotonic milliseconds and advances World in
seconds through its existing frame/receipt loop. Hide pauses active execution and
clears acquired input; show resets the time baseline and resumes only an automatic
host pause. Manual pause/stop cancel that intent. App disposal releases its event
and frame leases, leaving the supplied platform alive for its owner.
Once stopped, App ignores late platform events while asynchronous cleanup drains;
surface loss during active execution remains a structured failure.

Local App assembly forwards `memory-pressure` to its existing AssetRegistry's
`releaseReadCaches()`, including while hidden or explicitly paused. Only completed
raw artifact reads are released; pending loads and adopted resources keep their
owner. The same callback stops acting after App stop. This local response does
not provide a new Worker lifecycle transport.

Surface handoff suspends the loop independently of visibility. A show event cannot
resume an unconfigured surface; restoring it while hidden waits for show. An
explicit pause/stop clears both automatic resume intentions. Execution health tracks
the actual loop state, including clock and native scheduling failures.

The explicit `@forgeax/engine/app/browser` factory owns a browser platform when
none is supplied. Its Engine Worker Host also consumes the canvas Window's
Platform clock, frame leases and lifecycle. Hidden startup waits for show; hide
cancels queued frames and held input, suspends the admission deadline, and retains
in-flight credit. Show resets the simulation time baseline and temporal history
without overriding an explicit pause or stop. A completion admitted before hiding
cannot clear that reset. Canvas replacement retires the old platform lease and
binds the replacement; terminal disposal removes the current lease. Real Worker
regressions exercise this path with and without an independent Render Worker.

Canvas sizing and detached-DOM validation belong to that entry; the root entry never selects a host by Canvas shape. An explicit
execution bootstrap rejects realm-bound platform objects; construct native bindings
inside the actual execution realm. This is the local host seam, not a claim that the
complete WeChat project/RHI/UI/Worker target is qualified. See
[WeChat development](../../skills/forgeax-engine-wechat/SKILL.md) for that evidence.

## Renderer inspection through public App eval

`app.remoteEval` executes in the selected Engine realm. Its `execution` root
exposes `inspectRenderer({ signal?, fields? })` (type `ExecutionRendererInspectionContext`):

```js
return await execution.inspectRenderer();
```

The Result contains the complete detached actual `RenderInspection`, including
profile, capabilities, frame and pass names. An independent Render Worker uses
its existing child transport with request, World, source and epoch fences.
Unavailable, cancelled, lost or disposed sessions fail explicitly. Reading does
not draw, release credit, enable recording or change execution placement. Clone
failure is returned, never filtered into a partial successful inspection.
An explicit `fields: ['state', 'frame', 'profile']` selects those actual
owner fields before structured cloning and child transport. The return type is
the corresponding `Pick<RenderInspection, K>`; omission keeps the complete
snapshot. Use this bounded read
instead of repeatedly cloning unrelated scene and resource inventories.
Failures use the closed AppError `app-renderer-inspection-unavailable` with
canonical guidance and `detail.reason`/`cause`; they are returned to the observer,
not dispatched as an App frame fault. The child read has a new 30-second upper
bound derived from existing read-only requests; the caller's absolute deadline
can abort it sooner and is never extended. Existing eval cancellation remains unchanged: queued cancel
prevents execution; admitted code stays attached until it settles. A fixed eval
body can pass an AbortSignal and preserve the caller's original deadline.
Local frontend consumers use the actual `app.renderer.inspect()` directly.
Inspection is neither a hardware-completion nor a pixel/presentation proof.

## Capture completion and issued receipts

Ordinary Render Worker frames await their existing receipt observation promise.
Feature texture completion carries frame, device and graph identity fields;
the returned receipt owns credit and retirement, including host completion holds.
Cooperative completion wrappers retain the submitted frame, device generation,
graph generation and backend identity. Feature-texture completion matches those
facts rather than the wrapper object's reference; a different submitted receipt
still rejects completion.
Timing or snapshot observations join that barrier when enabled. Retirement may
drain only the current physical completion after the prior FIFO prefix has
already completed successfully; early observation/prefix failures still drain
both promises before closing video frames or retiring the receipt.

`rhiCapture.captureFrame()` artifacts include `submittedFrame`. The App awaits the issued receipt completion for the recorded generation before publishing a capture. Missing submissions or retired generations remain unavailable; a prior `lastReceipt` never certifies a new capture.

`createApp(canvas, { dynamicGeometryMeshBudgetBytes })` forwards the explicit retained dynamic mesh byte budget to Render. It remains POD through Engine and Render Worker startup; omission retains 64 MiB. Render validates positive safe integers up to 512 MiB and owns admission, fence retirement, and recovery.

`createApp(canvas, { assetBudgetBytes })` sets the content byte budget of every Engine-created AssetRegistry serving the App World: the main-thread Renderer, the Engine Worker source realm, and the Render Worker Renderer. Omission keeps the 4 GiB default (`DEFAULT_ASSET_BUDGET_BYTES`); `createApp` rejects anything other than a positive safe integer before any realm starts. The budget guards against runaway growth; exceeding it fails adoption with `asset-budget-exceeded` / `available content bytes`.

`createApp(canvas, { textureMipSkip })` forwards the per-quality texture mip skip to every Renderer realm (main thread, Engine Worker and Render Worker). Textures that declare `skippableMips: true` drop that many leading packed mip levels from their GPU copy; other textures are unchanged. Omission keeps 0, the full authored chain. `createApp` rejects anything other than an integer from 0 to 32 before any realm starts.

The browser-local debug bridge accepts `window.__forgeax.captureFrame(options, onSubmitted)`.
Use its submission callback to start a canvas snapshot before GPU completion can yield to
presentation and expire the surface; the capture still waits for the issued receipt.

### Canvas-local workspace input

`EngineWorkspacePresentation.resolveTarget` borrows the live target's public
`EngineWorkspacePreview` operations in the canvas document. The borrowed lease
closes on replacement or native Fiber retirement. The workspace client keeps
generation admission, and the Engine target keeps camera transaction ownership.
Native frontends can submit semantic camera samples
locally; external API and CLI callers continue through the same target operations.

### Texture preview controls

A resource preview may expose `texture: TextureViewControl`. The public workspace
operations `preview.texture.get` and `preview.texture.set` use the same exact
target/generation admission as other preview operations. Reads return bound
source facts and accepted display options. Writes validate and call
`assets.update` on the existing material; its handle and ECS bindings stay stable.
`createTextureWorkspacePreview` retains the source handle and assembles its
material, quad and camera using Preview's shared material contract, whose shader
is compiled into the host manifest. Renderer owns
sampling and real mip residency. The preview closes its entities and
producer references together; host UI owns no resource or execution state.

ExecutionAudioReport derives observation fields from AudioState and retains an explicit serialized error boundary. The runtime projection still selects only declared report fields.

Native Render publication receive delegates material-value detachment to
Render's internal publication owner before adoption. App transports the message;
Render owns the fixed snapshot and its material-resource lifetime facts.

Mesh prepare/release controls in cooperative Render Workers wait only for draws
already admitted when the control arrived. They start between recordings before
later draw traffic, preserving the suspended frame's read domain. Their async
GPU/pipeline completion remains independent of the draw drain, so new frames
can prepare the candidate's pipelines. Ordinary draws allocate no control wait
Promise; source credits, device identities and release acknowledgments remain
with the existing mesh residency owners.
