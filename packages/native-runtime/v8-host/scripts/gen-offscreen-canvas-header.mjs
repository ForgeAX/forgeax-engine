#!/usr/bin/env node
// Generates `packages/native-runtime/v8-host/src/offscreen_canvas_bootstrap.generated.h`
// by bundling the single-authority Layer 1 FXC2 `CabiCanvas2D` (`packages/native-runtime/src/cabi-addon.ts`)
// and HTML5 Canvas2D facade (`packages/ui-blitz/src/canvas2d.ts` + `path2d.ts`).
// Every V8 Host Isolate (main + Worker Isolates) receives real Rust Canvas2D `OffscreenCanvas`,
// `Path2D`, `ImageData`, and `ImageBitmap` with zero duplicated FXC2 opcode tables.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const v8HostDir = resolve(here, '..');
const repoRoot = resolve(v8HostDir, '../../..');
const outHeader = join(v8HostDir, 'src', 'offscreen_canvas_bootstrap.generated.h');
const tmpDir = join(v8HostDir, '.tmp-offscreen-gen');
mkdirSync(tmpDir, { recursive: true });

const entryPath = join(tmpDir, 'entry.ts');
const bundlePath = join(tmpDir, 'bundle.js');

const entrySource = `
import { createCabiNativeAddon } from '${resolve(repoRoot, 'packages/native-runtime/src/cabi-addon.ts').replaceAll('\\', '/')}';
import { createNativeCanvas, NATIVE_CANVAS_HANDLE } from '${resolve(repoRoot, 'packages/ui-blitz/src/canvas2d.ts').replaceAll('\\', '/')}';
import { NativePath2D } from '${resolve(repoRoot, 'packages/ui-blitz/src/path2d.ts').replaceAll('\\', '/')}';

(() => {
  const g = globalThis as Record<string, unknown>;
  const host = g.__forgeaxNative as { canvas2dCreate?: unknown; canvas2dDispose?: (h: bigint) => void } | undefined;
  if (!host || typeof host.canvas2dCreate !== 'function') return;

  const define = (name: string, value: unknown) => {
    if (typeof g[name] === 'undefined') {
      Object.defineProperty(g, name, { value, configurable: true, writable: true });
    }
  };

  class HostImageData {
    readonly width: number;
    readonly height: number;
    readonly data: Uint8ClampedArray;
    constructor(widthOrData: number | Uint8ClampedArray, widthOrHeight: number, maybeHeight?: number) {
      if (widthOrData instanceof Uint8ClampedArray) {
        this.data = widthOrData;
        this.width = Math.max(1, Math.floor(widthOrHeight));
        this.height = maybeHeight !== undefined
          ? Math.max(1, Math.floor(maybeHeight))
          : Math.max(1, Math.floor(widthOrData.byteLength / (this.width * 4)));
      } else {
        this.width = Math.max(1, Math.floor(widthOrData));
        this.height = Math.max(1, Math.floor(widthOrHeight));
        this.data = new Uint8ClampedArray(this.width * this.height * 4);
      }
    }
  }
  define('ImageData', HostImageData);

  class HostImageBitmap {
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
  define('ImageBitmap', HostImageBitmap);
  define('Path2D', NativePath2D);

  let cachedAddon: ReturnType<typeof createCabiNativeAddon> | null = null;
  const getCanvasCtor = () => {
    if (!cachedAddon) cachedAddon = createCabiNativeAddon();
    return cachedAddon.NativeCanvas2D;
  };

  class HostOffscreenCanvas {
    private readonly _inner: ReturnType<typeof createNativeCanvas>;
    readonly style: Record<string, string> = {};

    constructor(width = 300, height = 150) {
      const w = Math.max(1, Math.floor(Number(width) || 1));
      const h = Math.max(1, Math.floor(Number(height) || 1));
      const Ctor = getCanvasCtor();
      // Native handle cleanup is owned solely by CabiCanvas2D's FinalizationRegistry
      // so retaining ctx or ctx.canvas cannot be invalidated when the outer wrapper is GC'd.
      this._inner = createNativeCanvas(Ctor as never, w, h);
    }

    get [NATIVE_CANVAS_HANDLE]() {
      return this._inner[NATIVE_CANVAS_HANDLE];
    }

    get width(): number {
      return this._inner.width;
    }

    set width(v: number) {
      this._inner.width = v;
    }

    get height(): number {
      return this._inner.height;
    }

    set height(v: number) {
      this._inner.height = v;
    }

    getContext(kind: string, _opts?: unknown) {
      return this._inner.getContext(kind);
    }

    transferToImageBitmap(): HostImageBitmap {
      const h = this._inner[NATIVE_CANVAS_HANDLE];
      const w = this.width;
      const ht = this.height;
      const raw = h.getImageData(0, 0, w, ht);
      const copy = new Uint8Array(raw.byteLength);
      copy.set(raw);
      return new HostImageBitmap(w, ht, copy);
    }

    async convertToBlob(options?: { type?: string }): Promise<Blob> {
      const h = this._inner[NATIVE_CANVAS_HANDLE];
      const dataUrl = h.encodePngDataUrl();
      const b64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : dataUrl;
      const bin = globalThis.atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return new globalThis.Blob([out], { type: options?.type || 'image/png' });
    }
  }

  define('OffscreenCanvas', HostOffscreenCanvas);
})();
`;

writeFileSync(entryPath, entrySource, 'utf8');
execFileSync(
  'npx',
  [
    'esbuild',
    entryPath,
    '--bundle',
    '--minify',
    '--format=iife',
    '--platform=neutral',
    '--main-fields=module,main',
    '--target=es2022',
    `--outfile=${bundlePath}`,
  ],
  { cwd: repoRoot, stdio: 'inherit' },
);

const jsBytes = Buffer.from(
  (await import('node:fs')).readFileSync(bundlePath, 'utf8').trim(),
  'utf8',
);
rmSync(tmpDir, { recursive: true, force: true });

// Emit as a hex byte array to avoid any MSVC/Clang string literal length limit (16 KB on MSVC).
const lines = [
  '// AUTO-GENERATED by packages/native-runtime/v8-host/scripts/gen-offscreen-canvas-header.mjs',
  '// Single-authority Rust Canvas2D OffscreenCanvas + Path2D + ImageData + ImageBitmap bootstrap',
  '// for main and Worker Isolates. Do not edit by hand.',
  '#pragma once',
  '#include <cstddef>',
  '#include <cstdint>',
  '',
  'namespace forgeax::v8host {',
  `inline constexpr size_t kOffscreenCanvasBootstrapJsLen = ${jsBytes.length};`,
  'inline constexpr uint8_t kOffscreenCanvasBootstrapJsBytes[] = {',
];

for (let i = 0; i < jsBytes.length; i += 24) {
  const slice = jsBytes.subarray(i, Math.min(i + 24, jsBytes.length));
  lines.push(`  ${Array.from(slice, (b) => `0x${b.toString(16).padStart(2, '0')}`).join(', ')},`);
}
lines.push('  0x00,');
lines.push('};');
lines.push('}  // namespace forgeax::v8host');
lines.push('');

writeFileSync(outHeader, lines.join('\n'), 'utf8');
console.log(
  `[gen-offscreen-canvas-header] OK -> ${outHeader} (${jsBytes.length} bytes minified)`,
);
