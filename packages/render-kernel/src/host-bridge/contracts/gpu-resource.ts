type DefinedKey<T, K extends keyof T> = undefined extends T[K] ? never : K;
type OptionalKey<T, K extends keyof T> = undefined extends T[K] ? K : never;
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
