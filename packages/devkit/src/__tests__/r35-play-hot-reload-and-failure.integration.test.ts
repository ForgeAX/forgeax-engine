import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import { createServer, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import { createViteConfig } from '../host.js';
import { DevKitProjectPages } from '../host-binding.js';
import { materializeViteDevPort } from '../loopback.js';
import { readProjectFacts } from '../project.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(resolve(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

const ROOT_PLUGIN_PACKAGE_ID = '019fb7ce-3200-7000-8000-00000000c200';
const ENGINE_PLUGIN_GUID = AssetGuid.format(
  AssetGuid.derive(definePackageId(ROOT_PLUGIN_PACKAGE_ID), 'plugin/engine'),
);
const FRONTEND_PLUGIN_GUID = AssetGuid.format(
  AssetGuid.derive(definePackageId(ROOT_PLUGIN_PACKAGE_ID), 'plugin/frontend'),
);

function rootsPackSource(versionTag: string): string {
  return `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: definePackageId('${ROOT_PLUGIN_PACKAGE_ID}'),
  name: 'Roots',
  build: () =>
    ok({
      'plugin/engine': {
        kind: 'plugin',
        module: { specifier: './engine-root.ts', export: 'engineRoot' },
        config: { versionTag: '${versionTag}' },
      },
      'plugin/frontend': {
        kind: 'plugin',
        module: { specifier: './frontend-root.ts', export: 'frontendRoot' },
        config: { versionTag: '${versionTag}' },
      },
      'sampler/primary': {
        kind: 'sampler',
        magFilter: 'linear',
        minFilter: 'linear',
      },
    }),
});
`;
}

function extraPackSource(): string {
  return `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('019fb7ce-3200-7000-8000-00000000c202'),
  name: 'ExtraSwatch',
  build: () =>
    ok({
      'sampler/extra': {
        kind: 'sampler',
        magFilter: 'nearest',
        minFilter: 'nearest',
      },
    }),
});
`;
}

function extractGenerationFromVirtualProgram(code: string, guid: string): number | undefined {
  const escaped = guid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(
    `\\["${escaped}",\\{"kind":"publication","publication":\\{[^}]*"generation":(\\d+)`,
  ).exec(code);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

describe('R35-2 Defect 1: hot-reload Play restart consistency and game.html startup failure reporting', () => {
  it('refreshes gamePrograms publication inventory across disk Pack edit, revert, add, and delete without plugin-publication-mismatch', async () => {
    const root = await makeTempDir('forgeax-r35-play-hot-reload-');
    const backend = await createBackendHost();
    const pages = new DevKitProjectPages();
    let server: ViteDevServer | undefined;
    try {
      await mkdir(resolve(root, 'assets/plugins'), { recursive: true });
      await mkdir(resolve(root, 'assets/extra'), { recursive: true });
      await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
      await symlink(
        resolve(import.meta.dirname, '../../../engine'),
        resolve(root, 'node_modules/@forgeax/engine'),
        'dir',
      );
      await writeFile(
        resolve(root, 'package.json'),
        '{"name":"r35-play-hot-reload","type":"module"}',
      );
      await writeFile(
        resolve(root, 'assets/plugins/engine-root.ts'),
        'export const engineRoot = { name: "fixture:engine", apply() {} };\n',
      );
      await writeFile(
        resolve(root, 'assets/plugins/frontend-root.ts'),
        'export const frontendRoot = { name: "fixture:frontend", apply() {} };\n',
      );
      const rootsPath = resolve(root, 'assets/plugins/roots.pack.ts');
      const extraPath = resolve(root, 'assets/extra/extra.pack.ts');
      await writeFile(rootsPath, rootsPackSource('v1'));
      await writeFile(
        resolve(root, 'forge.json'),
        JSON.stringify({
          schemaVersion: '3.0.0',
          id: 'r35-play-hot-reload',
          name: 'R35 Play Hot Reload',
          assetRoots: ['assets'],
          roots: {
            engine: ENGINE_PLUGIN_GUID,
            frontend: FRONTEND_PLUGIN_GUID,
          },
        }),
      );

      const facts = await readProjectFacts(root);
      if (!facts.ok) throw facts.error;
      const config = await createViteConfig(facts.value, 'serve', '/', {
        liveManaged: true,
        server: { port: await materializeViteDevPort(), strictPort: true },
        host: {
          backend,
          pages,
          workspace: {
            execution: 'preview',
            sessionId: 'sess-hot-play',
            targetId: 'target-hot-play',
            admissionToken: 'token-hot-play',
          },
        },
      });
      server = await createServer({
        ...config,
        optimizeDeps: { ...(config.optimizeDeps ?? {}), noDiscovery: true },
      });
      await server.listen();
      const port = (server.httpServer?.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      const pack = server.config.plugins.find(
        (plugin) => plugin.name === 'forgeax:pack',
      ) as unknown as {
        ready(): Promise<void>;
        rebuildCatalogInPlace(paths: readonly string[]): Promise<boolean>;
        catalogSnapshot(): readonly {
          guid: string;
          publication?: { generation: number; digest: string; outputSetDigest: string };
        }[];
      };
      await pack.ready();

      const assertPreparedMatchesCatalog = async () => {
        if (!pages.prepareGame) throw new Error('expected pages.prepareGame');
        const assembly = await pages.prepareGame();
        const catalogEnginePub = pack
          .catalogSnapshot()
          .find((row) => row.guid === ENGINE_PLUGIN_GUID)?.publication;
        const catalogFrontendPub = pack
          .catalogSnapshot()
          .find((row) => row.guid === FRONTEND_PLUGIN_GUID)?.publication;
        expect(catalogEnginePub).toBeDefined();
        expect(catalogFrontendPub).toBeDefined();
        expect(assembly.root?.codeRevision).toContain(
          `"generation":${catalogFrontendPub?.generation}`,
        );

        const gameMainRes = await fetch(`${baseUrl}/game-main.ts`);
        expect(gameMainRes.status).toBe(200);
        const gameMainCode = await gameMainRes.text();
        const gameBootRes = await fetch(`${baseUrl}/game-execution-bootstrap.ts`);
        expect(gameBootRes.status).toBe(200);
        const gameBootCode = await gameBootRes.text();

        const engineImport =
          /from\s+["']([^"']*plugin-programs\/game\/engine[^"']*)["']/.exec(gameBootCode)?.[1] ??
          /from\s+["']([^"']*plugin-programs\/game\/engine[^"']*)["']/.exec(gameMainCode)?.[1];
        const frontendImport = /from\s+["']([^"']*plugin-programs\/game\/frontend[^"']*)["']/.exec(
          gameMainCode,
        )?.[1];
        expect(engineImport).toBeDefined();
        expect(frontendImport).toBeDefined();

        const engineRes = await fetch(`${baseUrl}${engineImport as string}`);
        expect(engineRes.status).toBe(200);
        const engineCode = await engineRes.text();
        const frontendRes = await fetch(`${baseUrl}${frontendImport as string}`);
        expect(frontendRes.status).toBe(200);
        const frontendCode = await frontendRes.text();
        expect(extractGenerationFromVirtualProgram(engineCode, ENGINE_PLUGIN_GUID)).toBe(
          catalogEnginePub?.generation,
        );
        expect(extractGenerationFromVirtualProgram(frontendCode, FRONTEND_PLUGIN_GUID)).toBe(
          catalogFrontendPub?.generation,
        );
        const sessionUrlMatch = /["'](\/@id\/__x00__[^"']*forgeax-program-session=[^"']*)["']/.exec(
          engineCode,
        );
        const sessionUrl = sessionUrlMatch?.[1];
        if (sessionUrl) {
          const activeSession = new URL(sessionUrl, baseUrl).searchParams.get(
            'forgeax-program-session',
          );
          expect(activeSession).toBeTruthy();
          const activeSessionRes = await fetch(`${baseUrl}${sessionUrl}`);
          expect(activeSessionRes.status).toBe(200);
          await activeSessionRes.text();
          // Shared View Vite servers mount both mainPrograms (roots: {}) and gamePrograms
          // (namespace: 'game'). After hot-reload rotates gamePrograms' session, requesting
          // /game-main.ts with the active game session must succeed (200), never 410 Gone.
          const sessionMainRes = await fetch(
            `${baseUrl}/game-main.ts?forgeax-program-session=${encodeURIComponent(activeSession as string)}`,
          );
          expect(sessionMainRes.status).toBe(200);
          await sessionMainRes.text();
        }
        return {
          generation: catalogEnginePub?.generation as number,
          sessionUrl,
        };
      };

      // Play #1: generation 1.
      const play1 = await assertPreparedMatchesCatalog();
      expect(play1.generation).toBe(1);

      // Edit roots.pack.ts on disk and hot-reload catalog -> advances plugin publication generation.
      await writeFile(rootsPath, rootsPackSource('v2'));
      expect(await pack.rebuildCatalogInPlace([rootsPath])).toBe(true);

      // Play #2 (Stop -> Start Play after edit): must serve updated generation and retire old session!
      const play2 = await assertPreparedMatchesCatalog();
      expect(play2.generation).toBeGreaterThan(play1.generation);
      if (play1.sessionUrl) {
        expect(play2.sessionUrl).not.toBe(play1.sessionUrl);
        const retiredRes = await fetch(`${baseUrl}${play1.sessionUrl}`);
        expect(retiredRes.status).toBe(410);
        await retiredRes.text();
      }

      // Revert roots.pack.ts back to exact Play #1 bytes -> generation still advances (2 -> 3)!
      await writeFile(rootsPath, rootsPackSource('v1'));
      expect(await pack.rebuildCatalogInPlace([rootsPath])).toBe(true);
      const play3 = await assertPreparedMatchesCatalog();
      expect(play3.generation).toBeGreaterThan(play2.generation);

      // Add a brand-new .pack.ts on disk and rebuild catalog -> Play #4 succeeds cleanly.
      await writeFile(extraPath, extraPackSource());
      expect(await pack.rebuildCatalogInPlace([extraPath])).toBe(true);
      const play4 = await assertPreparedMatchesCatalog();
      expect(play4.generation).toBeGreaterThanOrEqual(play3.generation);

      // Delete the extra .pack.ts on disk and rebuild catalog -> Play #5 succeeds cleanly.
      await rm(extraPath, { force: true });
      expect(await pack.rebuildCatalogInPlace([extraPath])).toBe(true);
      const play5 = await assertPreparedMatchesCatalog();
      expect(play5.generation).toBeGreaterThanOrEqual(play4.generation);
    } finally {
      await server?.close();
      await backend.dispose();
    }
  }, 120_000);

  it('reports plugin-startup-failed / plugin-publication-mismatch to workspaceResultService before disposing frontendHost in game-main.ts', async () => {
    const root = await makeTempDir('forgeax-r35-game-startup-report-');
    const backend = await createBackendHost();
    try {
      await writeFile(
        resolve(root, 'package.json'),
        '{"name":"r35-game-startup-report","type":"module"}',
      );
      await writeFile(
        resolve(root, 'forge.json'),
        JSON.stringify({
          schemaVersion: '3.0.0',
          id: 'r35-game-startup-report',
          name: 'R35 Game Startup Report',
          assetRoots: [],
          roots: {},
        }),
      );
      const facts = await readProjectFacts(root);
      if (!facts.ok) throw facts.error;
      const config = await createViteConfig(facts.value, 'serve', '/', {
        host: {
          backend,
          pages: new DevKitProjectPages(),
          workspace: {
            execution: 'preview',
            sessionId: 'sess-fail',
            targetId: 'target-fail',
            admissionToken: 'token-fail',
          },
        },
      });
      if (!config.root) throw new Error('expected generated serve root');
      const gameMain = await readFile(resolve(config.root, 'game-main.ts'), 'utf8');

      // Locate the game activation catch block and verify workspaceResultService receives
      // `{ kind: 'failed', ... }` BEFORE `frontendHost.dispose()` tears down hostTransport.
      const activateIdx = gameMain.indexOf('await activateGameHost?.();');
      expect(activateIdx).toBeGreaterThan(-1);
      const tail = gameMain.slice(activateIdx);
      const reportIdx = tail.indexOf('reportWorkspaceFailure');
      const disposeIdx = tail.indexOf('await frontendHost.dispose()');
      expect(reportIdx).toBeGreaterThan(-1);
      expect(disposeIdx).toBeGreaterThan(-1);
      expect(reportIdx).toBeLessThan(disposeIdx);
      expect(gameMain).toContain("kind: 'failed'");
    } finally {
      await backend.dispose();
    }
  });
});
