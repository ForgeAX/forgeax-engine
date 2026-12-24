import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseAllDocuments, parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  consumerFeatureDocFilename,
  filterFeatureTreeByAudience,
  flattenFeatureTree,
  loadFeatureTree,
  renderFeatureTreeMarkdown,
} from '../lib/feature-tree.mjs';
import { writeApiReference } from './engine-api-index.mjs';
import { packEngineAuthoring } from './engine-authoring-package.mjs';
import { bundleEngineArchive } from './engine-bundle.mjs';
import {
  assertNoRetiredPackageFiles,
  CONSUMER_EXCLUDED_SKILLS,
  consumerSkillLinks,
  ENGINE_SOURCE_WASM,
  ENGINE_TEMPLATES,
  engineBuildEnvironment,
  engineStage,
  fetchWithRetry,
  filesUnder,
  filterConsumerCapabilities,
  isBundledEngineMemberName,
  localEngineDiscoveryLinks,
  normalizeLicenseReport,
  normalizePackageArchive,
  prepareWasmPackageForPack,
  sha256,
  stable,
  streamFile,
} from './engine-package-lib.mjs';
import {
  ENGINE_BUILD_CACHE_SEED,
  seedTemplateBuildCache,
  stageEngineBuildCache,
} from './engine-template-cache.mjs';
import {
  pinViewRegistryDependencies,
  stageViewConsumerSkills,
  stageViewToolPackage,
} from './engine-view.mjs';

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);

function value(name) {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

function selectTemplates(rawValue) {
  if (rawValue === undefined) return ENGINE_TEMPLATES;
  const requested = rawValue
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (requested.length === 0) throw new Error('engine-templates-empty: specify one or more ids');
  const byId = new Map(ENGINE_TEMPLATES.map((entry) => [entry.id, entry]));
  const selected = [];
  const seen = new Set();
  for (const id of requested) {
    const entry = byId.get(id);
    if (entry === undefined)
      throw new Error(
        `engine-template-unknown: ${id} (available: ${ENGINE_TEMPLATES.map((item) => item.id).join(', ')})`,
      );
    if (!seen.has(id)) {
      seen.add(id);
      selected.push(entry);
    }
  }
  return selected;
}

async function mapConcurrent(items, limit, worker) {
  const concurrency = Math.max(1, Math.min(limit, items.length));
  const results = new Array(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(items[index], index);
      }
    }),
  );
  return results;
}

function processInvocation(file, commandArgs) {
  if (process.platform !== 'win32' || (file !== 'corepack' && file !== 'pnpm')) {
    return { file, args: commandArgs };
  }
  const corepackCli = resolve(dirname(process.execPath), 'node_modules/corepack/dist/corepack.js');
  return {
    file: process.execPath,
    args: [corepackCli, ...(file === 'pnpm' ? ['pnpm'] : []), ...commandArgs],
  };
}

async function run(file, commandArgs, options = {}) {
  const { env, streamOutput = false, ...rest } = options;
  const invocation = processInvocation(file, commandArgs);
  return engineStage([file, ...commandArgs].join(' ').slice(0, 240), () => {
    const pending = execFileAsync(invocation.file, invocation.args, {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
      ...rest,
      env: { ...process.env, CI: process.env.CI ?? 'true', ...env },
    });
    if (streamOutput) {
      pending.child.stdout?.on('data', (chunk) => process.stderr.write(chunk));
      pending.child.stderr?.on('data', (chunk) => process.stderr.write(chunk));
    }
    return pending;
  });
}

async function git(commandArgs) {
  return (await run('git', commandArgs)).stdout.trim();
}

async function useEngineTemplateRegistryPolicy(template) {
  const policy = resolve(template, 'pnpm-workspace.yaml');
  const workspace = parseYaml(await readFile(policy, 'utf8'));
  delete workspace.supportedArchitectures;
  await writeFile(policy, stringifyYaml(workspace));
}

const engineGuideRoot = resolve(root, 'scripts/forgeax/engine-view-guides');
const rootPackage = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const devkitPackage = JSON.parse(
  await readFile(resolve(root, 'packages/devkit/package.json'), 'utf8'),
);
const vitestVersion = devkitPackage.peerDependencies?.vitest ?? devkitPackage.dependencies?.vitest;
if (typeof vitestVersion !== 'string') throw new Error('engine-vitest-version-missing');
async function rewriteStagedSkillLinks(rootDir, stageDir, skillIds) {
  const members = new Map();
  const member = (directory) => {
    if (!members.has(directory)) {
      let found;
      try {
        const manifest = JSON.parse(
          readFileSync(resolve(rootDir, 'packages', directory, 'package.json'), 'utf8'),
        );
        if (manifest.name === '@forgeax/engine' || isBundledEngineMemberName(manifest.name))
          found = {
            name: manifest.name,
            files: manifest.files ?? [],
            has: (path) => existsSync(resolve(rootDir, 'packages', directory, path)),
          };
      } catch {
        // Not a workspace member: the link has no shipped target.
      }
      members.set(directory, found);
    }
    return members.get(directory);
  };
  for (const id of skillIds) {
    for (const name of await readdir(resolve(stageDir, 'skills', id), { recursive: true })) {
      if (!name.endsWith('.md')) continue;
      const path = resolve(stageDir, 'skills', id, name);
      const file = `skills/${id}/${name.split(sep).join('/')}`;
      const text = await readFile(path, 'utf8');
      const linked = consumerSkillLinks(text, file, member, (target) =>
        existsSync(resolve(stageDir, target)),
      );
      if (linked !== text) await writeFile(path, linked);
    }
  }
}

const packageManager = rootPackage.packageManager;
const packageManagerMatch = /^pnpm@(\d+)\.(\d+)\.(\d+)$/.exec(
  typeof packageManager === 'string' ? packageManager : '',
);
if (packageManagerMatch === null) throw new Error('engine-package-manager-invalid');
const pnpmVersion = packageManagerMatch.slice(1).join('.');
const version = value('--version') ?? `0.0.0-dev.${await git(['rev-parse', '--short=12', 'HEAD'])}`;
const outputRoot = resolve(root, value('--output') ?? 'artifacts/engine');
const selectedTemplates = selectTemplates(value('--templates'));
const skipBuild = args.includes('--skip-build');
const stagingRoot = await mkdtemp(resolve(tmpdir(), 'forgeax-engine-package-'));
const stage = resolve(stagingRoot, 'authoring');
const pnpmMetadataCache = resolve(stagingRoot, '.pnpm-metadata-cache');
const packageArchives = resolve(stagingRoot, 'packages');
const canonicalKitPackageRoot = resolve(root, 'packages/devkit/assets/canonical-kit');
const canonicalKitRoot = resolve(stagingRoot, '.canonical-kit');

try {
  const status = await git(['status', '--porcelain']);
  if (status !== '' && !args.includes('--allow-dirty')) {
    throw new Error(
      `engine-dirty-checkout: commit or stash all changes before packing the Engine\n${status}`,
    );
  }
  const viewRoot = resolve(root, 'tools/view');
  await readFile(resolve(viewRoot, 'LICENSE')).catch((cause) => {
    throw new Error('engine-view-license-missing: View owner must authorize public distribution', {
      cause,
    });
  });
  const viewCommit = await git(['rev-parse', 'HEAD:tools/view']);
  const actualViewCommit = (
    await run('git', ['rev-parse', 'HEAD'], { cwd: viewRoot })
  ).stdout.trim();
  if (
    actualViewCommit !== viewCommit ||
    (await run('git', ['status', '--porcelain'], { cwd: viewRoot })).stdout.trim()
  )
    throw new Error('engine-view-source-mismatch');

  for (const entry of ENGINE_SOURCE_WASM.filter((item) => item.postinstallScripts?.length !== 0))
    for (const file of entry.files) {
      await readFile(resolve(root, entry.root, file)).catch((cause) => {
        throw new Error(`engine-source-wasm-path: ${entry.package}/${file}`, { cause });
      });
    }

  await run(process.execPath, ['packages/codec/scripts/verify-transcoder.mjs']);
  await run('node', ['scripts/forgeax/check-engine-skills.mjs']);
  const licenseReport = stable(
    normalizeLicenseReport(
      JSON.parse(
        (await run('corepack', [packageManager, 'licenses', 'list', '--json', '--no-optional']))
          .stdout,
      ),
      root,
    ),
  );
  const engineCommit = await git(['rev-parse', 'HEAD']);

  await mkdir(resolve(stage, 'templates'), { recursive: true });
  await mkdir(resolve(stage, 'skills'), { recursive: true });
  await mkdir(resolve(stage, 'licenses'), { recursive: true });
  await mkdir(packageArchives, { recursive: true });

  const publicPackages = [];
  for (const entry of await readdir(resolve(root, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packagePath = resolve(root, 'packages', entry.name, 'package.json');
    try {
      await readFile(packagePath);
    } catch {
      continue;
    }
    const manifest = JSON.parse(await readFile(packagePath, 'utf8'));
    if (
      manifest.private === true ||
      typeof manifest.name !== 'string' ||
      (manifest.name !== '@forgeax/engine' && !isBundledEngineMemberName(manifest.name))
    )
      continue;
    publicPackages.push({
      name: manifest.name,
      version,
      directory: entry.name,
      role: 'runtime',
      root: dirname(packagePath),
    });
  }

  if (skipBuild) {
    const missingDist = [];
    for (const entry of publicPackages) {
      const distDir = resolve(entry.root, 'dist');
      if (!existsSync(distDir) || (await readdir(distDir)).length === 0)
        missingDist.push(entry.name);
    }
    if (missingDist.length > 0) {
      throw new Error(
        `engine-skip-build-missing-dist: run pnpm build:engine before --skip-build (${missingDist.join(', ')})`,
      );
    }
    if (!existsSync(resolve(viewRoot, 'dist/native-build.json'))) {
      throw new Error(
        'engine-skip-build-missing-view-dist: run pnpm build:tools before --skip-build',
      );
    }
    await run(process.execPath, ['packages/modeling-kernel/scripts/ensure-dist-wasm.mjs']);
    await run(process.execPath, ['packages/render-wasm/scripts/verify-current.mjs']);
    await run(process.execPath, ['packages/physics-rapier3d/scripts/build-wasm.mjs', '--verify']);
    await run('node', ['packages/devkit/scripts/build-canonical-kit.mjs'], {
      env: {
        ...process.env,
        FORGEAX_SDK_BUILD: '1',
        FORGEAX_CANONICAL_KIT_OUTPUT: canonicalKitRoot,
      },
    });
  } else {
    // Preserve verified modeling-kernel WASM in pkg/ before cleaning dist/ so clean builds
    // do not cold-recompile unchanged Rust WASM.
    await run(process.execPath, [
      'packages/modeling-kernel/scripts/ensure-dist-wasm.mjs',
      '--preserve-pkg',
    ]);
    await run('node', ['scripts/clean-build-outputs.mjs']);
    await run('pnpm', ['build:engine'], {
      streamOutput: true,
      env: {
        ...engineBuildEnvironment(),
        FORGEAX_SDK_BUILD: '0',
        FORGEAX_CANONICAL_KIT_OUTPUT: canonicalKitRoot,
      },
    });
    await run(process.execPath, ['packages/modeling-kernel/scripts/ensure-dist-wasm.mjs']);
    await run(process.execPath, ['packages/render-wasm/scripts/verify-current.mjs']);
    await run('node', [
      'scripts/ci/run-vitest-projects.mjs',
      'run',
      '--project',
      '@forgeax/engine-fbx',
      'packages/fbx/src/__tests__/animation-fidelity.integration.test.ts',
      '--maxWorkers=1',
    ]);
    await run('node', ['packages/devkit/scripts/build-canonical-kit.mjs'], {
      env: {
        ...process.env,
        FORGEAX_SDK_BUILD: '1',
        FORGEAX_CANONICAL_KIT_OUTPUT: canonicalKitRoot,
      },
    });
    await run('pnpm', ['build:tools']);
  }

  publicPackages.push({
    name: '@forgeax/view',
    version,
    directory: 'view',
    root: viewRoot,
    role: 'tool',
  });
  publicPackages.sort((a, b) => a.name.localeCompare(b.name));

  const wasmPackageConfig = new Map(
    ENGINE_SOURCE_WASM.map(
      ({ package: packageName, root: entryRoot, files, postinstallScripts }) => {
        const packageSubdir = entryRoot.split('/').slice(2).join('/');
        return [
          packageName,
          {
            postinstallScripts: postinstallScripts ?? ['scripts/ensure-wasm.mjs'],
            wasmFiles: files.map((file) => `${packageSubdir}/${file}`),
          },
        ];
      },
    ),
  );

  await Promise.all(
    publicPackages.map((entry) => rm(resolve(entry.root, 'pkg', '.gitignore'), { force: true })),
  );

  const canonicalKitBackupRoot = await mkdtemp(resolve(tmpdir(), 'forgeax-engine-canonical-kit-'));
  const canonicalKitBackup = resolve(canonicalKitBackupRoot, 'canonical-kit');
  await cp(canonicalKitPackageRoot, canonicalKitBackup, { recursive: true });
  try {
    await rm(canonicalKitPackageRoot, { recursive: true, force: true });
    await cp(canonicalKitRoot, canonicalKitPackageRoot, { recursive: true });
    const ordinaryPackages = publicPackages.filter(
      (entry) => entry.role === 'runtime' && !wasmPackageConfig.has(entry.name),
    );
    const packConcurrency = Math.min(4, Math.max(1, availableParallelism()));
    await run('pnpm', [
      '--recursive',
      `--workspace-concurrency=${packConcurrency}`,
      ...ordinaryPackages.flatMap((entry) => ['--filter', entry.name]),
      'pack',
      '--pack-destination',
      packageArchives,
    ]);
    for (const entry of publicPackages) {
      const wasm = wasmPackageConfig.get(entry.name);
      if (wasm === undefined) continue;
      const staged = await prepareWasmPackageForPack({
        packageRoot: entry.root,
        helperSource: resolve(root, 'scripts/lib/ensure-wasm-lib.mjs'),
        releaseVersion: version,
        ...wasm,
      });
      try {
        await run('pnpm', ['pack', '--pack-destination', packageArchives], {
          cwd: staged.packageRoot,
        });
      } finally {
        await rm(staged.root, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(canonicalKitPackageRoot, { recursive: true, force: true });
    await cp(canonicalKitBackup, canonicalKitPackageRoot, { recursive: true });
    await rm(canonicalKitBackupRoot, { recursive: true, force: true });
  }

  await stageViewToolPackage(viewRoot, resolve(stage, 'tools/view'), version, engineGuideRoot);
  await pinViewRegistryDependencies(viewRoot, resolve(stage, 'tools/view'));

  const rawArchives = (await filesUnder(packageArchives)).filter((entry) => entry.endsWith('.tgz'));
  const archiveConcurrency = Math.min(8, Math.max(2, availableParallelism()));
  const normalizedEntries = await mapConcurrent(rawArchives, archiveConcurrency, async (path) => {
    const { stdout } = await run('tar', ['-xOf', path, 'package/package.json']);
    const manifest = JSON.parse(stdout);
    const { stdout: archiveList } = await run('tar', ['-tzf', path]);
    assertNoRetiredPackageFiles(manifest.name, archiveList.trim().split('\n'));
    await engineStage(`normalize package ${manifest.name}`, () =>
      normalizePackageArchive(path, execFileAsync, { releaseVersion: version }),
    );
    const releaseName = `${manifest.name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
    const releasePath = resolve(packageArchives, releaseName);
    await rename(path, releasePath);
    const bytes = await readFile(releasePath);
    return [
      manifest.name,
      {
        path: releasePath,
        name: manifest.name,
        version,
        integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
        shasum: createHash('sha1').update(bytes).digest('hex'),
      },
    ];
  });
  const tarballs = new Map(normalizedEntries.sort(([a], [b]) => a.localeCompare(b)));

  await engineStage('bundle complete npm Engine', () =>
    bundleEngineArchive({
      engineArchive: tarballs.get('@forgeax/engine').path,
      members: publicPackages
        .filter((entry) => isBundledEngineMemberName(entry.name))
        .map((entry) => ({ ...entry, archive: tarballs.get(entry.name).path })),
      version,
    }),
  );
  for (const [name, item] of tarballs) {
    if (isBundledEngineMemberName(name)) {
      await rm(item.path);
      tarballs.delete(name);
    }
  }
  const engineTarball = tarballs.get('@forgeax/engine');
  const engineBytes = await readFile(engineTarball.path);
  engineTarball.integrity = `sha512-${createHash('sha512').update(engineBytes).digest('base64')}`;
  engineTarball.shasum = createHash('sha1').update(engineBytes).digest('hex');

  const registry = createServer(async (request, response) => {
    const url = request.url ?? '/';
    if (decodeURIComponent(url.split('?', 1)[0]).startsWith('/@forgeax/view')) {
      response.writeHead(404).end();
      return;
    }
    if (url.startsWith('/tarballs/')) {
      const item = [...tarballs.values()].find((entry) => basename(entry.path) === basename(url));
      if (item === undefined) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      streamFile(item.path, response);
      return;
    }
    const name = decodeURIComponent(url.slice(1));
    const item = tarballs.get(name);
    if (item !== undefined) {
      const address = registry.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const body = JSON.stringify({
        name,
        'dist-tags': { latest: item.version },
        versions: {
          [item.version]: {
            ...JSON.parse((await run('tar', ['-xOf', item.path, 'package/package.json'])).stdout),
            dist: {
              tarball: `http://127.0.0.1:${port}/tarballs/${engineCommit}/${basename(item.path)}`,
              integrity: item.integrity,
              shasum: item.shasum,
            },
          },
        },
      });
      response.writeHead(200, { 'content-type': 'application/json' }).end(body);
      return;
    }
    try {
      const upstream = await fetchWithRetry(`https://registry.npmjs.org${url}`, {
        headers: { accept: request.headers.accept ?? 'application/json' },
      });
      const headers = Object.fromEntries(
        [...upstream.headers.entries()].filter(
          ([headerName]) =>
            headerName !== 'content-encoding' &&
            headerName !== 'content-length' &&
            headerName !== 'transfer-encoding',
        ),
      );
      const body = Buffer.from(await upstream.arrayBuffer());
      response.writeHead(upstream.status, headers);
      response.end(body);
    } catch (cause) {
      response.writeHead(502).end(cause instanceof Error ? cause.message : String(cause));
    }
  });
  const registryPort = 40_000 + (Number.parseInt(engineCommit.slice(0, 8), 16) % 20_000);
  await once(registry.listen(registryPort, '127.0.0.1'), 'listening');
  const address = registry.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  const dependencies = { '@forgeax/engine': version };
  try {
    for (const engineTemplate of selectedTemplates) {
      const sourceTemplate = resolve(root, engineTemplate.sourceRoot);
      const template = resolve(stage, engineTemplate.sourceRoot);
      await cp(sourceTemplate, template, {
        recursive: true,
        filter: (source) => {
          const path = relative(sourceTemplate, source).split(sep).join('/');
          return (
            path !== 'AGENTS.md' &&
            path !== 'AGENTS.zh-CN.md' &&
            path !== 'scripts/smoke-browser.mjs' &&
            path !== 'scripts/smoke-dawn.mjs' &&
            !/(^|\/)(node_modules|dist|\.forgeax)(\/|$)/.test(path)
          );
        },
      });
      for (const path of (await filesUnder(template)).filter((entry) =>
        /\.[cm]?[jt]sx?$/.test(entry),
      )) {
        const source = await readFile(path, 'utf8');
        const migrated = source.replace(
          /@forgeax\/engine-([a-z0-9-]+)/g,
          (_match, member) => `@forgeax/engine/${member}`,
        );
        if (migrated !== source) await writeFile(path, migrated);
      }
      for (const name of ['AGENTS.md', 'AGENTS.zh-CN.md'])
        await cp(resolve(root, 'templates', name), resolve(template, name));
      await cp(
        resolve(root, 'templates', 'pnpm-workspace.yaml'),
        resolve(template, 'pnpm-workspace.yaml'),
      );
      await useEngineTemplateRegistryPolicy(template);
      const sourceTemplateManifest = JSON.parse(
        await readFile(resolve(template, 'package.json'), 'utf8'),
      );
      const { metrics: _internalMetrics, ...consumerForgeax } =
        sourceTemplateManifest.forgeax ?? {};
      const templateManifest = {
        name: sourceTemplateManifest.name,
        version: sourceTemplateManifest.version,
        private: true,
        type: 'module',
        license: sourceTemplateManifest.license,
        packageManager,
        scripts: {
          dev: 'forgeax dev start',
          build: 'forgeax project build',
          package: 'forgeax project package',
          serve: 'forgeax project preview',
          preview: 'forgeax project preview',
          doctor: 'forgeax project check',
          test: 'forgeax project test',
          typecheck: 'pnpm exec tsc --noEmit',
        },
        ...(Object.keys(consumerForgeax).length > 0 ? { forgeax: consumerForgeax } : {}),
        dependencies,
        devDependencies: {
          '@types/node': '20.19.40',
          '@webgpu/types': '0.1.71',
          tsx: '4.23.1',
          typescript: '6.0.3',
          vitest: vitestVersion,
        },
      };
      await writeFile(
        resolve(template, 'package.json'),
        `${JSON.stringify(templateManifest, null, 2)}\n`,
      );
      await run(
        'corepack',
        [
          packageManager,
          'install',
          '--no-frozen-lockfile',
          '--child-concurrency=1',
          '--registry',
          `http://127.0.0.1:${port}`,
          '--store-dir',
          resolve(stagingRoot, 'store', 'pnpm'),
        ],
        {
          cwd: template,
          env: { ...process.env, XDG_CACHE_HOME: pnpmMetadataCache },
        },
      );
    }
  } finally {
    await new Promise((accept, reject) =>
      registry.close((error) => (error === undefined ? accept() : reject(error))),
    );
  }

  const seedBuildCache = await mkdtemp(resolve(tmpdir(), 'forgeax-engine-build-cache-'));
  try {
    const excludedEnginePacks = new Set(['019fb7ce-3700-7000-8000-000000000000']);
    const templateCacheDirs = await Promise.all(
      selectedTemplates.map(async (engineTemplate) => {
        const template = resolve(stage, engineTemplate.sourceRoot);
        const templateCache = resolve(seedBuildCache, engineTemplate.id);
        await mkdir(templateCache, { recursive: true });
        await seedTemplateBuildCache(template, () =>
          engineStage(`seed ${engineTemplate.id} template build cache`, () =>
            execFileAsync(
              process.execPath,
              [
                resolve(template, 'node_modules/@forgeax/engine/dist/bin/forgeax.mjs'),
                'project',
                'build',
                '--json',
              ],
              {
                cwd: template,
                maxBuffer: 64 * 1024 * 1024,
                env: {
                  ...process.env,
                  CI: 'true',
                  FORGEAX_DISABLE_UPDATE_CHECK: '1',
                  FORGEAX_BUILD_CACHE_DIR: templateCache,
                },
              },
            ),
          ),
        );
        await rm(resolve(template, 'node_modules'), { recursive: true, force: true });
        await rm(resolve(template, 'pnpm-lock.yaml'));
        return templateCache;
      }),
    );
    await stageEngineBuildCache(
      templateCacheDirs,
      resolve(stage, ENGINE_BUILD_CACHE_SEED),
      excludedEnginePacks,
    );
  } finally {
    await rm(seedBuildCache, { recursive: true, force: true });
  }
  await rm(pnpmMetadataCache, { recursive: true, force: true });

  const skillIds = (await readdir(resolve(root, 'skills'), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !CONSUMER_EXCLUDED_SKILLS.has(entry.name))
    .map((entry) => entry.name)
    .sort();
  for (const id of skillIds) {
    try {
      await readFile(resolve(root, 'skills', id, 'SKILL.md'));
    } catch (error) {
      throw new Error(`engine-skill-entry-missing: ${id}/SKILL.md`, { cause: error });
    }
    await cp(resolve(root, 'skills', id), resolve(stage, 'skills', id), { recursive: true });
  }
  await rewriteStagedSkillLinks(root, stage, skillIds);
  skillIds.push(
    ...(await stageViewConsumerSkills(viewRoot, resolve(stage, 'skills'), engineGuideRoot)),
  );
  skillIds.sort();

  const capabilityFacts = JSON.parse(
    await readFile(resolve(root, 'schemas/engine-capabilities.json'), 'utf8'),
  );
  const featureTree = loadFeatureTree(root);
  const authoringSkill = resolve(stage, 'skills', 'forgeax-engine-authoring');
  const references = resolve(authoringSkill, 'references');
  const featureDocsDir = resolve(references, 'features');
  await mkdir(featureDocsDir, { recursive: true });
  writeApiReference(references);
  const consumerTreeNodes = filterFeatureTreeByAudience(featureTree.features, true);
  for (const { node } of flattenFeatureTree(consumerTreeNodes)) {
    if (!node.doc) continue;
    await cp(resolve(root, node.doc), resolve(featureDocsDir, consumerFeatureDocFilename(node.id)));
  }
  const featureTreeMarkdown = renderFeatureTreeMarkdown(featureTree, {
    consumerOnly: true,
    docHref: (node) => `features/${consumerFeatureDocFilename(node.id)}`,
  });
  const consumerCapabilities = filterConsumerCapabilities(capabilityFacts.capabilities);
  await writeFile(
    resolve(references, 'feature-catalog.md'),
    `${featureTreeMarkdown}\n## Capability checklist\n\nGeneration baseline commit: \`${capabilityFacts.generationBaselineCommit}\`\n\n| Name | Form |\n| --- | --- |\n${consumerCapabilities.map(({ name, form }) => `| ${name} | ${form} |`).join('\n')}\n`,
  );
  for (const name of ['SKILL.md', 'SKILL.zh-CN.md']) {
    const path = resolve(authoringSkill, name);
    await writeFile(path, localEngineDiscoveryLinks(await readFile(path, 'utf8'), 'references/'));
  }
  for (const { sourceRoot } of selectedTemplates) {
    for (const name of ['AGENTS.md', 'AGENTS.zh-CN.md']) {
      const path = resolve(stage, sourceRoot, name);
      await writeFile(
        path,
        localEngineDiscoveryLinks(
          await readFile(path, 'utf8'),
          'skills/forgeax-engine-authoring/references/',
        ),
      );
    }
  }
  await rm(resolve(stage, 'scripts/dev-live.mjs'), { force: true });

  await cp(resolve(root, 'LICENSE'), resolve(stage, 'licenses', 'ForgeAX-Apache-2.0.txt'));
  await writeFile(
    resolve(stage, 'licenses', 'THIRD_PARTY_NOTICES.json'),
    `${JSON.stringify(licenseReport, null, 2)}\n`,
  );

  const filename = `forgeax-engine-${version}.tgz`;
  const stagedArchive = resolve(stagingRoot, filename);
  const pnpmSnapshots = Object.assign(
    {},
    ...parseAllDocuments(await readFile(resolve(root, 'pnpm-lock.yaml'), 'utf8')).map(
      (document) => document.toJSON().snapshots,
    ),
  );
  const bytes = await engineStage('pack Engine with authoring resources', () =>
    packEngineAuthoring({
      engineArchive: engineTarball.path,
      authoringStage: stage,
      destination: stagedArchive,
      version,
      engineCommit,
      pnpmVersion,
      pnpmSnapshots,
      templates: selectedTemplates.map(({ id, sourceRoot }) => ({ id, root: sourceRoot })),
      skillIds,
    }),
  );
  const sha = sha256(await readFile(stagedArchive));
  await mkdir(outputRoot, { recursive: true });
  const archivePath = resolve(outputRoot, filename);
  await cp(stagedArchive, archivePath, { errorOnExist: true, force: false });
  const result = {
    ok: true,
    package: '@forgeax/engine',
    version,
    engineCommit,
    viewCommit,
    archive: archivePath,
    bytes,
    sha256: sha,
  };
  await writeFile(
    resolve(outputRoot, 'engine-package.json'),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  await rm(stagingRoot, { recursive: true, force: true });
}
