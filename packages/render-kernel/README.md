# `@forgeax/engine-render-kernel`

Unified Rust (WASM / native) rendering kernel implementing the
ForgeAX RenderKernel V1 binary ABI:

- 32-bit generational handles (`generation:12 | slot:20`, `0` invalid sentinel).
- Binary `SceneDelta` (`FXK1`) incremental scene, transform, skin, light, material
  parameter, and `DynamicTextureId` revision synchronization.
- Fixed 4-BGL layout contract (`[view, material, mesh-array, instances]`) with
  128-bit integer `PsoKey` lookup. Mesh scene layouts append the non-filtering
  depth sampler at group 2, binding 28, preserving Vulkan descriptor order.
  Uniform receivers reuse group 0, binding 9 for [mobile shadow filtering](../render/features/cascaded-shadows.md)
  and include the sampler type in the layout key.
- Synchronous `cull()` returning a frame-scoped `CullId` and lightweight summary.
- Bounded, indexed opaque Scene4Bgl batches retain the mesh-local box in an
  optional 24-byte tail of `OP_SET_INSTANCES`. For compatible main and shadow
  passes, a compute pass compacts scene row IDs per view, preserving order.
  Indexed indirect draws consume the visible count without CPU readback.
  The planner reports upper bounds. Inspect `instance-frustum.draws` for
  executed counts. Missing bounds, incompatible layouts, competing HZB row
  sources or unsupported indirect first-instance retain the direct path.
- Zero-allocation imperative `FrameRecorder` writing a compact `Uint32Array`
  command stream with two-pass linear transient RT pooling, conflict detection,
  compatible raster pass batching, `CMD_DRAW_RENDERERS` sorting/instancing, and
  shared-handle RHI passthrough.
  Adjacent raster passes can share their attachments. An ordinary `when` remains
  a boundary. A pure frame predicate may opt into `allowEarlyWhen` for the last
  color-only load/store pass, with no resolve. The graph evaluates it once before
  preparing the batch. A skipped tail contributes no bindings, draws or GPU label.
- `wgpu` as the sole RHI execution authority:
  - Browser, Worker, and WeChat Mini Game execute through the unified WASM
    `kernel-wgpu` backend (`packages/render-wasm`: WebGPU via `web-sys` `GPUDevice`,
    WebGL2 via `wgpu-core` + `glow`).
  - WeChat queues Blitz paint directly into the existing Vello GPU executor in
    the linked module. The device, scene and image resources stay in Rust.
  - Native Desktop, Mobile, XR, and V8 Player execute directly on Rust
    `rust/crates/kernel-wgpu` (Metal / DX12 / Vulkan / GLES + hardware Ray Query),
    with window and device services supplied by `@forgeax/engine-native-runtime`
    (and `@forgeax/engine-render-kernel/native-cabi` for the standalone V8 Host).
- **Native atomic visibility.** Check `kernel.supportsTextureAtomic64` on creation
  and after device recovery. Only a device with `SHADER_INT64`, `TEXTURE_ATOMIC`
  and `TEXTURE_INT64_ATOMIC`, compute support and writable fragment storage
  can use `TEXTURE_FORMAT_R64_UINT` for a single-mip, single-sample 2D texture.
  Bind the same texture as `{ format: 'r64uint', access: 'atomic' }` with explicit
  fragment and compute visibility. Recreate the texture and programs after
  recovery. If the capability is absent, keep the hardware raster path.
- **Native mesh deformation.** Call `kernel.assets.setMeshExternalVertexBuffer(mesh, output)`
  before the draw that should read the deformed vertices in slot 0. Pass `undefined`
  to restore the original mesh before retiring the output. The buffer must remain
  alive through its last draw. In a frame capture, inspect the resolved
  `setVertexBuffer` command for that slot. See the [native ABI mapping](../native-runtime/README.md#mesh-deformation).
- Frame capture & native replay via `@forgeax/engine-rhi-debug`:
  - WASM WebGPU / Node Dawn attaches `attachGpuDeviceRecorder` through `gpuDeviceObserver` (with a headless WebGPU Twin on WebGL2 hosts with WebGPU, or an `FXKJ` kernel call journal on WebGL2 hosts without WebGPU).
  - Native Rust `NativeRenderKernel.captureRhiFrame(options)` (`packages/render-kernel/src/desktop/core.ts`) captures direct `kernel-wgpu` frames—including hardware Ray Query (`BLAS` / `TLAS`)—into v7 `.rhitape` via `rust/crates/rhi-tape-recorder` (`#![cfg(not(target_arch = "wasm32"))]`, `+0` WASM bytes) and the deadlock-free two-phase C-ABI (`kernel_arm_rhi_capture` / `kernel_take_rhi_capture` across Node-API and V8 C-ABI).
  - Native Rust `openNativeRhiReplaySession` (`@forgeax/engine-render-kernel/native`, backed by `rust/crates/rhi-tape-replayer` over C-ABI) replays v7 `.rhitape` artifacts—including hardware Ray Query acceleration structures (`BLAS` / `TLAS`)—directly on native `wgpu`, while `rust/crates/wgpu-ray-query` owns native Ray Query conformance and reference verification.

Native Ray Query culls static instance batches by the retained row bounds.
Each admitted member shares the row's BLAS and gets a TLAS slot and a matching
hit record, up to the device limit. Local matrices use the raster path's
parent transform. World-space matrices pass through unchanged. Motion history
uses the object ID and member ordinal within the batch, so it assumes stable
member order across submissions.

The native DynamicGI Surface Cache gives each eligible rigid member its own
MeshCards group. The parent supplies mesh and material metadata. Capture
uses the member's current GPU object row. When a batch moves in storage, its
mapping follows the new range. Removed members release their pages, and
changes to member transforms or shading inputs invalidate affected cards.
A hit without an admitted group carries the invalid index, including frames
that do not request the cache. Page residency and capture still depend on the
atlas and frame budgets. When a visible card requests a smaller mip, its
previous pages stay mapped until the replacement fits both the physical
atlas and the current frame’s capture atlas. A deferred resize retries on
the next frame while the card remains visible. The cache releases culled
cards before it processes feedback from earlier views.

For a muted native video backdrop, `openNativeVideo` accepts a local
single-track AVC MP4. It decodes on a worker with bounded frame read-ahead.
Start a `NativeVideoLayer` with the decoder, install its feature before the
UI overlay and call `update` on the host frame clock. Stop the layer when its
owner retires or switches the clip. Playback uses decoded 8-bit RGBA frames.

## Forward pass pipeline constants

Built-in scene materials that declare the fragment override `fx_pass_variant`
opt in with material state bit 14. For a Forward opaque draw using that
material's own shader, the planner copies draw flag bits 9–14 to PSO state
bits 24–29 and removes the opt-in. For ordinary keys the low three bits select
the primary directional shadow filter. Zero keeps the module's filter
default. The other three bits encode mutually exclusive lighting choices.

| Value | Light access |
| --- | --- |
| 0 | Full directional and local spans, including unknown layouts |
| 8 | The only source light is directional. Read row zero directly |
| 16 | Locals are present, with at most one directional. Omit further directional iterations |
| 32 | No locals were admitted. Use the directional span, preserving source rows |

The mobile 3×3 filter uses the reserved high-bit combination 48. The
low three bits then represent the lighting values above divided by eight.
Bit 8 disables inline SSR only when no history slot exists and deferred
SSR is disabled. In that bank, a three-bit complement encodes a view with
no scene probe or planar capture. The normal families use zero or one set
bit and their complements use two or three. For example, the single-sun key
57 becomes 62. Unknown scene bindings, a live capture, or either pending
planar resource keeps the original key. The environment cube remains active.
A local light budget of zero cannot promote a directional to source row zero.

The executor supplies the constant at pipeline creation. Views with different
light lists and filters can reuse the same material. Custom shaders, shader
overrides and shadow casters keep their existing keys. Speculative scene prewarming skips opted-in
materials until the draw supplies the view's lighting settings.

### Forward depth scheduling

Mobile Forward defaults to `forwardPrepass: 'auto'` for every quality tier. Set
`rendering.forwardPrepass` to `true` to force early depth or `false` to suppress
it and the effects that require it. Direct output and externally supplied depth
retain their own depth contracts. Desktop and XR retain their profile defaults.

In a single-sample view the opaque pass clears and writes depth unless an earlier
reader needs the complete view. Projected screen shadows, contact shadows,
pre-lighting SSAO and inline SSR require early depth. Velocity can produce it
itself. Direct shadow-map sampling, late decals, sky and aerial composition can
use the normal opaque path. At 4x MSAA a late single-sample depth reader can
still require a depth resolve or a separate center-sample pass. Position-only
vertex support controls how to draw depth, not whether a mobile view needs it.

Features can declare `needsResolvedDepth` for their single-sample depth input.
An enabled reader requests the shared result. A feature that reads multisampled
depth directly declares `false`. Omitted declarations keep the legacy inference.
For example, sky and aerial perspective can read opaque 4x depth directly on
capable backends. WebGL2 still gets a center sample.

Adjacent compatible raster passes can share a resolve with a conditional last
draw when either outcome publishes the same transient color subresource.
Automatic stores can discard private samples after their last use. Explicit
stores, later readers and subgraph barriers retain their original guarantees.

### Single-joint animation on Uniform Forward

The vertex packer checks the original four influence slots while building a
skinned mesh. A mesh qualifies only if every complete row has exactly
`[1, 0, 0, 0]` after decoding the attribute format and all four joint indices
are nonnegative integers. Normalization and missing-data defaults cannot
qualify a mesh. Different vertices may reference different joints. The mesh
record keeps the maximum index. Replacing its vertex bytes clears this fact,
and an external vertex buffer suspends its use.

For ordinary Uniform triangle meshes with all four indices in [0, 254],
the bridge uploads one 52-byte row per vertex. The first 48 bytes keep the
surface data bit for bit. Four unsigned bytes preserve even the unused joint
indices. The vertex program reconstructs the fixed weights. A secondary UV
stream follows the compact rows. Joint or weight edits rebuild the layout.
Morph targets, cluster meshes, cards, other topologies and the four-group
scene path retain their regular layouts.

The renderer selects the single-matrix program separately for each draw
according to its linear palette and depth schedule. Shared depth and
dual-quaternion draws can read the same compact rows with the general skin
calculation. External deformation streams use the regular skin layout.

### Forward instance occlusion

Call `host.enableOcclusionCull({ draw: true })` once to opt into indirect
occlusion draws on a supported kernel. Check the returned result. A desktop
Node addon without the complete scene culling port, or a device without
indirect first instance, returns `kernel-capability-unsupported`. The direct
path remains available. Call `host.disableOcclusionCull()` to release the
feature and its buffers.

In single-sample Forward views where velocity supplies the depth prepass,
the ordinary opaque instance list can use the last depth pyramid. Rejected
rows get a second test against current depth and newly visible rows draw
in the same frame. This applies to indexed scene rows, including single
rows in the same list. Separate matrix batches, cluster draws, GBuffer,
velocity, shadow views and ray tracing keep their own visibility decisions.
The first frame draws directly. Rows beyond the verdict texture capacity
(default 65536, rounded up to 256 slots) draw in the first pass.

Use the feature handle's `inspect()` for retained bytes and dispatch counts.
`host.occlusionStatistics()` requests a readback and returns the most recent
completed result. It may trail the frame being submitted.

### Forward ambient occlusion

An effective Low AO budget vetoes screen-space AO before graph selection,
including an enabled camera component. Removing the ceiling lets authored
requests take effect again. Material occlusion stays independent.

The effective AO scale participates in the Forward graph key only for views
using AO. A scale below one selects a reduced visibility pass and a full-size
resolve before opaque lighting or directional shadow composition. The resolved
mask can use the same lighting bindings as a full-size view.

### Forward light indices

The standard renderer prepares directional and local indices for each view.
In the scene storage header, words 9 and 10 hold the directional span offset
and count. Word 8 locates the local index list. A zero grid width selects a
flat list with the count in word 3. A nonzero width selects the cell range.
The source light rows keep their original order for shadow and modifier lookup.

Both synchronous and pipelined submissions stage changed indices in the scene
delta. A camera edit can change the grid even when no lights changed. Only an
accepted delta advances the comparison copy. A rejected delta owns a snapshot
for retry, so rebuilding the next view cannot mutate its pending indices.

### Cloud quality

The volumetrics group selects the cloud row from EffectsQuality. Low disables the layer,
Medium sets the distance to the full view budget to 25,000 m and High to 15,000 m.
The three groups and post-processing share the 0/1/3 projection. Effects rows 2, 3 and
Cine agree on both cloud settings. Set a positive `VolumetricCloudRendering.distanceToMaxSamplesMeters` on the layer entity to override the ramp distance.
See [Volumetric Clouds](../render/features/volumetric-clouds.md) for the sampling equation,
explicit limits and shadow inputs.

### Shadow quality

A resolved shadow map budget of zero disables dynamic shadow casting and
contact shadows for the view. It preserves direct lighting and the authored
light rows. With shadows enabled, the directional cascade limit is one for
Low, two for Medium and four for High. Low also suppresses directional
contact shadows without clearing the light's requested length. A zero
cascade limit alone disables the directional shadow map and leaves local
shadows available.

### Native screen UI

A retained stage made entirely of premultiplied rectangles with unit opacity and no effective clipping interpolates only UVs. The pipeline uses the existing instance stride, vertex transform, sampler and blend order. Any rounded corner, partial clip, opacity effect or alpha conversion selects the general pipeline for the whole stage. Both pipelines are created on demand per target format.

The mobile V8 player uses retained Blitz layers by default when the native document reports Vello GPU support, including on GLES, Vulkan and Metal. The standard renderer reserves one dynamic texture ID with a 1×1 backing. A full-scene recording or a standalone readback allocates the required extent before drawing. The first CPU upload after native painting is synchronous because a matching viewport does not guarantee matching storage. A clean paint retains the last accepted revision. Layered recordings draw over the final surface via `screen-native-ui`. A full-scene Vello recording needs that pass followed by a read of its output in `screen-ui-composite`. The two routes use different graph keys. CPU documents keep the RGBA route.

When a single fullscreen draw writes the swapchain and the next command overlays retained tiles or vector layers, the executor can draw both in the same render pass. FXAA still filters the scene before the UI. The capture and GPU timing label is `kernel.fullscreen + kernel.ui-compositor.quads` for the combined work. A new raster, a backdrop filter, a promoted canvas, an alternate target or an intervening command keeps the separate UI pass.

Recording slots share the Vello renderer. Only a full-scene render allocates depth, sized to its current output. Switching that output to retained layers retires its full-size backing and depth, even after early recording has recycled the scene. Trimming also releases depth. A standalone compositor can reuse its expanded target across layer updates. The UI oracle and render thread use the same estimate for Vello atlases, intermediate textures, arenas, depth, external images, backdrop blur, retained layers and batch scratch. The oracle also includes all dynamic texture allocations. These are current logical byte estimates. Driver alignment, pending releases and physical residency require separate measurements.

The native compositor stores conservative content bounds with each retained tile texture. An atlas copy maps source bounds into tile coordinates. A partial update preserves previous coverage outside its write rectangle. A full replacement can shrink or empty the tile. Both overlay paths crop the local rectangle and its UVs together, keeping a one-texel border for linear sampling. The tile allocation, raster resolution, clip chain and draw order stay unchanged.

A pooled UI tile or vector layer keeps one bind group for its own view and last sampler. A sampler change replaces the binding. Texture eviction or replacement releases it with the texture. Trimming transient pipelines keeps the layout and samplers alive. Canvas and external scene inputs still bind their current views on each draw.

Check a changing label, translucent controls and foreground restoration on the physical device. A successful paint or a GPU-capable document alone does not verify presentation. Measure the first record separately from steady updates because raster pool and pipeline setup can delay the loading screen.

### Recording and submission

The standard renderer records the graph once per view. Immediate culling and
packed culling share the same ordering for cascades, planar captures and the
main view. The calling thread can be a local runtime or a Render Worker. The
kernel independently selects how to submit the recorded work.

The standard topology memo checks the enabled features’ graph keys on reuse.
A custom feature whose attachment shape changes must include that shape in
its pure `topologyKey` callback. Keep per-frame visibility and uniform values
out of this key when they leave the graph structure unchanged.

`KernelScenePublication` owns the accepted scene revision, light and cluster
tables, sort configuration and shadow invalidation. A rejected delta retains
its bytes and shadow change for retry before later edits. In the external async API, a successful FIFO
handoff advances the published scene. This API marks the
acknowledgement with `queued: true` and keeps its existing admission status.
It has no executed draw counts. Use `flush()` to check deferred errors.
Readbacks and consumers of submission history require a real receipt.

### Android display submission

The Android V8 player opts into `queueDisplaySubmission` for single-view
display draws. The render thread receives culls, commands and uniforms in
one packet. Uniform Forward selects draws on the CPU before recording and
sends an empty GPU cull list. With a GPU scene and no synchronous consumers,
the same packet can carry a scene delta. The render thread applies it before
culling. The host retains the writer until the reply. Failed admission or
a rejected delta keeps the change for retry. Later planning or drawing errors
consume the accepted scene revision and discard visual history.

One outstanding receipt can overlap the next game update. The
next draw joins before reusing frame state. A timer polls the last receipt
when no further draw arrives. Resizes, batched views, offscreen targets and
synchronous readbacks use the immediate path.

A display receipt can settle after the final GPU queue submission, before
the render thread calls `present`. The thread still owns the acquired surface,
presentation, in-flight limits and resource retirement. Later commands, reads
and synchronous surface detach stay behind that work on the same FIFO. Capture,
pass timing, pending readbacks, mobile compilation bursts and post-trim drains
keep the full worker boundary. A rejected frame resolves its own `completed`
promise with an error and cannot advance renderer history.

The receipt's `encodeSubmitUs` stops at its reply boundary. The render thread's
completed-frame counters include the remaining work and can trail the receipt.
For phone comparisons, match the moving scene and measure both the next scene
commit and actual presentation intervals. Measure GPU execution separately.

### Native submission timing

Desktop `getThreadStats()` exposes the render thread's existing phase counters
through Node-API and the C ABI. Older addons may omit them. Compare two
flushed snapshots from the same device generation. Divide each `total*Us`
delta by the completed frame delta, or inspect `last*Us` after a synchronous
submission. Live asynchronous reads can straddle a frame update.

| Phase inside `EncodeSubmit` | Host interval |
| --- | --- |
| `SyncGpu` | Scene synchronization and acceleration preparation |
| `Encode` | Executor work including staging and command recording |
| `VelloUi`, `Acquire` | UI work and surface acquisition split out of encoding |
| `HalEncode` | Command encoder finish |
| `Submit` | Queue submission and associated cleanup |
| `Present` | Surface presentation |
| `GpuWait` | Explicit submission waits tracked by the executor |

Keep the unclassified remainder. Planning, caller-side copies and the final
flush are outside this interval. Other waits can occur inside driver calls or
resource uploads. `gpuInFlightCount` counts tracked submission indices at the
last frame boundary. Completed indices can remain tracked even after a flush.
`inFlightFrames` counts submitted frames awaiting worker completion.

A native frame can submit several command buffers before the final one.
For a single-view stream, each intermediate finish, queue submission and
blocking poll is counted in HAL encoding, submission and GPU wait respectively.
These are host-clock intervals. A wait can include earlier queued work and
does not replace a GPU timestamp. Android GLES keeps the one-operation limit
on cold, compiling, post-trim and batched frames. Warm queued display frames group up to
eight render operations before a blocking drain. Only pending Vello work
reserves space at frame start. When the last pass targets an acquired
surface and no scene acceleration work remains, the regular final submit
also carries that pass and any in-place overlay. The queue keeps its
in-flight limit and owns presentation. Other warm GLES frames, including
capture, pass timing and readback, keep the four-operation threshold.
Transfer, mip-generation and compute thresholds are unchanged.

## SDK & Native Binary Distribution Contract

Published `@forgeax/engine` npm tarballs are single-package, cross-platform archives (capped at 64 MB) and ship the portable WebGPU/WASM RenderKernel (`@forgeax/engine/render-kernel`). Platform-specific desktop Node-API addons (`forgeax-native.<platform>-<arch>.node`) are **not** bundled inside the npm tarball:

- **Browser & portable WebGPU/WebGL2 runtime**: Use `@forgeax/engine` / `@forgeax/engine/render-kernel` (included in all npm releases).
- **Packaged Native Player (V8 Host)**: Use `forgeax project build --target native --player`, which binds `@forgeax/engine/render-kernel/native-cabi` against `globalThis.__forgeaxNative`.
- **Node.js desktop verification (`@forgeax/engine/render-kernel/native`)**: `isNativeRenderKernelAvailable()` returns `true` inside an `forgeax-engine` workspace after `pnpm --filter @forgeax/engine-native-runtime build:native`, or in a standalone project when pointing to a prebuilt `forgeax-native.<platform>-<arch>.node` via `FORGEAX_NATIVE_ADDON_PATH` or `addonPath`. Call `getNativeRenderKernelAvailability()` to inspect the resolved path and remediation hint when unavailable.

## Native RHI Frame Capture (`NativeRenderKernel.captureRhiFrame`)

- **API (`packages/render-kernel/src/desktop/core.ts`)**: `await kernel.captureRhiFrame(options)` arms a native `.rhitape` v7 capture on the dedicated Rust `wgpu` render thread and resolves once the target frame(s) complete submission:
  - `{ frames?: number, maxResourceBytes?: number, byteBudget?: number, compression?: 'auto' | 'gzip' | 'none' }` returns `{ kind: 'bytes', digest, bytes }`.
  - Adding `{ outputPath }` writes the `.rhitape` atomically on the native worker and returns `{ kind: 'rhi-tape', digest, path, bytes }` without copying raw tape bytes into JS.
  - Pre-capture snapshots use a two-phase Read-Before-Write (RBW) strategy: potentially GPU-writable resources are snapshotted Smallest-First at frame begin (prioritizing storage & single-mip targets ahead of mipmapped static PBR textures), write-before-read and unreferenced seeds are pruned at frame end, and referenced read-only static assets are read back at frame end. Resources exceeding `maxResourceBytes` (default 128 MiB) or `byteBudget` (default 2 GiB) are recorded in `unseededResources` (`omitted: true`) and begin replay at zero.
- **Two-phase C-ABI & Cargo feature gating**: Both `@forgeax/engine-render-kernel/native` (Node-API) and `@forgeax/engine-render-kernel/native-cabi` (V8 Host) drive `kernel_arm_rhi_capture` / `kernel_take_rhi_capture`. `forgeax-render-kernel-wgpu/rhi-debug` is enabled in `forgeax-native-runtime`'s `default` dev/desktop feature set and disabled in `c-abi-only` static release builds for zero release overhead.
- **Acceleration structure history**. Before capture, the recorder validates every submitted TLAS instance against the current BLAS handles. It reuses matching rows from the last complete build and keeps that build intact if a handle cannot be resolved. Replacement builds retain their dependencies before releasing old references. While recording, each build still emits its own instance list.
- **HWRT & CLI replay**: Hardware Ray Query (`BLAS` / `TLAS`) frames captured via `captureRhiFrame` inspect and replay through `forgeax rhi` (`rhi.summary`, `rhi.inspect`, `rhi.read`, `rhi.timing`) backed by native Rust `.rhitape` v7 replay. See compiled coverage in `packages/render-kernel/src/__tests__/native-rhi-capture.unit.test.ts` and `packages/devkit/src/__tests__/rhi-debug-native-capture.integration.test.ts`.

## Regular virtual shadow map casters

The standard renderer checks regular raster programs after graph preparation and before assigning a frame ID or starting a recorder. Adjacent draws with the same layout key share one check. A missing program discards the prepared frame, including any pending scene packet, so the next attempt can retry without losing shadow invalidations. Direct controller and bridge consumers retain their choice of raster resolver.

## Orthographic shadow geometry

Set `clusterLod.reuseShadowCuts` on a standard profile to opt into the
[flat shadow selection cache](../render/features/cluster-lod.md#flat-selection-and-shadow-reuse).
The renderer publishes encoded results only on successful submission, including
the outer boundary of a composite frame. This optimization keeps shadow map
updates independent of index selection.

## Streamed mesh revisions

The [asset bridge](src/host-bridge/asset-bridge-core.ts) resolves a stable mesh handle to the published mesh and section table. An instance may bind more material slots than that table uses. Generate rows for its published sections and resolve the slot of each section independently. A new cut can change the row count. The [publisher](src/pipeline/cluster-lod/cluster-lod-streaming-publisher.ts) accounts for both revisions until the last reader of the prior mesh completes. A rejected registration leaves the last complete version available.

## Selection rendering

The optional outline feature consumes selected mesh positions, cutout data and scene depth. The standard mode composites at the linear LDR stage. The distance field variant uses the HDR stage. The camera owner supplies the selected draws and releases their resources when the host is disposed.
