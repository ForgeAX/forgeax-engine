# @forgeax/engine-platform-native

ForgeAX Layer 3 native platform adapter (`packages/platform-native`), parallel to `@forgeax/engine-platform/browser` and `@forgeax/engine-platform-wechat`.

## Architecture

- **Zero `node:*` in runtime core**: All storage, media decoding, worker, network, window, input, and NativeBridge adapters depend exclusively on the narrow `NativeHostSpi` contract (`src/spi.ts`).
- **Single-track V8 Host**: inject `createV8HostSpi()` from `@forgeax/engine-platform-native`.
- **In-process `NativeBridge`**: Structured `Result`-based JS <-> OS (Kotlin/Swift) bridge for commercial SDKs, IME, touch, OS networking (OkHttp/NSURLSession), and browser/desktop development mocks.

On Android and iOS the main V8 host may expose physical memory in GiB and
observed logical cores. Missing observations stay absent. Worker scheduling can
use a fallback concurrency value independently of startup quality. Physical
memory does not describe the process memory limit or remaining free memory.

## Entries

| Import | Holds | Used by |
|:--|:--|:--|
| `@forgeax/engine-platform-native` | Engine contracts over the Player host: `createNativePlatform`, `createOpenXrHostPlatform`, `createNativeInput`, `createNativeWindowRouter`, `createNativeFramePump`, record/file/preference storage, `createNativePackageFetcher`, image/video media helpers, `createV8HostSpi`, `NativeBridge`, `NativeWorkerPool` | Native player game entries |
| `@forgeax/engine-platform-native/vite` | Build helpers for V8 host bundles | Build scripts |

The root entry installs no browser globals and has zero `node:*` imports.

The Android V8 player wakes visible, requested frames from the activity's display
callback when both request and cancellation are available. A wake polls the
window before running a frame. It does not replace redraw or visibility checks.
A 64 ms watchdog keeps lifecycle events moving if callbacks stop during a pause.
Hidden windows and hosts without a display clock keep the normal poll path.

The Android game activity sends touch samples as numbers to the matching V8 host library. Build the activity and native library together. The host coalesces pending moves by pointer before creating the JavaScript payload. Down, up, cancel and intervening bridge events preserve their order. Subscribers still receive the same physical and logical coordinates through the input plugin.

The Android game activity uses the whole window for its surface and allows
transient system bars by swipe. It publishes cutout, visible bar and mandatory
gesture insets in logical units for UI placement. Apply them to interactive
content once. Do not crop the scene or offset pointer coordinates a second time.
