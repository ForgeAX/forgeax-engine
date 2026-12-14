import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHubHistoryClient } from './ci-repair-qualification.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ignored = new Set([
  'node_modules',
  'dist',
  '__tests__',
  'bench',
  'migrations',
  'vendor',
  '.git',
]);
const candidateRoots = /^(?:packages|apps|templates)\//;
const owners = /^packages\/(?:rhi-[^/]+|render-wasm)\/src\//;
const webgpuGitlinks = new Set(['third_party/wgpu']);
const typesManifests = new Set(['packages/rhi-debug/package.json', 'pnpm-lock.yaml']);
const nativeToken =
  /\b(?:GPU[A-Z]\w*|navigator\.gpu|requestAdapter)\b|@(?:builtin|group|compute|fragment|vertex)\s*\(/;
const reviewPrefix = 'WebGPU-Compatibility-Review:';
const minReviewReasonLength = 20;

function isIgnoredPath(name) {
  return (
    !candidateRoots.test(name) ||
    !/\.(?:[cm]?[jt]sx?|wgsl|rs)$/.test(name) ||
    /\.(?:test|fixture)\./.test(name) ||
    name.endsWith('/stub.ts') ||
    name.split('/').some((part) => ignored.has(part))
  );
}

function readCandidateText(directory, name, links) {
  let full = join(directory, name);
  if (!existsSync(full)) return undefined;
  if (links.has(name) && !lstatSync(full).isSymbolicLink()) {
    full = resolve(dirname(full), readFileSync(full, 'utf8'));
    const target = relative(directory, full);
    if (isAbsolute(target) || target === '..' || target.startsWith(`..${sep}`))
      throw new Error(`Compatibility input link escapes checkout: ${name}`);
    if (!existsSync(full)) return undefined;
  }
  return readFileSync(full, 'utf8');
}

function trackedSymlinks(directory) {
  try {
    return new Set(
      execFileSync('git', ['ls-files', '--stage', '-z', '--', 'packages', 'apps', 'templates'], {
        cwd: directory,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      })
        .split('\0')
        .filter((entry) => /^120000 [a-f\d]+ 0\t/.test(entry))
        .map((entry) => entry.slice(entry.indexOf('\t') + 1)),
    );
  } catch {
    return new Set();
  }
}

function normalizeChange(status) {
  if (status === 'added' || status === 'A' || status === '??') return 'added';
  if (status === 'removed' || status === 'deleted' || status === 'D') return 'removed';
  return 'changed';
}

function isDirectCompatibilityPath(name) {
  if (webgpuGitlinks.has(name)) return true;
  if (isIgnoredPath(name)) return false;
  return owners.test(name) || name.endsWith('.wgsl');
}

function recordEntryChange(changes, entry, directory, links) {
  const { file, previousFile, patch } = entry;
  const change = normalizeChange(entry.status);
  if (typesManifests.has(file) && typeof patch === 'string' && patch.includes('@webgpu/types'))
    changes.set('@webgpu/types', 'changed');
  if (previousFile && previousFile !== file) {
    if (isDirectCompatibilityPath(previousFile)) changes.set(previousFile, 'removed');
    else if (!isIgnoredPath(previousFile) && typeof patch === 'string' && nativeToken.test(patch))
      changes.set(previousFile, 'removed');
  }
  if (isDirectCompatibilityPath(file)) {
    changes.set(file, change);
    return;
  }
  if (isIgnoredPath(file)) return;
  if (change === 'removed') {
    if (typeof patch === 'string' && nativeToken.test(patch)) changes.set(file, 'removed');
    return;
  }
  const text = readCandidateText(directory, file, links);
  if (text !== undefined && nativeToken.test(text)) changes.set(file, change);
}

/**
 * Classifies changed files into WebGPU compatibility review candidates without
 * requiring a checked-in global snapshot file.
 */
export function classifyCompatibilityChanges(entries, directory) {
  const links = trackedSymlinks(directory);
  const changes = new Map();
  for (const entry of entries) recordEntryChange(changes, entry, directory, links);
  return [...changes.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([file, change]) => ({ file, change }));
}

export function reviewDeclaration(text) {
  if (typeof text !== 'string') return { ok: false, reason: 'missing' };
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(reviewPrefix));
  if (lines.length === 0) return { ok: false, reason: 'missing' };
  if (lines.length > 1) return { ok: false, reason: 'duplicate' };
  const value = lines[0].slice(reviewPrefix.length).trim();
  if (value.length < minReviewReasonLength) return { ok: false, reason: 'too-short' };
  return { ok: true, value };
}

export function findReviewDeclaration(texts) {
  let lastProblem = 'missing';
  for (const text of texts) {
    const result = reviewDeclaration(text);
    if (result.ok) return result;
    if (result.reason !== 'missing') lastProblem = result.reason;
  }
  return { ok: false, reason: lastProblem };
}

function formatReviewRequiredError(changes, problem) {
  const detail =
    problem === 'duplicate'
      ? `Found multiple ${reviewPrefix} lines; keep exactly one concrete review line.`
      : problem === 'too-short'
        ? `${reviewPrefix} requires a concrete review decision (${minReviewReasonLength}+ characters).`
        : 'Missing explicit WebGPU compatibility review declaration.';
  return [
    `Compatibility review required (${changes.length} inputs):`,
    ...changes.map(({ file, change }) => `${change}: ${file}`),
    detail,
    'Review overloads, units/defaults, descriptors/enums, features/limits, WGSL and recording/replay. Add owning runtime evidence where semantics change; then add one line to the PR description or commit message:',
    `  ${reviewPrefix} <concrete review decision and evidence>`,
  ].join('\n');
}

function parseNameStatusOutput(output) {
  const entries = [];
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const parts = line.split('\t');
    const code = parts[0] ?? '';
    if (code.startsWith('R') || code.startsWith('C')) {
      entries.push({ status: 'renamed', previousFile: parts[1], file: parts[2] });
    } else if (parts[1]) {
      entries.push({ status: code[0], file: parts[1] });
    }
  }
  return entries;
}

function tryGit(directory, args) {
  try {
    return execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

function gitFetch(directory, args) {
  const filtered = tryGit(directory, ['fetch', '--no-tags', '--filter=blob:none', ...args]);
  if (filtered !== undefined) return true;
  return tryGit(directory, ['fetch', '--no-tags', ...args]) !== undefined;
}

function ensureMergeBase(directory, baseSha) {
  const existing = tryGit(directory, ['merge-base', baseSha, 'HEAD']);
  if (existing) return existing;
  if (!gitFetch(directory, ['--depth=50', 'origin', baseSha])) return undefined;
  const fetched = tryGit(directory, ['merge-base', baseSha, 'HEAD']);
  if (fetched) return fetched;
  if (tryGit(directory, ['rev-parse', '--is-shallow-repository']) === 'true') {
    gitFetch(directory, ['--deepen=100', 'origin', 'HEAD', baseSha]);
    const deepened = tryGit(directory, ['merge-base', baseSha, 'HEAD']);
    if (deepened) return deepened;
    gitFetch(directory, ['--unshallow', 'origin']);
    gitFetch(directory, ['origin', baseSha]);
  }
  return tryGit(directory, ['merge-base', baseSha, 'HEAD']);
}

function resolveMergeBase(directory, baseRef) {
  const candidates = baseRef ? [baseRef] : ['origin/main', 'main'];
  for (const candidate of candidates) {
    const sha = tryGit(directory, ['merge-base', candidate, 'HEAD']);
    if (sha) return { ref: candidate, sha };
  }
  return undefined;
}

function attachLocalPatches(directory, rangeArgs, entries) {
  return entries.map((entry) => {
    const needsPatch =
      typesManifests.has(entry.file) ||
      normalizeChange(entry.status) === 'removed' ||
      Boolean(entry.previousFile);
    if (!needsPatch) return entry;
    const target =
      entry.previousFile && entry.status === 'renamed' ? entry.previousFile : entry.file;
    return { ...entry, patch: tryGit(directory, ['diff', ...rangeArgs, '--', target]) };
  });
}

function collectRangeEntries(directory, baseSha) {
  const output = execFileSync('git', ['diff', '--name-status', '-M', `${baseSha}...HEAD`], {
    cwd: directory,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return attachLocalPatches(directory, [`${baseSha}...HEAD`], parseNameStatusOutput(output));
}

export function collectLocalChanges(directory, baseRef) {
  const base = resolveMergeBase(directory, baseRef);
  const byFile = new Map();
  const upsert = (list) => {
    for (const item of list) byFile.set(item.file, item);
  };
  if (base) upsert(collectRangeEntries(directory, base.sha));
  const working = parseNameStatusOutput(
    execFileSync('git', ['diff', '--name-status', '-M', 'HEAD'], {
      cwd: directory,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
  upsert(attachLocalPatches(directory, ['HEAD'], working));
  const untracked = execFileSync(
    'git',
    ['ls-files', '--others', '--exclude-standard', '--', 'packages', 'apps', 'templates'],
    { cwd: directory, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map((file) => ({ status: 'added', file }));
  upsert(untracked);
  return { baseRef: base?.ref ?? 'HEAD', baseSha: base?.sha, entries: [...byFile.values()] };
}

function localCommitMessages(directory, baseSha) {
  if (!baseSha) return [];
  const raw = tryGit(directory, ['log', '--format=%B%x00', `${baseSha}..HEAD`]);
  if (!raw) return [];
  return raw
    .split('\0')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function fetchPaginated(api, endpointBase, maxPages = 30) {
  const items = [];
  for (let page = 1; page <= maxPages; page++) {
    const pageItems = await api(`${endpointBase}?per_page=100&page=${page}`);
    if (!Array.isArray(pageItems))
      throw new Error(`Unexpected GitHub response for ${endpointBase}`);
    items.push(...pageItems);
    if (pageItems.length < 100) break;
  }
  return items;
}

function evaluateReviewForChanges(changes, body, commitMessages, sourceLabel) {
  if (changes.length === 0) {
    return {
      ok: true,
      changes,
      summary: `WebGPU compatibility surface unchanged (${sourceLabel}). Semantic and GPU gates remain required.`,
    };
  }
  const bodyReview = reviewDeclaration(body);
  if (bodyReview.ok) {
    return {
      ok: true,
      changes,
      review: bodyReview.value,
      summary: `WebGPU compatibility review recorded in PR description for ${changes.length} changed input(s). Semantic and GPU gates remain required.`,
    };
  }
  if (bodyReview.reason === 'duplicate' || bodyReview.reason === 'too-short') {
    return { ok: false, changes, error: formatReviewRequiredError(changes, bodyReview.reason) };
  }
  const commitReview = findReviewDeclaration(commitMessages);
  if (commitReview.ok) {
    return {
      ok: true,
      changes,
      review: commitReview.value,
      summary: `WebGPU compatibility review recorded in PR commit message for ${changes.length} changed input(s). Semantic and GPU gates remain required.`,
    };
  }
  return { ok: false, changes, error: formatReviewRequiredError(changes, commitReview.reason) };
}

export async function evaluatePullRequestCompatibility({ repository, pr, directory, api }) {
  const prFiles = await fetchPaginated(api, `repos/${repository}/pulls/${pr.number}/files`);
  const entries = prFiles.map((file) => ({
    file: file.filename,
    previousFile: file.previous_filename,
    status: file.status,
    patch: file.patch,
  }));
  const changes = classifyCompatibilityChanges(entries, directory);
  if (changes.length === 0) {
    return evaluateReviewForChanges(changes, '', [], `${entries.length} PR file(s) checked`);
  }
  let body = pr.body ?? '';
  try {
    const livePr = await api(`repos/${repository}/pulls/${pr.number}`);
    if (typeof livePr?.body === 'string') body = livePr.body;
  } catch {
    // Fall back to webhook event body when live PR fetch is unavailable.
  }
  const bodyReview = reviewDeclaration(body);
  if (bodyReview.ok || bodyReview.reason === 'duplicate' || bodyReview.reason === 'too-short') {
    return evaluateReviewForChanges(changes, body, [], `${entries.length} PR file(s) checked`);
  }
  const commits = await fetchPaginated(api, `repos/${repository}/pulls/${pr.number}/commits`, 10);
  const messages = commits.map((c) => c.commit?.message ?? '');
  return evaluateReviewForChanges(changes, body, messages, `${entries.length} PR file(s) checked`);
}

export function evaluatePullRequestFromGit({ pr, directory }) {
  const baseSha = pr?.base?.sha;
  if (!baseSha) {
    return { ok: false, changes: [], error: 'Missing pull_request.base.sha in GitHub event.' };
  }
  const mergeBase = ensureMergeBase(directory, baseSha);
  if (!mergeBase) {
    return {
      ok: false,
      unavailable: true,
      changes: [],
      error: `Unable to resolve git merge-base for pull request base ${baseSha}.`,
    };
  }
  const entries = collectRangeEntries(directory, mergeBase);
  const changes = classifyCompatibilityChanges(entries, directory);
  const messages = localCommitMessages(directory, mergeBase);
  return evaluateReviewForChanges(
    changes,
    pr.body ?? '',
    messages,
    `${entries.length} PR file(s) checked against ${mergeBase.slice(0, 10)}`,
  );
}

function parseCliArgs(argv) {
  let baseRef;
  let review;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--base' && argv[i + 1]) baseRef = argv[++i];
    else if (argv[i] === '--review' && argv[i + 1]) review = argv[++i];
    else if (argv[i] === '--update') {
      throw new Error(
        `No checked-in compatibility baseline file exists anymore. Instead, add a "${reviewPrefix} <20+ char decision>" line to your PR description or commit message.`,
      );
    } else {
      throw new Error(
        'usage: node scripts/ci/check-webgpu-compatibility.mjs [--base <ref>] [--review "review decision"]',
      );
    }
  }
  return { baseRef, review };
}

async function runPullRequestGate() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const pr = event.pull_request;
  if (process.env.GH_TOKEN && process.env.GITHUB_REPOSITORY) {
    const api = createGitHubHistoryClient(process.env.GH_TOKEN);
    const result = await evaluatePullRequestCompatibility({
      repository: process.env.GITHUB_REPOSITORY,
      pr,
      directory: root,
      api,
    });
    if (!result.ok) throw new Error(result.error);
    console.log(result.summary);
    return;
  }
  const gitResult = evaluatePullRequestFromGit({ pr, directory: root });
  if (gitResult.ok) {
    console.log(gitResult.summary);
    return;
  }
  if (gitResult.unavailable && process.env.GITHUB_WORKFLOW === 'WebGPU compatibility') {
    console.log(
      'WebGPU compatibility PR-diff review is enforced by required ci-core; continuing browser carrier execution.',
    );
    return;
  }
  throw new Error(gitResult.error);
}

async function main() {
  const { baseRef, review } = parseCliArgs(process.argv.slice(2));
  const eventName = process.env.GITHUB_EVENT_NAME;
  if (eventName === 'pull_request') {
    await runPullRequestGate();
    return;
  }
  if (eventName) {
    console.log(
      `WebGPU compatibility review gate applies on pull_request (event: ${eventName}). Semantic and GPU gates remain required.`,
    );
    return;
  }
  const local = collectLocalChanges(root, baseRef);
  const changes = classifyCompatibilityChanges(local.entries, root);
  if (changes.length === 0) {
    console.log(
      `WebGPU compatibility surface unchanged against ${local.baseRef} (${local.entries.length} changed file(s) checked). Semantic and GPU gates remain required.`,
    );
    return;
  }
  const envReview = process.env.WEBGPU_COMPATIBILITY_REVIEW;
  const candidateTexts = [
    ...(review ? [`${reviewPrefix} ${review}`] : []),
    ...(envReview ? [`${reviewPrefix} ${envReview}`] : []),
    ...localCommitMessages(root, local.baseSha),
  ];
  const declared = findReviewDeclaration(candidateTexts);
  if (!declared.ok) throw new Error(formatReviewRequiredError(changes, declared.reason));
  console.log(
    `WebGPU compatibility review recorded for ${changes.length} changed input(s) against ${local.baseRef}. Semantic and GPU gates remain required.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
