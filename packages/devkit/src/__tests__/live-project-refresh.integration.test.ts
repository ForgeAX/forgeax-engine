// @perf-budget-skip: real --__forgeax-live-project child process in-place reload integration gate.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { expect, it } from 'vitest';
import { stopChildProcess } from '../child-process.js';

const PACKAGE = '019fb7ce-2200-7000-8000-00000000300d';
const namespace = PackageId.parse(PACKAGE);
if (!namespace.ok) throw namespace.error;
const guid = (key: string) => AssetGuid.format(AssetGuid.derive(namespace.value, key));

const PACK = (
  color: string,
) => `import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
const id = definePackageId('${PACKAGE}');
const ref = (key: string) => ({ $asset: AssetGuid.format(AssetGuid.derive(id, key)) });
export default definePack({
  schemaVersion: '2.0.0', plugins: true, packageId: id,
  build: () => ok({
    'material/box': Materials.standard({ baseColor: '${color}', roughness: 0.6 }),
    'plugin/game': { kind: 'plugin', module: { specifier: './game.ts', export: 'game' },
      config: { material: ref('material/box') } },
  }),
});
`;

const GAME = (edition: number) => `export const game = {
  name: 'refresh-fixture/game',
  edition: ${edition},
  apply() {},
};
`;

interface ChildMessage {
  readonly ready?: boolean;
  readonly restartRequired?: boolean;
  readonly reason?: string;
  readonly error?: string;
  readonly generation?: number;
  readonly url?: string;
  readonly inputPaths?: readonly string[];
  readonly inputVersion?: string;
  readonly inPlace?: boolean;
}

it('refreshes .ts and .pack.ts edits in-place keeping the child PID alive, and requests restart on forge.json / package.json edits', async () => {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'forgeax-live-refresh-')));
  const cli = fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url));
  await cp(resolve(import.meta.dirname, '../../../../templates/empty'), root, {
    recursive: true,
    filter: (source) => !/(^|[\\/])(node_modules|dist|\.forgeax)([\\/]|$)/.test(source),
  });
  await mkdir(resolve(root, 'assets/play'), { recursive: true });
  await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
  await symlink(
    resolve(import.meta.dirname, '../../../engine'),
    resolve(root, 'node_modules/@forgeax/engine'),
    'dir',
  );
  const manifest = JSON.parse(await readFile(resolve(root, 'forge.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  delete manifest.assetLibraries;
  await Promise.all([
    writeFile(resolve(root, 'assets/play/play.pack.ts'), PACK('#e0782c')),
    writeFile(resolve(root, 'assets/play/game.ts'), GAME(1)),
    writeFile(
      resolve(root, 'forge.json'),
      `${JSON.stringify({ ...manifest, roots: { engine: guid('plugin/game') } })}\n`,
    ),
  ]);

  const child = spawn(process.execPath, [cli, '--__forgeax-live-project', root, '1', '0'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const initialPid = child.pid;
  let stderr = '';
  let stdoutBuffer = '';
  const queue: ChildMessage[] = [];
  let waiter: ((msg: ChildMessage) => void) | undefined;
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split('\n');
    stdoutBuffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed !== null && typeof parsed === 'object') {
        const msg = parsed as ChildMessage;
        if (waiter) {
          const resolveNext = waiter;
          waiter = undefined;
          resolveNext(msg);
        } else {
          queue.push(msg);
        }
      }
    }
  });
  const nextMessage = (timeoutMs = 60_000): Promise<ChildMessage> => {
    const queued = queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise<ChildMessage>((resolveMsg, rejectMsg) => {
      const timer = setTimeout(
        () => rejectMsg(new Error(`Timed out waiting for child message.\nstderr:\n${stderr}`)),
        timeoutMs,
      );
      waiter = (msg) => {
        clearTimeout(timer);
        resolveMsg(msg);
      };
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        rejectMsg(
          new Error(
            `Child exited (${code ?? signal}) while waiting for message.\nstderr:\n${stderr}`,
          ),
        );
      });
    });
  };

  try {
    const gen1 = await nextMessage(90_000);
    expect(gen1, stderr).toMatchObject({ ready: true, generation: 1 });
    expect(gen1.url).toBeTypeOf('string');
    const origin = gen1.url ?? '';

    const readEngineProgramSource = async () => {
      const mainRes = await fetch(`${origin}main.ts`);
      expect(mainRes.status).toBe(200);
      const mainCode = await mainRes.text();
      const match = mainCode.match(
        /\/@id\/__x00__virtual:forgeax\/plugin-programs\/engine\?forgeax-program-session=([^"'&\s]+)/,
      );
      expect(match?.[1], mainCode).toBeDefined();
      const session = match?.[1] ?? '';
      const archiveRes = await fetch(
        `${origin}@id/__x00__virtual:forgeax/plugin-programs/engine.programs.json?forgeax-program-session=${session}`,
      );
      expect(archiveRes.status).toBe(200);
      const archive = (await archiveRes.json()) as {
        readonly graph?: { readonly modules: Record<string, string> };
      };
      return { session, modulesText: Object.values(archive.graph?.modules ?? {}).join('\n') };
    };

    const before = await readEngineProgramSource();
    expect(before.modulesText).toContain('edition: 1');

    // 1. Ordinary .ts edit -> fast in-place refresh keeping the same child PID.
    await writeFile(resolve(root, 'assets/play/game.ts'), GAME(2));
    child.stdin?.write(`${JSON.stringify({ type: 'reload', generation: 2 })}\n`);
    const gen2 = await nextMessage(30_000);
    expect(gen2, stderr).toMatchObject({ ready: true, generation: 2, inPlace: true });
    expect(child.pid).toBe(initialPid);
    expect(gen2.inputVersion).not.toBe(gen1.inputVersion);

    const afterTs = await readEngineProgramSource();
    expect(afterTs.session).not.toBe(before.session);
    expect(afterTs.modulesText).toContain('edition: 2');
    // Retired session archive URL must still return 410.
    const retiredRes = await fetch(
      `${origin}@id/__x00__virtual:forgeax/plugin-programs/engine.programs.json?forgeax-program-session=${before.session}`,
    );
    expect(retiredRes.status).toBe(410);

    // 2. .pack.ts edit -> in-place catalog rebuild + program refresh keeping same PID.
    await writeFile(resolve(root, 'assets/play/play.pack.ts'), PACK('#22aa44'));
    child.stdin?.write(`${JSON.stringify({ type: 'reload', generation: 3 })}\n`);
    const gen3 = await nextMessage(60_000);
    expect(gen3, stderr).toMatchObject({ ready: true, generation: 3, inPlace: true });
    expect(child.pid).toBe(initialPid);
    expect(gen3.inputVersion).not.toBe(gen2.inputVersion);

    // 3. Structural forge.json edit -> requests clean process restart.
    await writeFile(
      resolve(root, 'forge.json'),
      `${JSON.stringify({ ...manifest, name: 'Renamed Game', roots: { engine: guid('plugin/game') } })}\n`,
    );
    child.stdin?.write(`${JSON.stringify({ type: 'reload', generation: 4 })}\n`);
    const gen4 = await nextMessage(15_000);
    expect(gen4, stderr).toMatchObject({ restartRequired: true, generation: 4 });
    expect(gen4.reason).toContain('forge.json');

    // 4. Restore forge.json and edit package.json -> also requests restart.
    await writeFile(
      resolve(root, 'forge.json'),
      `${JSON.stringify({ ...manifest, roots: { engine: guid('plugin/game') } })}\n`,
    );
    const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    await writeFile(
      resolve(root, 'package.json'),
      `${JSON.stringify({ ...pkg, version: '0.0.2' })}\n`,
    );
    child.stdin?.write(`${JSON.stringify({ type: 'reload', generation: 5 })}\n`);
    const gen5 = await nextMessage(15_000);
    expect(gen5, stderr).toMatchObject({ restartRequired: true, generation: 5 });
    expect(gen5.reason).toContain('package.json');
  } finally {
    await stopChildProcess(child, 2_000);
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
