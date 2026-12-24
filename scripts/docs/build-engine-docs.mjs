#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { extractEngineDocsModel } from './extract.mjs';
import { assertPublicGate } from './public-gate.mjs';
import { renderVersionSite } from './render.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE_ROOT = resolve(THIS_DIR, '../..');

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

function detectGitCommit(sourceRoot) {
  try {
    return execFileSync('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function detectChannel(version) {
  if (/-dev\./.test(version)) return 'dev';
  if (/-rc\./.test(version)) return 'rc';
  if (/^\d+\.\d+\.\d+$/.test(version)) return 'stable';
  return 'dev';
}

export async function sanitizePublicStrings(rootDir) {
  // Handled at extraction time via audience='public'; gate verifies zero leakage.
  await assertPublicGate(rootDir);
}

export async function buildEngineDocs(options) {
  const sourceRoot = resolve(options.sourceRoot ?? DEFAULT_SOURCE_ROOT);
  const outputDir = resolve(options.output);
  const version = String(options.version || '0.0.0-dev').replace(/^v/, '');
  const series = String(options.series || version);
  const channel = options.channel || detectChannel(version);
  const audience = options.audience || (channel === 'stable' ? 'public' : 'internal');
  const commit = options.commit || detectGitCommit(sourceRoot);
  const date = options.date || new Date().toISOString().slice(0, 10);
  const homeUrl = options.homeUrl || '/';
  const homeUrlZh = options.homeUrlZh || '';
  const siteTitle = options.siteTitle || 'ForgeAX Docs';

  let previousSnapshot = null;
  if (options.previousSnapshot && existsSync(resolve(options.previousSnapshot))) {
    previousSnapshot = JSON.parse(readFileSync(resolve(options.previousSnapshot), 'utf8'));
  }

  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(outputDir, { recursive: true });

  const model = await extractEngineDocsModel({
    sourceRoot,
    version,
    series,
    channel,
    audience,
    commit,
    date,
  });

  const rendered = renderVersionSite({
    model,
    outputDir,
    previousSnapshot,
    homeUrl,
    homeUrlZh,
    siteTitle,
  });

  // Write build receipt for downstream publishers & sync verification
  const receipt = {
    schemaVersion: 'forgeax-docs-bundle/1',
    product: model.product,
    version: model.version,
    series: model.series,
    channel: model.channel,
    audience: model.audience,
    locales: rendered.locales,
    commit: model.commit,
    date: model.date,
    forAiFile: rendered.forAiFile,
    forAiTokens: rendered.forAiTokens,
    counts: rendered.counts,
    diffSummary: rendered.diffSummary,
  };
  writeFileSync(resolve(outputDir, 'docs-manifest.json'), `${JSON.stringify(receipt, null, 2)}\n`);

  if (options.publicGate || audience === 'public') {
    await assertPublicGate(outputDir);
  }

  let tarballInfo = null;
  if (options.tarball) {
    const tarballPath = resolve(options.tarball);
    mkdirSync(dirname(tarballPath), { recursive: true });
    execFileSync('tar', ['-czf', tarballPath, '-C', outputDir, '.']);
    const bytes = readFileSync(tarballPath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    tarballInfo = { path: tarballPath, bytes: bytes.length, sha256 };
  }

  return { ...receipt, outputDir, tarball: tarballInfo };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.output) {
    process.stderr.write(
      'Usage: node scripts/docs/build-engine-docs.mjs --output <dir> [--source-root <dir>] [--version <ver>] [--series <slug>] [--channel stable|rc|dev] [--audience public|internal] [--commit <sha>] [--date <YYYY-MM-DD>] [--previous-snapshot <file>] [--home-url <url>] [--site-title <title>] [--tarball <file.tar.gz>] [--public-gate]\n',
    );
    process.exit(args.help ? 0 : 1);
  }
  const result = await buildEngineDocs({
    sourceRoot: args['source-root'],
    output: args.output,
    version: args.version,
    series: args.series,
    channel: args.channel,
    audience: args.audience,
    commit: args.commit,
    date: args.date,
    previousSnapshot: args['previous-snapshot'],
    homeUrl: args['home-url'],
    homeUrlZh: args['home-url-zh'],
    siteTitle: args['site-title'],
    tarball: args.tarball,
    publicGate: Boolean(args['public-gate']),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
