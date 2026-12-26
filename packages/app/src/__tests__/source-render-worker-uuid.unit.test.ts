import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SourceRenderWorker } from '../execution/source-render-worker';

const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

afterEach(() => {
  if (originalCryptoDescriptor === undefined) {
    delete (globalThis as { crypto?: unknown }).crypto;
  } else {
    Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
  }
});

describe('SourceRenderWorker non-secure-context UUID fallback', () => {
  it('constructs cleanly when crypto.randomUUID is absent (e.g. non-HTTPS LAN HTTP)', () => {
    const getRandomValues = vi.fn((target: Uint8Array) => {
      for (let i = 0; i < target.length; i += 1) target[i] = (i * 29 + 7) & 0xff;
      return target;
    });
    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues },
      configurable: true,
      writable: true,
    });

    const world = new World();
    const assets = new AssetRegistry();
    const worker = new SourceRenderWorker(
      world,
      assets,
      {
        epoch: 1,
        width: 320,
        height: 180,
        devicePixelRatio: 1,
      } as ConstructorParameters<typeof SourceRenderWorker>[2],
      () => {},
    );
    expect(worker).toBeInstanceOf(SourceRenderWorker);
    expect(getRandomValues).toHaveBeenCalled();
  });
});
