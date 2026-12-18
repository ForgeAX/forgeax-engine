// Native video media host backed by Layer 1 NativeVideoDecoder + GPU DynamicTexture.
// Renders decoded video frames in exact painter's order via Blitz `setCanvasTexture`.
import { type DynamicTextureId, TEXTURE_FORMAT_RGBA8_UNORM } from '@forgeax/engine-render-kernel';
import {
  type NativeVideoDecoder,
  openNativeVideo,
} from '@forgeax/engine-render-kernel/native-cabi';
import type { Result } from '@forgeax/engine-types';
import { type BlitzUi, UiElement, UiEvent } from '@forgeax/engine-ui-blitz';
import { normalizeBundledFileUrl, resolveVfsAssetPath } from './media.js';
import type { NativeHostSpi } from './spi.js';

export interface NativeVideoKernelLike {
  readonly rawNativeHandle?: unknown;
  readonly assets: {
    createDynamicTexture(desc: {
      readonly width: number;
      readonly height: number;
      readonly format: number;
    }): Result<DynamicTextureId, unknown>;
    uploadDynamicTexture(
      id: DynamicTextureId,
      revision: number,
      width: number,
      height: number,
      rgba: Uint8Array,
    ): Result<void, unknown>;
    destroyDynamicTexture(id: DynamicTextureId): unknown;
  };
}

export interface NativeVideoMediaHostOptions {
  readonly kernel: NativeVideoKernelLike;
  readonly blitzUi: Pick<BlitzUi, 'setCanvasTexture'> & Partial<Pick<BlitzUi, 'getComputedStyle'>>;
  readonly spi: Pick<NativeHostSpi, 'assetExists'>;
  readonly origin: string;
  readonly assetPrefixes?: readonly string[];
  readonly bundlePathMarkers?: readonly string[];
  readonly rewriteFileUrl?: (strippedPath: string, origin: string) => string | null;
  readonly openVideo?: typeof openNativeVideo;
  readonly isDocumentHidden?: () => boolean;
}

export interface NativeVideoMediaHost {
  attach(element: Record<string, unknown>): void;
  tick(nowMs: number): void;
  readonly activeCount: number;
  dispose(): void;
}

interface ManagedVideoState {
  readonly element: Record<string, unknown>;
  source: string;
  loadedSource: string;
  loop: boolean;
  muted: boolean;
  volume: number;
  paused: boolean;
  ended: boolean;
  readyState: number;
  videoWidth: number;
  videoHeight: number;
  currentTime: number;
  error: { readonly code: number; readonly message: string } | null;
  decoder: NativeVideoDecoder | null;
  textureId: DynamicTextureId | undefined;
  textureRevision: number;
  playbackStartMs: number | undefined;
  pausedAtMs: number | undefined;
  playingDispatched: boolean;
  boundToElement: boolean;
  wasConnected: boolean;
}

interface DecodedVideoFrameMetrics {
  readonly width: number;
  readonly height: number;
  readonly timeMs: number;
}

function dispatchMediaEvent(element: Record<string, unknown>, type: string): void {
  const fn = element.dispatchEvent as ((ev: Event | UiEvent) => boolean) | undefined;
  if (typeof fn !== 'function') return;
  try {
    fn.call(element, new UiEvent(type, { bubbles: false, cancelable: false }));
  } catch {
    // Ignore detached or non-UiElement targets.
  }
}

function resolveVideoAssetPath(
  rawUrl: string,
  options: NativeVideoMediaHostOptions,
): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const normalizedUrl = normalizeBundledFileUrl(trimmed, {
    origin: options.origin,
    ...(options.bundlePathMarkers ? { bundlePathMarkers: options.bundlePathMarkers } : {}),
    ...(options.rewriteFileUrl ? { rewriteFileUrl: options.rewriteFileUrl } : {}),
  });
  let pathname = normalizedUrl;
  try {
    const parsed = new URL(normalizedUrl, options.origin);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'file:'
    ) {
      return null;
    }
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    pathname = normalizedUrl.split(/[?#]/, 1)[0] ?? normalizedUrl;
  }
  return resolveVfsAssetPath(options.spi, pathname, options.assetPrefixes);
}

export function createNativeVideoMediaHost(
  options: NativeVideoMediaHostOptions,
): NativeVideoMediaHost {
  const openVideo = options.openVideo ?? openNativeVideo;
  const managed = new Set<ManagedVideoState>();
  let disposed = false;

  const setElementTexture = (
    state: ManagedVideoState,
    tex: {
      readonly id: number;
      readonly width: number;
      readonly height: number;
      readonly dynamic?: boolean;
    } | null,
  ): void => {
    if (!(state.element instanceof UiElement)) return;
    if (!state.element.isConnected && tex !== null) return;
    try {
      options.blitzUi.setCanvasTexture(state.element as unknown as Element, tex);
      state.boundToElement = tex !== null;
    } catch {
      state.boundToElement = false;
    }
  };

  const releaseDecoderAndTexture = (state: ManagedVideoState): void => {
    if (state.boundToElement) {
      setElementTexture(state, null);
    }
    if (state.decoder) {
      try {
        state.decoder.close();
      } catch {
        // Ignore close errors during teardown.
      }
      state.decoder = null;
    }
    if (state.textureId !== undefined) {
      try {
        options.kernel.assets.destroyDynamicTexture(state.textureId);
      } catch {
        // Kernel may already be tearing down.
      }
      state.textureId = undefined;
    }
    state.loadedSource = '';
    state.playbackStartMs = undefined;
    state.pausedAtMs = undefined;
    state.playingDispatched = false;
    state.readyState = 0;
    state.videoWidth = 0;
    state.videoHeight = 0;
    state.currentTime = 0;
    state.ended = false;
  };

  const isElementVisibleForPlayback = (state: ManagedVideoState): boolean => {
    if (options.isDocumentHidden?.()) return false;
    const el = state.element;
    if (el.hidden === true) return false;
    const hasAttr = el.hasAttribute as ((k: string) => boolean) | undefined;
    if (typeof hasAttr === 'function' && hasAttr.call(el, 'hidden')) return false;
    if (state.readyState < 4) return true;
    if (el instanceof UiElement) {
      if (!el.isConnected) return false;
      if (typeof options.blitzUi.getComputedStyle === 'function') {
        try {
          const style = options.blitzUi.getComputedStyle(el as unknown as Element);
          const display = style.getPropertyValue('display').trim().toLowerCase();
          if (display === 'none') return false;
          const visibility = style.getPropertyValue('visibility').trim().toLowerCase();
          if (visibility === 'hidden' || visibility === 'collapse') return false;
        } catch {
          // Ignore transient style lookup errors.
        }
      }
      const getRect = (
        el as unknown as { getBoundingClientRect?: () => { width: number; height: number } }
      ).getBoundingClientRect;
      if (typeof getRect === 'function') {
        try {
          const rect = getRect.call(el);
          if (rect.width <= 0 || rect.height <= 0) return false;
        } catch {
          // Ignore transient layout lookup errors.
        }
      }
    }
    return true;
  };

  const pollFrameDirectToTexture = (
    state: ManagedVideoState,
    decoder: NativeVideoDecoder,
    rawKernel: unknown,
    elapsedMs: number,
  ): DecodedVideoFrameMetrics | null => {
    if (typeof decoder.pollIntoTexture !== 'function') return null;
    const nextRev = state.textureRevision + 1;
    const direct = decoder.pollIntoTexture(
      elapsedMs,
      rawKernel,
      (state.textureId as number | undefined) ?? 0,
      nextRev,
    );
    if (!direct || direct.width <= 0 || direct.height <= 0 || direct.texId === 0) {
      return null;
    }
    state.textureRevision = nextRev;
    state.textureId = direct.texId as DynamicTextureId;
    return { width: direct.width, height: direct.height, timeMs: direct.timeMs };
  };

  const pollFrameViaCpuUpload = (
    state: ManagedVideoState,
    decoder: NativeVideoDecoder,
    elapsedMs: number,
  ): DecodedVideoFrameMetrics | null => {
    const frame = decoder.poll(elapsedMs);
    if (!frame || frame.width <= 0 || frame.height <= 0 || frame.rgba.byteLength === 0) {
      return null;
    }
    if (state.textureId === undefined) {
      const created = options.kernel.assets.createDynamicTexture({
        width: frame.width,
        height: frame.height,
        format: TEXTURE_FORMAT_RGBA8_UNORM,
      });
      if (!created.ok) return null;
      state.textureId = created.value;
    }
    const uploaded = options.kernel.assets.uploadDynamicTexture(
      state.textureId,
      ++state.textureRevision,
      frame.width,
      frame.height,
      frame.rgba,
    );
    if (!uploaded.ok) return null;
    return { width: frame.width, height: frame.height, timeMs: frame.timeMs };
  };

  const pollFrame = (state: ManagedVideoState, nowMs: number): boolean => {
    const decoder = state.decoder;
    if (!decoder || state.paused) return false;
    const elapsedMs =
      state.playbackStartMs === undefined ? 0 : Math.max(0, nowMs - state.playbackStartMs);
    const rawKernel = options.kernel.rawNativeHandle;
    const metrics =
      typeof decoder.pollIntoTexture === 'function' && rawKernel !== undefined
        ? pollFrameDirectToTexture(state, decoder, rawKernel, elapsedMs)
        : pollFrameViaCpuUpload(state, decoder, elapsedMs);
    if (!metrics) return false;

    const sizeChanged = state.videoWidth !== metrics.width || state.videoHeight !== metrics.height;
    state.playbackStartMs ??= nowMs;
    state.videoWidth = metrics.width;
    state.videoHeight = metrics.height;
    state.currentTime = metrics.timeMs / 1000;
    const firstReady = state.readyState < 4;
    state.readyState = 4;
    if (!state.boundToElement || sizeChanged) {
      setElementTexture(state, {
        id: state.textureId as number,
        width: metrics.width,
        height: metrics.height,
        dynamic: true,
      });
    }
    if (firstReady) {
      dispatchMediaEvent(state.element, 'loadedmetadata');
      dispatchMediaEvent(state.element, 'loadeddata');
      dispatchMediaEvent(state.element, 'canplay');
    }
    if (!state.playingDispatched) {
      state.playingDispatched = true;
      dispatchMediaEvent(state.element, 'playing');
    }
    return true;
  };

  const readElementSrc = (state: ManagedVideoState): string => {
    const getAttr = state.element.getAttribute as ((k: string) => string | null) | undefined;
    const attrSrc = typeof getAttr === 'function' ? getAttr.call(state.element, 'src') : null;
    return (attrSrc ?? state.source ?? '').trim();
  };

  const attach = (el: Record<string, unknown>): void => {
    const state: ManagedVideoState = {
      element: el,
      source: '',
      loadedSource: '',
      loop: false,
      muted: false,
      volume: 1,
      paused: true,
      ended: false,
      readyState: 0,
      videoWidth: 0,
      videoHeight: 0,
      currentTime: 0,
      error: null,
      decoder: null,
      textureId: undefined,
      textureRevision: 0,
      playbackStartMs: undefined,
      pausedAtMs: undefined,
      playingDispatched: false,
      boundToElement: false,
      wasConnected: false,
    };

    const setAttr = el.setAttribute as ((k: string, v: string) => void) | undefined;
    const remAttr = el.removeAttribute as ((k: string) => void) | undefined;
    const hasAttr = el.hasAttribute as ((k: string) => boolean) | undefined;

    Object.defineProperties(el, {
      src: {
        get: () => readElementSrc(state),
        set(value: string) {
          const next = String(value ?? '');
          state.source = next;
          if (typeof setAttr === 'function') {
            if (next) setAttr.call(el, 'src', next);
            else remAttr?.call(el, 'src');
          }
        },
        configurable: true,
      },
      currentSrc: {
        get: () => state.loadedSource || readElementSrc(state),
        configurable: true,
      },
      loop: {
        get: () => state.loop || Boolean(hasAttr?.call(el, 'loop')),
        set(value: boolean) {
          state.loop = Boolean(value);
          if (state.loop) setAttr?.call(el, 'loop', '');
          else remAttr?.call(el, 'loop');
        },
        configurable: true,
      },
      paused: { get: () => state.paused, configurable: true },
      ended: { get: () => state.ended, configurable: true },
      duration: { get: () => Number.NaN, configurable: true },
      readyState: { get: () => state.readyState, configurable: true },
      videoWidth: { get: () => state.videoWidth, configurable: true },
      videoHeight: { get: () => state.videoHeight, configurable: true },
      error: { get: () => state.error, configurable: true },
      volume: {
        get: () => state.volume,
        set(v: number) {
          state.volume = Math.max(0, Math.min(1, Number(v) || 0));
        },
        configurable: true,
      },
      muted: {
        get: () => state.muted,
        set(v: boolean) {
          state.muted = Boolean(v);
        },
        configurable: true,
      },
      currentTime: {
        get: () => state.currentTime,
        set(v: number) {
          const next = Math.max(0, Number(v) || 0);
          state.currentTime = next;
          if (state.playbackStartMs !== undefined) {
            state.playbackStartMs = performance.now() - next * 1000;
          }
        },
        configurable: true,
      },
      canPlayType: {
        value: (mime: string) => {
          const lower = String(mime ?? '').toLowerCase();
          if (lower.includes('mp4') || lower.includes('avc1') || lower.includes('h264')) {
            return 'maybe';
          }
          return '';
        },
        configurable: true,
      },
      play: {
        value: async () => {
          if (disposed) return;
          const src = readElementSrc(state);
          if (!src) {
            state.error = { code: 4, message: 'No video source set' };
            dispatchMediaEvent(el, 'error');
            throw new DOMException('The element has no supported sources.', 'NotSupportedError');
          }
          if (src !== state.loadedSource || !state.decoder) {
            releaseDecoderAndTexture(state);
            state.error = null;
            const resolved = resolveVideoAssetPath(src, options);
            if (!resolved) {
              state.error = { code: 4, message: `Video source not found in VFS: ${src}` };
              dispatchMediaEvent(el, 'error');
              throw new DOMException(state.error.message, 'NotSupportedError');
            }
            const opened = openVideo(resolved, {
              loop: state.loop || Boolean(hasAttr?.call(el, 'loop')),
            });
            if (!opened.ok) {
              state.error = { code: 3, message: opened.error.message };
              dispatchMediaEvent(el, 'error');
              throw new DOMException(opened.error.message, 'NotSupportedError');
            }
            state.decoder = opened.value;
            state.loadedSource = src;
          }
          const nowMs = performance.now();
          if (
            state.paused &&
            state.pausedAtMs !== undefined &&
            state.playbackStartMs !== undefined
          ) {
            state.playbackStartMs += nowMs - state.pausedAtMs;
          }
          state.pausedAtMs = undefined;
          state.paused = false;
          state.playingDispatched = false;
          if (el instanceof UiElement && el.isConnected) {
            state.wasConnected = true;
          }
          managed.add(state);
          pollFrame(state, nowMs);
        },
        configurable: true,
      },
      pause: {
        value: () => {
          if (state.paused) return;
          state.paused = true;
          state.pausedAtMs = performance.now();
          state.playingDispatched = false;
          dispatchMediaEvent(el, 'pause');
        },
        configurable: true,
      },
      load: {
        value: () => {
          state.paused = true;
          state.error = null;
          releaseDecoderAndTexture(state);
          managed.delete(state);
          dispatchMediaEvent(el, 'emptied');
        },
        configurable: true,
      },
    });
  };

  const tick = (nowMs: number): void => {
    if (disposed || managed.size === 0) return;
    for (const state of managed) {
      if (state.element instanceof UiElement) {
        if (state.element.isConnected) {
          state.wasConnected = true;
        } else if (state.wasConnected) {
          releaseDecoderAndTexture(state);
          managed.delete(state);
          continue;
        }
      }
      if (!state.paused && state.decoder) {
        if (!isElementVisibleForPlayback(state)) {
          continue;
        }
        if (!state.boundToElement && state.textureId !== undefined && state.videoWidth > 0) {
          setElementTexture(state, {
            id: state.textureId as number,
            width: state.videoWidth,
            height: state.videoHeight,
            dynamic: true,
          });
        }
        pollFrame(state, nowMs);
      }
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const state of managed) {
      releaseDecoderAndTexture(state);
    }
    managed.clear();
  };

  return {
    attach,
    tick,
    get activeCount() {
      return managed.size;
    },
    dispose,
  };
}
