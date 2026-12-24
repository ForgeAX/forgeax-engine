import { expect, it } from 'vitest';
import { KernelAssetBridgeCore, type KernelAssetBridgeRegistryLike } from '../asset-bridge-core.js';

function fixture() {
  const uploads: number[] = [];
  const source = {
    ensureTexture({ width }: { width: number }) {
      uploads.push(width);
      return { ok: true };
    },
    removeTexture() {},
  };
  let live = true;
  const registry = {
    revision: () => (live ? { ok: true, value: 7 } : { ok: false }),
  } as unknown as KernelAssetBridgeRegistryLike;
  type Args = ConstructorParameters<typeof KernelAssetBridgeCore>;
  const hooks = {
    copyAsset: () => ({
      ok: true,
      value: { kind: 'texture', encoding: 'ktx2', data: new Uint8Array(4) },
    }),
    transcodeEncodedTexture: async () => ({ width: 2, height: 1, data: new Uint8Array(8) }),
  };
  const bridge = new KernelAssetBridgeCore(
    source as unknown as Args[0],
    {} as Args[1],
    hooks as unknown as Args[2],
  );
  const sync = () => bridge.syncCoreTrackedRevisions(registry, () => undefined, 0);
  const begin = () => bridge.ensureCoreTexture(registry, 411 as never);
  return {
    uploads,
    bridge,
    sync,
    begin,
    retire: () => {
      live = false;
    },
  };
}

it('uploads a decoded texture on the next sync even without a second material lookup', async () => {
  const { bridge, uploads, begin, sync } = fixture();
  expect(begin()).toBe(411);
  expect(uploads).toEqual([1]);
  await Promise.resolve();
  await Promise.resolve();
  expect(bridge.hasPendingEncodedTextures()).toBe(true);
  sync();
  expect(uploads).toEqual([1, 2]);
  expect(bridge.hasPendingEncodedTextures()).toBe(false);
  sync();
  begin();
  expect(uploads).toEqual([1, 2]);
});

it('retires a placeholder if the asset disappears before the decoded upload', async () => {
  const { bridge, uploads, begin, sync, retire } = fixture();
  begin();
  retire();
  await Promise.resolve();
  await Promise.resolve();
  sync();
  expect(uploads).toEqual([1]);
  expect(bridge.hasPendingEncodedTextures()).toBe(false);
});

it('keeps the shared placeholder alive when another material looks up a decoded texture before sync', async () => {
  const { bridge, uploads, begin, sync } = fixture();
  expect(begin()).toBe(411);
  await Promise.resolve();
  await Promise.resolve();
  expect(begin()).toBe(411);
  expect(uploads).toEqual([1]);
  expect(bridge.hasPendingEncodedTextures()).toBe(true);
  sync();
  expect(uploads).toEqual([1, 2]);
  expect(bridge.hasPendingEncodedTextures()).toBe(false);
  begin();
  sync();
  expect(uploads).toEqual([1, 2]);
});
