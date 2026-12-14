import {
  defineComponent,
  defineResource,
  type EntityHandle,
  type World,
} from '@forgeax/engine-ecs';
import {
  type AssetDecoderContribution,
  type AssetHandle,
  type AssetKind,
  err,
  ok,
  type Result,
  type VideoAsset,
} from '@forgeax/engine-types';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';

/** Expected bridge failures. Every one is reported per consumer, never thrown. */
export type VideoFrameBridgeErrorCode =
  | 'video-autoplay-blocked'
  | 'video-load-failed'
  | 'video-frame-unsupported'
  | 'video-frame-capture-failed';

export interface VideoFrameBridgeError {
  readonly code: VideoFrameBridgeErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly url?: string; readonly reason?: string };
}

export type VideoFrameRequest =
  | {
      readonly kind: 'video-open';
      readonly id: number;
      readonly url: string;
      readonly playing: boolean;
      readonly loop: boolean;
    }
  | {
      readonly kind: 'video-state';
      readonly id: number;
      readonly playing: boolean;
      readonly loop: boolean;
    }
  | { readonly kind: 'video-release' | 'video-ack'; readonly id: number }
  | { readonly kind: 'video-resume' };

export type VideoFrameNotice =
  | {
      readonly kind: 'video-frame';
      readonly id: number;
      readonly frame: VideoFrame | ImageBitmap;
      readonly timestamp: number;
    }
  | {
      readonly kind: 'video-status';
      readonly id: number;
      readonly error: VideoFrameBridgeError | null;
    };

export interface VideoFramePort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  start?(): void;
  close(): void;
}

const ERROR_TEXT: Record<VideoFrameBridgeErrorCode, { expected: string; hint: string }> = {
  'video-autoplay-blocked': {
    expected: 'the page may start muted inline playback',
    hint: 'the browser refused play(); the page retries on the next pointer or key gesture, or call provider.resume() from one',
  },
  'video-load-failed': {
    expected: 'a reachable, decodable video URL that allows CORS reads',
    hint: 'check the clip URL, its container/codec support and its Access-Control-Allow-Origin header',
  },
  'video-frame-unsupported': {
    expected:
      'WebCodecs VideoFrame (or createImageBitmap) on the page and VideoFrame in the Engine Worker',
    hint: 'use a Chromium, Firefox 130+ or Safari 16.4+ browser, or run the Engine realm locally with installDomVideoSourceProvider',
  },
  'video-frame-capture-failed': {
    expected: 'the decoded frame can be wrapped for transfer',
    hint: 'a cross-origin clip without CORS cannot be read; serve it with Access-Control-Allow-Origin',
  },
};

export const videoFrameBridgeError = (
  code: VideoFrameBridgeErrorCode,
  detail: VideoFrameBridgeError['detail'] = {},
): VideoFrameBridgeError => ({ code, ...ERROR_TEXT[code], detail });

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
const hasPlayState = (v: Record<string, unknown>) =>
  typeof v.playing === 'boolean' && typeof v.loop === 'boolean';

export function isVideoFrameRequest(v: unknown): v is VideoFrameRequest {
  if (!isRecord(v)) return false;
  if (v.kind === 'video-resume') return true;
  if (!isId(v.id)) return false;
  if (v.kind === 'video-open') return typeof v.url === 'string' && hasPlayState(v);
  if (v.kind === 'video-state') return hasPlayState(v);
  return v.kind === 'video-release' || v.kind === 'video-ack';
}

export function isVideoFrameNotice(v: unknown): v is VideoFrameNotice {
  if (!isRecord(v) || !isId(v.id)) return false;
  if (v.kind === 'video-frame')
    return (
      isRecord(v.frame) &&
      typeof (v.frame as { close?: unknown }).close === 'function' &&
      typeof v.timestamp === 'number'
    );
  return (
    v.kind === 'video-status' &&
    (v.error === null || (isRecord(v.error) && typeof v.error.code === 'string'))
  );
}

export function closeFrameSource(source: VideoFrame | ImageBitmap): void {
  try {
    source.close();
  } catch {}
}

export function isBrowserResolvableVideoUrl(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    !value ||
    value !== value.trim() ||
    /\s/u.test(value) ||
    value.startsWith('//') ||
    [...value].some((ch) => {
      const c = ch.charCodeAt(0);
      return c <= 0x1f || c === 0x7f;
    })
  )
    return false;
  try {
    const { protocol } = new URL(value, 'https://forgeax.invalid/');
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

export const videoContribution: AssetDecoderContribution<VideoAsset, 'video'> = {
  kind: { kind: 'video' } as AssetKind<VideoAsset, 'video'>,
  consumer: 'VideoSourceProvider',
  decoder: {
    async decode({ envelope, artifacts }) {
      const payload = envelope.payload as unknown;
      const invalid = (reason: string) =>
        err({
          code: 'asset-package-invalid' as const,
          expected: 'a browser-resolvable video URL descriptor or one streamed video artifact',
          hint: 'publish an http(s) video URL, or import an .mp4/.webm source so the Pack streams it',
          detail: { guid: envelope.guid, reason },
        });
      if (!isRecord(payload)) return invalid('video owner validation failed');
      if (payload.kind !== undefined && payload.kind !== 'video')
        return invalid('video owner validation failed');
      const source = envelope.artifacts.source;
      if (payload.url === undefined && source !== undefined) {
        if (source.delivery !== 'stream' || !source.mediaType.startsWith('video/'))
          return invalid('the video source artifact must be a streamed video/* body');
        const url = artifacts.locate?.(source);
        return isBrowserResolvableVideoUrl(url)
          ? ok({ kind: 'video', url })
          : invalid('the host artifact reader cannot locate the streamed video source');
      }
      return isBrowserResolvableVideoUrl(payload.url)
        ? ok({ kind: 'video', url: payload.url })
        : invalid('video owner validation failed');
    },
  },
};

export interface VideoCapabilityDevice {
  readonly caps: Pick<RhiCaps, 'externalTexture'>;
}

export function probeVideoHighPerfUpload(device: VideoCapabilityDevice | undefined): boolean {
  return device?.caps.externalTexture === true;
}

export const VideoPlayer = defineComponent('VideoPlayer', {
  clip: { type: 'asset<video>' },
  playing: { type: 'bool', default: false },
  loop: { type: 'bool', default: false },
  currentTime: { type: 'f32', default: 0, transient: true },
});

export const VIDEO_SOURCE_PROVIDER_KEY = defineResource<VideoSourceProvider>('VideoSourceProvider');

export function createManagedVideoElement(
  doc: Pick<Document, 'createElement'>,
  url: string,
  options: {
    readonly muted?: boolean;
    readonly crossOrigin?: '' | 'anonymous' | 'use-credentials';
  },
  loop?: boolean,
): HTMLVideoElement {
  const video = doc.createElement('video');
  const muted = options.muted ?? true;
  video.muted = muted;
  video.defaultMuted = muted;
  video.playsInline = true;
  video.preload = 'auto';
  if (loop !== undefined) video.loop = loop;
  video.crossOrigin = options.crossOrigin ?? 'anonymous';
  video.src = url;
  return video;
}

export function stopManagedVideoElement(video: HTMLVideoElement): void {
  video.pause();
  video.removeAttribute('src');
  video.load();
}

/** Host owns decoding and lifetime. Renderer samples the current source without closing it. */
export interface VideoSourceProvider {
  getSource(
    entity: EntityHandle,
    clipHandle: AssetHandle<'video'>,
  ): HTMLVideoElement | VideoFrame | undefined;
}

/** A video element can have dimensions before a decoded frame is available. */
export function videoSourceExtent(
  source: HTMLVideoElement | VideoFrame,
): { width: number; height: number } | undefined {
  const width = 'videoWidth' in source ? source.videoWidth : source.displayWidth;
  const height = 'videoHeight' in source ? source.videoHeight : source.displayHeight;
  if (width <= 0 || height <= 0 || ('readyState' in source && source.readyState < 2))
    return undefined;
  return { width, height };
}

export interface VideoDomUnavailableError {
  readonly code: 'video-dom-unavailable';
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly realm: 'worker' | 'non-browser' };
}

export interface DomVideoSourceProvider extends VideoSourceProvider {
  element(entity: EntityHandle, clip: AssetHandle<'video'>): HTMLVideoElement | undefined;
  release(entity: EntityHandle): void;
  dispose(): void;
}

export interface DomVideoSourceOptions {
  readonly document?: Pick<Document, 'createElement'>;
  readonly muted?: boolean;
  readonly crossOrigin?: '' | 'anonymous' | 'use-credentials';
}

export function installDomVideoSourceProvider(
  world: World,
  options: DomVideoSourceOptions = {},
): Result<DomVideoSourceProvider, VideoDomUnavailableError> {
  const doc =
    options.document ??
    (typeof document === 'undefined' ? undefined : (document as Pick<Document, 'createElement'>));
  if (doc === undefined) {
    const worker =
      typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined';
    return err({
      code: 'video-dom-unavailable',
      expected: 'a browser window realm that can create HTMLVideoElement',
      hint: worker
        ? "the Engine Worker has no DOM: run the Engine realm locally (FORGEAX_EXECUTION_WORKERS='{\"engine\":false}') or let App's startEngineWorker bridge page video frames (installWorkerVideoSourceProvider)"
        : 'pass options.document, or install the provider from browser code',
      detail: { realm: worker ? 'worker' : 'non-browser' },
    });
  }
  const elements = new Map<EntityHandle, Map<AssetHandle<'video'>, HTMLVideoElement>>();
  const provider: DomVideoSourceProvider = {
    getSource(entity, clip) {
      let rows = elements.get(entity);
      let video = rows?.get(clip);
      if (video === undefined) {
        const asset = world.assets?.read<'video', VideoAsset>(clip);
        if (
          asset === undefined ||
          !asset.ok ||
          asset.value.kind !== 'video' ||
          typeof asset.value.url !== 'string'
        )
          return undefined;
        video = createManagedVideoElement(doc, asset.value.url, options);
        video.load();
        if (!rows) {
          rows = new Map();
          elements.set(entity, rows);
        }
        rows.set(clip, video);
      }
      const player = world.hasComponent(entity, VideoPlayer)
        ? world.get(entity, VideoPlayer).unwrap()
        : undefined;
      const playing = player?.playing ?? true;
      video.loop = player?.loop ?? true;
      if (playing && video.paused) void video.play().catch(() => undefined);
      else if (!playing && !video.paused) video.pause();
      return video;
    },
    element: (entity, clip) => elements.get(entity)?.get(clip),
    release(entity) {
      for (const video of elements.get(entity)?.values() ?? []) stopManagedVideoElement(video);
      elements.delete(entity);
    },
    dispose() {
      for (const rows of elements.values())
        for (const video of rows.values()) stopManagedVideoElement(video);
      elements.clear();
      if (
        world.hasResource(VIDEO_SOURCE_PROVIDER_KEY) &&
        world.getResource(VIDEO_SOURCE_PROVIDER_KEY) === provider
      )
        world.removeResource(VIDEO_SOURCE_PROVIDER_KEY);
    },
  };
  world.insertResource(VIDEO_SOURCE_PROVIDER_KEY, provider);
  return ok(provider);
}
