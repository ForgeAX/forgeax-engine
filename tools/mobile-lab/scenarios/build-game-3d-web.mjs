import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../../..');
export const DEFAULT_LAB_ROOT = '/tmp/forgeax-mobile-phase1';
export const DEFAULT_BUNDLE_DIR = join(DEFAULT_LAB_ROOT, 'builds/game-3d-web');
export const TELEMETRY_HEAD_REL = '../../tools/mobile-lab/scenarios/telemetry-head.html';

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function listFilesSorted(dir, baseDir = dir) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesSorted(full, baseDir));
    } else if (entry.isFile()) {
      const rel = relative(baseDir, full).replaceAll('\\', '/');
      if (rel === 'build-manifest.json') continue;
      files.push(rel);
    }
  }
  return files;
}

export function readGitHead(repoRoot = REPO_ROOT) {
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const shortCommit = commit.slice(0, 11);
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const templateTree = execFileSync('git', ['rev-parse', 'HEAD:templates/game-3d'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  return { commit, shortCommit, branch, templateTree };
}

export function computeBundleManifest(bundleDir, gitInfo) {
  const relFiles = listFilesSorted(bundleDir);
  const aggregate = createHash('sha256');
  let totalBytes = 0;
  const files = relFiles.map((relPath) => {
    const abs = join(bundleDir, relPath);
    const bytes = readFileSync(abs);
    const digest = sha256Hex(bytes);
    totalBytes += bytes.byteLength;
    aggregate.update(`${relPath}\0${bytes.byteLength}\0${digest}\n`);
    return {
      path: relPath,
      bytes: bytes.byteLength,
      sha256: digest,
    };
  });
  const telemetryHeadBytes = readFileSync(resolve(HERE, 'telemetry-head.html'));
  return {
    schemaVersion: 'forgeax-mobile-lab-web-build/v1',
    projectId: 'template-game-3d',
    templatePath: 'templates/game-3d',
    builtAt: new Date().toISOString(),
    engineCommit: gitInfo.commit,
    engineShortCommit: gitInfo.shortCommit,
    engineBranch: gitInfo.branch,
    templateGitTree: gitInfo.templateTree,
    telemetryHook: {
      optInQueryParam: 'mobileLabRun',
      ingestQueryParam: 'mobileLabIngest',
      defaultIngestPath: '/__mobile-lab/ingest',
      zeroCostWhenAbsent: true,
      headFragmentSha256: sha256Hex(telemetryHeadBytes),
    },
    bundleDir,
    fileCount: files.length,
    totalBytes,
    bundleSha256: aggregate.digest('hex'),
    files,
  };
}

export function readExistingBundleManifest(bundleDir = DEFAULT_BUNDLE_DIR) {
  const manifestPath = join(bundleDir, 'build-manifest.json');
  if (!existsSync(manifestPath) || !existsSync(join(bundleDir, 'index.html'))) {
    return null;
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const stat = statSync(join(bundleDir, 'index.html'));
    if (!stat.isFile() || !manifest?.bundleSha256) return null;
    return manifest;
  } catch {
    return null;
  }
}

export function buildGame3dWebBundle({
  repoRoot = REPO_ROOT,
  outDir = DEFAULT_BUNDLE_DIR,
  force = false,
} = {}) {
  const gitInfo = readGitHead(repoRoot);
  const headBytes = readFileSync(resolve(HERE, 'telemetry-head.html'));
  const headSha = sha256Hex(headBytes);
  const existing = readExistingBundleManifest(outDir);
  if (
    !force &&
    existing &&
    existing.engineCommit === gitInfo.commit &&
    existing.templateGitTree === gitInfo.templateTree &&
    existing.telemetryHook?.headFragmentSha256 === headSha
  ) {
    return { reused: true, manifestPath: join(outDir, 'build-manifest.json'), manifest: existing };
  }

  if (existsSync(outDir)) {
    rmSync(outDir, { recursive: true, force: true });
  }
  mkdirSync(dirname(outDir), { recursive: true });

  const cliPath = resolve(repoRoot, 'packages/devkit/dist/cli.mjs');
  if (!existsSync(cliPath)) {
    throw new Error(`DevKit CLI not built at ${cliPath}; run pnpm build:engine first.`);
  }
  const templateRoot = resolve(repoRoot, 'templates/game-3d');
  execFileSync(
    process.execPath,
    [
      cliPath,
      'project',
      'build',
      '--root',
      templateRoot,
      '--out-dir',
      outDir,
      '--html-head',
      TELEMETRY_HEAD_REL,
      '--json',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env,
        FORGEAX_PACKAGE_BUILD_CONCURRENCY: '1',
        CARGO_BUILD_JOBS: '2',
      },
    },
  );

  const manifest = computeBundleManifest(outDir, gitInfo);
  const manifestPath = join(outDir, 'build-manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { reused: false, manifestPath, manifest };
}
