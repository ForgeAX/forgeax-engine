# @forgeax/engine-platform-native

ForgeAX Layer 3 native platform adapter (`packages/platform-native`), parallel to `@forgeax/engine-platform/browser` and `@forgeax/engine-platform-wechat`.

## Architecture

- **Zero `node:*` in runtime core**: All storage, media decoding, worker, network, window, input, and NativeBridge adapters depend exclusively on the narrow `NativeHostSpi` contract (`src/spi.ts`).
- **Single-track V8 Host**: inject `createV8HostSpi()` from `@forgeax/engine-platform-native`.
- **In-process `NativeBridge`**: Structured `Result`-based JS <-> OS (Kotlin/Swift) bridge for commercial SDKs, IME, touch, OS networking (OkHttp/NSURLSession), and browser/desktop development mocks.

## Entries

| Import | Holds | Used by |
|:--|:--|:--|
| `@forgeax/engine-platform-native` | Engine contracts over the Player host: `createNativePlatform`, `createOpenXrHostPlatform`, `createNativeInput`, `createNativeWindowRouter`, `createNativeFramePump`, record/file/preference storage, `createNativePackageFetcher`, image/video media helpers, `createV8HostSpi`, `NativeBridge`, `NativeWorkerPool` | Native player game entries |
| `@forgeax/engine-platform-native/vite` | Build helpers for V8 host bundles | Build scripts |

The root entry installs no browser globals and has zero `node:*` imports.
