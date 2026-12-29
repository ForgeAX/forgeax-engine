import { spawn } from 'node:child_process';
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { processAlive } from '../backend-lifetime.js';
import { runDevKitBackendTool } from '../backend-process.js';
import { liveDevControl } from '../live-dev.js';
import { sessionPath } from '../live-dev-client.js';
import { createFastImmutableRunSnapshot } from '../live-project-inputs.js';
import { runStateDirectory } from '../run-snapshot.js';

const tempDirs: string[] = [];
const spawnedPids: number[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

describe('R35-2 Defect 2: fast immutable run snapshot, stop process-tree reaping, and backend timeout classification', () => {
  it('snapshots a large immutable node_modules project in well under 2s while isolating authored files', async () => {
    const base = await makeTempDir('forgeax-r35-fast-snapshot-');
    const project = join(base, 'floatplane');
    const snapDir1 = join(base, 'inputs-1');
    const snapDir2 = join(base, 'inputs-2');

    await mkdir(join(project, 'assets/terrain'), { recursive: true });
    await mkdir(join(project, 'node_modules/.pnpm/big-pkg@1.0.0/node_modules/big-pkg/dist'), {
      recursive: true,
    });
    await writeFile(
      join(project, 'package.json'),
      JSON.stringify({
        name: 'floatplane-fixture',
        version: '1.0.0',
        dependencies: {
          'big-pkg': 'file:../../pkg/big-pkg-1.0.0.tgz',
        },
      }),
    );
    await writeFile(join(project, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nimporters:\n  .:\n");
    await writeFile(
      join(project, 'node_modules/.modules.yaml'),
      'packageManager: pnpm@12.15.0\nvirtualStoreDir: .pnpm\n',
    );
    await writeFile(
      join(project, 'node_modules/.pnpm/big-pkg@1.0.0/node_modules/big-pkg/package.json'),
      JSON.stringify({ name: 'big-pkg', version: '1.0.0' }),
    );
    await symlink(
      join(project, 'node_modules/.pnpm/big-pkg@1.0.0/node_modules/big-pkg'),
      join(project, 'node_modules/big-pkg'),
      'junction',
    );
    // Populate 600 files inside immutable .pnpm store to simulate heavy node_modules.
    const distDir = join(project, 'node_modules/.pnpm/big-pkg@1.0.0/node_modules/big-pkg/dist');
    await Promise.all(
      Array.from({ length: 600 }, (_, i) =>
        writeFile(join(distDir, `chunk-${i}.mjs`), `export const idx = ${i};\n`),
      ),
    );
    await writeFile(join(project, 'assets/terrain/lake.pack.ts'), 'export const water = 1;\n');

    const t0 = performance.now();
    const snap1 = await createFastImmutableRunSnapshot(project, snapDir1);
    const elapsedMs = performance.now() - t0;

    expect(snap1).toBeDefined();
    expect(elapsedMs).toBeLessThan(2_000);
    if (!snap1) return;

    // Authored files are copied read-only and isolated from later edits.
    await writeFile(join(project, 'assets/terrain/lake.pack.ts'), 'export const water = 2;\n');
    expect(await readFile(join(snap1.root, 'assets/terrain/lake.pack.ts'), 'utf8')).toBe(
      'export const water = 1;\n',
    );
    if (process.platform !== 'win32') {
      expect((await stat(join(snap1.root, 'assets/terrain/lake.pack.ts'))).mode & 0o777).toBe(
        0o444,
      );
    }
    // Immutable node_modules is linked rather than recopied.
    expect((await lstat(join(snap1.root, 'node_modules'))).isSymbolicLink()).toBe(true);
    expect(
      await readFile(join(snap1.root, 'node_modules/big-pkg/dist/chunk-599.mjs'), 'utf8'),
    ).toBe('export const idx = 599;\n');

    // Editing an authored file changes snapshot.version deterministically.
    const snap2 = await createFastImmutableRunSnapshot(project, snapDir2);
    expect(snap2).toBeDefined();
    expect(snap2?.version).not.toBe(snap1.version);

    // Dispose cleans up quickly without deleting source node_modules!
    const tDispose = performance.now();
    await snap1.dispose();
    await snap2?.dispose();
    expect(performance.now() - tDispose).toBeLessThan(1_000);
    await expect(
      access(join(project, 'node_modules/big-pkg/dist/chunk-599.mjs')),
    ).resolves.toBeUndefined();

    // Mutable local binding (.forgeax/engine-binding.json or link: dep) must NOT use fast symlink path.
    await mkdir(join(project, '.forgeax'), { recursive: true });
    await writeFile(
      join(project, '.forgeax/engine-binding.json'),
      JSON.stringify({ schemaVersion: '1.0.0', path: '/tmp/local-engine' }),
    );
    expect(
      await createFastImmutableRunSnapshot(project, join(base, 'inputs-bound')),
    ).toBeUndefined();
  });

  it('waits for a lingering detached live-daemon child to actually exit before stop returns phase stopped', async () => {
    const project = await makeTempDir('forgeax-r35-stop-wait-');
    const runDir = runStateDirectory(project);
    tempDirs.push(runDir);
    await mkdir(runDir, { recursive: true });

    const script = join(project, 'lingering-daemon.mjs');
    const portFile = join(project, 'port.txt');
    // Emulates a detached `--__forgeax-live-daemon <root> <port> snapshot` process
    // that answers POST /stop immediately but lingers 600ms before exiting.
    await writeFile(
      script,
      `
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const portFile = process.argv[1];
const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/stop') {
    res.end(JSON.stringify({ ok: true, value: { phase: 'stopped' } }));
    server.close();
    setTimeout(() => process.exit(0), 600);
    return;
  }
  res.end(JSON.stringify({ ok: true, value: { phase: 'ready' } }));
});
server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  writeFileSync(${JSON.stringify(portFile)}, String(addr.port));
});
setTimeout(() => process.exit(0), 15000);
`,
    );

    const child = spawn(
      process.execPath,
      [script, '--__forgeax-live-daemon', project, '12345', 'snapshot'],
      { detached: true, stdio: 'ignore' },
    );
    if (!child.pid) throw new Error('expected child pid');
    spawnedPids.push(child.pid);

    let port = 0;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 5_000) {
      try {
        port = Number((await readFile(portFile, 'utf8')).trim());
        if (port > 0) break;
      } catch {
        // Wait for daemon bind.
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(port).toBeGreaterThan(0);

    await writeFile(
      sessionPath(project, true),
      JSON.stringify({
        root: project,
        sessionPath: sessionPath(project, true),
        endpoint: `http://127.0.0.1:${port}`,
        pid: child.pid,
        revision: 'rev-1',
        loadId: 'load-1',
      }),
    );

    const stopped = (await liveDevControl(project, 'stop', undefined, { snapshot: true })) as {
      ok?: boolean;
      value?: { phase?: string };
    };
    expect(stopped).toMatchObject({ ok: true, value: { phase: 'stopped' } });
    // Process MUST already be exited the instant stop returns — zero zombie window!
    expect(processAlive(child.pid)).toBe(false);
  }, 20_000);

  it('returns structured backend-request-aborted ToolTerminal instead of throwing uncaught abort errors that CLI misclassifies as cli-parse-error', async () => {
    const project = await makeTempDir('forgeax-r35-backend-abort-');
    // Create a local WS backend state pointing at a silent server, then abort via AbortSignal.
    const { backendStateDirectory } = await import('../backend-lifetime.js');
    const stateDir = backendStateDirectory(project);
    tempDirs.push(stateDir);
    await mkdir(stateDir, { recursive: true });

    const { WebSocketServer } = await import('ws');
    const http = createServer();
    const wss = new WebSocketServer({ noServer: true });
    http.on('upgrade', (req, socket, head) => {
      wss.handleUpgrade(req, socket, head, () => {
        // Intentionally never answer so the caller abort triggers host-assembly-request-aborted.
      });
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    const addr = http.address() as { port: number };
    try {
      await writeFile(
        resolve(stateDir, 'session.json'),
        JSON.stringify({
          id: 'test-backend',
          pid: process.pid,
          root: project,
          phase: 'ready',
          endpoint: `ws://127.0.0.1:${addr.port}/host`,
          token: 'secret',
        }),
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('caller cancelled run start')), 100);
      const terminal = await runDevKitBackendTool(
        project,
        'engine.run.start',
        { root: project },
        controller.signal,
      );
      expect(terminal.outcome).toBe('failed');
      if (terminal.outcome === 'failed') {
        expect(terminal.failure.code).not.toBe('cli-parse-error');
        expect(['tool-run-cancelled', 'tool-run-timeout', 'tool-run-disconnected']).toContain(
          terminal.failure.code,
        );
      }
    } finally {
      wss.close();
      await new Promise<void>((r) => http.close(() => r()));
    }
  });
});
