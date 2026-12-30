import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { type CommandResult, completeCommand, failCommand } from '../types.js';
import type { WgslContractEntry } from './types.js';

interface WgslSourceRoot {
  readonly dir: string;
  readonly label: string;
}

function resolvePackageDir(enginePkgPath: string, pkgName: string): string | undefined {
  try {
    const req = createRequire(enginePkgPath);
    return dirname(req.resolve(`${pkgName}/package.json`));
  } catch {
    const monorepoDir = resolve(
      dirname(enginePkgPath),
      '..',
      pkgName.replace('@forgeax/engine-', ''),
    );
    return existsSync(resolve(monorepoDir, 'package.json')) ? monorepoDir : undefined;
  }
}

function collectWgslSourceRoots(enginePkgPath: string): readonly WgslSourceRoot[] {
  const roots: WgslSourceRoot[] = [];
  const candidates: readonly [string, string, string][] = [
    ['@forgeax/engine-shader', 'src', 'shader'],
    ['@forgeax/engine-water', 'dist/caustics/shaders', 'water'],
    ['@forgeax/engine-water', 'src/caustics/shaders', 'water'],
    ['@forgeax/engine-vfx', 'src/shaders', 'vfx'],
  ];
  const seenDirs = new Set<string>();
  for (const [pkgName, subDir, label] of candidates) {
    const pkgDir = resolvePackageDir(enginePkgPath, pkgName);
    if (!pkgDir) continue;
    const full = resolve(pkgDir, subDir);
    if (existsSync(full) && !seenDirs.has(full)) {
      seenDirs.add(full);
      roots.push({ dir: full, label });
    }
  }
  return roots;
}

function walkWgslFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === '__generated__') continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) walkWgslFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.wgsl')) out.push(full);
  }
}

function findMatchingDelimiter(
  text: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractWgslStructs(
  text: string,
  modulePath: string,
  relFile: string,
  out: WgslContractEntry[],
): void {
  const re = /^[ \t]*struct[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\{/gm;
  for (const match of text.matchAll(re)) {
    const name = match[1];
    const start = match.index;
    if (!name || start === undefined) continue;
    const openBrace = text.indexOf('{', start);
    if (openBrace < 0) continue;
    const closeBrace = findMatchingDelimiter(text, openBrace, '{', '}');
    if (closeBrace < 0) continue;
    const end = text[closeBrace + 1] === ';' ? closeBrace + 2 : closeBrace + 1;
    out.push({
      name,
      kind: 'struct',
      modulePath,
      file: relFile,
      declaration: text.slice(start, end).trim(),
    });
  }
}

function extractWgslFunctions(
  text: string,
  modulePath: string,
  relFile: string,
  out: WgslContractEntry[],
): void {
  const re = /^[ \t]*fn[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/gm;
  for (const match of text.matchAll(re)) {
    const name = match[1];
    const start = match.index;
    if (!name || start === undefined) continue;
    const openParen = text.indexOf('(', start);
    if (openParen < 0) continue;
    const closeParen = findMatchingDelimiter(text, openParen, '(', ')');
    if (closeParen < 0) continue;
    const openBrace = text.indexOf('{', closeParen + 1);
    if (openBrace < 0) continue;
    const signature = text.slice(start, openBrace).replace(/\s+/g, ' ').trim();
    out.push({
      name,
      kind: 'fn',
      modulePath,
      file: relFile,
      declaration: `${signature};`,
    });
  }
}

function modulePriority(modulePath: string): number {
  if (modulePath === 'forgeax_material::surface_v1') return 0;
  if (modulePath === 'forgeax_material::single_layer_water_surface_v1') return 1;
  if (modulePath.startsWith('forgeax_material::single_layer_medium_surface_')) return 2;
  if (modulePath === 'forgeax_material::light_function_v1') return 3;
  if (modulePath.startsWith('forgeax_material::default_')) return 4;
  if (modulePath.startsWith('forgeax_material::')) return 5;
  if (modulePath.startsWith('forgeax_pbr::') || modulePath.startsWith('forgeax_water::')) return 10;
  return 20;
}

export function loadWgslContracts(enginePkgPath: string): readonly WgslContractEntry[] {
  const roots = collectWgslSourceRoots(enginePkgPath);
  const entries: WgslContractEntry[] = [];
  for (const root of roots) {
    const files: string[] = [];
    walkWgslFiles(root.dir, files);
    files.sort();
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const pathMatch = text.match(/^[ \t]*#define_import_path[ \t]+(\S+)/m);
      const modulePath =
        pathMatch?.[1] ?? `${root.label}/${relative(root.dir, file).replace(/\\/g, '/')}`;
      const relFile = `${root.label}/${relative(root.dir, file).replace(/\\/g, '/')}`;
      extractWgslStructs(text, modulePath, relFile, entries);
      extractWgslFunctions(text, modulePath, relFile, entries);
    }
  }
  return entries.sort(
    (a, b) =>
      modulePriority(a.modulePath) - modulePriority(b.modulePath) ||
      (a.kind === b.kind ? 0 : a.kind === 'struct' ? -1 : 1) ||
      a.name.localeCompare(b.name) ||
      a.modulePath.localeCompare(b.modulePath),
  );
}

export function findExactWgslContracts(
  query: string,
  contracts: readonly WgslContractEntry[],
): readonly WgslContractEntry[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const exactName = contracts.filter((c) => c.name === trimmed);
  if (exactName.length > 0) return exactName;
  const exactModule = contracts.filter((c) => c.modulePath === trimmed);
  if (exactModule.length > 0) return exactModule;
  return [];
}

export function findPartialWgslContracts(
  query: string,
  contracts: readonly WgslContractEntry[],
  limit: number,
): readonly WgslContractEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return contracts
    .filter(
      (c) => c.name.toLowerCase().includes(needle) || c.modulePath.toLowerCase().includes(needle),
    )
    .slice(0, limit);
}

function querySingleWgsl(
  rawQuery: string,
  contracts: readonly WgslContractEntry[],
  limit: number,
  searchMode = false,
): CommandResult<unknown> {
  const trimmed = rawQuery.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'list') {
    const publicModules = new Map<string, { structs: string[]; fns: string[]; file: string }>();
    for (const c of contracts) {
      if (modulePriority(c.modulePath) > 5) continue;
      let mod = publicModules.get(c.modulePath);
      if (!mod) {
        mod = { structs: [], fns: [], file: c.file };
        publicModules.set(c.modulePath, mod);
      }
      if (c.kind === 'struct') mod.structs.push(c.name);
      else mod.fns.push(c.name);
    }
    const modules = [...publicModules.entries()].slice(0, limit).map(([modulePath, info]) => ({
      modulePath,
      file: info.file,
      structs: info.structs,
      functions: info.fns,
    }));
    return completeCommand({
      wgslList: true,
      moduleCount: publicModules.size,
      modules,
    });
  }
  const exact = findExactWgslContracts(trimmed, contracts);
  const matched = searchMode
    ? findPartialWgslContracts(trimmed, contracts, limit)
    : exact.length > 0
      ? exact.slice(0, limit)
      : findPartialWgslContracts(trimmed, contracts, limit);
  if (matched.length === 0) {
    return failCommand(
      'api-wgsl-not-found',
      `WGSL struct, function, or module matching "${trimmed}"`,
      'Try `forgeax api --wgsl list` or query `SurfaceInput`, `SurfaceData`, `TerrainSurfaceInput`, `SingleLayerWaterSurfaceInput`, `LightFunctionInput`.',
      { query: trimmed },
    );
  }
  return completeCommand({
    wgsl: trimmed,
    matchCount: matched.length,
    matches: matched,
  });
}

export function queryWgslContracts(
  rawQuery: string,
  enginePkgPath: string,
  limit: number,
  options: {
    readonly search?: boolean;
    readonly cachedContracts?: readonly WgslContractEntry[];
  } = {},
): CommandResult<unknown> {
  const contracts = options.cachedContracts ?? loadWgslContracts(enginePkgPath);
  const searchMode = options.search === true;
  const queries = rawQuery
    .split(',')
    .map((q) => q.trim())
    .filter(Boolean);
  if (queries.length <= 1) {
    return querySingleWgsl(queries[0] ?? rawQuery, contracts, limit, searchMode);
  }
  const results = queries.map((q) => {
    const res = querySingleWgsl(q, contracts, limit, searchMode);
    return res.ok ? res.value : { wgsl: q, error: res.error };
  });
  return completeCommand({ batch: true, queryCount: queries.length, results });
}
