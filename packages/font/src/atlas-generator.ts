import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { type FontAsset, FontError, type GlyphMetric } from '@forgeax/engine-types';
import type { GlyphInfo, MSDFAtlas } from '@zappar/msdf-generator';

export interface BakeGlyph
  extends Readonly<Pick<GlyphInfo, 'unicode' | 'advance' | 'xoffset' | 'yoffset'>> {
  readonly atlasPosition: Readonly<GlyphInfo['atlasPosition']>;
  readonly atlasSize: Readonly<GlyphInfo['atlasSize']>;
}

export interface BakeAtlas {
  readonly texture: { readonly width: number; readonly height: number; readonly data: Uint8Array };
  readonly glyphs: readonly BakeGlyph[];
  readonly metrics: Readonly<Pick<MSDFAtlas['metrics'], 'lineHeight' | 'ascender'>>;
  readonly textureSize: Readonly<MSDFAtlas['textureSize']>;
  readonly fieldRange: MSDFAtlas['fieldRange'];
}

export interface FontAtlasOptions {
  readonly charset?: string;
  readonly fieldRange?: number;
}

export interface MsdfGenerator {
  generateAtlas(ttf: Uint8Array, options?: FontAtlasOptions): Promise<BakeAtlas>;
  dispose(): Promise<void>;
}

export function atlasFontData(atlas: BakeAtlas): Pick<FontAsset, 'glyphs' | 'common'> {
  const glyphs: Record<number, GlyphMetric> = {};
  for (const g of atlas.glyphs) {
    glyphs[g.unicode] = {
      advance: g.advance,
      bearingX: g.xoffset,
      bearingY: g.yoffset,
      size: { w: g.atlasSize[0], h: g.atlasSize[1] },
      region: {
        x: g.atlasPosition[0],
        y: g.atlasPosition[1],
        w: g.atlasSize[0],
        h: g.atlasSize[1],
      },
    };
  }
  return {
    common: {
      lineHeight: atlas.metrics.lineHeight,
      base: atlas.metrics.ascender,
      distanceRange: atlas.fieldRange,
      pxRange: atlas.fieldRange,
      atlasWidth: atlas.textureSize[0],
      atlasHeight: atlas.textureSize[1],
    },
    glyphs,
  };
}

type MessageListener = (event: { readonly data: unknown; readonly origin: string }) => void;

/** Comlink's browser Worker-shaped endpoint backed by a Node worker thread. */
export class NodeWorkerAdapter {
  private readonly worker: Worker;
  private readonly listeners = new Map<MessageListener, (data: unknown) => void>();
  private terminationPromise?: Promise<number>;

  public constructor(url: string | URL) {
    this.worker = new Worker(url);
  }
  public postMessage(message: unknown, transferList: readonly ArrayBuffer[] = []): void {
    if (this.terminationPromise === undefined) this.worker.postMessage(message, [...transferList]);
  }
  public addEventListener(type: string, listener: MessageListener): void {
    if (type !== 'message' || this.terminationPromise !== undefined || this.listeners.has(listener))
      return;
    const handler = (data: unknown) => listener({ data, origin: '*' });
    this.listeners.set(listener, handler);
    this.worker.on('message', handler);
  }
  public removeEventListener(type: string, listener: MessageListener): void {
    if (type !== 'message') return;
    const handler = this.listeners.get(listener);
    if (handler === undefined) return;
    this.listeners.delete(listener);
    this.worker.off('message', handler);
  }
  public terminate(): Promise<number> {
    if (this.terminationPromise === undefined) {
      this.terminationPromise = this.worker.terminate();
      for (const handler of this.listeners.values()) this.worker.off('message', handler);
      this.listeners.clear();
    }
    return this.terminationPromise;
  }
}

const DEFAULT_CHARSET = String.fromCharCode(...Array.from({ length: 95 }, (_, i) => i + 32));
const DEFAULT_TEXTURE_SIZE = 1024;
const DEFAULT_FIELD_RANGE = 4;
const DEFAULT_FONT_SIZE = 48;

export function resolveFontAtlasOptions(
  settings: { readonly charset?: unknown; readonly fieldRange?: unknown } = {},
): Required<FontAtlasOptions> {
  const charset = settings.charset === undefined ? DEFAULT_CHARSET : settings.charset;
  const fieldRange = settings.fieldRange === undefined ? DEFAULT_FIELD_RANGE : settings.fieldRange;
  if (
    typeof charset !== 'string' ||
    !charset ||
    /[\uD800-\uDFFF]/u.test(charset) ||
    typeof fieldRange !== 'number' ||
    !Number.isFinite(fieldRange) ||
    fieldRange <= 0
  )
    throw new FontError({
      code: 'bake-failed',
      expected: 'a non-empty Unicode scalar charset and positive finite fieldRange',
      hint: 'set font importSettings.charset to the required text and fieldRange to the MSDF distance range',
      detail: { cause: 'invalid font atlas import settings' },
    });
  return { charset: [...new Set(charset)].join(''), fieldRange };
}

export async function generateFontAtlas(
  ttf: Uint8Array,
  generatorFactory: () => Promise<MsdfGenerator> = realGeneratorFactory,
  settings: FontAtlasOptions = {},
): Promise<BakeAtlas> {
  const options = resolveFontAtlasOptions(settings);
  let generator: MsdfGenerator | undefined;
  try {
    generator = await generatorFactory();
    return await generator.generateAtlas(ttf, options);
  } catch (e) {
    throw new FontError({
      code: 'bake-failed',
      expected: '@zappar/msdf-generator to produce an MSDF atlas',
      hint: 'the MSDF generator threw -- a Web Worker + wasm host is required (a plain Node process reports "Worker is not defined"); run the bake in a Worker-capable environment',
      detail: { cause: e instanceof Error ? e.message : String(e) },
    });
  } finally {
    await generator?.dispose().catch(() => undefined);
  }
}

async function realGeneratorFactory(): Promise<MsdfGenerator> {
  const mod = await import('@zappar/msdf-generator');
  const wasmBytes = await readFile(
    new URL(import.meta.resolve('@zappar/msdf-generator/msdfgen_wasm.wasm')),
  );
  const wasmUrl = `data:application/octet-stream;base64,${Buffer.from(wasmBytes).toString('base64')}`;
  const nodeGlobal = globalThis as unknown as { Worker?: typeof NodeWorkerAdapter };
  const previousWorker = nodeGlobal.Worker;
  const msdf = new mod.MSDF({
    workerUrl: fileURLToPath(new URL('./node-msdf-worker.mjs', import.meta.url)),
    wasmUrl,
  });
  try {
    let initialized: Promise<void>;
    nodeGlobal.Worker = NodeWorkerAdapter;
    try {
      initialized = msdf.initialize();
    } finally {
      if (previousWorker === undefined) delete nodeGlobal.Worker;
      else nodeGlobal.Worker = previousWorker;
    }
    await initialized;
  } catch (cause) {
    await msdf.dispose().catch(() => undefined);
    throw cause;
  }
  return {
    async generateAtlas(ttf: Uint8Array, settings: FontAtlasOptions = {}): Promise<BakeAtlas> {
      const options = resolveFontAtlasOptions(settings);
      const a = await msdf.generateAtlas({
        font: ttf,
        charset: options.charset,
        textureSize: [DEFAULT_TEXTURE_SIZE, DEFAULT_TEXTURE_SIZE],
        fieldRange: options.fieldRange,
        fontSize: DEFAULT_FONT_SIZE,
      });
      return {
        texture: {
          width: a.texture.width,
          height: a.texture.height,
          data: new Uint8Array(a.texture.data),
        },
        glyphs: a.glyphs.map((g) => ({
          unicode: g.unicode,
          advance: g.advance,
          xoffset: g.xoffset,
          yoffset: g.yoffset,
          atlasPosition: [g.atlasPosition[0], g.atlasPosition[1]],
          atlasSize: [g.atlasSize[0], g.atlasSize[1]],
        })),
        metrics: { lineHeight: a.metrics.lineHeight, ascender: a.metrics.ascender },
        textureSize: [a.textureSize[0], a.textureSize[1]],
        fieldRange: a.fieldRange,
      };
    },
    dispose: () => msdf.dispose(),
  };
}
