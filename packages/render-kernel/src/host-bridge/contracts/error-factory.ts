export interface StructuredRenderError<Code extends string> extends Error {
  readonly code: Code;
  readonly expected: string;
  readonly hint: string;
}
export interface StructuredRenderDetailError<Code extends string, Detail>
  extends StructuredRenderError<Code> {
  readonly detail: Detail;
}
export type RenderErrorConstructor<Args extends readonly unknown[], Instance extends Error> = new (
  ...args: Args
) => Instance;
type DetailText<D> = string | ((d: D) => string);
type PolicyEntry = { readonly expected: string; readonly hint: string; readonly message?: string };
type BuiltFields = Readonly<Record<'code' | 'message' | 'expected' | 'hint', string>> & {
  readonly detail?: unknown;
  readonly hasDetail?: boolean;
};
function makeErrorBase<Args extends readonly unknown[], Instance extends Error>(
  resolve: (name: string, args: readonly unknown[]) => BuiltFields,
): RenderErrorConstructor<Args, Instance> {
  return class extends Error {
    readonly code: string;
    readonly expected: string;
    readonly hint: string;
    constructor(...args: readonly unknown[]) {
      super('');
      const name = this.constructor.name,
        b = resolve(name, args);
      this.message = b.message;
      this.code = b.code;
      this.expected = b.expected;
      this.hint = b.hint;
      this.name = name;
      if (b.hasDetail) (this as unknown as { detail: unknown }).detail = b.detail;
    }
  } as unknown as RenderErrorConstructor<Args, Instance>;
}
export const defineStaticError = <const C extends string>(
  code: C,
  message: string,
  expected = code,
  hint = code,
): RenderErrorConstructor<[], StructuredRenderError<C>> =>
  makeErrorBase(() => ({ code, message, expected, hint }));
export function defineDetailError<const C extends string, D>(
  code: C,
  message: DetailText<D>,
  expected: DetailText<D> = code,
  hint: DetailText<D> = code,
  transform?: (d: D) => D,
): RenderErrorConstructor<[detail: D], StructuredRenderDetailError<C, D>> {
  const txt = (f: DetailText<D>, d: D) => (typeof f === 'function' ? f(d) : f);
  return makeErrorBase((_n, [raw]) => {
    const d = raw as D;
    return {
      code,
      message: txt(message, d),
      expected: txt(expected, d),
      hint: txt(hint, d),
      detail: transform ? transform(d) : d,
      hasDetail: true,
    };
  });
}
type DynBuilt<D> = Readonly<Record<'message' | 'expected' | 'hint', string>> & {
  readonly detail: D;
};
type StatBuilt<D> = {
  readonly message: string;
  readonly detail: D;
  readonly expected?: string;
  readonly hint?: string;
};
export function defineRenderError<const C extends string, A extends readonly unknown[], D>(
  code: C,
  build: (...args: A) => DynBuilt<D>,
): RenderErrorConstructor<A, StructuredRenderDetailError<C, D>>;
export function defineRenderError<const C extends string, A extends readonly unknown[], D>(
  code: C,
  expected: string,
  hint: string,
  build: (...args: A) => readonly [string, D] | StatBuilt<D>,
): RenderErrorConstructor<A, StructuredRenderDetailError<C, D>>;
export function defineRenderError<C extends string>(
  code: C,
  expOrBuild: string | ((...args: readonly unknown[]) => DynBuilt<unknown>),
  hint = code,
  statBuild?: (...args: readonly unknown[]) => readonly [string, unknown] | StatBuilt<unknown>,
): RenderErrorConstructor<never[], Error> {
  if (typeof expOrBuild === 'function')
    return makeErrorBase((_n, a) => ({ code, ...expOrBuild(...a), hasDetail: true }));
  return makeErrorBase((_n, a) => {
    const b = statBuild?.(...a);
    if (Array.isArray(b))
      return {
        code,
        message: b[0] as string,
        expected: expOrBuild,
        hint,
        detail: b[1],
        hasDetail: true,
      };
    const r = b as StatBuilt<unknown>;
    return {
      code,
      message: r.message,
      expected: r.expected ?? expOrBuild,
      hint: r.hint ?? hint,
      detail: r.detail,
      hasDetail: true,
    };
  });
}
export function definePolicyError<const P extends Readonly<Record<string, PolicyEntry>>>(
  policy: P,
): RenderErrorConstructor<[code: keyof P & string], StructuredRenderError<keyof P & string>>;
export function definePolicyError<const P extends Readonly<Record<string, PolicyEntry>>, D>(
  policy: P,
  spec: {
    readonly message: (c: keyof P & string, e: P[keyof P & string], d: D) => string;
    readonly transform?: (c: keyof P & string, e: P[keyof P & string], d: D) => D;
  },
): RenderErrorConstructor<
  [code: keyof P & string, detail: D],
  StructuredRenderDetailError<keyof P & string, D>
>;
export function definePolicyError<const P extends Readonly<Record<string, PolicyEntry>>>(
  policy: P,
  spec?: {
    readonly message: (c: string, e: PolicyEntry, d: unknown) => string;
    readonly transform?: (c: string, e: PolicyEntry, d: unknown) => unknown;
  },
): RenderErrorConstructor<never[], Error> {
  return makeErrorBase((name, [raw, d]) => {
    const c = raw as string,
      e = policy[c];
    if (!e) throw new Error(`unknown ${name} code: ${c}`);
    return {
      code: c,
      message: spec ? spec.message(c, e, d) : (e.message ?? `${c}: ${e.expected}`),
      expected: e.expected,
      hint: e.hint,
      ...(spec ? { detail: spec.transform ? spec.transform(c, e, d) : d, hasDetail: true } : {}),
    };
  });
}
