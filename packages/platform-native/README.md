# @forgeax/engine-platform-native

ForgeAX Layer 3 native platform adapter (`packages/platform-native`), parallel to `@forgeax/engine-platform-browser` and `@forgeax/engine-platform-wechat`.

## Architecture

- **Zero `node:*` in runtime core**: All Web/DOM/Storage/Worker/Network/NativeBridge adapters depend exclusively on the narrow `NativeHostSpi` contract (`src/spi.ts`).
- **Zero-rework Phase 1 -> Phase 2 cutover**:
  - Phase 1 (Node transition): inject `createNodeHostSpi()` from `@forgeax/engine-platform-native/node-spi`.
  - Phase 2 (V8 Host single-track): inject `createV8HostSpi()` from `@forgeax/engine-platform-native`.
- **In-process `NativeBridge`**: Structured `Result`-based JS <-> OS (Kotlin/Swift) bridge for commercial SDKs, IME, touch, OS networking (OkHttp/NSURLSession), and browser/desktop development mocks.

## Entries

| Import | Holds | Used by |
|:--|:--|:--|
| `@forgeax/engine-platform-native` | Engine contracts over the Player host: `createNativePlatform`, `createNativeInput`, `createNativeWindowRouter`, `createNativeFramePump`, record, file and preference storage, `createNativePackageFetcher`, `createV8HostSpi`, `NativeBridge`, `NativeWorkerPool` | The game entry DevKit generates with `--target native --player` |
| `@forgeax/engine-platform-native/web-compat` | Opt-in browser emulation: `createNativeWebHost`, document and window shims, DOM events, fetch and image loading over the asset root, `installNativeGlobals`, IndexedDB, OPFS | Games written against DOM and Web APIs, such as Three.js-compatible games |
| `@forgeax/engine-platform-native/node-spi` | `createNodeHostSpi()` for Node-based tests and tools | Tests |
| `@forgeax/engine-platform-native/vite` | Build helpers for V8 host bundles | Build scripts |

The root entry has no browser emulation and no `node:*` import. A game that used
`createNativeWebHost` or any DOM shim from the root entry imports it from
`/web-compat` instead.
