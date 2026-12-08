import { Buffer } from 'node:buffer';
import { expect, it, vi } from 'vitest';
import { decodeBase64, encodeBase64 } from '../base64';

it.each([
  0,
  1,
  2,
  3,
  255,
  8193,
  32769,
  1024 * 1024,
])('encodes the selected %i-byte view identically with host and portable codecs', (length) => {
  const storage = Uint8Array.from({ length: length + 9 }, (_, i) => (i * 71) & 255);
  const bytes = storage.subarray(3, length + 3);
  const expected = Buffer.from(bytes).toString('base64');
  expect(encodeBase64(bytes)).toBe(expected);
  Object.defineProperty(bytes, 'toBase64', { value: undefined });
  vi.stubGlobal('Buffer', undefined);
  vi.stubGlobal('btoa', undefined);
  try {
    expect(encodeBase64(bytes)).toBe(expected);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('decodes padded, unpadded and whitespace-separated bytes with the native and portable codecs', () => {
  const native = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
  try {
    for (const mode of ['host', 'portable']) {
      if (mode === 'portable')
        Object.defineProperty(Uint8Array, 'fromBase64', { configurable: true, value: undefined });
      for (const encoded of ['', 'QQ', 'Qf==', ' Q U I =\n', '/wAA']) {
        const expected = Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0));
        expect(decodeBase64(encoded)).toEqual(expected);
      }
      for (const invalid of ['A', 'A===', 'AA-_', 'AA=1', '∞']) {
        expect(() => decodeBase64(invalid)).toThrowError(
          expect.objectContaining({ name: 'InvalidCharacterError' }),
        );
      }
    }
  } finally {
    if (native) Object.defineProperty(Uint8Array, 'fromBase64', native);
    else Reflect.deleteProperty(Uint8Array, 'fromBase64');
  }
});
