import {
  copyRetainedZstdBytes,
  decompressRetainedZstd,
  decompressZstd,
} from '@forgeax/engine-codec/zstd';
import { validateArtifactPath } from '@forgeax/engine-pack/artifact-path';
import {
  artifactDigestHex,
  decodedArtifactRangeIssue,
  matchesArtifactSha256,
  selectDecodedArtifactBytes,
  storedArtifactRangeIssue,
} from '@forgeax/engine-pack/bundle';
import type { ArtifactDescriptor, AssetArtifactError, PackageRequest } from '@forgeax/engine-types';
import { beginLoadTimeline, err, ok, type Result } from '@forgeax/engine-types';
import { sha256 as hashSha256 } from '@noble/hashes/sha2.js';
import type { BundleTransferObservation } from '../internal/bundle-diagnostics.js';
import type { BundleRead, BundleStore } from '../internal/bundle-store.js';
import {
  bytesOf,
  type PackageFetcher,
  type PackageReadFailure,
  readPackage,
} from '../internal/package-read.js';
import { traceAssetLoadPhase } from './load-trace';

export interface ArtifactReadRequest {
  readonly packageUrl: string;
  readonly guid: string;
  readonly artifactKey: string;
  readonly descriptor: ArtifactDescriptor;
}

type ArtifactFetcher = PackageFetcher;

function fail(
  code: AssetArtifactError['code'],
  request: ArtifactReadRequest,
  expected: string,
  hint: string,
  observed: string,
): Result<never, AssetArtifactError> {
  const base = { guid: request.guid, artifactKey: request.artifactKey, observed, expected };
  return err({
    code,
    expected,
    hint,
    detail: code === 'asset-artifact-missing' ? { ...base, path: request.descriptor.path } : base,
  } as AssetArtifactError);
}

const unsupportedEncoding = (request: ArtifactReadRequest, encoding: string) =>
  fail(
    'asset-artifact-encoding-unsupported',
    request,
    "contentEncoding 'identity' or 'zstd'",
    'change the descriptor to a supported outer content encoding and re-cook the package',
    encoding,
  );

const traceArtifact = (
  phase: Parameters<typeof traceAssetLoadPhase>[0],
  request: ArtifactReadRequest,
  detail: Record<string, unknown>,
) =>
  traceAssetLoadPhase(phase, {
    guid: request.guid,
    packageUrl: request.packageUrl,
    artifactKey: request.artifactKey,
    detail,
  });

export function artifactUrl(packageUrl: string, path: string): string {
  try {
    return new URL(path, new URL(packageUrl, globalThis.location?.href)).toString();
  } catch {
    const queryIndex = packageUrl.search(/[?#]/);
    const cleanPackageUrl = queryIndex < 0 ? packageUrl : packageUrl.slice(0, queryIndex);
    const slash = cleanPackageUrl.lastIndexOf('/');
    return `${slash < 0 ? '' : cleanPackageUrl.slice(0, slash + 1)}${path}`;
  }
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) return hashSha256(bytes);
  // Web Crypto snapshots the exact view before returning its Promise.
  const input =
    bytes.buffer instanceof ArrayBuffer
      ? (bytes as Uint8Array<ArrayBuffer>)
      : (bytes.slice().buffer as ArrayBuffer);
  return new Uint8Array(await subtle.digest('SHA-256', input));
}

const MAX_DECODED_ZSTD_CACHE_BYTES = 32 * 1024 * 1024;
const DECODED_ZSTD_RETIRE_TTL_MS = 15_000;

interface CachedDecodedZstdEntry {
  readonly bytes: Uint8Array;
  lastUsedMs: number;
}

const inflightZstdDecodes = new Map<string, Promise<Awaited<ReturnType<typeof decompressZstd>>>>();
const residentZstdDecodes = new Map<string, CachedDecodedZstdEntry>();
let residentZstdDecodeBytes = 0;
let residentZstdRetireTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleDecodedZstdRetirement(): void {
  if (residentZstdRetireTimer !== undefined || residentZstdDecodes.size === 0) return;
  residentZstdRetireTimer = setTimeout(() => {
    residentZstdRetireTimer = undefined;
    const cutoff = Date.now() - DECODED_ZSTD_RETIRE_TTL_MS;
    for (const [key, entry] of residentZstdDecodes) {
      if (entry.lastUsedMs <= cutoff) {
        residentZstdDecodes.delete(key);
        residentZstdDecodeBytes = Math.max(0, residentZstdDecodeBytes - entry.bytes.byteLength);
      }
    }
    if (residentZstdDecodes.size > 0) scheduleDecodedZstdRetirement();
  }, DECODED_ZSTD_RETIRE_TTL_MS);
  const handle = residentZstdRetireTimer as unknown as { unref?: () => void };
  handle.unref?.();
}

function storeResidentDecodedZstd(key: string, bytes: Uint8Array): void {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_DECODED_ZSTD_CACHE_BYTES) return;
  const existing = residentZstdDecodes.get(key);
  if (existing !== undefined) {
    residentZstdDecodes.delete(key);
    residentZstdDecodeBytes = Math.max(0, residentZstdDecodeBytes - existing.bytes.byteLength);
  }
  while (
    residentZstdDecodes.size > 0 &&
    residentZstdDecodeBytes + bytes.byteLength > MAX_DECODED_ZSTD_CACHE_BYTES
  ) {
    const oldestKey = residentZstdDecodes.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = residentZstdDecodes.get(oldestKey);
    residentZstdDecodes.delete(oldestKey);
    if (oldest !== undefined) {
      residentZstdDecodeBytes = Math.max(0, residentZstdDecodeBytes - oldest.bytes.byteLength);
    }
  }
  residentZstdDecodes.set(key, { bytes, lastUsedMs: Date.now() });
  residentZstdDecodeBytes += bytes.byteLength;
  scheduleDecodedZstdRetirement();
}

export function clearDecodedArtifactCache(): void {
  if (residentZstdRetireTimer !== undefined) {
    clearTimeout(residentZstdRetireTimer);
    residentZstdRetireTimer = undefined;
  }
  residentZstdDecodes.clear();
  inflightZstdDecodes.clear();
  residentZstdDecodeBytes = 0;
}

export function inspectDecodedArtifactCache(): {
  readonly entries: number;
  readonly inflight: number;
  readonly bytes: number;
  readonly maxBytes: number;
} {
  return {
    entries: residentZstdDecodes.size,
    inflight: inflightZstdDecodes.size,
    bytes: residentZstdDecodeBytes,
    maxBytes: MAX_DECODED_ZSTD_CACHE_BYTES,
  };
}

function resolveZstdDecodeCacheKey(request: ArtifactReadRequest): string | undefined {
  if (request.descriptor.mediaType === 'text/wgsl') return undefined;
  const range = request.descriptor.byteRange;
  if (range === undefined) return undefined;
  const url = artifactUrl(request.packageUrl, request.descriptor.path);
  return `bundle\0${url}\0${range.bundleDigest}\0${range.offset}:${range.length}`;
}

export async function decodeArtifactTransport(
  bytes: Uint8Array,
  request: ArtifactReadRequest,
): Promise<Result<Uint8Array, AssetArtifactError>> {
  const encoding = request.descriptor.contentEncoding ?? 'identity';
  if (encoding === 'identity') return ok(bytes);
  if (encoding !== 'zstd') return unsupportedEncoding(request, encoding);
  const borrowGroup = request.descriptor.decodedRange !== undefined;
  const cacheKey = resolveZstdDecodeCacheKey(request);
  if (cacheKey !== undefined) {
    const cached = residentZstdDecodes.get(cacheKey);
    if (cached !== undefined) {
      cached.lastUsedMs = Date.now();
      residentZstdDecodes.delete(cacheKey);
      residentZstdDecodes.set(cacheKey, cached);
      return ok(borrowGroup ? cached.bytes : cached.bytes.slice());
    }
    let pending = inflightZstdDecodes.get(cacheKey);
    if (pending === undefined) {
      const encoded = bytes;
      const run = decompressZstd(encoded)
        .then((decoded) => {
          if (decoded.ok) storeResidentDecodedZstd(cacheKey, decoded.value);
          return decoded;
        })
        .finally(() => {
          if (inflightZstdDecodes.get(cacheKey) === run) inflightZstdDecodes.delete(cacheKey);
        });
      inflightZstdDecodes.set(cacheKey, run);
      pending = run;
    }
    const shared = await pending;
    return shared.ok
      ? ok(borrowGroup ? shared.value : shared.value.slice())
      : fail(
          'asset-artifact-decode-failed',
          request,
          'valid bytes for the declared outer content encoding',
          're-cook the artifact and verify the stored bytes before loading again',
          JSON.stringify(shared.error.detail),
        );
  }
  const decoded = await (request.descriptor.mediaType === 'text/wgsl'
    ? decompressRetainedZstd(bytes)
    : decompressZstd(bytes));
  return decoded.ok
    ? ok(decoded.value)
    : fail(
        'asset-artifact-decode-failed',
        request,
        'valid bytes for the declared outer content encoding',
        're-cook the artifact and verify the stored bytes before loading again',
        JSON.stringify(decoded.error.detail),
      );
}

export async function finishArtifactBytes(
  bytes: Uint8Array,
  request: ArtifactReadRequest,
): Promise<Result<Uint8Array, AssetArtifactError>> {
  const selected = selectDecodedArtifactBytes(bytes, request.descriptor);
  if (!selected.ok)
    return fail(
      'asset-artifact-integrity-mismatch',
      request,
      'a bounded decoded artifact window',
      'rebuild the player package and retry',
      selected.error,
    );
  const verified = await verifyArtifactBytes(selected.value, request);
  if (verified.ok && selected.value !== bytes)
    copyRetainedZstdBytes(bytes, verified.value, request.descriptor.decodedRange?.offset ?? 0);
  return verified;
}

export async function verifyArtifactBytes(
  bytes: Uint8Array,
  request: ArtifactReadRequest,
): Promise<Result<Uint8Array, AssetArtifactError>> {
  const expectedLength = request.descriptor.byteLength;
  if (expectedLength !== undefined && expectedLength !== bytes.byteLength)
    return fail(
      'asset-artifact-integrity-mismatch',
      request,
      `decoded artifact byteLength ${expectedLength}`,
      're-cook the package or update its artifact descriptor to match the bytes',
      String(bytes.byteLength),
    );
  const integrity = request.descriptor.integrity;
  if (integrity === undefined) return ok(bytes);
  const digest = await sha256(bytes);
  if (!matchesArtifactSha256(integrity.digest, digest))
    return fail(
      'asset-artifact-integrity-mismatch',
      request,
      `sha256 digest ${integrity.digest}`,
      're-cook the artifact or replace the corrupted stored bytes',
      artifactDigestHex(digest),
    );
  return ok(bytes);
}

export async function readStoredArtifact(
  request: ArtifactReadRequest,
  fetcher: ArtifactFetcher,
  url: string,
  range?: ArtifactDescriptor['byteRange'],
  init?: PackageRequest,
  entry = false,
  observe?: (response: BundleTransferObservation) => void,
): Promise<Result<Uint8Array, PackageReadFailure | AssetArtifactError>> {
  // A browser passes the requests for one URL through its HTTP cache one at a time, and each
  // waits for its own round trip when the host asks for revalidation. Entries of one Bundle are
  // read together and each answers to its own digest, so they skip that cache.
  const window =
    entry && range !== undefined
      ? {
          ...init,
          cache: 'no-store' as const,
          headers: { range: `bytes=${range.offset}-${range.offset + range.length - 1}` },
        }
      : init;
  const read = await readPackage(
    fetcher,
    url,
    async (response) => {
      const bytes = await bytesOf(response);
      const header = response.headers.get('content-length');
      const length = header === null ? NaN : Number(header);
      observe?.({
        status: response.status,
        entityBytes: bytes.byteLength,
        contentLength: Number.isSafeInteger(length) && length >= 0 ? length : null,
      });
      return bytes;
    },
    window,
  );
  if (!read.ok || range === undefined) return read;
  // A whole Bundle is always longer than one entry; the entry's owner verifies it.
  if (entry && read.value.byteLength === range.length) return read;
  return verifyArtifactBytes(read.value, {
    ...request,
    descriptor: {
      path: request.descriptor.path,
      mediaType: request.descriptor.mediaType,
      integrity: { algorithm: 'sha256', digest: range.bundleDigest },
    },
  });
}

export interface BundledArtifactRead<Failure> {
  readonly fetcher: ArtifactFetcher;
  /** Resolved Bundle file URL. */
  readonly url: string;
  readonly init?: PackageRequest;
  /** The Bundle could not be read or did not match its digest. */
  unreadable(error: PackageReadFailure | AssetArtifactError): Failure;
  /** This owner's entry failed to decode or verify. */
  rejected(error: AssetArtifactError): Failure;
  /** The stored window is not one complete Bundle entry. */
  invalid(reason: string): Failure;
}

function bundleRead<Failure>(
  bundles: BundleStore<Failure>,
  request: ArtifactReadRequest,
  read: BundledArtifactRead<Failure>,
  range: NonNullable<ArtifactDescriptor['byteRange']>,
): BundleRead<Failure> {
  const { url, fetcher } = read;
  return {
    url,
    range,
    fetch: async (window) => {
      const fetched = await readStoredArtifact(
        request,
        fetcher,
        url,
        range,
        read.init,
        window,
        (response) =>
          bundles.transfers.observe(
            `${url}\0${range.bundleDigest}`,
            window ? range.length : undefined,
            response,
          ),
      );
      if (read.init?.signal?.aborted) return err(read.invalid('Bundle read cancelled'));
      return fetched.ok ? fetched : err(read.unreadable(fetched.error));
    },
    invalid: read.invalid,
  };
}

/** Start the verified transport without claiming a decoded artifact window. */
export async function prefetchArtifactBundle<Failure>(
  bundles: BundleStore<Failure>,
  request: ArtifactReadRequest,
  read: BundledArtifactRead<Failure>,
): Promise<void> {
  const range = request.descriptor.byteRange;
  if (range !== undefined) await bundles.prefetch(bundleRead(bundles, request, read, range));
}

/** Read one Bundle entry through the resident Bundle store and verify it for `request`. */
export async function readBundledArtifact<Failure>(
  bundles: BundleStore<Failure>,
  request: ArtifactReadRequest,
  read: BundledArtifactRead<Failure>,
): Promise<Result<Uint8Array, Failure>> {
  const { descriptor } = request;
  const range = descriptor.byteRange;
  if (range === undefined) return err(read.invalid('no Bundle window'));
  const grouped = descriptor.decodedRange !== undefined;
  const rejected = (result: Result<Uint8Array, AssetArtifactError>) =>
    result.ok ? result : err(read.rejected(result.error));
  const entry = await bundles.read({
    ...bundleRead(bundles, request, read, range),
    finish: async (stored) =>
      rejected(
        grouped
          ? await decodeArtifactTransport(stored, request)
          : await readArtifact(request, read.fetcher, async () => ok(stored)),
      ),
    reuse: async (copy) =>
      grouped ? ok(copy) : rejected(await verifyArtifactBytes(copy, request)),
    // A decoded group is read only to select and verify a private member.
    shared: grouped,
    ...(descriptor.integrity === undefined || grouped
      ? {}
      : { digest: descriptor.integrity.digest }),
  });
  // A decoded group is shared; each owner selects and verifies its own range.
  return entry.ok && grouped ? rejected(await finishArtifactBytes(entry.value, request)) : entry;
}

export async function readArtifact(
  request: ArtifactReadRequest,
  fetcher: ArtifactFetcher = (url, init) => globalThis.fetch(url, init),
  readBytes: (
    url: string,
    range?: ArtifactDescriptor['byteRange'],
  ) => Promise<Result<Uint8Array, PackageReadFailure | AssetArtifactError>> = async (
    url,
    range,
  ) => {
    const read = await readStoredArtifact(request, fetcher, url, range);
    return !read.ok || range === undefined
      ? read
      : ok(read.value.slice(range.offset, range.offset + range.length));
  },
): Promise<Result<Uint8Array, AssetArtifactError>> {
  if (request.descriptor.mediaType.trim().length === 0)
    return fail(
      'asset-artifact-media-unsupported',
      request,
      'a non-empty durable artifact mediaType',
      'set the artifact mediaType during production and re-publish the package',
      request.descriptor.mediaType,
    );
  const path = validateArtifactPath(request.descriptor.path, {
    packageRoot: request.packageUrl,
    guid: request.guid,
    artifactKey: request.artifactKey,
  });
  if (!path.ok) return path;

  const encoding = request.descriptor.contentEncoding ?? 'identity';
  if (encoding !== 'identity' && encoding !== 'zstd') return unsupportedEncoding(request, encoding);

  const range = request.descriptor.byteRange;
  const decodedIssue = decodedArtifactRangeIssue(request.descriptor);
  if (decodedIssue !== undefined)
    return fail(
      'asset-artifact-integrity-mismatch',
      request,
      'a bounded decoded artifact window',
      'rebuild the player package and retry',
      decodedIssue,
    );
  if (storedArtifactRangeIssue(request.descriptor) !== undefined)
    return fail(
      'asset-artifact-integrity-mismatch',
      request,
      'a safe stored byte window with individual artifact integrity and no streaming delivery',
      'rebuild the artifact transport and retry the same GUID',
      'invalid byteRange',
    );

  const url = artifactUrl(request.packageUrl, path.value);
  traceArtifact('artifact.fetch.start', request, { url });
  const read = await readBytes(url, range);
  if (!read.ok) {
    if ('code' in read.error)
      return fail(
        read.error.code,
        request,
        read.error.expected,
        read.error.hint,
        read.error.detail.observed,
      );
    return fail(
      'asset-artifact-missing',
      request,
      `readable artifact at ${path.value}`,
      `${read.error.observed} at ${url}; publish the artifact at the declared package-relative path and retry the load (${read.error.attempts} request(s))`,
      read.error.observed,
    );
  }
  if (range !== undefined && read.value.byteLength !== range.length)
    return fail(
      'asset-artifact-integrity-mismatch',
      request,
      `stored artifact window length ${range.length}`,
      'rebuild the artifact transport and retry the same GUID',
      String(read.value.byteLength),
    );
  const bytes = read.value;
  traceArtifact('artifact.body.complete', request, { byteLength: bytes.byteLength });
  const endDecode = beginLoadTimeline('decode', url, {
    stage: 'artifact',
    encoding,
    guid: request.guid,
  });
  const decoded = await decodeArtifactTransport(bytes, request);
  if (!decoded.ok) return decoded;
  traceArtifact('artifact.decode.complete', request, { byteLength: decoded.value.byteLength });
  const verified = await finishArtifactBytes(decoded.value, request);
  endDecode(decoded.value.byteLength, { verified: verified.ok });
  traceArtifact('artifact.verify.complete', request, { ok: verified.ok });
  return verified;
}
