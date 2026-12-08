import {
  spawnSync as childSpawnSync,
  execFile as execFileCallback,
  spawn,
} from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  assertReleaseSource,
  developmentVersion,
  engineReleaseNotes,
  releasePolicy,
  releaseTag,
} from './release-policy.mjs';

const execFile = promisify(execFileCallback);
const stateWriteQueues = new WeakMap();
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const OWNER = 'forgeax-engine-release';
const NATIVE_INPUTS = [
  'packages/physics-rapier2d/pkg',
  'packages/physics-rapier3d/pkg',
  'packages/ui-blitz/pkg',
  'packages/modeling-kernel-wasm/pkg',
  'packages/render-kernel/wasm',
  'packages/wgpu-wasm/pkg',
  'packages/fbx/pkg',
  'packages/codec/pkg',
];
const LANES = ['native', 'build'];
const SUBMODULES_BY_LANE = {
  native: ['third_party/blitz', 'third_party/wgpu'],
  build: [],
};

function option(name) {
  const index = args.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const result = args[index + 1];
  if (result === undefined || result.startsWith('--'))
    throw new Error(`engine-release-option-value-missing: ${name}`);
  return result;
}

function has(name) {
  return args.includes(`--${name}`);
}

function git(cwd, ...gitArgs) {
  const result = spawnSync('git', gitArgs, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(
      `engine-release-git-failed: ${gitArgs.join(' ')}: ${String(result.stderr).trim()}`,
    );
  }
  return result.stdout.trim();
}

function githubRepository(name) {
  const remote = git(root, 'remote', 'get-url', 'origin');
  const match = /(?:github\.com[:/])([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(remote);
  if (!match) throw new Error('engine-release-github-origin-invalid');
  return `${match[1]}/${name ?? match[2]}`;
}

function lanePath(run, name) {
  return resolve(run.worktreesRoot, name);
}

function spawnSync(command, commandArgs, options) {
  return childSpawnSync(command, commandArgs, options);
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function execCapture(
  command,
  commandArgs,
  { cwd = root, env = process.env, maxBuffer = 4 * 1024 * 1024 } = {},
) {
  const { stdout } = await execFile(command, commandArgs, { cwd, env, maxBuffer });
  return stdout.trim();
}

function pinnedNodePaths(home, version) {
  const nvmRoot = process.env.NVM_DIR ?? resolve(home, '.nvm');
  return [
    resolve(nvmRoot, 'versions/node', `v${version}`, 'bin/node'),
    resolve(home, '.local/share/mise/installs/node', version, 'bin/node'),
    resolve(home, '.fnm/node-versions', version, 'installation/bin/node'),
    resolve('/usr/local/nvm/versions/node', `v${version}`, 'bin/node'),
  ];
}

function reexecutePinnedNode(node) {
  const result = spawnSync(
    node,
    [resolve(root, 'scripts/forgeax/local-engine-release.mjs'), ...args],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: 'inherit',
      env: { ...process.env, FORGEAX_LOCAL_RELEASE_REEXEC: '1' },
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  return 'reexecuted';
}

async function tryPinnedNode(node, expected) {
  if (!(await exists(node))) return undefined;
  try {
    const actual = await execCapture(node, ['--version'], { cwd: root, maxBuffer: 4096 });
    if (actual !== expected) return undefined;
    return reexecutePinnedNode(node);
  } catch (cause) {
    if (cause?.status !== undefined) throw cause;
    return undefined;
  }
}

async function reexecuteAvailableNode(candidates, expected) {
  for (const candidate of candidates) {
    const result = await tryPinnedNode(candidate, expected);
    if (result) return result;
  }
  return undefined;
}

async function installPinnedNode(home, version, expected) {
  const cacheRoot = resolve(home, '.cache', 'forgeax-engine-release');
  const installRoot = resolve(cacheRoot, `node-v${version}-linux-x64`);
  const installedNode = resolve(installRoot, 'bin/node');
  if (await exists(installedNode)) {
    const actual = await execCapture(installedNode, ['--version'], { cwd: root, maxBuffer: 4096 });
    if (actual !== expected) throw new Error('engine-release-cached-node-version-mismatch');
    return installedNode;
  }

  await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
  const stagingRoot = await mkdtemp(resolve(cacheRoot, `.node-${version}-`));
  try {
    const archiveName = `node-v${version}-linux-x64.tar.xz`;
    const releaseUrl = `https://nodejs.org/dist/v${version}`;
    const [archiveResponse, sumsResponse] = await Promise.all([
      fetch(`${releaseUrl}/${archiveName}`),
      fetch(`${releaseUrl}/SHASUMS256.txt`),
    ]);
    if (!archiveResponse.ok || !sumsResponse.ok)
      throw new Error('engine-release-node-download-failed');
    const [archiveBytes, sums] = await Promise.all([
      archiveResponse.arrayBuffer().then((bytes) => Buffer.from(bytes)),
      sumsResponse.text(),
    ]);
    const checksumLine = sums.split(/\r?\n/).find((line) => line.trim().endsWith(archiveName));
    const expectedDigest = checksumLine?.trim().split(/\s+/)[0];
    const actualDigest = createHash('sha256').update(archiveBytes).digest('hex');
    if (!/^[0-9a-f]{64}$/.test(expectedDigest ?? '') || actualDigest !== expectedDigest) {
      throw new Error('engine-release-node-archive-checksum-mismatch');
    }
    const archivePath = resolve(stagingRoot, archiveName);
    const extractRoot = resolve(stagingRoot, 'install');
    await writeFile(archivePath, archiveBytes, { mode: 0o600 });
    await mkdir(extractRoot);
    await execFile('tar', ['-xJf', archivePath, '--strip-components=1', '-C', extractRoot], {
      cwd: root,
      maxBuffer: 16 * 1024,
    });
    const stagedNode = resolve(extractRoot, 'bin/node');
    const actual = await execCapture(stagedNode, ['--version'], { cwd: root, maxBuffer: 4096 });
    if (actual !== expected) throw new Error('engine-release-downloaded-node-version-mismatch');
    if (await exists(installRoot)) throw new Error('engine-release-node-cache-install-race');
    await rename(extractRoot, installRoot);
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
  return installedNode;
}

async function ensurePinnedNode() {
  const version = (await readFile(resolve(root, '.nvmrc'), 'utf8')).trim().replace(/^v/, '');
  const expected = `v${version}`;
  if (process.version === expected) {
    process.env.PATH = `${dirname(process.execPath)}:${process.env.PATH}`;
    return;
  }
  if (process.env.FORGEAX_LOCAL_RELEASE_REEXEC === '1') {
    throw new Error(
      `engine-release-node-version-mismatch: expected ${expected}, got ${process.version}`,
    );
  }
  const home = process.env.HOME ?? homedir();
  const reexecuted = await reexecuteAvailableNode(pinnedNodePaths(home, version), expected);
  if (reexecuted) return reexecuted;
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error(
      `engine-release-host-unsupported: pinned Node bootstrap supports Linux x64; got ${process.platform}-${process.arch}`,
    );
  }
  const installedNode = await installPinnedNode(home, version, expected);
  return reexecutePinnedNode(installedNode);
}

async function runCommand(run, stepName, command, commandArgs, options = {}) {
  const logPath = resolve(run.root, 'logs', `${stepName.replace(/[^0-9A-Za-z._-]/g, '-')}.log`);
  await mkdir(dirname(logPath), { recursive: true });
  const log = createWriteStream(logPath, { flags: 'a', mode: 0o600 });
  const fullArgs = [
    'run',
    '--mode',
    options.mode ?? 'shared',
    '--owner',
    OWNER,
    '--',
    command,
    ...commandArgs,
  ];
  const childEnvironment = { ...process.env, ...options.env };
  if (!options.npmAuth) {
    delete childEnvironment.NPM_TOKEN;
    delete childEnvironment.NODE_AUTH_TOKEN;
    delete childEnvironment.NPM_CONFIG_USERCONFIG;
  }
  if (!options.githubAuth) {
    delete childEnvironment.GH_TOKEN;
    delete childEnvironment.GITHUB_TOKEN;
    delete childEnvironment.FORGEAX_GAMES_GITHUB_TOKEN;
  }
  process.stdout.write(`[engine-release] ${stepName}\n`);
  const sharedGate =
    process.env.GITHUB_ACTIONS !== 'true' || spawnSync('which', ['forgeax-task-gate']).status === 0;
  const child = spawn(
    sharedGate ? 'forgeax-task-gate' : command,
    sharedGate ? fullArgs : commandArgs,
    {
      cwd: options.cwd ?? root,
      env: childEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    log.write(chunk);
    if (!options.quietStdout) process.stdout.write(chunk);
    if (stdout.length < 2_000_000) stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    log.write(chunk);
    process.stderr.write(chunk);
    if (stderr.length < 200_000) stderr += chunk.toString();
  });
  const code = await new Promise((accept, reject) => {
    child.once('error', reject);
    child.once('close', accept);
  });
  await new Promise((accept, reject) => log.end((error) => (error ? reject(error) : accept())));
  if (code !== 0)
    throw new Error(`engine-release-step-failed: ${stepName}; log=${logPath}; exit=${code}`);
  return { stdout, stderr, logPath };
}

async function step(run, name, action, verify = async () => true) {
  if (run.state.steps[name]?.status === 'passed' && (await verify())) {
    process.stdout.write(`[engine-release] reuse ${name}\n`);
    return;
  }
  run.state.steps[name] = { status: 'running', startedAt: new Date().toISOString() };
  run.state.lastFailure = undefined;
  await saveState(run);
  try {
    await action();
    run.state.steps[name] = { status: 'passed', completedAt: new Date().toISOString() };
    run.state.lastFailure = undefined;
    await saveState(run);
  } catch (cause) {
    run.state.steps[name] = {
      status: 'failed',
      failedAt: new Date().toISOString(),
      message: cause instanceof Error ? cause.message : String(cause),
    };
    run.state.lastFailure = { step: name, at: new Date().toISOString() };
    await saveState(run);
    throw cause;
  }
}

async function saveState(run) {
  const previous = stateWriteQueues.get(run) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(async () => {
      run.state.updatedAt = new Date().toISOString();
      await atomicJson(run.statePath, run.state);
      await atomicJson(resolve(run.base, 'current.json'), {
        schemaVersion: 1,
        version: run.version,
        sourceCommit: run.sourceCommit,
        runId: run.state.localRunId,
        status: run.state.status,
        statePath: run.statePath,
        updatedAt: run.state.updatedAt,
      });
    });
  stateWriteQueues.set(run, next);
  await next;
}

async function readRegistryTags(packageName) {
  const raw = await execCapture('npm', ['view', packageName, 'dist-tags', '--json'], { cwd: root });
  const result = JSON.parse(raw);
  const tags = Array.isArray(result) && result.length === 1 ? result[0] : result;
  if (typeof tags.latest !== 'string' || typeof tags.next !== 'string') {
    throw new Error(`engine-release-registry-tags-invalid: ${packageName}`);
  }
  return tags;
}

async function findCommitByPrefix(branchTip, prefix) {
  if (!/^[0-9a-f]{12}$/.test(prefix)) throw new Error('engine-release-source-sha-prefix-invalid');
  const commits = await execCapture('git', ['rev-list', branchTip], {
    cwd: root,
    maxBuffer: 32 * 1024 * 1024,
  });
  const matches = commits.split('\n').filter((commit) => commit.startsWith(prefix));
  if (matches.length !== 1)
    throw new Error(`engine-release-source-prefix-match-count: ${prefix}: ${matches.length}`);
  return matches[0];
}

async function resumeCurrentRelease(base, requestedVersion, requestedSha) {
  if (requestedVersion) return undefined;
  const currentPath = resolve(base, 'current.json');
  if (!(await exists(currentPath))) return undefined;
  const current = JSON.parse(await readFile(currentPath, 'utf8'));
  if (current.status === 'complete') return undefined;
  const statePath = resolve(base, current.version, 'local-release-state.json');
  if (!(await exists(statePath))) return undefined;
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  if (requestedSha && requestedSha !== state.sourceCommit)
    throw new Error('engine-release-pinned-source-cannot-change');
  return {
    base,
    version: state.version,
    sourceCommit: state.sourceCommit,
    state,
  };
}

async function resumeSelectedVersion(base, version, sourceCommit) {
  if (version === undefined) return undefined;
  releasePolicy(version);
  const statePath = resolve(base, version, 'local-release-state.json');
  if (!(await exists(statePath))) return undefined;
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  if (sourceCommit && sourceCommit !== state.sourceCommit)
    throw new Error('engine-release-pinned-source-cannot-change');
  return { base, version, sourceCommit: state.sourceCommit, state };
}

async function resolveMainSource(version, requestedSource) {
  await execCapture(
    'git',
    [
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      'origin',
      '+refs/heads/main:refs/remotes/origin/main',
    ],
    { cwd: root, env: releaseEnvironment() },
  );
  const branchTip = git(root, 'rev-parse', 'origin/main');
  let sourceCommit = requestedSource;
  if (version && sourceCommit === undefined) {
    const shaPrefix = version.match(/-dev\.[0-9]+\.([0-9a-f]{12})$/)?.[1];
    if (!shaPrefix) throw new Error('engine-release-development-version-source-missing');
    sourceCommit = await findCommitByPrefix(branchTip, shaPrefix);
  }
  sourceCommit ??= branchTip;
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) throw new Error('engine-release-source-sha-invalid');
  try {
    git(root, 'merge-base', '--is-ancestor', sourceCommit, branchTip);
  } catch {
    throw new Error(`engine-release-source-not-on-main: ${sourceCommit}`);
  }
  return { sourceCommit, branchTip };
}

async function nextDevelopmentVersion(sourceCommit) {
  const engineTags = await readRegistryTags('@forgeax/engine');
  return developmentVersion(engineTags.latest, engineTags.next, sourceCommit);
}

async function resolveReleaseBranchSource(version, sourceCommit) {
  if (!/^[0-9a-f]{40}$/.test(sourceCommit ?? ''))
    throw new Error('engine-release-full-source-sha-required');
  await execCapture(
    'git',
    [
      'fetch',
      '--no-tags',
      '--no-recurse-submodules',
      'origin',
      '+refs/heads/rc:refs/remotes/origin/rc',
      '+refs/heads/stable:refs/remotes/origin/stable',
    ],
    { cwd: root, env: releaseEnvironment() },
  );
  const tips = {
    rc: git(root, 'rev-parse', 'origin/rc'),
    stable: git(root, 'rev-parse', 'origin/stable'),
  };
  const ancestor = (before, after) =>
    spawnSync('git', ['merge-base', '--is-ancestor', before, after], { cwd: root }).status === 0;
  const branch = assertReleaseSource(version, sourceCommit, tips, ancestor);
  if (
    releasePolicy(version).channel === 'stable' &&
    (sourceCommit !== tips.rc || !ancestor(tips.stable, sourceCommit))
  )
    throw new Error('engine-release-stable-requires-exact-rc-tip-and-fast-forward');
  git(root, 'cat-file', '-e', `${sourceCommit}:scripts/forgeax/engine-authoring-package.mjs`);
  return { sourceCommit, branchTip: tips[branch] };
}

function assertVersionSource(version, sourceCommit) {
  if (!version.endsWith(`.${sourceCommit.slice(0, 12)}`)) {
    throw new Error('engine-release-version-source-mismatch');
  }
}

async function selectRelease() {
  const base = resolve(root, option('output') ?? 'artifacts/engine-release');
  const requestedVersion = option('version');
  const requestedSha = option('source-sha');
  const current = await resumeCurrentRelease(base, requestedVersion, requestedSha);
  const previous = current ?? (await resumeSelectedVersion(base, requestedVersion, requestedSha));
  const selectedVersion = previous?.version ?? requestedVersion;
  if (selectedVersion && releasePolicy(selectedVersion).channel !== 'next') {
    const source = await resolveReleaseBranchSource(
      selectedVersion,
      previous?.sourceCommit ?? requestedSha,
    );
    return {
      base,
      version: selectedVersion,
      ...source,
      state: previous?.state,
    };
  }
  if (previous) return previous;

  const { sourceCommit, branchTip } = await resolveMainSource(requestedVersion, requestedSha);
  const version = requestedVersion || (await nextDevelopmentVersion(sourceCommit));
  assertVersionSource(version, sourceCommit);
  return { base, version, sourceCommit, branchTip };
}

async function createRun(selection) {
  const runRoot = resolve(selection.base, selection.version);
  const statePath = resolve(runRoot, 'local-release-state.json');
  if (!selection.state && (await exists(runRoot))) {
    const entries = await readdir(runRoot);
    if (entries.length > 0) throw new Error(`engine-release-run-directory-unlocked: ${runRoot}`);
  }
  await mkdir(runRoot, { recursive: true });
  const policy = releasePolicy(selection.version);
  const state = selection.state ?? {
    schemaVersion: 1,
    localRunId: randomUUID(),
    version: selection.version,
    channel: policy.channel,
    sourceBranch: policy.branch,
    sourceCommit: selection.sourceCommit,
    sourceBranchTipAtSelection: selection.branchTip ?? selection.sourceCommit,
    witnessCommit: option('witness-sha') ?? selection.sourceCommit,
    controllerCommit: git(root, 'rev-parse', 'HEAD'),
    worktreesRoot: resolve(
      option('worktrees') ?? resolve(process.env.HOME ?? homedir(), '.worktrees'),
      `forgeax-engine-release-${selection.version}-${randomUUID().slice(0, 8)}`,
    ),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'candidate',
    steps: {},
    worktrees: {},
  };
  if (
    state.version !== selection.version ||
    state.sourceCommit !== selection.sourceCommit ||
    state.channel !== policy.channel ||
    state.sourceBranch !== policy.branch
  )
    throw new Error('engine-release-run-lock-mismatch');
  state.worktreesRoot ??= resolve(
    process.env.HOME ?? homedir(),
    '.worktrees',
    `forgeax-engine-release-${selection.version}-${state.localRunId.slice(0, 8)}`,
  );
  const run = {
    base: selection.base,
    root: runRoot,
    statePath,
    version: selection.version,
    sourceCommit: selection.sourceCommit,
    state,
    worktreesRoot: state.worktreesRoot,
    candidateRoot: resolve(runRoot, 'candidate'),
  };
  await saveState(run);
  return run;
}

async function materializePinnedSource(run, worktree, relativePath, repository) {
  const treeEntry = git(worktree, 'ls-tree', 'HEAD', relativePath);
  const match = /^160000 commit ([0-9a-f]{40})\t/.exec(treeEntry);
  if (!match) return;
  const commit = match[1];
  const path = resolve(worktree, relativePath);
  if (await exists(resolve(path, '.git'))) {
    try {
      if (git(path, 'rev-parse', 'HEAD') === commit) return;
    } catch {}
  }
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true });
  const label = relativePath.replaceAll('/', '-');
  await runCommand(run, `pin-${label}-init`, 'git', ['init', '--quiet', path], { cwd: worktree });
  await runCommand(
    run,
    `pin-${label}-remote`,
    'git',
    ['-C', path, 'remote', 'add', 'origin', `https://github.com/${repository}.git`],
    { cwd: worktree },
  );
  await runCommand(
    run,
    `pin-${label}-fetch`,
    'git',
    ['-C', path, 'fetch', '--quiet', '--depth=1', 'origin', commit],
    { cwd: worktree, env: releaseEnvironment(), githubAuth: true },
  );
  await runCommand(
    run,
    `pin-${label}-checkout`,
    'git',
    ['-C', path, 'checkout', '--quiet', '--detach', 'FETCH_HEAD'],
    { cwd: worktree, env: releaseEnvironment(), githubAuth: true },
  );
  if (git(path, 'rev-parse', 'HEAD') !== commit)
    throw new Error(`engine-release-pinned-source-mismatch: ${relativePath}`);
}

async function assertWorktreeIdentity(run, name, path, errorCode) {
  const actual = git(path, 'rev-parse', 'HEAD');
  const expectedCommon = resolve(root, git(root, 'rev-parse', '--git-common-dir'));
  const actualCommon = resolve(path, git(path, 'rev-parse', '--git-common-dir'));
  if (actual !== run.sourceCommit || actualCommon !== expectedCommon) {
    throw new Error(`${errorCode}: ${name}`);
  }
}

async function ensureLaneWorktree(run, name, path) {
  if (run.state.worktrees[name] && (await exists(resolve(path, '.git')))) {
    await assertWorktreeIdentity(run, name, path, 'engine-release-worktree-identity-mismatch');
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  if (await exists(path)) {
    if (!(await exists(resolve(path, '.git'))))
      throw new Error(`engine-release-worktree-path-already-exists: ${path}`);
    await assertWorktreeIdentity(
      run,
      name,
      path,
      'engine-release-worktree-recovery-identity-mismatch',
    );
  } else {
    await execCapture('git', ['worktree', 'add', '--detach', path, run.sourceCommit], {
      cwd: root,
      env: releaseEnvironment(),
    });
  }
  run.state.worktrees[name] = { path, sourceCommit: run.sourceCommit };
  await saveState(run);
}

async function prepareWorktreeSubmodules(run, name, path, stateKey) {
  if (name === 'build') return;
  if (!(await exists(resolve(path, '.gitmodules')))) return;
  const submodulePaths = name === 'mirror' ? undefined : (SUBMODULES_BY_LANE[name] ?? []);
  if (submodulePaths !== undefined && submodulePaths.length === 0) return;
  const submoduleArgs = ['submodule', 'update', '--init', '--recursive'];
  if (submodulePaths !== undefined) submoduleArgs.push('--', ...submodulePaths);
  await runCommand(run, `${stateKey}.submodules`, 'git', submoduleArgs, {
    cwd: path,
    env: releaseEnvironment(),
    githubAuth: true,
  });
}

async function prepareWorktreeLfs(run, name, path, stateKey) {
  if (name !== 'build' && name !== 'mirror') return;
  if (!(await exists(resolve(path, '.gitattributes')))) return;
  const attributes = await readFile(resolve(path, '.gitattributes'), 'utf8');
  if (!attributes.includes('filter=lfs')) return;
  await runCommand(run, `${stateKey}.lfs`, 'git', ['lfs', 'pull'], {
    cwd: path,
    env: releaseEnvironment(),
    githubAuth: true,
  });
}

async function prepareMirrorSubmoduleLfs(run, name, path, stateKey) {
  if (name !== 'mirror') return;
  await runCommand(
    run,
    `${stateKey}.submodule-lfs`,
    'git',
    ['submodule', 'foreach', '--recursive', 'git lfs pull'],
    {
      cwd: path,
      env: releaseEnvironment(),
      githubAuth: true,
    },
  );
}

async function prepareWorktree(run, name) {
  const path = lanePath(run, name);
  const stateKey = `worktree.${name}`;
  await ensureLaneWorktree(run, name, path);
  await prepareWorktreeSubmodules(run, name, path, stateKey);
  await prepareWorktreeLfs(run, name, path, stateKey);
  await prepareMirrorSubmoduleLfs(run, name, path, stateKey);
  const sourceNode = (await readFile(resolve(path, '.nvmrc'), 'utf8')).trim().replace(/^v/, '');
  if (`v${sourceNode}` !== process.version)
    throw new Error(`engine-release-source-node-version-mismatch: ${name}`);
  await materializePinnedSource(run, path, 'tools/view', githubRepository('forgeax-view'));
  await materializePinnedSource(
    run,
    path,
    'packages/modeling',
    githubRepository('forgeax-modeling'),
  );
  await preparePinnedNpm(run, path);
  const modulesPath = resolve(path, 'node_modules');
  const pnpmVersion = (await readFile(resolve(path, '.pnpm-version'), 'utf8')).trim();
  await step(run, `${stateKey}.pnpm`, () =>
    runCommand(
      run,
      `${stateKey}.pnpm`,
      'corepack',
      ['prepare', `pnpm@${pnpmVersion}`, '--activate'],
      { cwd: path },
    ),
  );
  await step(
    run,
    `${stateKey}.install`,
    () =>
      runCommand(
        run,
        `${stateKey}.install`,
        'pnpm',
        ['install', '--frozen-lockfile', '--ignore-scripts'],
        {
          cwd: path,
          env: releaseEnvironment(),
        },
      ),
    () => exists(resolve(modulesPath, '.modules.yaml')),
  );
  return path;
}

function releaseEnvironment() {
  const environment = { ...process.env };
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (token) {
    environment.GH_TOKEN = token;
    environment.GITHUB_TOKEN = token;
  }
  const configIndex = Number(environment.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(configIndex) || configIndex < 0) {
    throw new Error('engine-release-git-config-count-invalid');
  }
  environment.GIT_CONFIG_COUNT = String(configIndex + 1);
  environment[`GIT_CONFIG_KEY_${configIndex}`] = 'credential.helper';
  environment[`GIT_CONFIG_VALUE_${configIndex}`] = '!gh auth git-credential';
  environment.GIT_TERMINAL_PROMPT = '0';
  return environment;
}

async function sourceMirrorEnvironment(githubToken) {
  const environment = releaseEnvironment();
  const sourceToken = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? githubToken;
  let publicToken = process.env.FORGEAX_GAMES_GITHUB_TOKEN;
  const tokenFile = process.env.FORGEAX_GAMES_GITHUB_TOKEN_FILE;
  if (!publicToken && tokenFile) {
    const path = resolve(tokenFile);
    const info = await stat(path);
    if (!info.isFile()) throw new Error('engine-release-public-mirror-token-file-invalid');
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      throw new Error('engine-release-public-mirror-token-file-must-be-private');
    }
    publicToken = (await readFile(path, 'utf8')).trim();
    if (!publicToken || /\s/.test(publicToken)) {
      throw new Error('engine-release-public-mirror-token-file-invalid');
    }
  }
  publicToken ??= githubToken;
  if (!sourceToken || !publicToken) throw new Error('engine-release-source-mirror-auth-required');
  environment.GH_TOKEN = sourceToken;
  environment.GITHUB_TOKEN = sourceToken;
  environment.FORGEAX_GAMES_GITHUB_TOKEN = publicToken;
  return environment;
}

async function ensureGitHubAuth() {
  const configuredToken = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
  if (configuredToken) return configuredToken;
  try {
    const token = await execCapture('gh', ['auth', 'token'], { cwd: root, maxBuffer: 4096 });
    if (!token) throw new Error('empty-token');
    return token;
  } catch {
    throw new Error('engine-release-github-auth-required: run gh auth login');
  }
}

async function verifyLocalHost(run) {
  run.xdgRuntimeDir = await mkdtemp(resolve(tmpdir(), 'forgeax-engine-xdg-runtime-'));
  process.env.XDG_RUNTIME_DIR = run.xdgRuntimeDir;
  const required = ['Xvfb', 'google-chrome'];
  for (const command of required) {
    try {
      await execFile('which', [command], { cwd: root, maxBuffer: 4096 });
    } catch {
      throw new Error(`engine-release-host-tool-missing: ${command}`);
    }
  }
  const icd = await runCommand(
    run,
    'resolve-lavapipe',
    process.execPath,
    ['scripts/ci/resolve-lavapipe-icd.mjs'],
    { cwd: root },
  );
  const path = icd.stdout.trim().split('\n').at(-1);
  if (!path) throw new Error('engine-release-lavapipe-icd-missing');
  process.env.VK_ICD_FILENAMES = path;
  process.env.VK_DRIVER_FILES = path;
  process.env.LP_NUM_THREADS = '4';
  process.env.FORGEAX_CHROME_CHANNEL = 'chrome';
  process.env.FORGEAX_BROWSER_HEADLESS = '0';
  process.env.FORGEAX_TEMPLATE_SMOKE_SERVER_STARTUP_TIMEOUT_MS = '180000';
}

async function preparePinnedNpm(run, worktree) {
  const npmVersion = (await readFile(resolve(worktree, '.npm-version'), 'utf8')).trim();
  const installRoot = resolve(run.root, 'tools', `npm-${npmVersion}`);
  const npmPath = resolve(installRoot, 'node_modules/.bin/npm');
  let actual;
  if (await exists(npmPath)) {
    try {
      actual = await execCapture(npmPath, ['--version'], { cwd: worktree });
    } catch {
      actual = undefined;
    }
  }
  if (actual !== npmVersion) {
    await rm(installRoot, { recursive: true, force: true });
    await mkdir(installRoot, { recursive: true });
    await runCommand(
      run,
      'install-pinned-npm',
      'npm',
      [
        'install',
        '--prefix',
        installRoot,
        '--no-save',
        '--ignore-scripts',
        '--no-package-lock',
        '--no-audit',
        '--no-fund',
        `npm@${npmVersion}`,
      ],
      { cwd: worktree },
    );
    actual = await execCapture(npmPath, ['--version'], { cwd: worktree });
  }
  if (actual !== npmVersion) throw new Error('engine-release-pinned-npm-version-mismatch');
  process.env.PATH = `${dirname(npmPath)}:${process.env.PATH}`;
}

async function prepareNativeInputs(run) {
  const native = await prepareWorktree(run, 'native');
  const env = releaseEnvironment();
  for (const dimension of ['2d', '3d']) {
    const verifyArgs = ['scripts/forgeax/build-rapier-native.mjs', dimension, '--verify'];
    let ready = true;
    try {
      await runCommand(run, `rapier-${dimension}-verify`, process.execPath, verifyArgs, {
        cwd: native,
        env,
      });
    } catch {
      ready = false;
    }
    if (!ready) {
      try {
        await runCommand(
          run,
          `rapier-${dimension}-hydrate`,
          process.execPath,
          ['scripts/ci/rapier-release-payload.mjs', '--hydrate', dimension],
          { cwd: native, env, githubAuth: true },
        );
        await runCommand(run, `rapier-${dimension}-verify-hydrated`, process.execPath, verifyArgs, {
          cwd: native,
          env,
        });
        ready = true;
      } catch {
        ready = false;
      }
      if (!ready) {
        await runCommand(
          run,
          `rapier-${dimension}-build`,
          process.execPath,
          ['scripts/forgeax/build-rapier-native.mjs', dimension],
          { cwd: native, env },
        );
        await runCommand(run, `rapier-${dimension}-verify-final`, process.execPath, verifyArgs, {
          cwd: native,
          env,
        });
      }
    }
  }
  const uiPackage = resolve(native, 'packages/ui-blitz/Cargo.toml');
  if (await exists(uiPackage)) {
    try {
      await runCommand(
        run,
        'ui-blitz-verify',
        process.execPath,
        ['packages/ui-blitz/scripts/verify-current.mjs'],
        { cwd: native, env },
      );
    } catch {
      try {
        await runCommand(
          run,
          'ui-blitz-ensure',
          process.execPath,
          ['packages/ui-blitz/scripts/ensure-wasm.mjs'],
          { cwd: native, env, githubAuth: true },
        );
      } catch {}
      try {
        await runCommand(
          run,
          'ui-blitz-verify-hydrated',
          process.execPath,
          ['packages/ui-blitz/scripts/verify-current.mjs'],
          { cwd: native, env },
        );
      } catch {
        await runCommand(
          run,
          'ui-blitz-build',
          process.execPath,
          ['packages/ui-blitz/scripts/build-wasm.mjs'],
          { cwd: native, env },
        );
        await runCommand(
          run,
          'ui-blitz-verify-final',
          process.execPath,
          ['packages/ui-blitz/scripts/verify-current.mjs'],
          { cwd: native, env },
        );
      }
    }
  }
  try {
    await runCommand(
      run,
      'wgpu-wasm-fetch',
      'pnpm',
      ['-F', '@forgeax/engine-wgpu-wasm', 'fetch-wasm'],
      { cwd: native, env, githubAuth: true },
    );
  } catch {}
  try {
    await runCommand(
      run,
      'wgpu-wasm-verify',
      process.execPath,
      ['packages/wgpu-wasm/scripts/verify-current.mjs'],
      { cwd: native, env },
    );
  } catch {
    await runCommand(
      run,
      'wgpu-wasm-build',
      'pnpm',
      ['-F', '@forgeax/engine-wgpu-wasm', 'build:wasm'],
      { cwd: native, env },
    );
    await runCommand(
      run,
      'wgpu-wasm-verify-final',
      process.execPath,
      ['packages/wgpu-wasm/scripts/verify-current.mjs'],
      { cwd: native, env },
    );
  }
  for (const owner of ['fbx', 'codec']) {
    await runCommand(
      run,
      `${owner}-wasm-ensure`,
      process.execPath,
      [`packages/${owner}/scripts/ensure-wasm.mjs`],
      { cwd: native, env, githubAuth: true },
    );
  }
  await ensureRenderKernelWasm(run, native, env);
  const availableInputs = [];
  for (const path of NATIVE_INPUTS) {
    if (await exists(resolve(native, path))) availableInputs.push(path);
  }
  await writeFile(
    resolve(run.root, 'native-inputs-ready.json'),
    `${JSON.stringify({ sourceCommit: run.sourceCommit, completedAt: new Date().toISOString(), inputs: availableInputs })}\n`,
  );
  return native;
}

async function ensureRenderKernelWasm(run, native, env) {
  const wasmFile = 'packages/render-kernel/wasm/forgeax_render_kernel_wasm_bg.wasm';
  const targetWasm = resolve(native, wasmFile);
  if (await exists(targetWasm)) return;
  const controllerWasm = resolve(root, wasmFile);
  if (git(root, 'rev-parse', 'HEAD') === run.sourceCommit && (await exists(controllerWasm))) {
    await cp(
      resolve(root, 'packages/render-kernel/wasm'),
      resolve(native, 'packages/render-kernel/wasm'),
      {
        recursive: true,
        force: true,
      },
    );
    return;
  }
  await runCommand(
    run,
    'render-kernel-wasm-build',
    'bash',
    ['packages/render-kernel/build-wasm.sh'],
    {
      cwd: native,
      env,
    },
  );
  if (!(await exists(targetWasm))) {
    throw new Error(`engine-release-render-kernel-wasm-missing: ${wasmFile}`);
  }
}

async function copyNativeInputs(run, native, laneName, lane) {
  for (const relativePath of NATIVE_INPUTS) {
    const source = resolve(native, relativePath);
    if (!(await exists(source))) continue;
    const destination = resolve(lane, relativePath);
    await rm(destination, { recursive: true, force: true });
    await mkdir(dirname(destination), { recursive: true });
    await cp(source, destination, { recursive: true, force: true });
  }
  run.state.worktrees[laneName].nativeInputsCopied = true;
  await saveState(run);
}

async function mountSharedSubmodule(run, sourceLaneName, targetLaneName, relativePath) {
  const source = resolve(lanePath(run, sourceLaneName), relativePath);
  if (!(await exists(resolve(source, '.git'))))
    throw new Error(`engine-release-shared-submodule-missing: ${relativePath}`);
  const expectedEntry = git(lanePath(run, targetLaneName), 'ls-tree', 'HEAD', relativePath);
  const expectedCommit = /^160000 commit ([0-9a-f]{40})\t/.exec(expectedEntry)?.[1];
  const actualCommit = git(source, 'rev-parse', 'HEAD');
  if (!expectedCommit || expectedCommit !== actualCommit) {
    throw new Error(`engine-release-shared-submodule-pin-mismatch: ${relativePath}`);
  }
  const target = resolve(lanePath(run, targetLaneName), relativePath);
  await mkdir(dirname(target), { recursive: true });
  const registered = await execCapture('git', ['-C', source, 'worktree', 'list', '--porcelain'], {
    cwd: source,
  });
  const registeredTarget = registered.split(/\n\s*\n/).some((entry) => {
    const fields = Object.fromEntries(
      entry.split('\n').map((line) => {
        const separator = line.indexOf(' ');
        return separator < 0 ? [line, ''] : [line.slice(0, separator), line.slice(separator + 1)];
      }),
    );
    return resolve(fields.worktree ?? '') === target && fields.HEAD === expectedCommit;
  });
  if (!registeredTarget) {
    await rm(target, { recursive: true, force: true });
    await runCommand(
      run,
      `shared-${targetLaneName}-${relativePath.replaceAll('/', '-')}`,
      'git',
      ['-C', source, 'worktree', 'add', '--detach', target, expectedCommit],
      { cwd: source, env: releaseEnvironment(), githubAuth: true },
    );
  }
  if (git(target, 'rev-parse', 'HEAD') !== expectedCommit) {
    throw new Error(`engine-release-shared-submodule-worktree-pin-mismatch: ${relativePath}`);
  }
  run.state.sharedSubmoduleWorktrees ??= {};
  run.state.sharedSubmoduleWorktrees[`${targetLaneName}:${relativePath}`] = {
    sourcePath: source,
    targetPath: target,
    commit: expectedCommit,
  };
  await saveState(run);
}

async function prepareController(run) {
  await ensureGitHubAuth();
  await materializePinnedSource(run, root, 'tools/view', githubRepository('forgeax-view'));
  await materializePinnedSource(
    run,
    root,
    'packages/modeling',
    githubRepository('forgeax-modeling'),
  );
  const controllerPnpm = (await readFile(resolve(root, '.pnpm-version'), 'utf8')).trim();
  await step(run, 'controller-pnpm', () =>
    runCommand(
      run,
      'controller-pnpm',
      'corepack',
      ['prepare', `pnpm@${controllerPnpm}`, '--activate'],
      { cwd: root },
    ),
  );
  await preparePinnedNpm(run, root);
  await step(
    run,
    'controller-install',
    () =>
      runCommand(
        run,
        'controller-install',
        'pnpm',
        ['install', '--frozen-lockfile', '--ignore-scripts'],
        {
          cwd: root,
          env: releaseEnvironment(),
        },
      ),
    () => exists(resolve(root, 'node_modules/.modules.yaml')),
  );
}

async function prepareLanes(run, lanes = LANES) {
  await verifyLocalHost(run);
  await prepareController(run);
  for (const name of lanes) await prepareWorktree(run, name);
  const native = lanePath(run, 'native');
  await step(
    run,
    'native-inputs',
    () => prepareNativeInputs(run),
    async () => {
      try {
        const receipt = JSON.parse(
          await readFile(resolve(run.root, 'native-inputs-ready.json'), 'utf8'),
        );
        const required = [
          'packages/physics-rapier2d/pkg',
          'packages/physics-rapier3d/pkg',
          'packages/wgpu-wasm/pkg',
          'packages/fbx/pkg',
          'packages/codec/pkg',
        ];
        const current = await Promise.all(required.map((path) => exists(resolve(native, path))));
        return (
          receipt.sourceCommit === run.sourceCommit &&
          required.every((path, index) => receipt.inputs.includes(path) && current[index])
        );
      } catch {
        return false;
      }
    },
  );
  for (const name of lanes.filter((item) => item !== 'native')) {
    const lane = lanePath(run, name);
    if (!run.state.worktrees[name].nativeInputsCopied)
      await copyNativeInputs(run, native, name, lane);
  }
  if (lanes.includes('build')) {
    await mountSharedSubmodule(run, 'native', 'build', 'third_party/blitz');
    await mountSharedSubmodule(run, 'native', 'build', 'third_party/wgpu');
  }
}

async function setupNpmToken() {
  const tokenFile = option('npm-token-file') ?? process.env.NPM_TOKEN_FILE;
  let configDir;
  try {
    if (tokenFile) {
      const tokenPath = resolve(tokenFile);
      const info = await stat(tokenPath);
      if (!info.isFile()) throw new Error('engine-release-npm-token-file-invalid');
      if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
        throw new Error('engine-release-npm-token-file-must-be-private');
      }
      const token = (await readFile(tokenPath, 'utf8')).trim();
      if (!token || /\s/.test(token)) throw new Error('engine-release-npm-token-file-invalid');
      process.env.NPM_TOKEN = token;
      process.env.NODE_AUTH_TOKEN = token;
    }
    if (!process.env.NPM_TOKEN && !process.env.NODE_AUTH_TOKEN) {
      throw new Error('engine-release-npm-auth-required: set NPM_TOKEN_FILE or log in with npm');
    }
    const token = process.env.NODE_AUTH_TOKEN ?? process.env.NPM_TOKEN;
    process.env.NODE_AUTH_TOKEN = token;
    process.env.NPM_TOKEN = token;
    configDir = await mkdtemp(resolve(tmpdir(), 'forgeax-npm-auth-'));
    const configPath = resolve(configDir, 'npmrc');
    await writeFile(
      configPath,
      [
        'registry=https://registry.npmjs.org/',
        '@forgeax:registry=https://registry.npmjs.org/',
        `//registry.npmjs.org/:_authToken=\${NODE_AUTH_TOKEN}`,
        'always-auth=true',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    process.env.NPM_CONFIG_USERCONFIG = configPath;
    return configDir;
  } catch (cause) {
    if (configDir) await rm(configDir, { recursive: true, force: true });
    delete process.env.NPM_TOKEN;
    delete process.env.NODE_AUTH_TOKEN;
    delete process.env.NPM_CONFIG_USERCONFIG;
    throw cause;
  }
}

async function prepareNpmAuth(run) {
  run.npmAuthConfigDir ??= await setupNpmToken();
  await runCommand(
    run,
    'npm-auth-check',
    'npm',
    ['whoami', '--registry=https://registry.npmjs.org'],
    {
      cwd: root,
      npmAuth: true,
    },
  );
}

async function sourceMirrorEnabled() {
  try {
    const raw = await execCapture(
      'gh',
      ['api', `repos/${githubRepository()}/actions/variables/ENGINE_SOURCE_MIRROR_ENABLED`],
      { cwd: root },
    );
    return JSON.parse(raw).value === 'true';
  } catch (cause) {
    if (/HTTP 404|Not Found/.test(String(cause.stderr ?? cause.message))) return false;
    if (process.env.ENGINE_SOURCE_MIRROR_ENABLED === 'true') return true;
    throw new Error('engine-release-source-mirror-setting-unavailable');
  }
}

async function restoreSealedCandidate(run, directory) {
  const { readEngineCandidate } = await import('./engine-package-release.mjs');
  const item = await readEngineCandidate(directory, run.version, run.sourceCommit);
  const verifyRestored = async () => {
    if (!(await exists(run.candidateRoot))) return false;
    const restored = await readEngineCandidate(run.candidateRoot, run.version, run.sourceCommit);
    if (restored.sha256 !== item.sha256)
      throw new Error('engine-release-resume-candidate-conflict');
    return true;
  };
  await step(
    run,
    'engine-candidate',
    async () => {
      if (await verifyRestored()) return;
      const staging = await mkdtemp(resolve(run.root, 'sealed-candidate-'));
      try {
        for (const file of [basename(item.archive), 'engine-package.json', 'engine-candidate.json'])
          await cp(resolve(directory, file), resolve(staging, file));
        await readEngineCandidate(staging, run.version, run.sourceCommit);
        await rename(staging, run.candidateRoot);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
    verifyRestored,
  );
}

async function runEngineRelease(run, stage) {
  const policy = releasePolicy(run.version);
  const script = resolve(root, 'scripts/forgeax/engine-package-release.mjs');
  const candidateArgs = [run.candidateRoot, run.version, run.sourceCommit];
  const candidateFile = resolve(run.candidateRoot, 'engine-candidate.json');
  const packFile = resolve(run.candidateRoot, `forgeax-engine-${run.version}.tgz`);
  const proofDir = resolve(run.root, 'proofs');
  const candidateStep = run.state.steps['engine-candidate'];
  if (run.state.status === 'complete') {
    await cleanupWorktrees(run);
    process.stdout.write(
      `${JSON.stringify({ ok: true, version: run.version, sourceCommit: run.sourceCommit, status: 'complete', candidate: run.candidateRoot })}\n`,
    );
    return;
  }
  const sealedCandidate = option('sealed-candidate');
  if (sealedCandidate) {
    if (stage !== 'candidate' || policy.channel !== 'stable')
      throw new Error('engine-release-resume-stable-candidate-required');
    await restoreSealedCandidate(run, resolve(sealedCandidate));
  } else if (
    (stage === 'all' || stage === 'candidate') &&
    (candidateStep?.status !== 'passed' || !(await exists(candidateFile)))
  ) {
    await prepareLanes(run, ['native', 'build']);
    await step(
      run,
      'engine-pack',
      async () => {
        await rm(run.candidateRoot, { recursive: true, force: true });
        await runCommand(
          run,
          'engine-pack',
          'pnpm',
          ['engine:pack', '--version', run.version, '--output', run.candidateRoot],
          { cwd: lanePath(run, 'build'), env: releaseEnvironment(), githubAuth: true },
        );
      },
      async () =>
        (await exists(packFile)) &&
        (await exists(resolve(run.candidateRoot, 'engine-package.json'))),
    );
    await step(
      run,
      'engine-candidate',
      () =>
        runCommand(run, 'engine-candidate', 'xvfb-run', [
          '-a',
          process.execPath,
          script,
          'seal',
          ...candidateArgs,
        ]),
      () => exists(candidateFile),
    );
  }
  await prepareController(run);
  const { readEngineCandidate } = await import('./engine-package-release.mjs');
  const item = await readEngineCandidate(...candidateArgs);
  if (stage === 'candidate') {
    run.state.status = 'candidate-ready';
    await saveState(run);
  } else {
    await verifyLocalHost(run);
    run.state.status = 'promotion';
    await saveState(run);
    await mkdir(proofDir, { recursive: true });
    const githubToken = await ensureGitHubAuth();
    const mirrorEnabled = policy.mirror !== null && (await sourceMirrorEnabled());
    if (policy.channel === 'stable' && !mirrorEnabled)
      throw new Error('engine-release-stable-public-source-mirror-required');
    if (policy.channel === 'stable' && stage !== 'preflight') {
      await resolveReleaseBranchSource(run.version, run.sourceCommit);
      await runCommand(
        run,
        'engine-stable-fast-forward',
        'git',
        ['push', 'origin', `${run.sourceCommit}:refs/heads/stable`],
        { env: releaseEnvironment(), githubAuth: true },
      );
    }
    const preflight = resolve(proofDir, 'public-source-preflight.json');
    const projection = resolve(run.root, 'public-source');
    if (mirrorEnabled) {
      await step(
        run,
        'engine-source-preflight',
        async () => {
          const mirror = await prepareWorktree(run, 'mirror');
          await rm(projection, { recursive: true, force: true });
          await rm(preflight, { force: true });
          await runCommand(
            run,
            'engine-source-preflight',
            process.execPath,
            [
              script,
              'mirror-preflight',
              ...candidateArgs,
              mirror,
              lanePath(run, 'build'),
              projection,
              preflight,
            ],
            { env: await sourceMirrorEnvironment(githubToken), githubAuth: true },
          );
        },
        async () =>
          (await exists(preflight)) && (await exists(resolve(projection, 'forgeax-export.json'))),
      );
    }
    if (stage === 'preflight') return;
    const npmProof = resolve(proofDir, 'npm-publication.json');
    const registryStep = async (name, file, commandArgs) =>
      step(
        run,
        name,
        async () => {
          const result = await runCommand(
            run,
            name,
            'xvfb-run',
            ['-a', process.execPath, script, ...commandArgs],
            { npmAuth: true },
          );
          await writeFile(file, `${result.stdout.trim().split('\n').at(-1)}\n`);
        },
        () => exists(file),
      );
    await registryStep('engine-npm-publish', npmProof, ['publish', ...candidateArgs]);
    const releaseProof = resolve(proofDir, 'github-release.json');
    await step(
      run,
      'engine-github-release',
      async () => {
        const notes = resolve(run.root, 'release-notes.md');
        await writeFile(notes, engineReleaseNotes(run.version));
        const hashes = resolve(run.candidateRoot, 'SHA256SUMS');
        await writeFile(hashes, `${item.sha256}  ${basename(packFile)}\n`);
        const result = await runCommand(
          run,
          'engine-github-release',
          process.execPath,
          [
            resolve(root, 'scripts/forgeax/finalize-engine-release.mjs'),
            '--tag',
            releaseTag(run.version),
            '--commit',
            run.sourceCommit,
            '--title',
            `ForgeAX Engine ${run.version}`,
            '--notes-file',
            notes,
            '--asset',
            packFile,
            '--asset',
            candidateFile,
            '--asset',
            hashes,
          ],
          {
            env: { GH_TOKEN: githubToken, GITHUB_REPOSITORY: githubRepository() },
            githubAuth: true,
          },
        );
        await writeFile(releaseProof, `${result.stdout.trim().split('\n').at(-1)}\n`);
      },
      () => exists(releaseProof),
    );
    await registryStep(`engine-npm-${policy.tag}`, resolve(proofDir, 'npm-promotion.json'), [
      'promote',
      ...candidateArgs,
      npmProof,
    ]);
    if (mirrorEnabled) {
      const mirrorProof = resolve(proofDir, 'public-source-mirror.json');
      await step(
        run,
        'engine-source-mirror',
        async () => {
          const result = await runCommand(
            run,
            'engine-source-mirror',
            process.execPath,
            [script, 'mirror-publish', ...candidateArgs, projection, preflight],
            { env: await sourceMirrorEnvironment(githubToken), githubAuth: true },
          );
          await writeFile(mirrorProof, `${result.stdout.trim().split('\n').at(-1)}\n`);
        },
        () => exists(mirrorProof),
      );
    }
    if (policy.channel === 'stable') {
      const publicReleaseProof = resolve(proofDir, 'public-release.json');
      await step(
        run,
        'engine-public-release',
        async () => {
          const result = await runCommand(
            run,
            'engine-public-release',
            process.execPath,
            [resolve(root, 'scripts/forgeax/publish-public-release.mjs'), run.version],
            { env: await sourceMirrorEnvironment(githubToken), githubAuth: true },
          );
          await writeFile(publicReleaseProof, `${result.stdout.trim().split('\n').at(-1)}\n`);
        },
        () => exists(publicReleaseProof),
      );
    }
    run.state.status = 'complete';
    run.state.completedAt = new Date().toISOString();
    await saveState(run);
    await cleanupWorktrees(run);
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, version: run.version, sourceCommit: run.sourceCommit, status: run.state.status, candidate: run.candidateRoot })}\n`,
  );
}

async function cleanupWorktrees(run) {
  for (const [key, entry] of Object.entries(run.state.sharedSubmoduleWorktrees ?? {})) {
    try {
      await execCapture(
        'git',
        ['-C', entry.sourcePath, 'worktree', 'remove', '--force', entry.targetPath],
        { cwd: root },
      );
      delete run.state.sharedSubmoduleWorktrees[key];
    } catch {
      process.stderr.write(
        `[engine-release] retained shared submodule worktree ${key}; remove it with git worktree remove after inspection\n`,
      );
    }
  }
  await saveState(run);
  for (const [name, entry] of Object.entries(run.state.worktrees)) {
    if (!(await exists(resolve(entry.path, '.git')))) continue;
    try {
      await execCapture('git', ['worktree', 'remove', '--force', entry.path], { cwd: root });
      delete run.state.worktrees[name];
    } catch {
      process.stderr.write(
        `[engine-release] retained worktree ${name}; remove it with git worktree remove after inspection\n`,
      );
    }
  }
  await saveState(run);
}

async function main() {
  const nodeBootstrap = await ensurePinnedNode();
  if (nodeBootstrap === 'reexecuted') return;
  if (has('help')) {
    process.stdout.write(
      'Usage: pnpm engine:release:local -- [--version <release-version>] [--source-sha <full-sha>] [--stage candidate|preflight|promote|all] [--sealed-candidate <path>] [--npm-token-file <path>] [--output <path>] [--worktrees <path>]\n',
    );
    return;
  }
  const stageName = option('stage') ?? 'all';
  if (!['candidate', 'preflight', 'promote', 'all'].includes(stageName))
    throw new Error(`engine-release-stage-invalid: ${stageName}`);
  const selection = await selectRelease();
  const run = await createRun(selection);
  try {
    process.stdout.write(
      `[engine-release] pinned ${run.version} to ${run.sourceCommit}; run ${run.state.localRunId}\n`,
    );
    if (stageName === 'preflight' || stageName === 'promote' || stageName === 'all')
      await prepareNpmAuth(run);
    await runEngineRelease(run, stageName);
  } finally {
    if (run.npmAuthConfigDir) await rm(run.npmAuthConfigDir, { recursive: true, force: true });
    if (run.xdgRuntimeDir) await rm(run.xdgRuntimeDir, { recursive: true, force: true });
    delete process.env.NPM_TOKEN;
    delete process.env.NODE_AUTH_TOKEN;
    delete process.env.NPM_CONFIG_USERCONFIG;
  }
}

main().catch((cause) => {
  process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
  process.exitCode = 1;
});
