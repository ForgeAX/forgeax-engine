export type { NativeExtensionRegistry } from '@forgeax/engine-native-runtime/cabi';
export {
  type InstalledNativeGlobals,
  type InstallNativeGlobalsOptions,
  installNativeGlobals,
} from './install-globals.js';
export { NativeBridge, type NativePluginMockHandler } from './native-bridge.js';
export {
  createNativePlatform,
  NativePlatform,
  type NativePlatformOptions,
} from './platform.js';
export type {
  NativeBridgeError,
  NativeBridgeErrorCode,
  NativeBridgeEvent,
  NativeBridgeTransport,
  NativeHostSpi,
  NativeHttpRequest,
  NativeHttpResponse,
  NativeOsPlatform,
  NativeWorkerHandle,
  NativeWorkerSpawnOptions,
} from './spi.js';
export { createNativeIndexedDB, NativeLocalStorage } from './storage-idb.js';
export { createNativeOpfsStorage, NativeOpfsDirectoryHandle } from './storage-opfs.js';
export { createV8HostSpi, type V8HostGlobals } from './v8-host-spi.js';
export {
  type BlitzUiOverlayController,
  type BlitzUiOverlayOptions,
  createBlitzUiOverlayController,
  createNativeCaptureController,
  type NativeCaptureController,
  type NativeCaptureControllerOptions,
  type NativeCaptureRendererLike,
  type NativeRenderKernelLike,
} from './web-host/blitz-overlay.js';
export {
  type BridgeRoutingContext,
  bindNativeImeBridge,
  type CreateNativeWebHostOptions,
  createNativeWebHost,
  createOrderedDisposer,
  type NativeExtensionMountSpec,
  type NativeHostGlobalsInfo,
  type NativeWebHost,
  type NativeWebHostBridgePayload,
  type OrderedDisposeStep,
  parseBridgeEventPayload,
  pollAndRouteNativeWindowEvents,
  resolveBlitzUiRasterSize,
  routeNativeBridgeEvent,
  type WindowEventRoutingContext,
} from './web-host/create-native-web-host.js';
export {
  installNativeDomEventConstructors,
  NativeCustomEvent,
  type NativeDomEventConstructors,
  NativeFocusEvent,
  type NativeFocusEventInit,
  NativeInputEvent,
  type NativeInputEventInit,
  NativeKeyboardEvent,
  type NativeKeyboardEventInit,
  NativeMouseEvent,
  type NativeMouseEventInit,
  NativePointerEvent,
  type NativePointerEventInit,
  NativeTouchEvent,
  type NativeTouchEventInit,
  NativeUIEvent,
  type NativeUIEventInit,
  NativeWheelEvent,
  type NativeWheelEventInit,
} from './web-host/dom-events.js';
export {
  FallbackNumberFormat,
  type InstallWebDomShimsOptions,
  installUiElementAnimatePolyfill,
  installWebDomShims,
  NativeCSSStyleSheet,
  NativeDOMException,
  NativeDOMRect,
  type NativeDOMRectInit,
  NativeDOMRectReadOnly,
  NativeHTMLProgressElement,
  NativeImageData,
} from './web-host/dom-shims.js';
export {
  type CreateNativeVfsFetchOptions,
  createNativeImageBitmapFactory,
  createNativeVfsFetch,
  createNativeXmlHttpRequestClass,
  type DecodedRgbaImage,
  NativeImageBitmap,
  type NativeXmlHttpRequestConstructor,
  type NativeXmlHttpRequestInstance,
  type NormalizeBundledFileUrlOptions,
  normalizeBundledFileUrl,
  type RgbaImageDecoder,
  resizeRgbaBitmap,
} from './web-host/media.js';
export {
  FastChunkedTextDecoder,
  installFastTextDecoder,
  type TextDecoderLike,
} from './web-host/text-decoder.js';
export {
  createVfsOkResponse,
  decodeBase64ToBytes,
  guessMimeType,
  hasNativeCliFlag,
  parseNativeCliArg,
  sanitizeCssForBlitz,
} from './web-host/utils.js';
export {
  attachGpuCapsProbe,
  type CreateNativeDocumentProxyOptions,
  type CreateNativeWindowShimOptions,
  createGpuCapsProbe,
  createNativeDocumentProxy,
  createNativeWindowShim,
  DOM_WINDOW_FORWARDED_EVENTS,
  type NativeGpuCapsStats,
  type NativeIframeSrcHandler,
  type NativeIframeStubWindow,
  type NativeViewportState,
  type NativeWindowShimHandle,
} from './web-host/window-document.js';
export {
  type BoundedWorkerPoolOptions,
  DEFAULT_MAX_NATIVE_WORKERS,
  NativeWorkerPool,
} from './worker-pool.js';
