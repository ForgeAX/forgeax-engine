// Opt-in browser emulation for games written against DOM and Web APIs (for
// example Three.js-compatible games): globals, document and window shims, DOM
// events, fetch and image loading over the Player asset root, IndexedDB and OPFS.
// Engine-native games do not import this.
export {
  type InstalledNativeGlobals,
  type InstallNativeGlobalsOptions,
  installNativeGlobals,
} from './install-globals.js';
export { createNativeIndexedDB, NativeLocalStorage } from './storage-idb.js';
export { createNativeOpfsStorage, NativeOpfsDirectoryHandle } from './storage-opfs.js';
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
  type BlitzUiResourceReaderParams,
  type BridgeRoutingContext,
  bindNativeImeBridge,
  type CreateNativeWebHostOptions,
  createBlitzUiResourceReader,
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
  resolveSameOriginVfsAssetPath,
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
  readVfsAssetWithFallback,
  resizeRgbaBitmap,
} from './web-host/media.js';
export {
  FastChunkedTextDecoder,
  installFastTextDecoder,
  type TextDecoderLike,
} from './web-host/text-decoder.js';
export {
  type CompiledUiOriginRule,
  compileUiOriginAllowlist,
  isAllowedExternalUiUrl,
  MAX_EXTERNAL_UI_RESOURCE_BYTES,
} from './web-host/ui-origin-policy.js';
export {
  createVfsOkResponse,
  createVfsRangeResponse,
  decodeBase64ToBytes,
  guessMimeType,
  hasNativeCliFlag,
  parseNativeCliArg,
  sanitizeCssForBlitz,
} from './web-host/utils.js';
export {
  cssEscape,
  cssSupports,
  NativeCSS,
  type NativeCssNamespace,
  patchAbortSignalStatics,
} from './web-host/web-globals.js';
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
