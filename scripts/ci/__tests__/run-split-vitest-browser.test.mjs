import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';
import { runGroups } from '../../lib/run-bounded-groups.mjs';
import hostFiles from '../browser-host-files.json' with { type: 'json' };
import { browserProcessCacheDir } from '../browser-process-cache.mjs';
import { createBrowserProcessPool } from '../browser-process-pool.mjs';
import {
  assignBrowserGroupsToShards,
  browserConfigForGroup,
  browserGroupIsHostOnly,
  browserGroupRequiresExclusiveRunner,
  browserGroupRunOrder,
  browserGroupWeight,
  browserProducerReadiness,
  browserTestFiles,
  canReuseBrowserProcess,
  ciBrowserShardTailSeconds,
  parseArgs,
  planBrowserGroups,
  verifyScopedBrowserFiles,
} from '../run-split-vitest-browser.mjs';

test('browser slots reuse one carrier while isolated and failed groups leave no shared carrier', async () => {
  const closed = [];
  let launched = 0;
  const pool = createBrowserProcessPool(2, async () => {
    const id = ++launched;
    return {
      wsEndpoint: () => String(id),
      close: async () => closed.push(id),
    };
  });
  const endpoints = [];
  const visit = (endpoint) => endpoints.push(endpoint);
  await runGroups({
    groups: [0, 1, 2, 3],
    concurrency: 2,
    isExclusive: (group) => group === 2,
    runGroupImpl: async (_group, _index, slot) => {
      if (slot === undefined) {
        await pool.close();
        assert.equal(closed.length, 2);
        return;
      }
      await pool.run(slot, visit);
    },
  });
  await pool.run(0, visit);
  assert.equal(endpoints.at(-1), '3');
  await assert.rejects(
    pool.run(0, () => Promise.reject(new Error('case failed'))),
    /case failed/,
  );
  assert.deepEqual(closed, [1, 2, 3]);
  await pool.close();
  assert.equal(
    canReuseBrowserProcess(['packages/runtime/src/__tests__/new-owner.browser.test.ts']),
    true,
  );
  assert.equal(
    canReuseBrowserProcess(['packages/app/__tests__/worker-policy.browser.test.ts']),
    false,
  );
  assert.equal(
    canReuseBrowserProcess(['packages/runtime/src/__tests__/compatibility-scene.browser.test.ts']),
    false,
  );
});

test('a scoped Browser invocation verifies that the changed test still owns its admitted lane', () => {
  const groups = [['first.ts'], ['changed.ts']];
  verifyScopedBrowserFiles({ 'changed.ts': 2 }, groups, [0, 2]);
  assert.throws(
    () => verifyScopedBrowserFiles({ 'changed.ts': 3 }, groups, [0, 2]),
    /scope changed/,
  );
  assert.throws(
    () => verifyScopedBrowserFiles({ 'missing.ts': 3 }, groups, [0, 2]),
    /scope changed/,
  );
});

test('local failure collection is explicit and retains four balanced complete shards', () => {
  assert.equal(parseArgs([]).continueOnFailure, false);
  const options = parseArgs([
    '--continue-on-failure',
    '--shard-strategy=balanced',
    '--shard-count=4',
    '--shard-index=3',
  ]);
  assert.equal(options.continueOnFailure, true);
  assert.equal(options.shardCount, 4);
  assert.equal(options.shardIndex, 3);
  assert.deepEqual(options.files, []);
});

test('browser host contracts never share a GPU owner group', () => {
  assert.equal(new Set(hostFiles).size, hostFiles.length);
  assert.ok(
    hostFiles.includes('packages/audio-webaudio/src/__tests__/music-transport.browser.test.ts'),
  );
  assert.ok(
    hostFiles.includes('packages/audio-webaudio/src/__tests__/acoustic-regions.browser.test.ts'),
  );
  assert.equal(browserGroupIsHostOnly([]), false);
  assert.equal(browserGroupIsHostOnly(['new-owner.browser.test.ts']), false);
  assert.equal(browserGroupIsHostOnly([...hostFiles, 'new-owner.browser.test.ts']), false);
  assert.ok(hostFiles.every((file) => browserTestFiles().includes(file)));
  for (const size of [1, 8, 24]) {
    const groups = dryRunGroups(size);
    for (const file of hostFiles) {
      const owners = groups.filter((group) => group.includes(file));
      assert.equal(owners.length, 1);
      assert.ok(
        owners[0].every((owner) => hostFiles.includes(owner)),
        owners[0].join(','),
      );
    }
  }
});

test('compatibility scene retains its native carrier policy and original 120-second owner', () => {
  const file = 'packages/runtime/src/__tests__/compatibility-scene.browser.test.ts';
  assert.equal(browserConfigForGroup([file]), 'config/vitest.webgpu-scene.config.ts');
  assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
  const config = readFileSync('config/vitest.webgpu-scene.config.ts', 'utf8');
  assert.match(config, /compatibilityLaunch\(browserLaunch, 'scene'\)/);
  assert.match(config, /testTimeout: 120_000/);
  assert.match(config, /retry: 0/);
  assert.equal(
    browserConfigForGroup(['packages/runtime/src/__tests__/new-owner.browser.test.ts']),
    'config/vitest.browser.config.ts',
  );
});

test('render worker preload uses its pinned optimizer fixture in an exclusive process', () => {
  const workerFile = 'packages/app/src/__tests__/render-worker-preload-errors.browser.test.ts';
  const transformationsFile =
    'apps/learn-render/1.getting-started/5.transformations/src/__tests__/onerror-gate.browser.test.ts';
  assert.equal(browserGroupRequiresExclusiveRunner([workerFile]), true);
  assert.equal(
    browserConfigForGroup([workerFile]),
    'config/vitest.render-preload-fixture.config.ts',
  );
  assert.equal(
    browserConfigForGroup([
      workerFile,
      'packages/runtime/src/__tests__/multi-camera.browser.test.ts',
    ]),
    'config/vitest.browser.config.ts',
  );
  assert.equal(browserGroupRequiresExclusiveRunner([transformationsFile]), true);
  for (const size of [1, 8, 24]) {
    const groups = dryRunGroups(size);
    for (const file of [workerFile, transformationsFile]) {
      assert.deepEqual(
        groups.filter((group) => group.includes(file)),
        [[file]],
      );
    }
  }
});

test('Three output, rendering and texture journeys do not share one process deadline', () => {
  const files = ['output', 'render', 'texture'].map(
    (name) => `packages/three/src/__tests__/${name}.browser.test.ts`,
  );
  for (const size of [8, 24, 1]) {
    const groups = dryRunGroups(size);
    const owners = files.map((file) => {
      const matches = groups.filter((group) => group.includes(file));
      assert.equal(matches.length, 1);
      return matches[0];
    });
    assert.equal(new Set(owners).size, files.length);
  }
  for (const file of files) assert.ok(browserGroupWeight([file]) > 5);
});

test('each Three Node input and material instance journey owns its 300-second process', () => {
  const files = ['node-inputs', 'node-material-instance'].map(
    (name) => `packages/three/src/__tests__/${name}.browser.test.ts`,
  );
  for (const size of [1, 8, 24]) {
    const groups = dryRunGroups(size);
    for (const file of files)
      assert.deepEqual(
        groups.filter((group) => group.includes(file)),
        [[file]],
      );
  }
  assert.equal(browserGroupRequiresExclusiveRunner([files[0]]), true);
  assert.deepEqual(
    files.map((file) => browserGroupWeight([file], undefined, {})),
    [225, 120],
  );
  const project = readFileSync('config/vitest-browser-project.ts', 'utf8');
  assert.equal(project.match(/include\.includes\(\s*'([^']+)'/)?.[1], files[0]);
  assert.match(
    project,
    /async configureServer\(\) \{[^}]*await threeNodeInputCommands\.prepareThreeNodeInputMaterials\(\)/,
  );
  assert.match(project, /commands: \{[^}]*\.\.\.threeNodeInputCommands/);
});

test('Three flat-shading materials retain independent Browser and Dawn deadlines', () => {
  const browser = readFileSync('packages/three/src/__tests__/texture.browser.test.ts', 'utf8');
  const dawn = readFileSync('packages/three/src/__tests__/texture.dawn.test.ts', 'utf8');
  const fixture = readFileSync('packages/three/src/__tests__/flat-shading.fixture.ts', 'utf8');
  assert.match(
    fixture,
    /flatShadingMaterialTypes\s*=\s*\[\s*'MeshLambertMaterial',\s*'MeshStandardMaterial',\s*'MeshPhysicalMaterial'/,
  );
  for (const source of [browser, dawn]) {
    assert.match(source, /it\.each\(\s*flatShadingMaterialTypes/);
    assert.match(source, /timeout:\s*120000/);
  }
  assert.match(
    browser,
    /verifyFlatShading\(rendererFor\(\),\s*renderReference,\s*saveBrowserEvidence,\s*materialType\)/,
  );
  assert.match(dawn, /verifyFlatShading\(renderer,\s*undefined,\s*undefined,\s*materialType\)/);
});

test('Three authored-light shadow journeys retain three complete independent processes', () => {
  const targets = ['directional', 'point', 'spot'].map(
    (kind) => `packages/three/src/__tests__/shadow-${kind}.browser.test.ts`,
  );
  for (const size of [8, 24, 1]) {
    const groups = dryRunGroups(size);
    assert.deepEqual(
      groups.filter((group) => group.some((file) => targets.includes(file))).sort(),
      targets.map((target) => [target]).sort(),
    );
  }
  assert.ok(targets.every((target) => browserGroupWeight([target]) > 5));
  const directional = readFileSync(targets[0], 'utf8');
  assert.match(directional, /describe\.sequential/);
  assert.equal((directional.match(/\bit\(/g) ?? []).length, 3);
  assert.equal((directional.match(/timeout:\s*240000/g) ?? []).length, 3);
  assert.match(directional, /afterAll\(async \(\) => journey\.dispose\(\), 120000\)/);
});

test('complete directional and spot shadow journeys drain competing browser groups', () => {
  for (const kind of ['directional', 'spot']) {
    const file = `packages/three/src/__tests__/shadow-${kind}.browser.test.ts`;
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true, file);
  }
});

test('Three mixed native shadows start in a fresh browser and drain neighboring work', () => {
  const file = 'packages/three/src/__tests__/interop.browser.test.ts';
  assert.deepEqual(
    dryRunGroups(8).filter((group) => group.includes(file)),
    [[file]],
  );
  assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
});

test('Standard WebGL2 cluster lighting runs in a fresh browser without neighboring GPU groups', () => {
  const file = 'packages/runtime/src/__tests__/standard-cluster-webgl2.browser.test.ts';
  for (const size of [1, 8, 24]) {
    assert.deepEqual(
      dryRunGroups(size).filter((group) => group.includes(file)),
      [[file]],
    );
  }
  assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
});

test('both complete shadow alpha material journeys keep independent exclusive processes', () => {
  const files = ['shadow-alpha', 'shadow-alpha-standard'].map(
    (name) => `packages/three/src/__tests__/${name}.browser.test.ts`,
  );
  for (const file of files) {
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
    for (const size of [1, 8, 24]) {
      assert.deepEqual(
        dryRunGroups(size).filter((group) => group.includes(file)),
        [[file]],
      );
    }
  }
  assert.match(readFileSync(files[0], 'utf8'), /testShadowAlpha\('basic'\)/);
  assert.match(readFileSync(files[1], 'utf8'), /testShadowAlpha\('standard'\)/);
  const fixture = readFileSync('packages/three/src/__tests__/shadow-alpha.fixture.ts', 'utf8');
  assert.match(fixture, /timeout:\s*180000/);
  assert.match(fixture, /measure\('opaque', 60\)/);
  assert.match(fixture, /await verifyReplay\(capture, label\)/);
  assert.match(fixture, /replays\.queue\(capture, label\)/);
  assert.match(fixture, /expect\(replayCount\)\.toBe\(10\)/);
  assert.match(fixture, /await replays\.complete\(\)/);
});

test('complete shadow quality matrices own exclusive browser processes', () => {
  for (const name of [
    'cube-plane-shadow-contact',
    'cube-plane-shadow-contact-deferred',
    'curved-shadow-receiver',
  ]) {
    const file = `packages/runtime/src/__tests__/${name}.browser.test.ts`;
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
    for (const size of [1, 8, 24]) {
      assert.deepEqual(
        dryRunGroups(size).filter((group) => group.includes(file)),
        [[file]],
      );
    }
  }
});

test('native UI control oracles own the foreground without competing pages', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'forgeax-browser-focus-'));
  const fixture = join(temporary, 'vitest.mjs');
  writeFileSync(
    fixture,
    'console.log(JSON.stringify({args:process.argv.slice(2),background:process.env.FORGEAX_BROWSER_BACKGROUND}));',
  );
  const module = new URL('../run-split-vitest-browser.mjs', import.meta.url).href;
  const program = `import { runGroup } from ${JSON.stringify(module)};
    await runGroup({cliPath:process.argv[1],group:JSON.parse(process.argv[2]),groupIndex:1,groupCount:1,maxWorkers:2});`;
  try {
    for (const name of ['select-defaults', 'range']) {
      const file = `packages/ui-blitz/src/__tests__/${name}.browser.test.ts`;
      assert.equal(browserGroupRequiresExclusiveRunner([file]), true, file);
      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', program, fixture, JSON.stringify([file])],
        {
          encoding: 'utf8',
          timeout: 5000,
          env: { ...process.env, FORGEAX_LOCAL_GPU_LEASE: '0', FORGEAX_BROWSER_BACKGROUND: '1' },
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const receipt = JSON.parse(result.stdout.trim());
      assert.equal(receipt.background, '0');
      assert.ok(receipt.args.includes('--maxWorkers=1'));
      assert.ok(receipt.args.includes('--no-file-parallelism'));
      const prefix = '[browser-gate] process-start ';
      const line = result.stderr.split('\n').find((value) => value.startsWith(prefix));
      assert.equal(JSON.parse(line.slice(prefix.length)).timeoutMs, 300_000);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('host groups keep their deadline and start without Python or a GPU lease', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'forgeax-browser-host-'));
  const fixture = join(temporary, 'vitest.mjs');
  writeFileSync(fixture, 'console.log(JSON.stringify(process.argv.slice(2)));');
  const module = new URL('../run-split-vitest-browser.mjs', import.meta.url).href;
  const program = `import { runGroup } from ${JSON.stringify(module)};
    await runGroup({cliPath:process.argv[1],group:JSON.parse(process.argv[2]),groupIndex:1,groupCount:1,maxWorkers:1});`;
  try {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', program, fixture, JSON.stringify(hostFiles.slice(0, 1))],
      {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, PATH: temporary, FORGEAX_LOCAL_GPU_LEASE: '1' },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /config\/vitest.browser-host.config.ts/);
    assert.doesNotMatch(result.stderr, /\[local-gpu\]/);
    const prefix = '[browser-gate] process-start ';
    const line = result.stderr.split('\n').find((value) => value.startsWith(prefix));
    assert.equal(JSON.parse(line.slice(prefix.length)).timeoutMs, 300_000);
    // Windows uses its absolute PowerShell holder, so hiding Python cannot
    // reject native admission there. Its real holder/lease controls live in
    // local-gpu-lease.test.mjs; this negative checks the POSIX Python route.
    if (process.platform === 'win32') return;
    const native = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        program,
        fixture,
        JSON.stringify(['packages/runtime/src/__tests__/multi-camera.browser.test.ts']),
      ],
      {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, PATH: temporary, FORGEAX_LOCAL_GPU_LEASE: '1' },
      },
    );
    assert.equal(native.status, 1);
    assert.match(native.stderr, /ENOENT|POSIX/);
    assert.doesNotMatch(native.stdout, /config\/vitest.browser.config.ts/);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('completed browser attempts retire only their own optimizer cache on pass and failure', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'forgeax-browser-cache-'));
  const fixture = join(temporary, 'vitest.mjs');
  const cacheModule = new URL('../browser-process-cache.mjs', import.meta.url).href;
  const module = new URL('../run-split-vitest-browser.mjs', import.meta.url).href;
  const neighbor = browserProcessCacheDir(process.cwd(), process.pid);
  mkdirSync(neighbor, { recursive: true });
  writeFileSync(join(neighbor, 'live-owner'), 'preserve');
  writeFileSync(
    fixture,
    `import {mkdirSync,writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    import {browserProcessCacheDir} from ${JSON.stringify(cacheModule)};
    const cache=browserProcessCacheDir(process.cwd(),process.pid);
    mkdirSync(join(cache,'host'),{recursive:true});
    mkdirSync(join(cache,'renderer'),{recursive:true});
    writeFileSync(join(cache,'host','compiled'),'host');
    writeFileSync(join(cache,'renderer','compiled'),'renderer');
    console.log('owned-cache='+JSON.stringify({pid:process.pid,cache}));
    if (process.env.FORGEAX_CACHE_FIXTURE_EXIT === '1') console.error('Browser connection was closed');
    process.exitCode=Number(process.env.FORGEAX_CACHE_FIXTURE_EXIT);`,
  );
  const program = `import {runGroup} from ${JSON.stringify(module)};
    await runGroup({cliPath:process.argv[1],group:JSON.parse(process.argv[2]),groupIndex:1,groupCount:1,maxWorkers:1});`;
  try {
    for (const exit of [0, 1]) {
      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', program, fixture, JSON.stringify(hostFiles.slice(0, 1))],
        {
          encoding: 'utf8',
          timeout: 5000,
          env: { ...process.env, FORGEAX_CACHE_FIXTURE_EXIT: String(exit) },
        },
      );
      assert.equal(result.status, exit, result.stderr);
      assert.equal(
        result.stdout.split('\n').filter((line) => line.startsWith('owned-cache=')).length,
        1,
        'a failed group must remain failed without a second process',
      );
      const line = result.stdout.split('\n').find((line) => line.startsWith('owned-cache='));
      assert.ok(line, result.stderr);
      const owned = JSON.parse(line.slice('owned-cache='.length));
      assert.notEqual(owned.pid, process.pid);
      assert.equal(owned.cache, browserProcessCacheDir(process.cwd(), owned.pid));
      assert.throws(() => readFileSync(join(owned.cache, 'host', 'compiled')), { code: 'ENOENT' });
      assert.throws(() => readFileSync(join(owned.cache, 'renderer', 'compiled')), {
        code: 'ENOENT',
      });
      assert.equal(readFileSync(join(neighbor, 'live-owner'), 'utf8'), 'preserve');
    }
  } finally {
    rmSync(neighbor, { recursive: true, force: true });
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('host guard rejects graphics before native acquisition and preserves 2D canvas', () => {
  let acquisitions = 0;
  class Canvas {
    getContext(kind) {
      acquisitions++;
      return kind;
    }
  }
  class Offscreen {
    getContext(kind) {
      acquisitions++;
      return kind;
    }
  }
  const navigator = {
    gpu: {
      requestAdapter() {
        acquisitions++;
      },
    },
  };
  runInNewContext(readFileSync('config/browser-host-guard.mjs', 'utf8'), {
    navigator,
    HTMLCanvasElement: Canvas,
    OffscreenCanvas: Offscreen,
  });
  assert.throws(() => navigator.gpu.requestAdapter(), /host contract requested graphics/);
  for (const canvas of [new Canvas(), new Offscreen()]) {
    for (const kind of ['webgpu', 'webgl', 'webgl2', 'experimental-webgl']) {
      for (const argument of [kind, Object(kind), { [Symbol.toPrimitive]: () => kind }])
        assert.throws(() => canvas.getContext(argument), /host contract requested graphics/);
    }
  }
  assert.equal(acquisitions, 0);
  assert.equal(new Canvas().getContext('2d'), '2d');
  assert.equal(acquisitions, 1);
  let conversions = 0;
  assert.equal(
    new Offscreen().getContext({
      [Symbol.toPrimitive](hint) {
        assert.equal(hint, 'string');
        conversions++;
        return '2d';
      },
    }),
    '2d',
  );
  assert.equal(conversions, 1);
  assert.equal(acquisitions, 2);
  assert.throws(() => new Canvas().getContext(Symbol('webgl')), /Cannot convert a Symbol/);
  assert.equal(acquisitions, 2);
});

test('Preview child execution receives its documented preparation deadline', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'forgeax-browser-deadline-'));
  const fixture = join(temporary, 'vitest.mjs');
  writeFileSync(fixture, "process.stdout.write('coordinator child completed\\n');");
  const module = new URL('../run-split-vitest-browser.mjs', import.meta.url).href;
  const program = `import { runGroup } from ${JSON.stringify(module)};
    await runGroup({cliPath:process.argv[1],group:JSON.parse(process.argv[2]),groupIndex:1,groupCount:1,maxWorkers:1});`;
  try {
    for (const [file, expected] of [
      ['apps/preview/__tests__/preview.browser.test.ts', 420_000],
      ['packages/runtime/src/__tests__/multi-camera.browser.test.ts', 300_000],
      ['packages/runtime/src/__tests__/multi-camera-publication.browser.test.ts', 300_000],
      ['packages/runtime/src/__tests__/multi-camera-vfx.browser.test.ts', 300_000],
      ['packages/runtime/src/__tests__/solar-atmosphere-calibration.browser.test.ts', 300_000],
      ['packages/runtime/src/__tests__/solar-atmosphere-fog-time.browser.test.ts', 300_000],
      ['packages/runtime/src/__tests__/solar-atmosphere-mesh-occlusion.browser.test.ts', 300_000],
      [
        'packages/runtime/src/__tests__/solar-atmosphere-transparent-forward.browser.test.ts',
        300_000,
      ],
      [
        'packages/runtime/src/__tests__/solar-atmosphere-transparent-deferred.browser.test.ts',
        300_000,
      ],
    ]) {
      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', program, fixture, JSON.stringify([file])],
        { encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr);
      const prefix = '[browser-gate] process-start ';
      const line = result.stderr.split('\n').find((value) => value.startsWith(prefix));
      assert.ok(line, 'the real coordinator must start its bounded child');
      assert.equal(JSON.parse(line.slice(prefix.length)).timeoutMs, expected);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('native worker asset-owner loss receives isolation without changing other browser headers', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'forgeax-browser-isolation-'));
  const fixture = join(temporary, 'vitest.mjs');
  writeFileSync(fixture, 'console.log(process.env.FORGEAX_BROWSER_CROSS_ORIGIN_ISOLATED);');
  const module = new URL('../run-split-vitest-browser.mjs', import.meta.url).href;
  const program = `import { runGroup } from ${JSON.stringify(module)};
    await runGroup({cliPath:process.argv[1],group:JSON.parse(process.argv[2]),groupIndex:1,groupCount:1,maxWorkers:1});`;
  try {
    for (const [file, isolated] of [
      ['packages/app/__tests__/engine-worker-asset-loss.browser.test.ts', '1'],
      ['packages/app/__tests__/worker-policy.browser.test.ts', '1'],
      ['packages/app/__tests__/render-worker.browser.test.ts', '0'],
    ]) {
      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', program, fixture, JSON.stringify([file])],
        { encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), isolated);
      const prefix = '[browser-gate] process-start ';
      const line = result.stderr.split('\n').find((value) => value.startsWith(prefix));
      assert.ok(line, 'the official coordinator starts the bounded native child');
      assert.equal(JSON.parse(line.slice(prefix.length)).timeoutMs, 300_000);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('lighting-channel sources and writers conserve both paths in bounded batches', () => {
  const groups = dryRunGroups();
  const files = groups.flat();
  for (const mode of ['world', 'publication'])
    for (const receiver of ['rigid', 'skin'])
      for (const renderPath of ['forward', 'deferred']) {
        const file = `packages/runtime/src/__tests__/lighting-channels-${mode}-${receiver}-${renderPath}.browser.test.ts`;
        assert.equal(files.filter((candidate) => candidate === file).length, 1);
        assert.ok(groups.find((group) => group.includes(file)).length <= 4);
        assert.match(readFileSync(file, 'utf8'), /timeout: 300_000/);
      }
  for (const mode of ['world'])
    for (const receiver of ['sections', 'instances', 'transparent', 'physical']) {
      const file = `packages/runtime/src/__tests__/lighting-channels-${mode}-${receiver}.browser.test.ts`;
      assert.equal(files.filter((candidate) => candidate === file).length, 1);
      assert.ok(groups.find((group) => group.includes(file)).length <= 4);
      assert.match(readFileSync(file, 'utf8'), /timeout: 300_000/);
      assert.ok(
        readFileSync(file, 'utf8').includes(
          `runChannelBrowserCase('${mode}', '${receiver}', 'both')`,
        ),
      );
    }
  assert.equal(
    files.includes('packages/runtime/src/__tests__/lighting-channels.browser.test.ts'),
    false,
  );
  assert.match(
    readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8'),
    /const browserGroupTimeoutMs = 300_000;/,
  );
});

test('short renderer deadlines own an exclusive runner without serializing ordinary groups', () => {
  for (const file of [
    'packages/three/src/__tests__/features-1.browser.test.ts',
    'packages/render/src/__tests__/managed-material-runtime.browser.test.ts',
    'packages/runtime/src/__tests__/barrel-distortion-zero-size.browser.test.ts',
    'packages/runtime/src/__tests__/clamp-to-last.e2e.browser.test.ts',
    'packages/runtime/src/__tests__/single-source-skybox.browser.test.ts',
    'apps/learn-render/1.getting-started/4.textures/src/__tests__/onerror-gate.browser.test.ts',
  ]) {
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
    assert.deepEqual(
      dryRunGroups().filter((group) => group.includes(file)),
      [[file]],
    );
  }
  assert.equal(browserGroupRequiresExclusiveRunner([]), false);
});

test('each Three Surface expression case owns an exclusive process', () => {
  const files = [
    'packages/three/src/__tests__/surface-expression.browser.test.ts',
    'packages/three/src/__tests__/surface-expression-unlit.browser.test.ts',
    'packages/three/src/__tests__/surface-expression-roughness.browser.test.ts',
  ];
  const specialLights = 'packages/three/src/__tests__/special-lights.browser.test.ts';
  const groups = dryRunGroups();
  for (const file of files) {
    assert.deepEqual(
      groups.filter((group) => group.includes(file)),
      [[file]],
    );
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
    assert.ok(browserGroupWeight([file]) >= 150);
  }
  assert.equal(groups.flat().filter((member) => member === specialLights).length, 1);
});

test('the measured video benchmark keeps neighboring render groups outside its memory window', () => {
  assert.equal(
    browserGroupRequiresExclusiveRunner([
      'packages/runtime/src/__tests__/external-texture-perf.browser.test.ts',
    ]),
    true,
  );
  assert.equal(
    browserGroupRequiresExclusiveRunner([
      'packages/runtime/src/__tests__/wave1-rendering-p0.browser.test.ts',
      'packages/runtime/src/__tests__/wave1-rendering-materials.browser.test.ts',
      'packages/ui/src/preview/__tests__/capture-determinism.browser.test.ts',
    ]),
    false,
    'ordinary render groups retain concurrency outside the benchmark',
  );
});

test('the measured color-lighting visual group gets an exclusive runner slot', () => {
  const target =
    'apps/parity/color-lighting/src/visual/__tests__/vertex-color-visual.browser.test.ts';
  const groups = dryRunGroups();
  const ownerGroups = groups.filter((group) => group.includes(target));

  assert.equal(ownerGroups.length, 1, 'the visual owner stays in exactly one group');
  assert.equal(ownerGroups[0].length, 8, 'the measured owner keeps its full existing group');
  assert.equal(browserGroupRequiresExclusiveRunner(ownerGroups[0]), true);
});

test('the complete nine-light owner drains competing browser groups', () => {
  const file = 'packages/runtime/src/__tests__/light-casters-9-light.browser.test.ts';
  assert.deepEqual(
    dryRunGroups().filter((group) => group.includes(file)),
    [[file]],
  );
  assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
  assert.equal(
    browserGroupRequiresExclusiveRunner([
      'packages/render/src/publication/__tests__/canvas.browser.test.ts',
    ]),
    false,
    'ordinary groups keep their existing concurrency',
  );
});

test('dense Renderer owners retain singleton groups with exclusive runner admission', () => {
  const groups = dryRunGroups();
  for (const file of [
    'packages/runtime/src/__tests__/compatibility-scene.browser.test.ts',
    'packages/runtime/src/__tests__/lighting-channels-views-world.browser.test.ts',
    'packages/runtime/src/__tests__/lighting-channels-views-publication.browser.test.ts',
    'packages/runtime/src/__tests__/ies-local-lights.browser.test.ts',
    'packages/runtime/src/__tests__/ies-local-lights-publication.browser.test.ts',
    'packages/runtime/src/__tests__/wave1-shadow-diagnostic.browser.test.ts',
    'packages/app/__tests__/engine-worker-asset-loss.browser.test.ts',
    'packages/app/__tests__/render-worker-tiles.browser.test.ts',
    'packages/app/__tests__/render-worker-deformation.browser.test.ts',
    'packages/app/__tests__/render-worker-contract.browser.test.ts',
  ]) {
    const owners = groups.filter((group) => group.includes(file));
    assert.deepEqual(owners, [[file]], 'retain the complete existing owner exactly once');
    assert.equal(browserGroupRequiresExclusiveRunner(owners[0]), true, file);
  }
});

test('each complete multi-camera transport journey retains an exclusive native process', () => {
  const groups = dryRunGroups();
  for (const file of [
    'packages/runtime/src/__tests__/multi-camera.browser.test.ts',
    'packages/runtime/src/__tests__/multi-camera-publication.browser.test.ts',
    'packages/runtime/src/__tests__/multi-camera-vfx.browser.test.ts',
  ]) {
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true, file);
    assert.deepEqual(
      groups.filter((group) => group.includes(file)),
      [[file]],
      file,
    );
  }
});

test('multi-camera and alpha-shadow replay owners drain competing native devices', () => {
  const groups = dryRunGroups();
  for (const file of [
    'packages/runtime/src/__tests__/multi-camera.browser.test.ts',
    'packages/three/src/__tests__/shadow-alpha.browser.test.ts',
  ]) {
    assert.deepEqual(
      groups.filter((group) => group.includes(file)),
      [[file]],
    );
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true, file);
  }
});

test('nested render-worker preload failures own a fresh exclusive browser process', () => {
  const target = 'packages/app/src/__tests__/render-worker-preload-errors.browser.test.ts';
  const groups = dryRunGroups();
  assert.deepEqual(
    groups.filter((group) => group.includes(target)),
    [[target]],
  );
  assert.equal(browserGroupRequiresExclusiveRunner([target]), true);
});

test('the complete environment presentation owner keeps its original deadline in a fresh process', () => {
  const target = 'packages/runtime/src/__tests__/image-environment-presentation.browser.test.ts';
  const expected = [
    ...browserTestFiles(),
    'packages/rhi-webgpu/src/__tests__/r32float-capability-generation.integration.test.ts',
  ].sort();
  for (const groupSize of [4, 8, 16]) {
    const groups = dryRunGroups(groupSize);
    assert.deepEqual(groups.flat().sort(), expected, 'all browser owners remain scheduled once');
    assert.deepEqual(
      groups.filter((group) => group.includes(target)),
      [[target]],
    );
    for (const neighbor of ['framebuffer-snapshot', 'light-casters-9-light', 'material-mrt']) {
      assert.equal(
        groups.flat().filter((file) => file.endsWith(`/${neighbor}.browser.test.ts`)).length,
        1,
      );
    }
  }
  assert.equal(
    browserGroupRequiresExclusiveRunner([target]),
    true,
    'the complete measured environment owner drains neighboring groups',
  );
});

test('floating harness experiments stay outside the Engine browser roster', () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-roster-'));
  try {
    const engine = 'packages/render/src/__tests__/owner.browser.test.ts';
    const experiment = '.forgeax-harness/solo/example/evidence/probe.browser.test.ts';
    for (const file of [engine, experiment]) {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), '');
    }
    assert.deepEqual(browserTestFiles(root), [engine]);
    const config = readFileSync('config/vitest-browser-project.ts', 'utf8');
    assert.ok(config.includes("'**/.forgeax-harness/**'"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const dryRunGroupCache = new Map();

function dryRunGroups(groupSize = 8) {
  if (dryRunGroupCache.has(groupSize)) return structuredClone(dryRunGroupCache.get(groupSize));
  const result = spawnSync(
    process.execPath,
    [
      'scripts/ci/run-split-vitest-browser.mjs',
      '--dry-run',
      `--group-size=${groupSize}`,
      '--shard-count=1',
      '--shard-index=0',
    ],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  const groups = result.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(line.indexOf(': ') + 2).split(', '));
  dryRunGroupCache.set(groupSize, groups);
  return structuredClone(groups);
}

test('browser discovery preserves repository-relative exclusions while retaining Engine owners', () => {
  const root = mkdtempSync(join(tmpdir(), 'forgeax-browser-discovery-'));
  const admitted = ['apps/demo/example.browser.test.ts', 'packages/render/example.browser.test.ts'];
  const excluded = [
    '.forgeax-harness/experiments/probe.browser.test.ts',
    'apps/hello/entity-visibility/src/__tests__/visibility.browser.test.ts',
    'docs/reports/roi25/raw/frozen-source/packages/runtime/src/__tests__/subsurface.browser.test.ts',
  ];
  try {
    for (const file of [...admitted, ...excluded]) {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), '');
    }
    assert.deepEqual(browserTestFiles(root).sort(), admitted);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('browser discovery skips owned native build outputs without hiding a source directory named target', () => {
  const root = mkdtempSync(join(tmpdir(), 'forgeax-browser-generated-'));
  const owners = ['packages/render/target/owner.browser.test.ts'];
  const generated = [
    'packages/wgpu-wasm/target/generated.browser.test.ts',
    'packages/dawn-node/.native-build/generated.browser.test.ts',
  ];
  try {
    for (const file of [...owners, ...generated]) {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), '');
    }
    assert.deepEqual(browserTestFiles(root), owners);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SSAO onerror gate keeps a bounded lavapipe cold-start budget', () => {
  const source = readFileSync(
    'apps/learn-render/5.advanced-lighting/9.ssao/src/__tests__/onerror-gate.browser.test.ts',
    'utf8',
  );
  assert.match(source, /onerrorGate\('learn-render 5\.9 ssao',[\s\S]*90_000\)/);
});

test('hello triangle retains its bootstrap deadline in a fresh process', () => {
  const target =
    'apps/learn-render/1.getting-started/2.hello-triangle/src/__tests__/onerror-gate.browser.test.ts';
  const expected = [
    ...browserTestFiles(),
    'packages/rhi-webgpu/src/__tests__/r32float-capability-generation.integration.test.ts',
  ].sort();
  for (const groupSize of [4, 8, 16]) {
    const groups = dryRunGroups(groupSize);
    assert.deepEqual(groups.flat().sort(), expected);
    assert.deepEqual(
      groups.filter((group) => group.includes(target)),
      [[target]],
    );
  }
  const source = readFileSync(target, 'utf8');
  assert.match(source, /const GATE_TIMEOUT_MS = 30_000;/);
  assert.match(
    source,
    /bootstrapDeadline = performance\.now\(\) \+ GATE_TIMEOUT_MS - GATE_SETTLE_MARGIN_MS;/,
  );
  assert.match(source, /\}, GATE_TIMEOUT_MS\);/);
});

test('preview browser owners are isolated from ordinary bounded groups', () => {
  const groups = dryRunGroups();
  const previewGroup = groups.find((group) =>
    group.some((file) => file.startsWith('apps/preview/')),
  );
  assert.ok(previewGroup);
  assert.deepEqual(previewGroup, ['apps/preview/__tests__/preview.browser.test.ts']);

  const regularGroups = groups.filter((group) => group !== previewGroup);
  assert.ok(regularGroups.every((group) => group.length <= 8));

  const files = groups.flat();
  assert.equal(new Set(files).size, files.length, 'a browser test may belong to only one group');
});

test('all five complete solar scenes conserve the roster and bounded fresh processes', () => {
  const targets = [
    'packages/runtime/src/__tests__/solar-atmosphere-calibration.browser.test.ts',
    'packages/runtime/src/__tests__/solar-atmosphere-fog-time.browser.test.ts',
    'packages/runtime/src/__tests__/solar-atmosphere-mesh-occlusion.browser.test.ts',
    'packages/runtime/src/__tests__/solar-atmosphere-transparent-forward.browser.test.ts',
    'packages/runtime/src/__tests__/solar-atmosphere-transparent-deferred.browser.test.ts',
  ];
  const target = targets[0];
  const replay = 'packages/runtime/src/__tests__/volumetric-fog-world-time.browser.test.ts';
  const r32float =
    'packages/rhi-webgpu/src/__tests__/r32float-capability-generation.integration.test.ts';
  const groups = dryRunGroups();
  const files = groups.flat();
  const expectedFiles = [...browserTestFiles(), r32float].sort();

  assert.deepEqual([...files].sort(), expectedFiles, 'browser roster must be conserved exactly');
  for (const owner of targets) {
    assert.equal(files.filter((file) => file === owner).length, 1);
    assert.deepEqual(
      groups.filter((group) => group.includes(owner)),
      [[owner]],
    );
    assert.equal(browserGroupRequiresExclusiveRunner([owner]), true);
  }
  assert.deepEqual(
    groups.filter((group) => group.includes(replay)),
    [[replay]],
    'the complete equal-time replay must own a fresh process under its original deadlines',
  );

  assert.equal(browserGroupRequiresExclusiveRunner([target]), true);

  const assignment = assignBrowserGroupsToShards(groups, 4, 'balanced');
  const totals = [0, 0, 0, 0];
  for (const [index, group] of groups.entries())
    totals[assignment[index]] += browserGroupWeight(group);
  assert.ok(Math.max(...totals) - Math.min(...totals) < 60, `imbalanced seconds: ${totals}`);
});

for (const target of [
  'packages/runtime/src/__tests__/material-publication.browser.test.ts',
  'packages/runtime/src/__tests__/render-publication.browser.test.ts',
  'packages/runtime/src/__tests__/standard-gbuffer-replay.browser.test.ts',
  'packages/runtime/src/__tests__/canvas-texture.browser.test.ts',
  'packages/runtime/src/__tests__/lod-transition.browser.test.ts',
  'packages/runtime/src/__tests__/barrel-distortion-output.browser.test.ts',
  'packages/runtime/src/__tests__/barrel-distortion-zero-size.browser.test.ts',
  'packages/runtime/src/__tests__/clamp-to-last.e2e.browser.test.ts',
  'packages/runtime/src/__tests__/single-source-skybox.browser.test.ts',
  'packages/runtime/src/__tests__/external-texture-perf.browser.test.ts',
  'packages/runtime/src/__tests__/multi-camera.browser.test.ts',
  'packages/render/src/__tests__/ssr-gpu-dispatch.browser.test.ts',
]) {
  test(`${target} keeps its complete journey in a bounded singleton`, () => {
    const expectedFiles = [
      ...browserTestFiles(),
      'packages/rhi-webgpu/src/__tests__/r32float-capability-generation.integration.test.ts',
    ].sort();
    for (const groupSize of [8, 16]) {
      const groups = dryRunGroups(groupSize);
      assert.deepEqual(groups.flat().sort(), expectedFiles, 'preserve the exact browser roster');
      assert.deepEqual(
        groups.filter((group) => group.includes(target)),
        [[target]],
        'the measured owner must not consume a shared group deadline',
      );
    }
    const runner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
    assert.match(runner, /const browserGroupTimeoutMs = 300_000;/);
  });
}

test('real multi-camera Worker capture and replacement owns a bounded browser process', () => {
  const target = 'packages/app/__tests__/render-worker-contract.browser.test.ts';
  const groups = dryRunGroups();
  assert.deepEqual(
    groups.filter((group) => group.includes(target)),
    [[target]],
  );
  assert.equal(groups.flat().filter((file) => file === target).length, 1);
});

test('runtime and ray rendering groups retain their roster within four-file process budgets', () => {
  const expected = [
    ...browserTestFiles(),
    'packages/rhi-webgpu/src/__tests__/r32float-capability-generation.integration.test.ts',
  ].sort();
  for (const groupSize of [8, 16]) {
    const groups = dryRunGroups(groupSize);
    assert.deepEqual(groups.flat().sort(), expected);
    for (const group of groups) {
      if (
        group.some(
          (file) =>
            file.startsWith('packages/runtime/src/__tests__/') ||
            file.startsWith('packages/render/src/__tests__/raytracing/'),
        )
      ) {
        assert.ok(group.length <= 4, `runtime group exceeds its process budget: ${group}`);
        if (group.length > 1)
          assert.ok(
            browserGroupWeight(group) <= 150,
            `serial group leaves too little room inside the 300-second deadline: ${group}`,
          );
      }
    }
  }
});

test('renderer construction owners retain dedicated process boundaries', () => {
  const groups = dryRunGroups();
  const lifecycleHeavy = groups.filter((group) =>
    group.some((file) =>
      /apps\/learn-render\/5\.advanced-lighting\/(?:6\.hdr|7\.bloom|8\.deferred-shading|9\.ssao)\/src\/__tests__\/onerror-gate\.browser\.test\.ts$/.test(
        file,
      ),
    ),
  );
  assert.equal(lifecycleHeavy.length, 4);
  assert.ok(lifecycleHeavy.every((group) => group.length === 1));
  assert.deepEqual(
    lifecycleHeavy
      .map(
        (group) =>
          group[0]?.match(
            /5\.advanced-lighting\/(?:6\.hdr|7\.bloom|8\.deferred-shading|9\.ssao)\//,
          )?.[0],
      )
      .sort(),
    [
      '5.advanced-lighting/6.hdr/',
      '5.advanced-lighting/7.bloom/',
      '5.advanced-lighting/8.deferred-shading/',
      '5.advanced-lighting/9.ssao/',
    ],
  );
  assert.equal(
    lifecycleHeavy.filter((group) => group.some((file) => file.includes('/7.bloom/'))).length,
    1,
  );
  const thinWrapper = 'packages/app/__tests__/thin-wrapper.browser.test.ts';
  assert.deepEqual(
    groups.filter((group) => group.includes(thinWrapper)),
    [[thinWrapper]],
    'the real createApp(canvas) renderer construction must start from a fresh browser process',
  );
  const browserRunner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
  assert.match(browserRunner, /thinWrapperBrowserFile/);
});

test('mocked renderer construction owns a fresh browser process', () => {
  const file = 'packages/app/__tests__/thin-wrapper-throw.browser.test.ts';
  const groups = dryRunGroups();
  assert.deepEqual(
    groups.filter((group) => group.includes(file)),
    [[file]],
    'renderer-host module mocks must not share an owner with real App/Worker construction',
  );
});

test('dynamic geometry keeps its complete journey in a fresh exclusive browser process', () => {
  const file = 'packages/runtime/src/__tests__/wave1-dynamic-geometry.browser.test.ts';
  const groups = dryRunGroups();
  assert.deepEqual(
    groups.filter((group) => group.includes(file)),
    [[file]],
  );
  assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
});

test('Wave 1 rendering owners fit within the ordinary browser group budget', () => {
  const groups = dryRunGroups();
  const water = 'packages/runtime/src/__tests__/water-mesh-visibility.browser.test.ts';
  assert.deepEqual(
    groups.filter((group) => group.includes(water)),
    [[water]],
  );
  const wave1Files = [
    'packages/runtime/src/__tests__/volumetric-fog-stability.browser.test.ts',
    'packages/runtime/src/__tests__/wave1-dynamic-geometry.browser.test.ts',
    'packages/runtime/src/__tests__/wave1-rendering-materials.browser.test.ts',
    'packages/runtime/src/__tests__/wave1-rendering-p0.browser.test.ts',
    'packages/runtime/src/__tests__/wave1-rendering-recovery.browser.test.ts',
    'packages/runtime/src/__tests__/wave1-shadow-diagnostic.browser.test.ts',
    'packages/runtime/src/__tests__/weapon-spirit-material.browser.test.ts',
    'packages/ui/src/preview/__tests__/capture-determinism.browser.test.ts',
  ];
  const wave1Groups = groups.filter((group) => group.some((file) => wave1Files.includes(file)));
  assert.ok(wave1Groups.every((group) => group.length <= 4));
  assert.deepEqual(
    wave1Groups
      .flat()
      .filter((file) => wave1Files.includes(file))
      .sort(),
    wave1Files.sort(),
    'Wave 1 long owners must be conserved in the bounded groups',
  );
});

test('large instancing acceptance owns an isolated long-lived group', () => {
  const target = 'apps/parity/instancing-static/src/__tests__/instances.browser.test.ts';
  const groups = dryRunGroups();
  assert.deepEqual(
    groups.filter((group) => group.includes(target)),
    [[target]],
  );

  const browserRunner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
  assert.match(browserRunner, /instancingStaticBrowserFile/);
  assert.match(browserRunner, /instancingStaticBrowserGroupTimeoutMs = 900_000/);
  assert.match(browserRunner, /group\.includes\(instancingStaticBrowserFile\)/);
});

test('IBL demos share one bounded on-demand producer boundary', () => {
  const groups = dryRunGroups();
  const iblFiles = [
    'apps/learn-render/6.pbr/2.ibl-irradiance/src/__tests__/onerror-gate.browser.test.ts',
    'apps/learn-render/6.pbr/3.ibl-specular/src/__tests__/onerror-gate.browser.test.ts',
  ];
  const iblGroup = groups.find((group) => group.includes(iblFiles[0]));
  assert.deepEqual(iblGroup, [
    'apps/hello/topology/src/__tests__/topology.browser.test.ts',
    ...iblFiles,
    'apps/learn-render/6.pbr/4.transmission-refraction/src/__tests__/onerror-gate.browser.test.ts',
  ]);
  assert.ok(iblFiles.every((file) => iblGroup.includes(file)));

  const browserRunner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
  assert.match(browserRunner, /iblIrradianceBrowserFile/);
  assert.match(browserRunner, /iblSpecularBrowserFile/);
  assert.equal(browserProducerReadiness(iblGroup), 'on-demand');
  assert.doesNotMatch(browserRunner, /advancedLightingSingleton/);
});

test('direct-light browser producer owns an isolated long-lived group', () => {
  const directLightFile =
    'apps/parity/color-lighting/cases/direct-light/__tests__/direct-light.browser.test.ts';
  const groups = dryRunGroups();
  assert.deepEqual(
    groups.filter((group) => group.includes(directLightFile)),
    [[directLightFile]],
  );

  const browserRunner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
  assert.match(browserRunner, /directLightBrowserFile/);
  assert.match(browserRunner, /directLightBrowserGroupTimeoutMs = 420_000/);
  assert.match(browserRunner, /group\.includes\(directLightBrowserFile\)/);
});

test('generated LOD capture and replay retain one complete browser owner', () => {
  const file = 'packages/runtime/src/__tests__/generated-lod.browser.test.ts';
  assert.deepEqual(
    dryRunGroups().filter((group) => group.includes(file)),
    [[file]],
  );
  const runner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
  assert.match(runner, /generatedLodBrowserGroupTimeoutMs = 630_000/);
  assert.match(runner, /group\.includes\(generatedLodBrowserFile\)/);
  assert.match(runner, /browserGroupTimeoutMs = 300_000/);
});

test('color-lighting capture cases stay within the regular browser budget', () => {
  const groups = dryRunGroups(16);
  const colorLightingGroups = groups.filter((group) =>
    group.some((file) => file.startsWith('apps/parity/color-lighting/cases/')),
  );
  assert.ok(colorLightingGroups.length > 1);
  assert.ok(colorLightingGroups.every((group) => group.length <= 4));
  assert.ok(
    colorLightingGroups.every((group) =>
      group.every((file) => file.startsWith('apps/parity/color-lighting/cases/')),
    ),
  );

  const files = groups.flat();
  assert.equal(new Set(files).size, files.length, 'a browser test may belong to only one group');
  const browserRunner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
  assert.match(browserRunner, /colorLightingCaseGroupSize = 4/);
});

test('asset-heavy browser owners share one on-demand Pack boundary', () => {
  const groups = dryRunGroups();
  const assetHeavyOwners = groups.filter((group) =>
    group.some((file) =>
      /apps\/learn-render\/6\.pbr\/(?:2\.ibl-irradiance|3\.ibl-specular|4\.transmission-refraction)\//.test(
        file,
      ),
    ),
  );
  assert.equal(assetHeavyOwners.length, 1);
  assert.equal(assetHeavyOwners[0].length, 4);
  assert.ok(
    assetHeavyOwners[0].includes('apps/hello/topology/src/__tests__/topology.browser.test.ts'),
  );
  assert.equal(browserProducerReadiness(assetHeavyOwners[0]), 'on-demand');
});

test('ordinary groups cook on demand while Preview requires its catalog', () => {
  assert.equal(
    browserProducerReadiness(['apps/preview/probe.test.ts'], 'on-demand'),
    'before-consume',
  );
  assert.equal(browserProducerReadiness(['packages/app/probe.test.ts']), 'on-demand');
  assert.equal(
    browserProducerReadiness(['packages/app/probe.test.ts'], 'before-consume'),
    'before-consume',
  );
});

test('Render Worker groups own the runner after repeated cgroup OOM beside a neighbor', () => {
  for (const file of [
    'packages/app/__tests__/render-worker.browser.test.ts',
    'packages/app/__tests__/render-worker-contract.browser.test.ts',
    'packages/app/__tests__/render-worker-deformation.browser.test.ts',
  ]) {
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true, file);
  }
});

test('before-consume catalog producers own the runner and are charged every lane', () => {
  const surface = ['packages/runtime/src/__tests__/surface-standard-pipeline.browser.test.ts'];
  const preview = ['apps/preview/__tests__/preview.browser.test.ts'];
  const ordinary = ['packages/runtime/src/__tests__/wave1-rendering-p0.browser.test.ts'];
  for (const group of [surface, preview]) {
    assert.equal(browserProducerReadiness(group, 'on-demand'), 'before-consume');
    assert.equal(browserGroupRequiresExclusiveRunner(group), true);
  }
  assert.equal(browserGroupRequiresExclusiveRunner(ordinary), false);
  // One exclusive group on a two-lane runner displaces as much as two equal
  // shared groups, so LPT balances it against them.
  const shared = [ordinary, ordinary];
  const assignment = assignBrowserGroupsToShards([surface, ...shared], 2, 'balanced', {
    concurrency: 2,
  });
  assert.notEqual(assignment[0], assignment[1]);
  assert.equal(assignment[1], assignment[2]);
});

test('Surface rendering and recovery each own a complete before-consume singleton', () => {
  const groups = dryRunGroups();
  for (const owner of ['pipeline', 'lifecycle']) {
    const target = `packages/runtime/src/__tests__/surface-standard-${owner}.browser.test.ts`;
    assert.deepEqual(
      groups.filter((group) => group.includes(target)),
      [[target]],
    );
    assert.equal(browserProducerReadiness([target], 'on-demand'), 'before-consume');
    assert.equal(browserGroupRequiresExclusiveRunner([target]), true);
    assert.match(readFileSync(target, 'utf8'), /timeout: 300_000/);
  }
  const runner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
  assert.match(runner, /const surfaceProvenanceBrowserGroupTimeoutMs = 360_000;/);
  assert.match(runner, /surfaceProvenance\s*\? surfaceProvenanceBrowserGroupTimeoutMs/);
  assert.match(runner, /FORGEAX_BROWSER_SURFACE_ONLY: surfaceProvenance \?/);
});

test('twenty shadow contact cases retain five independent four-filter processes', () => {
  const targets = [
    'column',
    'centimeter-1024',
    'centimeter-2048',
    'webgl2-column',
    'webgl2-centimeter',
  ].map((name) => `packages/runtime/src/__tests__/shadow-contact-${name}.browser.test.ts`);
  assert.deepEqual(
    dryRunGroups().filter((group) => group.some((file) => file.includes('/shadow-contact'))),
    targets.sort().map((target) => [target]),
  );
});

test('the complete TSR renderer journey gets its own browser process', () => {
  const target = 'packages/runtime/src/__tests__/tsr-renderer.browser.test.ts';
  assert.deepEqual(
    dryRunGroups().filter((group) => group.includes(target)),
    [[target]],
  );
});

test('TSR feedback keeps an exclusive software GPU slot for its motion-sign control', () => {
  const file = 'packages/render/src/__tests__/tsr-feedback.browser.test.ts';
  assert.deepEqual(
    dryRunGroups().filter((group) => group.includes(file)),
    [[file]],
  );
  assert.equal(browserGroupRequiresExclusiveRunner([file]), true);
});

test('Render Worker recovery and pressure keep separate complete owners', () => {
  const groups = dryRunGroups();
  for (const target of [
    'packages/app/__tests__/render-worker.browser.test.ts',
    'packages/app/__tests__/render-worker-pressure.browser.test.ts',
  ]) {
    const owners = groups.filter((group) => group.includes(target));
    assert.deepEqual(owners, [[target]], `${target} keeps its own process deadline`);
    assert.equal(browserGroupRequiresExclusiveRunner(owners[0]), true, target);
  }
});

test('Render Worker content and recovery keep bounded dedicated processes', () => {
  const groups = dryRunGroups();
  for (const name of ['contract', 'deformation', 'media', 'tiles']) {
    const target = `packages/app/__tests__/render-worker-${name}.browser.test.ts`;
    assert.deepEqual(
      groups.filter((group) => group.includes(target)),
      [[target]],
    );
  }
});

test('VFX mesh local lighting and native publication retain independent complete processes', () => {
  const groups = dryRunGroups();
  for (const name of ['vfx-mesh-lighting', 'vfx-mesh-lighting-publication']) {
    const target = `packages/runtime/src/__tests__/${name}.browser.test.ts`;
    assert.equal(browserGroupRequiresExclusiveRunner([target]), true);
    assert.deepEqual(
      groups.filter((group) => group.includes(target)),
      [[target]],
    );
  }
});

test('two host-loss recovery cycles own a fresh process with no concurrent browser group', () => {
  const target = 'packages/runtime/src/__tests__/wave1-rendering-recovery.browser.test.ts';
  assert.equal(browserGroupRequiresExclusiveRunner([target]), true);
  assert.deepEqual(
    dryRunGroups().filter((group) => group.includes(target)),
    [[target]],
  );
});

test('r32float generation integration is projected into exactly one browser group', () => {
  const target =
    'packages/rhi-webgpu/src/__tests__/r32float-capability-generation.integration.test.ts';
  const groups = dryRunGroups();
  const matchingGroups = groups.filter((group) => group.includes(target));
  assert.equal(matchingGroups.length, 1);
  assert.equal(groups.flat().filter((file) => file === target).length, 1);

  const browserRunner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
  assert.match(browserRunner, /r32floatCapabilityGenerationTest/);
  const browserProject = readFileSync('config/vitest-browser-project.ts', 'utf8');
  assert.ok(
    browserProject.includes(`'${target}'`),
    'the browser project must admit the scheduled integration file',
  );
});

test('CI browser shards use deterministic cost balancing without dropping groups', () => {
  const groups = dryRunGroups();
  const assignment = assignBrowserGroupsToShards(groups, 4, 'balanced');
  assert.equal(assignment.length, groups.length);
  assert.ok(assignment.every((shard) => Number.isInteger(shard) && shard >= 0 && shard < 4));

  const totals = [0, 0, 0, 0];
  for (const [index, group] of groups.entries())
    totals[assignment[index]] += browserGroupWeight(group);
  const instancing = groups.findIndex((group) =>
    group.includes('apps/parity/instancing-static/src/__tests__/instances.browser.test.ts'),
  );
  assert.ok(Math.max(...totals) - Math.min(...totals) < 60, `imbalanced seconds: ${totals}`);
  assert.notEqual(instancing, -1);

  const directLight = groups.findIndex((group) =>
    group.some((file) => file.includes('direct-light')),
  );
  const reflection = groups.findIndex((group) =>
    group.some((file) => file.includes('render-target-reflection')),
  );
  assert.notEqual(directLight, -1);
  assert.notEqual(reflection, -1);
  // A roster addition can legitimately place these two owners on one shard.
  // LPT promises balanced deterministic assignment, not pairwise separation.
  assert.deepEqual(assignBrowserGroupsToShards(structuredClone(groups), 4, 'balanced'), assignment);

  const browserRunner = readFileSync('scripts/ci/run-split-vitest-browser.mjs', 'utf8');
  assert.match(browserRunner, /--shard-strategy/);
  assert.match(browserRunner, /strategy=\$\{options\.shardStrategy\}/);
});

test('serial CI tails are reserved as concurrency-scaled group seconds', () => {
  const concurrency = 2;
  for (const groupSize of [8, 16]) {
    const groups = dryRunGroups(groupSize);
    const assignment = assignBrowserGroupsToShards(groups, 4, 'balanced', {
      tailSeconds: ciBrowserShardTailSeconds,
      concurrency,
    });
    const laneSeconds = (group) =>
      browserGroupWeight(group) * (browserGroupRequiresExclusiveRunner(group) ? concurrency : 1);
    const groupSeconds = [0, 0, 0, 0];
    for (const [index, group] of groups.entries())
      groupSeconds[assignment[index]] += laneSeconds(group);
    assert.ok(
      groupSeconds.every((seconds) => seconds > 0),
      `idle Vitest lane: ${groupSeconds}`,
    );
    const withTails = groupSeconds.map(
      (seconds, shard) => seconds + (ciBrowserShardTailSeconds[shard] ?? 0) * concurrency,
    );
    const largest = Math.max(...groups.map(laneSeconds));
    assert.ok(
      Math.max(...withTails) - Math.min(...withTails) <= largest,
      `tail-aware lanes are imbalanced: ${withTails}`,
    );
    assert.ok(
      Math.abs(groupSeconds[2] - groupSeconds[3]) <
        Math.max(...groups.map((group) => browserGroupWeight(group))) * concurrency,
    );
  }
});

test('CI tail reservations match the shards that run the serial tails', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const jobStart = ci.indexOf('  vitest-browser-shard:\n');
  const job = ci.slice(jobStart, ci.indexOf('\n  vitest-browser:\n', jobStart));
  assert.match(job, /FORGEAX_BROWSER_FIXED_SMOKE: '1'/);
  assert.match(job, /--group-concurrency=2\n/);
  assert.match(
    job,
    /node scripts\/ci\/run-with-runner-cpu-affinity\.mjs --\s+xvfb-run -a env FORGEAX_BROWSER_HEADLESS=0\s+node scripts\/ci\/run-split-vitest-browser\.mjs/,
  );
  assert.match(job, /--shard-count=4\n/);
  assert.match(job, /shard: \$\{\{ fromJSON\(needs\.core-build\.outputs\.browser_shards\) \}\}/);
  const steps = parse(ci).jobs['vitest-browser-shard'].steps;
  const condition = (name) => steps.find((step) => step.name === name)?.if;
  assert.equal(
    condition('Directional CSM Browser WebGPU smoke (M5 MVD)'),
    "steps.ci-repair.outputs.reused != 'true' && (matrix.shard == 1)",
  );
  assert.deepEqual(ciBrowserShardTailSeconds, [90, 90, 0, 0]);
  assert.equal(
    condition('Prepare Dawn device-limit normalization for CSM replay'),
    "steps.ci-repair.outputs.reused != 'true' && (matrix.shard == 1)",
  );
  assert.equal(
    condition('Upload directional CSM pixel evidence on failure'),
    "steps.ci-repair.outputs.reused != 'true' && (failure() && matrix.shard == 1)",
  );
  const stepIndex = (name) => steps.findIndex((step) => step.name === name);
  assert.equal(stepIndex('Runtime Pack Worker dev/build JS/TS browser gate'), -1);
  assert.ok(
    stepIndex('Prepare Dawn device-limit normalization for CSM replay') <
      stepIndex('Directional CSM Browser WebGPU smoke (M5 MVD)'),
  );
  assert.equal(
    condition('Verify actual browser test discovery'),
    "steps.ci-repair.outputs.reused != 'true' && (matrix.shard == 0)",
  );
  assert.equal(
    condition('Preserve render browser failure evidence'),
    "steps.ci-repair.outputs.reused != 'true' && (failure())",
  );
  assert.equal(condition('Runtime Pack Worker dev/build JS/TS browser gate'), undefined);
  assert.equal(condition('Mesh interchange Catalog and RHI replay browser gate'), undefined);
  assert.doesNotMatch(job, /test:runtime-browser/);
  assert.match(
    ci,
    /node scripts\/ci\/run-with-runner-cpu-affinity\.mjs --\s+xvfb-run -a pnpm --filter @forgeax\/mesh-io-parity verify/,
  );
  assert.equal(condition('Preserve Runtime Pack Worker evidence'), undefined);
});

test('completed Browser cohort retains serial-tail headroom in all four jobs', () => {
  const observed = JSON.parse(
    readFileSync('scripts/ci/__tests__/fixtures/browser-cost-run-42300870201.json', 'utf8'),
  );
  assert.equal(observed.completeChildren, 147);
  const recordedFiles = Object.keys(observed.files);
  const fileWeight = (file) => {
    const seconds = observed.files[file];
    assert.ok(Number.isFinite(seconds) && seconds > 0, `missing recorded cost: ${file}`);
    return seconds;
  };
  // Replay this recorded cohort, including retired paths, without newer forecasts.
  const groups = planBrowserGroups(recordedFiles, 8, { fileWeight });
  assert.deepEqual(groups.flat().toSorted(), recordedFiles.toSorted());
  const assignment = assignBrowserGroupsToShards(groups, 4, 'balanced', {
    tailSeconds: ciBrowserShardTailSeconds,
    concurrency: 2,
    fileWeight,
  });
  const seconds = groups.map((group) => browserGroupWeight(group, fileWeight));
  const projected = Array.from({ length: 4 }, (_, shard) => {
    const selected = groups.flatMap((_, index) => (assignment[index] === shard ? [index] : []));
    const lanes = [0, 0];
    for (const position of browserGroupRunOrder(groups, selected, 2, { fileWeight })) {
      const index = selected[position];
      if (browserGroupRequiresExclusiveRunner(groups[index])) {
        lanes.fill(Math.max(...lanes) + seconds[index]);
      } else {
        const lane = lanes[0] <= lanes[1] ? 0 : 1;
        lanes[lane] += seconds[index];
      }
    }
    return Math.max(...lanes) + ciBrowserShardTailSeconds[shard];
  });
  assert.ok(
    projected.every((seconds) => seconds < 2200),
    `completed cohort exhausts Browser headroom: ${projected}`,
  );
});

test('matching core Browser groups use complete child costs without changing group membership', () => {
  const receipt = JSON.parse(
    readFileSync('scripts/ci/browser-timing-snapshots/44136739089.json', 'utf8'),
  );
  assert.equal(
    createHash('sha256')
      .update(readFileSync('scripts/ci/browser-timing-snapshots/44136739089.json'))
      .digest('hex'),
    '76653dd3ba00a731f0f6d6b5d0fe3633872bf6bd67ce8a5181821cd5fd1e1939',
  );
  assert.equal(receipt.head, '705b99991c12a90481d073c5a36bb3ca9ba364d0');
  assert.equal(receipt.completeChildren, 149);
  assert.equal(receipt.fileCount, 408);
  const names = receipt.groups.flatMap((group) => group.files);
  assert.equal(new Set(names).size, 408);
  const core = {
    FORGEAX_CI_CORE_VALIDATION: '1',
    FORGEAX_BROWSER_CI_LIGHTWEIGHT: '1',
    FORGEAX_BROWSER_FIXED_SMOKE: '1',
  };
  const full = { FORGEAX_CI_CORE_VALIDATION: '0' };
  const latest = JSON.parse(
    readFileSync('scripts/ci/browser-timing-snapshots/44905218358.json', 'utf8'),
  );
  const current = JSON.parse(
    readFileSync('scripts/ci/browser-timing-snapshots/46226237109.json', 'utf8'),
  );
  assert.equal(current.groups.length, 147);
  assert.equal(new Set(current.groups.flatMap((group) => group.files)).size, 447);
  const newerCosts = [latest, current].map(
    (snapshot) =>
      new Map(snapshot.groups.map((group) => [group.files.join('\n'), group.processSeconds])),
  );
  for (const group of receipt.groups) {
    assert.ok(group.processSeconds >= group.reportedTestSeconds);
    assert.equal(
      browserGroupWeight(group.files, undefined, core),
      newerCosts.reduce(
        (prior, table) => (prior + (table.get(group.files.join('\n')) ?? prior)) / 2,
        group.processSeconds,
      ),
    );
    assert.equal(
      browserGroupWeight(group.files, undefined, full),
      group.files.reduce((sum, file) => sum + browserGroupWeight([file], undefined, full), 0),
    );
    assert.equal(
      browserGroupWeight(group.files, () => 3, core),
      group.files.length * 3,
    );
  }
  const changed = [...receipt.groups[0].files, 'new-owner.browser.test.ts'];
  assert.equal(
    browserGroupWeight(changed, undefined, core),
    browserGroupWeight(changed, undefined, full),
  );
  // Reprice the same complete children. Every original process retains its
  // measured startup/import/cleanup and its serial/exclusive admission policy.
  const groups = receipt.groups.map((group) => group.files);
  const shares = new Map(
    receipt.groups.flatMap((group) =>
      group.files.map((file) => [file, group.processSeconds / group.files.length]),
    ),
  );
  const fileWeight = (file) => shares.get(file);
  // This measured cohort predates exclusive admission for the Three skin replay.
  const exclusiveGroup = (group) => {
    if (
      group.length === 1 &&
      group[0] === 'packages/three/src/__tests__/features-1.browser.test.ts'
    )
      return false;
    return browserGroupRequiresExclusiveRunner(group);
  };
  const assignment = assignBrowserGroupsToShards(groups, 4, 'balanced', {
    tailSeconds: ciBrowserShardTailSeconds,
    concurrency: 2,
    fileWeight,
    exclusiveGroup,
  });
  const loads = Array.from({ length: 4 }, (_, shard) => {
    const selected = groups.flatMap((_, index) => (assignment[index] === shard ? [index] : []));
    const slots = [0, 0];
    for (const position of browserGroupRunOrder(groups, selected, 2, {
      fileWeight,
      exclusiveGroup,
    })) {
      const index = selected[position];
      const seconds = receipt.groups[index].processSeconds;
      if (exclusiveGroup(groups[index])) slots.fill(Math.max(...slots) + seconds);
      else slots[slots[0] <= slots[1] ? 0 : 1] += seconds;
    }
    return Math.max(...slots) + ciBrowserShardTailSeconds[shard];
  });
  assert.ok(
    loads.every((seconds) => seconds <= 1680),
    `complete cohort exceeds 28-minute dispatch target: ${loads}`,
  );
});

for (const [run, head, childCount, fileCount, limit] of [
  [44905218358, '44667b7b427d7bc983f71db34c741840bafb2753', 151, 434, 2160],
  [46226237109, 'd5a78a9077401014b8de6ef15fa92331cb421ace', 147, 447, 1320],
]) {
  test(`complete Browser cohort ${run} fits its four physical jobs`, () => {
    const receipt = JSON.parse(
      readFileSync(`scripts/ci/browser-timing-snapshots/${run}.json`, 'utf8'),
    );
    assert.equal(receipt.head, head);
    assert.equal(receipt.completeChildren, childCount);
    assert.equal(receipt.groups.length, receipt.completeChildren);
    const files = receipt.groups.flatMap((group) => group.files);
    assert.equal(files.length, fileCount);
    assert.equal(new Set(files).size, receipt.fileCount);
    assert.equal(new Set(receipt.groups.map((group) => group.jobId)).size, 4);
    const environment = {
      FORGEAX_CI_CORE_VALIDATION: '1',
      FORGEAX_BROWSER_CI_LIGHTWEIGHT: '1',
      FORGEAX_BROWSER_FIXED_SMOKE: '1',
    };
    const groups = receipt.groups.map((group) => group.files);
    const assignment = assignBrowserGroupsToShards(groups, 4, 'balanced', {
      tailSeconds: ciBrowserShardTailSeconds,
      concurrency: 2,
      environment,
    });
    const loads = ciBrowserShardTailSeconds.map((tail, shard) => {
      const selected = groups.flatMap((_, index) => (assignment[index] === shard ? [index] : []));
      const slots = [0, 0];
      for (const position of browserGroupRunOrder(groups, selected, 2, { environment })) {
        const index = selected[position];
        const group = receipt.groups[index];
        assert.ok(group.processSeconds >= group.reportedTestSeconds);
        if (browserGroupRequiresExclusiveRunner(groups[index])) {
          slots.fill(Math.max(...slots) + group.processSeconds);
        } else {
          slots[slots[0] <= slots[1] ? 0 : 1] += group.processSeconds;
        }
      }
      return Math.max(...slots) + tail;
    });
    assert.ok(
      loads.every((seconds) => seconds <= limit),
      `unbalanced complete cohort: ${loads}`,
    );
  });
}

test('measured file seconds cover the current browser roster and drive group weights', () => {
  const table = JSON.parse(readFileSync('scripts/ci/browser-file-seconds.json', 'utf8'));
  assert.ok(table.sourceRuns.length > 0, 'measured seconds name their source runs');
  const roster = new Set(dryRunGroups().flat());
  const measured = Object.keys(table.files);
  assert.deepEqual(
    measured.filter((file) => !roster.has(file)),
    [],
    'a removed or renamed browser file must leave the measured table',
  );
  assert.ok(measured.length >= roster.size * 0.85, 'most of the roster is measured');
  for (const [file, seconds] of Object.entries(table.files)) {
    assert.ok(Number.isFinite(seconds) && seconds > 0, `${file}: ${seconds}`);
    assert.equal(
      browserGroupWeight([file], undefined, { FORGEAX_CI_CORE_VALIDATION: '0' }),
      seconds,
      `${file} includes startup exactly once`,
    );
  }
});

test('unmeasured Three native journeys cannot fill an eight-file browser process', () => {
  const measured = JSON.parse(readFileSync('scripts/ci/browser-file-seconds.json', 'utf8')).files;
  const unmeasured = new Set(
    browserTestFiles().filter(
      (file) => file.startsWith('packages/three/src/__tests__/') && !Object.hasOwn(measured, file),
    ),
  );
  for (const size of [1, 8, 24]) {
    const groups = dryRunGroups(size);
    assert.deepEqual(
      groups
        .flat()
        .filter((file) => unmeasured.has(file))
        .toSorted(),
      [...unmeasured].toSorted(),
      'every complete owner remains scheduled exactly once',
    );
    for (const group of groups)
      assert.ok(group.filter((file) => unmeasured.has(file)).length <= 2, group.join(','));
  }
});

test('fixed-smoke shard remains a real Vitest lane', () => {
  const result = spawnSync(
    process.execPath,
    [
      'scripts/ci/run-split-vitest-browser.mjs',
      '--dry-run',
      '--group-size=8',
      '--shard-strategy=balanced',
      '--shard-index=0',
      '--shard-count=4',
    ],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: { ...process.env, FORGEAX_BROWSER_FIXED_SMOKE: '1' },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /owns fixed post-Vitest smoke work/);
  assert.match(result.stdout, /^group-/m);
});

test('browser group concurrency defaults to one and is bounded at three lanes', () => {
  assert.equal(parseArgs([]).groupConcurrency, 1);
  assert.equal(parseArgs(['--group-concurrency=2']).groupConcurrency, 2);
  assert.throws(() => parseArgs(['--group-concurrency=4']), /--group-concurrency/);
  assert.throws(() => parseArgs(['--group-concurrency=0']), /--group-concurrency/);
});

test('concurrent browser lanes launch the heaviest selected owners first', () => {
  const groups = [
    ['apps/a.browser.test.ts'],
    ['packages/runtime/src/__tests__/solar-atmosphere-calibration.browser.test.ts'],
    ['apps/b.browser.test.ts', 'apps/c.browser.test.ts'],
    ['apps/parity/color-lighting/cases/direct-light/__tests__/direct-light.browser.test.ts'],
  ];
  const selected = [0, 1, 3];
  assert.equal(browserGroupRunOrder(groups, selected, 1), undefined);
  assert.deepEqual(browserGroupRunOrder(groups, selected, 2), [2, 1, 0]);
});

test('exclusive browser owners do not fragment otherwise concurrent batches', async () => {
  const groups = [
    Array.from({ length: 8 }, (_, index) => `apps/ordinary-${index}.browser.test.ts`),
    ['packages/runtime/src/__tests__/barrel-distortion-zero-size.browser.test.ts'],
    ['apps/game-capability-lab/__tests__/hud-ui.browser.test.ts'],
  ];
  assert.ok(browserGroupWeight(groups[0]) > browserGroupWeight(groups[1]));
  assert.ok(browserGroupWeight(groups[1]) >= browserGroupWeight(groups[2]));
  const selected = [0, 1, 2];
  let ordinaryActive = 0;
  let ordinaryPeak = 0;
  const visited = [];
  await runGroups({
    groups: selected,
    concurrency: 2,
    order: browserGroupRunOrder(groups, selected, 2),
    isExclusive: (index) => browserGroupRequiresExclusiveRunner(groups[index]),
    runGroupImpl: async (index) => {
      const exclusive = browserGroupRequiresExclusiveRunner(groups[index]);
      if (exclusive) assert.equal(ordinaryActive, 0);
      else ordinaryPeak = Math.max(ordinaryPeak, ++ordinaryActive);
      visited.push(index);
      await Promise.resolve();
      if (!exclusive) ordinaryActive -= 1;
    },
  });
  assert.equal(ordinaryPeak, 2);
  assert.deepEqual(visited.toSorted(), selected);
});

test('four Browser shards conserve the complete roster within the runner budget', () => {
  assert.throws(() => parseArgs(['--shard-count=5']), /--shard-count/);
  assert.throws(() => parseArgs(['--shard-index=4']), /--shard-index/);
  const groups = dryRunGroups();
  const assigned = assignBrowserGroupsToShards(groups, 4, 'balanced', {
    tailSeconds: ciBrowserShardTailSeconds,
    concurrency: 2,
  });
  const seen = [];
  for (let shard = 0; shard < 4; shard++) {
    const options = parseArgs(['--shard-count=4', `--shard-index=${shard}`]);
    assert.equal(options.shardIndex, shard);
    const selected = groups.filter((_group, index) => assigned[index] === shard);
    assert.ok(selected.length > 0, `shard ${shard} must carry test work`);
    seen.push(...selected.flat());
  }
  assert.deepEqual(seen.toSorted(), groups.flat().toSorted());
  assert.equal(new Set(seen).size, seen.length);
});

test('isolated renderer owners do not share a native browser lifetime', () => {
  const groups = dryRunGroups();
  for (const file of [
    'packages/runtime/src/__tests__/framebuffer-snapshot.browser.test.ts',
    'packages/runtime/src/__tests__/image-environment-presentation.browser.test.ts',
    'packages/runtime/src/__tests__/light-casters-9-light.browser.test.ts',
    'packages/runtime/src/__tests__/material-mrt.browser.test.ts',
    'packages/runtime/src/__tests__/subsurface.browser.test.ts',
  ]) {
    assert.deepEqual(
      groups.filter((group) => group.includes(file)),
      [[file]],
    );
  }
});

test('the native PCM loop owner retains a fresh complete browser process', () => {
  const file = 'packages/audio-webaudio/src/__tests__/pcm-stream.browser.test.ts';
  assert.deepEqual(
    dryRunGroups().filter((group) => group.includes(file)),
    [[file]],
  );
});

// Run37361872160: both overlapping pairs exceeded their original bounds;
// the environment/calibration neighbors passed their unchanged solo retries.
test('exclusive renderer owners drain neighboring browser groups', async () => {
  const files = [
    'packages/runtime/src/__tests__/pixel-parity-capture.browser.test.ts',
    'packages/three/src/__tests__/render.browser.test.ts',
    'packages/three/src/__tests__/material-output-0.browser.test.ts',
    'packages/three/src/__tests__/material-output-1.browser.test.ts',
    'packages/app/__tests__/subsurface.browser.test.ts',
    'apps/learn-render/1.getting-started/4.textures/src/__tests__/onerror-gate.browser.test.ts',
    'packages/runtime/src/__tests__/vfx-mesh-lighting.browser.test.ts',
    'packages/runtime/src/__tests__/image-environment-presentation.browser.test.ts',
    'packages/runtime/src/__tests__/solar-atmosphere-calibration.browser.test.ts',
    'packages/runtime/src/__tests__/solar-atmosphere-fog-time.browser.test.ts',
    'packages/runtime/src/__tests__/solar-atmosphere-mesh-occlusion.browser.test.ts',
    'packages/runtime/src/__tests__/solar-atmosphere-transparent-forward.browser.test.ts',
    'packages/runtime/src/__tests__/solar-atmosphere-transparent-deferred.browser.test.ts',
    'packages/runtime/src/__tests__/volumetric-fog-world-time.browser.test.ts',
  ];
  for (const file of files) {
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true, file);
    assert.deepEqual(
      dryRunGroups().filter((group) => group.includes(file)),
      [[file]],
    );
  }
  const groups = [['ordinary-a'], ...files.map((file) => [file]), ['ordinary-b']];
  let active = 0;
  const visited = [];
  await runGroups({
    groups: groups.map((_group, index) => index),
    concurrency: 2,
    isExclusive: (index) => browserGroupRequiresExclusiveRunner(groups[index]),
    runGroupImpl: async (index) => {
      if (browserGroupRequiresExclusiveRunner(groups[index])) assert.equal(active, 0);
      active += 1;
      if (browserGroupRequiresExclusiveRunner(groups[index])) assert.equal(active, 1);
      visited.push(index);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
    },
  });
  assert.deepEqual(
    visited.toSorted((a, b) => a - b),
    groups.map((_group, index) => index),
  );
});

test('point-light and sprite journeys retain separate original process deadlines', () => {
  const files = ['point-light-decay', 'point-light-shadow', 'point-sprites'].map(
    (name) => `packages/runtime/src/__tests__/${name}.browser.test.ts`,
  );
  for (const size of [1, 8, 24]) {
    const groups = dryRunGroups(size);
    for (const file of files) {
      assert.deepEqual(
        groups.filter((group) => group.includes(file)),
        [[file]],
      );
    }
  }
});

// Run41607916066: the twelfth material case exceeded the unchanged ready-frame
// bound after eleven native/reference/replay journeys in the same process.
test('four complete material-output owners bound native lifetimes without losing cases', () => {
  const files = browserTestFiles();
  const budgets = JSON.parse(
    readFileSync(new URL('../browser-work-budgets.json', import.meta.url), 'utf8'),
  );
  for (let index = 0; index < 4; index++) {
    const file = `packages/three/src/__tests__/material-output-${index}.browser.test.ts`;
    assert.ok(files.includes(file), `native material-output owner missing: ${file}`);
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true, file);
    assert.equal(budgets[file].minimumCases, 6);
    assert.ok(budgets[file].deviceRequests <= 19);
  }
  const groups = JSON.parse(
    readFileSync('packages/three/src/__tests__/material-output-partitions.json', 'utf8'),
  );
  const modes = [
    'normal',
    'opaque-map',
    'alpha-map',
    'hash',
    'cutoff',
    'coverage',
    'normal-premultiplied',
    'additive-premultiplied',
    'subtractive',
    'multiply',
    'custom',
    'double-sided',
  ];
  const expected = [
    ...modes,
    ...modes.filter((name) => name !== 'normal').map((name) => `standard-${name}`),
    'physical-double-sided',
  ];
  const owners = files.filter((file) => /material-output-\d+\.browser\.test\.ts$/.test(file));
  assert.equal(owners.length, groups.length, 'every material owner has one declared partition');
  for (const [index, group] of groups.entries()) {
    const file = `packages/three/src/__tests__/material-output-${index}.browser.test.ts`;
    assert.equal(budgets[file].minimumCases, group.length, file);
  }
  assert.equal(groups.length, 4);
  assert.ok(groups.every((group) => group.length === 6));
  assert.equal(groups[2]?.[0], 'standard-double-sided');
  assert.equal(new Set(groups.flat()).size, 24);
  assert.deepEqual(groups.flat().toSorted(), expected.toSorted());
});

test('short direct-light bootstrap and native GPU observer own exclusive browser lifetimes', () => {
  const groups = dryRunGroups();
  for (const file of [
    'apps/parity/color-lighting/cases/direct-light/__tests__/direct-light.browser.test.ts',
    'packages/runtime/src/__tests__/weapon-spirit-material.browser.test.ts',
  ]) {
    assert.equal(browserGroupRequiresExclusiveRunner([file]), true, file);
    assert.deepEqual(
      groups.filter((group) => group.includes(file)),
      [[file]],
    );
  }
});

test('rendering batches rebalance a trailing singleton within existing size and cost bounds', () => {
  const files = ['a', 'b', 'c', 'd'].map(
    (name) => `packages/runtime/src/__tests__/${name}.browser.test.ts`,
  );
  const weights = new Map(files.map((file, index) => [file, [20, 55, 62, 20][index]]));
  const fileWeight = (file) => weights.get(file);
  assert.deepEqual(planBrowserGroups(files, 8, { fileWeight }), [
    files.slice(0, 2),
    files.slice(2),
  ]);
  assert.deepEqual(planBrowserGroups(files, 2, { fileWeight }), [
    files.slice(0, 2),
    files.slice(2),
  ]);
  weights.set(files[3], 88);
  assert.deepEqual(planBrowserGroups(files, 8, { fileWeight }), [
    files.slice(0, 2),
    files.slice(2),
  ]);
  weights.set(files[3], 89);
  assert.deepEqual(planBrowserGroups(files, 8, { fileWeight }), [
    files.slice(0, 3),
    files.slice(3),
  ]);
  assert.deepEqual(
    planBrowserGroups(files, 1, { fileWeight }),
    files.map((file) => [file]),
  );
  assert.deepEqual(
    planBrowserGroups(files, 8, { fileWeight: () => 80 }),
    files.map((file) => [file]),
  );
});

test('kernel qualification and deliberate context loss drain neighbors without another process', () => {
  for (const file of [
    'packages/render/src/__tests__/portable-kernel-expansion.browser.test.ts',
    'packages/runtime/src/__tests__/webgl-context-loss.browser.test.ts',
  ]) {
    const groups = dryRunGroups(8).filter((group) => group.includes(file));
    assert.equal(groups.length, 1);
    assert.ok(groups[0].length > 1, 'retain the existing batch rather than another cold process');
    assert.equal(browserGroupRequiresExclusiveRunner(groups[0]), true);
  }
});

test('WebGL2 capsule shadows use fresh Chromium within the existing parallel batch', () => {
  const file = 'packages/runtime/src/__tests__/capsule-shadow-webgl2.browser.test.ts';
  const groups = dryRunGroups(8).filter((group) => group.includes(file));
  assert.equal(groups.length, 1);
  assert.ok(groups[0].length > 1);
  assert.equal(browserGroupRequiresExclusiveRunner(groups[0]), false);
  assert.equal(canReuseBrowserProcess(groups[0]), false);
});

test('Morph cold SSR admission keeps its original process and drains neighboring GPU work', () => {
  const file = 'packages/runtime/src/__tests__/morph-surface.browser.test.ts';
  const groups = dryRunGroups(8).filter((group) => group.includes(file));
  assert.deepEqual(groups, [[file]]);
  assert.equal(browserGroupRequiresExclusiveRunner(groups[0]), true);
});

test('Level and editor App journeys have separate admitted Browser processes', () => {
  const editor = 'packages/app/__tests__/editor-assistance.browser.test.ts';
  const level = 'packages/app/__tests__/level-runtime-split.browser.test.ts';
  const groups = dryRunGroups(8);
  for (const group of [[editor], [level]]) {
    const owners = groups.filter((files) => files.includes(group[0]));
    assert.deepEqual(owners, [group]);
    assert.ok(browserGroupWeight(group) >= 150);
  }
  assert.equal(browserGroupRequiresExclusiveRunner([editor]), true);
});
