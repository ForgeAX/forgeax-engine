// Shared zero-node utility helpers for Native Web Host runtimes.

const MIME_BY_EXT = new Map<string, string>([
  ['.json', 'application/json; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.svg', 'image/svg+xml'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.txt', 'text/plain; charset=utf-8'],
]);

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function parseNativeCliArg(args: readonly string[], name: string, fallback: string): string {
  const eqPrefix = `--${name}=`;
  const exactFlag = `--${name}`;
  for (let i = 0; i < args.length; i++) {
    const token = args[i] ?? '';
    if (token.startsWith(eqPrefix)) return token.slice(eqPrefix.length);
    if (token === exactFlag && i + 1 < args.length) {
      const next = args[i + 1] ?? '';
      if (!next.startsWith('--')) return next;
    }
  }
  return fallback;
}

export function hasNativeCliFlag(args: readonly string[], name: string): boolean {
  const eqPrefix = `--${name}=`;
  const exactFlag = `--${name}`;
  for (const token of args) {
    if (token === exactFlag) return true;
    if (token.startsWith(eqPrefix)) {
      const val = token.slice(eqPrefix.length).toLowerCase();
      return val === '1' || val === 'true' || val === 'yes';
    }
  }
  return false;
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
  if (typeof globalThis.atob === 'function') {
    const bin = globalThis.atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const clean = b64.replace(/[\s=]+/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let offset = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_CHARS.indexOf(clean[i] ?? 'A');
    const c1 = BASE64_CHARS.indexOf(clean[i + 1] ?? 'A');
    const c2 = i + 2 < clean.length ? BASE64_CHARS.indexOf(clean[i + 2] ?? 'A') : -1;
    const c3 = i + 3 < clean.length ? BASE64_CHARS.indexOf(clean[i + 3] ?? 'A') : -1;
    out[offset++] = (c0 << 2) | (c1 >> 4);
    if (c2 >= 0) out[offset++] = ((c1 & 0x0f) << 4) | (c2 >> 2);
    if (c3 >= 0) out[offset++] = ((c2 & 0x03) << 6) | c3;
  }
  return out.subarray(0, offset);
}

export function sanitizeCssForBlitz(css: string): string {
  return css
    .replace(/container-type\s*:[^;{}]+;?/gi, '')
    .replace(/(-?(?:\d+\.?\d*|\.\d+))cqw\b/gi, '$1vw')
    .replace(/(-?(?:\d+\.?\d*|\.\d+))cqh\b/gi, '$1vh')
    .replace(/(-?(?:\d+\.?\d*|\.\d+))cqmin\b/gi, '$1vmin')
    .replace(/(-?(?:\d+\.?\d*|\.\d+))cqmax\b/gi, '$1vmax')
    .replace(/(-?(?:\d+\.?\d*|\.\d+))[dsl]vw\b/gi, '$1vw')
    .replace(/(-?(?:\d+\.?\d*|\.\d+))[dsl]vh\b/gi, '$1vh')
    .replace(/(-?(?:\d+\.?\d*|\.\d+))[dsl]vmin\b/gi, '$1vmin')
    .replace(/(-?(?:\d+\.?\d*|\.\d+))[dsl]vmax\b/gi, '$1vmax');
}

export function guessMimeType(url: string): string {
  const clean = (url.split(/[?#]/)[0] ?? '').toLowerCase();
  const dot = clean.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return MIME_BY_EXT.get(clean.slice(dot)) ?? 'application/octet-stream';
}

function toOwnedResponsePayload(bytes: Uint8Array, owned: boolean): Uint8Array<ArrayBuffer> {
  if (
    owned &&
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function createVfsStrongEtag(url: string, totalLength: number): string {
  const clean = (url.split(/[?#]/)[0] ?? '').replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*/, '');
  const normalized = clean.replace(/^\/+/, '');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  const hex = `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
  return `"vfs-${hex}-${totalLength}"`;
}

export function createVfsOkResponse(url: string, bytes: Uint8Array, owned = false): Response {
  const payload = toOwnedResponsePayload(bytes, owned);
  return new Response(payload, {
    status: 200,
    statusText: 'OK',
    headers: {
      'content-type': guessMimeType(url),
      'accept-ranges': 'bytes',
      'content-length': String(payload.byteLength),
      etag: createVfsStrongEtag(url, payload.byteLength),
    },
  });
}

export function createVfsRangeResponse(
  url: string,
  bytes: Uint8Array,
  rangeStart: number,
  rangeEnd: number,
  totalLength: number,
  owned = false,
): Response {
  const payload = toOwnedResponsePayload(bytes, owned);
  return new Response(payload, {
    status: 206,
    statusText: 'Partial Content',
    headers: {
      'content-type': guessMimeType(url),
      'accept-ranges': 'bytes',
      'content-length': String(payload.byteLength),
      'content-range': `bytes ${rangeStart}-${rangeEnd}/${totalLength}`,
      etag: createVfsStrongEtag(url, totalLength),
    },
  });
}
