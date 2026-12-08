// Node-only font producer used by DevKit’s unified asset command and build integrations.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { encodePng } from '@forgeax/engine-image/png';
import { type FontAsset, FontError } from '@forgeax/engine-types';
import {
  atlasFontData,
  type BakeAtlas,
  generateFontAtlas,
  type MsdfGenerator,
} from './atlas-generator.js';

export type {
  BakeAtlas,
  BakeGlyph,
  FontAtlasOptions,
  MsdfGenerator,
} from './atlas-generator.js';

/**
 * Bake-time sidecar JSON shape (importer: 'font'). Carries the glyph metrics
 * (BMFont -> FontAsset mapping, toolchain wiki section 4) + the common block
 * (distanceRange / atlas dimensions). Parsed by the runtime font load path.
 */
export interface BakeSidecar extends Pick<FontAsset, 'common' | 'glyphs'> {
  readonly schemaVersion: string;
  readonly kind: 'external-asset-package';
  readonly importer: 'font';
  readonly source: string;
  readonly importSettings: { readonly colorSpace: 'linear'; readonly mipmap: 'none' };
}

function isSupportedFontMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const m =
    (((bytes[0] ?? 0) << 24) |
      ((bytes[1] ?? 0) << 16) |
      ((bytes[2] ?? 0) << 8) |
      (bytes[3] ?? 0)) >>>
    0;
  return m === 0x00010000 || m === 0x74727565 || m === 0x4f54544f;
}

export const atlasToSidecar = (atlas: BakeAtlas, sourcePng: string): BakeSidecar => ({
  schemaVersion: '1.0.0',
  kind: 'external-asset-package',
  importer: 'font',
  source: sourcePng,
  importSettings: { colorSpace: 'linear', mipmap: 'none' },
  ...atlasFontData(atlas),
});

export interface BakeResult {
  readonly atlasPath: string;
  readonly sidecarPath: string;
}

export function systemFontDirs(platform: NodeJS.Platform = process.platform): readonly string[] {
  if (platform === 'darwin')
    return [
      '/System/Library/Fonts/Supplemental',
      '/System/Library/Fonts',
      '/Library/Fonts',
      join(homedir(), 'Library', 'Fonts'),
    ];
  if (platform === 'win32') {
    const root = process.env.SystemRoot ?? 'C:\\Windows';
    const local = process.env.LOCALAPPDATA;
    return local === undefined
      ? [join(root, 'Fonts')]
      : [join(root, 'Fonts'), join(local, 'Microsoft', 'Windows', 'Fonts')];
  }
  return [
    '/usr/share/fonts',
    '/usr/local/share/fonts',
    join(homedir(), '.local', 'share', 'fonts'),
    join(homedir(), '.fonts'),
  ];
}

const normalizeFontName = (name: string) =>
  name
    .replace(/\.ttf$/i, '')
    .replace(/[\s_-]+/g, ' ')
    .trim()
    .toLowerCase();

export async function resolveSystemFont(
  name: string,
  dirs: readonly string[] = systemFontDirs(),
): Promise<string | undefined> {
  const wanted = normalizeFontName(name);
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of await readdir(dir))
      if (/\.ttf$/i.test(file) && normalizeFontName(file) === wanted) return join(dir, file);
  }
  return undefined;
}

const runQuery = (file: string, args: readonly string[], timeout = 120_000) =>
  new Promise<string | undefined>((resolve) =>
    execFile(file, args, { timeout, windowsHide: true }, (error, stdout) =>
      resolve(error ? undefined : stdout.trim() || undefined),
    ),
  );

async function darwinDefaultFont(): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'forgeax-default-font-'));
  const script = join(dir, 'default-font.swift');
  try {
    await writeFile(
      script,
      'import CoreText\nimport Foundation\nlet f = CTFontCreateUIFontForLanguage(.system, 13, nil)!\nprint((CTFontCopyAttribute(f, kCTFontURLAttribute) as? URL)?.path ?? "")\n',
    );
    return await runQuery('swift', [script]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function resolveDefaultSystemFont(
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const path =
    platform === 'darwin'
      ? await darwinDefaultFont()
      : platform === 'win32'
        ? join(process.env.SystemRoot ?? 'C:\\Windows', 'Fonts', 'segoeui.ttf')
        : platform === 'linux'
          ? await runQuery('fc-match', ['-f', '%{file}', 'sans-serif'])
          : undefined;
  return path !== undefined && existsSync(path) && /\.ttf$/i.test(path) ? path : undefined;
}

export async function resolveFontSource(source: string): Promise<string> {
  if (existsSync(source)) return source;
  const found = await resolveSystemFont(source);
  if (found !== undefined) return found;
  throw new FontError({
    code: 'unsupported-font-format',
    expected: 'a .ttf path or an installed font name',
    hint: `no file at "${source}" and no installed TrueType font with that name; pass a .ttf path or an installed font name`,
    detail: { source },
  });
}

export async function bakeFont(
  source: string,
  outDir: string,
  generatorFactory?: () => Promise<MsdfGenerator>,
): Promise<BakeResult> {
  const ttfPath = await resolveFontSource(source);
  const ttf = await readFile(ttfPath);
  const ttfBytes = new Uint8Array(ttf.buffer, ttf.byteOffset, ttf.byteLength);
  if (!isSupportedFontMagic(ttfBytes))
    throw new FontError({
      code: 'unsupported-font-format',
      expected: 'ttf',
      hint: 'bake accepts TrueType (.ttf / 0x00010000 / "true") or OpenType-TTF ("OTTO") sources; WOFF / WOFF2 / other formats are not supported -- convert to TTF first',
      detail: { path: ttfPath },
    });
  const atlas = await generateFontAtlas(ttfBytes, generatorFactory);
  await mkdir(outDir, { recursive: true });
  const base = basename(ttfPath, extname(ttfPath));
  const atlasName = `${base}.atlas.png`;
  const atlasPath = join(outDir, atlasName);
  const sidecarPath = join(outDir, `${base}.meta.json`);
  await writeFile(
    atlasPath,
    encodePng(atlas.texture.width, atlas.texture.height, atlas.texture.data),
  );
  await writeFile(sidecarPath, `${JSON.stringify(atlasToSidecar(atlas, atlasName), null, 2)}\n`);
  return { atlasPath, sidecarPath };
}
