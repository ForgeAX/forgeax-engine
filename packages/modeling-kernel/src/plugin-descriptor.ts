/**
 * Zero-dependency descriptor helper matching `@forgeax/engine-plugin/core`.
 * `@forgeax/modeling-kernel` must remain engine-agnostic (no `@forgeax/engine-*` deps).
 */
const PLUGIN_DESCRIPTOR = Symbol.for('forgeax.plugin.descriptor');

interface ModelingKernelPluginDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly realm: 'world' | 'render' | 'host' | 'shared';
  readonly capabilities?: readonly ('webgpu' | 'webgl2' | 'workers' | 'native-fs' | 'dom')[];
  readonly dependsOn?: readonly string[];
  readonly fallbackGroup?: string;
  readonly priority?: number;
  readonly origin?: 'engine' | 'project';
  readonly summary?: string;
}

export function attachModelingKernelDescriptor<T extends object>(
  descriptor: ModelingKernelPluginDescriptor,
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
    ...(descriptor.fallbackGroup !== undefined ? { fallbackGroup: descriptor.fallbackGroup } : {}),
    ...(descriptor.priority !== undefined ? { priority: descriptor.priority } : {}),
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
