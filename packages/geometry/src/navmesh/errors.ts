type NavigationFailure<Code extends string, Detail> = Readonly<{
  code: Code;
  expected: string;
  hint: string;
  detail: Detail;
}>;
export type NavigationError =
  | NavigationFailure<
      'navigation-projection-miss',
      {
        readonly position: readonly [number, number, number];
        readonly maxDistance: number;
      }
    >
  | NavigationFailure<
      'navigation-projection-limit',
      { readonly visited: number; readonly maxPolygons: number }
    >
  | NavigationFailure<
      'navigation-invalid-input',
      { readonly field: string; readonly value: unknown }
    >
  | NavigationFailure<
      'navigation-invalid-node',
      { readonly node: number; readonly nodeCount: number }
    >
  | NavigationFailure<
      'navigation-unreachable',
      { readonly start: number; readonly goal: number; readonly visited: number }
    >
  | NavigationFailure<
      'navigation-query-limit',
      {
        readonly start: number;
        readonly goal: number;
        readonly visited: number;
        readonly maxVisited: number;
      }
    >;
export type NavigationErrorCode = NavigationError['code'];

export function invalidInput(field: string, value: unknown, expected: string): NavigationError {
  return {
    code: 'navigation-invalid-input',
    detail: { field, value },
    expected,
    hint: `Correct ${field} before retrying.`,
  };
}
