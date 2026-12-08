import { isNonEmptyString, isNonNegInt, isRecord } from './_guards.js';
import type {
  AssetAuthoringCapability,
  AssetPublicationEnvelope,
  AssetRelation,
  CatalogDiagnostic,
  CatalogLifecycle,
  CatalogProjection,
  CatalogSubject,
  CookExecution,
  ProviderProvenance,
  ResourceRevision,
  SourceOverrideDescriptor,
  SourceOverrideMap,
  TopologyDiff,
} from './asset-producer';
import { canonicalJson } from './canonical-json.js';
import type { ErrorFields } from './domain-error.js';
import { err, ok, type Result } from './result';

export type {
  AssetPublicationEnvelope,
  AssetPublicationEvidenceUsage,
  AssetPublicationExternalEvidence,
  AssetPublicationFailure,
  AssetPublicationFailureStage,
  AssetPublicationLocator,
  AssetPublicationOutput,
  AssetPublicationReceipt,
  AssetPublicationRecovery,
  CatalogLifecycle,
  CatalogProjection,
  CatalogSubject,
  CookExecution,
} from './asset-producer';

/** One producer revision point in a catalog continuity window. */
export interface CatalogRevisionPoint {
  readonly rootId: string;
  readonly revision: number;
}

/** Baseline/current revision sets used to reject stale or partial updates. */
export interface CatalogRevisionWindow {
  readonly baseline: readonly CatalogRevisionPoint[];
  readonly current: readonly CatalogRevisionPoint[];
}

/** One stable row from a development or build catalog snapshot. */
export interface CatalogEntry {
  readonly guid: string;
  /** GUID-to-pack navigation only; artifact paths live inside Pack v2. */
  readonly packageUrl: string;
  readonly kind: string;
  /** Producer-owned placement/binding facts; absent only on legacy rows. */
  readonly authoring?: AssetAuthoringCapability;
  /** Source declaration navigation for diagnostics, not runtime content. */
  readonly sourcePath: string;
  /** Stable package identity; path is a locator, never the package identity. */
  readonly packageId?: string;
  /** Producer-owned importer/provider identity and version. */
  readonly provenance?: ProviderProvenance;
  /** Producer-owned resource/package revision used for conflict checks. */
  readonly revision?: ResourceRevision;
  /** Stable producer key for imported-output topology matching; never infer it from sourceIndex. */
  readonly sourceKey?: string;
  /** Producer-declared output position; never used as identity when sourceKey exists. */
  readonly sourceIndex?: number;
  /** Producer-owned author facts carried through the catalog without interpretation. */
  readonly sourceOverrides?: SourceOverrideMap;
  readonly sourceOverrideDescriptors?: readonly SourceOverrideDescriptor[];
  /** Typed graph edges emitted by the producer. */
  readonly relations?: readonly AssetRelation[];
  /** Structured producer diagnostics; consumers must not parse messages. */
  readonly diagnostics?: readonly CatalogDiagnostic[];
  readonly name?: string;
  /** Optional navigation to the producer-owned cook receipt. */
  readonly cookReceiptUrl?: string;
  readonly refs?: readonly string[];
  /** Explicit producer-owned runtime projection axes. */
  readonly subject?: CatalogSubject;
  readonly execution?: CookExecution;
  readonly lifecycle?: CatalogLifecycle;
  readonly projection?: CatalogProjection;
  /** Complete Engine publication tuple, when this row came from a source package. */
  readonly publication?: AssetPublicationEnvelope;
}

/**
 * A folded, neutral set of catalog-row changes keyed by stable GUID.
 *
 * `authority` and `diagnostics` tell AI-readable consumers whether the delta
 * is safe to apply; a degraded delta carries no identity-bearing changes.
 */
export interface CatalogDelta {
  /** Runtime realm identity for dev publications; absent for immutable legacy builds. */
  readonly scopeId?: string;
  readonly generation?: number;
  readonly added: readonly CatalogEntry[];
  readonly changed: readonly CatalogEntry[];
  readonly removed: readonly CatalogEntry['guid'][];
  /** Optional topology evidence for imported-output changes in this delta. */
  readonly topology?: readonly TopologyDiff[];
  /** Present when a watch revision was supplied for continuity validation. */
  readonly authority?: 'authoritative' | 'degraded';
  /** Machine-readable continuity or topology diagnostics. */
  readonly diagnostics?: readonly CatalogDiagnostic[];
  readonly revisions?: CatalogRevisionWindow;
}

export type CatalogDeltaValidationError = ErrorFields<
  'catalog-delta-invalid',
  { readonly field: string }
>;

function catalogInvalid(field: string): Result<never, CatalogDeltaValidationError> {
  return err({
    code: 'catalog-delta-invalid',
    expected: 'a CatalogDelta with complete row identity and string removals',
    hint: 'discard the delta and enumerate a verified catalog snapshot',
    detail: { field },
  });
}

const opt = (value: unknown, check: (v: unknown) => boolean): boolean =>
  value === undefined || check(value);

const isStr = (value: unknown): boolean => typeof value === 'string';

const isOneOf =
  <T extends string>(allowed: readonly T[]) =>
  (value: unknown): boolean =>
    typeof value === 'string' && (allowed as readonly string[]).includes(value);

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isSubjectRef(value: unknown): boolean {
  return (
    isRecord(value) &&
    isOneOf(['asset', 'package', 'resource'])(value.type) &&
    isNonEmptyString(value.id)
  );
}

function isRevision(value: unknown): value is ResourceRevision {
  return (
    isRecord(value) &&
    isNonEmptyString(value.digest) &&
    isNonNegInt(value.observedAt) &&
    isNonEmptyString(value.rootId)
  );
}

function isDiagnostic(value: unknown): value is CatalogDiagnostic {
  return (
    isRecord(value) &&
    isNonEmptyString(value.code) &&
    isOneOf(['info', 'warning', 'blocking'])(value.severity) &&
    opt(value.message, isStr) &&
    opt(value.subject, isSubjectRef) &&
    opt(value.expected, isStr) &&
    opt(value.actual, isStr) &&
    opt(value.hint, isStr) &&
    opt(value.authority, isOneOf(['producer', 'pack', 'catalog'])) &&
    opt(value.evidence, (v) => Array.isArray(v) && v.every(isSubjectRef)) &&
    opt(value.recoveryIntents, isStringArray)
  );
}

function isRevisionWindow(value: unknown): value is CatalogRevisionWindow {
  if (!isRecord(value) || !Array.isArray(value.baseline) || !Array.isArray(value.current))
    return false;
  const isPoint = (point: unknown): boolean =>
    isRecord(point) && isNonEmptyString(point.rootId) && isNonNegInt(point.revision);
  return value.baseline.every(isPoint) && value.current.every(isPoint);
}

function isTopologyDiff(value: unknown): boolean {
  return (
    isRecord(value) &&
    ['preserved', 'added', 'removed', 'changedKind', 'ambiguous'].every((field) =>
      Array.isArray(value[field]),
    )
  );
}

function isProvenance(value: unknown): boolean {
  return (
    isRecord(value) &&
    isNonEmptyString(value.provider) &&
    isNonEmptyString(value.version) &&
    opt(value.source, isNonEmptyString)
  );
}

function isCatalogEntry(value: unknown): value is CatalogEntry {
  return (
    isRecord(value) &&
    isNonEmptyString(value.guid) &&
    isNonEmptyString(value.packageUrl) &&
    isNonEmptyString(value.kind) &&
    isNonEmptyString(value.sourcePath) &&
    opt(value.authoring, isRecord) &&
    opt(value.packageId, isNonEmptyString) &&
    opt(value.provenance, isProvenance) &&
    opt(value.revision, isRevision) &&
    opt(value.sourceKey, isNonEmptyString) &&
    opt(value.sourceIndex, isNonNegInt) &&
    opt(value.sourceOverrides, isRecord) &&
    opt(value.sourceOverrideDescriptors, Array.isArray) &&
    opt(value.relations, Array.isArray) &&
    opt(value.diagnostics, (v) => Array.isArray(v) && v.every(isDiagnostic)) &&
    opt(value.name, isNonEmptyString) &&
    opt(value.cookReceiptUrl, isNonEmptyString) &&
    opt(value.refs, isStringArray) &&
    opt(value.subject, isOneOf(['internal-asset', 'imported-output'])) &&
    opt(value.execution, isOneOf(['direct', 'cooked'])) &&
    opt(value.lifecycle, isOneOf(['missing', 'cooking', 'current', 'stale', 'failed'])) &&
    opt(value.projection, isRecord) &&
    opt(value.publication, isRecord)
  );
}

export function validateCatalogDelta(
  value: unknown,
): Result<CatalogDelta, CatalogDeltaValidationError> {
  if (!isRecord(value)) return catalogInvalid('delta');
  if (!Array.isArray(value.added)) return catalogInvalid('added');
  if (!Array.isArray(value.changed)) return catalogInvalid('changed');
  if (!Array.isArray(value.removed)) return catalogInvalid('removed');
  if (!value.added.every(isCatalogEntry)) return catalogInvalid('added.entry');
  if (!value.changed.every(isCatalogEntry)) return catalogInvalid('changed.entry');
  if (!value.removed.every(isNonEmptyString)) return catalogInvalid('removed.guid');
  const generation = value.generation;
  if (
    !opt(value.scopeId, isNonEmptyString) ||
    !opt(generation, (g) => isNonNegInt(g) && (g as number) >= 1)
  )
    return catalogInvalid('scope');
  if ((value.scopeId === undefined) !== (generation === undefined))
    return catalogInvalid('scope.generation');
  if (!opt(value.authority, isOneOf(['authoritative', 'degraded'])))
    return catalogInvalid('authority');
  if (!opt(value.diagnostics, (v) => Array.isArray(v) && v.every(isDiagnostic)))
    return catalogInvalid('diagnostics');
  if (!opt(value.revisions, isRevisionWindow)) return catalogInvalid('revisions');
  if (!opt(value.topology, (v) => Array.isArray(v) && v.every(isTopologyDiff)))
    return catalogInvalid('topology');
  const identityKeys = [...value.added, ...value.changed].map((entry) => entry.guid.toLowerCase());
  if (new Set(identityKeys).size !== identityKeys.length) return catalogInvalid('duplicate.guid');
  const removedKeys = value.removed.map((guid) => guid.toLowerCase());
  if (new Set(removedKeys).size !== removedKeys.length) return catalogInvalid('duplicate.removed');
  if (value.authority === 'degraded' && identityKeys.length > 0) {
    return catalogInvalid('degraded.identity');
  }
  return ok(value as unknown as CatalogDelta);
}

function revisionDiagnostic(
  code: string,
  expected: string,
  actual: string,
  hint: string,
  rootId?: string,
): CatalogDiagnostic {
  return {
    code,
    severity: 'blocking',
    authority: 'catalog',
    expected,
    actual,
    hint,
    ...(rootId === undefined ? {} : { subject: { type: 'package' as const, id: rootId } }),
  };
}

export function checkCatalogRevisionContinuity(
  window: CatalogRevisionWindow,
  hasChanges: boolean,
): CatalogDiagnostic | undefined {
  const baselineByRoot = new Map(window.baseline.map((point) => [point.rootId, point]));
  const currentRoots = new Set(window.current.map((point) => point.rootId));

  for (const point of window.current) {
    const baseline = baselineByRoot.get(point.rootId);
    if (baseline === undefined) {
      return revisionDiagnostic(
        'catalog-revision-conflict',
        'every current root must have a verified baseline',
        point.rootId,
        'restore the latest verified snapshot for this root before applying the delta',
        point.rootId,
      );
    }
    if (point.revision < baseline.revision) {
      return revisionDiagnostic(
        'catalog-revision-stale',
        'current revision must not be older than baseline',
        `${baseline.revision} -> ${point.revision}`,
        'discard the stale update and request a fresh catalog snapshot',
        point.rootId,
      );
    }
    if (point.revision === baseline.revision && hasChanges) {
      return revisionDiagnostic(
        'catalog-revision-conflict',
        'a changed delta must advance the root revision',
        `${baseline.revision} -> ${point.revision}`,
        'keep the verified baseline and serialize concurrent updates before retrying',
        point.rootId,
      );
    }
    if (point.revision > baseline.revision + 1) {
      return revisionDiagnostic(
        'catalog-revision-conflict',
        'the next revision must be exactly baseline + 1',
        `${baseline.revision} -> ${point.revision}`,
        'request the missing revisions or rebuild from the latest verified snapshot',
        point.rootId,
      );
    }
  }

  for (const point of window.baseline) {
    if (!currentRoots.has(point.rootId)) {
      return revisionDiagnostic(
        'catalog-revision-conflict',
        'every baseline root must be present in the current revision set',
        point.rootId,
        'do not apply a partial root set over the verified baseline',
        point.rootId,
      );
    }
  }

  return undefined;
}

function digestPart(value: string, seed: bigint): string {
  let hash = seed;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

const CATALOG_DIGEST_SEEDS = [
  0xcbf29ce484222325n,
  0x84222325cbf29ce4n,
  0x9e3779b185ebca87n,
  0x517cc1b727220a95n,
];

function catalogDigest(value: unknown): string {
  const canonical = canonicalJson(value);
  return `sha256:${CATALOG_DIGEST_SEEDS.map((seed) => digestPart(canonical, seed)).join('')}`;
}

/** Canonical semantic identity for one Catalog row, independent of object key order. */
export function catalogEntryDigest(entry: CatalogEntry): string {
  return catalogDigest({ ...entry, guid: entry.guid.toLowerCase() });
}

export function catalogDeltaDigest(delta: CatalogDelta): string {
  return catalogDigest({
    ...delta,
    added: [...delta.added].sort((left, right) => left.guid.localeCompare(right.guid)),
    changed: [...delta.changed].sort((left, right) => left.guid.localeCompare(right.guid)),
    removed: [...delta.removed].sort(),
  });
}

export type PackIndexEntry = CatalogEntry;
