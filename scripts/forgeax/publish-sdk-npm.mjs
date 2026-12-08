import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { MAX_ENGINE_NPM_ARCHIVE_BYTES } from './engine-bundle.mjs';
import { assertChannelAdvance, assertRcAboveStable, releasePolicy } from './release-policy.mjs';
import { promoteRelease, publishRelease } from './release-promotion.mjs';
import { assertMirrorPreflight } from './repository-mirror.mjs';
import { validateCandidate } from './sdk-candidate.mjs';
import {
  fetchWithRetry,
  isBundledEngineMemberName,
  SDK_NPM_PACKAGE_NAMES,
  SDK_TEMPLATES,
  SDK_ZIP_ONLY_PATHS,
  streamFile,
  waitForNpmPublications,
} from './sdk-lib.mjs';
import { verifySdkSource } from './sdk-source.mjs';
import { sdkStage } from './sdk-stage.mjs';

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const candidatePath = value('--candidate');
const output = resolve(root, candidatePath ?? value('--output') ?? 'artifacts/sdk');
const version = value('--version');
const checkOnly = args.includes('--check-only');
// `publish` uploads and proves public bytes; `promote` moves the channel tag.
// Splitting them lets npm visibility overlap public-source qualification.
const stage = value('--stage') ?? 'all';
if (!['publish', 'promote', 'all'].includes(stage)) throw new Error(`npm-stage-invalid: ${stage}`);
if (version === undefined) throw new Error('npm-release-version-missing');
if (candidatePath !== undefined && checkOnly) throw new Error('npm-candidate-check-only-invalid');
const { tag } = releasePolicy(version);
if (value('--tag') !== undefined && value('--tag') !== tag)
  throw new Error('release-channel-tag-mismatch');
const packageRoot = resolve(output, 'npm', 'packages');
const carrierPath = resolve(output, 'npm', `forgeax-engine-sdk-${version}.tgz`);
const buildResult = JSON.parse(await readFile(resolve(output, 'sdk-build-result.json'), 'utf8'));
if (buildResult.ok !== true || buildResult.sdkVersion !== version) {
  throw new Error('npm-sdk-build-result-mismatch');
}
const candidate =
  candidatePath === undefined
    ? undefined
    : await validateCandidate({
        candidateRoot: output,
        expectedVersion: version,
        expectedEngineCommit: buildResult.engineCommit,
        withoutArchive: args.includes('--without-archive'),
      });

// A mirrored channel tag moves only after its public source qualified.
if (!checkOnly && stage !== 'publish' && releasePolicy(version).mirror !== null) {
  const proofPath = value('--preflight-proof');
  if (!candidate || !proofPath) throw new Error('mirror-preflight-proof-required');
  const { repositoryProducerDigest } = await import('./export-repository.mjs');
  assertMirrorPreflight(JSON.parse(await readFile(proofPath, 'utf8')), {
    candidateSha256: createHash('sha256')
      .update(await readFile(resolve(output, 'sdk-candidate.json')))
      .digest('hex'),
    source: buildResult.engineCommit,
    version,
    producerSha256: await repositoryProducerDigest(),
  });
}

if (!checkOnly && stage !== 'promote') {
  await execFileAsync(
    process.execPath,
    ['scripts/forgeax/release-policy.mjs', version, buildResult.engineCommit],
    { cwd: root },
  );
}

async function archive(path) {
  const { stdout } = await execFileAsync('tar', ['-xOf', path, 'package/package.json'], {
    maxBuffer: 4 * 1024 * 1024,
  });
  const bytes = await readFile(path);
  return {
    path,
    archiveBytes: bytes.byteLength,
    manifest: JSON.parse(stdout),
    integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    shasum: createHash('sha1').update(bytes).digest('hex'),
  };
}

const packageArchives = await Promise.all(
  (await readdir(packageRoot))
    .filter((name) => name.endsWith('.tgz'))
    .sort()
    .map((name) => archive(resolve(packageRoot, name))),
);
const carrier = await archive(carrierPath);
const { stdout: carrierManifestText } = await execFileAsync(
  'tar',
  ['-xOf', carrierPath, 'package/sdk/sdk-manifest.json'],
  { maxBuffer: 64 * 1024 * 1024 },
);
const carrierSdkManifest = JSON.parse(carrierManifestText);
if (
  carrierSdkManifest.sdkVersion !== version ||
  carrierSdkManifest.engineCommit !== buildResult.engineCommit
) {
  throw new Error('npm-sdk-carrier-identity-mismatch');
}
if (
  !Array.isArray(carrierSdkManifest.artifacts) ||
  carrierSdkManifest.artifacts.some(({ path }) =>
    SDK_ZIP_ONLY_PATHS.some((prefix) => path.startsWith(`${prefix}/`)),
  )
) {
  throw new Error('npm-sdk-carrier-zip-only-manifest');
}
const { stdout: carrierEntries } = await execFileAsync('tar', ['-tzf', carrierPath], {
  maxBuffer: 64 * 1024 * 1024,
});
if (
  carrierEntries
    .split('\n')
    .some((entry) =>
      SDK_ZIP_ONLY_PATHS.some((prefix) => entry.startsWith(`package/sdk/${prefix}/`)),
    )
) {
  throw new Error('npm-sdk-carrier-zip-only-present');
}
if (!carrierEntries.split('\n').some((entry) => entry === 'package/README.md')) {
  throw new Error('npm-sdk-carrier-readme-missing');
}
const names = new Set(packageArchives.map(({ manifest }) => manifest.name));
if ([...names].some((name) => isBundledEngineMemberName(name) || name === '@forgeax/engine-sdk'))
  throw new Error('release-focused-package-forbidden');
if (!names.has('@forgeax/engine')) throw new Error('npm-umbrella-package-missing');
if (names.size !== 1) throw new Error('npm-publication-roster-invalid');
if (carrier.manifest.name !== '@forgeax/engine-sdk') throw new Error('npm-sdk-carrier-name');
for (const item of [...packageArchives, carrier]) {
  if (item.manifest.version !== version) {
    throw new Error(`npm-package-version-mismatch: ${item.manifest.name}`);
  }
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, range] of Object.entries(item.manifest[section] ?? {})) {
      if (name === '@forgeax/view') throw new Error('npm-standalone-view-dependency-forbidden');
      if (
        (name === '@forgeax/engine' ||
          name === '@forgeax/engine-sdk' ||
          isBundledEngineMemberName(name)) &&
        range !== version
      ) {
        throw new Error(
          `npm-internal-dependency-version-mismatch: ${item.manifest.name} -> ${name}`,
        );
      }
    }
  }
}
const umbrella = packageArchives.find(({ manifest }) => manifest.name === '@forgeax/engine');
if (umbrella.archiveBytes > MAX_ENGINE_NPM_ARCHIVE_BYTES) {
  throw new Error(
    `npm-engine-package-budget-exceeded: ${umbrella.archiveBytes} > ${MAX_ENGINE_NPM_ARCHIVE_BYTES}`,
  );
}
const bundled = umbrella.manifest.bundledDependencies;
const exactRegistryVersion = /^(npm:(@[^/@]+\/)?[^/@]+@)?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
if (
  !Array.isArray(bundled) ||
  bundled.length === 0 ||
  Object.keys(umbrella.manifest.dependencies ?? {}).some(
    (name) => isBundledEngineMemberName(name) && !bundled.includes(name),
  )
) {
  throw new Error('npm-engine-complete-bundle-required');
}
for (const section of ['dependencies', 'optionalDependencies']) {
  for (const [name, range] of Object.entries(umbrella.manifest[section] ?? {})) {
    if (!bundled.includes(name) && !exactRegistryVersion.test(range)) {
      throw new Error(`npm-engine-registry-dependency-not-exact: ${name}@${range}`);
    }
  }
}
const { stdout: engineEntries } = await execFileAsync('tar', ['-tzf', umbrella.path], {
  maxBuffer: 64 * 1024 * 1024,
});
const entries = new Set(engineEntries.split('\n'));
for (const name of bundled) {
  if (!entries.has(`package/node_modules/${name}/package.json`))
    throw new Error(`npm-engine-bundled-package-missing: ${name}`);
}

const ordered = [umbrella, carrier];
if (
  JSON.stringify(ordered.map(({ manifest }) => manifest.name)) !==
  JSON.stringify(SDK_NPM_PACKAGE_NAMES)
)
  throw new Error('npm-publication-roster-invalid');

if (candidate !== undefined) {
  const relativePath = (path) => relative(output, path).split(sep).join('/');
  const actualOrder = ordered.map(({ path }) => relativePath(path));
  const expectedOrder = candidate.npmPackages.map(({ path }) => path);
  if (JSON.stringify(actualOrder) !== JSON.stringify(expectedOrder)) {
    throw new Error('npm-candidate-package-order-mismatch');
  }
}

function npmTarballUrl(name, packageVersion) {
  const packageName = name.slice(name.indexOf('/') + 1);
  return `https://registry.npmjs.org/${name}/-/${packageName}-${packageVersion}.tgz`;
}

async function waitForDev(project, packageManager, env) {
  let endpoint;
  let failure;
  let devUrl;
  try {
    const { stdout } = await execFileAsync('corepack', [packageManager, 'run', 'dev', '--json'], {
      cwd: project,
      env,
      maxBuffer: 64 * 1024 * 1024,
    });
    const envelope = JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? '{}');
    const value = envelope.value?.value ?? envelope.value;
    if (
      envelope.ok !== true ||
      envelope.command !== 'dev start' ||
      typeof value?.endpoint !== 'string'
    ) {
      throw new Error(`npm-carrier-dev-start: ${stdout}`);
    }
    endpoint = value.endpoint;
    const response = await fetch(`${endpoint}/status`);
    assert(response.ok, `npm-carrier-dev-status-${response.status}`);
    const status = await response.json();
    const url = status?.value?.url;
    assert(
      status?.value?.phase === 'ready' && typeof url === 'string',
      'npm-carrier-dev-not-ready',
    );
    const page = await fetch(url);
    assert(page.ok, `npm-carrier-dev-http-${page.status}`);
    devUrl = url;
  } catch (cause) {
    failure = cause;
  }
  try {
    // A failed start can still own a live daemon. Read its discovery record
    // before any temporary-project cleanup, including when execFile rejects.
    if (endpoint === undefined) {
      try {
        const session = JSON.parse(
          await readFile(resolve(project, '.forgeax/dev-session.json'), 'utf8'),
        );
        endpoint = session.endpoint;
      } catch (cause) {
        if (cause?.code !== 'ENOENT') throw cause;
      }
    }
    if (endpoint !== undefined) {
      const stopped = await fetch(`${endpoint}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert(stopped.ok, `npm-carrier-dev-stop-${stopped.status}`);
    }
  } catch (cleanup) {
    failure =
      failure === undefined
        ? cleanup
        : new AggregateError([failure, cleanup], 'npm-carrier-dev-cleanup');
  }
  if (failure !== undefined) throw failure;
  return devUrl;
}

async function verifyGamePackage(project, packageManager, env, output) {
  const packageResult = await execFileAsync(
    'corepack',
    [packageManager, 'exec', 'forgeax', 'project', 'package', '--output', output, '--json'],
    { cwd: project, env, maxBuffer: 128 * 1024 * 1024 },
  );
  const entries = (await execFileAsync('unzip', ['-Z1', output])).stdout
    .split(/\r?\n/)
    .filter((entry) => entry.length > 0);
  const documents = ['README.md', 'docs/feedback.md'];
  for (const document of documents) {
    if (!entries.includes(document)) throw new Error(`npm-game-package-document: ${document}`);
    const source = await readFile(resolve(project, document), 'utf8');
    const archived = await execFileAsync('unzip', ['-p', output, document], {
      maxBuffer: 16 * 1024 * 1024,
    });
    if (archived.stdout !== source) throw new Error(`npm-game-package-document-drift: ${document}`);
  }
  const envelope = JSON.parse(packageResult.stdout.trim().split(/\r?\n/).at(-1) ?? '{}');
  if (JSON.stringify(envelope.value?.documents) !== JSON.stringify(documents))
    throw new Error('npm-game-package-document-report');
  return { output, documents };
}

async function verifyCarrierConsumer(publicRegistry) {
  let passed = false;
  const archives = new Map([...packageArchives, carrier].map((item) => [item.manifest.name, item]));
  const registry = createServer(async (request, response) => {
    try {
      const url = request.url ?? '/';
      if (url.startsWith('/tarballs/') || url.includes('/-/')) {
        const item = [...archives.values()].find(
          (candidate) =>
            basename(candidate.path) === basename(url) ||
            url === new URL(npmTarballUrl(candidate.manifest.name, version)).pathname,
        );
        if (item === undefined && url.startsWith('/tarballs/')) {
          response.writeHead(404).end();
          return;
        }
        if (item !== undefined) {
          response.writeHead(200, { 'content-type': 'application/octet-stream' });
          streamFile(item.path, response);
          return;
        }
      }
      const name = decodeURIComponent(url.slice(1).split('?', 1)[0]);
      if (name === '@forgeax/view' || name.startsWith('@forgeax/view/')) {
        response.writeHead(404).end();
        return;
      }
      const item = archives.get(name);
      if (item !== undefined) {
        const address = registry.address();
        const port = typeof address === 'object' && address !== null ? address.port : 0;
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            name,
            'dist-tags': { latest: version },
            versions: {
              [version]: {
                ...item.manifest,
                dist: {
                  tarball: `http://127.0.0.1:${port}/tarballs/${basename(item.path)}`,
                  integrity: item.integrity,
                  shasum: item.shasum,
                },
              },
            },
          }),
        );
        return;
      }
      const upstream = await fetchWithRetry(`https://registry.npmjs.org${url}`, {
        headers: { accept: request.headers.accept ?? 'application/json' },
      });
      const headers = Object.fromEntries(
        [...upstream.headers.entries()].filter(
          ([header]) =>
            header !== 'content-encoding' &&
            header !== 'content-length' &&
            header !== 'transfer-encoding',
        ),
      );
      const body = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(upstream.status, headers);
      response.end(body);
    } catch (cause) {
      response.writeHead(502).end(cause instanceof Error ? cause.message : String(cause));
    }
  });
  await once(registry.listen(0, '127.0.0.1'), 'listening');
  const address = registry.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const registryUrl = publicRegistry ?? `http://127.0.0.1:${port}/`;
  const temporaryRoot = await mkdtemp(resolve(tmpdir(), 'forgeax-npm-carrier-'));
  const sdkRoot = resolve(temporaryRoot, 'sdk');
  const packageManager = JSON.parse(
    await readFile(resolve(root, 'package.json'), 'utf8'),
  ).packageManager;
  const env = {
    ...process.env,
    CI: 'true',
    FORGEAX_DISABLE_UPDATE_CHECK: '1',
    pnpm_config_registry: registryUrl,
    npm_config_registry: registryUrl,
    NPM_CONFIG_REGISTRY: registryUrl,
    npm_config_cache: resolve(temporaryRoot, 'npm-cache'),
    pnpm_config_cache_dir: resolve(temporaryRoot, 'pnpm-cache'),
    pnpm_config_store_dir: resolve(temporaryRoot, 'pnpm-store'),
    XDG_CACHE_HOME: resolve(temporaryRoot, 'cache'),
  };
  const templates = [];
  try {
    await execFileAsync(
      'corepack',
      [
        packageManager,
        'dlx',
        `@forgeax/engine@${version}`,
        'sdk',
        'install',
        sdkRoot,
        '--version',
        version,
        '--json',
      ],
      { cwd: temporaryRoot, env, maxBuffer: 64 * 1024 * 1024 },
    );
    await verifySdkSource(
      sdkRoot,
      JSON.parse(await readFile(resolve(sdkRoot, 'sdk-manifest.json'), 'utf8')),
    );
    for (const { id: template } of SDK_TEMPLATES) {
      const lockfilePath = resolve(sdkRoot, 'templates', template, 'pnpm-lock.yaml');
      let lockfile = await readFile(lockfilePath, 'utf8');
      for (const item of publicRegistry === undefined ? packageArchives : []) {
        lockfile = lockfile.replaceAll(
          npmTarballUrl(item.manifest.name, version),
          `${registryUrl}tarballs/${basename(item.path)}`,
        );
      }
      await writeFile(lockfilePath, lockfile);
    }
    await execFileAsync(
      'node',
      [resolve(sdkRoot, 'bin', 'forgeax.mjs'), 'project', 'init', '--json'],
      {
        cwd: sdkRoot,
        env,
        maxBuffer: 128 * 1024 * 1024,
      },
    );
    for (const { id: template } of SDK_TEMPLATES) {
      const project = resolve(temporaryRoot, template);
      await execFileAsync(
        'node',
        [
          resolve(sdkRoot, 'bin', 'forgeax.mjs'),
          'project',
          'new',
          project,
          '--template',
          template,
          '--json',
        ],
        { cwd: sdkRoot, env, maxBuffer: 128 * 1024 * 1024 },
      );
      for (const script of ['doctor', 'test', 'build']) {
        await execFileAsync('corepack', [packageManager, 'run', script, '--json'], {
          cwd: project,
          env,
          maxBuffer: 128 * 1024 * 1024,
        });
      }
      await execFileAsync('corepack', [packageManager, 'run', 'typecheck', '--pretty', 'false'], {
        cwd: project,
        env,
        maxBuffer: 128 * 1024 * 1024,
      });
      const packageEvidence = await verifyGamePackage(
        project,
        packageManager,
        env,
        resolve(temporaryRoot, `${template}-game-web.zip`),
      );
      const devUrl = await waitForDev(project, packageManager, env);
      templates.push({
        id: template,
        commands: [
          'project new',
          'project check',
          'project test',
          'typecheck',
          'project build',
          'project package',
          'dev start',
        ],
        package: packageEvidence,
        devUrl,
      });
    }
    passed = true;
    return { commands: ['sdk install', 'project init'], templates };
  } finally {
    if (passed)
      await rm(temporaryRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else process.stderr.write(`npm carrier failure evidence: ${temporaryRoot}\n`);
    await new Promise((accept, reject) =>
      registry.close((error) => (error === undefined ? accept() : reject(error))),
    );
  }
}

async function readDistTags(item) {
  const response = await fetchWithRetry(
    `https://registry.npmjs.org/-/package/${encodeURIComponent(item.manifest.name)}/dist-tags`,
    { headers: { accept: 'application/json', 'cache-control': 'no-cache' } },
  );
  if (!response.ok) throw new Error(`npm-dist-tags-probe-failed: ${item.manifest.name}`);
  const tags = await response.json();
  return tags;
}

async function ensureDistTag(item, requestedTag) {
  const tags = await readDistTags(item);
  if (tags[requestedTag] === version) return 'verified';
  assertChannelAdvance(version, tags[requestedTag]);
  await execFileAsync(
    'npm',
    ['dist-tag', 'add', `${item.manifest.name}@${version}`, requestedTag],
    {
      env: { ...process.env },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return 'updated';
}

const carrierConsumer =
  candidate === undefined
    ? await verifyCarrierConsumer()
    : { status: 'skipped', reason: 'sealed-candidate', candidateId: candidate.candidateId };
async function publishItem(item, publishTag = 'candidate') {
  if (checkOnly) {
    return { name: item.manifest.name, version, integrity: item.integrity, status: 'checked' };
  }
  const startedAt = Date.now();
  const registryUrl = `https://registry.npmjs.org/${encodeURIComponent(item.manifest.name)}/${encodeURIComponent(version)}`;
  const current = await fetchWithRetry(registryUrl, {
    headers: { accept: 'application/json' },
  });
  let entry;
  if (current.ok) {
    const metadata = await current.json();
    if (metadata.dist?.integrity !== item.integrity) {
      throw new Error(`npm-version-already-published-with-different-bytes: ${item.manifest.name}`);
    }
    entry = {
      name: item.manifest.name,
      version,
      integrity: item.integrity,
      status: 'existing',
    };
  } else {
    if (current.status !== 404) throw new Error(`npm-registry-probe-failed: ${item.manifest.name}`);
    let status = 'submitted';
    try {
      await execFileAsync(
        'npm',
        ['publish', item.path, '--access', 'public', '--tag', publishTag],
        {
          env: { ...process.env },
          maxBuffer: 16 * 1024 * 1024,
        },
      );
    } catch (cause) {
      // A staged version occupies its identity; wait for its immutable bytes,
      // never allocate another version as a registry-transport retry.
      if (!/previously staged/i.test(String(cause.stderr ?? cause.message))) throw cause;
      status = 'staged';
    }
    entry = { name: item.manifest.name, version, integrity: item.integrity, status };
  }
  process.stderr.write(
    `npm ${entry.status} ${item.manifest.name}@${version} in ${Date.now() - startedAt}ms\n`,
  );
  return entry;
}

const publicationItem = (item) => ({
  name: item.manifest.name,
  version,
  integrity: item.integrity,
});
let promotion;
if (checkOnly) {
  promotion = { reports: await Promise.all(ordered.map((item) => publishItem(item))), tag };
} else {
  // Reject a stale identity for every product before the first registry write.
  await Promise.all(
    ordered.map(async (item) => {
      const tags = await readDistTags(item);
      assertChannelAdvance(version, tags[tag]);
      assertRcAboveStable(version, tags.latest);
    }),
  );
  const operations = {
    version,
    items: ordered.map(publicationItem),
    upload: (item, publishTag) =>
      sdkStage(`npm.upload.${item.name}`, () =>
        publishItem(
          ordered.find(({ manifest }) => manifest.name === item.name),
          publishTag,
        ),
      ),
    wait: (items, requestedTag) =>
      sdkStage(`npm.visibility.${requestedTag ?? 'bytes'}`, () =>
        waitForNpmPublications(items, {
          tag: requestedTag,
          onProgress: (event) =>
            process.stderr.write(`[npm visibility] ${JSON.stringify(event)}\n`),
        }),
      ),
    verifyConsumer: () =>
      sdkStage('npm.public-consumer', () => verifyCarrierConsumer('https://registry.npmjs.org/')),
    setTag: (item, requestedTag) =>
      sdkStage(`npm.tag.${item.name}.${requestedTag}`, () =>
        ensureDistTag(
          ordered.find(({ manifest }) => manifest.name === item.name),
          requestedTag,
        ),
      ),
  };
  promotion = {
    stage,
    ...(stage === 'promote' ? {} : await publishRelease(operations)),
    ...(stage === 'publish' ? { tag } : await promoteRelease(operations)),
  };
}
process.stdout.write(
  `${JSON.stringify({ ok: true, version, tag, packageCount: packageArchives.length, carrier: basename(carrierPath), carrierConsumer, promotion })}\n`,
);
