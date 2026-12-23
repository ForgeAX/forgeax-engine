<!-- LANG-SWITCH -->
**Language**: **English** · [简体中文](README.zh-CN.md)

# @forgeax/engine-render-wasm

## Native host binding

The Node-only `./native-build` entry exports `buildNativeWgpu({ out })`. It refuses
existing output, verifies the canonical WASM/glue against the publisher's provenance, and
derives a native module from the qualified bindgen ABI. The generated module keeps
the raw ABI wrappers and finalizer, replaces the browser loader, and records the
canonical receipt plus generator, initializer, derived-glue and declaration digests.
The generated `wgpu-native.d.mts` retains the raw classes and exposes the typed
native initializer without the browser loader. This build-only conversion needs
the published artifact, not a local Rust checkout. Source builds separately require
`verify-current.mjs` to match the current source closure, excluding Git/CI
metadata and Cargo target outputs so SDK source can omit `.github/`.
Generated runtime and declaration imports use the public
`@forgeax/engine/render-wasm/native-host` entry, whose SHA-256 export resolves the
integrity dependency inside the complete Engine package. Consumers need only
the umbrella installation; no transitive hash package is required beside output.

The `third_party/wgpu` gitlink owns the maintained wgpu 30 source shared with native hosts, including
the WebGL index/non-index buffer-copy repair. Cargo uses that source and one Naga
instance; `content-key.mjs` fingerprints its source tree as well as this crate.
Contributor setup initializes this dependency; SDK source includes the exact
expanded source and licenses. See [Third-party source](../../third_party/README.md).

Its `initializeNativeWgpu(host)` uses the realm-neutral `./native-host` contract:
immutable packaged byte reads, native instantiation, and the actual borrowed
canvases. It verifies WASM SHA-256 and admits those canvases and their returned
WebGL2 context identities when native hosts lack browser constructors. Existing
browser constructor checks remain valid, including real 2D canvases supplied to
`copyExternalImageToTexture` outside the presentation surface list. Plain lookalike
objects remain rejected; no global constructors, fetch or WebAssembly interception
is involved. The same
host shares one Promise. Pre-finalization failures can retry, while a failed Rust
start requires a new realm. Successful initialization cannot replace its host.

External image copying retains wgpu's WebGL downlevel restrictions: OffscreenCanvas
sources, nonzero source origins and non-sRGB destinations require the unavailable
`UNRESTRICTED_EXTERNAL_TEXTURE_COPIES` flag. ImageBitmap copies additionally require
`flipY: false` and `premultipliedAlpha: false`. Native admission never invents those
capabilities.

`RhiWgpuAdapter.requestDevice` retains downlevel WebGL2 resource requirements and
uses the adapter's reported texture resolution limits. This admits high-DPR
presentation surfaces such as 2532×1170 when supported, without replacing actual
hardware validation with the downlevel 2048 baseline. A surface beyond the granted
maximum still fails through the existing structured configuration error.

The native binding is an additional target artifact derived from the same canonical
WASM; it does not alter the browser or Node artifact. Its output and actual bundled
dependency closure must enter the target publication inventory. Simulator RHI
initialization and clear pixels have passed; a complete DevKit game remains a
separate integration gate.

> Merged wgpu 30 + naga 30 wasm-bindgen crate. **AI engine users should not import this package.** Raw bindings serve only the `@forgeax/engine-render-kernel` and `@forgeax/engine-naga` wrappers.

## Charter Propositions: Progressive Disclosure and Consistent Abstractions

This package supplies the physical foundation for wgpu RHI and naga's three-stage shader pipeline. One WASM artifact exposes two independent wasm-bindgen surfaces:

- `rhi.rs`: wgpu 30 RHI raw bindings (14 opaque handles, 17 descriptors, factory entry and queue / command-encoder operations), adapted by `@forgeax/engine-render-kernel` to kernel interfaces.
- `naga.rs`: three naga functions (parse / validate / emit_reflection), adapted by `@forgeax/engine-naga` to `Result<T, ShaderError>` and consumed by `@forgeax/engine-shader-compiler` at build time.

`getCompilerFingerprint()` exposes the existing provenance fingerprint of the
successfully initialized native owner. It shares the `ensureReady()` load and
integrity checks; it does not infer an executing compiler identity from disk
metadata alone. Build consumers use the Naga wrapper's Result form. A failed
verification or initialization exposes no identity and remains retryable.

Node-hosted loader tests select the browser branch by hiding only
`process.versions.node`. They retain the Node process and its `nextTick` transport
while asynchronous fetch and Vitest RPC callbacks are pending; the same tests
still verify raw glue, both embedded manifest encodings and tamper rejection.

Browser bundles may inline the provenance manifest as a data URL. The loader
decodes its embedded bytes directly, including base64 and percent encoding,
without requiring `connect-src data:`. External manifests still use fetch, and
both transports retain the same WASM, glue and compiler-fingerprint checks.
The package build copies `pkg/render_wasm.js` byte-for-byte to
`dist/render_wasm_glue.bytes`; browser and Node loaders verify those bytes against
the published glue digest. Browser bundlers may emit this resource as a data URL
or a static asset, and the loader reads either form without parsing a transformed
JavaScript module response.
The production CSP browser regression builds both forms and initializes the
real WASM in a Worker while the host policy rejects data-URL fetches.

The production fixture closes its Vite Preview owner before removing output.
This also destroys unfinished HTTP connections and releases Preview hooks;
closing only the underlying Node server can wait for browser connections to
expire. A real unfinished-request regression bounds cleanup to two seconds in
the existing CI contract job. Both real Worker transport cases retain their
original initialization and test deadlines.

The engineering rationale (research F-3): both sides share wgpu and naga; Cargo deduplicates the same naga version. The merged WASM was estimated at 0.66-0.9 MB gzip, 10-15% below two separate packages. The main browser path with successful `navigator.gpu` detection never downloads this WASM: the rhi-webgpu shim forwards directly to navigator.gpu. Lazy loading occurs only outside browsers or through an explicit escape hatch.

## Why It Is Hidden From AI Engine Users

AI users' model is `Engine.create({ canvas })` → `world.spawn(5 component)` → `renderer.draw(world)`. It must work without knowledge of raw WASM bindings (charter propositions 1 and 5). Symbols such as `wasm.requestAdapter()` / `wasm.parse(source)` are wrapper implementation details, excluded from the AGENTS.md package discovery entry (feat-20260511-naga-rhi-wgpu-merge).

## Implemented Methods

### Instance

| Method | Parameters | Returns | Status |
|:--|:--|:--|:--|
| `RhiWgpuInstance.create()` | -- | `RhiWgpuInstance` | stable |
| `requestAdapter()` | -- | `JsValue` (adapter or null) | stable |
| `requestAdapterWithCanvas(canvas)` | `HtmlCanvasElement` | `JsValue` (adapter or null) | stable |
| `createSurface(canvas)` | `HtmlCanvasElement` | `Result<RhiWgpuSurface, JsValue>` | stable |

### RhiWgpuAdapter

| Method | Parameters | Returns | Status |
|:--|:--|:--|:--|
| `features` | -- | JS `Set<string>` of advertised feature names | stable |
| `requestDevice(options?)` | Optional `{ requiredFeatures: string[] }` | `Result<RhiWgpuDevice, JsValue>` | stable |

Feature requests are forwarded to wgpu, including `depth32float-stencil8` for
Engine Reverse-Z targets. Unknown names reject at this boundary; unsupported
features reject during device creation. No request silently drops required
features.

### RhiWgpuDevice

| Method | Parameters | Returns | Status |
|:--|:--|:--|:--|
| `features` | -- | JS `Set<string>` of features actually enabled on the device | stable |
| `get queue` (getter) | -- | `RhiWgpuQueue` | stable |
| `createBuffer(desc)` | `BufferDescriptorJs` | `RhiWgpuBuffer` | stable |
| `createTexture(desc)` | `TextureDescriptorJs` | `Result<RhiWgpuTexture, JsValue>` | stable |
| `createSampler(desc)` | `SamplerDescriptorJs` | `Result<RhiWgpuSampler, JsValue>` | stable |
| `createBindGroupLayout(desc)` | `BindGroupLayoutDescriptorJs` | `Result<RhiWgpuBindGroupLayout, JsValue>` | stable |
| `createPipelineLayout(desc)` | `PipelineLayoutDescriptorJs` | `Result<RhiWgpuPipelineLayout, JsValue>` | stable |
| `createBindGroup(desc)` | `BindGroupDescriptorJs` | `Result<RhiWgpuBindGroup, JsValue>` | stable |
| `createRenderPipeline(desc)` | `RenderPipelineDescriptorJs` | `Result<RhiWgpuRenderPipeline, JsValue>` | stable |
| `createComputePipeline(desc)` | `ComputePipelineDescriptorJs` | `Result<RhiWgpuComputePipeline, JsValue>` | stable |
| `createShaderModule(code)` | `&str` (WGSL source) | `RhiWgpuShaderModule` | stable |
| `createCommandEncoder(desc)` | `CommandEncoderDescriptorJs` | `Result<RhiWgpuCommandEncoder, JsValue>` | stable |
| `createQuerySet(desc)` | `QuerySetDescriptorJs` | `Result<RhiWgpuQuerySet, JsValue>` | stable |
| `createRenderBundleEncoder(desc)` | `RenderBundleEncoderDescriptorJs` | `Result<RhiWgpuRenderBundleEncoder, JsValue>` | stable |
| `createBuffer2(desc)` | `BufferDescriptorJs` (Result-returning variant) | `Result<RhiWgpuBuffer, JsValue>` | stable |

### RhiWgpuBuffer mapping

`mapState` follows one native mapping lifetime. `getMappedRange(offset?, size?)`
returns a JavaScript copy retained only until unmap or destruction. Creation
mapping and `mapAsync(WRITE)` commit each disjoint returned range at unmap;
`mapAsync(READ)` discards edits. Pending-map cancellation cannot complete a later
mapping, and invalid or overlapping ranges reject before entering wgpu's
panicking slice API. Repeated unmap is a no-op.

Returned copies detach through host `ArrayBuffer.transfer` or transferable
`structuredClone` when available. Without either primitive, they remain inert
ordinary arrays after retirement; byte-length detachment is the explicit host
limitation. No mapping bytes persist in a parallel buffer catalogue.

### RhiWgpuCommandEncoder

| Method | Parameters | Returns | Status |
|:--|:--|:--|:--|
| `beginRenderPass(desc)` | `RenderPassDescriptorJs` | `Result<RhiWgpuRenderPass, JsValue>` | stable |
| `finish()` | -- | `RhiWgpuCommandBuffer` | stable |

### RhiWgpuRenderPass

| Method | Parameters | Returns | Status |
|:--|:--|:--|:--|
| `setPipeline(pipeline)` | `&RhiWgpuRenderPipeline` | -- | stable |
| `setVertexBuffer(slot, buffer, offset, size)` | `u32, &RhiWgpuBuffer, u64, Option<u64>` | -- | stable |
| `draw(vertexCount, instanceCount, firstVertex, firstInstance)` | `u32, Option<u32>, u32, u32` | -- | stable |
| `drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance)` | `u32, Option<u32>, u32, i32, u32` | -- | stable |
| `end()` | -- | -- | stable |

### RhiWgpuQueue

| Method | Parameters | Returns | Status |
|:--|:--|:--|:--|
| `submit(commandBuffers)` | `js_sys::Array` of `CommandBuffer` | `Result<(), JsValue>` | stable |
| `writeBuffer(buffer, offset, data, dataOffset, size)` | `&RhiWgpuBuffer, u64, &[u8], Option<u32>, Option<u32>` | `Result<(), JsValue>` | stable |
| `onSubmittedWorkDone(driver)` | private RHI completion driver | `Result<Promise, JsValue>` | stable |

### RhiWgpuSurface

| Method | Parameters | Returns | Status |
|:--|:--|:--|:--|
| `configure(desc)` | `SurfaceConfigurationJs` | `Result<(), JsValue>` | stable |
| `getCurrentTexture()` | -- | `Result<RhiWgpuSurfaceTexture, JsValue>` | stable |

### RhiWgpuSurfaceTexture

| Method | Parameters | Returns | Status |
|:--|:--|:--|:--|
| `getTexture()` | -- | `RhiWgpuTexture` | stable |

### Opaque handle types (14 total)

`RhiWgpuInstance`, `RhiWgpuAdapter`, `RhiWgpuDevice`, `RhiWgpuQueue`, `RhiWgpuBuffer`, `RhiWgpuTexture`, `RhiWgpuSampler`, `RhiWgpuBindGroupLayout`, `RhiWgpuPipelineLayout`, `RhiWgpuBindGroup`, `RhiWgpuRenderPipeline`, `RhiWgpuComputePipeline`, `RhiWgpuShaderModule`, `RhiWgpuCommandEncoder`, `RhiWgpuRenderPass`, `RhiWgpuQuerySet`, `RhiWgpuRenderBundleEncoder`, `RhiWgpuCommandBuffer`, `RhiWgpuSurface`, `RhiWgpuSurfaceTexture`

## Building or Fetching pkg/

The release contains two target builds. Browser and Worker use the root bindings.
WeChat selects only `pkg/wechat/`. Its [link crate](wechat/lib.rs) links this crate,
Blitz, Vello and the same Rust kernel into a single wasm-bindgen instance. The game
loads one `wgpu.wasm.br` for DOM, painting, shader compilation and rendering.
A document and its renderer must belong to that instance. The renderer returns
the Vello scene to its painter after encoding. Replacing the renderer or target
invalidates the document's cached GPU images and forces repaint.

The source build needs the pinned wgpu and Blitz checkouts, the browser toolchain
below, Rust 1.99.0 with `wasm32-unknown-unknown` and wasm-bindgen CLI 0.2.129.
Keep the Cargo targets separate. Both bindings have their own byte and glue
digests and share a release key covering both source trees.

`pkg/` contains wasm-pack output (`render_wasm_bg.wasm`, `render_wasm.js` glue, two `.d.ts` files and `package.json`) and is **not tracked in Git**, following the ufbx-style release model in `packages/fbx/`. Two preparation paths exist:

The package's `files` explicitly lists these artifacts plus README and provenance.
wasm-pack's generated `pkg/.gitignore` ignores the entire directory; listing only
`"pkg"` cannot guarantee bindings in npm publication or standalone snapshots. Explicit file entries retain the generated directory/ignore rules while delivering the complete JS/WASM closure.

```bash
# A. With Rust: build locally on first use or after src/*.rs / Cargo.* changes.
bash packages/render-wasm/build.sh            # or pnpm -F @forgeax/engine-render-wasm build:wasm

# B. Without Rust: fetch a prebuilt bundle from the wasm-artifacts release.
pnpm -F @forgeax/engine-render-wasm fetch-wasm
```

Path A requires Rust >= 1.93, target `wasm32-unknown-unknown`, and `wasm-pack` (see the [workspace setup guide](../../README.md#get-started)). Local `rust-toolchain.toml` pins 1.93; rustup normally applies it automatically. Check `rustup show` if it does not.

Path B runs automatically and nonfatally from postinstall when `pkg/` is missing: offline access, private repositories without `GITHUB_TOKEN` or unpublished bundles warn without blocking `pnpm install`. The shared downloader tries Node `fetch`, then `gh` and native `curl` (`curl.exe` on Windows) on handshake failure. Every path remains pinned to this repository, the `wasm-artifacts` tag and a content-keyed asset. Asset names include the source hash from `scripts/content-key.mjs`, covering `src/**/*.rs`, `Cargo.{toml,lock}`, `rust-toolchain.toml` and `build.sh`. CI's `publish-render-wasm-release` job publishes on main pushes. Source changes alter the asset name so stale `pkg/` output cannot be served, preventing `.d.ts` / `rhi.rs` drift.

> `pnpm -F @forgeax/engine-render-wasm build` (without `:wasm`) runs only `tsc -b` and tsup, rebuilding JS wrappers around existing `pkg/`. It does not generate `pkg/`; prepare that through path A or B first.

## Bundle Size Contract

The `forgeax.metrics.bundle-size` limit is 5 MB gzip, derived from the former `@forgeax/engine-render-kernel` baseline (feat-20260511-rhi-wgpu-impl measured 0.51 MB; the naga merge estimated 0.66-0.9 MB). Above 1 MB, RK-3 requires review of a wasm-opt -Oz override; above 5 MB, the gate fails fast.

## Render bundle lifetime

`RhiWgpuRenderBundleEncoder` retains native command resources until `finish`, then
creates one immutable `RhiWgpuRenderBundle`. Executing bundles reads their live
registry identities without consuming the JS objects. Dropping a bundle removes its
registry entry; submitted native work retains its own resource references. Encoder
descriptors and temporary commands are released after finish instead of being leaked.

The WebGL2 `mapAsync` path polls the buffer's own device and yields between pending
polls. This completes readback even after the final submission and delivers mapping
errors through the existing Promise/Result boundary. It does not poll other devices.
The native mapping callback also wakes its existing request immediately, preserving
the required mapping-before-queue Promise order when another operation polls the
device. Cancellation still checks the same mapping identity before state adoption.

The producer-derived native binding admits ASTC only through the host's actual
profile query. Some WeChat devices expose the extension object without
`getSupportedProfiles`; the pinned import ABI returns `None` in that case, so
wgpu declines both LDR and HDR ASTC capabilities. Available queries retain the
generated externref encoding, native receiver and original failures. No native
object or browser global is changed.

## Source compiler execution budget

The release Rust profile optimizes execution at level 3. Full Engine source
production repeatedly parses and composes real Naga modules, so size-only
optimization consumed the original build deadline. The existing 5 MiB gzip
metric remains unchanged. Source code, validation and the complete variant fleet
remain the same; generated bundles keep their source key, byte hashes and
compiler fingerprint. See the [measured source compiler recovery](../../scripts/ci/README.md).

A WASM instance retains one imported Naga graph only when the public preprocessor
reports no definition dependencies or module definitions in any imported source.
Reuse retains the unchanged registration prefix; changed or removed modules
and their dependent suffix register again with contiguous native span indices. Supplied definition maps are replaced
before entry conflict admission; entry composition and validation remain fresh.
Automatic bindings, conditional imports, aliased module headers and oversized
closures use the ordinary fresh path. Failed requests are never retained. The retained source closure is at most
2 MiB, and independent imported IR has only one selection per module.

The checked WGSL writer transfers its already reparsed, fully validated consumer
module to the next `parse`/`validate` call under exact source-byte equality. This
one-shot handoff retains at most one source up to 2 MiB. A changed source consumes
and discards the witness, then follows ordinary parsing and validation. Handles
still own their module and validation data; rendering-entry and reflection checks
remain independent. The compiler can supply its existing synchronous portability
normalizer before the writer's reparse, validation and complete buffer-ABI comparison.
A failing transform or ABI mismatch never publishes a witness.

Imported-padding preflight classifies complete immutable module source strings
once per WASM instance, bounded by 2 MiB and 256 entries. Modules without `@` or
padding-name text need no tokenizer. This caches only a conservative candidate
boolean; active definitions, imported layout admission, composition and final Naga
validation still run for each shader. Eviction or oversized input repeats the
original scan and never admits a shader.

## Per-frame command lifetime

Command-encoder and render-pass labels are borrowed only while wgpu creates the
command. The decoded pass descriptor owns temporary color, resolve, and
depth/stencil view clones; wgpu retains the submitted work's own references.
Temporary attachment arrays and view clones are released when `beginRenderPass`
returns, including descriptor failure paths. `RenderPass::forget_lifetime` keeps
wgpu's runtime encoder lock while the JS pass remains active.

Queue submission consumes each JS command-buffer handle once and drops its
emptied Rust wrapper. Invalid, repeated, or same-batch duplicate command buffers
return `queue-submit-failed`; fresh submissions remain usable afterward.

The raw queue's `onSubmittedWorkDone(driver)` gives the RHI-private JavaScript
driver a synchronous registration closure and the previous queue Promise. The
closure registers with the native wgpu submission and returns one
`RhiWgpuCompletionRequest`; its synchronous `poll()` checks context loss, polls
the same device and reads the actual completion callback flag. It reuses the submission's
HAL fence and lets wgpu retire completed resources; no second WebGL fence or
flush is added for a receipt. All queue wrappers obtained from one device share
the same FIFO promise chain. Context loss, failed device polling and bounded
polling exhaustion reject. Native polling stays outside Rust futures so a thrown
host call or WASM trap cannot strand the Promise and all later FIFO requests.
The driver explicitly frees each ticket; a native abort that prevents release
reports both failures and requires retiring that realm. This carrier explicitly selects the GL backend;
browser WebGPU remains with `rhi-webgpu`. App frame credits and surface
presentation keep their existing owners.

The real WebGL regression repeats 180 completed submissions with color and
depth/stencil passes and pixel readbacks. Large labels amplify temporary leaks
within bounded 60-frame batches; the assertion bounds WASM linear-arena growth
after warmup. It is not a scene memory benchmark, a driver-memory measurement, or
a claim about persistent token-registry retirement.

## Binding resource lifetime

Texture-view, sampler and bind-group-layout tokens are valid only while their
WASM wrappers are alive. Dropping a wrapper removes its registry entry; already
created native bind groups and pipeline layouts retain their own references.
Descriptor lookup borrows tokens and never consumes the source JS handles or
reads their raw pointers. A cached token cannot re-admit a retired wrapper.

Bind-group descriptors own temporary resource clones and borrow their label,
layout and entries only through native creation. Texture-view and sampler labels,
and bind-group-layout entries and labels, follow the same scope. Parsing and
native validation failures release those temporaries before returning the error;
they do not leave an uncaptured validation error for the next submission.

`native-binding-lifetime.browser.test.ts` measures identical completed 60-frame
batches of view, bind-group, sampler and layout creation/release, including labels
and descriptor failures. It permits at most four WASM pages of growth after
warmup, and verifies sampled pixels after releasing the source wrappers. These
bounded allocator regressions do not claim that other registries, JS memory or
driver memory are fully retired.
