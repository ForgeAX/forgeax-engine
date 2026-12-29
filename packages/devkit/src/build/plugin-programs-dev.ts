import { preparePackProgramSelections } from '@forgeax/engine-pack/runtime';
import { sha256 } from '@forgeax/engine-types';
import type { Plugin, ViteDevServer } from 'vite';
import { type EngineCapabilityMeta, engineCapabilityMeta } from './execution-workers.js';
import { projectModuleSpecifiers, readModuleSpecifiers } from './module-specifiers.js';
import { packProgramImportIdentities } from './pack-program-imports.js';

interface CapabilityNodeRecord {
  readonly id: string;
  readonly normalizedId: string;
  readonly specifiers: readonly string[];
  readonly immutable: boolean;
}

interface CachedImmutableTransform {
  readonly code: string;
  readonly resourceUnsupported?: string;
}

interface CapabilityGraphCache {
  readonly closures: Map<string, ReadonlySet<string>>;
  readonly nodes: Map<string, CapabilityNodeRecord>;
  readonly immutableTransforms: Map<string, CachedImmutableTransform>;
}

const capabilityGraphCaches = new WeakMap<ViteDevServer, CapabilityGraphCache>();
const CAPABILITY_PROTECT_CONCURRENCY = 16;

function getCapabilityGraphCache(server: ViteDevServer): CapabilityGraphCache {
  let cache = capabilityGraphCaches.get(server);
  if (cache === undefined) {
    cache = { closures: new Map(), nodes: new Map(), immutableTransforms: new Map() };
    capabilityGraphCaches.set(server, cache);
  }
  return cache;
}

export function isVitePrebundledDepModuleId(id: string): boolean {
  const normalized = id.replaceAll('\\', '/').split('?')[0] ?? id;
  return (
    normalized.includes('/.forgeax/vite-cache/') ||
    normalized.includes('/.forgeax/dev/vite/deps/') ||
    normalized.includes('/.vite/deps/')
  );
}

export function isImmutableDevProgramModuleId(id: string): boolean {
  const normalized = id.replaceAll('\\', '/').split('?')[0] ?? id;
  return (
    normalized.includes('/node_modules/') ||
    /\/packages\/[^/]+\/dist\//.test(normalized) ||
    isVitePrebundledDepModuleId(normalized)
  );
}

/** Evict any cached immutable module records matching explicitly changed files. */
export function invalidateDevProgramImmutableCache(
  server: ViteDevServer,
  changedPaths: readonly string[],
): void {
  const cache = capabilityGraphCaches.get(server);
  if (cache === undefined || changedPaths.length === 0) return;
  const normalized = changedPaths.map((p) => p.replaceAll('\\', '/'));
  for (const key of [...cache.immutableTransforms.keys()]) {
    if (normalized.some((p) => key.includes(p))) cache.immutableTransforms.delete(key);
  }
}

function isImmutableCapabilityModuleId(id: string): boolean {
  return isImmutableDevProgramModuleId(id);
}

async function loadCapabilityNode(
  environment: NonNullable<ViteDevServer['environments']['client']>,
  local: (url: string) => string,
  cache: CapabilityGraphCache,
  incoming: string,
): Promise<CapabilityNodeRecord | undefined> {
  const cached = cache.nodes.get(incoming);
  if (cached !== undefined) return cached;
  const node = await environment.moduleGraph.ensureEntryFromUrl(incoming);
  if (!node.id) return undefined;
  const normalizedId = withDevProgramSession(node.id, null);
  const transformed = await environment.transformRequest(node.url);
  if (!transformed) throw new TypeError(`Engine capability module unavailable: ${node.url}`);
  // Vite's graph also records new URL() assets. Those bytes belong to their
  // runtime loader, not the ESM graph, and must never be transformed as JS.
  // Follow actual module edges while retaining shared-dependency protection.
  const specifiers: string[] = [];
  for (const { specifier } of readModuleSpecifiers(transformed.code, node.url)) {
    const normalized = normalizeDevProgramUrl(local(specifier));
    if (!normalized.startsWith('/@vite/')) specifiers.push(normalized);
  }
  const record: CapabilityNodeRecord = {
    id: node.id,
    normalizedId,
    specifiers,
    immutable: isImmutableCapabilityModuleId(normalizedId),
  };
  if (record.immutable) cache.nodes.set(incoming, record);
  return record;
}

async function loadCapabilityGraph(
  environment: NonNullable<ViteDevServer['environments']['client']>,
  local: (url: string) => string,
  cache: CapabilityGraphCache,
  uncachedRoots: readonly string[],
): Promise<Map<string, CapabilityNodeRecord | undefined>> {
  const resolvedNodes = new Map<string, CapabilityNodeRecord | undefined>();
  const queued = new Set<string>();
  const queue: string[] = [];
  const enqueue = (incoming: string): void => {
    if (incoming.startsWith('/@vite/') || queued.has(incoming)) return;
    queued.add(incoming);
    queue.push(incoming);
  };
  for (const root of uncachedRoots) enqueue(root);

  let cursor = 0;
  let active = 0;
  let firstError: unknown;
  await new Promise<void>((resolveAll, rejectAll) => {
    const pump = (): void => {
      if (firstError !== undefined) {
        if (active === 0) rejectAll(firstError);
        return;
      }
      while (active < CAPABILITY_PROTECT_CONCURRENCY && cursor < queue.length) {
        const incoming = queue[cursor++];
        if (incoming === undefined) break;
        active += 1;
        void loadCapabilityNode(environment, local, cache, incoming).then(
          (record) => {
            resolvedNodes.set(incoming, record);
            if (record !== undefined && firstError === undefined) {
              for (const specifier of record.specifiers) enqueue(specifier);
            }
            active -= 1;
            pump();
          },
          (cause) => {
            firstError ??= cause;
            active -= 1;
            pump();
          },
        );
      }
      if (active === 0) resolveAll();
    };
    pump();
  });
  return resolvedNodes;
}

function checkCapabilityClosure(
  root: string,
  resolvedNodes: ReadonlyMap<string, CapabilityNodeRecord | undefined>,
  moduleIds: ReadonlySet<string>,
  cache: CapabilityGraphCache,
): string | undefined {
  const closure = new Set<string>();
  const visitedUrls = new Set<string>();
  let allImmutable = true;
  let unsupported: string | undefined;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || visitedUrls.has(current)) continue;
    visitedUrls.add(current);
    const record = resolvedNodes.get(current);
    if (record === undefined) continue;
    if (!record.immutable) allImmutable = false;
    if (!closure.has(record.normalizedId)) {
      closure.add(record.normalizedId);
      if (moduleIds.has(record.normalizedId))
        unsupported ??= `plugin program shares an undeclared Engine dependency: ${record.id}`;
    }
    for (let i = record.specifiers.length - 1; i >= 0; i -= 1) {
      const nextSpecifier = record.specifiers[i];
      if (nextSpecifier !== undefined) stack.push(nextSpecifier);
    }
  }
  if (allImmutable) cache.closures.set(root, closure);
  return unsupported;
}

async function verifyCapabilityProtection(
  server: ViteDevServer,
  environment: NonNullable<ViteDevServer['environments']['client']>,
  local: (url: string) => string,
  capabilities: ReadonlySet<string>,
  moduleIds: ReadonlySet<string>,
): Promise<string | undefined> {
  const cache = getCapabilityGraphCache(server);
  let unsupported: string | undefined;
  let hasImmutablePluginModule = false;
  for (const id of moduleIds) {
    if (isImmutableCapabilityModuleId(id)) {
      hasImmutablePluginModule = true;
      break;
    }
  }
  const uncachedRoots: string[] = [];
  for (const url of capabilities) {
    const incoming = normalizeDevProgramUrl(local(url));
    if (incoming.startsWith('/@vite/')) continue;
    const cachedClosure = cache.closures.get(incoming);
    if (cachedClosure !== undefined) {
      for (const id of cachedClosure) {
        if (moduleIds.has(id)) {
          unsupported ??= `plugin program shares an undeclared Engine dependency: ${id}`;
          break;
        }
      }
      continue;
    }
    // When the plugin program contains only project-local modules (no node_modules
    // or engine dist modules), an immutable engine capability root's transitive
    // closure is strictly immutable and provably disjoint from `moduleIds`. Skip
    // transforming hundreds of engine modules on cold dev start.
    if (!hasImmutablePluginModule) {
      const entry = await environment.moduleGraph.ensureEntryFromUrl(incoming).catch(() => null);
      const entryId = entry?.id ? withDevProgramSession(entry.id, null) : undefined;
      if (entryId !== undefined && isImmutableCapabilityModuleId(entryId)) continue;
    }
    uncachedRoots.push(incoming);
  }
  if (uncachedRoots.length === 0) return unsupported;
  const resolvedNodes = await loadCapabilityGraph(environment, local, cache, uncachedRoots);
  for (const root of uncachedRoots) {
    unsupported ??= checkCapabilityClosure(root, resolvedNodes, moduleIds, cache);
  }
  return unsupported;
}

function isUnsupportedProgramResource(
  environment: NonNullable<ViteDevServer['environments']['client']>,
  id: string,
  url: string,
): boolean {
  return (
    Boolean(environment.pluginContainer.getModuleInfo(id)?.meta[devProgramResourceMeta]) ||
    /^\/@vite\//.test(url) ||
    id.includes('__vite-browser-external')
  );
}

async function transformDevProgramModule(
  environment: NonNullable<ViteDevServer['environments']['client']>,
  graphCache: CapabilityGraphCache,
  url: string,
  id: string,
  cleanUrl: string,
  cleanId: string,
): Promise<{ readonly code: string; readonly resourceUnsupported?: string }> {
  const isImmutable = isImmutableDevProgramModuleId(cleanId);
  const cached = isImmutable ? graphCache.immutableTransforms.get(cleanUrl) : undefined;
  if (cached !== undefined) return cached;
  const result = await environment.transformRequest(url);
  if (!result) throw new TypeError(`plugin module unavailable: ${url}`);
  // Read ModuleInfo after transform: Vite 8 does not copy transform metadata
  // into the ModuleNode/resolveUrl metadata snapshot.
  const resourceUnsupported = isUnsupportedProgramResource(environment, id, url)
    ? `plugin program resource requires a portable producer: ${url}`
    : undefined;
  const entry: CachedImmutableTransform = {
    code: result.code,
    ...(resourceUnsupported === undefined ? {} : { resourceUnsupported }),
  };
  if (isImmutable) graphCache.immutableTransforms.set(cleanUrl, entry);
  return entry;
}

/** Freeze the same final Vite modules consumed by page and plugin imports. */
export async function captureDevPluginPrograms(
  server: ViteDevServer,
  selections: ReadonlyMap<string, string>,
  identity: string,
  session?: string,
) {
  const environment = server.environments.client;
  if (!environment) throw new TypeError('browser plugin capture requires a client environment');
  // init starts the native scan without awaiting it. Freeze only after that
  // scan discovers the shared dependency graph and its optimized module URLs.
  await environment.depsOptimizer?.init();
  await environment.depsOptimizer?.scanProcessing;
  const base = server.config.base;
  const local = (url: string) => (url.startsWith(base) ? `/${url.slice(base.length)}` : url);
  const graphCache = getCapabilityGraphCache(server);
  const responses = new Map<string, string>();
  const files = new Map<string, string>();
  const pendingVisits = new Map<string, Promise<string>>();
  const imports: Record<string, { identity: string; url: string }> = {};
  const modules: Record<string, string> = {};
  const urls: Record<string, string> = {};
  const moduleIds = new Set<string>();
  const capabilities = new Set<string>();
  let unsupported: string | undefined;
  const visit = (requested: string): Promise<string> => {
    const incoming = normalizeDevProgramUrl(local(requested));
    if (incoming.startsWith('/@vite/')) {
      unsupported ??= `plugin program resource requires a portable producer: ${incoming}`;
      return Promise.resolve(incoming);
    }
    const request = incoming.startsWith('/@id/')
      ? incoming.slice(5).replace('__x00__', '\0')
      : incoming;
    const known = files.get(request);
    if (known) return Promise.resolve(known);
    const inFlight = pendingVisits.get(request);
    if (inFlight) return inFlight;
    const task = (async (): Promise<string> => {
      const [url, id, meta] = await environment.moduleGraph.resolveUrl(request);
      const capability = (meta as Record<string, unknown> | undefined)?.[engineCapabilityMeta] as
        | EngineCapabilityMeta
        | undefined;
      if (capability) {
        imports[capability.specifier] = { identity, url: `${base}${url.slice(1)}` };
        capabilities.add(url);
        return capability.specifier;
      }
      const existing = files.get(url);
      if (existing) {
        files.set(request, existing);
        return existing;
      }
      const nativeUrl =
        url.includes('\0') || url.startsWith('virtual:')
          ? `/@id/${url.replace('\0', '__x00__')}`
          : url;
      const cleanUrl = withDevProgramSession(url, null);
      const cleanId = withDevProgramSession(id, null);
      const filename = `modules/${sha256(cleanUrl)}.js`;
      files.set(request, filename);
      files.set(url, filename);
      moduleIds.add(cleanId);
      const delivered =
        session === undefined ? nativeUrl : withDevProgramSession(nativeUrl, session);
      urls[filename] = `${base}${delivered.slice(1)}`;
      const transformed = await transformDevProgramModule(
        environment,
        graphCache,
        url,
        id,
        cleanUrl,
        cleanId,
      );
      if (transformed.resourceUnsupported !== undefined) {
        unsupported ??= transformed.resourceUnsupported;
      }
      const source = projectModuleSpecifiers(transformed.code, url);
      const edges = new Map<string, string>();
      const validDeps: string[] = [];
      for (const { specifier: dependency } of source.edges) {
        if (!dependency.startsWith('/')) {
          unsupported ??= `plugin program import requires a portable producer: ${dependency}`;
          continue;
        }
        validDeps.push(dependency);
      }
      const visitedDeps = await Promise.all(
        validDeps.map(async (dependency) => [dependency, await visit(dependency)] as const),
      );
      for (const [dependency, target] of visitedDeps) edges.set(dependency, target);
      modules[filename] = source.rewrite((specifier) => {
        const target = edges.get(specifier);
        return target?.startsWith('modules/') ? `./${target.slice('modules/'.length)}` : target;
      });
      // JSON and foreign virtual modules are transformed under their original
      // producer IDs. Only final HTTP locators acquire this Host's session tag.
      responses.set(
        delivered,
        source.rewrite((specifier) => {
          const target = edges.get(specifier);
          return target?.startsWith('modules/') ? urls[target] : undefined;
        }),
      );
      return filename;
    })();
    pendingVisits.set(request, task);
    return task;
  };
  const entries = new Map<string, string>();
  const resolvedEntries = await Promise.all(
    [...selections].map(async ([key, url]) => [key, await visit(url)] as const),
  );
  for (const [key, filename] of resolvedEntries) entries.set(key, filename);
  unsupported ??= await verifyCapabilityProtection(
    server,
    environment,
    local,
    capabilities,
    moduleIds,
  );
  const sealed = unsupported
    ? undefined
    : preparePackProgramSelections(
        { modules, imports: packProgramImportIdentities(imports) },
        entries,
        'default',
      ).unwrap();
  return {
    responses,
    moduleIds,
    entries: [...new Set(entries.values())].sort(),
    archive: sealed
      ? { graph: sealed.graph, programs: Object.fromEntries(sealed.programs), imports, urls }
      : { error: unsupported },
  };
}

function editProgramQuery(url: string, keep: (part: string) => boolean, append?: string): string {
  const split = url.indexOf('?');
  if (split < 0) return append === undefined ? url : `${url}?${append}`;
  const query = url
    .slice(split + 1)
    .split('&')
    .filter(keep);
  if (append !== undefined) query.push(append);
  return url.slice(0, split) + (query.length ? `?${query.join('&')}` : '');
}

const isSemanticProgramQuery = (part: string) =>
  !/^t=\d+$/.test(part) && part !== 'import' && part !== 'import=';

/** Strip only Vite transport cache hints; semantic module queries stay intact. */
export function normalizeDevProgramUrl(url: string): string {
  return editProgramQuery(url, isSemanticProgramQuery);
}

export const devProgramSessionQuery = 'forgeax-program-session';

export function devProgramSession(url: string): string | null {
  if (!url.includes('?')) return null;
  return new URLSearchParams(url.slice(url.indexOf('?') + 1)).get(devProgramSessionQuery);
}

/** Session locators belong to this Host, never to the portable program graph. */
export function withDevProgramSession(url: string, session: string | null): string {
  const append =
    session === null ? undefined : `${devProgramSessionQuery}=${encodeURIComponent(session)}`;
  return editProgramQuery(
    url,
    (part) => !new URLSearchParams(part).has(devProgramSessionQuery),
    append,
  );
}

export const devProgramResourceMeta = 'forgeax.programResource';

/** Vite 8 producer evidence; preserve its code, filters and hook ordering. */
export function markDevProgramResources(plugins: readonly Plugin[]): void {
  for (const name of ['vite:asset', 'vite:worker', 'vite:wasm-helper']) {
    const plugin = plugins.find((plugin) => plugin.name === name);
    const hook = plugin?.load;
    if (!plugin || !hook) throw new TypeError(`Vite resource producer unavailable: ${name}`);
    const handler = typeof hook === 'function' ? hook : hook.handler;
    const wrapped: typeof handler = async function (...args) {
      const result = await handler.apply(this, args);
      if (
        result == null ||
        (name === 'vite:asset' && new URLSearchParams(args[0].split('?')[1]).has('raw'))
      )
        return result;
      return typeof result === 'string'
        ? { code: result, meta: { [devProgramResourceMeta]: name } }
        : { ...result, meta: { ...result.meta, [devProgramResourceMeta]: name } };
    };
    plugin.load = typeof hook === 'function' ? wrapped : { ...hook, handler: wrapped };
  }
  for (const name of ['vite:asset-import-meta-url', 'vite:worker-import-meta-url', 'vite:css']) {
    const plugin = plugins.find((plugin) => plugin.name === name);
    const hook = plugin?.transform;
    if (!plugin || !hook) throw new TypeError(`Vite resource producer unavailable: ${name}`);
    const handler = typeof hook === 'function' ? hook : hook.handler;
    const wrapped: typeof handler = async function (...args) {
      const result = await handler.apply(this, args);
      if (result == null) return result;
      return typeof result === 'string'
        ? { code: result, meta: { [devProgramResourceMeta]: name } }
        : { ...result, meta: { ...result.meta, [devProgramResourceMeta]: name } };
    };
    plugin.transform = typeof hook === 'function' ? wrapped : { ...hook, handler: wrapped };
  }
}
