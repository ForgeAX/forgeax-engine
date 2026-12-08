import {
  ANIMATION_CLIP_SAMPLES_ARTIFACT,
  encodeAnimationClipSamples,
} from '@forgeax/engine-pack/runtime';
import type {
  ArtifactDescriptor,
  AssetRef,
  CookProduct,
  CookReceipt,
  ImportedArtifactBody,
  ImportedAsset,
  ImportProduct,
  Result,
} from '@forgeax/engine-types';
import { err, ok, sha256Async } from '@forgeax/engine-types';
import { projectMaterialPayloadTransport } from './material-pack-transport.js';
import { buildArtifactDescriptor, defined, normaliseForPack } from './pack-value.js';

export interface TerminalImportProduct<P = unknown> extends ImportProduct<P> {
  readonly refs: readonly AssetRef[];
  readonly artifacts: Readonly<Record<string, ImportedArtifactBody>>;
  readonly receipts: readonly CookReceipt[];
  readonly diagnostics: readonly unknown[];
  readonly sourceRevision: string;
  readonly sourceKey?: string;
}

export type ImportAssetProduct<P = unknown> = Pick<
  ImportedAsset<P>,
  'payload' | 'refs' | 'artifacts'
>;

export interface ImportProductContractError {
  readonly code: 'import-product-invalid';
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly field: string };
}

function invalidProduct(field: string): Result<never, ImportProductContractError> {
  return err({
    code: 'import-product-invalid',
    expected: 'a complete terminal import product with source identity',
    hint: 'preserve refs, artifacts, receipts, diagnostics, and source revision at the product boundary',
    detail: { field },
  });
}

export function flattenAssetArtifacts(
  assets: readonly Pick<ImportedAsset<unknown>, 'guid' | 'artifacts'>[],
) {
  return Object.fromEntries(
    assets.flatMap((asset) =>
      Object.entries(asset.artifacts).map(([key, artifact]) => [`${asset.guid}/${key}`, artifact]),
    ),
  );
}

export function createImportProduct<P = unknown>(
  input: TerminalImportProduct<P>,
): Result<TerminalImportProduct<P>, ImportProductContractError> {
  for (const field of ['assets', 'sourceDependencies', 'refs', 'receipts', 'diagnostics'] as const)
    if (!Array.isArray(input[field])) return invalidProduct(field);
  if (input.sourceRevision.trim().length === 0) return invalidProduct('sourceRevision');
  if (input.artifacts === null || typeof input.artifacts !== 'object')
    return invalidProduct('artifacts');
  return ok({ ...input });
}

async function sha256DigestWebCrypto(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle)
    throw new Error('Web Crypto API is required for importer digests');
  return `sha256:${await sha256Async(bytes)}`;
}

function concatBytes(chunks: readonly (Uint8Array | string)[]): Uint8Array {
  const encoder = new TextEncoder();
  const encoded = chunks.map((chunk) =>
    typeof chunk === 'string' ? encoder.encode(chunk) : chunk,
  );
  const bytes = new Uint8Array(encoded.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of encoded) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function productDigest(
  asset: ImportedAsset<unknown>,
  artifacts: Readonly<Record<string, ArtifactDescriptor>>,
): Promise<string> {
  const chunks: (Uint8Array | string)[] = [
    // Digest the same value representation that Pack publishes. Native byte views
    // otherwise stringify as large indexed objects instead of JSON arrays.
    JSON.stringify(normaliseForPack(projectImportedAssetPayload(asset))),
    JSON.stringify(asset.refs.map((ref) => ref.guid)),
    JSON.stringify(artifacts),
  ];
  for (const [key, artifact] of Object.entries(asset.artifacts).sort(([a], [b]) =>
    a.localeCompare(b),
  ))
    chunks.push(key, artifact.bytes);
  return sha256DigestWebCrypto(concatBytes(chunks));
}

async function artifactDescriptors(
  artifacts: Readonly<Record<string, ImportedArtifactBody>>,
): Promise<Readonly<Record<string, ArtifactDescriptor>>> {
  const entries: [string, ArtifactDescriptor][] = [];
  for (const [path, artifact] of Object.entries(artifacts)) {
    entries.push([
      path,
      buildArtifactDescriptor(
        path,
        artifact.bytes,
        artifact.mediaType,
        await sha256DigestWebCrypto(artifact.bytes),
        { delivery: artifact.delivery, assetCodec: artifact.assetCodec },
      ),
    ]);
  }
  return Object.fromEntries(entries);
}

export function projectImportedAssetPayload(
  asset: ImportedAsset<unknown>,
): Record<string, unknown> {
  const payload = asset.payload as Record<string, unknown>;
  if (Object.keys(asset.artifacts).length === 0) return payload;
  if (asset.kind === 'material')
    return projectMaterialPayloadTransport(payload, asset.artifacts) as Record<string, unknown>;
  if (asset.kind === 'mesh' && asset.artifacts.body !== undefined)
    return { kind: 'mesh', ...defined({ distanceField: payload.distanceField }) };
  if (
    asset.kind === 'animation-clip' &&
    asset.artifacts[ANIMATION_CLIP_SAMPLES_ARTIFACT] !== undefined
  )
    return encodeAnimationClipSamples(payload)?.payload ?? payload;
  if (
    asset.kind === 'particle-effect' &&
    asset.artifacts['particle-effect/program.json'] !== undefined
  ) {
    const { program: _publishedArtifact, ...summary } = payload;
    return summary;
  }
  if (asset.kind === 'texture' || asset.kind === 'equirect') {
    const { data: _runtimeBytes, ...metadata } = payload;
    return metadata;
  }
  return payload;
}

/** Convert each importer asset into the shared completed producer product. */
export async function finalizeImportProducts(
  product: ImportProduct<unknown>,
  inputFingerprint: string,
): Promise<readonly CookProduct[]> {
  const products: CookProduct[] = [];
  for (const asset of product.assets) {
    const artifacts = await artifactDescriptors(asset.artifacts);
    const digest = await productDigest(asset, artifacts);
    products.push({
      guid: asset.guid,
      payload: asset.payload,
      refs: asset.refs.map((ref) => ref.guid),
      artifacts,
      digest,
      receipt: {
        guid: asset.guid,
        origin: 'sourceMeta' as const,
        status: 'succeeded' as const,
        inputFingerprint,
        outputDigest: digest,
      },
    });
  }
  return products;
}
