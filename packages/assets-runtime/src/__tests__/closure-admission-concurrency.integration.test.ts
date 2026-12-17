import { AssetError, type CatalogEntry, err, ok } from '@forgeax/engine-types';
import { expect, it, onTestFinished, vi } from 'vitest';
import { defineAssetKind } from '../asset-kind';
import { AssetRegistry } from '../asset-registry';
import { createCatalogSource } from '../catalog-source';
import { defined } from './assert-defined';
import { catalogPack } from './fixtures/catalog-pack';

const kind = defineAssetKind<{ value: number }>('closure-value');
const guid = (index: number) => `00000000-0000-7000-8000-${String(index).padStart(12, '0')}`;
const index = (id: string) => Number(id.slice(-12));

/** Named gates: an operation waits at its key until the test opens it. */
function gates() {
  const open = new Map<number, () => void>();
  const started: number[] = [];
  let inFlight = 0;
  let peak = 0;
  return {
    started,
    get peak() {
      return peak;
    },
    async pass(key: number) {
      started.push(key);
      peak = Math.max(peak, ++inFlight);
      await new Promise<void>((resolve) => open.set(key, resolve));
      inFlight -= 1;
    },
    open(...keys: number[]) {
      for (const key of keys) defined(open.get(key))();
    },
    /** Open every gate as its operation arrives, until `settled` resolves. */
    async drain(settled: Promise<unknown>) {
      let done = false;
      void settled.finally(() => {
        done = true;
      });
      while (!done) {
        for (const [key, resolve] of open) {
          open.delete(key);
          resolve();
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    },
  };
}

/**
 * One Pack per asset. `refs` maps an asset to its references; `onDemand` rows
 * are declared without a publication and produced by the source's `get`.
 */
function closure(
  refs: Record<number, number[]>,
  options: {
    onDemand?: number[];
    maxConcurrentReads?: number;
    fail?: number[];
    /** Runs inside a production, after its gate opens. */
    during?: (key: number, assets: AssetRegistry) => Promise<void>;
  } = {},
) {
  const packs = new Map<string, unknown>();
  const published = new Map<number, CatalogEntry>();
  for (const [key, children] of Object.entries(refs)) {
    const packageUrl = `https://fixture.invalid/${key}.pack.json`;
    const { pack, rows } = catalogPack(
      [
        {
          guid: guid(Number(key)),
          kind: kind.kind,
          refs: children.map(guid),
          artifacts: {},
          payload: { value: Number(key) },
        },
      ],
      { sourcePath: `${key}.pack`, packageUrl },
    );
    packs.set(packageUrl, pack);
    published.set(Number(key), defined(rows[0]));
  }
  const entries = [...published].map(([key, row]): CatalogEntry => {
    if (!options.onDemand?.includes(key)) return row;
    const { publication: _publication, ...declared } = row;
    return { ...declared, lifecycle: 'missing' };
  });
  const reads = gates();
  const productions = gates();
  const produced: number[] = [];
  const assets = new AssetRegistry({
    catalog: {
      ...createCatalogSource({ entries, fetch: async (url) => Response.json(packs.get(url)) }),
      async get(id: string) {
        const key = index(id);
        produced.push(key);
        await productions.pass(key);
        await options.during?.(key, assets);
        if (options.fail?.includes(key))
          return err(
            new AssetError({
              code: 'asset-not-found',
              expected: `production ${key}`,
              hint: `repair ${key}`,
              detail: { guid: id },
            }),
          );
        return ok([defined(published.get(key))]);
      },
    },
    ...(options.maxConcurrentReads === undefined
      ? {}
      : { maxConcurrentReads: options.maxConcurrentReads }),
  });
  onTestFinished(() => assets.dispose());
  assets.installDecoder(kind, {
    decode: async ({ envelope }) => {
      await reads.pass(index(envelope.guid));
      return { ok: true as const, value: envelope.payload as { value: number } };
    },
  });
  return { assets, reads, productions, produced, load: () => assets.load(guid(0), kind) };
}

const leaves = (count: number) => Array.from({ length: count }, (_, at) => at + 1);
const fanOut = (count: number) =>
  Object.fromEntries([[0, leaves(count)], ...leaves(count).map((leaf) => [leaf, []])]);

it.each([
  [undefined, 8],
  [4, 4],
])('reads the siblings of any root together, up to %s permits', async (maxConcurrentReads, bound) => {
  const f = closure(fanOut(12), maxConcurrentReads === undefined ? {} : { maxConcurrentReads });
  const loading = f.load();
  await vi.waitFor(() => expect(f.reads.started).toEqual([0]));
  f.reads.open(0);
  await vi.waitFor(() => expect(f.reads.started).toHaveLength(1 + bound));
  await f.reads.drain(loading);
  expect((await loading).ok).toBe(true);
  expect(f.reads.started).toHaveLength(13);
  expect(f.reads.peak).toBe(bound);
});

it('produces sibling rows together and shares a row that a second path reaches', async () => {
  // 1 and 2 both reference 3, whose production is still in flight when the
  // second path reaches it.
  const f = closure({ 0: [1, 2], 1: [3], 2: [3], 3: [] }, { onDemand: [1, 2, 3] });
  const loading = f.load();
  await vi.waitFor(() => expect(f.productions.started).toEqual([1, 2]));
  f.productions.open(1);
  await vi.waitFor(() => expect(f.productions.started).toEqual([1, 2, 3]));
  f.productions.open(2);
  await new Promise((resolve) => setTimeout(resolve, 0));
  f.productions.open(3);
  await f.reads.drain(loading);
  expect(await loading).toMatchObject({ ok: true });
  expect(f.produced).toEqual([1, 2, 3]);
});

it('admits a reference cycle without waiting on itself', async () => {
  const f = closure({ 0: [1], 1: [0] }, { onDemand: [1] });
  const loading = f.load();
  await Promise.all([f.productions.drain(loading), f.reads.drain(loading)]);
  // Admission completes; the Registry then rejects the eager cycle as it always has.
  expect(await loading).toMatchObject({ ok: false, error: { code: 'asset-reference-invalid' } });
  expect(f.produced).toEqual([1]);
});

it('bounds the productions in flight by the read permits', async () => {
  const f = closure(fanOut(12), { onDemand: leaves(12), maxConcurrentReads: 4 });
  const loading = f.load();
  await vi.waitFor(() => expect(f.productions.started).toHaveLength(4));
  await Promise.all([f.productions.drain(loading), f.reads.drain(loading)]);
  expect((await loading).ok).toBe(true);
  expect(f.produced).toHaveLength(12);
  expect(f.productions.peak).toBe(4);
});

it('reports the first failed reference in declared order, whichever fails first', async () => {
  const f = closure({ 0: [1, 2], 1: [], 2: [] }, { onDemand: [1, 2], fail: [1, 2] });
  const loading = f.load();
  await vi.waitFor(() => expect(f.productions.started).toEqual([1, 2]));
  f.productions.open(2);
  await new Promise((resolve) => setTimeout(resolve, 0));
  f.productions.open(1);
  const result = await loading;
  expect(result.ok).toBe(false);
  if (!result.ok) expect(JSON.stringify(result.error)).toContain('repair 1');
  expect(f.reads.started).toEqual([]);
});

it('lets a production load through the same registry while its siblings hold every permit', async () => {
  // Each sibling production loads a published asset before it resolves, as an
  // authored Pack does when it validates against the registry.
  const tree = { 0: [1, 2, 3, 4], 1: [], 2: [], 3: [], 4: [], 11: [], 12: [], 13: [], 14: [] };
  const f = closure(tree, {
    onDemand: [1, 2, 3, 4],
    maxConcurrentReads: 2,
    during: async (key, assets) => {
      expect(await assets.load(guid(10 + key), kind)).toMatchObject({ ok: true });
    },
  });
  const loading = f.load();
  const settled = Promise.race([
    loading,
    new Promise<'stuck'>((resolve) => setTimeout(resolve, 2000, 'stuck')),
  ]);
  await Promise.all([f.productions.drain(settled), f.reads.drain(settled)]);
  expect(await settled).toMatchObject({ ok: true });
  expect(f.productions.peak).toBe(2);
});
