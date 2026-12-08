/** Machine-readable structured Error contract without a detail payload. */
export interface StructuredRenderError<Code extends string> extends Error {
  readonly code: Code;
  readonly expected: string;
  readonly hint: string;
}

/** Machine-readable structured Error contract with a typed detail payload. */
export interface StructuredRenderDetailError<Code extends string, Detail>
  extends StructuredRenderError<Code> {
  readonly detail: Detail;
}

export type RenderErrorConstructor<Args extends readonly unknown[], Instance extends Error> = new (
  ...args: Args
) => Instance;

type DetailText<Detail> = string | ((detail: Detail) => string);
type PolicyEntry = { readonly expected: string; readonly hint: string; readonly message?: string };
type BuiltFields = {
  readonly code: string;
  readonly message: string;
  readonly expected: string;
  readonly hint: string;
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
      const name = this.constructor.name;
      const built = resolve(name, args);
      this.message = built.message;
      this.code = built.code;
      this.expected = built.expected;
      this.hint = built.hint;
      if (built.hasDetail) (this as unknown as { detail: unknown }).detail = built.detail;
      this.name = name;
    }
  } as unknown as RenderErrorConstructor<Args, Instance>;
}

/** Define a zero-arg Error base class without a `detail` payload. */
export function defineStaticError<const Code extends string>(
  code: Code,
  message: string,
  expected: string,
  hint: string,
): RenderErrorConstructor<[], StructuredRenderError<Code>> {
  return makeErrorBase(() => ({ code, message, expected, hint }));
}

/** Define a typed Error base class whose sole constructor argument is its structured `detail`. */
export function defineDetailError<const Code extends string, Detail>(
  code: Code,
  message: DetailText<Detail>,
  expected: DetailText<Detail>,
  hint: DetailText<Detail>,
  transform?: (detail: Detail) => Detail,
): RenderErrorConstructor<[detail: Detail], StructuredRenderDetailError<Code, Detail>> {
  const text = (field: DetailText<Detail>, detail: Detail): string =>
    typeof field === 'function' ? field(detail) : field;
  return makeErrorBase((_name, [raw]) => {
    const detail = raw as Detail;
    return {
      code,
      message: text(message, detail),
      expected: text(expected, detail),
      hint: text(hint, detail),
      detail: transform ? transform(detail) : detail,
      hasDetail: true,
    };
  });
}

type DynamicBuilt<Detail> = {
  readonly message: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Detail;
};
type StaticBuilt<Detail> = {
  readonly message: string;
  readonly detail: Detail;
  readonly expected?: string;
  readonly hint?: string;
};

/** Define a typed Error base class with arbitrary constructor arguments and a `detail` payload. */
export function defineRenderError<
  const Code extends string,
  Args extends readonly unknown[],
  Detail,
>(
  code: Code,
  build: (...args: Args) => DynamicBuilt<Detail>,
): RenderErrorConstructor<Args, StructuredRenderDetailError<Code, Detail>>;
export function defineRenderError<
  const Code extends string,
  Args extends readonly unknown[],
  Detail,
>(
  code: Code,
  expected: string,
  hint: string,
  build: (...args: Args) => readonly [string, Detail] | StaticBuilt<Detail>,
): RenderErrorConstructor<Args, StructuredRenderDetailError<Code, Detail>>;
export function defineRenderError<Code extends string>(
  code: Code,
  expectedOrBuild: string | ((...args: readonly unknown[]) => DynamicBuilt<unknown>),
  hint?: string,
  staticBuild?: (...args: readonly unknown[]) => readonly [string, unknown] | StaticBuilt<unknown>,
): RenderErrorConstructor<never[], Error> {
  if (typeof expectedOrBuild === 'function') {
    return makeErrorBase((_name, args) => ({ code, ...expectedOrBuild(...args), hasDetail: true }));
  }
  return makeErrorBase((_name, args) => {
    const built = staticBuild?.(...args);
    if (Array.isArray(built)) {
      return {
        code,
        message: built[0] as string,
        expected: expectedOrBuild,
        hint: hint ?? '',
        detail: built[1],
        hasDetail: true,
      };
    }
    const record = built as StaticBuilt<unknown>;
    return {
      code,
      message: record.message,
      expected: record.expected ?? expectedOrBuild,
      hint: record.hint ?? hint ?? '',
      detail: record.detail,
      hasDetail: true,
    };
  });
}

/** Define a typed Error base class backed by a closed code-keyed policy table. */
export function definePolicyError<const Policy extends Readonly<Record<string, PolicyEntry>>>(
  policy: Policy,
): RenderErrorConstructor<
  [code: keyof Policy & string],
  StructuredRenderError<keyof Policy & string>
>;
export function definePolicyError<
  const Policy extends Readonly<Record<string, PolicyEntry>>,
  Detail,
>(
  policy: Policy,
  spec: {
    readonly message: (
      code: keyof Policy & string,
      entry: Policy[keyof Policy & string],
      detail: Detail,
    ) => string;
    readonly transform?: (
      code: keyof Policy & string,
      entry: Policy[keyof Policy & string],
      detail: Detail,
    ) => Detail;
  },
): RenderErrorConstructor<
  [code: keyof Policy & string, detail: Detail],
  StructuredRenderDetailError<keyof Policy & string, Detail>
>;
export function definePolicyError<const Policy extends Readonly<Record<string, PolicyEntry>>>(
  policy: Policy,
  spec?: {
    readonly message: (code: string, entry: PolicyEntry, detail: unknown) => string;
    readonly transform?: (code: string, entry: PolicyEntry, detail: unknown) => unknown;
  },
): RenderErrorConstructor<never[], Error> {
  return makeErrorBase((name, [rawCode, detail]) => {
    const code = rawCode as string;
    const entry = policy[code];
    if (!entry) throw new Error(`unknown ${name} code: ${code}`);
    return {
      code,
      message: spec
        ? spec.message(code, entry, detail)
        : (entry.message ?? `${code}: ${entry.expected}`),
      expected: entry.expected,
      hint: entry.hint,
      ...(spec
        ? { detail: spec.transform ? spec.transform(code, entry, detail) : detail, hasDetail: true }
        : {}),
    };
  });
}
