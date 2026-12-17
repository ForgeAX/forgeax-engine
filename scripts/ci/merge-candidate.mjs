#!/usr/bin/env node
// merge-candidate.mjs: is the tree that passed CI the tree main will hold?
//
// PR CI checks out the PR head, and the ruleset does not require the head to
// contain the base tip. A green head can therefore squash onto a main it never
// saw. `check` compares the head tree with the squash result on the current
// base tip and reads the head's check runs; `verify` confirms after the merge
// that main received the tested tree. Only `exact` and `verified` exit 0.
//
//   node scripts/ci/merge-candidate.mjs check  --pr <number> [--repo owner/name]
//   node scripts/ci/merge-candidate.mjs verify --pr <number> [--repo owner/name]

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const FAILED = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);

/** Latest run per check name; a rerun replaces the run it repeats. */
export function latestCheckRuns(runs) {
  const latest = new Map();
  for (const run of runs) {
    const prior = latest.get(run.name);
    if (prior === undefined || run.id > prior.id) latest.set(run.name, run);
  }
  return latest;
}

/**
 * Required contexts must have succeeded on this head: skipped or neutral is
 * not a result. Any other failed run on the head is applicable CI and blocks.
 */
export function checkState(required, runs) {
  const latest = latestCheckRuns(runs);
  const pending = [];
  const failed = [];
  for (const name of required) {
    const run = latest.get(name);
    if (run === undefined || run.status !== 'completed') pending.push(name);
    else if (run.conclusion !== 'success') failed.push(`${name}=${run.conclusion}`);
  }
  for (const [name, run] of latest) {
    if (required.includes(name)) continue;
    if (run.status !== 'completed') pending.push(name);
    else if (FAILED.has(run.conclusion)) failed.push(`${name}=${run.conclusion}`);
  }
  return { pending: pending.sort(), failed: failed.sort() };
}

/** Top-level owner of a path: `packages/net`, `apps/hello`, `scripts/ci`, or the file itself. */
export function pathOwner(path) {
  const parts = path.split('/');
  return parts.length > 2 ? `${parts[0]}/${parts[1]}` : (parts[0] ?? path);
}

/** Squash result of `head` onto `base`, computed without touching the work tree. */
export function integration(git, base, head) {
  const headTree = git(['rev-parse', `${head}^{tree}`]).trim();
  let tree;
  try {
    tree = git(['merge-tree', '--write-tree', base, head]).trim().split('\n')[0];
  } catch (error) {
    // Exit status 1 is a conflicted merge; anything else is a Git failure.
    if (error.status !== 1) throw error;
    return { headTree, tree: undefined, conflict: true };
  }
  return { headTree, tree, conflict: false };
}

/** What main gained since the PR forked, and which owners the PR also edits. */
export function drift(git, base, head) {
  const mergeBase = git(['merge-base', base, head]).trim();
  const names = (range) =>
    git(['diff', '--name-only', ...range])
      .split('\n')
      .filter(Boolean);
  const basePaths = names([mergeBase, base]);
  const headOwners = new Set(names([mergeBase, head]).map(pathOwner));
  return {
    mergeBase,
    baseCommits: Number(git(['rev-list', '--count', `${mergeBase}..${base}`]).trim()),
    basePaths: basePaths.length,
    sharedOwners: [...new Set(basePaths.map(pathOwner))].filter((o) => headOwners.has(o)).sort(),
  };
}

export function candidateVerdict({ open, conflict, headTree, tree, pending, failed }) {
  if (!open) return 'not-open';
  if (conflict) return 'conflict';
  if (failed.length > 0) return 'checks-failed';
  if (pending.length > 0) return 'checks-pending';
  return tree === headTree ? 'exact' : 'drifted';
}

function paged(api, endpoint, key) {
  const items = [];
  for (let page = 1; ; page += 1) {
    const body = api(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const batch = key === undefined ? body : body[key];
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

export function requiredContexts(api, repository, branch) {
  return paged(api, `repos/${repository}/rules/branches/${branch}`)
    .filter((rule) => rule.type === 'required_status_checks')
    .flatMap((rule) => rule.parameters.required_status_checks.map((check) => check.context));
}

export function check({ api, git, repository, number }) {
  const pr = api(`repos/${repository}/pulls/${number}`);
  const head = pr.head.sha;
  const base = api(`repos/${repository}/git/ref/heads/${pr.base.ref}`).object.sha;
  git(['fetch', '--quiet', 'origin', head, base]);
  const trees = integration(git, base, head);
  const required = requiredContexts(api, repository, pr.base.ref);
  const state = checkState(
    required,
    paged(api, `repos/${repository}/commits/${head}/check-runs`, 'check_runs'),
  );
  const verdict = candidateVerdict({ open: pr.state === 'open', ...trees, ...state });
  return {
    verdict,
    pr: number,
    head,
    base,
    headTree: trees.headTree,
    integrationTree: trees.tree ?? null,
    required,
    ...state,
    ...(verdict === 'drifted' ? { drift: drift(git, base, head) } : {}),
  };
}

export function verify({ api, git, repository, number }) {
  const pr = api(`repos/${repository}/pulls/${number}`);
  if (!pr.merged) return { verdict: 'not-merged', pr: number, head: pr.head.sha };
  const merge = pr.merge_commit_sha;
  const tree = (sha) => api(`repos/${repository}/git/commits/${sha}`).tree.sha;
  git(['fetch', '--quiet', 'origin', pr.base.ref]);
  let onBase = true;
  try {
    git(['merge-base', '--is-ancestor', merge, 'FETCH_HEAD']);
  } catch (error) {
    // Exit status 1 means "not an ancestor"; anything else is a Git failure.
    if (error.status !== 1) throw error;
    onBase = false;
  }
  const mergeTree = tree(merge);
  const headTree = tree(pr.head.sha);
  return {
    verdict: !onBase ? 'not-on-base' : mergeTree === headTree ? 'verified' : 'merged-drifted',
    pr: number,
    head: pr.head.sha,
    merge,
    mergeTree,
    headTree,
  };
}

function main(argv) {
  const [command, ...rest] = argv;
  const option = (name) => {
    const index = rest.indexOf(name);
    return index < 0 ? undefined : rest[index + 1];
  };
  const number = Number(option('--pr'));
  if (!['check', 'verify'].includes(command) || !Number.isSafeInteger(number) || number <= 0) {
    console.error('usage: merge-candidate.mjs <check|verify> --pr <number> [--repo owner/name]');
    process.exitCode = 2;
    return;
  }
  const run = (file, args) =>
    execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const api = (endpoint) => JSON.parse(run('gh', ['api', endpoint]));
  const git = (args) => run('git', args);
  const repository =
    option('--repo') ??
    process.env.GITHUB_REPOSITORY ??
    run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
  const result = (command === 'check' ? check : verify)({ api, git, repository, number });
  console.log(JSON.stringify(result, null, 2));
  if (result.verdict !== 'exact' && result.verdict !== 'verified') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2));
