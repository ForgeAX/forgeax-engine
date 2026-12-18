// pick-errors.test-d.ts — PickError code-owner and closed-union declaration guard.
//
// The guard proves the package barrel keeps the public PickErrorCode projection
// equal to the PickError.code owner, rejects an invalid literal, and remains
// exhaustively switchable without a `default` arm. Adding a member later without
// extending the switch breaks the declaration typecheck.
//
// The closed union the picking barrel exports is covered:
//   - PickErrorCode  — single member ('camera-component-missing'), thrown by pick().
//
// Charter P3 (tension): closed unions must retain zero-loss exhaustive-switch
// capability across the package boundary — this file is the compile-time proof.

// (b) external-consumer import path: the type resolves from the package barrel.
import type { PickError, PickErrorCode } from '@forgeax/engine-runtime/picking';
import { expectTypeOf, test } from 'vitest';

function assertNever(_x: never): never {
  throw new Error('exhaustive');
}

// PickErrorCode exhaustive switch, no default — assertNever traps a future
// member that is added without extending this switch.
function describePickErrorCode(code: PickErrorCode): string {
  switch (code) {
    case 'camera-component-missing':
      return 'camera missing';
    default:
      return assertNever(code);
  }
}

// Compile-time exhaustiveness (run-time noop).
test('PickErrorCode derives the exact closed surface from PickError', () => {
  expectTypeOf<PickErrorCode>().toEqualTypeOf<PickError['code']>();
  expectTypeOf<PickErrorCode>().toEqualTypeOf<'camera-component-missing'>();

  const acceptPickErrorCode = (code: PickErrorCode): void => {
    void code;
  };
  acceptPickErrorCode('camera-component-missing');
  // @ts-expect-error invalid codes must not be accepted.
  acceptPickErrorCode('not-a-pick-error');

  // Compile-time exhaustiveness (run-time noop).
  void describePickErrorCode;
});
