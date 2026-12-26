import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRandomUuid } from '../internal/random-uuid.js';

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

function stubCrypto(value: unknown): void {
  Object.defineProperty(globalThis, 'crypto', {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  if (originalCryptoDescriptor === undefined) {
    delete (globalThis as { crypto?: unknown }).crypto;
  } else {
    Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
  }
});

describe('createRandomUuid', () => {
  it('delegates to native crypto.randomUUID when available in Secure Contexts', () => {
    const nativeUuid = vi.fn(() => '12345678-1234-4123-8123-123456789abc');
    stubCrypto({ randomUUID: nativeUuid });
    expect(createRandomUuid()).toBe('12345678-1234-4123-8123-123456789abc');
    expect(nativeUuid).toHaveBeenCalledOnce();
  });

  it('falls back to crypto.getRandomValues in non-secure HTTP contexts where randomUUID is absent', () => {
    const getRandomValues = vi.fn((target: Uint8Array) => {
      for (let i = 0; i < target.length; i += 1) target[i] = i * 17;
      return target;
    });
    stubCrypto({ getRandomValues });
    const id = createRandomUuid();
    expect(getRandomValues).toHaveBeenCalledOnce();
    expect(id).toMatch(UUID_V4_PATTERN);
  });

  it('falls back cleanly when globalThis.crypto is unavailable', () => {
    stubCrypto(undefined);
    const first = createRandomUuid();
    const second = createRandomUuid();
    expect(first).toMatch(UUID_V4_PATTERN);
    expect(second).toMatch(UUID_V4_PATTERN);
    expect(first).not.toBe(second);
  });
});
