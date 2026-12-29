import type { PackageResponse } from '@forgeax/engine-types';

/** Own an immutable response body for retained publications and native file reads. */
export function createPackageResponse(
  source: Uint8Array,
  options: { readonly status?: number; readonly mediaType?: string } = {},
): PackageResponse {
  const bytes = source.slice();
  const status = options.status ?? 200;
  let used = false;
  const consume = (): Uint8Array<ArrayBuffer> => {
    if (used) throw new TypeError('package response body has already been consumed');
    used = true;
    return bytes;
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => (name.toLowerCase() === 'content-type' ? (options.mediaType ?? null) : null),
    },
    get bodyUsed() {
      return used;
    },
    async arrayBuffer() {
      return consume().buffer;
    },
    async text() {
      return new TextDecoder('utf-8', { fatal: true }).decode(consume());
    },
    async json() {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(consume()));
    },
  };
}

export * from './animation-clip-samples.js';
export { validateArtifactPath } from './artifact-path.js';
export * from './asset-extension-registry.js';
export { decodePackBlob, type PackBlob, validatePackBlob } from './blob.js';
export { projectPackageCatalog } from './catalog-projection.js';
export {
  type CatalogNavigationRow,
  decodeCatalogWire,
  encodeCatalogWire,
  readCatalogNavigationRow,
} from './catalog-wire.js';
export * from './data.js';
export * from './fixed-publication.js';
export {
  canonicalJsonValue,
  compareCanonicalStrings,
  hasText,
  isPlainRecord,
  isRecord,
  isSha256Digest,
  isStringArray,
} from './internal-json.js';
export { decodeMaterialProgramWire, encodeMaterialProgramWire } from './material-program-wire.js';
export * from './pack-generation-registry.js';
export { validatePluginAsset } from './plugin-asset.js';
export * from './program.js';
export {
  bindRuntimePackScope,
  createRuntimePackPublication,
  type FixedPackExecution,
  type FixedPackPublication,
  type RuntimePackAssetInput,
  type RuntimePackEnvelope,
  type RuntimePackInput,
  type RuntimePackPublication,
  type RuntimePackPublicationInput,
  stripRuntimePackLifecycle,
} from './runtime-publication.js';
export { parsePackV2, validateMeta, validatePackV2 } from './schema-compiled.js';

import { attachPackPluginDescriptor } from './plugin-descriptor.js';

/** Descriptor plugin for runtime Pack publication reading and verification. */
export function packRuntimePlugin() {
  return attachPackPluginDescriptor(
    {
      id: 'forgeax.pack.runtime',
      displayName: 'Pack Runtime',
      realm: 'shared',
      origin: 'engine',
      summary: 'Runtime Pack catalog reading, blob decoding, and fixed publication verification.',
    },
    {
      name: 'pack-runtime',
      apply() {
        // Functional runtime helpers; zero startup work.
      },
    },
  );
}
