import { MODELING_EXTENSION_NAME, type NativeExtensionRegistryLike } from './protocol';

const NATIVE_MODELING_REGISTRY_SYMBOL = Symbol.for(
  '@forgeax/modeling-kernel.nativeExtensionRegistry',
);

interface GlobalForgeaxNativeExtSurface {
  readonly extHas?: (name: string) => boolean;
  readonly extInvoke?: (
    name: string,
    method: string,
    payload?: ArrayBufferView | ArrayBuffer,
  ) => Uint8Array;
  readonly extLoadLibrary?: (libraryPath: string) => string;
  readonly extUnregister?: (name: string) => boolean;
}

const nativeModelingSlot = () =>
  globalThis as unknown as {
    [NATIVE_MODELING_REGISTRY_SYMBOL]?: NativeExtensionRegistryLike;
    __forgeaxNative?: GlobalForgeaxNativeExtSurface;
  };

let cachedAutoSurfaceRef: GlobalForgeaxNativeExtSurface | undefined;
let cachedAutoRegistry: NativeExtensionRegistryLike | undefined;

function buildAutoRegistry(
  cabi: GlobalForgeaxNativeExtSurface,
): NativeExtensionRegistryLike | undefined {
  const { extHas, extInvoke } = cabi;
  if (typeof extHas !== 'function' || typeof extInvoke !== 'function') {
    return undefined;
  }
  return {
    has: (name) => extHas(name),
    invoke: (name, method, payload) => extInvoke(name, method, payload),
  };
}

/**
 * Explicitly install or clear the process-wide `NativeExtensionRegistry` used by
 * `@forgeax/modeling-kernel` to route `FXM1` / `FXP1` and domain RPC calls through
 * `"forgeax.modeling"` (`forgeax_ext_abi.h`).
 */
export function setNativeModelingExtensionRegistry(
  registry: NativeExtensionRegistryLike | undefined,
): void {
  const slot = nativeModelingSlot();
  if (registry === undefined) {
    delete slot[NATIVE_MODELING_REGISTRY_SYMBOL];
  } else {
    slot[NATIVE_MODELING_REGISTRY_SYMBOL] = registry;
  }
}

/**
 * Return the explicitly installed `NativeExtensionRegistry`, or auto-detect the Zero-Node
 * V8 Host `globalThis.__forgeaxNative` extension SPI when available.
 */
export function getNativeModelingExtensionRegistry(): NativeExtensionRegistryLike | undefined {
  const slot = nativeModelingSlot();
  const explicit = slot[NATIVE_MODELING_REGISTRY_SYMBOL];
  if (explicit !== undefined) return explicit;

  const cabi = slot.__forgeaxNative;
  if (!cabi || typeof cabi !== 'object') return undefined;
  if (cachedAutoSurfaceRef !== cabi) {
    cachedAutoSurfaceRef = cabi;
    cachedAutoRegistry = buildAutoRegistry(cabi);
  }
  return cachedAutoRegistry;
}

/** Return `true` when the `"forgeax.modeling"` native extension is currently registered. */
export function hasNativeModelingExtension(extensionName = MODELING_EXTENSION_NAME): boolean {
  return getNativeModelingExtensionRegistry()?.has(extensionName) === true;
}
