import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';
import {
  SDK_OWNED_FACADES,
  engineApiTiers,
  publicEngineFacades,
  publicEngineMembers,
} from './public-facades.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(packageRoot, '../..');
const dist = resolve(packageRoot, 'dist');
const check = process.argv.includes('--check');
const members = await publicEngineMembers(repositoryRoot);
// Every public member declares its API tier; a new package cannot ship untiered.
await engineApiTiers(repositoryRoot, members);

const expectedDependencyNames = members.map(({ name }) => name).sort();
const manifest = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
const actualDependencyNames = Object.keys(manifest.dependencies ?? {}).sort();
if (JSON.stringify(expectedDependencyNames) !== JSON.stringify(actualDependencyNames)) {
  throw new Error('engine-facade-dependency-drift: package dependencies must match public members');
}
if (check) process.exit(0);

// Facades are independent forwarding modules. Build their complete inventory
// before publication; replacing each file atomically keeps concurrent readers
// from observing a missing directory or a truncated module.
const CLI_ENTRYPOINT_SOURCE = `#!/usr/bin/env node
{
  const originalEmit = process.emit.bind(process);
  process.emit = (event, ...args) => {
    if (
      event === 'warning' &&
      args[0] instanceof Error &&
      args[0].name === 'ExperimentalWarning' &&
      args[0].message.includes('stripTypeScriptTypes')
    ) {
      return false;
    }
    return originalEmit(event, ...args);
  };
}
try {
  await import('@forgeax/engine-devkit/cli');
} catch (error) {
  if (error?.code !== 'ERR_MODULE_NOT_FOUND' && error?.code !== 'MODULE_NOT_FOUND') throw error;
  const match = /Cannot find (?:package|module) '([^']+)'/.exec(String(error?.message ?? ''));
  const specifier = match?.[1];
  const missingPackage =
    specifier === undefined
      ? undefined
      : specifier.startsWith('@')
        ? specifier.split('/').slice(0, 2).join('/')
        : specifier.split('/')[0];
  const { readFile } = await import('node:fs/promises');
  let manifest;
  try {
    manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  } catch {
    throw error;
  }
  const bundled = new Set(
    Array.isArray(manifest?.bundledDependencies) ? manifest.bundledDependencies : [],
  );
  const external = new Set(
    [
      ...Object.keys(manifest?.dependencies ?? {}),
      ...Object.keys(manifest?.optionalDependencies ?? {}),
    ].filter((name) => !bundled.has(name)),
  );
  if (
    !bundled.has('@forgeax/engine-devkit') ||
    missingPackage === undefined ||
    !external.has(missingPackage)
  ) {
    throw error;
  }
  const version =
    typeof manifest.version === 'string' && manifest.version.length > 0 ? manifest.version : '';
  const spec = version ? \`@forgeax/engine@\${version}\` : '@forgeax/engine';
  const tarball = version ? \`./forgeax-engine-\${version}.tgz\` : './forgeax-engine-<version>.tgz';
  process.stderr.write(
    [
      \`forgeax: missing external runtime dependency '\${missingPackage}' while starting \${spec}.\`,
      String(error.message),
      '',
      'This directory appears to be an unpacked @forgeax/engine tarball whose npm registry',
      'dependencies have not been installed. Do not run \`npm install\` inside this directory:',
      'internal @forgeax/* packages are bundled in node_modules/ and are not published separately.',
      '',
      'Install @forgeax/engine with a package manager instead:',
      \`  npm install -g \${spec}\`,
      \`  npm install -g \${tarball}\`,
      \`  npx -y \${spec} --help\`,
      '',
      'To prepare a self-contained local installation directory from the tarball:',
      \`  npm install --prefix <target-dir> \${tarball}\`,
      '',
    ].join('\\n'),
  );
  process.exitCode = 1;
}
`;

const outputs = new Map([
  ['index.mjs', "export * from '@forgeax/engine-runtime';\n"],
  ['index.d.ts', "export * from '@forgeax/engine-runtime';\n"],
  ['bin/forgeax.mjs', CLI_ENTRYPOINT_SOURCE],
]);
for (const { source, subpath, hasDefault } of publicEngineFacades(members)) {
  const defaultExport = hasDefault ? `export { default } from '${source}';\n` : '';
  const facadeSource = `${defaultExport}export * from '${source}';\n`;
  outputs.set(`facades/${subpath}.mjs`, facadeSource);
  outputs.set(`facades/${subpath}.d.ts`, facadeSource);
}

// Compile embedded SDK content modules (D42) directly into dist/content/* and
// expose them through dist/facades/content*.{mjs,d.ts} without requiring a
// standalone @forgeax/engine-content carrier package.
const sdkOwnedSources = SDK_OWNED_FACADES.filter(({ source }) =>
  existsSync(resolve(packageRoot, source)),
);
if (sdkOwnedSources.length > 0) {
  const rootNames = sdkOwnedSources.map(({ source }) => resolve(packageRoot, source));
  const outRoot = resolve(packageRoot, 'dist/content');
  // Sibling .d.ts files are emitted by `tsc -b` after package JS builds; map
  // workspace imports to their TypeScript sources when dist declarations are absent.
  const sourceFallbackPaths = {
    '@forgeax/engine-pack/guid': [resolve(repositoryRoot, 'packages/pack/src/guid.ts')],
    '@forgeax/engine-types': [resolve(repositoryRoot, 'packages/types/src/index.ts')],
    '@forgeax/engine-water/content': [resolve(repositoryRoot, 'packages/water/src/content.ts')],
  };
  const activePaths = Object.fromEntries(
    Object.entries(sourceFallbackPaths).filter(([, [target]]) => existsSync(target)),
  );
  const compilerOptions = {
    declaration: true,
    emitDeclarationOnly: false,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    outDir: outRoot,
    paths: activePaths,
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
  };
  const program = ts.createProgram(rootNames, compilerOptions);
  const contentSrcRoot = resolve(packageRoot, 'src/content');
  const isInsideContentSrc = (fileName) => {
    const rel = relative(contentSrcRoot, resolve(fileName));
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  const contentFiles = program
    .getSourceFiles()
    .filter(
      (sf) =>
        !sf.isDeclarationFile &&
        isInsideContentSrc(sf.fileName) &&
        !sf.fileName.replaceAll('\\', '/').includes('/__tests__/'),
    );
  const errors = contentFiles
    .flatMap((sf) => ts.getPreEmitDiagnostics(program, sf))
    .filter((d) => d.category === ts.DiagnosticCategory.Error && d.code !== 6059);
  if (errors.length > 0) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(errors, {
      getCanonicalFileName: (f) => f,
      getCurrentDirectory: () => packageRoot,
      getNewLine: () => '\n',
    });
    throw new Error(`engine-sdk-content-compile-failed:\n${formatted}`);
  }
  for (const sf of contentFiles) {
    const emitResult = program.emit(sf, (fileName, text) => {
      outputs.set(`content/${basename(fileName)}`, text);
    });
    const emitErrors = emitResult.diagnostics.filter((d) => d.category === ts.DiagnosticCategory.Error);
    if (emitErrors.length > 0) {
      throw new Error(`engine-sdk-content-emit-failed: ${emitErrors.length} error(s)`);
    }
  }
  for (const { subpath, facadeTarget } of sdkOwnedSources) {
    const facadeSource = `export * from '${facadeTarget}';\n`;
    outputs.set(`facades/${subpath}.mjs`, facadeSource);
    outputs.set(`facades/${subpath}.d.ts`, facadeSource);
  }
}

const staging = await mkdtemp(resolve(packageRoot, '.facade-build-'));
try {
  for (const [path, content] of outputs) {
    const staged = resolve(staging, path);
    await mkdir(dirname(staged), { recursive: true });
    await writeFile(staged, content, { mode: path === 'bin/forgeax.mjs' ? 0o755 : 0o644 });
  }
  for (const [path, content] of outputs) {
    const target = resolve(dist, path);
    const previous = await readFile(target, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (previous === content) continue;
    await mkdir(dirname(target), { recursive: true });
    await rename(resolve(staging, path), target);
  }
  // Retire old public paths only after the new inventory has been published.
  // Empty directories are harmless; leaving them avoids racing another builder.
  async function retire(directory, prefix = '') {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = `${prefix}${entry.name}`;
      if (entry.isDirectory()) await retire(resolve(directory, entry.name), `${path}/`);
      else if (!outputs.has(path)) await rm(resolve(directory, entry.name), { force: true });
    }
  }
  await retire(dist);
} finally {
  await rm(staging, { recursive: true, force: true });
}
