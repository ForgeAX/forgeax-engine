import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { INITIAL_VERTEX_CAPACITY, MAX_VERTEX_CAPACITY, VERTEX_STRIDE_BYTES } from '../source';

it('keeps debug shape staging on the math-only path', () => {
  const source = readFileSync(new URL('../source.ts', import.meta.url), 'utf8');
  const entry = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  expect([...source.matchAll(/from ['"]([^'"]+)['"]/g)].map((match) => match[1])).toEqual([
    '@forgeax/engine-math',
  ]);
  expect([...entry.matchAll(/from ['"]([^'"]+)['"]/g)].map((match) => match[1])).toEqual([
    './source',
  ]);
});

describe('constant values (AC-08 / AC-09)', () => {
  it('INITIAL_VERTEX_CAPACITY === 1024', () => {
    expect(INITIAL_VERTEX_CAPACITY).toBe(1024);
  });

  it('MAX_VERTEX_CAPACITY === 1_000_000', () => {
    expect(MAX_VERTEX_CAPACITY).toBe(1_000_000);
  });

  it('VERTEX_STRIDE_BYTES === 16', () => {
    expect(VERTEX_STRIDE_BYTES).toBe(16);
  });
});
