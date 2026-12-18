import type { UiResources, UiWasmHost } from '@forgeax/engine-ui-blitz';
import dejavuMonoUrl from '../../../../forgeax-engine-assets/dejavu-fonts/DejaVuSansMono.ttf?url';
import antonioBoldUrl from '../../../../forgeax-engine-assets/learn-opengl/fonts/Antonio-Bold.ttf?url';
import antonioLightUrl from '../../../../forgeax-engine-assets/learn-opengl/fonts/Antonio-Light.ttf?url';
import antonioRegularUrl from '../../../../forgeax-engine-assets/learn-opengl/fonts/Antonio-Regular.ttf?url';
import wasmUrl from '../../../../packages/ui-blitz/pkg/ui_blitz_bg.wasm?url';
import dejavuSansUrl from '../../../../third_party/blitz/packages/blitz-dom/tests/fonts/dejavu-sans-ascii.ttf?url';

const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const idx = (c ^ (bytes[i] ?? 0)) & 0xff;
    c = (CRC_TABLE[idx] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + (bytes[i] ?? 0)) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function writeU32Be(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32Be(out, 0, data.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  writeU32Be(out, 8 + data.length, crc);
  return out;
}

function zlibStore(raw: Uint8Array): Uint8Array {
  const blockMax = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.length / blockMax));
  const out = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let dst = 2;
  let src = 0;
  for (let b = 0; b < blockCount; b += 1) {
    const len = Math.min(blockMax, raw.length - src);
    const isFinal = b === blockCount - 1 ? 1 : 0;
    out[dst] = isFinal;
    out[dst + 1] = len & 0xff;
    out[dst + 2] = (len >>> 8) & 0xff;
    const nlen = ~len & 0xffff;
    out[dst + 3] = nlen & 0xff;
    out[dst + 4] = (nlen >>> 8) & 0xff;
    dst += 5;
    out.set(raw.subarray(src, src + len), dst);
    dst += len;
    src += len;
  }
  writeU32Be(out, dst, adler32(raw));
  return out;
}

export function createSyntheticPng(
  width: number,
  height: number,
  fill: (x: number, y: number) => readonly [number, number, number, number],
): Uint8Array {
  const stride = 1 + width * 4;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = fill(x, y);
      const px = rowStart + 1 + x * 4;
      raw[px] = r & 0xff;
      raw[px + 1] = g & 0xff;
      raw[px + 2] = b & 0xff;
      raw[px + 3] = a & 0xff;
    }
  }

  const ihdr = new Uint8Array(13);
  writeU32Be(ihdr, 0, width);
  writeU32Be(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const c1 = makePngChunk('IHDR', ihdr);
  const c2 = makePngChunk('IDAT', zlibStore(raw));
  const c3 = makePngChunk('IEND', new Uint8Array(0));
  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length);
  png.set(sig, 0);
  png.set(c1, sig.length);
  png.set(c2, sig.length + c1.length);
  png.set(c3, sig.length + c1.length + c2.length);
  return png;
}

export function createBadgePng(seed: number, width = 32, height = width): Uint8Array {
  const hueR = ((seed * 67 + 90) % 220) + 35;
  const hueG = ((seed * 131 + 70) % 210) + 40;
  const hueB = ((seed * 197 + 120) % 215) + 40;
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.min(width, height) * 0.28;

  return createSyntheticPng(width, height, (x, y) => {
    if (x < 3 || y < 3 || x >= width - 3 || y >= height - 3) {
      return [250, 204, 21, 255];
    }
    if (x < 10 && y < 10) return [244, 63, 94, 255];
    if (x >= width - 10 && y >= height - 10) return [34, 197, 94, 255];
    const dist = Math.hypot(x - cx, y - cy);
    if (dist <= radius) {
      return [248, 250, 252, 255];
    }
    const band = ((x + y) & 8) === 0;
    return band ? [hueR, hueG, hueB, 255] : [hueR >> 1, hueG >> 1, hueB >> 1, 255];
  });
}

const PNG_BYTES_CACHE = new Map<string, Uint8Array>();
const PNG_DATA_URL_CACHE = new Map<string, string>();

export function getBenchPngBytesForUrl(url: string): Uint8Array {
  const cached = PNG_BYTES_CACHE.get(url);
  if (cached !== undefined) return cached;
  const seed = hashString(url);
  const isLandscape = url.includes('wide') || url.includes('crest') || url.includes('banner');
  const bytes = isLandscape ? createBadgePng(seed, 96, 54) : createBadgePng(seed, 36, 36);
  PNG_BYTES_CACHE.set(url, bytes);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function resolveBenchUrlToDataUrl(url: string): string | null {
  if (url.includes('fail-404') || url.includes('broken')) {
    return null;
  }
  const cached = PNG_DATA_URL_CACHE.get(url);
  if (cached !== undefined) return cached;
  const bytes = getBenchPngBytesForUrl(url);
  const dataUrl = `data:image/png;base64,${bytesToBase64(bytes)}`;
  PNG_DATA_URL_CACHE.set(url, dataUrl);
  return dataUrl;
}

export function rewriteBenchHtmlUrlsForBrowser(html: string, fontCss?: string): string {
  const withImages = html.replace(
    /https:\/\/blitz-bench\.local\/[a-zA-Z0-9._/-]+/g,
    (matchedUrl) => resolveBenchUrlToDataUrl(matchedUrl) ?? matchedUrl,
  );
  if (fontCss === undefined || fontCss.length === 0) return withImages;
  if (withImages.includes('</head>')) {
    return withImages.replace('</head>', `<style id="wb-shared-font">${fontCss}</style></head>`);
  }
  return `<style id="wb-shared-font">${fontCss}</style>${withImages}`;
}

export function createWasmHostFromBytes(wasmBytes: Uint8Array): UiWasmHost {
  const bytes = new Uint8Array(wasmBytes);
  return {
    readWasm: async () => bytes,
    instantiate: async (imports) => {
      const result = await WebAssembly.instantiate(bytes, imports as WebAssembly.Imports);
      return {
        instance: {
          exports: result.instance.exports as Record<string, unknown>,
        },
        module: result.module,
      };
    },
  };
}

export function createBenchResourceLoader(options?: {
  readonly delayMs?: number;
  readonly failPattern?: RegExp;
  readonly onRequest?: (url: string) => void;
}): UiResources {
  return {
    baseUrl: 'https://blitz-bench.local/',
    async read(url: string, signal: AbortSignal): Promise<Uint8Array> {
      options?.onRequest?.(url);
      if (options?.delayMs !== undefined && options.delayMs > 0) {
        await sleepAbortable(options.delayMs, signal);
      }
      signal.throwIfAborted();
      if (url.includes('fail-404') || url.includes('broken') || options?.failPattern?.test(url)) {
        throw new Error(`Simulated resource failure for ${url}`);
      }
      return getBenchPngBytesForUrl(url);
    },
  };
}

function hashString(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface BrowserBenchAssets {
  readonly wasm: UiWasmHost;
  readonly font: Uint8Array;
  readonly fontFamily: string;
  readonly extraFonts: ReadonlyArray<{
    readonly family: string;
    readonly bytes: Uint8Array;
    readonly weight: number;
  }>;
  readonly fontFaceCss: string;
}

const BROWSER_FONT_MANIFEST = [
  { family: 'DejaVu Sans', weight: 400, url: dejavuSansUrl },
  { family: 'DejaVu Sans Mono', weight: 400, url: dejavuMonoUrl },
  { family: 'Antonio', weight: 300, url: antonioLightUrl },
  { family: 'Antonio', weight: 400, url: antonioRegularUrl },
  { family: 'Antonio', weight: 700, url: antonioBoldUrl },
] as const;

let cachedBrowserAssets: Promise<BrowserBenchAssets> | null = null;

export function loadBrowserBenchAssets(): Promise<BrowserBenchAssets> {
  if (cachedBrowserAssets !== null) return cachedBrowserAssets;
  const loading = (async (): Promise<BrowserBenchAssets> => {
    const wasmResp = await fetch(wasmUrl);
    if (!wasmResp.ok) {
      throw new Error(`Failed to fetch ForgeAX UI WASM: HTTP ${wasmResp.status}`);
    }
    const fontResponses = await Promise.all(
      BROWSER_FONT_MANIFEST.map(async (entry) => {
        const resp = await fetch(entry.url);
        if (!resp.ok) return null;
        return {
          family: entry.family,
          weight: entry.weight,
          bytes: new Uint8Array(await resp.arrayBuffer()),
        };
      }),
    );
    const loadedFonts = fontResponses.filter((f): f is NonNullable<typeof f> => f !== null);
    const primary = loadedFonts[0];
    if (primary === undefined) {
      throw new Error('Failed to load primary DejaVu Sans benchmark font');
    }
    const wasmBuf = await wasmResp.arrayBuffer();
    const cssRules = [
      'html, body { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }',
      ...loadedFonts.map((f) => {
        const b64 = bytesToBase64(f.bytes);
        return `@font-face { font-family: '${f.family}'; src: url('data:font/ttf;base64,${b64}') format('truetype'); font-weight: ${f.weight}; font-style: normal; }`;
      }),
    ];
    return {
      wasm: createWasmHostFromBytes(new Uint8Array(wasmBuf)),
      font: primary.bytes,
      fontFamily: primary.family,
      extraFonts: loadedFonts.slice(1),
      fontFaceCss: cssRules.join('\n'),
    };
  })();
  cachedBrowserAssets = loading;
  return loading;
}
