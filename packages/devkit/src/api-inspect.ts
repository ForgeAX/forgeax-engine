import { resolve } from 'node:path';
import {
  collectFacades,
  indexSingleFacadeOnDemand,
  isDefaultPublicFacade,
  loadOrBuildApiIndex,
  locateEnginePackageJson,
} from './api-inspect/index-cache.js';
import {
  listFacadeExportsFromIndex,
  querySymbolsFromIndex,
  searchIndex,
} from './api-inspect/query.js';
import {
  type ApiInspectOptions,
  DEFAULT_LIMIT,
  type IndexedFacadeRecord,
} from './api-inspect/types.js';
import { queryWgslContracts } from './api-inspect/wgsl.js';
import { type CommandResult, completeCommand, failCommand } from './types.js';

export { formatApiInspectOutput } from './api-inspect/format.js';
export type { ApiInspectOptions } from './api-inspect/types.js';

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
  if (options.wgsl !== undefined) {
    return queryWgslContracts(options.wgsl, enginePkgPath, limit);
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
  if (!options.query && !options.search && !options.facade) {
    const topLevel = defaultFacades.filter((f) => !f.facade.includes('/'));
    return completeCommand({
      enginePackage: enginePkgPath,
      facadeCount: topLevel.length,
      totalPublicSubpaths: defaultFacades.length,
      facades: topLevel.map((f) => ({ facade: f.facade, importPath: f.importPath })),
    });
  }

  const { index } = await loadOrBuildApiIndex(root, enginePkgPath, engineVersion, defaultFacades);
  let store: { readonly fileTable: readonly string[]; readonly files: typeof index.files } = {
    fileTable: index.fileTable,
    files: index.files,
  };
  let facadeEntries: readonly (readonly [string, IndexedFacadeRecord])[];

  if (options.facade) {
    const target = selectedFacades[0];
    if (!target) {
      return failCommand('api-facade-not-found', 'a valid facade', 'Pass --facade.', {});
    }
    const existing = index.facades[target.facade];
    if (existing) {
      facadeEntries = [[target.facade, existing]];
    } else {
      const onDemand = await indexSingleFacadeOnDemand(target);
      store = { fileTable: onDemand.fileTable, files: onDemand.files };
      facadeEntries = [[target.facade, onDemand.facade]];
    }
  } else {
    facadeEntries = index.facadeOrder
      .map((name) => {
        const rec = index.facades[name];
        return rec ? ([name, rec] as const) : undefined;
      })
      .filter((item): item is readonly [string, IndexedFacadeRecord] => item !== undefined);
  }

  if (!options.query && !options.search && options.facade) {
    const first = facadeEntries[0];
    return first
      ? listFacadeExportsFromIndex(first[0], first[1], limit)
      : failCommand('api-facade-not-found', 'a valid facade', 'Pass --facade.', {});
  }
  if (options.search) {
    return searchIndex(options.search, facadeEntries, store, limit);
  }
  return querySymbolsFromIndex(
    options.query ?? '',
    facadeEntries,
    Boolean(options.facade),
    options.values === true,
    store,
    enginePkgPath,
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

const STRING_VALUE_FLAGS = new Set(['--root', '--query', '--facade', '--search', '--wgsl']);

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
  if (flag === '--values') {
    const parsed = parseBoolFlag(flag, inline, next);
    options.values = parsed.value;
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
