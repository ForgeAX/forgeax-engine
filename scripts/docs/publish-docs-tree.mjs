#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { escapeHtml } from './markdown.mjs';
import { assertPublicGate } from './public-gate.mjs';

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

function parseSemver(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-(dev|rc|alpha|beta)\.(\d+)(?:\.([a-z0-9]+))?)?/i.exec(
    String(version),
  );
  if (!m) return { major: 0, minor: 0, patch: 0, preRank: 0, preNum: 0 };
  const preKind = (m[4] || '').toLowerCase();
  const preRank =
    preKind === ''
      ? 4
      : preKind === 'rc'
        ? 3
        : preKind === 'beta'
          ? 2
          : preKind === 'alpha'
            ? 1
            : 0;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    preRank,
    preNum: Number(m[5] || 0),
  };
}

export function compareVersionsDesc(a, b) {
  const pa = parseSemver(a.version);
  const pb = parseSemver(b.version);
  if (pb.major !== pa.major) return pb.major - pa.major;
  if (pb.minor !== pa.minor) return pb.minor - pa.minor;
  if (pb.patch !== pa.patch) return pb.patch - pa.patch;
  if (pb.preRank !== pa.preRank) return pb.preRank - pa.preRank;
  if (pb.preNum !== pa.preNum) return pb.preNum - pa.preNum;
  return (
    String(b.date || '').localeCompare(String(a.date || '')) ||
    String(b.version).localeCompare(String(a.version))
  );
}

function renderRootRedirectHtml(latest, versions, title) {
  const target = `${encodeURIComponent(latest.series)}/index.html`;
  const listHtml = versions
    .map(
      (v) =>
        `<li><a href="${escapeHtml(v.series)}/index.html"><strong>${escapeHtml(v.version)}</strong></a> (${escapeHtml(v.channel)}${v.latest ? ', latest' : ''}${v.date ? ` · ${escapeHtml(v.date)}` : ''})</li>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="0; url=${target}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<script>location.replace(${JSON.stringify(target)} + location.hash);</script>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>Redirecting to latest version: <a href="${target}">${escapeHtml(latest.version)}</a>.</p>
<h2>All versions</h2>
<ul>
${listHtml}
</ul>
<p><a href="llms.txt">llms.txt</a></p>
</body>
</html>
`;
}

function renderLatestRedirectHtml(latest, title, langPath = '', depth = 1) {
  const prefix = '../'.repeat(depth);
  const target = `${prefix}${encodeURIComponent(latest.series)}/${langPath}index.html`;
  return `<!doctype html>
<html lang="${langPath ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="0; url=${target}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} (latest)</title>
<script>location.replace(${JSON.stringify(target)} + location.hash);</script>
</head>
<body>
<p>Redirecting to latest ${escapeHtml(title)}: <a href="${target}">${escapeHtml(latest.version)}</a>.</p>
</body>
</html>
`;
}

function renderRootLlmsTxt(latest, versions, title) {
  const lines = [
    `# ${title}`,
    '',
    `> Versioned, source-generated bilingual (EN / ZH-CN) documentation for ForgeAX Engine. Latest version: ${latest.version} (${latest.channel}).`,
    '',
    '## Latest version',
    '',
    `- [${latest.version} llms.txt (EN)](${latest.series}/llms.txt): full English Markdown index for ${latest.version}`,
    `- [${latest.version} llms.txt (ZH-CN)](${latest.series}/zh/llms.txt): full Simplified Chinese Markdown index for ${latest.version}`,
  ];
  if (latest.forAiFile) {
    lines.push(
      `- [${latest.version} Copy for AI (EN)](${latest.series}/${latest.forAiFile}): single compact Markdown file`,
      `- [${latest.version} Copy for AI (ZH-CN)](${latest.series}/zh/${latest.forAiFile}): single compact Chinese Markdown file`,
    );
  }
  lines.push('', '## All published versions', '');
  for (const v of versions) {
    lines.push(
      `- [${v.version}](${v.series}/llms.txt) / [ZH](${v.series}/zh/llms.txt) (${v.channel}${v.latest ? ', latest' : ''}${v.date ? `, ${v.date}` : ''})`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function isSafeSeriesSlug(slug) {
  return (
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(slug) &&
    !slug.includes('..') &&
    slug !== 'latest' &&
    slug !== 'zh'
  );
}

function unpackSourceToStaging(src, staged) {
  const stat = statSync(src);
  if (stat.isDirectory()) {
    cpSync(src, staged, { recursive: true });
    return;
  }
  if (stat.isFile()) {
    execFileSync('tar', ['-xzf', src, '-C', staged]);
    return;
  }
  throw new Error(`publish-docs-tree: unsupported source path: ${src}`);
}

function readExistingVersions(versionsFile) {
  if (!existsSync(versionsFile)) return [];
  try {
    const parsed = JSON.parse(readFileSync(versionsFile, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function pruneStaleDevVersions(merged, root, pruneDev) {
  if (pruneDev <= 0) return;
  let seenDev = 0;
  for (let i = 0; i < merged.length; i++) {
    if (merged[i].channel !== 'dev') continue;
    seenDev++;
    if (seenDev > pruneDev) {
      rmSync(resolve(root, merged[i].series), { recursive: true, force: true });
      merged.splice(i, 1);
      i--;
    }
  }
}

function selectLatestEntry(merged, finalSeries, makeLatest) {
  if (makeLatest === true || makeLatest === 'true') {
    return merged.find((v) => v.series === finalSeries);
  }
  if (makeLatest === false || makeLatest === 'false') {
    return merged.find((v) => v.latest === true) || merged[0];
  }
  const stables = merged.filter((v) => v.channel === 'stable');
  return stables[0] || merged[0];
}

function swapDirectoryAtomically(staged, dest, backup) {
  if (existsSync(dest)) renameSync(dest, backup);
  try {
    renameSync(staged, dest);
  } catch (error) {
    if (existsSync(backup) && !existsSync(dest)) renameSync(backup, dest);
    throw error;
  }
}

/**
 * Installs one built version directory (or .tar.gz archive) into a multi-version
 * docs root, atomically swaps the version directory, and updates `versions.json`,
 * root `index.html`, `latest/index.html`, and root `llms.txt`.
 */
export async function publishDocsTree({
  rootDir,
  sourcePath,
  version,
  series,
  channel,
  makeLatest = 'auto',
  pruneDev = 0,
  publicGate = false,
  title = 'ForgeAX Engine Documentation',
}) {
  const root = resolve(rootDir);
  const src = resolve(sourcePath);
  mkdirSync(root, { recursive: true });

  const stagingParent = mkdtempSync(resolve(root, '.staging-'));
  const staged = resolve(stagingParent, 'bundle');
  mkdirSync(staged, { recursive: true });

  try {
    unpackSourceToStaging(src, staged);

    const manifestPath = resolve(staged, 'docs-manifest.json');
    const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};

    const finalVersion = String(version || manifest.version || '').replace(/^v/, '');
    if (!finalVersion) throw new Error('publish-docs-tree: version is required');
    const finalSeries = String(series || manifest.series || finalVersion);
    if (!isSafeSeriesSlug(finalSeries)) {
      throw new Error(`publish-docs-tree: invalid series slug: ${finalSeries}`);
    }
    const finalChannel = channel || manifest.channel || 'dev';

    if (publicGate) await assertPublicGate(staged);

    swapDirectoryAtomically(staged, resolve(root, finalSeries), resolve(stagingParent, 'previous'));

    const versionsFile = resolve(root, 'versions.json');
    const entry = {
      version: finalVersion,
      series: finalSeries,
      channel: finalChannel,
      date: manifest.date || new Date().toISOString().slice(0, 10),
      commit: manifest.commit || '',
      forAiFile: manifest.forAiFile || '',
      locales: Array.isArray(manifest.locales) ? manifest.locales : ['en'],
      latest: false,
    };

    const merged = readExistingVersions(versionsFile).filter(
      (v) => v && v.series !== finalSeries && existsSync(resolve(root, String(v.series || ''))),
    );
    merged.push(entry);
    merged.sort(compareVersionsDesc);
    pruneStaleDevVersions(merged, root, pruneDev);

    const latestEntry = selectLatestEntry(merged, finalSeries, makeLatest);
    const normalized = merged.map((v) => ({
      version: v.version,
      series: v.series,
      channel: v.channel,
      date: v.date,
      ...(v.commit ? { commit: v.commit } : {}),
      ...(v.forAiFile ? { forAiFile: v.forAiFile } : {}),
      ...(Array.isArray(v.locales) ? { locales: v.locales } : {}),
      ...(latestEntry && v.series === latestEntry.series ? { latest: true } : {}),
    }));

    writeFileSync(versionsFile, `${JSON.stringify(normalized, null, 2)}\n`);
    writeFileSync(
      resolve(root, 'index.html'),
      renderRootRedirectHtml(latestEntry, normalized, title),
    );
    mkdirSync(resolve(root, 'latest'), { recursive: true });
    writeFileSync(resolve(root, 'latest/index.html'), renderLatestRedirectHtml(latestEntry, title));
    mkdirSync(resolve(root, 'latest/zh'), { recursive: true });
    writeFileSync(
      resolve(root, 'latest/zh/index.html'),
      renderLatestRedirectHtml(latestEntry, title, 'zh/', 2),
    );
    mkdirSync(resolve(root, 'zh'), { recursive: true });
    writeFileSync(
      resolve(root, 'zh/index.html'),
      renderLatestRedirectHtml(latestEntry, title, 'zh/', 1),
    );
    writeFileSync(resolve(root, 'llms.txt'), renderRootLlmsTxt(latestEntry, normalized, title));

    return {
      ok: true,
      root,
      published: entry,
      latest: latestEntry,
      versionCount: normalized.length,
    };
  } finally {
    rmSync(stagingParent, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.root || !args.source) {
    process.stderr.write(
      'Usage: node scripts/docs/publish-docs-tree.mjs --root <docs-root> --source <dir-or-tarball> [--version <ver>] [--series <slug>] [--channel stable|rc|dev] [--make-latest auto|true|false] [--prune-dev <N>] [--public-gate] [--title <title>]\n',
    );
    process.exit(args.help ? 0 : 1);
  }
  const result = await publishDocsTree({
    rootDir: args.root,
    sourcePath: args.source,
    version: args.version,
    series: args.series,
    channel: args.channel,
    makeLatest: args['make-latest'] ?? 'auto',
    pruneDev: args['prune-dev'] ? Number(args['prune-dev']) : 0,
    publicGate: Boolean(args['public-gate']),
    title: args.title,
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
