import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  candidateVerdict,
  check,
  checkState,
  drift,
  integration,
  pathOwner,
  verify,
} from '../merge-candidate.mjs';

const repository = 'ForgeAX/forgeax-engine';
const required = ['ci-core', 'unit-tests'];
const run = (name, conclusion, id = 1, status = 'completed') => ({ name, conclusion, id, status });
const green = [run('ci-core', 'success'), run('unit-tests', 'success')];

const directories = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

/** A real repository: `main` and a `topic` branch that forked from its first commit. */
function repo() {
  const directory = mkdtempSync(join(tmpdir(), 'merge-candidate-'));
  directories.push(directory);
  const git = (args) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@example.invalid',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@example.invalid',
      },
    });
  const commit = (path, text) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), text);
    git(['add', path]);
    git(['commit', '--quiet', '-m', path]);
    return git(['rev-parse', 'HEAD']).trim();
  };
  git(['init', '--quiet', '--initial-branch=main']);
  commit('packages/net/a.ts', 'a\n');
  git(['checkout', '--quiet', '-b', 'topic']);
  return { git, commit };
}

describe('integration tree', () => {
  it('equals the head tree only while the head contains the base tip', () => {
    const { git, commit } = repo();
    const head = commit('packages/net/b.ts', 'b\n');
    expect(integration(git, 'main', head)).toMatchObject({ conflict: false });
    expect(integration(git, 'main', head).tree).toBe(integration(git, 'main', head).headTree);

    git(['checkout', '--quiet', 'main']);
    const base = commit('packages/scene/c.ts', 'c\n');
    const stale = integration(git, base, head);
    expect(stale.conflict).toBe(false);
    expect(stale.tree).not.toBe(stale.headTree);

    git(['checkout', '--quiet', 'topic']);
    git(['merge', '--quiet', '--no-edit', 'main']);
    const updated = integration(git, base, git(['rev-parse', 'HEAD']).trim());
    expect(updated.tree).toBe(updated.headTree);
  });

  it('reports a conflicted merge without a tree', () => {
    const { git, commit } = repo();
    const head = commit('packages/net/a.ts', 'topic\n');
    git(['checkout', '--quiet', 'main']);
    const base = commit('packages/net/a.ts', 'main\n');
    expect(integration(git, base, head)).toMatchObject({ conflict: true, tree: undefined });
  });

  it('names the owners both sides changed', () => {
    const { git, commit } = repo();
    const head = commit('packages/net/b.ts', 'b\n');
    git(['checkout', '--quiet', 'main']);
    commit('packages/scene/c.ts', 'c\n');
    const base = commit('packages/net/d.ts', 'd\n');
    expect(drift(git, base, head)).toMatchObject({
      baseCommits: 2,
      basePaths: 2,
      sharedOwners: ['packages/net'],
    });
    expect(pathOwner('scripts/ci/x.mjs')).toBe('scripts/ci');
    expect(pathOwner('package.json')).toBe('package.json');
  });
});

describe('check state', () => {
  it('accepts only a completed success for a required context', () => {
    expect(checkState(required, green)).toEqual({ pending: [], failed: [] });
    expect(checkState(required, [green[0]])).toEqual({ pending: ['unit-tests'], failed: [] });
    expect(checkState(required, [green[0], run('unit-tests', null, 1, 'in_progress')])).toEqual({
      pending: ['unit-tests'],
      failed: [],
    });
    for (const conclusion of ['skipped', 'neutral', 'failure', 'cancelled'])
      expect(checkState(required, [green[0], run('unit-tests', conclusion)]).failed).toEqual([
        `unit-tests=${conclusion}`,
      ]);
  });

  it('lets a rerun replace the run it repeats', () => {
    const runs = [green[0], run('unit-tests', 'failure', 1), run('unit-tests', 'success', 2)];
    expect(checkState(required, runs)).toEqual({ pending: [], failed: [] });
  });

  it('blocks on any other failed or unfinished run and ignores its skip', () => {
    expect(checkState(required, [...green, run('publish', 'skipped')]).failed).toEqual([]);
    expect(checkState(required, [...green, run('native', 'failure')]).failed).toEqual([
      'native=failure',
    ]);
    expect(checkState(required, [...green, run('native', null, 1, 'queued')]).pending).toEqual([
      'native',
    ]);
  });
});

it('orders the verdicts so that only a tested, current tree is exact', () => {
  const exact = { open: true, conflict: false, headTree: 't', tree: 't', pending: [], failed: [] };
  expect(candidateVerdict(exact)).toBe('exact');
  expect(candidateVerdict({ ...exact, tree: 'u' })).toBe('drifted');
  expect(candidateVerdict({ ...exact, pending: ['ci-core'] })).toBe('checks-pending');
  expect(candidateVerdict({ ...exact, pending: ['a'], failed: ['b=failure'] })).toBe(
    'checks-failed',
  );
  expect(candidateVerdict({ ...exact, conflict: true, tree: undefined })).toBe('conflict');
  expect(candidateVerdict({ ...exact, open: false })).toBe('not-open');
});

describe('against the GitHub API shape', () => {
  const rules = [
    { type: 'deletion' },
    {
      type: 'required_status_checks',
      parameters: { required_status_checks: required.map((context) => ({ context })) },
    },
  ];

  function api(head, base, runs, pull = {}) {
    return (endpoint) => {
      if (endpoint === `repos/${repository}/pulls/7`)
        return { state: 'open', head: { sha: head }, base: { ref: 'main' }, ...pull };
      if (endpoint === `repos/${repository}/git/ref/heads/main`) return { object: { sha: base } };
      if (endpoint.startsWith(`repos/${repository}/rules/branches/main`)) return rules;
      if (endpoint.startsWith(`repos/${repository}/commits/${head}/check-runs`))
        return { check_runs: runs };
      throw new Error(`unexpected endpoint ${endpoint}`);
    };
  }

  it('checks a pull request end to end', () => {
    const { git, commit } = repo();
    const head = commit('packages/net/b.ts', 'b\n');
    const local = (args) => (args[0] === 'fetch' ? '' : git(args));
    const base = git(['rev-parse', 'main']).trim();
    const facts = { git: local, repository, number: 7 };
    expect(check({ ...facts, api: api(head, base, green) })).toMatchObject({
      verdict: 'exact',
      head,
      base,
      required,
    });
    expect(check({ ...facts, api: api(head, base, [green[0]]) }).verdict).toBe('checks-pending');

    git(['checkout', '--quiet', 'main']);
    const moved = commit('packages/net/c.ts', 'c\n');
    const stale = check({ ...facts, api: api(head, moved, green) });
    expect(stale.verdict).toBe('drifted');
    expect(stale.drift.sharedOwners).toEqual(['packages/net']);
  });

  it('verifies that main holds the tested tree', () => {
    const pull = { merged: true, merge_commit_sha: 'merge', head: { sha: 'head' } };
    const merged = (trees) => (endpoint) => {
      if (endpoint === `repos/${repository}/pulls/7`) return { base: { ref: 'main' }, ...pull };
      const sha = endpoint.split('/').at(-1);
      return { tree: { sha: trees[sha] } };
    };
    const contained = () => '';
    const absent = (args) => {
      if (args[0] === 'merge-base')
        throw Object.assign(new Error('not an ancestor'), { status: 1 });
      return '';
    };
    const facts = { repository, number: 7, git: contained };
    const same = { merge: 't', head: 't' };
    expect(verify({ ...facts, api: merged(same) }).verdict).toBe('verified');
    expect(verify({ ...facts, api: merged(same), git: absent }).verdict).toBe('not-on-base');
    expect(verify({ ...facts, api: merged({ merge: 'u', head: 't' }) }).verdict).toBe(
      'merged-drifted',
    );
    expect(
      verify({ ...facts, api: () => ({ merged: false, head: { sha: 'head' } }) }).verdict,
    ).toBe('not-merged');
  });
});
