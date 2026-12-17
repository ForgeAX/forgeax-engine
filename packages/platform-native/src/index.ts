// Core of the native platform adapter: Engine contracts over the Player host. No
// browser emulation and no Node imports. Browser emulation is in `./web-compat`.
export type { NativeExtensionRegistry } from '@forgeax/engine-native-runtime/cabi';
export { NativeBridge, type NativePluginMockHandler } from './native-bridge.js';
export {
  createNativePlatform,
  createOpenXrHostPlatform,
  NativePlatform,
  type NativePlatformOptions,
  type OpenXrFramePacer,
  type OpenXrHostPlatform,
  type OpenXrHostPlatformOptions,
} from './platform.js';
export {
  createNativeInput,
  type NativeInputDevices,
  type NativeUi,
  type NativeUiPointer,
  type NativeWindowInputEvent,
} from './player-input.js';
export {
  createNativeFileStore,
  createNativePackageFetcher,
  createNativePreferenceStorage,
  createNativeRecordStore,
  type NativeAssetHost,
  type NativeDataHost,
  type NativeRecordStoreOptions,
  nativePackageUrl,
} from './player-storage.js';
export {
  createNativeFramePump,
  createNativeWindowRouter,
  type NativeFramePump,
  type NativeFramePumpOptions,
  type NativeWindowFacts,
  type NativeWindowRouter,
  type NativeWindowRouterOptions,
  nativeWindowDisplay,
} from './player-window.js';
export type {
  NativeBridgeError,
  NativeBridgeErrorCode,
  NativeBridgeEvent,
  NativeBridgeTransport,
  NativeHostSpi,
  NativeHttpRequest,
  NativeHttpResponse,
  NativeOsPlatform,
  NativeVfsByteRange,
  NativeVfsReadResult,
  NativeWorkerHandle,
  NativeWorkerSpawnOptions,
} from './spi.js';
export { createV8HostSpi, type V8HostGlobals } from './v8-host-spi.js';
export {
  type BoundedWorkerPoolOptions,
  DEFAULT_MAX_NATIVE_WORKERS,
  NativeWorkerPool,
} from './worker-pool.js';
