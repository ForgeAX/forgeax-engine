import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { cachePath, inventory, writeReceipt } from '../../build-task-cache.mjs';
import { PUBLIC_TOOL_EXCLUSIONS } from '../repository-public-policy.mjs';
import { seedSdkPackageBuilds } from '../sdk-shader-inputs.mjs';

test('PR Core offers original package bytes and leaves unrecoverable maps for the package producer', () => {
  const root = mkdtempSync(join(tmpdir(), 'forgeax-sdk-core-receipts-'));
  const core = join(root, 'artifact');
  const put = (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const positions = {};
  try {
    for (const name of ['complete', 'missing']) {
      const pkg = `packages/${name}`;
      const path = `${pkg}/dist/index.mjs.map`;
      const manifest = { name, scripts: { build: 'node build.mjs' } };
      const source = 'export const identity = 1;\n';
      const map = {
        version: 3,
        sources: ['../src/index.ts'],
        sourcesContent: [source],
        mappings: 'AAAA',
      };
      put(join(root, pkg, 'package.json'), JSON.stringify(manifest));
      if (name === 'complete') put(join(root, pkg, 'src/index.ts'), source);
      put(join(core, path), JSON.stringify(map));
      put(join(core, pkg, 'dist/index.mjs'), source);
      const receipt = cachePath(core, 'receipts/packages', name);
      writeReceipt(core, 'receipts/packages', name, {
        schemaVersion: 1,
        outputInventory: inventory(join(core, pkg, 'dist')),
      });
      const transfer = join(core, 'package-build-receipts', basename(receipt));
      put(transfer, readFileSync(receipt));
      delete map.sourcesContent;
      put(join(core, path), JSON.stringify(map));
      positions[path] = 2;
    }
    put(join(core, 'package-map-source-positions.json'), JSON.stringify(positions));
    seedSdkPackageBuilds(root, core);
    const restored = JSON.parse(readFileSync(join(root, 'packages/complete/dist/index.mjs.map')));
    assert.deepEqual(restored.sourcesContent, ['export const identity = 1;\n']);
    assert.ok(existsSync(cachePath(root, 'receipts/packages', 'complete')));
    assert.equal(existsSync(cachePath(root, 'receipts/packages', 'missing')), false);
    assert.equal(existsSync(join(root, 'packages/missing/dist')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('SDK restores the verified Modeling WASM after a clean and rejects mismatched provenance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'forgeax-sdk-modeling-wasm-'));
  const pkg = join(root, 'packages/modeling-kernel-wasm');
  const crate = join(root, 'crates/forgeax-modeling-kernel');
  const source = join(root, 'core', 'packages/modeling-kernel-wasm/dist');
  try {
    for (const directory of [
      join(pkg, 'src/generated'),
      join(pkg, 'scripts'),
      join(crate, 'src'),
      source,
    ])
      mkdirSync(directory, { recursive: true });
    for (const directory of [pkg, crate]) writeFileSync(join(directory, 'Cargo.toml'), '');
    writeFileSync(join(pkg, 'build.sh'), 'exit 71\n');
    for (const name of readdirSync(
      new URL('../../../packages/modeling-kernel-wasm/src', import.meta.url),
    ).filter((file) => file.endsWith('.rs')))
      writeFileSync(join(pkg, 'src', name), '');
    for (const name of ['verify-current.mjs', 'ensure-dist-wasm.mjs', 'abi-declaration.mjs']) {
      copyFileSync(
        new URL(`../../../packages/modeling-kernel-wasm/scripts/${name}`, import.meta.url),
        join(pkg, 'scripts', name),
      );
    }
    const { writeProvenance } = await import(
      pathToFileURL(join(pkg, 'scripts/verify-current.mjs'))
    );
    // A valid scalar ABI fixture with one exported memory and no functions.
    const wasm = Buffer.concat([
      Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]), // Module header and version.
      Buffer.from([5, 3, 1, 0, 1]), // One memory with a one-page minimum.
      Buffer.from([7, 10, 1, 6]), // One export with a six-byte name.
      Buffer.from('memory'),
      Buffer.from([2, 0]), // Memory export at index zero.
    ]);
    writeFileSync(join(source, 'modeling_kernel.wasm'), wasm);
    writeProvenance(source);
    const restore = () =>
      spawnSync(
        process.execPath,
        [join(pkg, 'scripts/ensure-dist-wasm.mjs'), '--from-core-dist', source],
        {
          encoding: 'utf8',
        },
      );
    const restored = restore();
    assert.equal(restored.status, 0, restored.stderr);
    for (const directory of ['pkg', 'dist']) {
      for (const name of ['modeling_kernel.wasm', 'provenance.json'])
        assert.deepEqual(
          readFileSync(join(pkg, directory, name)),
          readFileSync(join(source, name)),
        );
    }
    writeFileSync(join(crate, 'src/lib.rs'), 'pub const CHANGED: bool = true;\n');
    const stale = restore();
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /source mismatch/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const workflow = readFileSync(
  new URL('../../../.github/workflows/sdk-release-candidate.yml', import.meta.url),
  'utf8',
);
const job = (name) => {
  const source = workflow.split(`\n  ${name}:\n`)[1];
  assert.ok(source, `Missing Candidate job ${name}`);
  return source.split(/\n {2}[\w-]+:\n/)[0];
};

test('Candidate source builders consume one source-verified Rapier payload', () => {
  assert.ok(
    PUBLIC_TOOL_EXCLUSIONS.includes(
      'scripts/forgeax/__tests__/sdk-candidate-native-inputs.test.mjs',
    ),
    'Private controller tests must not depend on removed workflows in the public source',
  );
  const producer = job('native-inputs');
  assert.match(producer, /ref: \$\{\{ needs\.resolve-source\.outputs\.source_sha \}\}/);
  assert.match(producer, /uses: \.\/\.github\/actions\/prepare-rapier-wasm/);
  assert.match(producer, /packages\/physics-rapier2d\/pkg/);
  assert.match(producer, /packages\/physics-rapier3d\/pkg/);
  assert.match(producer, /artifact-name: \$\{\{ steps\.upload\.outputs\.artifact-name \}\}/);
  assert.equal(
    (workflow.match(/uses: \.\/\.github\/actions\/prepare-rapier-wasm/g) ?? []).length,
    1,
  );

  for (const name of ['build-sdk', 'reproducibility', 'collision']) {
    const consumer = job(name);
    assert.match(consumer, /needs: \[resolve-source, native-inputs\]/);
    assert.match(consumer, /download-artifact-with-retry\.mjs/);
    assert.match(consumer, /--run-id "\$GITHUB_RUN_ID"/);
    assert.match(
      consumer,
      /--artifact-pattern "\$\{\{ needs\.native-inputs\.outputs\.artifact-name \}\}"/,
    );
    assert.match(consumer, /--expected-count 1 --merge-multiple --path packages/);
    assert.match(
      consumer,
      /rm -rf packages\/physics-rapier2d\/pkg packages\/physics-rapier3d\/pkg/,
    );
    assert.match(consumer, /build-rapier-native\.mjs 2d --verify/);
    assert.match(consumer, /build-rapier-native\.mjs 3d --verify/);
    assert.doesNotMatch(consumer, /uses: \.\/\.github\/actions\/prepare-rapier-wasm/);
  }
  assert.match(job('reproducibility'), /pnpm sdk:build/);
  assert.match(job('seal'), /diff -u artifacts\/sdk-npm\.sha256/);
});

test('Candidate consumers remove stale submodule checkouts after resetting persistent workspaces', () => {
  const consumers = job('consumers');
  const cleanup = consumers.indexOf(
    'name: Clean retired submodule checkouts before consumer preparation',
  );
  const install = consumers.indexOf('run: pnpm install --frozen-lockfile --ignore-scripts');
  assert.ok(cleanup >= 0, 'Persistent consumer checkouts must remove stale submodules');
  assert.ok(install > cleanup, 'Cleanup must run before pnpm discovers workspace importers');
  assert.match(
    consumers,
    /git clean -ffdx\s+git submodule foreach --recursive 'git reset --hard && git clean -ffdx'/,
  );
});

test('primary CI executes the Candidate native-input regression through node --test', () => {
  const primary = readFileSync(
    new URL('../../../.github/workflows/ci.yml', import.meta.url),
    'utf8',
  );
  const commands = primary.replace(/\\\r?\n/g, ' ').split('\n');
  assert.ok(
    commands.some(
      (line) =>
        line.trim().startsWith('node --test ') &&
        line.includes('scripts/forgeax/__tests__/sdk-candidate-native-inputs.test.mjs'),
    ),
    'The regression must be a node --test argument, not a standalone shell command',
  );
});

test('Candidate transports disjoint archive/npm payloads and aggregates every owner in the seal job', () => {
  const build = job('build-sdk');
  assert.match(build, /id: archive-upload/);
  assert.match(build, /name: sdk-candidate-\$\{\{ github.run_id \}\}-archive/);
  assert.match(build, /id: npm-upload/);
  assert.match(build, /name: sdk-candidate-\$\{\{ github.run_id \}\}-npm/);
  const consumers = job('consumers');
  assert.match(consumers, /matrix.group == 'npm' && needs.build-sdk.outputs.npm-artifact-name/);
  assert.match(consumers, /--group "\$\{\{ matrix.group == 'npm' && 'npm' \|\| 'archive' \}\}"/);
  const seal = job('seal');
  for (const owner of [consumers, seal]) {
    assert.match(owner, /ref: \$\{\{ github.sha \}\}\n {10}path: release-controller/);
    assert.match(owner, /sparse-checkout-cone-mode: false/);
    assert.match(owner, /node release-controller\/scripts\/forgeax\/sdk-candidate-consumers.mjs/);
  }
  assert.doesNotMatch(workflow, /^ {2}consumer-gates:/m);
  assert.match(seal, /needs: \[resolve-source, build-sdk, consumers, reproducibility, collision\]/);
  for (const owner of ['build-sdk', 'consumers', 'reproducibility', 'collision'])
    assert.ok(seal.includes(`needs.${owner}.result == 'success'`));
  assert.equal((seal.match(/path: artifacts\/sdk$/gm) ?? []).length, 1);
  assert.match(seal, /--expected-count 4 --merge-multiple --path artifacts\/sdk-results/);
  assert.ok(seal.indexOf('sdk-candidate-consumers.mjs') < seal.indexOf('sdk-candidate.mjs seal'));
  for (const gate of ['npm-consumer', 'archive-browser', 'reproducibility', 'collision'])
    assert.ok(seal.includes(`--gate ${gate}=`));
});

test('Candidate consumer and seal can load the verifier from their sparse checkout', async () => {
  const { jobs } = parse(workflow);
  for (const owner of ['consumers', 'seal']) {
    const step = jobs[owner].steps.find(
      ({ with: options }) => options?.path === 'release-controller',
    );
    const paths = step?.with?.['sparse-checkout'];
    assert.equal(typeof paths, 'string', owner);
    const checkout = mkdtempSync(join(tmpdir(), 'candidate-controller-'));
    try {
      for (const path of paths.trim().split(/\s+/)) {
        const destination = join(checkout, path);
        mkdirSync(dirname(destination), { recursive: true });
        copyFileSync(new URL(`../../../${path}`, import.meta.url), destination);
      }
      const verifier = join(checkout, 'scripts/forgeax/sdk-candidate-consumers.mjs');
      const module = await import(pathToFileURL(verifier).href);
      assert.equal(typeof module.verifyCandidateSeedManifest, 'function', owner);
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  }
});

test('successful Candidate cleanup preserves every sealed payload in both cleanup owners', () => {
  const cleanup = job('cleanup-transient-artifacts');
  const backstop = readFileSync(
    new URL('../../../.github/workflows/actions-artifact-cleanup.yml', import.meta.url),
    'utf8',
  );
  for (const suffix of ['ARCHIVE', 'NPM', 'SEAL']) {
    assert.ok(
      cleanup.includes(`--preserve-name "sdk-candidate-\${GITHUB_RUN_ID}-${suffix.toLowerCase()}"`),
    );
    assert.ok(
      backstop.includes(
        `--preserve-name "sdk-candidate-\${SOURCE_RUN_ID}-${suffix.toLowerCase()}"`,
      ),
    );
  }
  assert.match(backstop, /SOURCE_CONCLUSION" = 'success'/);
  const promotion = readFileSync(
    new URL('../../../.github/workflows/sdk-release-promote.yml', import.meta.url),
    'utf8',
  );
  // Public-source preflight, Release finalization and the mirror consume the
  // complete sealed candidate; the two npm jobs fetch metadata, npm and seal
  // only and validate everything but the exact sealed ZIP.
  assert.equal(
    (
      promotion.match(
        /pattern: sdk-candidate-\$\{\{ needs.resolve-candidate.outputs.run_id \}\}\*/g,
      ) ?? []
    ).length,
    3,
  );
  for (const jobName of ['publish-npm', 'promote-npm']) {
    const start = promotion.indexOf(`\n  ${jobName}:\n`);
    const nextJob = promotion.slice(start + 1).search(/\n {2}[a-z-]+:\n/);
    const body = promotion.slice(start, nextJob < 0 ? undefined : start + 1 + nextJob);
    const names = [
      ...body.matchAll(
        /name: (sdk-candidate-\$\{\{ needs\.resolve-candidate\.outputs\.run_id \}\}\S*)/g,
      ),
    ].map((match) => match[1].replace(/^sdk-candidate-\$\{\{[^}]*\}\}/, ''));
    assert.deepEqual(names.sort(), ['', '-npm', '-seal'], jobName);
    assert.doesNotMatch(body, /pattern: sdk-candidate-/, jobName);
    assert.match(body, /sdk:publish:npm -- --stage \w+ --without-archive/, jobName);
  }
  assert.match(
    promotion,
    /sdk-candidate\.mjs verify --candidate "\$RUNNER_TEMP\/sdk-candidate" --without-archive/,
  );
});

test('the backstop identifies a versioned Candidate run by its workflow file', () => {
  // workflow_run.name is the run title, which carries the Candidate version.
  assert.match(workflow, /^run-name: SDK Release Candidate \$\{\{ inputs\.version \}\}$/m);
  const backstop = readFileSync(
    new URL('../../../.github/workflows/actions-artifact-cleanup.yml', import.meta.url),
    'utf8',
  );
  // The step's literal `run: |` block, dedented, is the executed script.
  const block = backstop.slice(backstop.indexOf('- name: Delete source-run artifacts')).split('\n');
  const start = block.findIndex((line) => line.trim() === 'run: |') + 1;
  const indent = block[start].length - block[start].trimStart().length;
  const lines = [];
  for (const line of block.slice(start)) {
    if (line.trim() !== '' && line.length - line.trimStart().length < indent) break;
    lines.push(line.slice(indent));
  }
  const step = { run: lines.join('\n') };
  const bin = mkdtempSync(join(tmpdir(), 'forgeax-cleanup-backstop-'));
  try {
    // Record the cleanup arguments instead of calling the GitHub API.
    writeFileSync(join(bin, 'node'), '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(join(bin, 'node'), 0o755);
    const run = (env) =>
      spawnSync('bash', ['-c', step.run], {
        env: { PATH: `${bin}:${process.env.PATH}`, SOURCE_RUN_ID: '42', ...env },
        encoding: 'utf8',
      });
    const success = run({
      SOURCE_WORKFLOW_PATH: '.github/workflows/sdk-release-candidate.yml',
      SOURCE_EVENT: 'workflow_dispatch',
      SOURCE_CONCLUSION: 'success',
    });
    assert.equal(success.status, 0, success.stderr);
    for (const name of ['', '-archive', '-npm', '-seal']) {
      assert.ok(success.stdout.split('\n').includes(`sdk-candidate-42${name}`), success.stdout);
    }
    const ci = run({
      SOURCE_WORKFLOW_PATH: '.github/workflows/ci.yml',
      SOURCE_EVENT: 'pull_request',
      SOURCE_CONCLUSION: 'success',
    });
    assert.equal(ci.status, 0, ci.stderr);
    assert.ok(!ci.stdout.includes('sdk-candidate-42'));
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('a failed Candidate retains its existing seed and successful receipts for failed-job recovery', () => {
  const condition = job('cleanup-transient-artifacts').match(/^ {4}if: (.+)$/m)?.[1];
  assert.ok(condition);
  for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
    const expression = condition
      .replace('always()', 'true')
      .replaceAll('needs.seal.result', JSON.stringify(result));
    assert.equal(Function(`return (${expression});`)(), result === 'success');
  }
});

test('the completion backstop retains cancelled Candidate inputs for same-run recovery', () => {
  const backstop = readFileSync(
    new URL('../../../.github/workflows/actions-artifact-cleanup.yml', import.meta.url),
    'utf8',
  );
  const condition = backstop.match(/^ {4}if: (.+)(?:\n {6}.+)*/m)?.[0];
  assert.ok(condition);
  for (const path of ['.github/workflows/ci.yml', '.github/workflows/sdk-release-candidate.yml']) {
    for (const conclusion of ['success', 'failure', 'cancelled', 'skipped']) {
      const expression = condition
        .replace(/^ {4}if: (?:>-\s*)?/, '')
        .replaceAll('github.event.workflow_run.conclusion', JSON.stringify(conclusion))
        .replaceAll('github.event.workflow_run.path', JSON.stringify(path));
      const cleanup = Function(
        'startsWith',
        `return (${expression});`,
      )((value, prefix) => value.startsWith(prefix));
      assert.equal(cleanup, conclusion === 'success', `${path}: ${conclusion}`);
    }
  }
});
