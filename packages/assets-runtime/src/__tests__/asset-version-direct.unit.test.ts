import { describe, expect, it } from 'vitest';
import { AssetRegistry } from '../asset-registry.js';
import { runtimeAssets } from '../internal.js';

describe('AssetRecords.version direct result path', () => {
  it('matches revisionOf for live handles and preserves invalid/closed errors', () => {
    const assets = new AssetRegistry();
    const records = runtimeAssets(assets);
    const handle = assets
      .create({
        kind: 'material',
        passes: [{ name: 'Forward', program: { module: 'forgeax::default-unlit' } }],
      })
      .unwrap();

    const first = assets.revision(handle);
    expect(first.ok).toBe(true);
    expect(first.unwrap()).toBe(records.revisionOf(handle));

    assets
      .replace(handle, {
        kind: 'material',
        passes: [{ name: 'Forward', program: { module: 'forgeax::default-unlit' } }],
      })
      .unwrap();
    const second = assets.revision(handle);
    expect(second.ok).toBe(true);
    expect(second.unwrap()).toBeGreaterThan(first.unwrap());
    expect(second.unwrap()).toBe(records.revisionOf(handle));

    const missing = assets.revision(999999 as never);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('asset-reference-invalid');
      expect(missing.error.expected).toContain('a live reference owned by');
    }

    assets.release(handle);
    const released = assets.revision(handle);
    expect(released.ok).toBe(false);
    if (!released.ok) expect(released.error.code).toBe('asset-reference-invalid');

    assets.dispose();
    const closed = assets.revision(handle);
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.code).toBe('asset-owner-closed');
    }
  });

  it('observes staged replacement revision inside adoptClosure', () => {
    const assets = new AssetRegistry();
    const records = runtimeAssets(assets);
    const handle = assets
      .create({
        kind: 'material',
        passes: [{ name: 'Forward', program: { module: 'forgeax::default-unlit' } }],
      })
      .unwrap();
    const before = assets.revision(handle).unwrap();
    const adopted = records.adoptClosure(() => {
      const rev = assets.revision(handle);
      expect(rev.ok).toBe(true);
      expect(rev.unwrap()).toBe(before);
      return { ok: true, value: undefined } as never;
    });
    expect(adopted.ok).toBe(true);
    assets.dispose();
  });
});
