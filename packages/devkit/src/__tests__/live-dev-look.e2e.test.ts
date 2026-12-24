// @perf-budget-skip: real generated game, detached live owner, Vite dev runtime and sandboxed Chromium playthrough.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseImage } from '@forgeax/engine-image/parse-image';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { srgbChannelToLinear } from '@forgeax/engine-types';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withoutEngineContentLibrary } from '../../../../scripts/test/reduce-test-project.mjs';
import {
  createLiveSyncProjectDirectory,
  prepareLiveSyncSharedInputs,
} from '../../scripts/live-sync-inputs.mjs';
import { sessionPath } from '../live-dev-client.js';
import { pngExtent } from '../live-look.js';
import type { PlayReport } from '../play.js';

// The detached owner runs the built CLI next to the library it is loaded from.
const { liveDevControl, liveDevStatus, playCommand, startLiveDev } = (await import(
  new URL('../../dist/index.mjs', import.meta.url).href
)) as typeof import('../live-dev.js') & typeof import('../play.js');

const PACKAGE = '019fb7ce-2200-7000-8000-00000000100d';
const namespace = PackageId.parse(PACKAGE);
if (!namespace.ok) throw namespace.error;
const guid = (key: string) => AssetGuid.format(AssetGuid.derive(namespace.value, key));

const PACK = `import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { createBoxGeometry } from '@forgeax/engine/geometry';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';
const id = definePackageId('${PACKAGE}');
const ref = (key: string) => ({ $asset: AssetGuid.format(AssetGuid.derive(id, key)) });
export default definePack({
  schemaVersion: '2.0.0', plugins: true, packageId: id,
  build: () => ok({
    'mesh/box': createBoxGeometry(1, 1, 1).unwrap(),
    'material/box': Materials.standard({ baseColor: '#e0782c', roughness: 0.6 }),
    'plugin/game': { kind: 'plugin', module: { specifier: './game.ts', export: 'game' },
      config: { mesh: ref('mesh/box'), material: ref('material/box') } },
  }),
});
`;

const GAME = `import type {} from '@forgeax/engine/app';
import type {} from '@forgeax/engine/assets-runtime';
import { Update, defineSystem } from '@forgeax/engine/ecs';
import { INPUT_SNAPSHOT_RESOURCE_KEY, type InputSnapshot } from '@forgeax/engine/input';
import { quat } from '@forgeax/engine/math';
import type { Plugin } from '@forgeax/engine/plugin';
import { Camera, DirectionalLight, MeshFilter, MeshRenderer, Skylight } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

export const game: Plugin.Object<{ readonly mesh: string; readonly material: string }> = {
  name: 'play-session-fixture/game',
  inject: ['world', 'assets', 'gameHost'],
  async apply(ctx, config) {
    const world = ctx.world;
    const assets = ctx.assets!;
    const host = ctx.gameHost!;
    host.setPointerLockAllowed(false);
    const mesh = (await assets.load(assets.parseGuid(config.mesh), 'mesh')).unwrap();
    const material = (await assets.load(assets.parseGuid(config.material), 'material')).unwrap();
    const state = { presses: 0 };
    ctx.effect(function* () {
      yield () => {
        assets.release(mesh).unwrap();
        assets.release(material).unwrap();
      };
      const entities = [
        world.spawn({ component: Transform, data: { pos: [0, 0, 4] } },
          { component: Camera, data: { fov: Math.PI / 4, aspect: 16 / 9, near: 0.1, far: 100, clearColor: [0.08, 0.1, 0.14, 1] } }).unwrap(),
        world.spawn({ component: Skylight, data: { intensity: 0.8, color: [1, 1, 1] } }).unwrap(),
        world.spawn({ component: DirectionalLight, data: { direction: [-0.5, -1, -0.6], color: [1, 1, 1], intensity: 3 } }).unwrap(),
        world.spawn({ component: Transform, data: { pos: [0, 0, 0], quat: quat.fromEuler(quat.create(), 0.5, 0.7, 0, 'XYZ') } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [material] } }).unwrap(),
      ];
      yield () => { for (const entity of entities) world.despawn(entity).unwrap(); };
      const unregister = host.gameProjection?.registerRead({ id: 'fixture.state', title: 'Fixture', read: () => ({ ...state }) });
      yield () => unregister?.();
      const inputSystem = defineSystem({ name: 'play-session-fixture/input', queries: [], fn() {
        const input = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
        if (input.keyboard.justPressedCode('KeyD')) state.presses += 1;
      } });
      world.addSystem(Update, inputSystem).unwrap();
      yield () => world.removeSystem(Update, inputSystem).unwrap();
    });
  },
};
`;

// Every play starts from a fresh page, so presses count from zero.
const script = (presses: number) => `export default async function presses(play) {
  await play.step('press', async () => {
    for (let index = 0; index < ${presses}; index += 1) await play.keyboard.press('KeyD');
    await play.waitFor((s) => s.presses === ${presses});
  });
  const state = await play.state();
  return { presses: state.presses, edition: state.edition ?? 1 };
}
`;

let root = '';
let temporaryRoot = '';

/** Browser processes the live owner launched itself (its direct children). */
function ownerBrowsers(ownerPid: number): readonly string[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, ppid, ...command]) =>
        Number(ppid) === ownerPid && /chrom|headless_shell/i.test(command.join(' ')),
    )
    .map(([pid]) => pid ?? '');
}

// A dedicated, non-snapshot owner hosts Vite in-process. Each project start
// and in-place refresh publishes a ready record alongside the session file.
async function projectGenerations(pid: number) {
  expect(await liveDevStatus(root)).toMatchObject({ ok: true, value: { pid, phase: 'ready' } });
  const log = await readFile(resolve(sessionPath(root), '../dev.log'), 'utf8');
  return log
    .split('\n')
    .filter((line) => line.startsWith('{"ready":true,'))
    .map((line) => {
      const { generation, inPlace, url } = JSON.parse(line);
      return { generation, inPlace, url };
    });
}

const readReport = async () =>
  JSON.parse(
    await readFile(resolve(root, 'artifacts/play/scripts/presses/play.json'), 'utf8'),
  ) as PlayReport;

interface LookValue {
  readonly revision: string;
  readonly waitedMs?: number;
  readonly views: readonly {
    readonly name: string;
    readonly screenshot: string;
    readonly width: number;
    readonly height: number;
    readonly regions?: readonly {
      readonly pixels: number;
      readonly meanLinearRgb: readonly number[];
    }[];
    readonly samples?: readonly {
      readonly x: number;
      readonly y: number;
      readonly hdr: { readonly luminance: number };
      readonly entity?: { readonly ref: string };
    }[];
  }[];
}

async function look(args: Record<string, unknown> = {}): Promise<LookValue> {
  const result = (await liveDevControl(root, 'look', args)) as {
    readonly ok: boolean;
    readonly value: LookValue;
  };
  expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  return result.value;
}

async function devDependencyHash(): Promise<unknown> {
  const metadata = resolve(root, '.forgeax/dev/vite/deps/_metadata.json');
  return readFile(metadata, 'utf8').then(
    (text) => JSON.parse(text).browserHash,
    () => undefined,
  );
}

let ownerPid: number | undefined;

async function ensureOwner() {
  if (ownerPid !== undefined) return ownerPid;
  const started = (await startLiveDev(root, { headless: true })) as {
    readonly ok: boolean;
    readonly value: { readonly pid: number };
  };
  expect(started, JSON.stringify(started)).toMatchObject({ ok: true });
  ownerPid = started.value.pid;
  return ownerPid;
}

beforeAll(async () => {
  const directory = await createLiveSyncProjectDirectory(
    'forgeax-play-session-',
    resolve(import.meta.dirname, '../../../..'),
    process.env.FORGEAX_SHARED_APP_INPUTS_MANIFEST,
  );
  root = directory.root;
  temporaryRoot = directory.temporaryRoot;
  if (process.env.FORGEAX_SHARED_APP_INPUTS_MANIFEST)
    await prepareLiveSyncSharedInputs({
      sourceRoot: resolve(import.meta.dirname, '../../../..'),
      projectRoot: root,
      temporaryRoot,
      manifestPath: process.env.FORGEAX_SHARED_APP_INPUTS_MANIFEST,
    });
  await cp(resolve(import.meta.dirname, '../../../../templates/empty'), root, {
    recursive: true,
    filter: (source) => !/(^|[\\/])(node_modules|dist|\.forgeax)([\\/]|$)/.test(source),
  });
  await mkdir(resolve(root, 'assets/play'), { recursive: true });
  await mkdir(resolve(root, 'scripts'), { recursive: true });
  // A game resolves its installed Engine, so Vite crawls the Engine runtime dependencies.
  await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
  await symlink(
    resolve(import.meta.dirname, '../../../engine'),
    resolve(root, 'node_modules/@forgeax/engine'),
    'dir',
  );
  const manifest = JSON.parse(await readFile(resolve(root, 'forge.json'), 'utf8'));
  await Promise.all([
    writeFile(resolve(root, 'assets/play/play.pack.ts'), PACK),
    writeFile(resolve(root, 'assets/play/game.ts'), GAME),
    writeFile(resolve(root, 'scripts/presses.mjs'), script(2)),
    writeFile(
      resolve(root, 'forge.json'),
      `${JSON.stringify({
        ...(process.env.FORGEAX_BROWSER_CI_LIGHTWEIGHT === '1'
          ? withoutEngineContentLibrary(manifest)
          : manifest),
        roots: { engine: guid('plugin/game') },
      })}\n`,
    ),
  ]);
});

afterAll(async () => {
  if (root === '') return;
  await liveDevControl(root, 'stop').catch(() => undefined);
  await rm(temporaryRoot, { recursive: true, force: true });
});

const SESSION_E2E_TIMEOUT_MS = Number(process.env.FORGEAX_PLAY_E2E_TIMEOUT_MS ?? 600_000);

it(
  'plays in the reloaded page of the running dev owner and leaves the owner running',
  async () => {
    const began = performance.now();
    const phase = (name: string) =>
      process.stderr.write(
        `[play-session-phase] ${JSON.stringify({ phase: name, elapsedMs: Math.round(performance.now() - began) })}\n`,
      );
    const options = { root, script: 'scripts/presses.mjs', progress: false, detail: true };
    phase('absent-session');
    const absent = await playCommand({ ...options, session: true });
    expect(absent).toMatchObject({
      ok: false,
      error: { code: 'play-not-ready', detail: { reason: 'session-unavailable' } },
    });

    phase('start-owner');
    const pid = await ensureOwner();
    const browsers = ownerBrowsers(pid);
    expect(browsers.length).toBeGreaterThan(0);
    const initial = await projectGenerations(pid);
    expect(initial).toHaveLength(1);
    expect(initial[0]?.url).toEqual(expect.any(String));

    phase('session-play');
    const warm = await playCommand({ ...options, session: true });
    expect(warm, JSON.stringify(warm)).toMatchObject({
      ok: true,
      value: { mode: 'session', returned: { presses: 2 } },
    });
    const warmReport = await readReport();
    // An edited script runs on the next session play, again from a fresh page.
    await writeFile(resolve(root, 'scripts/presses.mjs'), script(3));
    phase('edited-script-play');
    const edited = await playCommand({ ...options, session: true });
    expect(edited, JSON.stringify(edited)).toMatchObject({
      ok: true,
      value: { mode: 'session', returned: { presses: 3 } },
    });
    const editedReport = await readReport();
    // Unchanged project inputs replace only the page.
    expect(await projectGenerations(pid)).toEqual(initial);
    // An ordinary game source edit refreshes the project in-place.
    await writeFile(
      resolve(root, 'assets/play/game.ts'),
      GAME.replace('const state = { presses: 0 };', 'const state = { presses: 0, edition: 2 };'),
    );
    phase('edited-game-play');
    const rebuilt = await playCommand({ ...options, session: true });
    expect(rebuilt, JSON.stringify(rebuilt)).toMatchObject({
      ok: true,
      value: { mode: 'session', returned: { presses: 3, edition: 2 } },
    });
    const rebuiltReport = await readReport();
    const refreshed = await projectGenerations(pid);
    expect(refreshed.slice(0, initial.length)).toEqual(initial);
    expect(refreshed.length).toBeGreaterThan(initial.length);
    for (const latest of refreshed.slice(initial.length)) {
      expect(latest.inPlace).toBe(true);
      expect(latest.url).toBe(initial[0]?.url);
      expect(latest.generation).toBeGreaterThan(initial[0]?.generation);
    }
    // Both plays reused the owner's browser, and the owner still serves live commands.
    expect(ownerBrowsers(pid)).toEqual(browsers);
    process.stderr.write(
      `play session timings: ${JSON.stringify({
        session: warmReport.timings,
        sessionEdited: editedReport.timings,
        sessionRebuilt: rebuiltReport.timings,
      })}\n`,
    );
  },
  SESSION_E2E_TIMEOUT_MS,
);

const LOOK_E2E_TIMEOUT_MS = Number(process.env.FORGEAX_LOOK_E2E_TIMEOUT_MS ?? 600_000);

it(
  'looks at the edited revision in the warm browser and reports its pixels',
  async () => {
    const pid = await ensureOwner();
    const browsers = ownerBrowsers(pid);
    expect(browsers.length).toBeGreaterThan(0);

    const dark = await look();
    expect(dark.views).toHaveLength(1);
    expect(dark.views[0]?.name).toBe('01-current-game');
    // A look is the capture and its facts; it carries no verdict on the picture.
    expect(Object.keys(dark.views[0] ?? {}).sort()).toEqual([
      'height',
      'name',
      'screenshot',
      'width',
    ]);
    const darkPng = await readFile(dark.views[0]?.screenshot ?? '');
    expect(pngExtent(darkPng)).toEqual({
      width: dark.views[0]?.width,
      height: dark.views[0]?.height,
    });
    const dependencyHash = await devDependencyHash();

    // No status polling: the look itself waits for the edited revision.
    const entry = resolve(root, 'assets/play/game.ts');
    const game = await readFile(entry, 'utf8');
    const brightGame = game.replace('[0.08, 0.1, 0.14, 1]', '[0.85, 0.9, 0.95, 1]');
    expect(brightGame).not.toBe(game);
    await writeFile(entry, brightGame);
    const bright = await look();
    expect(bright.revision).not.toBe(dark.revision);
    expect(bright.waitedMs).toBeGreaterThan(0);
    expect((await readFile(bright.views[0]?.screenshot ?? '')).equals(darkPng)).toBe(false);
    // The replacement page opened in the same browser, and Vite kept the
    // dependency cache identity, so module URLs stayed stable.
    expect(ownerBrowsers(pid)).toEqual(browsers);
    expect(dependencyHash).toEqual(expect.any(String));
    expect(await devDependencyHash()).toBe(dependencyHash);

    const presets = await look({
      viewports: '400x300',
      cameras: [{ name: 'side', position: [4, 1, 0], target: [0, 0, 0] }],
      hideUi: true,
    });
    expect(presets.revision).toBe(bright.revision);
    expect(presets.views.map((view) => [view.name, view.width])).toEqual([
      ['01-400x300-side', 400],
    ]);
    // One look samples each view through that view's own camera: the same pixel is the
    // box from the front and the clear colour when the camera faces away from it.
    const sampled = await look({
      viewports: '400x300',
      cameras: [
        { name: 'front', position: [0, 0, 4], target: [0, 0, 0] },
        { name: 'away', position: [0, 0, 4], target: [0, 0, 8] },
      ],
      hideUi: true,
      samples: [[200, 150]],
      regions: [
        [200, 150, 201, 151],
        [0, 0, 400, 300],
      ],
    });
    for (const view of sampled.views) {
      const png = await readFile(view.screenshot);
      const { bytes } = parseImage(png, 'image/png', { mipmap: false }).unwrap();
      const start = (150 * 400 + 200) * 4;
      const rgb = Array.from(bytes.subarray(start, start + 3), (value) =>
        srgbChannelToLinear(value / 255),
      );
      expect(view.regions?.[0]).toMatchObject({ pixels: 1, meanLinearRgb: rgb });
      expect(view.regions?.[1]?.pixels).toBe(400 * 300);
    }
    const [front, away] = sampled.views.map((view) => view.samples?.[0]);
    expect(sampled.views.map((view) => view.samples?.length)).toEqual([1, 1]);
    expect(front).toMatchObject({ x: 200, y: 150 });
    expect(front?.entity?.ref.startsWith(`${sampled.revision}/`)).toBe(true);
    expect(away?.entity).toBeUndefined();
    // The edited clear colour is brighter than the lit box.
    expect(away?.hdr.luminance).toBeGreaterThan((front?.hdr.luminance ?? Number.NaN) * 2);
    expect(await liveDevControl(root, 'look', { regions: [[0, 0, 100_000, 1]] })).toMatchObject({
      ok: false,
      error: { code: 'live-look-region-outside-view' },
    });
    const outside = (await liveDevControl(root, 'look', { samples: [[100_000, 0]] })) as {
      readonly ok: boolean;
      readonly error?: { readonly code: string };
    };
    expect(outside).toMatchObject({ ok: false, error: { code: 'live-look-sample-outside-view' } });
    const camera = (await liveDevControl(root, 'camera/get', {})) as {
      readonly value: { readonly control: string };
    };
    expect(camera.value.control).toBe('game');
  },
  LOOK_E2E_TIMEOUT_MS,
);
