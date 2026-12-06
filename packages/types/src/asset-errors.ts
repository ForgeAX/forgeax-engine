/** Closed structured error contracts for Pack v2 and asset evidence. */

import type { ErrorFields } from './domain-error.js';

export type AssetLoadErrorCode =
  | 'asset-guid-invalid'
  | 'asset-kind-mismatch'
  | 'asset-not-found'
  | 'asset-not-ready'
  | 'catalog-unavailable'
  | 'catalog-discontinuous'
  | 'asset-fetch-failed'
  | 'asset-integrity-failed'
  | 'asset-package-invalid'
  | 'asset-decoder-missing'
  | 'asset-decode-failed'
  | 'asset-dependency-failed'
  | 'asset-superseded'
  | 'asset-load-cancelled'
  | 'asset-runtime-disposed';

type AssetLoadErrorBase<C extends AssetLoadErrorCode, D> = ErrorFields<C, D>;

export type AssetLoadError =
  | AssetLoadErrorBase<'asset-guid-invalid', { readonly guid: string }>
  | AssetLoadErrorBase<
      'asset-kind-mismatch',
      { readonly guid: string; readonly expectedKind: string; readonly actualKind: string }
    >
  | AssetLoadErrorBase<'asset-not-found', { readonly guid: string }>
  | AssetLoadErrorBase<'asset-not-ready', { readonly guid: string; readonly generation: number }>
  | AssetLoadErrorBase<'catalog-unavailable', { readonly scopeId: string }>
  | AssetLoadErrorBase<
      'catalog-discontinuous',
      {
        readonly scopeId: string;
        readonly expectedGeneration: number;
        readonly actualGeneration: number;
      }
    >
  | AssetLoadErrorBase<'asset-fetch-failed', { readonly guid: string; readonly packageUrl: string }>
  | AssetLoadErrorBase<
      'asset-integrity-failed',
      {
        readonly guid: string;
        readonly artifactKey: string;
        readonly expectedDigest: string;
        readonly actualDigest: string;
      }
    >
  | AssetLoadErrorBase<'asset-package-invalid', { readonly guid: string; readonly reason: string }>
  | AssetLoadErrorBase<'asset-decoder-missing', { readonly kind: string }>
  | AssetLoadErrorBase<
      'asset-decode-failed',
      {
        readonly guid: string;
        readonly kind: string;
        /** Domain owners retain their own diagnostic vocabulary across this boundary. */
        readonly cause?: {
          readonly code: string;
          readonly expected: string;
          readonly hint: string;
          readonly detail?: unknown;
        };
      }
    >
  | AssetLoadErrorBase<
      'asset-dependency-failed',
      { readonly guid: string; readonly dependencyGuid: string }
    >
  | AssetLoadErrorBase<'asset-superseded', { readonly guid: string; readonly generation: number }>
  | AssetLoadErrorBase<'asset-load-cancelled', { readonly guid: string }>
  | AssetLoadErrorBase<'asset-runtime-disposed', { readonly scopeId: string }>;

export type AssetArtifactErrorCode =
  | 'asset-artifact-path-invalid'
  | 'asset-artifact-missing'
  | 'asset-artifact-integrity-mismatch'
  | 'asset-artifact-media-unsupported'
  | 'asset-artifact-codec-unsupported'
  | 'asset-artifact-encoding-unsupported'
  | 'asset-artifact-decode-failed';

export type AssetArtifactErrorDetail =
  | {
      readonly guid: string;
      readonly artifactKey: string;
      readonly observed: string;
      readonly expected: string;
    }
  | {
      readonly guid: string;
      readonly artifactKey: string;
      readonly observed: string;
      readonly expected: string;
      readonly path: string;
    };

export type AssetArtifactError =
  | ErrorFields<
      'asset-artifact-path-invalid',
      Extract<AssetArtifactErrorDetail, { readonly artifactKey: string }>
    >
  | ErrorFields<
      'asset-artifact-missing',
      Extract<AssetArtifactErrorDetail, { readonly path: string }>
    >
  | ErrorFields<
      Exclude<AssetArtifactErrorCode, 'asset-artifact-path-invalid' | 'asset-artifact-missing'>,
      Extract<AssetArtifactErrorDetail, { readonly artifactKey: string }>
    >;

export type PackV2ErrorCode =
  | 'pack-v2-version-unsupported'
  | 'pack-v2-envelope-invalid'
  | 'pack-v2-duplicate-guid'
  | 'pack-v2-duplicate-artifact-key'
  | 'pack-v2-artifact-descriptor-invalid';

export type PackV2ErrorDetail =
  | { readonly observed: string; readonly expected: string }
  | { readonly guid: string; readonly paths: readonly string[] }
  | { readonly guid: string; readonly artifactKey: string }
  | { readonly guid: string; readonly artifactKey: string; readonly field: string };

export interface PackV2Error {
  readonly code: PackV2ErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: PackV2ErrorDetail;
}

export type AssetEvidenceErrorDetail =
  | { readonly capability: string; readonly stage: string }
  | { readonly guid: string; readonly observed: string; readonly expected: string };

export interface AssetEvidenceError {
  readonly code: AssetEvidenceErrorCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: AssetEvidenceErrorDetail;
}

export const ASSET_EVIDENCE_ERROR_HINTS = {
  'asset-evidence-capability-missing':
    'provide the missing evidence capability, then rerun asset inspect with the Catalog',
  'asset-evidence-source-conflict':
    'keep one source declaration per GUID and rerun the offline evidence projection',
  'asset-evidence-locator-conflict':
    'keep one packageUrl per GUID and rebuild the catalog before verifying the asset',
  'asset-evidence-receipt-conflict':
    'keep one producer-owned receipt per GUID and rerun cook before verifying the asset',
  'asset-evidence-digest-mismatch':
    'recook the source or restore the package bytes, then rerun artifact verification',
} satisfies Readonly<Record<string, string>>;

export type AssetEvidenceErrorCode = keyof typeof ASSET_EVIDENCE_ERROR_HINTS;
