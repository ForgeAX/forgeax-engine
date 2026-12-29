/**
 * Internal zero-dependency descriptor helper matching `@forgeax/engine-plugin/core`.
 *
 * `@forgeax/engine-codec` sits below `@forgeax/engine-plugin` in the package DAG
 * (`plugin -> pack -> codec -> types`), so importing `@forgeax/engine-plugin`
 * would introduce a circular workspace dependency. Attaching the identical
 * global symbol keeps `readPluginDescriptor()` and `inspectPluginTree()`
 * 100% consistent without breaking the DAG.
 */
const PLUGIN_DESCRIPTOR = Symbol.for('forgeax.plugin.descriptor');

export type CodecPluginCapability = 'webgpu' | 'webgl2' | 'workers' | 'native-fs' | 'dom';

export interface CodecPluginDescriptor {
  readonly id: string;
  readonly displayName: string;
  readonly realm: 'world' | 'render' | 'host' | 'shared';
  readonly capabilities?: readonly CodecPluginCapability[];
  readonly dependsOn?: readonly string[];
  readonly fallbackGroup?: string;
  readonly priority?: number;
  readonly origin?: 'engine' | 'project';
  readonly summary?: string;
}

function freezeCodecDescriptor(descriptor: CodecPluginDescriptor): CodecPluginDescriptor {
  return Object.freeze({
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
}

export function attachCodecPluginDescriptor<T extends object>(
  descriptor: CodecPluginDescriptor,
  plugin: T,
): T {
  const frozen = freezeCodecDescriptor(descriptor);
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
