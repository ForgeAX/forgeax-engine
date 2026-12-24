import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileSystemPackAuthoringGateway } from '../pack-authoring-node.js';
import { scanInventory } from '../scanner.js';
import { metaFixture } from './support/direct-pack-fixture.js';

// ─── from cli-asset.test.ts ───

describe('cli-asset.test.ts', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pack-cli-asset-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('cli-asset (forgeax asset plugin bin)', () => {
    describe('PackError stderr JSON Lines (b)', () => {
      it('emits code / expected / hint as a single JSON line on pack-orphan-meta', async () => {
        const orphanDir = join(tempDir, 'orphan');
        await mkdir(orphanDir, { recursive: true });
        await writeFile(
          join(orphanDir, 'foo.png.meta.json'),
          metaFixture('foo.png', 'image', [
            { guid: '01234567-89ab-7def-8123-456789abcdef', sourceIndex: 0, kind: 'texture' },
          ]),
          'utf-8',
        );
        expect(await scanInventory([orphanDir])).toMatchObject({
          ok: false,
          error: {
            code: 'pack-orphan-meta',
            expected: expect.any(String),
            hint: expect.any(String),
          },
        });
      });
    });

    describe('image sidecar enumeration (T-2.B1)', () => {
      const IMAGE_GUID = '019e2cc6-0c86-79da-aa76-b0984c86d45c';

      it('scan enumerates *.meta.json subAssets', async () => {
        const sidecarDir = join(tempDir, 'wood');
        await mkdir(sidecarDir, { recursive: true });
        await writeFile(join(sidecarDir, 'wood-container.jpg'), 'placeholder', 'utf-8');
        await writeFile(
          join(sidecarDir, 'wood-container.jpg.meta.json'),
          metaFixture(
            'wood-container.jpg',
            'image',
            [{ guid: IMAGE_GUID, sourceIndex: 0, kind: 'texture' }],
            {
              colorSpace: 'srgb',
              mipmap: 'auto',
              addressMode: 'repeat',
              filterMode: 'linear',
            },
          ),
          'utf-8',
        );
        const scanned = await scanInventory([sidecarDir]);
        if (!scanned.ok) throw scanned.error;
        const parsed = scanned.value.inventory;
        expect(parsed).toHaveLength(1);
        expect(parsed[0].guid).toBe(IMAGE_GUID);
        expect(parsed[0].kind).toBe('texture');
        expect(parsed[0].sourcePath).toContain('wood-container.jpg.meta.json');
      });
    });

    describe('verification inventory', () => {
      it('accepts empty roots', async () => {
        expect((await scanInventory([tempDir])).ok).toBe(true);
      });

      it('rejects invalid sources', async () => {
        const subDir = join(tempDir, 'bad');
        await mkdir(subDir, { recursive: true });
        await writeFile(
          join(subDir, 'broken.pack.json'),
          '{"this is not": "schema-valid"}',
          'utf-8',
        );
        expect((await scanInventory([subDir])).ok).toBe(false);
      });

      it('verify emits one structured source/output report', async () => {
        const guid = '019e2cc6-0c86-79da-aa76-b0984c86d45d';
        await writeFile(join(tempDir, 'hero.png'), 'source', 'utf-8');
        await writeFile(
          join(tempDir, 'hero.png.meta.json'),
          metaFixture('hero.png', 'image', [{ guid, sourceIndex: 0, kind: 'texture' }]),
          'utf-8',
        );
        const gateway = createFileSystemPackAuthoringGateway({ gameRoot: tempDir });
        const report = (
          await gateway.execute({ operation: 'asset.verify', requestId: 'verify' })
        ).unwrap();
        expect(report.schemaVersion).toBe('asset-verification-v1');
        expect(report.assets?.[0]).toMatchObject({
          guid,
          type: 'texture',
          source: { role: 'author' },
          output: { status: 'unproduced', availability: 'unknown', freshness: 'unknown' },
          producer: { state: 'not-run' },
        });
        expect(report.scope).toMatchObject({
          sourceCount: 1,
          assetLimit: 256,
          truncated: false,
          scriptablePackSourceCount: 0,
        });
        expect(report.summary).toMatchObject({
          assetCount: 1,
          emittedAssetCount: 1,
          materialCount: 0,
          unproducedAssetCount: 1,
          unknownAssetCount: 0,
          unmaterializedScriptablePackCount: 0,
        });
      });

      it('reports author declarations and dependencies before publication', async () => {
        const guid = '105d046f-ff1b-5fe7-82b4-2baef3461cd9';
        const dependency = '019e2cc6-0c86-79da-aa76-b0984c86d45f';
        await writeFile(
          join(tempDir, 'published.pack.json'),
          JSON.stringify({
            schemaVersion: '3.0.0',
            packageId: '019e2cc6-0c86-79da-aa76-b0984c86d450',
            assets: {
              output: {
                kind: 'scene',
                payload: {},
                refs: [dependency],
                artifacts: {
                  scene: { path: 'artifacts/scene.bin', mediaType: 'application/octet-stream' },
                },
              },
            },
          }),
          'utf-8',
        );
        const gateway = createFileSystemPackAuthoringGateway({
          gameRoot: tempDir,
          catalog: () => [
            {
              guid: dependency,
              kind: 'texture',
              lifecycle: 'current',
              publication: { current: { packageUrl: '/assets/texture.runtime-pack.json' } },
            },
          ],
        });
        const report = (
          await gateway.execute({ operation: 'asset.verify', requestId: 'verify' })
        ).unwrap();
        expect(report.assets?.[0]).toMatchObject({
          guid,
          dependencies: [dependency],
          output: {
            status: 'unproduced',
            availability: 'unknown',
            freshness: 'unknown',
          },
          producer: { state: 'not-run' },
        });
        expect(report.summary).toMatchObject({ assetCount: 1, emittedAssetCount: 1 });
      });
    });
  });
});

void chmod;
