import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { finalizePackageTransportSource } from '@forgeax/engine-pack/build';
import { DdcEntryStore, semanticDdcKey } from '@forgeax/engine-pack/ddc';
import { PackageId } from '@forgeax/engine-pack/source';
import type { ScriptablePackBuildProduct } from './scriptable-pack-build-core.js';
import type { ScriptablePackInput } from './scriptable-pack-host.js';
import {
  createPackCacheCodec,
  logPackCacheTiming,
  memoizedSha256Hex,
  packCacheRoots,
  writePackCacheEntry,
} from './scriptable-pack-product-cache.js';

type Transport = Awaited<ReturnType<typeof finalizePackageTransportSource>>;
type StoredArtifact = Omit<Transport['artifacts'][number], 'bytes'> & {
  readonly byteLength: number;
  readonly digest: string;
};
type StoredTransport = Omit<Transport, 'artifacts'> & {
  readonly artifacts: readonly StoredArtifact[];
};
const SCHEMA = 'scriptable-pack-transport/1';
const BODY = 'transport.v8.br';
let ownerIdentity: Promise<string | undefined> | undefined;

/** Cache the projection, never a second copy of the producer's binary artifacts. */
export async function createScriptablePackTransportCache(options: {
  readonly root: string;
  readonly identityRoot?: string;
  readonly canReuse: (product: ScriptablePackBuildProduct) => boolean;
}) {
  const roots = await packCacheRoots(options.identityRoot);
  const codec = createPackCacheCodec(roots, 128 * 1024 ** 2);
  const store = new DdcEntryStore(join(options.root, 'scriptable-pack-transports'));
  ownerIdentity ??= Promise.all([
    readFile(fileURLToPath(import.meta.url)),
    readFile(fileURLToPath(import.meta.resolve('@forgeax/engine-pack/build'))),
  ])
    .then(([owner, pack]) => createHash('sha256').update(owner).update(pack).digest('hex'))
    .catch(() => undefined);
  const identity = async (source: ScriptablePackInput, product: ScriptablePackBuildProduct) => {
    const owner = await ownerIdentity;
    if (
      !source.transportIdentity?.trim() ||
      !source.sourceClosure.length ||
      !options.canReuse(product) ||
      owner === undefined
    )
      return undefined;
    const guid = PackageId.format(source.subjectPackageId ?? source.definition.packageId);
    const enc = new TextEncoder();
    const key = semanticDdcKey({
      schemaVersion: SCHEMA,
      importer: 'scriptable-pack-transport',
      codec: `node-v8/${process.versions.v8}`,
      settings: {
        owner,
        locationSlots: roots.length,
        policy: source.transportIdentity,
        generation: source.publicationGeneration,
      },
      sourceBytes: [
        enc.encode(product.inputFingerprint),
        enc.encode(
          roots[0] === undefined
            ? source.sourcePath
            : relative(roots[0], source.sourcePath).replaceAll('\\', '/'),
        ),
      ],
      declaredGuids: [guid],
      targetProfile: 'dev',
      producer: SCHEMA,
    });
    return { key, guid };
  };
  const timing = (state: string, source: ScriptablePackInput, started: number) =>
    logPackCacheTiming('[forgeax.pack-transport.timing]', state, source.sourcePath, started);
  return {
    async read(
      source: ScriptablePackInput,
      product: ScriptablePackBuildProduct,
    ): Promise<Transport | undefined> {
      const started = performance.now();
      try {
        const id = await identity(source, product);
        if (id === undefined) return undefined;
        const entry = await store.read(id.key);
        const body = entry?.artifacts[BODY]?.bytes;
        if (entry?.guid !== id.guid || body === undefined) {
          timing('miss', source, started);
          return undefined;
        }
        const data = await codec.decode<StoredTransport>(body);
        if (
          data?.pack?.schemaVersion !== '2.0.0' ||
          !Array.isArray(data.artifacts) ||
          typeof data.digest !== 'string'
        )
          return undefined;
        const assets = new Map(product.product.assets.map((asset) => [asset.guid, asset]));
        const digests = new WeakMap<Uint8Array, string>();
        const artifacts: Transport['artifacts'] = [];
        for (const { byteLength, digest, ...artifact } of data.artifacts) {
          const bytes = assets.get(artifact.guid)?.artifacts[artifact.localKey]?.bytes;
          if (
            !bytes ||
            bytes.byteLength !== byteLength ||
            memoizedSha256Hex(digests, bytes) !== digest
          )
            return undefined;
          artifacts.push({ ...artifact, bytes });
        }
        timing('hit', source, started);
        return { ...data, artifacts };
      } catch {
        return undefined;
      }
    },
    async write(
      source: ScriptablePackInput,
      product: ScriptablePackBuildProduct,
      transport: Transport,
    ): Promise<void> {
      const started = performance.now();
      try {
        const id = await identity(source, product);
        if (id === undefined) return;
        const digests = new WeakMap<Uint8Array, string>();
        const artifacts = transport.artifacts.map(({ bytes, ...artifact }) => ({
          ...artifact,
          byteLength: bytes.byteLength,
          digest: memoizedSha256Hex(digests, bytes),
        }));
        const body = await codec.encode({ ...transport, artifacts });
        if (body === undefined) return;
        await writePackCacheEntry(
          store,
          id,
          SCHEMA,
          { schemaVersion: SCHEMA },
          { name: BODY, bytes: body.compressed },
          product.inputFingerprint,
        );
        timing('write', source, started);
      } catch {
        timing('write-failed', source, started);
      }
    },
  };
}
