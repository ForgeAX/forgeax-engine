import { expect, it } from 'vitest';
import { escapeCssIdentifier } from '../css.js';

it('serializes leading digits, controls, punctuation, and Unicode as CSS identifiers', () => {
  expect(escapeCssIdentifier('0:x')).toBe('\\30 \\:x');
  expect(escapeCssIdentifier('-2x')).toBe('-\\32 x');
  expect(escapeCssIdentifier('-')).toBe('\\-');
  expect(escapeCssIdentifier('a\0b\x1f')).toBe('a\ufffdb\\1f ');
  expect(escapeCssIdentifier('\u5730\u56fe-\u00e9')).toBe('\u5730\u56fe-\u00e9');
});
