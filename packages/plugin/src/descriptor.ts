import type { Context, Fiber, Plugin, RegistryService } from '@deepseek-ai/cordis';

/** Structural tier distinguishing L0 kernel capabilities from domain plugins. */
export type PluginTier = 'kernel' | 'domain';

/** Platform or runtime capability required by a described plugin. */
export type TargetCapability =
  | 'webgpu'
  | 'webgl2'
  | 'ray-query'
  | 'workers'
  | 'shared-array-buffer'
  | 'compute'
  | 'xr'
  | 'native-fs'
  | 'webaudio'
  | 'dom'
  | 'wechat-minigame';

/** Execution realm that owns a plugin's live Fiber. */
export type PluginRealm = 'world' | 'render' | 'host' | 'shared';

/** Provenance distinguishing Engine built-ins from project plugins. */
export type PluginOrigin = 'engine' | 'project';

/** Declarative metadata attached to a ForgeAX plugin without changing Cordis runtime semantics. */
export interface PluginDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly realm: PluginRealm;
  readonly tier?: PluginTier;
  readonly capabilities?: readonly TargetCapability[];
  readonly dependsOn?: readonly string[];
  readonly fallbackGroup?: string;
  readonly priority?: number;
  readonly children?: readonly string[];
  readonly origin?: PluginOrigin;
  readonly summary?: string;
}

/** Non-enumerable symbol key carrying a plugin's frozen descriptor. */
export const PLUGIN_DESCRIPTOR = Symbol.for('forgeax.plugin.descriptor');

/** Plugin augmented with a frozen descriptor under {@link PLUGIN_DESCRIPTOR}. */
export type DescribedPlugin<T extends object = object> = T & {
  readonly [PLUGIN_DESCRIPTOR]: PluginDescriptor;
};

const FIBER_STATES = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading'] as const;

/** Lowercase projection of Cordis `FiberState`. */
export type PluginFiberState = (typeof FIBER_STATES)[number];

/** Proxy-safe snapshot of one live Cordis Fiber and its nested descendants. */
export interface PluginFiberNode {
  readonly uid: number | null;
  readonly parentUid: number | null;
  readonly name: string;
  readonly state: PluginFiberState;
  readonly descriptor?: PluginDescriptor;
  readonly inject: readonly string[];
  readonly provides: readonly string[];
  readonly children: readonly PluginFiberNode[];
}

/** Snapshot of all live Cordis Fibers reachable from a Context root. */
export interface PluginTreeSnapshot {
  readonly roots: readonly PluginFiberNode[];
  readonly flat: readonly PluginFiberNode[];
}

function safeGet<T>(target: unknown, key: PropertyKey): T | undefined {
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) {
    return undefined;
  }
  try {
    return (target as Record<PropertyKey, unknown>)[key] as T | undefined;
  } catch {
    return undefined;
  }
}

function freezeDescriptor(descriptor: PluginDescriptor): PluginDescriptor {
  const cloned: PluginDescriptor = {
    id: descriptor.id,
    displayName: descriptor.displayName,
    realm: descriptor.realm,
    tier: descriptor.tier ?? 'domain',
    ...(descriptor.capabilities !== undefined
      ? { capabilities: Object.freeze([...descriptor.capabilities]) }
      : {}),
    ...(descriptor.dependsOn !== undefined
      ? { dependsOn: Object.freeze([...descriptor.dependsOn]) }
      : {}),
    ...(descriptor.fallbackGroup !== undefined ? { fallbackGroup: descriptor.fallbackGroup } : {}),
    ...(descriptor.priority !== undefined ? { priority: descriptor.priority } : {}),
    ...(descriptor.children !== undefined
      ? { children: Object.freeze([...descriptor.children]) }
      : {}),
    ...(descriptor.origin !== undefined ? { origin: descriptor.origin } : {}),
    ...(descriptor.summary !== undefined ? { summary: descriptor.summary } : {}),
  };
  return Object.freeze(cloned);
}

function toCapabilitySet(
  available: ReadonlySet<TargetCapability> | readonly TargetCapability[],
): ReadonlySet<TargetCapability> {
  return available instanceof Set ? available : new Set(available);
}

/** Validate, clone, deep-freeze, and attach a descriptor non-enumerably to a plugin. */
export function definePlugin<T extends object>(
  descriptor: PluginDescriptor,
  plugin: T,
): DescribedPlugin<T> {
  if (typeof descriptor.id !== 'string' || descriptor.id.trim().length === 0) {
    throw new TypeError('Plugin descriptor id must be a non-empty string.');
  }
  if (typeof descriptor.displayName !== 'string' || descriptor.displayName.trim().length === 0) {
    throw new TypeError('Plugin descriptor displayName must be a non-empty string.');
  }
  const frozen = freezeDescriptor(descriptor);
  Object.defineProperty(plugin, PLUGIN_DESCRIPTOR, {
    value: frozen,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  if (typeof plugin === 'object' && plugin !== null) {
    if (!('name' in plugin) && Object.isExtensible(plugin)) {
      Object.defineProperty(plugin, 'name', {
        value: frozen.id,
        enumerable: true,
        configurable: true,
        writable: false,
      });
    }
    const apply = safeGet<unknown>(plugin, 'apply');
    if (
      typeof apply === 'function' &&
      Object.isExtensible(apply) &&
      !Object.hasOwn(apply, PLUGIN_DESCRIPTOR)
    ) {
      Object.defineProperty(apply, PLUGIN_DESCRIPTOR, {
        value: frozen,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
  }
  return plugin as DescribedPlugin<T>;
}

/** Read a plugin descriptor safely without triggering throwing getters or Proxy traps. */
export function readPluginDescriptor(plugin: unknown): PluginDescriptor | undefined {
  const candidate = safeGet<unknown>(plugin, PLUGIN_DESCRIPTOR);
  if (candidate === null || typeof candidate !== 'object') return undefined;
  const id = safeGet<unknown>(candidate, 'id');
  const displayName = safeGet<unknown>(candidate, 'displayName');
  const realm = safeGet<unknown>(candidate, 'realm');
  if (typeof id !== 'string' || typeof displayName !== 'string' || typeof realm !== 'string') {
    return undefined;
  }
  return candidate as PluginDescriptor;
}

/** Return true when every capability declared by the descriptor is present in `available`. */
export function isPluginSupportedByCapabilities(
  descriptor: Pick<PluginDescriptor, 'capabilities'>,
  available: ReadonlySet<TargetCapability> | readonly TargetCapability[],
): boolean {
  const required = descriptor.capabilities;
  if (!required || required.length === 0) return true;
  const availableSet = toCapabilitySet(available);
  for (const capability of required) {
    if (!availableSet.has(capability)) return false;
  }
  return true;
}

/**
 * Filter described plugins by available capabilities and keep only the highest-priority
 * surviving plugin per `fallbackGroup` (ties break by first occurrence). Undescribed
 * plugins pass through untouched in their original order.
 */
export function selectFallbackPlugin<T>(
  plugins: readonly T[],
  available: ReadonlySet<TargetCapability> | readonly TargetCapability[],
): readonly T[] {
  const availableSet = toCapabilitySet(available);
  const candidates: Array<{
    readonly plugin: T;
    readonly fallbackGroup: string | undefined;
  }> = [];
  const winners = new Map<string, { index: number; priority: number }>();

  for (const plugin of plugins) {
    const descriptor = readPluginDescriptor(plugin);
    if (!descriptor) {
      candidates.push({ plugin, fallbackGroup: undefined });
      continue;
    }
    if (!isPluginSupportedByCapabilities(descriptor, availableSet)) continue;
    const index = candidates.length;
    const group =
      descriptor.fallbackGroup && descriptor.fallbackGroup.length > 0
        ? descriptor.fallbackGroup
        : undefined;
    candidates.push({ plugin, fallbackGroup: group });
    if (group !== undefined) {
      const priority = descriptor.priority ?? 0;
      const current = winners.get(group);
      if (!current || priority > current.priority) {
        winners.set(group, { index, priority });
      }
    }
  }

  const selected: T[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const entry = candidates[i];
    if (!entry) continue;
    if (entry.fallbackGroup === undefined || winners.get(entry.fallbackGroup)?.index === i) {
      selected.push(entry.plugin);
    }
  }
  return selected;
}

/** Filter plugins by target capabilities and fallback priority, then mount each onto a Cordis Context. */
export async function mountPlugins<T extends Plugin>(
  ctx: Context,
  plugins: readonly T[],
  capabilities?: ReadonlySet<TargetCapability> | readonly TargetCapability[],
): Promise<readonly T[]> {
  const selected =
    capabilities !== undefined ? selectFallbackPlugin(plugins, capabilities) : [...plugins];
  for (const plugin of selected) {
    await ctx.plugin(plugin as Plugin);
  }
  return selected;
}

function collectFibers(root: Context): Set<Fiber> {
  const fibers = new Set<Fiber>();
  const queue: Fiber[] = [];
  const enqueue = (fiber: Fiber | undefined): void => {
    if (!fiber || fibers.has(fiber)) return;
    fibers.add(fiber);
    queue.push(fiber);
  };

  enqueue(safeGet<Fiber>(root, 'fiber'));

  const registry = safeGet<RegistryService>(root, 'registry');
  if (registry) {
    try {
      for (const runtime of registry.values()) {
        const runtimeFibers = safeGet<Iterable<Fiber>>(runtime, 'fibers');
        if (!runtimeFibers) continue;
        for (const fiber of runtimeFibers) {
          enqueue(fiber);
        }
      }
    } catch {
      // Ignore registry proxy/iteration failures so inspection remains non-throwing.
    }
  }

  for (let i = 0; i < queue.length; i++) {
    const fiber = queue[i];
    const parent = safeGet<Context>(fiber, 'parent');
    const parentFiber = safeGet<Fiber>(parent, 'fiber');
    if (parentFiber && parentFiber !== fiber) {
      enqueue(parentFiber);
    }
  }

  return fibers;
}

function collectProvidesByFiber(root: Context): Map<Fiber, string[]> {
  const providesByFiber = new Map<Fiber, Set<string>>();
  const reflect = safeGet<Record<PropertyKey, unknown>>(root, 'reflect');
  const store = safeGet<Record<PropertyKey, unknown>>(reflect, 'store');
  if (!store) return new Map();

  let keys: PropertyKey[];
  try {
    keys = Reflect.ownKeys(store);
  } catch {
    return new Map();
  }

  for (const key of keys) {
    const impl = safeGet<Record<PropertyKey, unknown>>(store, key);
    const owner = safeGet<Fiber>(impl, 'fiber');
    const name = safeGet<unknown>(impl, 'name');
    if (!owner || typeof name !== 'string') continue;
    let names = providesByFiber.get(owner);
    if (!names) {
      names = new Set<string>();
      providesByFiber.set(owner, names);
    }
    names.add(name);
  }

  const result = new Map<Fiber, string[]>();
  for (const [owner, names] of providesByFiber) {
    result.set(owner, [...names].sort());
  }
  return result;
}

function resolveFiberInject(fiber: Fiber): readonly string[] {
  const inject = safeGet<Record<string, unknown>>(fiber, 'inject');
  if (!inject || typeof inject !== 'object') return [];
  try {
    return Object.keys(inject);
  } catch {
    return [];
  }
}

function resolveFiberDescriptor(runtime: Plugin.Runtime | null): PluginDescriptor | undefined {
  if (!runtime) return undefined;
  return (
    readPluginDescriptor(safeGet<unknown>(runtime, 'callback')) ?? readPluginDescriptor(runtime)
  );
}

function resolveFiberName(
  uid: number | null,
  runtime: Plugin.Runtime | null,
  descriptor: PluginDescriptor | undefined,
): string {
  const runtimeName = safeGet<unknown>(runtime, 'name');
  if (typeof runtimeName === 'string' && runtimeName.length > 0) return runtimeName;
  if (descriptor) return descriptor.id;
  return uid === 0 ? '<root>' : '<anonymous>';
}

function resolveFiberState(fiber: Fiber): PluginFiberState {
  const rawState = safeGet<unknown>(fiber, 'state');
  if (typeof rawState === 'number') {
    return FIBER_STATES[rawState] ?? 'failed';
  }
  return 'failed';
}

function flattenNodes(roots: readonly PluginFiberNode[]): PluginFiberNode[] {
  const flat: PluginFiberNode[] = [];
  const visit = (node: PluginFiberNode): void => {
    flat.push(node);
    for (const child of node.children) {
      visit(child);
    }
  };
  for (const root of roots) {
    visit(root);
  }
  return flat;
}

/**
 * Inspect the live Cordis Fiber tree rooted at `ctx.root` without triggering throwing
 * Context Proxy traps on uninjected services.
 */
export function inspectPluginTree(ctx: Context): PluginTreeSnapshot {
  const root = safeGet<Context>(ctx, 'root') ?? ctx;
  const fibers = collectFibers(root);
  const providesByFiber = collectProvidesByFiber(root);

  const mutableNodes = new Map<
    Fiber,
    Omit<PluginFiberNode, 'children'> & { readonly children: PluginFiberNode[] }
  >();
  const parentByFiber = new Map<Fiber, Fiber | null>();

  for (const fiber of fibers) {
    const uid = safeGet<number | null>(fiber, 'uid') ?? null;
    const parent = safeGet<Context>(fiber, 'parent');
    const candidateParent = safeGet<Fiber>(parent, 'fiber');
    const parentFiber =
      candidateParent && candidateParent !== fiber && fibers.has(candidateParent)
        ? candidateParent
        : null;
    const parentUid = parentFiber ? (safeGet<number | null>(parentFiber, 'uid') ?? null) : null;
    const runtime = safeGet<Plugin.Runtime | null>(fiber, 'runtime') ?? null;
    const descriptor = resolveFiberDescriptor(runtime);

    mutableNodes.set(fiber, {
      uid,
      parentUid,
      name: resolveFiberName(uid, runtime, descriptor),
      state: resolveFiberState(fiber),
      ...(descriptor ? { descriptor } : {}),
      inject: resolveFiberInject(fiber),
      provides: providesByFiber.get(fiber) ?? [],
      children: [],
    });
    parentByFiber.set(fiber, parentFiber);
  }

  const roots: PluginFiberNode[] = [];
  for (const [fiber, node] of mutableNodes) {
    const parentFiber = parentByFiber.get(fiber);
    const parentNode = parentFiber ? mutableNodes.get(parentFiber) : undefined;
    if (parentNode) {
      parentNode.children.push(node);
    } else {
      roots.push(node);
    }
  }

  return {
    roots,
    flat: flattenNodes(roots),
  };
}
