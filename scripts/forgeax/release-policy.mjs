import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const core = '(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)';
const sequence = '(0|[1-9][0-9]*)';
const versionPattern = new RegExp(
  `^${core}(?:-dev\\.${sequence}\\.([0-9a-f]{12})|-rc\\.${sequence})?$`,
);

// `mirror` names the public repository branch; the rc test line is never mirrored.
const CHANNELS = {
  stable: { channel: 'stable', branch: 'stable', tag: 'latest', mirror: 'stable' },
  rc: { channel: 'rc', branch: 'rc', tag: 'rc', mirror: null },
  next: { channel: 'next', branch: 'main', tag: 'next', mirror: 'main' },
};

function parse(version) {
  const match = versionPattern.exec(version);
  if (match === null) throw new Error(`release-version-invalid: ${version}`);
  const channel = match[4] !== undefined ? 'next' : match[6] !== undefined ? 'rc' : 'stable';
  return {
    policy: CHANNELS[channel],
    core: match.slice(1, 4).map(BigInt),
    sequence: match[4] ?? match[6],
  };
}

function compareCore(left, right) {
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  }
  return 0;
}

export function releasePolicy(version) {
  return parse(version).policy;
}

export function releaseTag(version) {
  releasePolicy(version);
  return `v${version}`;
}

export function parseReleaseTag(tag) {
  if (typeof tag !== 'string') return undefined;
  const match = /^(?:sdk-)?v(.+)$/.exec(tag);
  if (match === null) return undefined;
  try {
    releasePolicy(match[1]);
    return match[1];
  } catch {
    return undefined;
  }
}

export function releaseTagCandidates(version) {
  return [releaseTag(version), `sdk-v${version}`];
}

export function engineReleaseNotes(version, options = {}) {
  const notes = [
    `Install \`@forgeax/engine\` (includes the CLI, View, two game templates, and authoring guides):`,
    '',
    '```bash',
    `npm install -g @forgeax/engine@${version}`,
    '```',
    '',
    'Or install from the release tarball:',
    '',
    '```bash',
    `npm install -g ./forgeax-engine-${version}.tgz`,
    '```',
  ];
  if (typeof options.offlineZipName === 'string' && options.offlineZipName.length > 0) {
    notes.push(
      '',
      'Or extract the self-contained portable offline zip (no internet required):',
      '',
      '```bash',
      `unzip ${options.offlineZipName}`,
      `./forgeax-engine-${version}/bin/forgeax project new ../my-game --template game-3d`,
      '```',
    );
  }
  notes.push(
    '',
    '> [!NOTE]',
    "> Do not download GitHub's auto-generated **Source code (zip)** or **Source code (tar.gz)** archives from this release to run the engine—they exclude git submodules and prebuilt outputs. For full source builds, use the public source repository (`ForgeAX/forgeax-engine`) or clone with submodules (`git clone --recurse-submodules`).",
    '',
  );
  return notes.join('\n');
}

/** Continue the published development line, at least one minor beyond stable. */
export function developmentVersion(stable, currentNext, source) {
  if (releasePolicy(stable).channel !== 'stable' || !/^[0-9a-f]{40}$/.test(source)) {
    throw new Error('release-development-baseline-invalid');
  }
  const [major, minor] = stable.split('.');
  const minimum = [BigInt(major), BigInt(minor) + 1n, 0n];
  const previous = currentNext === undefined ? undefined : parse(currentNext);
  const core =
    previous?.policy.channel === 'next' && compareCore(previous.core, minimum) > 0
      ? previous.core.join('.')
      : minimum.join('.');
  const sequence =
    previous?.policy.channel === 'next' && currentNext.startsWith(`${core}-dev.`)
      ? BigInt(previous.sequence) + 1n
      : 1n;
  const version = `${core}-dev.${sequence}.${source.slice(0, 12)}`;
  releasePolicy(version);
  return version;
}

/**
 * Stable must be an ancestor of every rc source so promotion is a fast-forward.
 * A stable version may also be prepared from the exact rc tip before `stable`
 * moves; its explicit Promotion fast-forwards `stable` to that source.
 * Returns the branch that admitted the source.
 */
export function assertReleaseSource(version, source, tips, ancestor) {
  const policy = releasePolicy(version);
  const sha = /^[0-9a-f]{40}$/.test(source);
  const containsStable = sha && tips.stable !== undefined && ancestor(tips.stable, source);
  if (!sha || tips[policy.branch] === undefined || !ancestor(source, tips[policy.branch])) {
    if (policy.channel === 'stable' && source === tips.rc && containsStable) return 'rc';
    throw new Error(`release-source-not-on-${policy.branch}: ${source}`);
  }
  if (policy.channel === 'next' && !version.endsWith(`.${source.slice(0, 12)}`)) {
    throw new Error('release-development-source-mismatch');
  }
  if (policy.channel === 'rc' && !containsStable) {
    throw new Error('release-rc-missing-stable');
  }
  return policy.branch;
}

/** The stable version an rc line tests. */
export function stableVersionOf(version) {
  const { policy, core } = parse(version);
  if (policy.channel !== 'rc') throw new Error(`release-version-not-rc: ${version}`);
  return core.join('.');
}

export function assertChannelAdvance(version, current) {
  if (current === undefined || current === version) return;
  const next = parse(version);
  const previous = parse(current);
  const order = compareCore(next.core, previous.core);
  if (order > 0) return;
  // Within one prerelease line the sequence orders; a released core admits no later prerelease.
  if (
    order === 0 &&
    next.policy === previous.policy &&
    next.sequence !== undefined &&
    BigInt(next.sequence) > BigInt(previous.sequence)
  )
    return;
  throw new Error(`release-channel-regression: ${current} -> ${version}`);
}

/** An rc tests the next stable patch; a hotfix that takes its number moves the rc line up. */
export function assertRcAboveStable(version, stable) {
  const candidate = parse(version);
  if (candidate.policy.channel !== 'rc' || stable === undefined) return;
  if (compareCore(candidate.core, parse(stable).core) <= 0)
    throw new Error(`release-rc-not-above-stable: ${version} <= ${stable}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, requested] = process.argv.slice(2);
  const policy = releasePolicy(version);
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const history = git('rev-parse', '--is-shallow-repository') === 'true' ? ['--unshallow'] : [];
  const branches = policy.channel === 'next' ? ['main'] : ['stable', 'rc'];
  // Explicit refspecs also create tracking refs in a single-branch checkout. A
  // stable release from `stable` does not depend on an open rc line existing.
  const tips = {};
  for (const branch of branches) {
    try {
      git(
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        ...(Object.keys(tips).length === 0 ? history : []),
        'origin',
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      );
      tips[branch] = git('rev-parse', `origin/${branch}`);
    } catch (error) {
      if (branch === policy.branch || branch === 'stable') throw error;
    }
  }
  const source = requested || tips[policy.branch];
  const sourceBranch = assertReleaseSource(version, source, tips, (sha, head) => {
    try {
      git('merge-base', '--is-ancestor', sha, head);
      return true;
    } catch {
      return false;
    }
  });
  process.stdout.write(
    `source_sha=${source}\nsource_branch=${sourceBranch}\nchannel=${policy.channel}\n`,
  );
}
