/**
 * Zero-dependency descriptor helper matching `@forgeax/engine-plugin/core`.
 * `@forgeax/engine-pack` sits below `@forgeax/engine-plugin` in the package DAG
 * (`plugin -> pack -> codec -> types`), so using the shared global symbol keeps
 * `readPluginDescriptor()` and `inspectPluginTree()` uniform without a cycle.
 */
const PLUGIN_DESCRIPTOR = Symbol.for('forgeax.plugin.descriptor');

interface PackPluginDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly realm: 'world' | 'render' | 'host' | 'shared';
  readonly capabilities?: readonly ('webgpu' | 'webgl2' | 'workers' | 'native-fs' | 'dom')[];
  readonly dependsOn?: readonly string[];
  readonly origin?: 'engine' | 'project';
  readonly summary?: string;
}

export function attachPackPluginDescriptor<T extends object>(
  descriptor: PackPluginDescriptor,
  plugin: T,
): T {
  const frozen = Object.freeze({
    id: descriptor.id,
    displayName: descriptor.displayName,
    realm: descriptor.realm,
    ...(descriptor.capabilities !== undefined
      ? { capabilities: Object.freeze([...descriptor.capabilities]) }
      : {}),
    ...(descriptor.dependsOn !== undefined
      ? { dependsOn: Object.freeze([...descriptor.dependsOn]) }
      : {}),
    ...(descriptor.origin !== undefined ? { origin: descriptor.origin } : {}),
    ...(descriptor.summary !== undefined ? { summary: descriptor.summary } : {}),
  });
  Object.defineProperty(plugin, PLUGIN_DESCRIPTOR, {
    value: frozen,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  const apply = (plugin as { readonly apply?: unknown }).apply;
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
  return plugin;
}
