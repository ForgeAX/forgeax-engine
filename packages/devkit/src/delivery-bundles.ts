import { readFile as readFileCallback } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, posix, resolve } from 'node:path';
import { promisify } from 'node:util';
import { compressZstd } from '@forgeax/engine-codec/encode';
import { encodeAssetBundle, readAssetBundleTable } from '@forgeax/engine-pack/bundle';
import { type ArtifactDescriptor, type ContentEncoding, sha256 } from '@forgeax/engine-types';
import { readDeliveryDocument } from './delivery-documents.js';
import { type DistArtifact, withDistBytes } from './dist.js';
import type { DevKitDeliveryOptions } from './plugin-build.js';

const readFile = promisify(readFileCallback);

/** Limit shared decompression work; a single larger program remains indivisible. */
export const SHADER_GROUP_TARGET_BYTES = 1024 * 1024;

export interface ShaderGroupEntry {
  readonly identity: string;
  readonly bytes: Uint8Array;
}

/** Whole programs share compression history without parsing or changing WGSL. */
export async function compressShaderGroups(
  entries: Iterable<ShaderGroupEntry> | AsyncIterable<ShaderGroupEntry>,
) {
  const output: {
    bytes: Uint8Array;
    members: { identity: string; decodedRange: NonNullable<ArtifactDescriptor['decodedRange']> }[];
  }[] = [];
  let group: ShaderGroupEntry[] = [];
  let size = 0;
  async function flush() {
    const first = group[0];
    if (!first) return;
    const bytes = group.length === 1 ? first.bytes : new Uint8Array(size);
    let offset = 0;
    const members = group.map((entry) => {
      if (group.length > 1) bytes.set(entry.bytes, offset);
      const decodedRange = { offset, length: entry.bytes.byteLength };
      offset += entry.bytes.byteLength;
      return { identity: entry.identity, decodedRange };
    });
    group = [];
    size = 0;
    const compressed = await compressZstd(bytes, { level: 19 });
    if (!compressed.ok)
      throw new Error(`shader group compression failed: ${compressed.error.code}`);
    output.push({ bytes: compressed.value, members });
  }
  for await (const entry of entries) {
    if (group.length && size + entry.bytes.byteLength > SHADER_GROUP_TARGET_BYTES) await flush();
    group.push(entry);
    size += entry.bytes.byteLength;
  }
  await flush();
  return output;
}

/** Automatic Bundles stop splitting at this size; one Pack is never split. */
export const AUTO_BUNDLE_TARGET_BYTES = 8 * 1024 * 1024;

export interface AssetBundleInput {
  readonly sourceRoot: string;
  readonly outputRoot: string;
  /** Player artifacts after receipt removal, keyed by dist-relative path. */
  readonly artifacts: ReadonlyMap<string, DistArtifact>;
  readonly sources: ReadonlyMap<string, string>;
  /** Resolve a catalog or Pack URL to its dist-relative artifact path. */
  readonly pathOf: (url: string, from: string) => string | undefined;
  readonly delivery: DevKitDeliveryOptions;
  readonly targetBytes?: number;
  /** Native transports can compress the complete Bundle once instead. */
  readonly compressEntries?: boolean;
}

export interface AssetBundleResult {
  /** Bundled originals that the player package omits. */
  readonly removed: ReadonlySet<string>;
  /** Rewritten Pack documents and new Bundle files, already written to outputRoot. */
  readonly written: readonly DistArtifact[];
  readonly report: {
    readonly bundles: number;
    readonly entries: number;
    readonly storedBytes: number;
    /** Declared decoded entry bytes; stored length when no decoded length is declared. */
    readonly sourceBytes: number;
  };
}

interface Entry {
  /** First stored path; equal bytes under other paths share its window. */
  readonly path: string;
  readonly paths: Set<string>;
  readonly identity: string;
  readonly bytes: number;
  readonly decodedBytes: number;
  readonly owners: Set<string>;
  shader: boolean;
}

interface Window {
  readonly bundlePath: string;
  readonly offset: number;
  readonly length: number;
  readonly bundleDigest: string;
  readonly contentEncoding: ContentEncoding;
  readonly decodedRange?: ArtifactDescriptor['decodedRange'];
}

type PackDocument = { assets?: unknown; pack?: { assets?: unknown } };

function packAssets(document: PackDocument): readonly { artifacts?: unknown }[] {
  const assets = Array.isArray(document.assets) ? document.assets : document.pack?.assets;
  return Array.isArray(assets) ? assets : [];
}

function* descriptors(input: AssetBundleInput, document: PackDocument, pack: string) {
  for (const asset of packAssets(document)) {
    const artifacts = asset.artifacts;
    if (artifacts === null || typeof artifacts !== 'object') continue;
    const table = artifacts as Record<string, ArtifactDescriptor>;
    for (const [key, descriptor] of Object.entries(table)) {
      const path = input.pathOf(descriptor.path, pack);
      const artifact = path === undefined ? undefined : input.artifacts.get(path);
      if (path === undefined || artifact === undefined) continue;
      const identity =
        descriptor.delivery === undefined &&
        descriptor.byteRange === undefined &&
        descriptor.integrity !== undefined
          ? `${artifact.sha256}:${descriptor.contentEncoding ?? 'identity'}`
          : undefined;
      yield { table, key, descriptor, path, artifact, identity };
    }
  }
}

/** Deterministic split by key bits until each bucket fits; single items never split. */
function* buckets<T>(
  items: T[],
  key: (item: T) => string,
  weight: (item: T) => number,
  target: number,
  prefix = '',
): Generator<readonly [string, T[]]> {
  if (!items.length) return;
  const total = items.reduce((sum, item) => sum + weight(item), 0);
  if (items.length === 1 || total <= target || prefix.length >= 64) {
    yield [prefix, items];
    return;
  }
  const left: T[] = [];
  const right: T[] = [];
  const digit = prefix.length >> 2;
  const mask = 1 << (3 - (prefix.length & 3));
  for (const item of items) {
    const hex = Number.parseInt(key(item)[digit] ?? '0', 16);
    ((hex & mask) === 0 ? left : right).push(item);
  }
  yield* buckets(left, key, weight, target, `${prefix}0`);
  yield* buckets(right, key, weight, target, `${prefix}1`);
}

async function compressBundleEntry(bytes: Uint8Array, enabled: boolean) {
  if (!enabled || bytes.byteLength < 256) return undefined;
  return compressZstd(bytes, { level: 19 });
}

/** Group each Pack's non-stream artifacts into Bundles; shared bytes are stored once. */
export async function planAssetBundles(input: AssetBundleInput): Promise<AssetBundleResult> {
  const { sources } = input;
  const packs = [...sources.keys()].filter((path) => input.artifacts.has(path)).sort();

  const { entries, retained, existing } = await collectEntries(input, packs);
  const groups = groupEntries(input, packs, entries);
  const windows = new Map<string, Window>();
  const written: DistArtifact[] = [];
  const report = await existingBundleReport(input, existing);
  for (const group of [...groups.keys()].sort()) {
    const artifact = await writeBundle(input, groups.get(group) ?? [], windows);
    written.push(artifact);
    report.storedBytes += artifact.bytes;
  }
  written.push(...(await rewritePacks(input, packs, windows)));
  const removed = new Set<string>();
  for (const entry of entries.values()) {
    report.sourceBytes += entry.decodedBytes;
    for (const path of entry.paths) if (!retained.has(path)) removed.add(path);
  }
  return {
    removed,
    written,
    report: {
      ...report,
      bundles: groups.size + existing.size,
      entries: entries.size + report.entries,
    },
  };
}

async function collectEntries(input: AssetBundleInput, packs: readonly string[]) {
  const entries = new Map<string, Entry>();
  // Streaming and unverified descriptors keep their files, even when bytes are shared.
  const retained = new Set<string>();
  const existing = new Map<string, Map<string, number>>();
  for (const pack of packs) {
    const document = JSON.parse(await readDeliveryDocument(resolve(input.sourceRoot, pack)));
    for (const { descriptor, path, artifact, identity } of descriptors(input, document, pack)) {
      if (identity === undefined) {
        retained.add(path);
        const range = descriptor.byteRange;
        if (range !== undefined && path.startsWith('assets/bundles/')) {
          if (range.bundleDigest !== `sha256:${artifact.sha256}`)
            throw new Error(`${pack}: Bundle digest does not match ${path}`);
          const windows = existing.get(path) ?? new Map<string, number>();
          const decoded = descriptor.decodedRange;
          windows.set(
            `${range.offset}:${range.length}${decoded === undefined ? '' : `:${decoded.offset}:${decoded.length}`}`,
            descriptor.byteLength ?? range.length,
          );
          existing.set(path, windows);
        }
        continue;
      }
      const entry = entries.get(identity) ?? {
        path,
        paths: new Set<string>(),
        identity,
        bytes: artifact.bytes,
        decodedBytes: descriptor.byteLength ?? artifact.bytes,
        owners: new Set<string>(),
        shader: true,
      };
      entry.shader &&=
        descriptor.mediaType === 'text/wgsl' &&
        (descriptor.contentEncoding ?? 'identity') === 'identity';
      entry.paths.add(path);
      entry.owners.add(pack);
      entries.set(identity, entry);
    }
  }

  return { entries, retained, existing };
}

function namedGroups(input: AssetBundleInput, packs: readonly string[]) {
  const { sources } = input;
  const rules = Object.entries(input.delivery.bundles ?? {});
  const named = new Map<string, string>();
  for (const pack of packs) {
    const source = sources.get(pack) ?? '';
    const matches = rules.filter(([, prefixes]) =>
      prefixes.some((prefix) => source.startsWith(prefix)),
    );
    if (matches.length > 1)
      throw new Error(
        `Pack ${source} matches Bundles ${matches.map(([name]) => name).join(', ')}; a Pack belongs to one Bundle`,
      );
    if (matches[0] !== undefined) named.set(pack, `named-${matches[0][0]}`);
  }
  for (const [name, prefixes] of rules)
    for (const prefix of prefixes)
      if (![...sources.values()].some((source) => source.startsWith(prefix)))
        throw new Error(`Bundle ${name} prefix ${prefix} matches no published Pack`);

  return named;
}

function groupEntries(
  input: AssetBundleInput,
  packs: readonly string[],
  entries: ReadonlyMap<string, Entry>,
) {
  const groupOf = namedGroups(input, packs);
  const target = input.targetBytes ?? AUTO_BUNDLE_TARGET_BYTES;
  const exclusive = new Map<string, number>();
  for (const entry of entries.values()) {
    const [owner] = entry.owners;
    if (entry.owners.size === 1 && owner !== undefined)
      exclusive.set(owner, (exclusive.get(owner) ?? 0) + entry.bytes);
  }
  for (const [prefix, members] of buckets(
    packs.filter((pack) => !groupOf.has(pack) && (exclusive.get(pack) ?? 0) > 0),
    sha256,
    (pack) => exclusive.get(pack) ?? 0,
    target,
  ))
    for (const pack of members) groupOf.set(pack, `auto-${prefix}`);

  const groups = new Map<string, Entry[]>();
  const shared: Entry[] = [];
  for (const entry of entries.values()) {
    const owner = entry.owners.values().next().value;
    const group = owner === undefined ? undefined : groupOf.get(owner);
    if (group === undefined || !sameGroup(entry.owners, group)) {
      shared.push(entry);
      continue;
    }
    const members = groups.get(group);
    if (members === undefined) groups.set(group, [entry]);
    else members.push(entry);
  }
  for (const [prefix, members] of buckets(
    shared,
    (entry) => entry.identity,
    (entry) => entry.bytes,
    target,
  ))
    groups.set(`shared-${prefix}`, members);

  return groups;

  function sameGroup(owners: ReadonlySet<string>, group: string): boolean {
    for (const owner of owners) if (groupOf.get(owner) !== group) return false;
    return true;
  }
}

async function existingBundleReport(
  input: AssetBundleInput,
  existing: ReadonlyMap<string, ReadonlyMap<string, number>>,
) {
  let storedBytes = 0,
    sourceBytes = 0,
    entries = 0;
  for (const [path, windows] of existing) {
    const bytes = await readFile(resolve(input.sourceRoot, path));
    const table = readAssetBundleTable(bytes);
    if (!table.ok) throw new Error(`${path}: invalid Bundle: ${table.error}`);
    const available = new Set(table.value.map((window) => `${window.offset}:${window.length}`));
    for (const window of windows.keys())
      if (!available.has(window.split(':').slice(0, 2).join(':')))
        throw new Error(`${path}: descriptor is not a Bundle entry`);
    storedBytes += bytes.byteLength;
    entries += windows.size;
    for (const length of windows.values()) sourceBytes += length;
  }
  return { storedBytes, sourceBytes, entries };
}

async function writeBundle(
  input: AssetBundleInput,
  entries: readonly Entry[],
  windows: Map<string, Window>,
): Promise<DistArtifact> {
  const members = [...entries].sort((a, b) => a.identity.localeCompare(b.identity));
  const stored: Uint8Array[] = [];
  const locations: {
    identity: string;
    index: number;
    contentEncoding: ContentEncoding;
    decodedRange?: ArtifactDescriptor['decodedRange'];
  }[] = [];
  async function* shaderSources() {
    for (const entry of members) {
      if (entry.shader)
        yield {
          identity: entry.identity,
          bytes: await readFile(resolve(input.sourceRoot, entry.path)),
        };
    }
  }
  for (const entry of members) {
    if (entry.shader && input.compressEntries !== false) continue;
    const bytes = await readFile(resolve(input.sourceRoot, entry.path));
    const identity = entry.identity.endsWith(':identity');
    const compressed = identity
      ? await compressBundleEntry(bytes, input.compressEntries !== false)
      : undefined;
    const smaller = compressed?.ok === true && compressed.value.byteLength < bytes.byteLength * 0.9;
    locations.push({
      identity: entry.identity,
      index: stored.length,
      contentEncoding: smaller || !identity ? 'zstd' : 'identity',
    });
    stored.push(smaller ? compressed.value : bytes);
  }
  for (const group of await compressShaderGroups(
    input.compressEntries === false ? [] : shaderSources(),
  )) {
    const index = stored.length;
    stored.push(group.bytes);
    for (const { identity, decodedRange } of group.members)
      locations.push({ identity, index, contentEncoding: 'zstd', decodedRange });
  }
  const bundle = encodeAssetBundle(stored);
  const digest = sha256(bundle.bytes);
  const bundlePath = `assets/bundles/${digest}.bin`;
  await mkdir(dirname(resolve(input.outputRoot, bundlePath)), { recursive: true });
  await writeFile(resolve(input.outputRoot, bundlePath), bundle.bytes);
  const bundleDigest = `sha256:${digest}`;
  for (const { identity, index, contentEncoding, decodedRange } of locations) {
    const window = bundle.windows[index];
    if (window === undefined) continue;
    windows.set(identity, {
      bundlePath,
      ...window,
      bundleDigest,
      contentEncoding,
      ...(decodedRange === undefined ? {} : { decodedRange }),
    });
  }
  return {
    path: bundlePath,
    mediaType: 'application/octet-stream',
    bytes: bundle.bytes.byteLength,
    sha256: digest,
  };
}

async function rewritePacks(
  input: AssetBundleInput,
  packs: readonly string[],
  windows: ReadonlyMap<string, Window>,
) {
  const written: DistArtifact[] = [];
  for (const pack of packs) {
    const document = JSON.parse(await readDeliveryDocument(resolve(input.sourceRoot, pack)));
    let changed = false;
    for (const { table, key, descriptor, identity } of descriptors(input, document, pack)) {
      const window = identity === undefined ? undefined : windows.get(identity);
      if (window === undefined) continue;
      changed = true;
      table[key] = {
        ...descriptor,
        path: posix.relative(posix.dirname(pack), window.bundlePath),
        contentEncoding: window.contentEncoding,
        ...(window.decodedRange === undefined ? {} : { decodedRange: window.decodedRange }),
        byteRange: {
          offset: window.offset,
          length: window.length,
          bundleDigest: window.bundleDigest,
        },
      };
    }
    if (!changed) continue;
    const bytes = Buffer.from(JSON.stringify(document));
    await mkdir(dirname(resolve(input.outputRoot, pack)), { recursive: true });
    await writeFile(resolve(input.outputRoot, pack), bytes);
    const original = input.artifacts.get(pack);
    if (original !== undefined) written.push(withDistBytes(original, bytes));
  }

  return written;
}
