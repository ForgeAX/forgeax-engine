#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildEngineDocs } from './build-engine-docs.mjs';
import { compareVersionsDesc, publishDocsTree } from './publish-docs-tree.mjs';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      opts[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
      opts[arg.slice(2)] = argv[++i];
    } else {
      opts[arg.slice(2)] = true;
    }
  }
  return opts;
}

export function classifyTag(tag) {
  const m = /^v(\d+)\.(\d+)\.(\d+)(?:-(dev|rc)\.(\d+)(?:\.([0-9a-f]+))?)?$/.exec(tag);
  if (!m) return null;
  const version = tag.slice(1);
  const channel = m[4] ? m[4] : 'stable';
  return {
    tag,
    version,
    series: version,
    channel,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
  };
}

function versionAtLeast(info, minVersion) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(minVersion));
  if (!m) return true;
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (info.major !== maj) return info.major > maj;
  if (info.minor !== min) return info.minor > min;
  return info.patch >= pat;
}

function listReleaseTags(repoDir) {
  const output = execFileSync(
    'git',
    [
      '-C',
      repoDir,
      'for-each-ref',
      '--format=%(refname:short)\t%(objectname)\t%(creatordate:short)',
      'refs/tags/v*',
    ],
    { encoding: 'utf8' },
  );
  const items = [];
  for (const line of output.split('\n')) {
    if (!line.trim()) continue;
    const [tag, commit, date] = line.split('\t');
    const parsed = classifyTag(tag);
    if (!parsed) continue;
    items.push({ ...parsed, commit: commit || '', date: date || '' });
  }
  return items;
}

function exportTagTree(repoDir, tag, destDir) {
  mkdirSync(destDir, { recursive: true });
  const archive = execFileSync('git', ['-C', repoDir, 'archive', '--format=tar', tag], {
    maxBuffer: 256 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', destDir], { input: archive });
}

function resolveCommitForTag(repoDir, tag) {
  try {
    return execFileSync('git', ['-C', repoDir, 'rev-parse', `${tag}^{commit}`], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return '';
  }
}

function selectTagsForSync(repo, { channels, minVersion, maxDev, maxRc }) {
  const channelSet = new Set(channels);
  const allTags = listReleaseTags(repo)
    .filter((t) => channelSet.has(t.channel) && versionAtLeast(t, minVersion))
    .sort(compareVersionsDesc);

  const selected = [];
  let devCount = 0;
  let rcCount = 0;
  for (const item of allTags) {
    if (item.channel === 'dev') {
      devCount++;
      if (maxDev > 0 && devCount > maxDev) continue;
    } else if (item.channel === 'rc') {
      rcCount++;
      if (maxRc > 0 && rcCount > maxRc) continue;
    }
    selected.push(item);
  }
  return selected.reverse();
}

function readExistingSeries(root, rebuild) {
  const existingSet = new Set();
  const versionsFile = resolve(root, 'versions.json');
  if (rebuild || !existsSync(versionsFile)) return existingSet;
  try {
    const list = JSON.parse(readFileSync(versionsFile, 'utf8'));
    for (const v of list) {
      if (
        v?.series &&
        existsSync(resolve(root, v.series, 'docs-manifest.json')) &&
        existsSync(resolve(root, v.series, 'zh', 'index.html'))
      ) {
        existingSet.add(v.series);
      }
    }
  } catch {
    // Rebuild index if corrupt
  }
  return existingSet;
}

async function buildAndPublishTag({
  repo,
  root,
  item,
  prevSnapshotPath,
  isNewest,
  audience,
  homeUrl,
  siteTitle,
  maxDev,
  makeLatest,
  publicGate,
}) {
  const work = mkdtempSync(resolve(tmpdir(), `forgeax-docs-tag-${item.series}-`));
  const srcDir = resolve(work, 'src');
  const outDir = resolve(work, 'out');
  try {
    exportTagTree(repo, item.tag, srcDir);
    const commit = resolveCommitForTag(repo, item.tag) || item.commit;
    await buildEngineDocs({
      sourceRoot: srcDir,
      output: outDir,
      version: item.version,
      series: item.series,
      channel: item.channel,
      audience,
      commit,
      date: item.date || new Date().toISOString().slice(0, 10),
      previousSnapshot: prevSnapshotPath,
      homeUrl,
      siteTitle,
      publicGate,
    });

    const latestPolicy = makeLatest === 'newest' ? (isNewest ? 'true' : 'false') : makeLatest;
    await publishDocsTree({
      rootDir: root,
      sourcePath: outDir,
      version: item.version,
      series: item.series,
      channel: item.channel,
      makeLatest: latestPolicy,
      pruneDev: maxDev,
      publicGate,
      title: siteTitle,
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function syncDocsFromTags({
  repoDir,
  docsRoot,
  channels = ['dev', 'rc', 'stable'],
  audience = 'internal',
  homeUrl = '/',
  siteTitle = 'ForgeAX Docs',
  minVersion = '0.7.0',
  maxDev = 15,
  maxRc = 8,
  makeLatest = 'newest',
  publicGate = false,
  rebuild = false,
}) {
  const repo = resolve(repoDir);
  const root = resolve(docsRoot);
  mkdirSync(root, { recursive: true });

  const lockPath = resolve(root, '.sync.lock');
  let lockFd;
  try {
    lockFd = openSync(lockPath, 'wx');
    writeFileSync(lockFd, `${process.pid}\n`);
  } catch (err) {
    if (err?.code === 'EEXIST') return { ok: true, skipped: 'locked', built: [] };
    throw err;
  }

  try {
    const selected = selectTagsForSync(repo, { channels, minVersion, maxDev, maxRc });
    const existingSet = readExistingSeries(root, rebuild);
    const built = [];
    let prevSnapshotPath = null;

    for (let i = 0; i < selected.length; i++) {
      const item = selected[i];
      const snapFile = resolve(root, item.series, 'snapshot.json');
      if (!rebuild && existingSet.has(item.series)) {
        if (existsSync(snapFile)) prevSnapshotPath = snapFile;
        continue;
      }
      await buildAndPublishTag({
        repo,
        root,
        item,
        prevSnapshotPath,
        isNewest: i === selected.length - 1,
        audience,
        homeUrl,
        siteTitle,
        maxDev,
        makeLatest,
        publicGate,
      });
      if (existsSync(snapFile)) prevSnapshotPath = snapFile;
      built.push(item.version);
    }

    return { ok: true, totalSelected: selected.length, built };
  } finally {
    if (lockFd !== undefined) closeSync(lockFd);
    try {
      unlinkSync(lockPath);
    } catch {
      // Ignore cleanup race
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.repo || !args['docs-root']) {
    process.stderr.write(
      'Usage: node scripts/docs/sync-from-tags.mjs --repo <engine-git-dir> --docs-root <output-dir> [--channels dev,rc,stable] [--audience internal|public] [--home-url /] [--site-title "ForgeAX Docs"] [--min-version 0.7.0] [--max-dev 15] [--max-rc 8] [--make-latest newest|auto] [--public-gate] [--rebuild]\n',
    );
    process.exit(args.help ? 0 : 1);
  }
  const result = await syncDocsFromTags({
    repoDir: args.repo,
    docsRoot: args['docs-root'],
    channels: args.channels
      ? String(args.channels).split(',').filter(Boolean)
      : ['dev', 'rc', 'stable'],
    audience: args.audience || 'internal',
    homeUrl: args['home-url'] || '/',
    siteTitle: args['site-title'] || 'ForgeAX Docs',
    minVersion: args['min-version'] || '0.7.0',
    maxDev: args['max-dev'] ? Number(args['max-dev']) : 15,
    maxRc: args['max-rc'] ? Number(args['max-rc']) : 8,
    makeLatest: args['make-latest'] || 'newest',
    publicGate: Boolean(args['public-gate']),
    rebuild: Boolean(args.rebuild),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
