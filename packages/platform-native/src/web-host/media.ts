// VFS-backed fetch, XMLHttpRequest shim, NativeImageBitmap, and RGBA resampling for Native Web Hosts.
import type { Result } from '@forgeax/engine-types';
import type { NativeHostSpi, NativeVfsByteRange } from '../spi.js';
import {
  createVfsOkResponse,
  createVfsRangeResponse,
  createVfsStrongEtag,
  decodeBase64ToBytes,
} from './utils.js';

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export type RgbaImageDecoder = (
  bytes: Uint8Array,
) => Result<DecodedRgbaImage, Error> | Promise<Result<DecodedRgbaImage, Error>>;

export class NativeImageBitmap {
  readonly width: number;
  readonly height: number;
  data: Uint8Array;

  constructor(width: number, height: number, data: Uint8Array) {
    this.width = width;
    this.height = height;
    this.data = data;
  }

  close(): void {
    this.data = new Uint8Array(0);
  }
}

function downsampleRgbaBox(
  src: Uint8Array,
  sw: number,
  dw: number,
  dh: number,
  rx: number,
  ry: number,
): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  const area = rx * ry;
  for (let y = 0; y < dh; y++) {
    const sy0 = y * ry;
    const dstRow = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const sx0 = x * rx;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let ky = 0; ky < ry; ky++) {
        let idx = ((sy0 + ky) * sw + sx0) * 4;
        for (let kx = 0; kx < rx; kx++, idx += 4) {
          r += src[idx] ?? 0;
          g += src[idx + 1] ?? 0;
          b += src[idx + 2] ?? 0;
          a += src[idx + 3] ?? 0;
        }
      }
      const di = dstRow + x * 4;
      out[di] = Math.round(r / area);
      out[di + 1] = Math.round(g / area);
      out[di + 2] = Math.round(b / area);
      out[di + 3] = Math.round(a / area);
    }
  }
  return out;
}

function resampleRgbaBilinear(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array {
  const out = new Uint8Array(dw * dh * 4);
  const scaleX = sw / dw;
  const scaleY = sh / dh;
  for (let y = 0; y < dh; y++) {
    const fy = Math.min(sh - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const ty = fy - y0;
    const dstRow = y * dw * 4;
    for (let x = 0; x < dw; x++) {
      const fx = Math.min(sw - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(sw - 1, x0 + 1);
      const tx = fx - x0;
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;
      const di = dstRow + x * 4;
      for (let c = 0; c < 4; c++) {
        out[di + c] = Math.round(
          (src[i00 + c] ?? 0) * w00 +
            (src[i10 + c] ?? 0) * w10 +
            (src[i01 + c] ?? 0) * w01 +
            (src[i11 + c] ?? 0) * w11,
        );
      }
    }
  }
  return out;
}

export function resizeRgbaBitmap(
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array {
  if (sw === dw && sh === dh) return src;
  if (sw % dw === 0 && sh % dh === 0) {
    return downsampleRgbaBox(src, sw, dw, dh, sw / dw, sh / dh);
  }
  return resampleRgbaBilinear(src, sw, sh, dw, dh);
}

interface ImageBitmapResizeOptions {
  readonly resizeWidth?: number;
  readonly resizeHeight?: number;
}

async function decodeImageBitmapSource(
  source: unknown,
  decodeRgba: RgbaImageDecoder,
): Promise<DecodedRgbaImage> {
  if (source instanceof Uint8Array || source instanceof ArrayBuffer) {
    const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
    const decoded = await decodeRgba(bytes);
    if (!decoded.ok) throw decoded.error;
    return decoded.value;
  }
  if (
    source &&
    typeof (source as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer === 'function'
  ) {
    const bytes = new Uint8Array(
      await (source as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer(),
    );
    const decoded = await decodeRgba(bytes);
    if (!decoded.ok) throw decoded.error;
    return decoded.value;
  }
  if (
    source &&
    typeof (source as { data?: Uint8Array | Uint8ClampedArray; width?: number; height?: number })
      .data !== 'undefined'
  ) {
    const rec = source as { width: number; height: number; data: Uint8Array | Uint8ClampedArray };
    const data =
      rec.data instanceof Uint8Array
        ? rec.data
        : new Uint8Array(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength);
    return { width: rec.width, height: rec.height, data };
  }
  if (
    source &&
    typeof (source as { getContext?: (kind: string) => unknown }).getContext === 'function'
  ) {
    const cv = source as {
      getContext: (kind: string) => {
        getImageData?: (
          x: number,
          y: number,
          w: number,
          h: number,
        ) => { data: Uint8Array | Uint8ClampedArray };
      } | null;
      width: number;
      height: number;
    };
    const cw = Math.max(1, Math.floor(Number(cv.width) || 1));
    const ch = Math.max(1, Math.floor(Number(cv.height) || 1));
    const img = cv.getContext('2d')?.getImageData?.(0, 0, cw, ch);
    if (!img) throw new Error('createImageBitmap: failed to read 2d canvas pixels');
    const data =
      img.data instanceof Uint8Array
        ? img.data
        : new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    return { width: cw, height: ch, data };
  }
  throw new Error('createImageBitmap: unsupported source');
}

export function createNativeImageBitmapFactory(decodeRgba: RgbaImageDecoder) {
  return async function nativeCreateImageBitmap(
    source: unknown,
    ...rest: unknown[]
  ): Promise<NativeImageBitmap> {
    const lastArg = rest.length > 0 ? rest[rest.length - 1] : undefined;
    const opts =
      typeof lastArg === 'object' && lastArg !== null
        ? (lastArg as ImageBitmapResizeOptions)
        : undefined;
    const decoded = await decodeImageBitmapSource(source, decodeRgba);
    let bw = decoded.width;
    let bh = decoded.height;
    let data = decoded.data;
    const reqW =
      typeof opts?.resizeWidth === 'number' && opts.resizeWidth > 0
        ? Math.floor(opts.resizeWidth)
        : 0;
    const reqH =
      typeof opts?.resizeHeight === 'number' && opts.resizeHeight > 0
        ? Math.floor(opts.resizeHeight)
        : 0;
    if ((reqW > 0 || reqH > 0) && bw > 0 && bh > 0) {
      const targetW = reqW > 0 ? reqW : Math.max(1, Math.round(bw * (reqH / bh)));
      const targetH = reqH > 0 ? reqH : Math.max(1, Math.round(bh * (reqW / bw)));
      if (targetW !== bw || targetH !== bh) {
        data = resizeRgbaBitmap(data, bw, bh, targetW, targetH);
        bw = targetW;
        bh = targetH;
      }
    }
    return new NativeImageBitmap(bw, bh, data);
  };
}

export interface NormalizeBundledFileUrlOptions {
  readonly origin: string;
  readonly bundlePathMarkers?: readonly string[];
  readonly rewriteFileUrl?: (strippedPath: string, origin: string) => string | null;
}

const DEFAULT_BUNDLE_MARKERS = ['dist-v8-native-mobile', 'dist-v8-native', 'bundle'] as const;

export function normalizeBundledFileUrl(
  url: string,
  options: NormalizeBundledFileUrlOptions,
): string {
  if (!url.startsWith('file://')) return url;
  const stripped = url.replace(/^file:\/\//, '').replaceAll('\\', '/');
  const markers = options.bundlePathMarkers ?? DEFAULT_BUNDLE_MARKERS;
  for (const marker of markers) {
    const needle = `/${marker}/`;
    const idx = stripped.indexOf(needle);
    if (idx >= 0) {
      return new URL(`/${stripped.slice(idx + needle.length)}`, options.origin).href;
    }
  }
  const rewritten = options.rewriteFileUrl?.(stripped, options.origin);
  if (rewritten) return rewritten;
  return url;
}

export interface CreateNativeVfsFetchOptions {
  readonly spi: Pick<
    NativeHostSpi,
    'assetExists' | 'readAsset' | 'readAssetCandidatesAsync' | 'httpRequest'
  >;
  readonly origin: string;
  readonly bundlePathMarkers?: readonly string[];
  readonly assetPrefixes?: readonly string[];
  readonly rewriteFileUrl?: (strippedPath: string, origin: string) => string | null;
  readonly resolveUiBundlePath?: (url: string) => string | null;
}

const DEFAULT_VFS_ASSET_PREFIXES = ['', 'bundle', 'assets'] as const;
const ASSETS_DIR_PREFIX = 'assets/';

function readHeaderCaseInsensitive(headers: RequestInit['headers'], name: string): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? (headers as Headers).get(target);
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (pair && String(pair[0]).toLowerCase() === target) return String(pair[1]);
    }
    return null;
  }
  for (const [k, v] of Object.entries(headers as Record<string, string>)) {
    if (k.toLowerCase() === target) return String(v);
  }
  return null;
}

function parseHttpByteRange(init?: RequestInit): NativeVfsByteRange | null {
  const raw = readHeaderCaseInsensitive(init?.headers, 'range');
  if (!raw) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(raw.trim());
  if (!m) return null;
  const sStr = m[1] ?? '';
  const eStr = m[2] ?? '';
  if (!sStr && !eStr) return null;
  if (!sStr) {
    const suffix = Number.parseInt(eStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    return { start: -suffix, end: -1 };
  }
  const start = Number.parseInt(sStr, 10);
  if (!Number.isFinite(start) || start < 0) return null;
  if (!eStr) return { start, end: -1 };
  const end = Number.parseInt(eStr, 10);
  if (!Number.isFinite(end) || end < start) return null;
  return { start, end };
}

function expandVfsAssetCandidates(
  relPaths: readonly string[],
  prefixes: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (candidate: string) => {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  };
  const hasEmptyPrefix = prefixes.some((p) => p.replace(/\/+$/, '') === '');
  for (const relPath of relPaths) {
    const normalized = relPath.replace(/^(?:\.\/|\/)+/, '');
    if (!normalized || normalized.includes('\0') || normalized.includes('\\')) continue;
    let bad = false;
    for (const seg of normalized.split('/')) {
      if (seg === '..') {
        bad = true;
        break;
      }
    }
    if (bad) continue;
    for (const prefix of prefixes) {
      const cleanPrefix = prefix.replace(/\/+$/, '');
      pushUnique(cleanPrefix ? `${cleanPrefix}/${normalized}` : normalized);
    }
    if (normalized.startsWith(ASSETS_DIR_PREFIX) && normalized.length > ASSETS_DIR_PREFIX.length) {
      const stripped = normalized.slice(ASSETS_DIR_PREFIX.length);
      for (const prefix of prefixes) {
        const cleanPrefix = prefix.replace(/\/+$/, '');
        if (hasEmptyPrefix && cleanPrefix === 'assets') continue;
        pushUnique(cleanPrefix ? `${cleanPrefix}/${stripped}` : stripped);
      }
    }
  }
  return out;
}

function createSyncRangeOrOkResponse(
  urlStr: string,
  bytes: Uint8Array,
  range: NativeVfsByteRange | null,
  ifRange: string | null = null,
): Response {
  if (!range) return createVfsOkResponse(urlStr, bytes);
  const total = bytes.byteLength;
  if (ifRange && ifRange !== createVfsStrongEtag(urlStr, total)) {
    return createVfsOkResponse(urlStr, bytes);
  }
  if (total === 0) {
    return new Response(null, {
      status: 416,
      statusText: 'Range Not Satisfiable',
      headers: { 'content-range': 'bytes */0' },
    });
  }
  const last = total - 1;
  let start: number;
  let end: number;
  if (range.start < 0) {
    const suffix = Math.abs(range.start);
    start = Math.max(0, total - suffix);
    end = last;
  } else {
    start = range.start;
    if (start > last) {
      return new Response(null, {
        status: 416,
        statusText: 'Range Not Satisfiable',
        headers: { 'content-range': `bytes */${total}` },
      });
    }
    end = range.end < 0 ? last : Math.min(range.end, last);
    if (end < start) {
      return new Response(null, {
        status: 416,
        statusText: 'Range Not Satisfiable',
        headers: { 'content-range': `bytes */${total}` },
      });
    }
  }
  return createVfsRangeResponse(urlStr, bytes.subarray(start, end + 1), start, end, total);
}

/**
 * Resolves a relative VFS asset path across configured prefixes (`''`, `'bundle'`, `'assets'`),
 * falling back from `'assets/...'` to unprefixed paths when matching staged native bundles.
 */
export function resolveVfsAssetPath(
  spi: Pick<NativeHostSpi, 'assetExists'>,
  relPath: string,
  prefixes: readonly string[] = DEFAULT_VFS_ASSET_PREFIXES,
): string | null {
  const normalized = relPath.replace(/^(?:\.\/|\/)+/, '');
  if (!normalized || normalized.includes('\0') || normalized.includes('\\')) return null;
  for (const seg of normalized.split('/')) {
    if (seg === '..') return null;
  }
  for (const prefix of prefixes) {
    const cleanPrefix = prefix.replace(/\/+$/, '');
    const candidate = cleanPrefix ? `${cleanPrefix}/${normalized}` : normalized;
    if (spi.assetExists(candidate)) return candidate;
  }
  if (normalized.startsWith(ASSETS_DIR_PREFIX) && normalized.length > ASSETS_DIR_PREFIX.length) {
    const stripped = normalized.slice(ASSETS_DIR_PREFIX.length);
    const hasEmptyPrefix = prefixes.some((p) => p.replace(/\/+$/, '') === '');
    for (const prefix of prefixes) {
      const cleanPrefix = prefix.replace(/\/+$/, '');
      if (hasEmptyPrefix && cleanPrefix === 'assets') continue;
      const candidate = cleanPrefix ? `${cleanPrefix}/${stripped}` : stripped;
      if (spi.assetExists(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Reads a relative VFS asset trying each configured prefix (`''`, `'bundle'`, `'assets'`)
 * and, when the requested path starts with `'assets/'` (e.g. Vite/SW `/assets/...` URLs
 * against native root/bundle staging), falls back to the unprefixed path across the same prefixes.
 */
export function readVfsAssetWithFallback(
  spi: Pick<NativeHostSpi, 'assetExists' | 'readAsset'>,
  relPath: string,
  prefixes: readonly string[] = DEFAULT_VFS_ASSET_PREFIXES,
): Uint8Array | null {
  const resolved = resolveVfsAssetPath(spi, relPath, prefixes);
  return resolved ? spi.readAsset(resolved) : null;
}

function parseDataUrl(urlStr: string, encoder: TextEncoder): Response {
  const comma = urlStr.indexOf(',');
  const meta = urlStr.slice(5, comma);
  const body = urlStr.slice(comma + 1);
  const bytes = meta.includes(';base64')
    ? decodeBase64ToBytes(body)
    : encoder.encode(decodeURIComponent(body));
  return createVfsOkResponse(urlStr, bytes);
}

function extractFetchUrl(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return String((input as { url?: string })?.url ?? input);
}

async function fetchVfsCandidatesAsync(
  readAsync: NonNullable<NativeHostSpi['readAssetCandidatesAsync']>,
  urlStr: string,
  candidates: readonly string[],
  range: ReturnType<typeof parseHttpByteRange>,
  ifRange: string | null,
): Promise<Response | null> {
  if (candidates.length === 0) return null;
  const res = await readAsync(candidates, range);
  if (res.status === 206) {
    if (ifRange && ifRange !== createVfsStrongEtag(urlStr, res.totalLength)) {
      const fullRes = await readAsync(candidates, null);
      if (fullRes.status === 200) return createVfsOkResponse(urlStr, fullRes.bytes, true);
    }
    return createVfsRangeResponse(
      urlStr,
      res.bytes,
      res.rangeStart,
      res.rangeEnd,
      res.totalLength,
      true,
    );
  }
  if (res.status === 200) return createVfsOkResponse(urlStr, res.bytes, true);
  if (res.status === 416) {
    return new Response(null, {
      status: 416,
      statusText: 'Range Not Satisfiable',
      headers: { 'content-range': `bytes */${res.totalLength}` },
    });
  }
  return null;
}

async function fetchRemoteHttp(
  httpRequest: NonNullable<NativeHostSpi['httpRequest']>,
  urlStr: string,
  init: RequestInit | undefined,
  encoder: TextEncoder,
): Promise<Response> {
  const body =
    init?.body instanceof Uint8Array
      ? init.body
      : typeof init?.body === 'string'
        ? encoder.encode(init.body)
        : undefined;
  const resp = await httpRequest({
    url: urlStr,
    ...(init?.method ? { method: init.method } : {}),
    ...(body ? { body } : {}),
  });
  const copy = new Uint8Array(resp.body.byteLength);
  copy.set(resp.body);
  return new Response(copy, {
    status: resp.status,
    statusText: resp.statusText,
    headers: resp.headers,
  });
}

function collectVfsRelCandidates(
  urlStr: string,
  originHref: string,
  markers: readonly string[],
): string[] {
  const clean = (
    urlStr
      .replace(/^file:\/\//, '')
      .replace(originHref, '')
      .split(/[?#]/)[0] ?? ''
  ).replaceAll('\\', '/');
  const relCandidates: string[] = [];
  for (const marker of markers) {
    const idx = clean.indexOf(`/${marker}/`);
    if (idx >= 0) {
      const tail = clean.slice(idx + marker.length + 2);
      relCandidates.push(`bundle/${tail}`, tail);
    }
  }
  relCandidates.push(clean.replace(/^\/+/, ''));
  return relCandidates;
}

export function createNativeVfsFetch(options: CreateNativeVfsFetchOptions) {
  const encoder = new TextEncoder();
  const originHref = new URL(options.origin).origin;
  const prefixes = options.assetPrefixes ?? DEFAULT_VFS_ASSET_PREFIXES;
  const markers = options.bundlePathMarkers ?? DEFAULT_BUNDLE_MARKERS;

  return async function nativeFetch(input: unknown, init?: RequestInit): Promise<Response> {
    const urlStr = normalizeBundledFileUrl(extractFetchUrl(input), {
      origin: options.origin,
      bundlePathMarkers: markers,
      ...(options.rewriteFileUrl ? { rewriteFileUrl: options.rewriteFileUrl } : {}),
    });

    if (urlStr.startsWith('blob:')) {
      const resolveBlob = (URL as unknown as { _resolveBlob?: (u: string) => Blob | undefined })
        ._resolveBlob;
      const blob = resolveBlob?.(urlStr);
      if (blob) return new Response(await blob.bytes(), { status: 200, statusText: 'OK' });
    }
    if (urlStr.startsWith('data:')) {
      return parseDataUrl(urlStr, encoder);
    }

    const range = parseHttpByteRange(init);
    const ifRange = readHeaderCaseInsensitive(init?.headers, 'if-range')?.trim() ?? null;

    const bundledUiPath = options.resolveUiBundlePath?.(urlStr);
    if (bundledUiPath) {
      const uiResp = options.spi.readAssetCandidatesAsync
        ? await fetchVfsCandidatesAsync(
            options.spi.readAssetCandidatesAsync,
            urlStr,
            expandVfsAssetCandidates([bundledUiPath], prefixes),
            range,
            ifRange,
          )
        : (() => {
            const bytes = readVfsAssetWithFallback(options.spi, bundledUiPath, prefixes);
            return bytes ? createSyncRangeOrOkResponse(urlStr, bytes, range, ifRange) : null;
          })();
      if (uiResp) return uiResp;
    }

    if (/^https?:\/\//i.test(urlStr) && !urlStr.startsWith(originHref) && options.spi.httpRequest) {
      return fetchRemoteHttp(options.spi.httpRequest, urlStr, init, encoder);
    }

    const relCandidates = collectVfsRelCandidates(urlStr, originHref, markers);
    if (options.spi.readAssetCandidatesAsync) {
      const resp = await fetchVfsCandidatesAsync(
        options.spi.readAssetCandidatesAsync,
        urlStr,
        expandVfsAssetCandidates(relCandidates, prefixes),
        range,
        ifRange,
      );
      return resp ?? new Response(null, { status: 404, statusText: 'Not Found' });
    }

    for (const rel of relCandidates) {
      const hit = readVfsAssetWithFallback(options.spi, rel, prefixes);
      if (hit) return createSyncRangeOrOkResponse(urlStr, hit, range, ifRange);
    }
    return new Response(null, { status: 404, statusText: 'Not Found' });
  };
}

export interface NativeXmlHttpRequestInstance extends EventTarget {
  readyState: number;
  status: number;
  statusText: string;
  responseType: '' | 'text' | 'arraybuffer' | 'json' | 'blob';
  response: unknown;
  responseText: string;
  responseURL: string;
  onload: ((ev: Event) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onreadystatechange: ((ev: Event) => void) | null;
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  getResponseHeader(name: string): string | null;
  abort(): void;
  send(body?: BodyInit | null): void;
}

export interface NativeXmlHttpRequestConstructor {
  readonly UNSENT: number;
  readonly OPENED: number;
  readonly HEADERS_RECEIVED: number;
  readonly LOADING: number;
  readonly DONE: number;
  new (): NativeXmlHttpRequestInstance;
}

export function createNativeXmlHttpRequestClass(
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>,
): NativeXmlHttpRequestConstructor {
  return class NativeXMLHttpRequest extends EventTarget {
    static readonly UNSENT = 0;
    static readonly OPENED = 1;
    static readonly HEADERS_RECEIVED = 2;
    static readonly LOADING = 3;
    static readonly DONE = 4;

    readyState = 0;
    status = 0;
    statusText = '';
    responseType: '' | 'text' | 'arraybuffer' | 'json' | 'blob' = '';
    response: unknown = '';
    responseText = '';
    responseURL = '';
    onload: ((ev: Event) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    onreadystatechange: ((ev: Event) => void) | null = null;

    private method = 'GET';
    private url = '';
    private readonly requestHeaders = new Map<string, string>();
    private responseHeaders = new Headers();
    private aborted = false;

    open(method: string, url: string): void {
      this.method = String(method || 'GET');
      this.url = String(url);
      this.aborted = false;
      this.readyState = 1;
      this.emitState();
    }

    setRequestHeader(name: string, value: string): void {
      this.requestHeaders.set(String(name), String(value));
    }

    getResponseHeader(name: string): string | null {
      return this.responseHeaders.get(name);
    }

    abort(): void {
      this.aborted = true;
    }

    send(body?: BodyInit | null): void {
      const headers: Record<string, string> = {};
      for (const [k, v] of this.requestHeaders) headers[k] = v;
      void fetchFn(this.url, {
        method: this.method,
        headers,
        ...(body !== undefined && body !== null ? { body } : {}),
      })
        .then(async (res) => {
          if (this.aborted) return;
          this.status = res.status;
          this.statusText = res.statusText;
          this.responseURL = this.url;
          this.responseHeaders = res.headers;
          this.readyState = 2;
          this.emitState();
          await this.populateBody(res);
          this.readyState = 4;
          this.emitState();
          const loadEv = new Event('load');
          this.onload?.(loadEv);
          this.dispatchEvent(loadEv);
        })
        .catch(() => {
          if (this.aborted) return;
          this.readyState = 4;
          this.emitState();
          const errEv = new Event('error');
          this.onerror?.(errEv);
          this.dispatchEvent(errEv);
        });
    }

    private async populateBody(res: Response): Promise<void> {
      if (this.responseType === 'arraybuffer') {
        this.response = await res.arrayBuffer();
      } else if (this.responseType === 'blob') {
        this.response = new Blob([await res.arrayBuffer()]);
      } else if (this.responseType === 'json') {
        const text = await res.text();
        this.responseText = text;
        this.response = text ? JSON.parse(text) : null;
      } else {
        const text = await res.text();
        this.responseText = text;
        this.response = text;
      }
    }

    private emitState(): void {
      const ev = new Event('readystatechange');
      this.onreadystatechange?.(ev);
      this.dispatchEvent(ev);
    }
  };
}
