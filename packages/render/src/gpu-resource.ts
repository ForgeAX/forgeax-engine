/// <reference types="@webgpu/types" />
import { err, ok, type Result } from '@forgeax/engine-types';

type DefinedKey<T, K extends keyof T> = undefined extends T[K] ? never : K;
type OptionalKey<T, K extends keyof T> = undefined extends T[K] ? K : never;

/** Copy own properties with defined values so cold/descriptor builders satisfy `exactOptionalPropertyTypes` without chained conditional spreads. */
export type DefinedProps<T extends object> = {
  [K in keyof T as DefinedKey<T, K>]: T[K];
} & {
  [K in keyof T as OptionalKey<T, K>]?: Exclude<T[K], undefined>;
};

export function definedProps<T extends object>(source: T): DefinedProps<T> {
  const out: Record<string, unknown> = {};
  for (const key in source) {
    const value = source[key];
    if (value !== undefined) out[key] = value;
  }
  return out as DefinedProps<T>;
}

/** Run a Result-returning sequence, short-circuiting on the first Err without touching unrelated throws. */
export function tryResult<T, E>(run: (u: <V>(result: Result<V, E>) => V) => T): Result<T, E> {
  const sentinel = {};
  let failed: E | undefined;
  try {
    return ok(
      run((result) => {
        if (!result.ok) {
          failed = result.error;
          throw sentinel;
        }
        return result.value;
      }),
    );
  } catch (thrown) {
    if (thrown === sentinel) return err(failed as E);
    throw thrown;
  }
}

/** Shared isotropic sampler descriptor for init-time resource setup. */
export function samplerDescriptor(
  label: string | undefined,
  filter: 'linear' | 'nearest' = 'linear',
  address: 'clamp-to-edge' | 'repeat' = 'clamp-to-edge',
): GPUSamplerDescriptor {
  return definedProps({
    label,
    magFilter: filter,
    minFilter: filter,
    mipmapFilter: filter,
    addressModeU: address,
    addressModeV: address,
    addressModeW: address,
  });
}
