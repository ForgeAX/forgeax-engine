import { expect, it } from 'vitest';
import {
  createNativeFileStore,
  createNativePackageFetcher,
  createNativePreferenceStorage,
  createNativeRecordStore,
  nativePackageUrl,
} from '../player-storage.js';

function memoryHost() {
  const data = new Map<string, Uint8Array>();
  let seed = 0;
  return {
    data,
    readData: (path: string) => data.get(path) ?? null,
    writeDataAtomic: (path: string, bytes: Uint8Array) => void data.set(path, bytes.slice()),
    deleteData: (path: string) => data.delete(path),
    getRandomValues: (target: Uint8Array) => target.fill(++seed),
  };
}
const live = new AbortController().signal;
const bytes = (...values: number[]) => new Uint8Array(values);

it('stores, replaces and removes whole records under one directory', async () => {
  const host = memoryHost();
  const saves = createNativeRecordStore(host, 'saves', { fileName: (slot) => `slot-${slot}.json` });
  expect((await saves.read('a', live)).unwrap()).toBeUndefined();
  (await saves.replace('a', bytes(1, 2), live)).unwrap();
  (await saves.replace('a', bytes(3), live)).unwrap();
  expect([...host.data.keys()]).toEqual(['saves/slot-a.json']);
  expect((await saves.read('a', live)).unwrap()).toEqual(bytes(3));
  (await saves.remove('a', live)).unwrap();
  expect(host.data.size).toBe(0);
});

it('names records by key digest by default and enforces the byte limit and file name shape', async () => {
  const host = memoryHost();
  const records = createNativeRecordStore(host, 'cache', { maxBytes: 2 });
  (await records.replace('any key / with separators', bytes(1), live)).unwrap();
  expect([...host.data.keys()][0]).toMatch(/^cache\/[0-9a-f]{64}\.bin$/);
  expect((await records.replace('k', bytes(1, 2, 3), live)).ok).toBe(false);
  const escaping = createNativeRecordStore(host, 'cache', { fileName: () => '../outside.bin' });
  expect((await escaping.replace('k', bytes(1), live)).ok).toBe(false);
  expect(host.data.size).toBe(1);
});

it('publishes a file only at commit and reads it back by range', async () => {
  const host = memoryHost();
  const files = createNativeFileStore(host, 'files');
  const writer = (await files.beginWrite(4, live)).unwrap();
  (await writer.append(bytes(1, 2), live)).unwrap();
  expect(host.data.size).toBe(0);
  (await writer.append(bytes(3, 4), live)).unwrap();
  const ref = (await writer.commit(live)).unwrap();
  expect(host.data.size).toBe(1);
  const reader = (await files.openRead(ref, live)).unwrap();
  const target = new Uint8Array(2);
  expect((await reader.readAt(1, target, live)).unwrap()).toBe(2);
  expect(target).toEqual(bytes(2, 3));
  (await reader.close()).unwrap();
  (await files.remove(ref, live)).unwrap();
  expect(host.data.size).toBe(0);
  expect((await files.openRead(ref, live)).ok).toBe(false);
});

it('discards an aborted file write without publishing', async () => {
  const host = memoryHost();
  const writer = (await createNativeFileStore(host, 'files').beginWrite(2, live)).unwrap();
  (await writer.append(bytes(9, 9), live)).unwrap();
  (await writer.abort()).unwrap();
  expect(host.data.size).toBe(0);
});

it('applies preference writes in order and reads the last complete text', async () => {
  const host = memoryHost();
  const preferences = createNativePreferenceStorage(host, 'quality.json');
  expect(await preferences.read()).toBeNull();
  void preferences.write('{"a":1}');
  void preferences.write('{"a":2}');
  expect(await preferences.read()).toBe('{"a":2}');
  await preferences.flush();
});

it('serves installed assets with ranges and refuses requests that leave the package', async () => {
  const assets = new Map([['packs/a.bin', bytes(10, 11, 12, 13)]]);
  const fetcher = createNativePackageFetcher({
    assetExists: (path) => assets.has(path),
    readAsset: (path) => assets.get(path) as Uint8Array,
  });
  const whole = await fetcher(`${nativePackageUrl}packs/a.bin`);
  expect(whole.status).toBe(200);
  expect(new Uint8Array(await whole.arrayBuffer())).toEqual(bytes(10, 11, 12, 13));
  const part = await fetcher('packs/a.bin', { headers: { Range: 'bytes=1-2' } });
  expect(part.status).toBe(206);
  expect(part.headers.get('content-range')).toBe('bytes 1-2/4');
  expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes(11, 12));
  const head = await fetcher('packs/a.bin', { method: 'HEAD' });
  expect([head.status, head.headers.get('Content-Length')]).toEqual([200, '4']);
  expect((await fetcher('packs/a.bin', { headers: { Range: 'bytes=9-' } })).status).toBe(416);
  expect((await fetcher('packs/missing.bin')).status).toBe(404);
  expect((await fetcher('packs/a.bin', { method: 'POST' })).status).toBe(405);
  expect((await fetcher('https://example.com/packs/a.bin')).status).toBe(403);
  // URL parsing clamps dot segments at the package root; an encoded separator is refused.
  expect((await fetcher(`${nativePackageUrl}packs/%2e%2e/%2e%2e/secret`)).status).toBe(404);
  expect((await fetcher(`${nativePackageUrl}packs/..%2f..%2fsecret`)).status).toBe(403);
});
