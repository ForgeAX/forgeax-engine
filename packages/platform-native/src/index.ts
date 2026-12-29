// Core native platform adapter: Engine contracts over the Player host.
// Zero browser/DOM emulation and zero `node:*` imports.
export type { NativeExtensionRegistry } from '@forgeax/engine-native-runtime/cabi';
export {
  createNativeImageBitmapFactory,
  type DecodedRgbaImage,
  decodeBase64ToBytes,
  NativeImageBitmap,
  type NormalizeBundledFileUrlOptions,
  normalizeBundledFileUrl,
  type RgbaImageDecoder,
  readVfsAssetWithFallback,
  resizeRgbaBitmap,
  resolveVfsAssetPath,
} from './media.js';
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
  createNativeVideoMediaHost,
  type NativeVideoKernelLike,
  type NativeVideoMediaHost,
  type NativeVideoMediaHostOptions,
} from './video-media.js';
export {
  type BoundedWorkerPoolOptions,
  DEFAULT_MAX_NATIVE_WORKERS,
  NativeWorkerPool,
} from './worker-pool.js';

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin for the native OS player platform adapter. */
export function nativePlatformPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.platform.native',
      displayName: 'Native Platform',
      realm: 'host',
      capabilities: ['native-fs'],
      origin: 'engine',
      summary: 'Native player host SPI, window routing, VFS storage, and bounded worker pool.',
    },
    {
      name: 'platform-native',
      apply() {
        // Native platform instances are attached explicitly by the native player host.
      },
    },
  );
}
