export const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function unknownField(
  value: Record<string, unknown>,
  allowed: readonly string[],
): string | undefined {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) return key;
  return undefined;
}

export function isFiniteF32(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(Math.fround(value));
}

export function isPosInt(value: unknown, max?: number): value is number {
  return (
    isFiniteF32(value) &&
    Number.isInteger(value) &&
    value > 0 &&
    (max === undefined || value <= max)
  );
}

export function isNonNegInt(value: unknown): value is number {
  return isFiniteF32(value) && Number.isInteger(value) && value >= 0;
}

export function isSafeNonNegInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isFiniteVec(value: unknown, size: 2): value is readonly [number, number];
export function isFiniteVec(value: unknown, size: 3): value is readonly [number, number, number];
export function isFiniteVec(value: unknown, size: number): value is readonly number[];
export function isFiniteVec(value: unknown, size: number): value is readonly number[] {
  return Array.isArray(value) && value.length === size && value.every(isFiniteF32);
}

export function isOrderedNonNegPair(value: unknown): value is readonly [number, number] {
  return isFiniteVec(value, 2) && value[0] >= 0 && value[0] <= value[1];
}
