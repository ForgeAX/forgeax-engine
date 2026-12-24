import { readFile, readdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

export async function publicEngineMembers(repositoryRoot, directories) {
  const selectedDirectories = directories === undefined ? undefined : new Set(directories);
  const members = [];
  for (const entry of await readdir(resolve(repositoryRoot, 'packages'), { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      entry.name === 'engine' ||
      (selectedDirectories !== undefined && !selectedDirectories.has(entry.name))
    ) {
      continue;
    }
    try {
      const manifest = JSON.parse(
        await readFile(resolve(repositoryRoot, 'packages', entry.name, 'package.json'), 'utf8'),
      );
      if (
        manifest.private !== true &&
        typeof manifest.name === 'string' &&
        manifest.name.startsWith('@forgeax/engine-')
      ) {
        members.push({
          dependencies: Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }),
          directory: entry.name,
          exports: manifest.exports,
          name: manifest.name,
          packageRoot: resolve(repositoryRoot, 'packages', entry.name),
        });
      }
    } catch {
      // A non-package directory is outside the generated public facade set.
    }
  }
  return members.sort((left, right) => left.directory.localeCompare(right.directory));
}

function exportTargets(member, subpath) {
  const exportValue = member.exports?.[subpath];
  const targets = [];
  const visit = (value) => {
    if (typeof value === 'string') {
      if (value.startsWith('./')) targets.push(resolve(member.packageRoot, value));
      return;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    for (const condition of ['import', 'node', 'browser', 'default']) {
      if (Object.hasOwn(value, condition)) visit(value[condition]);
    }
  };
  visit(exportValue);
  return [...new Set(targets)];
}

function hasDefaultExport(filePaths) {
  if (filePaths.length === 0) return false;
  return filePaths.every((filePath) => {
    let source;
    try {
      source = readFileSync(filePath, 'utf8');
    } catch {
      return false;
    }
    const sourceFile = ts.createSourceFile(
      filePath,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    return sourceFile.statements.some((statement) => {
      if (ts.isExportAssignment(statement)) return !statement.isExportEquals;
      if (
        ts.isExportDeclaration(statement) &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause)
      ) {
        return statement.exportClause.elements.some((element) => element.name.text === 'default');
      }
      return statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword) ?? false;
    });
  });
}

function facadeFor(member, exportSubpath, facadeSubpath, source) {
  return {
    subpath: facadeSubpath,
    source,
    hasDefault: hasDefaultExport(exportTargets(member, exportSubpath)),
  };
}

export function publicEngineFacades(members) {
  const facades = [];
  for (const member of members) {
    const packageExports = member.exports;
    const hasRootExport =
      packageExports === undefined ||
      packageExports === null ||
      typeof packageExports !== 'object' ||
      Array.isArray(packageExports) ||
      Object.hasOwn(packageExports, '.');
    if (hasRootExport) facades.push(facadeFor(member, '.', member.directory, member.name));
    if (
      packageExports === null ||
      typeof packageExports !== 'object' ||
      Array.isArray(packageExports)
    ) {
      continue;
    }
    for (const subpath of Object.keys(packageExports)) {
      if (subpath === '.' || subpath === './package.json' || subpath.includes('*')) continue;
      const relativeSubpath = subpath.slice(2);
      facades.push(
        facadeFor(
          member,
          subpath,
          `${member.directory}/${relativeSubpath}`,
          `${member.name}/${relativeSubpath}`,
        ),
      );
    }
  }
  return facades;
}

/**
 * Closed API tier union. `game` and `addon` form the game-facing API that the
 * API index, templates and training examples use; `compat` is published and
 * snapshot-gated but stays out of training examples; `tools` serves the CLI,
 * editor and build steps; `internal` is engine implementation.
 */
export const ENGINE_API_TIERS = Object.freeze(['game', 'addon', 'compat', 'tools', 'internal']);
/** Tiers whose exports the public API baseline records and gates. */
export const SNAPSHOT_API_TIERS = Object.freeze(['game', 'addon', 'compat']);
const ENGINE_PACKAGE_PREFIX = '@forgeax/engine-';

/**
 * Reads `packages/engine/api-tiers.json` and checks it against the public
 * members: every member has exactly one tier, every listed package exists, and a
 * `game` package depends on an `addon` package only through an edge recorded
 * under `addonDependencies`.
 */
export async function engineApiTiers(repositoryRoot, members) {
  const { addonDependencies = {}, ...source } = JSON.parse(
    await readFile(resolve(repositoryRoot, 'packages/engine/api-tiers.json'), 'utf8'),
  );
  const tiers = new Map();
  for (const [tier, directories] of Object.entries(source)) {
    if (!ENGINE_API_TIERS.includes(tier)) throw new Error(`engine-api-tier-unknown: ${tier}`);
    for (const directory of directories) {
      if (tiers.has(directory)) throw new Error(`engine-api-tier-duplicate: ${directory}`);
      tiers.set(directory, tier);
    }
  }
  const memberDirectories = new Set(members.map(({ directory }) => directory));
  for (const directory of memberDirectories) {
    if (!tiers.has(directory)) throw new Error(`engine-api-tier-missing: ${directory}`);
  }
  for (const directory of tiers.keys()) {
    if (!memberDirectories.has(directory)) throw new Error(`engine-api-tier-stale: ${directory}`);
  }
  const recordedDirectories = new Set(Object.keys(addonDependencies));
  for (const { directory, dependencies = [] } of members) {
    recordedDirectories.delete(directory);
    const recorded = addonDependencies[directory] ?? [];
    const declared =
      tiers.get(directory) === 'game'
        ? dependencies
            .filter((name) => name.startsWith(ENGINE_PACKAGE_PREFIX))
            .map((name) => name.slice(ENGINE_PACKAGE_PREFIX.length))
            .filter((dependency) => tiers.get(dependency) === 'addon')
        : [];
    for (const dependency of declared) {
      if (!recorded.includes(dependency))
        throw new Error(`engine-api-tier-addon-dependency: ${directory} -> ${dependency}`);
    }
    for (const dependency of recorded) {
      if (!declared.includes(dependency))
        throw new Error(`engine-api-tier-addon-dependency-stale: ${directory} -> ${dependency}`);
    }
  }
  for (const directory of recordedDirectories)
    throw new Error(`engine-api-tier-addon-dependency-stale: ${directory}`);
  return tiers;
}

/** Embedded SDK subpaths owned directly by `@forgeax/engine` (D42). */
export const SDK_OWNED_FACADES = Object.freeze([
  Object.freeze({
    subpath: 'content',
    source: 'src/content/index.ts',
    facadeTarget: '../content/index.js',
    tier: 'game',
  }),
  Object.freeze({
    subpath: 'content/ids',
    source: 'src/content/ids.ts',
    facadeTarget: '../../content/ids.js',
    tier: 'game',
  }),
  Object.freeze({
    subpath: 'content/manifest',
    source: 'src/content/manifest.ts',
    facadeTarget: '../../content/manifest.js',
    tier: 'game',
  }),
  Object.freeze({
    subpath: 'content/full',
    source: 'src/content/full.ts',
    facadeTarget: '../../content/full.js',
    tier: 'addon',
  }),
]);

export function publicEngineFacadeSubpaths(members) {
  return new Set([
    ...publicEngineFacades(members).map(({ subpath }) => subpath),
    ...SDK_OWNED_FACADES.map(({ subpath }) => subpath),
  ]);
}
