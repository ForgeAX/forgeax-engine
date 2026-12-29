import type { EnvWorldRead } from './env-sync.js';

/** Skylight and skybox share the same priority for asset and GPU-generated environments. */
export function resolveEnvironmentHandle(equirect: unknown, generatedEquirect: unknown): number {
  const asset = Number(equirect);
  if (asset > 0) return asset;
  const generated = Number(generatedEquirect);
  return generated > 0 ? generated : 0;
}

export function readEnvironmentHandle(
  read: Pick<EnvWorldRead, 'getFieldValue'>,
  entity: unknown,
  component: unknown,
): number {
  return resolveEnvironmentHandle(
    read.getFieldValue(entity, component, 'equirect'),
    read.getFieldValue(entity, component, 'generatedEquirect'),
  );
}
