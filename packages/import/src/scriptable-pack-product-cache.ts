import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { deserialize, Serializer } from 'node:v8';
import { brotliCompress, brotliDecompress, constants } from 'node:zlib';
import {
  type DdcEntry,
  DdcEntryStore,
  ddcOutputDigest,
  semanticDdcKey,
} from '@forgeax/engine-pack/ddc';
import {
  type CookedMaterialRecord,
  rebindMaterialPublicationGeneration,
  withMaterialPublicationGeneration,
} from '@forgeax/engine-pack/material-cook';
import type { NativeCooker } from '@forgeax/engine-pack/native-cooker';
import { AssetGuid, isScriptablePackAssetKind, PackageId } from '@forgeax/engine-pack/source';
import { engineProducerVersion } from './engine-version.js';
import { BUILTIN_SCRIPTABLE_PACK_SCENE_COMPONENTS } from './generated/builtin-scene-components.js';
import { defined } from './pack-value.js';
import type {
  PackBuildCacheSubject,
  ScriptablePackBuildProduct,
  ScriptablePackBuildProductCache,
  ScriptablePackDependencyResolver,
} from './scriptable-pack-build-core.js';

// Format 11 removes allocator-dependent grouping of disjoint Buffer-pool views.
// Format 10 clears unobserved pooled storage and normalizes V8 string storage.
// Format 9 keeps typed-array backing buffers independent of the serialized Pack.
// DefaultSerializer restores small views into the whole Pack buffer; per-output
// structuredClone then copies that entire buffer at every content-read boundary.
async function contentDependencyFailure(
  product: ScriptablePackBuildProduct,
  resolve: ScriptablePackDependencyResolver | undefined,
) {
  for (const row of product.externalEvidence) {
    // Reference-only rows carry identity, not observed content. The completed
    // worklist validates their current GUID closure before publication.
    if (row.usage === 'reference') continue;
    const actual = await resolve?.(row.guid);
    if (actual !== row.digest)
      return {
        reason:
          actual === undefined
            ? ('dependency-unavailable' as const)
            : ('dependency-changed' as const),
        dependency: {
          guid: row.guid,
          expected: row.digest,
          ...defined({ actual }),
          unavailable: actual === undefined,
        },
      };
  }
  return undefined;
}

export const sha256Hex = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

export const sha256Digest = (data: string | Uint8Array) => `sha256:${sha256Hex(data)}`;

export function memoizedSha256Hex(digests: WeakMap<Uint8Array, string>, bytes: Uint8Array): string {
  const digest = digests.get(bytes) ?? sha256Hex(bytes);
  digests.set(bytes, digest);
  return digest;
}

export function logPackCacheTiming(
  tag: string,
  state: string,
  sourcePath: string,
  startedAt: number,
  detail: Record<string, unknown> = {},
): void {
  if (process.env.FORGEAX_WORKSPACE_TIMING !== '1') return;
  console.error(
    tag,
    JSON.stringify({
      state,
      sourcePath,
      elapsedMs: Math.round(performance.now() - startedAt),
      ...detail,
    }),
  );
}

function setRecordField(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__')
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  else target[key] = value;
}

const CACHE_SCHEMA = 'scriptable-pack-product/11';
const PRODUCT_ARTIFACT = 'product.v8.br';
const KINDS_SCHEMA = 'scriptable-pack-product-kinds/1';
// The stream header identifies the wire format shared by compatible Node releases.
const serializationHeader = new Serializer();
serializationHeader.writeHeader();
const PACK_CACHE_CODEC = `node-v8/${serializationHeader.releaseBuffer().toString('hex')}`;
const compress = promisify(brotliCompress);
const decompress = promisify(brotliDecompress);

interface CookerDependencies {
  readonly kinds: readonly string[];
  readonly nativeFree: boolean;
  /** Per scoping cooker, the sources this product used; see NativeCooker.cacheScope. */
  readonly scopes?: Readonly<Record<string, readonly string[]>>;
  readonly outputs?: readonly string[];
  readonly reads?: readonly string[];
  readonly sourceFiles?: readonly string[];
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function nativeFreeProduct(product: ScriptablePackBuildProduct): boolean {
  if (product.stagedOutputs.length !== product.product.assets.length) return false;
  const outputs = new Map(product.product.assets.map((asset) => [asset.guid, asset.kind]));
  if (outputs.size !== product.product.assets.length) return false;
  return product.stagedOutputs.every(({ guid, asset }) => {
    if (asset === null || typeof asset !== 'object') return false;
    const output = asset as unknown as Record<string, unknown>;
    // These are the two Native registry branches in the Pack build owner.
    // Any native/custom work keeps the complete registry signature, including
    // dependent cookers its implementation may invoke. Unknown products do too.
    return (
      typeof output.kind === 'string' &&
      isScriptablePackAssetKind(output.kind) &&
      !('execution' in output) &&
      output.kind !== 'material' &&
      outputs.get(AssetGuid.format(guid)) === output.kind
    );
  });
}

interface ProductBufferGroup {
  readonly start: number;
  readonly end: number;
  buffer?: ArrayBuffer;
}

function isArrayBufferLike(value: object): value is ArrayBufferLike {
  return (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
  );
}

/** Keep overlapping aliases while removing incidental Node Buffer-pool grouping. */
function productBufferLayout(product: unknown) {
  const viewsByBuffer = new Map<ArrayBufferLike, ArrayBufferView[]>();
  const explicitBuffers = new Set<ArrayBufferLike>();
  const visited = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== 'object' || visited.has(value)) return;
    visited.add(value);
    if (ArrayBuffer.isView(value)) {
      const views = viewsByBuffer.get(value.buffer);
      if (views) views.push(value);
      else viewsByBuffer.set(value.buffer, [value]);
    } else if (isArrayBufferLike(value)) explicitBuffers.add(value);
    else if (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)
      for (const child of Object.values(value)) visit(child);
  };
  visit(product);

  const groupsByView = new WeakMap<object, ProductBufferGroup>();
  const groupsByBuffer = new WeakMap<ArrayBufferLike, ProductBufferGroup>();
  for (const [buffer, views] of viewsByBuffer) {
    if (explicitBuffers.has(buffer) || buffer.byteLength !== Buffer.poolSize) {
      const end = explicitBuffers.has(buffer)
        ? buffer.byteLength
        : views.reduce((max, view) => Math.max(max, view.byteOffset + view.byteLength), 0);
      const whole: ProductBufferGroup = { start: 0, end };
      groupsByBuffer.set(buffer, whole);
      for (const view of views) groupsByView.set(view, whole);
      continue;
    }

    // Small Buffer allocations may share Node's 8 KiB pool. Disjoint views
    // have no shared visible bytes, so retain only actual overlaps and rebase
    // each group to an element-aligned zero offset.
    const sorted = [...views].sort(
      (a, b) => a.byteOffset - b.byteOffset || a.byteLength - b.byteLength,
    );
    let current: ArrayBufferView[] = [];
    let currentEnd = -1;
    const publish = (): void => {
      const first = current[0];
      if (!first) return;
      const align = Math.max(
        ...current.map((v) =>
          v instanceof DataView
            ? 1
            : ((v.constructor as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1),
        ),
      );
      const start = Math.floor(first.byteOffset / align) * align;
      const overlap: ProductBufferGroup = {
        start,
        end: current.reduce((max, v) => Math.max(max, v.byteOffset + v.byteLength), start),
      };
      for (const view of current) groupsByView.set(view, overlap);
      current = [];
      currentEnd = -1;
    };
    for (const view of sorted) {
      if (current.length > 0 && (view.byteLength === 0 || view.byteOffset >= currentEnd)) publish();
      current.push(view);
      currentEnd = Math.max(currentEnd, view.byteOffset + view.byteLength);
    }
    publish();
  }
  for (const buffer of explicitBuffers)
    if (!groupsByBuffer.has(buffer))
      groupsByBuffer.set(buffer, { start: 0, end: buffer.byteLength });
  return { groupsByView, groupsByBuffer };
}

function productBinaryCopier(
  product: unknown,
): (value: ArrayBufferView | ArrayBuffer) => { value: object; digest?: string } {
  const bytesByDigest = new Map<string, Uint8Array[]>();
  const layout = productBufferLayout(product);
  const outputBuffer = (g: ProductBufferGroup) => (g.buffer ??= new ArrayBuffer(g.end - g.start));
  return (value) => {
    if (!ArrayBuffer.isView(value)) {
      const group = layout.groupsByBuffer.get(value);
      if (!group) throw new Error('product-buffer-layout-buffer-missing');
      const buffer = outputBuffer(group);
      new Uint8Array(buffer).set(new Uint8Array(value, group.start, group.end - group.start));
      return { value: buffer };
    }
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const digest =
      value instanceof Uint8Array ? `${value.constructor.name}:${sha256Hex(bytes)}` : undefined;
    const group = layout.groupsByView.get(value);
    if (!group) throw new Error('product-buffer-layout-view-missing');
    const offset = value.byteOffset - group.start;
    // Intern complete byte bodies only. Ordinary ArrayBuffers retain their
    // aliases; Buffer-pool views retain only overlapping byte aliases.
    const complete = value.byteOffset === 0 && value.byteLength === value.buffer.byteLength;
    const matches = digest === undefined ? undefined : bytesByDigest.get(digest);
    const existing =
      group.buffer === undefined && complete
        ? matches?.find((candidate) => Buffer.compare(candidate, bytes) === 0)
        : undefined;
    if (existing !== undefined) {
      group.buffer = existing.buffer as ArrayBuffer;
      return { value: existing, digest: `bytes:${digest}` };
    }
    const buffer = outputBuffer(group);
    new Uint8Array(buffer, offset, value.byteLength).set(bytes);
    const View = value.constructor as new (b: ArrayBuffer, o: number, l: number) => ArrayBufferView;
    const canonical = Buffer.isBuffer(value)
      ? Buffer.from(buffer, offset, value.byteLength)
      : new View(
          buffer,
          offset,
          value instanceof DataView
            ? value.byteLength
            : (value as Exclude<ArrayBufferView, DataView> & { length: number }).length,
        );
    if (digest !== undefined && complete) {
      if (matches) matches.push(canonical as Uint8Array);
      else bytesByDigest.set(digest, [canonical as Uint8Array]);
    }
    return {
      value: canonical,
      ...(digest === undefined ? {} : { digest: `bytes:${digest}` }),
    };
  };
}

/**
 * The same cooked program can appear in several materials and again in each
 * material's artifact map. V8 preserves reference identity, so intern equal
 * immutable POD and byte bodies before encoding the product. This changes
 * representation only; caller-owned publications and non-POD remain intact.
 */
export function shareImmutableProductData<T>(
  product: T,
  mapString: (value: string) => string = (value) => value,
): T {
  type Shared = { value: unknown; digest?: string };
  const copyBinary = productBinaryCopier(product);
  const objectsByDigest = new Map<string, object>();
  const strings = new Map<string, Shared>();
  const visited = new WeakMap<object, Shared>();
  const share = (input: unknown): Shared => {
    const value = typeof input === 'string' ? mapString(input) : input;
    if (typeof value === 'string') {
      let shared = strings.get(value);
      if (shared === undefined) {
        // Equal V8 strings may retain one-byte or two-byte representations.
        // Decode code units once to select the same representation without
        // changing lone surrogates or other author-provided string content.
        const bytes = Buffer.from(value, 'utf16le');
        shared = {
          value: bytes.toString('utf16le'),
          digest: `string:${sha256Hex(bytes)}`,
        };
        strings.set(value, shared);
      }
      return shared;
    }
    if (value === null || typeof value !== 'object') {
      const kind = typeof value;
      return {
        value,
        ...(kind === 'function' || kind === 'symbol'
          ? {}
          : {
              digest: `${kind}:${Object.is(value, -0) ? '-0' : String(value)}`,
            }),
      };
    }
    const prior = visited.get(value);
    if (prior !== undefined) return prior;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      const shared = copyBinary(value);
      visited.set(value, shared);
      return shared;
    }
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)
      return { value };
    const copy: unknown[] | Record<string, unknown> = Array.isArray(value)
      ? new Array(value.length)
      : {};
    const shared: Shared = { value: copy };
    visited.set(value, shared);
    const hash = createHash('sha256').update(
      Array.isArray(value) ? `array:${value.length};` : 'object;',
    );
    let immutable = true;
    for (const [key, child] of Object.entries(value)) {
      const result = share(child);
      setRecordField(copy as Record<string, unknown>, key, result.value);
      if (result.digest === undefined) immutable = false;
      else
        hash
          .update(`${key.length}:`)
          .update(key, 'utf16le')
          .update(`${result.digest.length}:`)
          .update(result.digest);
    }
    // Cycles and non-POD objects preserve their original graph semantics.
    if (immutable) {
      shared.digest = hash.digest('hex');
      const existing = objectsByDigest.get(shared.digest);
      if (existing === undefined) objectsByDigest.set(shared.digest, copy);
      else shared.value = existing;
    }
    return shared;
  };
  return share(product).value as T;
}

async function sourceClosureCurrent(subject: PackBuildCacheSubject): Promise<boolean> {
  if (subject.sourceClosure === undefined || subject.sourceClosure.length === 0) return false;
  try {
    const checks = await Promise.all(
      subject.sourceClosure.map(
        async ({ path, digest }) => sha256Digest(await readFile(path)) === digest,
      ),
    );
    return checks.every(Boolean);
  } catch {
    return false;
  }
}

/**
 * Normalize Engine package and canonical-kit paths into a location-independent
 * package identity so different workspaces, pnpm store depths, and snapshot
 * directories share content-addressed cache entries without path drift.
 */
function canonicalPackageIdentityPath(path: string): string | undefined {
  const normalized = path.replaceAll('\\', '/');
  const enginePackage = normalized.match(/(?:^|\/)node_modules\/(@forgeax\/[^/]+\/.+)$/);
  if (enginePackage?.[1] !== undefined) return `pkg:${enginePackage[1]}`;
  const canonicalKit = normalized.match(/(?:^|\/)packages\/([^/]+)\/assets\/canonical-kit\/(.+)$/);
  if (canonicalKit?.[1] !== undefined && canonicalKit[2] !== undefined) {
    return `pkg:@forgeax/engine-${canonicalKit[1]}/assets/canonical-kit/${canonicalKit[2]}`;
  }
  return undefined;
}

/**
 * Location-independent spelling of a source path inside a cache identity.
 * With an identity root, keys and payloads use the root-relative POSIX path,
 * so equal sources in different worktrees share one entry; the product body
 * is relocated separately by {@link createProductRelocation}.
 */
const BUILTIN_SCENE_COMPONENTS_DIGEST = sha256Digest(
  JSON.stringify(BUILTIN_SCRIPTABLE_PACK_SCENE_COMPONENTS),
);

function identityPath(roots: readonly string[], path: string): string {
  const packageIdentity = canonicalPackageIdentityPath(path);
  if (packageIdentity !== undefined) return packageIdentity;
  const [canonicalRoot] = roots;
  if (canonicalRoot === undefined) return path;
  // A path may be spelled through the canonical root or the configured one
  // (symlinks, Windows short names); prefer whichever contains it. Paths
  // outside the project keep their location relative to the canonical root.
  const contained = roots
    .map((root) => relative(root, path))
    .find((local) => local !== '' && !isAbsolute(local) && !local.startsWith('..'));
  const local = contained ?? relative(canonicalRoot, path);
  return isAbsolute(local) ? path : local.split(sep).join('/');
}

const ROOT_TOKEN_PREFIX = '\u0000forgeax-project-root/';

interface RelocationToken {
  readonly root: string;
  readonly token: string;
  readonly separator: '\\' | '/';
  readonly pattern: RegExp;
}

function restoreRelocatedString(value: string, tokens: readonly RelocationToken[]): string {
  if (!value.includes(ROOT_TOKEN_PREFIX)) return value;
  // Cross-OS cache reuse (e.g. a Linux-built seed cache read on Windows) must
  // restore path strings with the reader root's native separator so exact path
  // lookups match the local filesystem spelling.
  for (const { token, root, separator } of tokens) {
    if (value === token) return root;
    if (
      (value.startsWith(`${token}/`) || value.startsWith(`${token}\\`)) &&
      !value.includes(ROOT_TOKEN_PREFIX, token.length)
    ) {
      return `${root}${value.slice(token.length).replaceAll(/[\\/]/g, separator)}`;
    }
  }
  let restored = value;
  for (const { token, root } of tokens) restored = restored.split(token).join(root);
  return restored;
}

export function createProductRelocation(roots: readonly string[]) {
  const tokens: RelocationToken[] = roots.map((root, index) => ({
    root,
    token: `${ROOT_TOKEN_PREFIX}${index}\u0000`,
    separator: root.includes('\\') && !root.includes('/') ? '\\' : '/',
    pattern: new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\\\/]|$)`, 'g'),
  }));
  const longestFirst = [...tokens].sort((a, b) => b.root.length - a.root.length);
  const markers = [
    Buffer.from(ROOT_TOKEN_PREFIX, 'latin1'),
    Buffer.from(ROOT_TOKEN_PREFIX, 'utf16le'),
  ];
  const toView = (bytes: Uint8Array) =>
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const restore = (value: unknown, seen: Set<object>): unknown => {
    if (typeof value === 'string') return restoreRelocatedString(value, tokens);
    if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value) || seen.has(value))
      return value;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) value[i] = restore(value[i], seen);
    } else if (Object.getPrototypeOf(value) === Object.prototype) {
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record))
        setRecordField(record, key, restore(record[key], seen));
    }
    return value;
  };
  return {
    store(value: string): string {
      let stored = value;
      for (const { pattern, token } of longestFirst) stored = stored.replace(pattern, token);
      return stored;
    },
    locationBound(bytes: Uint8Array): boolean {
      const view = toView(bytes);
      return roots.some(
        (root) =>
          view.includes(Buffer.from(root, 'utf16le')) || view.includes(Buffer.from(root, 'latin1')),
      );
    },
    restore<T>(decoded: Uint8Array, product: T): T {
      const view = toView(decoded);
      return markers.some((marker) => view.includes(marker))
        ? (restore(product, new Set()) as T)
        : product;
    },
  };
}

export async function packCacheRoots(root: string | undefined): Promise<readonly string[]> {
  if (root === undefined) return [];
  const absolute = resolve(root);
  return [await realpath(root).catch(() => absolute), absolute];
}

export function createPackCacheCodec(roots: readonly string[], cap = Infinity) {
  const relocation = roots.length === 0 ? undefined : createProductRelocation(roots);
  return {
    async decode<T>(body: Uint8Array): Promise<T> {
      const bytes = await decompress(body);
      const value = deserialize(bytes) as T;
      return relocation === undefined ? value : relocation.restore(bytes, value);
    },
    async encode(value: unknown) {
      const serializer = new Serializer();
      serializer.writeHeader();
      serializer.writeValue(shareImmutableProductData(value, relocation?.store));
      const serialized = serializer.releaseBuffer();
      if (serialized.byteLength > cap || relocation?.locationBound(serialized)) return undefined;
      return {
        compressed: await compress(serialized, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }),
        serializedBytes: serialized.byteLength,
      };
    },
  };
}

export function writePackCacheEntry(
  store: DdcEntryStore,
  id: Pick<DdcEntry, 'key' | 'guid'>,
  producer: string,
  payload: unknown,
  body?: { readonly name: string; readonly bytes: Uint8Array },
  inputFingerprint = id.key,
) {
  const data = {
    ...id,
    payload,
    refs: [],
    artifacts:
      body === undefined
        ? {}
        : {
            [body.name]: { mediaType: 'application/vnd.node-v8-serialized+br', bytes: body.bytes },
          },
  };
  return store.write({
    ...data,
    receipt: { ...id, producer, inputFingerprint, outputDigest: ddcOutputDigest(data) },
  });
}

/** Keep cooked program bytes while assigning the selected publication generation. */
export function bindScriptablePackMaterialGeneration(
  product: ScriptablePackBuildProduct,
  generation: number,
  rebind: (
    cooked: unknown,
    generation: number,
  ) => ReturnType<typeof withMaterialPublicationGeneration> = withMaterialPublicationGeneration,
): ScriptablePackBuildProduct | undefined {
  const source = product.product.assets;
  let assets: (typeof source)[number][] | undefined;
  for (const [index, asset] of source.entries()) {
    const payload = asset.kind === 'material' ? asset.payload : undefined;
    if (payload !== null && typeof payload === 'object' && 'cooked' in payload) {
      assets ??= source.slice(0, index);
      const rebound = rebind(payload.cooked, generation);
      if (!rebound.ok) return undefined;
      assets.push({ ...asset, payload: { ...payload, cooked: rebound.value } });
    } else assets?.push(asset);
  }
  return assets === undefined ? product : { ...product, product: { ...product.product, assets } };
}

function alignCachedSourceKey(
  product: ScriptablePackBuildProduct | undefined,
  sourcePath: string,
): ScriptablePackBuildProduct | undefined {
  if (product === undefined) return undefined;
  const cachedKey = product.product.sourceKey;
  if (cachedKey === undefined || cachedKey === sourcePath) return product;
  const sourceDependencies = product.product.sourceDependencies?.map((dep) =>
    dep === cachedKey ? sourcePath : dep,
  );
  return {
    ...product,
    product: {
      ...product.product,
      sourceKey: sourcePath,
      ...(sourceDependencies === undefined ? {} : { sourceDependencies }),
    },
  };
}

/** Immutable Pack products are optional DDC evidence, never author authority. */
export async function createScriptablePackProductCache(options: {
  readonly root: string;
  /** Immutable prebuilt products to read when the writable cache cannot satisfy the key. */
  readonly seedRoot?: string;
  /** Optional shared user-level content-addressed cache read on miss and populated on cook. */
  readonly sharedWriteRoot?: string;
  readonly outputVersions: Readonly<Record<string, string>>;
  readonly cookers: readonly NativeCooker[];
  /**
   * Project root that source paths are keyed relative to. Without it, keys
   * keep absolute paths and entries are private to one checkout location.
   */
  readonly identityRoot?: string;
}): Promise<
  ScriptablePackBuildProductCache & {
    readonly canReuse: (product: ScriptablePackBuildProduct) => boolean;
    readonly producerIdentity: string;
  }
> {
  // Source closures hold canonical paths, other strings may use the
  // configured spelling. Keep both positions, even when equal: relocation
  // tokens are positional across the writing and reading checkouts.
  const identityRoots = await packCacheRoots(options.identityRoot);
  const sourceIdentity = (path: string): string => identityPath(identityRoots, path);
  const codec = createPackCacheCodec(identityRoots);
  const storesAt = (root: string) => ({
    products: new DdcEntryStore(join(root, 'scriptable-pack-products')),
    kinds: new DdcEntryStore(join(root, 'scriptable-pack-product-kinds')),
  });
  const local = storesAt(options.root);
  const shared =
    options.sharedWriteRoot === undefined || options.sharedWriteRoot === options.root
      ? undefined
      : storesAt(options.sharedWriteRoot);
  const seed =
    options.seedRoot === undefined ||
    options.seedRoot === options.root ||
    options.seedRoot === options.sharedWriteRoot
      ? undefined
      : storesAt(options.seedRoot);
  const layers = [
    local,
    ...(shared === undefined ? [] : [shared]),
    ...(seed === undefined ? [] : [seed]),
  ];
  const timing = (
    state: string,
    sourcePath: string,
    startedAt: number,
    detail?: Record<string, unknown>,
  ) => logPackCacheTiming('[forgeax.pack-ddc.timing]', state, sourcePath, startedAt, detail);
  const cookerIdentities = new Map(
    await Promise.all(
      options.cookers.map(
        async (cooker): Promise<[string, string | undefined]> => [
          cooker.key,
          await Promise.resolve(cooker.cacheIdentity?.()).catch(() => undefined),
        ],
      ),
    ),
  );
  const cookerIdentity = [...cookerIdentities].sort(([a], [b]) => a.localeCompare(b));
  const productKinds = (product: ScriptablePackBuildProduct) =>
    [...new Set(product.product.assets.map((asset) => asset.kind))].sort();
  // Reference identity is validated by the completed worklist. Only actual
  // content reads require an observed digest before product reuse.
  const cacheable = (product: ScriptablePackBuildProduct): boolean =>
    product.externalEvidence.every(
      (row) =>
        AssetGuid.parse(row.guid).ok &&
        (row.usage === 'reference' || typeof row.digest === 'string'),
    ) &&
    product.product.assets.every(
      (asset) =>
        !cookerIdentities.has(asset.kind) || cookerIdentities.get(asset.kind) !== undefined,
    );
  const scopedCookers = new Map(
    options.cookers.flatMap((cooker) =>
      cooker.cacheScope === undefined ? [] : [[cooker.key, cooker.cacheScope] as const],
    ),
  );
  // A product keeps the identity of every registered cooker, because one cooker may run
  // another. A cooker that declares a scope narrows only its own contribution.
  const productScopes = async (
    product: ScriptablePackBuildProduct,
  ): Promise<Record<string, readonly string[]>> => {
    const scopes: Record<string, readonly string[]> = {};
    for (const [key, cooker] of [...scopedCookers].sort(([a], [b]) => a.localeCompare(b))) {
      const scope = await Promise.resolve()
        .then(() =>
          cooker.of(
            product.product.assets.flatMap((asset) =>
              asset.kind === key ? [{ payload: asset.payload, artifacts: asset.artifacts }] : [],
            ),
          ),
        )
        .catch(() => undefined);
      if (scope !== undefined) scopes[key] = [...new Set(scope)].sort();
    }
    return scopes;
  };
  const scopeIdentities = new Map<string, Promise<string | undefined>>();
  /** Identities that replace a cooker's complete one for this product's scopes. */
  const scopedIdentities = async (
    dependencies: CookerDependencies | undefined,
  ): Promise<ReadonlyMap<string, string>> => {
    const resolved = new Map<string, string>();
    for (const [key, scope] of Object.entries(dependencies?.scopes ?? {})) {
      const cooker = scopedCookers.get(key);
      if (cooker === undefined) continue;
      const memo = `${key}\0${JSON.stringify(scope)}`;
      let pending = scopeIdentities.get(memo);
      if (pending === undefined) {
        pending = Promise.resolve()
          .then(() => cooker.identity(scope))
          .catch(() => undefined);
        scopeIdentities.set(memo, pending);
      }
      const value = await pending;
      if (value !== undefined) resolved.set(key, value);
    }
    return resolved;
  };
  const identity = (
    subject: PackBuildCacheSubject,
    schema: typeof CACHE_SCHEMA | typeof KINDS_SCHEMA,
    dependencies?: CookerDependencies,
    scoped: ReadonlyMap<string, string> = new Map(),
  ) => {
    const guid = PackageId.format(subject.subjectPackageId ?? subject.definition.packageId);
    return {
      guid,
      key: semanticDdcKey({
        schemaVersion: schema,
        importer: 'scriptable-pack',
        codec: PACK_CACHE_CODEC,
        settings: {
          sourcePath: sourceIdentity(subject.sourcePath),
          packageId: guid,
          values: subject.values ?? null,
          inheritedValues: subject.inheritedValues ?? null,
          outputVersions: options.outputVersions,
          engine: engineProducerVersion(),
          sceneComponents: BUILTIN_SCENE_COMPONENTS_DIGEST,
          ...(schema === KINDS_SCHEMA
            ? {}
            : {
                cookerIdentity:
                  dependencies?.nativeFree === true
                    ? dependencies.kinds.map((kind) => [
                        kind,
                        scoped.get(kind) ?? cookerIdentities.get(kind) ?? null,
                      ])
                    : scoped.size === 0
                      ? cookerIdentity
                      : cookerIdentity.map(([key, full]) => [key, scoped.get(key) ?? full]),
              }),
        },
        sourceBytes: (
          (schema === KINDS_SCHEMA ? subject.discoverySourceClosure : undefined) ??
          subject.sourceClosure ??
          []
        )
          .map((entry) => `${sourceIdentity(entry.path)}\0${entry.digest}`)
          .sort()
          .map((row) => new TextEncoder().encode(row)),
        declaredGuids: [guid],
        targetProfile: 'dev',
        producer: schema,
      }),
    };
  };
  const matchesHeader = (
    entry: DdcEntry | null,
    guid: string,
    schema: typeof CACHE_SCHEMA | typeof KINDS_SCHEMA,
    sourcePath: string,
  ): entry is DdcEntry => {
    const payload = entry?.payload as { schemaVersion?: string; sourcePath?: string } | undefined;
    return (
      entry?.guid === guid &&
      payload?.schemaVersion === schema &&
      payload.sourcePath === sourceIdentity(sourcePath)
    );
  };
  const readEntry = async (
    store: DdcEntryStore,
    subject: PackBuildCacheSubject,
    resolve: ScriptablePackDependencyResolver | undefined,
    dependencies: CookerDependencies,
  ) => {
    const { key, guid } = identity(
      subject,
      CACHE_SCHEMA,
      dependencies,
      await scopedIdentities(dependencies),
    );
    try {
      const entry = await store.read(key);
      if (entry === null) return { reason: 'entry-not-found', key };
      const body = entry.artifacts[PRODUCT_ARTIFACT]?.bytes;
      if (!matchesHeader(entry, guid, CACHE_SCHEMA, subject.sourcePath) || body === undefined)
        return { reason: 'entry-identity-invalid', key };
      const product = await codec.decode<ScriptablePackBuildProduct>(body);
      if (
        !product ||
        typeof product !== 'object' ||
        typeof product.inputFingerprint !== 'string' ||
        !Array.isArray(product.externalEvidence) ||
        !Array.isArray(product.product?.assets) ||
        !cacheable(product) ||
        JSON.stringify(productKinds(product)) !== JSON.stringify(dependencies.kinds) ||
        nativeFreeProduct(product) !== dependencies.nativeFree
      )
        return { reason: 'product-invalid', key };
      // The row that selected this key must describe the product it selected.
      if (
        dependencies.scopes !== undefined &&
        JSON.stringify(await productScopes(product)) !== JSON.stringify(dependencies.scopes)
      )
        return { reason: 'product-invalid', key };
      const failure = await contentDependencyFailure(product, resolve);
      if (failure !== undefined) return { key, ...failure };
      const rebound = bindScriptablePackMaterialGeneration(
        product,
        subject.publicationGeneration ?? 1,
        (cooked, at) => rebindMaterialPublicationGeneration(cooked as CookedMaterialRecord, at),
      );
      // matchesHeader already verified the entry belongs to sourceIdentity(subject.sourcePath).
      // Align product.sourceKey (and matching sourceDependencies entry) when a shared or seed
      // cache entry was produced from a symlinked root or sibling monorepo worktree.
      const aligned = alignCachedSourceKey(rebound, subject.sourcePath);
      return aligned === undefined
        ? { reason: 'generation-invalid', key }
        : { product: aligned, reason: 'hit', key };
    } catch {
      return { reason: 'entry-read-invalid', key };
    }
  };
  // A source generation determines its output kinds before native cooking.
  // This immutable discovery row selects a fully semantic product key; it is
  // never a substitute for checking current source bytes or cooker versions.
  const readDependencies = async (
    store: DdcEntryStore,
    subject: PackBuildCacheSubject,
    id = identity(subject, KINDS_SCHEMA),
  ) => {
    const entry = await store.read(id.key).catch(() => null);
    if (!matchesHeader(entry, id.guid, KINDS_SCHEMA, subject.sourcePath)) return undefined;
    const { kinds, nativeFree, outputs, reads, sourceFiles, scopes } = entry.payload as Partial<
      Record<keyof CookerDependencies, unknown>
    >;
    const scopeRows =
      scopes !== null && typeof scopes === 'object' && !Array.isArray(scopes)
        ? Object.entries(scopes as Record<string, unknown>)
        : undefined;
    if (
      typeof nativeFree !== 'boolean' ||
      !stringList(kinds) ||
      JSON.stringify(kinds) !== JSON.stringify([...new Set(kinds)].sort())
    )
      return undefined;
    return {
      kinds,
      nativeFree,
      ...defined({
        scopes: scopeRows?.every((row): row is [string, string[]] => stringList(row[1]))
          ? Object.fromEntries(scopeRows)
          : undefined,
        outputs: stringList(outputs) ? outputs : undefined,
        reads: stringList(reads) ? reads : undefined,
        sourceFiles: stringList(sourceFiles) ? sourceFiles : undefined,
      }),
    };
  };
  const withDiscoveredSources = async (
    subject: PackBuildCacheSubject,
    dependencies: CookerDependencies | undefined,
  ): Promise<PackBuildCacheSubject | undefined> => {
    if (subject.discoverySourceClosure === undefined || dependencies?.sourceFiles === undefined)
      return subject;
    const closure = new Map(
      (subject.sourceClosure ?? []).map((row) => [sourceIdentity(row.path), row]),
    );
    try {
      for (const file of dependencies.sourceFiles) {
        if (closure.has(file)) continue;
        if (file.startsWith('pkg:')) return undefined;
        const path = resolve(identityRoots[0] ?? '.', file);
        closure.set(file, { path, digest: sha256Digest(await readFile(path)) });
      }
      return { ...subject, sourceClosure: [...closure.values()] };
    } catch {
      return undefined;
    }
  };
  const write: ScriptablePackBuildProductCache['write'] = async (subject, product) => {
    const startedAt = performance.now();
    if (!cacheable(product)) {
      const badEvidence = product.externalEvidence.some(
        (row) =>
          !AssetGuid.parse(row.guid).ok ||
          (row.usage !== 'reference' && typeof row.digest !== 'string'),
      );
      timing('skip', subject.sourcePath, startedAt, {
        reason: badEvidence ? 'external-evidence' : 'unversioned-cooker',
      });
      return;
    }
    if (!(await sourceClosureCurrent(subject))) {
      timing('skip', subject.sourcePath, startedAt, { reason: 'source-changed' });
      return;
    }
    try {
      const immutable = bindScriptablePackMaterialGeneration(product, 1);
      if (immutable === undefined) return;
      const body = await codec.encode(immutable);
      if (body === undefined) {
        timing('skip', subject.sourcePath, startedAt, { reason: 'location-bound' });
        return;
      }
      const { compressed, serializedBytes } = body;
      const dependencies = {
        kinds: productKinds(product),
        nativeFree: nativeFreeProduct(product),
        scopes: await productScopes(product),
        ...(subject.discoverySourceClosure === undefined
          ? {}
          : {
              sourceFiles: (subject.sourceClosure ?? [])
                .map((row) => sourceIdentity(row.path))
                .sort(),
            }),
        outputs: product.product.assets.flatMap((asset) =>
          typeof asset.guid === 'string' ? [asset.guid.toLowerCase()] : [],
        ),
        reads: product.externalEvidence
          .filter((row) => row.usage !== 'reference')
          .map((row) => row.guid.toLowerCase()),
      };
      const id = identity(
        subject,
        CACHE_SCHEMA,
        dependencies,
        await scopedIdentities(dependencies),
      );
      const productPayload = {
        schemaVersion: CACHE_SCHEMA,
        sourcePath: sourceIdentity(subject.sourcePath),
      };
      const kindsId = identity(subject, KINDS_SCHEMA);
      const kindsPayload = {
        schemaVersion: KINDS_SCHEMA,
        sourcePath: sourceIdentity(subject.sourcePath),
        ...dependencies,
      };
      await writePackCacheEntry(local.products, id, CACHE_SCHEMA, productPayload, {
        name: PRODUCT_ARTIFACT,
        bytes: compressed,
      });
      await writePackCacheEntry(local.kinds, kindsId, KINDS_SCHEMA, kindsPayload);
      if (shared !== undefined) {
        await Promise.all([
          writePackCacheEntry(shared.products, id, CACHE_SCHEMA, productPayload, {
            name: PRODUCT_ARTIFACT,
            bytes: compressed,
          }),
          writePackCacheEntry(shared.kinds, kindsId, KINDS_SCHEMA, kindsPayload),
        ]).catch(() => {
          // Shared cache population is advisory and never fails a local build.
        });
      }
      timing('write', subject.sourcePath, startedAt, {
        key: id.key,
        serializedBytes,
        storedBytes: compressed.byteLength,
      });
    } catch {
      // Cache persistence is advisory. Serialization and DDC failures never
      // turn an otherwise valid Pack publication into a failed build.
      timing('write-failed', subject.sourcePath, startedAt);
    }
  };
  return {
    canReuse: cacheable,
    producerIdentity: sha256Digest(
      JSON.stringify([
        engineProducerVersion(),
        options.outputVersions,
        cookerIdentity,
        BUILTIN_SCENE_COMPONENTS_DIGEST,
      ]),
    ),
    async dependencies(subject) {
      for (const { kinds } of layers) {
        const metadata = await readDependencies(kinds, subject);
        if (metadata?.outputs !== undefined && metadata.reads !== undefined)
          return { outputs: metadata.outputs, reads: metadata.reads };
      }
      return undefined;
    },
    async read(subject, resolve) {
      const startedAt = performance.now();
      if (!(await sourceClosureCurrent(subject))) {
        timing('miss', subject.sourcePath, startedAt, { reason: 'source-changed' });
        return undefined;
      }
      let miss: Record<string, unknown> | undefined;
      for (const { kinds, products } of layers) {
        const id = identity(subject, KINDS_SCHEMA);
        miss ??= { reason: 'entry-not-found', key: id.key };
        const dependencies = await readDependencies(kinds, subject, id);
        if (dependencies === undefined) continue;
        const lookup = await withDiscoveredSources(subject, dependencies);
        if (lookup === undefined || (lookup !== subject && !(await sourceClosureCurrent(lookup)))) {
          miss = { reason: 'dependency-source-unavailable' };
          continue;
        }
        const entry = await readEntry(products, lookup, resolve, dependencies);
        if (entry.product !== undefined && (await sourceClosureCurrent(lookup))) {
          timing('hit', subject.sourcePath, startedAt, { key: entry.key });
          return entry.product;
        }
        miss =
          entry.product === undefined
            ? {
                key: entry.key,
                reason: entry.reason,
                ...('dependency' in entry ? { dependency: entry.dependency } : {}),
              }
            : { key: entry.key, reason: 'source-changed' };
      }
      timing('miss', subject.sourcePath, startedAt, miss);
      return undefined;
    },
    write,
  };
}

/** The same product owner also accepts Meta-backed Pack build subjects. */
export { createScriptablePackProductCache as createPackBuildProductCache };
