import type { Asset, AssetError, MaterialError, Result } from '@forgeax/engine-types';

export interface CollectedAssetReference {
  readonly target: string;
  readonly expectedKind: string | readonly string[];
  readonly field: string;
}

export type AssetReferenceCollector = (asset: Asset) => readonly CollectedAssetReference[];

export type PayloadPreparer = (asset: Asset) => Result<Asset, AssetError | MaterialError>;

const assetReferenceCollectors = new Map<string, AssetReferenceCollector>();
const payloadPreparers = new Map<string, PayloadPreparer>();

function normalizeAssetKindKey(kind: string, role: string): string {
  const normalized = kind.trim();
  if (normalized.length === 0) {
    throw new TypeError(`${role} asset kind must be a non-empty string`);
  }
  return normalized;
}

/** Register a domain-owned reference edge collector for a custom or plugin asset kind. */
export function registerAssetReferenceCollector(
  kind: string,
  collector: AssetReferenceCollector,
): void {
  const normalized = normalizeAssetKindKey(kind, 'Reference collector');
  if (typeof collector !== 'function') {
    throw new TypeError(`Reference collector for "${normalized}" must be a function`);
  }
  assetReferenceCollectors.set(normalized, collector);
}

export function getAssetReferenceCollector(kind: string): AssetReferenceCollector | undefined {
  return assetReferenceCollectors.get(kind);
}

export function hasAssetReferenceCollector(kind: string): boolean {
  return assetReferenceCollectors.has(kind);
}

/** Register a domain-owned synchronous payload preparer whose decoder owns payload validation. */
export function registerPayloadPreparer(kind: string, preparer: PayloadPreparer): void {
  const normalized = normalizeAssetKindKey(kind, 'Payload preparer');
  if (typeof preparer !== 'function') {
    throw new TypeError(`Payload preparer for "${normalized}" must be a function`);
  }
  payloadPreparers.set(normalized, preparer);
}

export function getPayloadPreparer(kind: string): PayloadPreparer | undefined {
  return payloadPreparers.get(kind);
}

export function hasPayloadPreparer(kind: string): boolean {
  return payloadPreparers.has(kind);
}
