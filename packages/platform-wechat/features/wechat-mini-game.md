# WeChat Mini Game target and host adapters

## Overview

WeChat Mini Games use the standard Rust wgpu renderer. The WeChat build
links Blitz and Vello into the render WASM so UI and 3D rendering can share
one device. The [browser and Worker build](../../render-wasm/README.md#building-or-fetching-pkg)
uses the regular wgpu and Naga module. Browser UI uses the page's DOM by
default, so it does not need to load Blitz.

## Minimal Usage

From a game root, inspect the available build flags and build the Mini Game.

```bash
pnpm exec forgeax help project build --json
pnpm exec forgeax project build --target wechat --json
```

Load the output directory containing `game.js`, `game.json` and `project.config.json`
in WeChat DevTools. Check that the build succeeded before using this directory.
An oversized package can leave files on disk. The build reports its largest
directories and rejects a main package above 4 MiB or a total above 20 MiB.

## Parameters & Defaults

### Package contents

The WeChat host runs the App, renderer and physics on the game thread. It omits
the Engine's browser Worker entries, including the Rapier solver Worker. A game's
own Worker factories remain under the game's control.

The host always publishes the bootstrap face, the named Noto Sans SC subsets and
the license. It selects additional numbered WOFF2 files from the installed
stylesheet's Unicode ranges, using project modules, the game name and startup
labels. It preserves the original bytes and publishes CSS for the selected files.
Static input and textarea elements and editable content request full coverage by
default. For chat, remote localization, runtime-generated strings or text in
opaque binary packs, set `devkitAppOptions.wechat.fontCoverage` to `'all'`.
Select `'project'` only when the game controls its complete text corpus. This
explicit setting keeps project coverage even for editable controls. Custom entries
retain the full family. The same size check applies to every policy.

### Optional EmscriptenGLX

Use the [official native integration guide](https://developers.weixin.qq.com/minigame/dev/guide/performance/perf-emscriptenglx-native.html)
to obtain Tencent's EmscriptenGLX 0.1.12. Extract the SDK locally and activate
emsdk 3.1.51 so that both `emcc` and `em++` resolve on PATH. Point the build
at the directory containing `libemscriptenglx_3.1.51.a`.

```bash
FORGEAX_WECHAT_GLX_SDK="$HOME/SDKs/emscriptenglx" pnpm exec forgeax project build --target wechat --json
```

The build checks the archive digest and compiler version, then links a separate
WASM module at build time. The SDK is never downloaded by the build. Omit the
environment variable for a package with no GLX dependency. On a runtime without
`wx.env.isSupportEmscriptenGLX`, the host does not load the additional module.
A supported runtime must return a WebGL2 GLX descriptor from `wxwebgl2`. A
missing descriptor falls back to WebGL2. A malformed descriptor, failed module
load or incompatible binding stops startup before the first submission.

The Rust wgpu renderer owns every pass, resource lifetime, shader and submission.
Scalar web-sys imports such as instanced draws link to the SDK module directly.
The remaining WebGL bindings convert object handles, typed arrays and strings at
the boundary between the two memories. Transfers copy bytes. The adapter uses
one GLX context, reuses a 4 KiB transfer block until the host is retired, and
frees larger transfers after the call. It does not expose GPU timers or parallel
shader completion on GLX.

## Limits & Diagnostics

Read `globalThis.__forgeaxGameInspection.graphicsBridge()` before and after
moving the character. Check `kind`, `packaged`, `supported`, the direct
operation count and both batch counters. DevTools exercises WebGL2 fallback.
For acceleration, verify increasing batch counts, completed frames, UI, motion
and pixels on a supported Android device or in iOS enhanced high-performance
mode. A successful SDK link alone cannot establish a speedup.

### Host contract

The generated host uses the game's usual App, World and standard renderer in
the main game realm. `WXWebAssembly` instantiates `payload/wasm/wgpu.wasm.br`
once for Blitz, Vello, Naga and the render kernel. The UI license remains in
the package. No standalone UI WASM or second UI receipt is emitted. The
kernel renders the scene and the UI on the same WebGL2 device. The bootstrap installs
standards and loads the shared WGSL source table before importing the host.
Preserve the compressed assets, fonts and module provenance with the generated
scripts. Browser-only UI extensions fail with `ui-browser-extension-unavailable`.

For missing UI, inspect `screen-native-ui` on a dirty paint, followed by
`screen-ui-composite`. A clean paint can reuse the submitted target. Verify
the final pixels after edits, hiding UI and replacing the device.

### Frame receipts

Enable inspection for a diagnostic build only.

```bash
FORGEAX_WECHAT_FRAME_TRACE=1 pnpm exec forgeax project build --target wechat --json
```

Once the scene is ready, start a capture in the game console. Exercise the same
motion and quality settings on both builds. Read the state while playing and
stop early only if a partial capture is useful.

```js
const inspection = globalThis.__forgeaxGameInspection
inspection.frameReceiptTraceStart()
// After playing through the workload
inspection.frameReceiptTraceState()
// Optional while a capture is active
inspection.frameReceiptTraceStop()
```

The trace stops at 600 completions. It uses platform milliseconds in DevTools
and on devices. Check `status`, `readyCount`, `submissionMatchCount`, `droppedCount`
and `deviceGenerations`. Compare `frameIntervalMs` and `submitToCompletionMs`
separately. `readyFps` is available only when every measured completion was ready
and elapsed time was positive. Receipt latency includes host work and queueing.

Use DevTools to check package startup and the target phone for driver behavior,
touch, networking and sustained frame intervals. Keep AppIDs, credentials,
QR images and raw logs out of tracked sources. See the [platform contract](../README.md)
and [DevKit build documentation](../../devkit/README.md).
