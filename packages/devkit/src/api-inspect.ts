import { resolve } from 'node:path';
import {
  collectFacades,
  indexSingleFacadeOnDemand,
  isDefaultPublicFacade,
  loadOrBuildApiIndex,
  locateEnginePackageJson,
  persistApiIndexComponentDefaults,
  tryLoadWarmApiIndex,
} from './api-inspect/index-cache.js';
import {
  type IndexStore,
  listFacadeExportsFromIndex,
  querySymbolsFromIndex,
  searchIndex,
} from './api-inspect/query.js';
import {
  type ApiInspectDiskIndex,
  type ApiInspectOptions,
  DEFAULT_LIMIT,
  type FacadeEntry,
  type IndexedFacadeRecord,
} from './api-inspect/types.js';
import { queryWgslContracts } from './api-inspect/wgsl.js';
import { type CommandResult, completeCommand, failCommand } from './types.js';

export { formatApiInspectOutput } from './api-inspect/format.js';
export type { ApiInspectOptions } from './api-inspect/types.js';

function createDiskIndexStore(
  root: string,
  enginePkgPath: string,
  diskIndex: ApiInspectDiskIndex,
): IndexStore {
  let current = diskIndex;
  return {
    fileTable: current.fileTable,
    files: current.files,
    ...(current.componentDefaults === undefined
      ? {}
      : { componentDefaults: current.componentDefaults }),
    onComponentDefaultsExtracted: (updates) => {
      current = persistApiIndexComponentDefaults(root, enginePkgPath, current, updates);
    },
  };
}

async function resolveApiInspectStore(
  root: string,
  enginePkgPath: string,
  engineVersion: string,
  defaultFacades: readonly FacadeEntry[],
  targetFacade: FacadeEntry | undefined,
): Promise<{
  readonly store: IndexStore;
  readonly facadeEntries: readonly (readonly [string, IndexedFacadeRecord])[];
}> {
  if (targetFacade !== undefined) {
    // Check warm cache first; on cold miss, index ONLY the requested facade lazily
    // instead of parsing all 35+ engine facades.
    const warm = tryLoadWarmApiIndex(root, enginePkgPath, engineVersion, defaultFacades);
    const existing = warm?.facades[targetFacade.facade];
    if (warm && existing) {
      return {
        store: createDiskIndexStore(root, enginePkgPath, warm),
        facadeEntries: [[targetFacade.facade, existing]],
      };
    }
    const onDemand = await indexSingleFacadeOnDemand(targetFacade);
    return {
      store: { fileTable: onDemand.fileTable, files: onDemand.files },
      facadeEntries: [[targetFacade.facade, onDemand.facade]],
    };
  }
  const { index } = await loadOrBuildApiIndex(root, enginePkgPath, engineVersion, defaultFacades);
  const facadeEntries = index.facadeOrder
    .map((name) => {
      const rec = index.facades[name];
      return rec ? ([name, rec] as const) : undefined;
    })
    .filter((item): item is readonly [string, IndexedFacadeRecord] => item !== undefined);
  return { store: createDiskIndexStore(root, enginePkgPath, index), facadeEntries };
}

async function dispatchApiInspectQuery(
  options: ApiInspectOptions,
  queryText: string,
  searchText: string,
  facadeEntries: readonly (readonly [string, IndexedFacadeRecord])[],
  store: IndexStore,
  enginePkgPath: string,
  limit: number,
): Promise<CommandResult<unknown>> {
  if (queryText.length === 0 && searchText.length === 0) {
    const first = facadeEntries[0];
    return first
      ? listFacadeExportsFromIndex(first[0], first[1], limit)
      : failCommand('api-facade-not-found', 'a valid facade', 'Pass --facade.', {});
  }
  if (queryText.length > 0 && searchText.length > 0) {
    const queryRes = await querySymbolsFromIndex(
      queryText,
      facadeEntries,
      Boolean(options.facade),
      options.values === true,
      store,
      enginePkgPath,
      options.docs === true,
      options.expand === true,
    );
    const searchRes = searchIndex(
      searchText,
      facadeEntries,
      store,
      limit,
      options.facade ? undefined : enginePkgPath,
    );
    return completeCommand({
      query: queryText,
      queryResult: queryRes.ok ? queryRes.value : { query: queryText, error: queryRes.error },
      searchResult: searchRes.ok ? searchRes.value : { search: searchText, error: searchRes.error },
    });
  }
  if (searchText.length > 0) {
    return searchIndex(
      searchText,
      facadeEntries,
      store,
      limit,
      options.facade ? undefined : enginePkgPath,
    );
  }
  return querySymbolsFromIndex(
    queryText,
    facadeEntries,
    Boolean(options.facade),
    options.values === true,
    store,
    enginePkgPath,
    options.docs === true,
    options.expand === true,
  );
}

function resolveWgslQuery(
  options: ApiInspectOptions,
): { readonly query: string; readonly search: boolean } | undefined {
  if (options.wgsl === undefined || options.wgsl === false) return undefined;
  if (typeof options.wgsl === 'string') {
    const trimmed = options.wgsl.trim();
    if (trimmed === 'false') return undefined;
    if (trimmed.length > 0 && trimmed !== 'true') return { query: trimmed, search: false };
  }
  const searchPattern = options.search?.trim();
  if (searchPattern && searchPattern.length > 0) return { query: searchPattern, search: true };
  const queryPattern = options.query?.trim();
  if (queryPattern && queryPattern.length > 0) return { query: queryPattern, search: false };
  return { query: 'list', search: false };
}

export async function apiInspectCommand(
  options: ApiInspectOptions = {},
): Promise<CommandResult<unknown>> {
  const root = resolve(options.root ?? process.cwd());
  const enginePkgPath = locateEnginePackageJson(root);
  if (!enginePkgPath) {
    return failCommand(
      'api-engine-not-found',
      'installed @forgeax/engine package with TypeScript declarations',
      'Run inside a ForgeAX project with @forgeax/engine installed, or pass --root <dir>.',
      { root },
    );
  }
  const limit = Math.max(1, Math.min(200, options.limit ?? DEFAULT_LIMIT));
  const wgslQuery = resolveWgslQuery(options);
  if (wgslQuery !== undefined) {
    return queryWgslContracts(wgslQuery.query, enginePkgPath, limit, { search: wgslQuery.search });
  }

  const { engineVersion, facades: allFacades } = collectFacades(enginePkgPath);
  const defaultFacades = allFacades.filter((f) => isDefaultPublicFacade(f.facade));
  const selectedFacades = options.facade
    ? allFacades.filter((f) => f.facade === options.facade || f.importPath === options.facade)
    : defaultFacades;
  if (options.facade && selectedFacades.length === 0) {
    const topNames = defaultFacades
      .filter((f) => !f.facade.includes('/'))
      .map((f) => f.facade)
      .join(', ');
    return failCommand(
      'api-facade-not-found',
      'a valid @forgeax/engine facade name',
      `Available top-level facades: ${topNames}`,
      { facade: options.facade },
    );
  }
  const queryText = options.query?.trim() ?? '';
  const searchText = options.search?.trim() ?? '';
  if (queryText.length === 0 && searchText.length === 0 && !options.facade) {
    const topLevel = defaultFacades.filter((f) => !f.facade.includes('/'));
    return completeCommand({
      enginePackage: enginePkgPath,
      facadeCount: topLevel.length,
      totalPublicSubpaths: defaultFacades.length,
      facades: topLevel.map((f) => ({ facade: f.facade, importPath: f.importPath })),
    });
  }

  const targetFacade = options.facade ? selectedFacades[0] : undefined;
  if (options.facade && !targetFacade) {
    return failCommand('api-facade-not-found', 'a valid facade', 'Pass --facade.', {});
  }
  const { store, facadeEntries } = await resolveApiInspectStore(
    root,
    enginePkgPath,
    engineVersion,
    defaultFacades,
    targetFacade,
  );
  return dispatchApiInspectQuery(
    options,
    queryText,
    searchText,
    facadeEntries,
    store,
    enginePkgPath,
    limit,
  );
}

interface ParsedApiCli {
  readonly options: ApiInspectOptions;
  readonly json: boolean;
}

function parseGlobalSwitch(flag: string, inline: string | undefined): boolean {
  if (inline === undefined || inline === 'true') return true;
  if (inline === 'false') return false;
  throw new Error(`${flag} expects true or false`);
}

function parseBoolFlag(
  flag: string,
  inline: string | undefined,
  next: string | undefined,
): {
  readonly value: boolean;
  readonly consumedNext: boolean;
} {
  const raw = inline ?? (next === 'true' || next === 'false' ? next : undefined);
  const consumedNext = inline === undefined && raw !== undefined;
  if (raw === undefined || raw === 'true') return { value: true, consumedNext };
  if (raw === 'false') return { value: false, consumedNext };
  throw new Error(`${flag} expects true or false`);
}

function parseValueFlag(
  flag: string,
  inline: string | undefined,
  next: string | undefined,
): {
  readonly value: string;
  readonly consumedNext: boolean;
} {
  const raw = inline ?? (next !== undefined && !next.startsWith('--') ? next : undefined);
  if (raw === undefined) throw new Error(`${flag} requires a value`);
  return { value: raw, consumedNext: inline === undefined };
}

export function shouldUseApiFastPath(argv: readonly string[]): boolean {
  if (argv[0] !== 'api') return false;
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i] as string;
    if (
      tok === '-h' ||
      tok === '--help' ||
      tok.startsWith('--help=') ||
      tok === '--input' ||
      tok.startsWith('--input=')
    ) {
      return false;
    }
  }
  return true;
}

function parseOptionalWgslFlag(
  inline: string | undefined,
  next: string | undefined,
): {
  readonly value: string | boolean;
  readonly consumedNext: boolean;
} {
  const raw = inline ?? (next !== undefined && !next.startsWith('--') ? next : undefined);
  const consumedNext = inline === undefined && raw !== undefined;
  if (raw === undefined || raw === 'true') return { value: true, consumedNext };
  if (raw === 'false') return { value: false, consumedNext };
  return { value: raw, consumedNext };
}

const STRING_VALUE_FLAGS = new Set(['--root', '--query', '--facade', '--search']);

function applyApiFlag(
  flag: string,
  inline: string | undefined,
  next: string | undefined,
  options: Record<string, unknown>,
): { readonly consumedNext: boolean; readonly json?: boolean } {
  if (flag === '--json' || flag === '--detail') {
    const value = parseGlobalSwitch(flag, inline);
    return flag === '--json' ? { consumedNext: false, json: value } : { consumedNext: false };
  }
  if (flag === '--values' || flag === '--docs' || flag === '--expand') {
    const parsed = parseBoolFlag(flag, inline, next);
    options[flag.slice(2)] = parsed.value;
    return { consumedNext: parsed.consumedNext };
  }
  if (flag === '--wgsl') {
    const parsed = parseOptionalWgslFlag(inline, next);
    options.wgsl = parsed.value;
    return { consumedNext: parsed.consumedNext };
  }
  if (STRING_VALUE_FLAGS.has(flag)) {
    const parsed = parseValueFlag(flag, inline, next);
    options[flag.slice(2)] = parsed.value;
    return { consumedNext: parsed.consumedNext };
  }
  if (flag === '--limit') {
    const parsed = parseValueFlag(flag, inline, next);
    const num = Number(parsed.value);
    if (!Number.isSafeInteger(num)) throw new Error('--limit expects an integer');
    options.limit = num;
    return { consumedNext: parsed.consumedNext };
  }
  throw new Error(`unknown command flag ${flag}`);
}

export function parseApiFastPathArgs(argv: readonly string[]): ParsedApiCli {
  const positionals: string[] = [];
  const options: Record<string, unknown> = {};
  let json = false;

  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i] as string;
    if (!tok.startsWith('--')) {
      positionals.push(tok);
      continue;
    }
    const eq = tok.indexOf('=');
    const flag = eq < 0 ? tok : tok.slice(0, eq);
    const inline = eq < 0 ? undefined : tok.slice(eq + 1);
    const applied = applyApiFlag(flag, inline, argv[i + 1], options);
    if (applied.consumedNext) i++;
    if (applied.json !== undefined) json = applied.json;
  }
  if (positionals.length > 1) {
    throw new Error(`too many positional arguments for api: ${positionals.slice(1).join(' ')}`);
  }
  if (positionals.length === 1) options.query = positionals[0];
  options.root = resolve(typeof options.root === 'string' ? options.root : process.cwd());
  options.json = json;
  return { options: options as ApiInspectOptions, json };
}
