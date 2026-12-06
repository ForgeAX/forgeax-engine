import type { ToolCapability, ToolCapabilityResolver } from './types.js';

const capabilityIdPattern = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

/** A static service identity. The value and its lifecycle remain Fiber-local. */
export function defineToolCapability<T>(id: string): ToolCapability<T> {
  if (!capabilityIdPattern.test(id)) {
    throw new TypeError(`Tool capability id must use a stable lower-case path: ${id}`);
  }
  return Object.freeze({ id }) as ToolCapability<T>;
}

export function createCapabilityResolver(
  resolve: <T>(capability: ToolCapability<T>) => T | undefined,
): ToolCapabilityResolver {
  return <T>(capability: ToolCapability<T>) => {
    const value = resolve(capability);
    return value === undefined ? undefined : { ok: true as const, value };
  };
}
