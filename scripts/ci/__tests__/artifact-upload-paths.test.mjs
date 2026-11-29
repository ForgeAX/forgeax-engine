import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { artifactUploadPaths } from '../artifact-upload-paths.mjs';
import { resolvedUploadViolations } from '../check-no-reports.mjs';

const uploadPreload = '--import=./scripts/ci/finish-failed-artifact-upload.mjs';
const uploadNodeOptions = `\${{ env.NODE_OPTIONS }} ${uploadPreload}`;

test('acknowledgement recovery accepts only the submitted archive in this workflow run', async () => {
  const { confirmedArtifactId } = await import('../recover-finalized-artifact.mjs');
  const digest = `sha256:${'9'.repeat(64)}`;
  const sha = '1'.repeat(40);
  const receipt = { name: 'payload', digest, size: 216 };
  const run = { id: 7, head_sha: sha };
  const row = {
    id: 42,
    name: 'payload',
    digest,
    expired: false,
    size_in_bytes: 216,
    workflow_run: run,
  };
  const confirm = (rows) =>
    confirmedArtifactId(receipt, 'payload', run, { total_count: rows.length, artifacts: rows });
  assert.equal(confirm([row]), 42);
  for (const change of [
    { id: 0 },
    { name: 'other' },
    { digest: null },
    { size_in_bytes: 0 },
    { expired: true },
    { workflow_run: { ...run, id: 8 } },
    { workflow_run: { ...run, head_sha: '0'.repeat(40) } },
  ]) {
    assert.equal(confirm([{ ...row, ...change }]), undefined);
  }
  assert.equal(confirm([]), undefined);
  assert.equal(confirm([row, row]), undefined);
  const root = mkdtempSync(join(tmpdir(), 'forgeax-confirm-upload-'));
  const path = join(root, 'receipt');
  const output = join(root, 'output');
  writeFileSync(path, JSON.stringify(receipt));
  const server = createServer((request, response) => {
    if (request.url !== '/repos/owner/repo/actions/runs/7/artifacts?name=payload') {
      response.writeHead(404).end();
      return;
    }
    response.end(JSON.stringify({ total_count: 1, artifacts: [row] }));
  });
  try {
    await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
    await promisify(execFile)(process.execPath, ['scripts/ci/recover-finalized-artifact.mjs'], {
      env: {
        FORGEAX_ARTIFACT_RECEIPT: path,
        FORGEAX_ARTIFACT_EXPECTED_SHA: sha,
        FORGEAX_ARTIFACT_NAME: 'payload',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_RUN_ID: '7',
        GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
        GITHUB_OUTPUT: output,
        GITHUB_TOKEN: 'fixture',
      },
    });
    assert.equal(readFileSync(output, 'utf8'), 'artifact-id=42\n');
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('only stalled artifact creation or finalization releases the first transfer for recovery', async () => {
  const service = '/twirp/github.actions.results.api.v1.ArtifactService/';
  const root = mkdtempSync(join(tmpdir(), 'forgeax-finalize-'));
  const receipt = join(root, 'receipt.json');
  const server = createServer((request, response) => {
    const wait = request.headers['x-test-delay'] ? 800 : 0;
    setTimeout(() => response.end('confirmed'), wait).unref();
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  const port = server.address().port;
  const client = `
    import assert from 'node:assert/strict';
    import { request } from 'node:http';
    const send = (method, path, delayed) => new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: ${port}, method, path,
        headers: delayed ? { 'x-test-delay': '1' } : {} }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      if (path.endsWith('/FinalizeArtifact')) req.write(JSON.stringify({
        name: 'same-artifact', size: '128', hash: 'sha256:' + 'a'.repeat(64),
      }), 'utf8');
      req.end();
    });
    for (const operation of ['CreateArtifact', 'FinalizeArtifact']) {
      const path = '${service}' + operation;
      assert.equal(await send('POST', path, false), 200);
      await assert.rejects(send('POST', path, true), { code: 'ETIMEDOUT' });
    }
    assert.equal(await send('PUT', '/blob', true), 200);
  `;
  try {
    await promisify(execFile)(
      process.execPath,
      [uploadPreload, '--input-type=module', '-e', client],
      {
        env: {
          ...process.env,
          FORGEAX_ARTIFACT_METADATA_TIMEOUT_MS: '300',
          FORGEAX_ARTIFACT_RECEIPT: receipt,
        },
        timeout: 8_000,
      },
    );
    assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')), {
      name: 'same-artifact',
      size: 128,
      digest: `sha256:${'a'.repeat(64)}`,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    await new Promise((closed) => server.close(closed));
  }
});

test('failed upload processes release their open sockets before a retry', async () => {
  const runNode = promisify(execFile);
  const child = (source) =>
    runNode(process.execPath, ['--input-type=module', '--eval', source], {
      cwd: new URL('../../../', import.meta.url),
      env: { ...process.env, NODE_OPTIONS: uploadPreload },
      timeout: 20_000,
    }).catch((error) => error);
  const stalledUpload = `
    import { createServer } from 'node:net';
    createServer().listen(0, '127.0.0.1', () => {
      process.exitCode = 1;
      console.error('Upload progress stalled.');
    });
  `;
  const [after, ordinaryFailure, slowSuccess] = await Promise.all([
    child(stalledUpload),
    child('process.exitCode = 1;'),
    child("setTimeout(() => console.log('artifact-id=42'), 7_000);"),
  ]);
  assert.equal(after.code, 1);
  assert.match(after.stderr, /Upload progress stalled.*Failed attempt still running/s);
  assert.equal(ordinaryFailure.code, 1);
  assert.equal(ordinaryFailure.stderr, '');
  assert.equal(slowSuccess.stdout.trim(), 'artifact-id=42');
});

test('View failures retain actual browser evidence without retrying an empty report', async () => {
  const { parse } = await import('yaml');
  const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const upload = workflow.jobs['view-integration-shards'].steps.find((step) =>
    step.with?.name?.startsWith('failure-view-integration-evidence-'),
  );
  assert.ok(upload, 'the maintained View failure upload must exist');
  assert.equal(upload.name, 'Preserve View failure evidence');
  assert.equal(upload.uses, './.github/actions/upload-optional-artifact');
  assert.equal(upload.with['if-no-files-found'], 'ignore');
  const root = mkdtempSync(join(tmpdir(), 'forgeax-view-failure-evidence-'));
  try {
    const files = ['failure.png', 'journey.json', 'failure.html', 'project/package.json'];
    for (const file of files) {
      const target = join(root, 'artifacts/modeling-view', file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'evidence');
    }
    const faultSnapshot = join(root, 'artifacts/host-runtime-fault/execution.json');
    mkdirSync(join(root, 'artifacts/host-runtime-fault'), { recursive: true });
    writeFileSync(faultSnapshot, '{}');
    const { create } = await import('@actions/glob');
    const selected = await (
      await create(
        upload.with.path
          .split('\n')
          .filter(Boolean)
          .map((path) => join(root, path))
          .join('\n'),
      )
    ).glob();
    for (const file of files.slice(0, 3))
      assert.ok(selected.includes(join(root, 'artifacts/modeling-view', file)), file);
    assert.ok(selected.includes(faultSnapshot));
    assert.ok(!selected.includes(join(root, 'artifacts/modeling-view/project/package.json')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ordinary uploads preserve their original path without requiring a Git checkout', () => {
  const path = 'artifacts/native/\nartifacts/reports/raw.json\n';
  assert.equal(artifactUploadPaths({ path }), path);
  assert.equal(artifactUploadPaths({ path, includeBrowserScreenshots: 'false' }), path);
});

test('tracked source owners produce literal screenshot roots including glob characters', async () => {
  const root = mkdtempSync(join(tmpdir(), 'forgeax-screenshot-roots-'));
  try {
    const tracked = [
      'packages/probe [native]/src/__tests__/first.browser.test.ts',
      'packages/probe [native]/src/__tests__/second.browser-no-webgpu.test.ts',
      'apps/hello/probe/src/__tests__/probe.browser.test.ts',
      'packages/runtime/node_modules/dependency/index.js',
    ];
    const pictures = [
      ...new Set(
        tracked
          .filter((file) => file.endsWith('.test.ts'))
          .map((file) => `${dirname(file)}/__screenshots__/failure.png`),
      ),
    ];
    const excluded = 'packages/runtime/node_modules/dependency/reports/__screenshots__/failure.png';
    for (const file of [...pictures, excluded, 'artifacts/native/reports/raw.json']) {
      mkdirSync(join(root, file, '..'), { recursive: true });
      writeFileSync(join(root, file), 'evidence');
    }
    const path = artifactUploadPaths(
      { path: 'artifacts/native/', includeBrowserScreenshots: true },
      tracked,
    );
    const { create } = await import('@actions/glob');
    const selected = await (
      await create(
        path
          .split('\n')
          .map((pattern) => join(root, pattern))
          .join('\n'),
      )
    ).glob();
    for (const file of pictures) assert.ok(selected.includes(join(root, file)), file);
    assert.ok(!selected.includes(join(root, excluded)));
    assert.equal(path.split('\n').length, 3, 'one root per source directory');
    assert.equal(
      (await resolvedUploadViolations({ name: 'evidence', path }, root))[0]?.code,
      'reports-upload-file',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the CLI emits one multiline path value for both the report guard and upload', () => {
  const root = mkdtempSync(join(tmpdir(), 'forgeax upload % '));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    const source = 'apps/hello/probe/src/__tests__/probe.browser.test.ts';
    mkdirSync(join(root, source, '..'), { recursive: true });
    writeFileSync(join(root, source), '');
    execFileSync('git', ['add', '--', source], { cwd: root });
    const output = join(root, 'outputs');
    const result = spawnSync(process.execPath, [resolve('scripts/ci/artifact-upload-paths.mjs')], {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        FORGEAX_ARTIFACT_PATH: 'artifacts/native/',
        FORGEAX_INCLUDE_BROWSER_SCREENSHOTS: 'true',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const lines = readFileSync(output, 'utf8').trimEnd().split('\n');
    assert.ok(lines[0].startsWith('paths<<'));
    assert.equal(lines.at(-1), lines[0].slice('paths<<'.length));
    assert.deepEqual(lines.slice(1, -1), [
      'artifacts/native/',
      'apps/hello/probe/src/**/__screenshots__/**/*.png',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('optional artifact guards provision pinned Node even in aggregate jobs', async () => {
  const { parse } = await import('yaml');
  const action = parse(
    readFileSync(
      new URL('../../../.github/actions/upload-optional-artifact/action.yml', import.meta.url),
      'utf8',
    ),
  );
  const steps = action.runs.steps;
  const setup = steps.findIndex((step) => step.uses === 'actions/setup-node@v5');
  const guard = steps.findIndex((step) => step.name === 'Resolve owned artifact paths');
  const upload = steps.find((step) => step.uses === 'actions/upload-artifact@v6');
  assert.ok(setup >= 0 && setup < guard);
  assert.equal(steps[setup].with['node-version-file'], '.nvmrc');
  assert.equal(steps[setup].with['package-manager-cache'], false);
  assert.equal(upload.env.NODE_OPTIONS, uploadNodeOptions);
});

test('required artifact transport has three same-name attempts with bounded staggered recovery', async () => {
  const { parse } = await import('yaml');
  const action = parse(
    readFileSync('.github/actions/upload-artifact-with-retry/action.yml', 'utf8'),
  );
  const uploads = action.runs.steps.filter((step) => step.uses === 'actions/upload-artifact@v6');
  assert.deepEqual(
    uploads.map((step) => step.id),
    ['upload', 'retry_1', 'retry_2'],
  );
  for (const [index, step] of uploads.entries()) {
    assert.equal(step.with.name, uploads[0].with.name);
    assert.equal(step.with.path, uploads[0].with.path);
    assert.equal(step.with['include-hidden-files'], uploads[0].with['include-hidden-files']);
    assert.equal(step.with['compression-level'], uploads[0].with['compression-level']);
    assert.equal(step.env.ACTIONS_ARTIFACT_UPLOAD_TIMEOUT_MS, '60000');
    assert.equal(step.env.FORGEAX_ARTIFACT_METADATA_TIMEOUT_MS, index === 0 ? '45000' : undefined);
    assert.equal(step.env.NODE_OPTIONS, uploadNodeOptions);
    if (index > 0) assert.equal(step.with.overwrite, true);
  }
  assert.equal(uploads[2].if, "inputs.required == 'true' && steps.retry_1.outcome == 'failure'");
  const waits = action.runs.steps.filter((step) => step.name?.startsWith('Back off before retry'));
  assert.deepEqual(
    waits.map((step) => step.run.trim()),
    ['sleep $((15 + RANDOM % 6))', 'sleep $((30 + RANDOM % 11))'],
  );
  assert.ok(action.outputs['artifact-id'].value.includes('steps.retry_2.outputs.artifact-id'));
  const failed = action.runs.steps.find(
    (step) => step.name === 'Fail after exhausted artifact transfer',
  );
  for (const step of uploads)
    assert.ok(failed.if.includes(`steps.${step.id}.outcome != 'success'`));
});

test('artifact observation records the actual recovered attempt, including two RPC resets', {
  skip: process.platform !== 'linux',
}, async () => {
  const { parse } = await import('yaml');
  const action = parse(
    readFileSync('.github/actions/upload-artifact-with-retry/action.yml', 'utf8'),
  );
  const finish = action.runs.steps.find((step) => step.id === 'upload-observation');
  assert.ok(finish.if.includes("steps.retry_2.outcome == 'success'"));
  const root = mkdtempSync(join(tmpdir(), 'forgeax-upload-observation-'));
  try {
    for (const [attempt, confirmed] of [
      [1, false],
      [1, true],
      [2, false],
      [3, false],
    ]) {
      const output = join(root, `attempt-${attempt}-${confirmed}`);
      const result = spawnSync('bash', ['-euo', 'pipefail', '-c', finish.run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          STARTED_AT: new Date(Date.now() - 1000).toISOString(),
          STARTED_MILLIS: String(Date.now() - 1000),
          CONFIRMED_ID: confirmed ? '42' : '',
          UPLOAD_OUTCOME: attempt === 1 && !confirmed ? 'success' : 'failure',
          RETRY_1_OUTCOME: attempt === 2 ? 'success' : 'failure',
          RETRY_2_OUTCOME: attempt === 3 ? 'success' : 'skipped',
        },
      });
      assert.equal(result.status, 0, result.stderr);
      const facts = Object.fromEntries(
        readFileSync(output, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      );
      assert.equal(facts.transfer_attempt, String(attempt));
      assert.ok(Number(facts.elapsed_seconds) >= 1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
