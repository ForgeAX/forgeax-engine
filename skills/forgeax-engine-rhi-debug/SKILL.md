---
name: forgeax-engine-rhi-debug
description: >-
  ForgeAX lightweight, AI-friendly GPU frame capture, per-pass readback, and timing.
  Use when debugging visual defects (broken reflections, speckles, black/mis-lit/flickering
  output, backend divergence) or benchmarking GPU passes.
---

# forgeax-engine-rhi-debug

[Simplified Chinese](SKILL.zh-CN.md)

> [!IMPORTANT]
> Rendering investigations combine code reading, reference lookup, live screenshots, and
> frame capture—and RHI Debug is the engine's lightweight, AI-friendly way to inspect
> actual GPU pass outputs and bindings. Whenever you see a visual defect (broken
> reflections, speckles/noise, wrong lighting or post-process, resolution/depth mismatch,
> black/missing output) or need multi-pass attribution, capture the real failing frame
> before editing shaders; do not skip capture just because a cause looks guessable from
> source alone. A concrete startup, asset, or schema error can go directly to its named
> owner.
>
> Use it for an observed rendering failure or for a GPU-bound frame you are
> optimizing ([GPU performance from a capture](#gpu-performance-from-a-capture)).
> It is a diagnostic tool, not a mandatory delivery step.
>
> When `rhi inspect`/`rhi read` return `replay-backend-unavailable` (for example no
> native replay on the host), keep the tape and `rhi summary` structure, then continue
> with live evidence (`dev capture` screenshots, `dev eval` state, debug draw) on the
> real backend. Do not retry replay or block delivery on it.
>
> The Node GPU workflows use the optional upstream Dawn prebuild. Install
> `upstream-webgpu@npm:webgpu@0.6.2` in the game and use its local CLI for replay.
> `rhi summary` (including `--passes` and `--label`) and `rhi inspect` with the
> default `pipeline`/`bindings` fields read the tape only. `pixels`, `outputs`,
> `rhi read`, and `rhi timing` replay.

| Symptom | First check |
|:--|:--|
| An object or effect is missing from one render target | `rhi summary --passes --json` lists every pass with its label, targets (label, size, format), draw/dispatch counts and pipeline labels: find the pass that renders into that target and check that the object's pipeline label and a draw appear there. `--label <regex>` finds the texture or buffer by name. Needs no replay device. |
| White/transparent canvas, HUD fine | `rendererError` in `dev capture --json` or the `project play` report (also `__forgeaxGameInspection.renderer().rendererError`): a GPU validation/submit error rejects every frame's submit, so capture the frame and inspect the resource the message names. |

The package contract is [`packages/rhi-debug/README.md`](../../packages/rhi-debug/README.md).

## Diagnose and prove the repair

1. Reproduce the symptom in the actual browser/backend and scene state, keeping the screenshot and error output.
2. Capture a failing frame using the CLI below (`dev start --rhi-capture true`, then `rhi capture`).
3. Derive `FrameModel`, pick the relevant `workIndex`, and inspect pipeline, bindings, resource descriptors/data, and render-target readback:
   - Producer labels survive on resources (`resources[].descriptor.desc.label`) and pipelines (`works[].pipeline.descriptor.desc.label`); filter by `--label`.
   - For compute/ray records, pass the producer layout to `rhi inspect` (`buffer` field) or `inspectBufferRecords`; see [structured buffers](../../packages/rhi-debug/README.md#structured-compute-and-ray-query-buffers).
   - For multi-binding/atlas/HDR reads, use `forgeax rhi read` (returns `stats.nonFinite` for NaN/Inf detection); see [batch reads and images](../../packages/rhi-debug/README.md#images-atlases-and-hdr-texels).
   - For compute dispatches or depth/shadow passes, use the `outputs` inspect field (reads `color<N>`, `depth`, and writable storage bindings).
   - For a slow GPU frame, use `forgeax rhi timing` (see [per-pass timing](../../packages/rhi-debug/README.md#per-pass-gpu-timing)).
4. Trace the first wrong pass or binding, fix the owning material/shader/scene/pipeline issue, then re-capture or inspect a fresh screenshot to verify.

If capture, replay, or readback is blocked, keep the structured failure and `rhi summary` structural data, then continue with `dev capture` / `dev eval` / debug draw on the live backend.

## Game CLI entry

From the game root, discover the installed command contract:

```bash
pnpm exec forgeax help rhi --tree --json
pnpm exec forgeax help dev start --json
pnpm exec forgeax dev start --rhi-capture true --json
pnpm exec forgeax rhi capture --json
```

`dev status` reports `rhiCapture`. The recorder attaches when the device is created,
so it cannot be switched on in a running session: if `rhiCapture` is `false`,
`rhi capture` fails with `capture-unavailable` and the exact restart command
(`dev start --rhi-capture true` retires the old owner and starts a new one).
`rhi capture` returns `frameId` (the host frame the tape recorded, with
`frameIdSource`) and `capturedAt`; two captures taken apart report different frames.
Preserve the failing backend and execution tier, reproduce the target state, then
capture. The CLI calls the live host's recorder and persists one `.rhitape`;
retain its returned path and digest. Capture requires a ready recorder-enabled
App; it does not start one automatically. For an embedded host, use the
[CLI live bridge](../forgeax-engine-cli/SKILL.md#rhicapture-single-frame-capture) and persist
`capture.value.bytes` with its digest; a digest-only result cannot be inspected.

Use the returned path and select `summary.works[].workIndex`:

```bash
pnpm exec forgeax rhi summary --artifact <path> --passes --json
pnpm exec forgeax rhi summary --artifact <path> --passes --label particle --json
pnpm exec forgeax rhi summary --artifact <path> --json
pnpm exec forgeax rhi inspect --artifact <path> --work-index <workIndex> --json
pnpm exec forgeax rhi read --artifact <path> --reads '[{"binding":{"group":0,"binding":2},"workIndex":<workIndex>,"image":{"format":"rgba16float","width":256,"height":256,"tile":{"tileWidth":8,"tileHeight":8,"index":0,"border":1},"png":"probe0.png"}}]' --json
pnpm exec forgeax rhi diff --artifact <candidate> --compare <baseline> --json
pnpm exec forgeax rhi timing <path>
```

### Execution path boundaries (`gpuDeviceObserver`, Ray Query, WebGL2, Native)

- **Browser / Worker WebGPU & Node Dawn (`upstream-webgpu`)**: The WASM kernel invokes `gpuDeviceObserver.deviceCreated(device)` at startup; `attachGpuDeviceRecorder` records one v7 `.rhitape`.
- **Native Rust & Hardware Ray Query (`NativeRenderKernel.captureRhiFrame` & `openNativeRhiReplaySession`)**: Direct Rust `kernel-wgpu` frames—including hardware Ray Query (`BLAS` / `TLAS` creation, `buildAccelerationStructures`, and TLAS bind groups)—capture v7 `.rhitape` via `NativeRenderKernel.captureRhiFrame(options)` (`{ kind: 'bytes' }` or `{ outputPath }` -> `{ kind: 'rhi-tape' }`, `maxResourceBytes`, `unseededResources`) over the deadlock-free two-phase C-ABI (`kernel_arm_rhi_capture` / `kernel_take_rhi_capture`; see [`core.ts`](../../packages/render-kernel/src/desktop/core.ts), [`native-rhi-capture.unit.test.ts`](../../packages/render-kernel/src/__tests__/native-rhi-capture.unit.test.ts), and [`rhi-debug-native-capture.integration.test.ts`](../../packages/devkit/src/__tests__/rhi-debug-native-capture.integration.test.ts)). `kernel-wgpu/rhi-debug` is enabled in `default` dev/desktop builds, disabled in `c-abi-only` static release builds for zero release overhead, and `#![cfg(not(target_arch = "wasm32"))]` adds `+0` WASM bytes. `forgeax rhi` (`rhi.summary`, `rhi.inspect`, `rhi.read`, `rhi.diff`, `rhi.timing`) and `apps/rhi-debug-viewer` (via its opt-in Vite native replay proxy `/__forgeax-debug/replay/*`) automatically route acceleration-structure tapes (or `FORGEAX_RHI_REPLAY_PROVIDER=native`) through `openNativeRhiReplaySession` (`@forgeax/engine-render-kernel/native`, backed by `forgeax-rhi-tape-replayer` over `@forgeax/engine-native-runtime`; Dawn returns `replay-backend-unavailable` for acceleration-structure tapes).
- **WebGL2 fallback**: Hosts with WebGPU record a synchronized headless **WebGPU Twin**; hosts without WebGPU record a bounded **`FXKJ` Kernel Journal** (`createKernelJournalRecorder`), upload it via `uploadTape` to `@forgeax/engine-rhi-debug/vite`, and let `forgeax rhi` re-execute it on Node Dawn into the final frame's `.rhitape`. Twin/Journal validate pass scheduling, bindings, and shader logic (not raw GL driver quirks).

### Contributor Vite dev demos

Repo demos whose `vite.config.ts` mounts `vitePluginRhiDebug` from `@forgeax/engine-rhi-debug/vite` (such as `apps/water/*`)
attach the recorder automatically during `vite dev`. Start the demo with
`FORGEAX_RHI_CAPTURE_ROOT=<dir>` (outside the source tree), call
`await globalThis.__forgeax.captureFrame()` from the page or Playwright, and `POST`
the raw `captured.value.bytes` with `content-type: application/x-forgeax-rhitape` to
`/__forgeax-debug/tape?runId=<label>`. Inspect the saved `.rhitape` directly with
`pnpm exec forgeax rhi summary|inspect|read|timing` above.

Replay GPU benchmark: `rhi timing <path>` replays the tape `--warmup` (default
3, discarded) plus `--repeat` (default 20) times back to back, restoring state
with GPU copies, and prints a table: whole-frame `union` p50 with its 95%
interval, drift, the top passes, passes without timestamps, and preflight
checks; `--json` gives everything in nanoseconds. Quote `union` on tile-based
GPUs, where pass intervals overlap. `--ci-ms X` extends repeat until the
interval is at most X ms. `--skip '<regex>'`, `--skip-passes '[i]'` and
`--skip-works '[w]'` add an interleaved variant with a paired delta and a
`significant` verdict; skipped passes leave stale targets that later passes
still read, so the delta is a cost estimate, not a correct image. `--isolate`
submits and waits around each pass (isolated sum >= real frame). A result that
says `INVALID` (busy GPU, quantized timestamps) is not a measurement. Run it
inside the host's perf slot. See
[replay GPU benchmark](../../packages/rhi-debug/README.md#replay-gpu-benchmark).

Summary, inspection, and the read-only Viewer consume the same `ArtifactRef`;
they do not recapture or infer an input pair. Discover optional inspection fields
through CLI help; precise operation contracts live in
[DevKit](../../packages/devkit/README.md#rhi-debug-operations).

Select `summary.works[].workIndex`; the compact summary omits repeated shader
source. The CLI computes SHA-256 from the file; optional `--digest sha256:...`
checks the expected bytes and rejects a mismatch before replay. Recorder and
CLI share the same `tapeDigest` implementation.

Inspect `summary.unseededResources` (or `FrameModel.unseededResources`) before
trusting pixels. These retained buffers/textures have no captured initial
bytes and replay begins at zero. Confirm the captured frame initializes them
before reading, or recapture the producer. Empty diagnostics do not replace a
live/replay image comparison. `depth32float` seeds include all layers and mips;
other depth/stencil and multisampled contents still require producing work.

For resource release checks, use `FrameModel.resourceLifecycle` and
`resources[].destroyEventIndex`; bootstrap resources have a null creation index.
Locate bound consumers through each work's bindings and attachments. Descriptor
bytes and recorded destruction do not prove driver allocation or retirement timing.

For GPU UI, follow [GPU UI work and retained contents](../../packages/rhi-debug/README.md#gpu-ui-work-and-retained-contents):
select `ui-raster-*` and `screen-ui-composite` pipeline labels, inspect layer
reads/writes, and capture both changed and cached UI frames. Clear-only passes
appear in pass events rather than draw works. A cached frame needs seeded UI
texture contents before replay pixels can qualify it.

## GPU performance from a capture

A tape is also a deterministic GPU benchmark, like RenderDoc replay profiling:
the same commands replay on the same device for every candidate.

```bash
pnpm exec forgeax dev start --rhi-capture true --json   # recorder must attach at device creation
pnpm exec forgeax rhi capture --json                    # steady-state frame, after warm-up
pnpm exec forgeax rhi summary --artifact <path> --passes --json
pnpm exec forgeax rhi timing <path>                     # table; --json for the full result
pnpm exec forgeax rhi timing <path> --skip 'shadow'     # paired cost delta + verdict
pnpm exec forgeax rhi timing <after> --compare <before> # interleaved A/B, after minus before
```

- Check the first line: `VALID`, or `INVALID` with the reason (GPU busy before
  or after, quantized timestamps). Discard invalid runs; `--require-idle`
  refuses to start on a busy GPU.
- Read `union` p50 and its 95% interval, and the `trend` column: `stable`
  means the clock held. `--ci-ms 0.05` keeps replaying until the interval is
  that tight (up to `--max-repeat`).
- Rank passes from the table; `summary --passes` maps a pass to its targets and
  pipelines. Passes listed without timestamps are not in `union`.
- `--skip` / `--skip-passes` / `--skip-works` give a paired delta with a
  bootstrap interval; `significant` means the interval excludes 0. It is a cost
  estimate, not a correct image: consumers still read the skipped targets, so
  shader-side work such as shadow sampling stays.
- Compare builds by re-capturing at the same scene state and running
  `--compare`: both tapes replay in alternating chunks on their own devices, and
  the verdict is on the paired candidate-minus-baseline union.
- Replay runs at a sustained GPU clock, so its ms are lower than live frame
  time. Compare replay with replay, and measure final frame-rate changes on live
  presented frames.

## Large captures

A GI frame can produce close to a gigabyte of tape. Upload it with
`app.rhiCapture.upload(artifact, { runId })` (or `uploadTape` from
`@forgeax/engine/rhi-debug/browser`): it streams digest-checked 16 MiB chunks,
resumes by `runId` after a failure, and the server publishes only a verified
whole file. Avoid touching `artifact.bytes` in the page, which materializes one
contiguous copy. To shrink a capture, pass
`captureFrame({ seed: { maxResourceBytes } })`; oversized resources become
`unseededResources[]` with `omitted: true` and replay starts them at zero, so
recapture without the bound if the evidence depends on one. See
[streaming large captures](../../packages/rhi-debug/README.md#streaming-large-captures).

## Mental model

| Concept | Use |
|:--|:--|
| `.rhitape` | One canonical v7 artifact containing the frame events and binary blobs. |
| `EventSemantics` | The method-to-event and handle-lifecycle mapping. |
| `TapeIndex` | Derived event, resource, and work lookup. |
| `FrameModel` | One `works[].workIndex` sequence shared by all inspectors. |
| `ReplaySession` | Fresh backend creation, typed resources, readback, and disposal. |

There is one artifact and one owner per concern. Do not invent a second tape,
selection key, resource registry, or host-side replay model.

## Shortest workflow

1. Attach the recorder to the real RHI backend at the Runtime to App seam.
2. Capture one frame and retain its artifact (`kind`, `byteLength`, `chunks`, lazy `digest`/`bytes`).
3. Decode the bytes with the strict v7 decoder.
4. Build `FrameModel` and select a `works[].workIndex`.
5. Open a replay session with a factory that creates a fresh backend.
6. Inspect that work item (`inspectWork`), then dispose the replay session in a `finally` block. See the compiled programmatic capture/replay example in [`rhi-debug-capture.ts`](../../packages/engine/examples/rhi-debug-capture.ts).

Each `works[].bindings` row carries its static `bufferOffset` and the
`setBindGroup` `dynamicOffset` in effect for that draw (`null` when static). The
effective offset of a buffer binding is `(bufferOffset ?? 0) + (dynamicOffset ?? 0)`;
use it to prove which uniform slot a draw read, such as a per-composition View copy.
`bindingReadRequest(work, group, binding)` applies that rule and returns a read request.
When reading multiple resources at the same `workIndex`—especially paired GPU
`atomicAdd`-indexed buffers (e.g., an allocation counter/indirection table alongside its
payload buffer)—pass all `bindingReadRequest(work, group, binding)` items together to
`session.readAtWorks(requests)` instead of separate `readResourceAtWork` calls so they
share one consistent replay execution rather than observing non-deterministic cross-run
atomic ordering.

Multisampled passes: read the 1x targets named by
`works[i].attachments.colorResolveViewHandleIds` (attachment order, `null` when
single-sample) instead of the 4x color views. Weighted blended OIT shows up as
`fs_oit`/`fs_oit_premultiplied` accumulate works followed by one
`fs_oit_composite` work; `readResourceAtWork` on the accum (rgba16float) and
weight (r16float) ids at the last accumulate work, and on scene color before and
after the composite, separates an accumulation fault from a composite fault.

## Protocol and lifecycle rules

- Accept only current `RHITAPE` binary containers (15-byte preamble: `RHITAPE` + `jsonLen` + `payloadLen`; no protocol versioning or backwards-compatibility shims).
- Validate canonical JSON, digest, typed arrays, handles, blobs, seed tags (`'omitted' | 'written'`), cardinality,
  and create/dispose history before replay.
- Use the same `workIndex` for EventBrowser, PipelineState, TextureViewer,
  ResourceInspector, and DevKit inspect.
- Let `ResourceTable` validate generations and own disposal.
- BLAS/TLAS are ordinary bootstrap resources (`acceleration-structure`) rebuilt
  from their last pre-capture build; in-frame builds are command events. For a
  ray-query work, read the binding's `accelerationStructure` (`status`,
  `instanceCount`, `blasHandleIds`) before suspecting the shader: `unbuilt` or a
  wrong instance count is a producer bug in the build, not in traversal. Open the
  replay device with `replayDeviceRequest(tape, ...)` or replay through `forgeax rhi`'s
  `openNativeRhiReplaySession` (`@forgeax/engine-render-kernel/native` / `forgeax-rhi-tape-replayer`):
  AS tapes require hardware Ray Query support.
- Use the declared readback format matrix; return structured unsupported or
  failed results instead of guessing a conversion.

## Structured recovery

Expected failures are `Result` values with `RhiDebugError`. Switch on
`error.code` and let TypeScript narrow `error.detail`; do not parse `.hint` or
message text to decide control flow.

| Failure | First action |
|:--|:--|
| `capture-unavailable` | Enable the recorder on the real live host and invoke its `rhiCapture` root; retain startup errors if no frame can run. |
| `capture-snapshot-failed` / `capture-timeout` | Preserve the original cause and `detail.progress`; distinguish queue drain from the named resource readback before choosing a repair owner. |
| `tape-invalid` | Preserve the original bytes and capture again if the source is stale. |
| `replay-capability-mismatch` | Create a fresh backend with the recorded capabilities or record again; a tape with BLAS/TLAS needs a replay device whose `caps.rayQuery.supported` is true. |
| `replay-position-invalid` | Select a `workIndex` from the current `FrameModel`. |
| `readback-unsupported` | Keep structural evidence and report the missing backend format capability; try the `outputs` field before concluding a work has nothing readable. |
| `browser-capture-upload-failed` | Read `detail.stage`/`offset`/`serverCode`; rerun the upload with the same `runId` to send only the missing chunks. |
| `readback-failed` | Preserve the detail stage and dispose the replay session. |

## Viewer evidence

The Viewer is read-only: it loads one `.rhitape`, shows linked pipeline/binding/resource/pixel views through the shared `workIndex`, and keeps the structural model available even when WebGPU is absent.

## Platform boundaries

| Platform | Owns |
|:--|:--|
| Browser | DOM file selection, WebGPU backend construction, and raw tape transfer. |
| Node / DevKit | File access, operation discovery, and host-owned fresh backend creation. |
| Dawn | Native backend and pixel evidence. |
| Core package | Protocol, recorder, index, model, replay, and readback contracts. |
