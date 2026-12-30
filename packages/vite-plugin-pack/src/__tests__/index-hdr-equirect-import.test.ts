import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageImporter } from '@forgeax/engine-image/image-importer';
import { decodeCatalogWire } from '@forgeax/engine-pack';
import type { PackIndexEntry } from '@forgeax/engine-types';
import { build as viteBuild } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { metaFixture } from '../../../pack/src/__tests__/support/direct-pack-fixture.js';
import { pluginPack } from '../index.js';

const hdrGuid = '019e4a26-3c29-7420-af5d-20f2724a16b0';

/** Build a self-contained RLE Radiance RGBE (.hdr) equirectangular fixture. */
function makeSyntheticHdr(width: number, height: number): Uint8Array {
  const header = Buffer.from(
    `#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y ${height} +X ${width}\n`,
    'ascii',
  );
  const hi = (width >> 8) & 0xff;
  const lo = width & 0xff;
  const prefix = new Uint8Array([0x02, 0x02, hi, lo]);
  const scanlineBytes = 4 + 4 * 2;
  const pixelBytes = new Uint8Array(height * scanlineBytes);
  for (let y = 0; y < height; y++) {
    const sky = y < height / 2;
    const r = sky ? 160 : 96;
    const g = sky ? 190 : 84;
    const b = sky ? 240 : 72;
    const e = 129; // exponent +1 (HDR > 1.0 in sky band)
    let off = y * scanlineBytes;
    pixelBytes.set(prefix, off);
    off += 4;
    pixelBytes[off++] = 128 + width;
    pixelBytes[off++] = r;
    pixelBytes[off++] = 128 + width;
    pixelBytes[off++] = g;
    pixelBytes[off++] = 128 + width;
    pixelBytes[off++] = b;
    pixelBytes[off++] = 128 + width;
    pixelBytes[off++] = e;
  }
  return Buffer.concat([header, pixelBytes]);
}

let originalCwd: string;
let tmpRoot: string;
let assetsDir: string;
let distDir: string;
let packIndex: PackIndexEntry[] | undefined;

beforeAll(async () => {
  originalCwd = process.cwd();
  tmpRoot = await mkdtemp(join(tmpdir(), 'forgeax-vpp-hdr-'));
  assetsDir = join(tmpRoot, 'assets');
  distDir = join(tmpRoot, 'dist');
  process.chdir(tmpRoot);
  await writeFile(join(tmpRoot, 'main.js'), "console.log('hdr-equirect-import-test entry');\n");
  await mkdir(assetsDir, { recursive: true });
  await writeFile(join(assetsDir, 'synthetic-env.hdr'), makeSyntheticHdr(8, 4));
  await writeFile(
    join(assetsDir, 'synthetic-env.hdr.meta.json'),
    metaFixture(
      'synthetic-env.hdr',
      'image',
      [{ guid: hdrGuid, sourceIndex: 0, kind: 'equirect' }],
      {
        colorSpace: 'linear',
        mipmap: 'auto',
        addressMode: 'clamp-to-edge',
        filterMode: 'linear',
      },
    ),
  );
  await viteBuild({
    root: tmpRoot,
    logLevel: 'silent',
    configFile: false,
    build: {
      outDir: distDir,
      emptyOutDir: true,
      write: true,
      rollupOptions: { input: { main: 'main.js' } },
    },
    plugins: [pluginPack({ roots: [assetsDir], importers: [imageImporter] })],
  });
  packIndex = decodeCatalogWire(
    JSON.parse(await readFile(join(distDir, 'pack-index.json'), 'utf8')),
  ).unwrap() as PackIndexEntry[];
});

afterAll(async () => {
  process.chdir(originalCwd);
  await rm(tmpRoot, { recursive: true, force: true });
});

function importedRow(): PackIndexEntry {
  const row = packIndex?.find((entry) => entry.guid.toLowerCase() === hdrGuid);
  if (!row) throw new Error('HDR imported-output row was not published');
  return row;
}

describe('production imported-output identity', () => {
  it('keeps the authored source name after texture package emission', () => {
    expect(importedRow()).toMatchObject({
      name: 'synthetic-env.hdr',
    });
  });

  it('keeps the current cooked projection after texture package emission', () => {
    expect(importedRow()).toMatchObject({
      subject: 'imported-output',
      execution: 'cooked',
      lifecycle: 'current',
      projection: expect.objectContaining({ lifecycle: 'current' }),
    });
  });

  it('keeps source and package locators on the published row', () => {
    const row = importedRow();
    expect(row.sourcePath).toMatch(/assets\/synthetic-env\.hdr$/);
    expect(row.packageUrl).toMatch(/\.runtime-pack\.json$/);
  });
});
