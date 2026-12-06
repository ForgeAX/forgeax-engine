# @forgeax/engine-platform-native

ForgeAX Layer 3 native platform adapter (`packages/platform-native`), parallel to `@forgeax/engine-platform-browser` and `@forgeax/engine-platform-wechat`.

## Architecture

- **Zero `node:*` in runtime core**: All Web/DOM/Storage/Worker/Network/NativeBridge adapters depend exclusively on the narrow `NativeHostSpi` contract (`src/spi.ts`).
- **Zero-rework Phase 1 -> Phase 2 cutover**:
  - Phase 1 (Node transition): inject `createNodeHostSpi()` from `@forgeax/engine-platform-native/node-spi`.
  - Phase 2 (V8 Host single-track): inject `createV8HostSpi()` from `@forgeax/engine-platform-native`.
- **In-process `NativeBridge`**: Structured `Result`-based JS <-> OS (Kotlin/Swift) bridge for commercial SDKs, IME, touch, OS networking (OkHttp/NSURLSession), and browser/desktop development mocks.
