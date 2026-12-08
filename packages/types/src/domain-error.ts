export interface ErrorGuidance {
  readonly expected: string;
  readonly hint: string;
}

/** Native errors and transported records use the same three recovery fields. */
export function hasErrorGuidance<T>(
  value: T,
): value is T & ErrorGuidance & { readonly code: string } {
  if (value === null || typeof value !== 'object') return false;
  const fields = value as Record<string, unknown>;
  return (
    typeof fields.code === 'string' &&
    typeof fields.expected === 'string' &&
    typeof fields.hint === 'string'
  );
}

/** The public tables keep the order and guidance of their owning error codes. */
export function errorGuidanceTables<C extends string>(
  policy: Record<C, ErrorGuidance>,
  codes: readonly C[] = Object.keys(policy) as C[],
): {
  expected: Readonly<Record<C, string>>;
  hints: Readonly<Record<C, string>>;
} {
  const expected = {} as Record<C, string>;
  const hints = {} as Record<C, string>;
  for (const code of codes) {
    expected[code] = policy[code].expected;
    hints[code] = policy[code].hint;
  }
  return { expected, hints };
}

export interface ErrorFields<C extends string, D> extends ErrorGuidance {
  readonly code: C;
  readonly detail: D;
}

/** Shared storage and message format for native errors with Engine recovery guidance. */
export abstract class DomainError<Code extends string, Detail> extends Error {
  readonly code: Code;
  readonly expected: string;
  readonly hint: string;
  readonly detail?: Detail;

  protected constructor(
    name: string,
    code: Code,
    expected: string,
    hint: string,
    detail?: Detail,
    suffix = '',
  ) {
    super(`[${name} ${code}] expected: ${expected}; hint: ${hint}${suffix}`);
    this.name = name;
    this.code = code;
    this.expected = expected;
    this.hint = hint;
    if (detail !== undefined) this.detail = detail;
  }
}
