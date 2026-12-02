import { artifactManifestError } from './errors.js';
import {
  type ArtifactRef,
  type JsonValue,
  type SnapshotRef,
  TOOL_EVIDENCE_KINDS,
  type ToolEvidenceKind,
  type ToolTerminal,
} from './types.js';

const PREVIEW_ROLE_KINDS = {
  report: 'report',
  'rhi-tape': 'rhi-tape',
  capture: 'png',
  'fresh-replay': 'png',
  'profile-capture': 'profile-capture',
  'contact-sheet': 'contact-sheet',
} as const;

export type PreviewArtifactRole = keyof typeof PREVIEW_ROLE_KINDS;
export type PreviewArtifactKind = (typeof PREVIEW_ROLE_KINDS)[PreviewArtifactRole];

export function isPreviewArtifactRole(value: unknown): value is PreviewArtifactRole {
  return typeof value === 'string' && Object.hasOwn(PREVIEW_ROLE_KINDS, value);
}

export function isToolEvidenceKind(value: unknown): value is ToolEvidenceKind {
  return TOOL_EVIDENCE_KINDS.some((kind) => kind === value);
}

export interface PreviewArtifactIdentity {
  readonly runId: string;
  readonly snapshotDigest: string;
  readonly subjectDigest: string;
  readonly presentationDigest: string;
  readonly captureId: string;
  readonly frameId: number;
}

export interface PreviewArtifactManifestEntry
  extends Pick<ToolArtifactManifestEntry, 'owner' | 'uri' | 'digest' | 'byteLength'> {
  readonly kind: PreviewArtifactKind;
  readonly role: PreviewArtifactRole;
  readonly mediaType: string;
  readonly derivedFrom: readonly string[];
}

export interface PreviewArtifactManifest {
  readonly schemaVersion: '2.0.0';
  readonly identity: PreviewArtifactIdentity;
  readonly artifacts: readonly PreviewArtifactManifestEntry[];
}

export type PreviewArtifactManifestValidation =
  | { readonly ok: true; readonly value: PreviewArtifactManifest }
  | { readonly ok: false; readonly error: ReturnType<typeof artifactManifestError> };

export interface ToolArtifactIdentity {
  readonly runId: string;
  readonly snapshotDigest: string;
  readonly stepId: string;
  readonly frameId: number;
  readonly captureId: string;
}

export interface ToolArtifactManifestEntry {
  readonly owner: string;
  readonly kind: ToolEvidenceKind;
  readonly uri: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly mediaType?: string;
  readonly derivedFrom?: readonly string[];
}

export interface ToolArtifactManifest {
  readonly schemaVersion: '1.0.0';
  readonly identity: ToolArtifactIdentity;
  readonly artifacts: readonly ToolArtifactManifestEntry[];
}

export type ArtifactManifestValidation =
  | { readonly ok: true; readonly value: ToolArtifactManifest }
  | { readonly ok: false; readonly error: ReturnType<typeof artifactManifestError> };

export function createArtifactManifest(manifest: ToolArtifactManifest): ToolArtifactManifest {
  const result = validateArtifactManifest(manifest, []);
  if (!result.ok) throw new TypeError('artifact manifest is invalid');
  return {
    schemaVersion: '1.0.0',
    identity: { ...manifest.identity },
    artifacts: manifest.artifacts.map((artifact) => ({ ...artifact })),
  };
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isNonNegSafeInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

const manifestFail = (
  manifest: { readonly identity?: { readonly runId?: unknown } } | undefined,
  reason: string,
  expected: string,
  hint: string,
) => ({
  ok: false as const,
  error: artifactManifestError(expected, hint, {
    reason,
    ...(typeof manifest?.identity?.runId === 'string' ? { runId: manifest.identity.runId } : {}),
  }),
});

export function validateArtifactManifest(
  manifest: ToolArtifactManifest,
  required: readonly ToolEvidenceKind[],
): ArtifactManifestValidation {
  const fail = (reason: string, expected: string): ArtifactManifestValidation =>
    manifestFail(
      manifest,
      reason,
      expected,
      'regenerate the complete manifest from the owning producers',
    );
  if (manifest?.schemaVersion !== '1.0.0')
    return fail('unsupported schemaVersion', 'schemaVersion === "1.0.0"');
  const id = manifest.identity;
  if (
    !id ||
    ![id.runId, id.snapshotDigest, id.stepId, id.captureId].every(isNonEmptyStr) ||
    !isNonNegSafeInt(id.frameId)
  )
    return fail(
      'identity is incomplete',
      'runId/snapshotDigest/stepId/captureId and non-negative frameId',
    );
  const seen = new Set<ToolEvidenceKind>();
  for (const a of manifest.artifacts) {
    if (
      !isToolEvidenceKind(a.kind) ||
      ![a.owner, a.uri, a.digest].every(isNonEmptyStr) ||
      !isNonNegSafeInt(a.byteLength)
    )
      return fail(
        `invalid ${a.kind} artifact entry`,
        'owner/uri/digest and byteLength are complete',
      );
    if (seen.has(a.kind))
      return fail(`duplicate artifact kind '${a.kind}'`, 'one owner entry per evidence kind');
    seen.add(a.kind);
  }
  for (const kind of required)
    if (!seen.has(kind))
      return fail(
        `missing artifact kind '${kind}'`,
        `manifest includes requested '${kind}' evidence`,
      );
  return { ok: true, value: manifest };
}

export function createPreviewArtifactManifest(
  manifest: PreviewArtifactManifest,
): PreviewArtifactManifest {
  if (!validatePreviewArtifactManifest(manifest, []).ok)
    throw new TypeError('preview artifact manifest is invalid');
  return {
    schemaVersion: '2.0.0',
    identity: { ...manifest.identity },
    artifacts: manifest.artifacts.map((a) => ({ ...a, derivedFrom: [...a.derivedFrom] })),
  };
}

export function validatePreviewArtifactManifest(
  manifest: PreviewArtifactManifest,
  requiredRoles: readonly PreviewArtifactRole[],
): PreviewArtifactManifestValidation {
  const fail = (reason: string): PreviewArtifactManifestValidation =>
    manifestFail(
      manifest,
      reason,
      'schemaVersion 2.0.0 with one complete identity and role per artifact',
      'regenerate the staged report and evidence from one lexical ToolRun',
    );
  if (manifest?.schemaVersion !== '2.0.0') return fail('v1 manifest or unsupported schemaVersion');
  const id = manifest.identity;
  if (
    !id ||
    ![id.runId, id.snapshotDigest, id.subjectDigest, id.presentationDigest, id.captureId].every(
      isNonEmptyStr,
    ) ||
    !isNonNegSafeInt(id.frameId)
  )
    return fail('identity is incomplete or stale');
  const seenRoles = new Set<PreviewArtifactRole>();
  const digests = new Set<string>();
  for (const a of manifest.artifacts) {
    if (seenRoles.has(a.role)) return fail(`duplicate role '${a.role}'`);
    if (PREVIEW_ROLE_KINDS[a.role] !== a.kind)
      return fail(`role '${a.role}' does not match kind '${a.kind}'`);
    if (
      ![a.owner, a.uri, a.digest, a.mediaType].every(isNonEmptyStr) ||
      !isNonNegSafeInt(a.byteLength) ||
      a.derivedFrom.some((d) => d.length === 0)
    )
      return fail(`incomplete '${a.role}' artifact`);
    seenRoles.add(a.role);
    digests.add(a.digest);
  }
  for (const a of manifest.artifacts)
    if (a.derivedFrom.some((d) => !digests.has(d)))
      return fail(`'${a.role}' derivedFrom references an unpublished artifact`);
  for (const role of requiredRoles)
    if (!seenRoles.has(role)) return fail(`missing required role '${role}'`);
  return { ok: true, value: manifest };
}

export function isSerializableValue(
  value: unknown,
  ancestors = new Set<object>(),
): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (
    typeof value !== 'object' ||
    ancestors.has(value) ||
    Object.getOwnPropertySymbols(value).length
  )
    return false;
  if (
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) !== Object.prototype &&
    Object.getPrototypeOf(value) !== null
  )
    return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (
    Array.isArray(value) &&
    (Object.keys(value).length !== value.length ||
      Object.keys(value).some((key, index) => key !== String(index)))
  )
    return false;
  ancestors.add(value);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (Array.isArray(value) && key === 'length') continue;
    if (
      !descriptor.enumerable ||
      !('value' in descriptor) ||
      !isSerializableValue(descriptor.value, ancestors)
    )
      return false;
  }
  ancestors.delete(value);
  return true;
}

function artifactRefProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return 'ArtifactRef must be an object';
  const input = value as Record<string, unknown>;
  if (!isToolEvidenceKind(input.kind) && input.kind !== 'tool-result' && input.kind !== 'receipt')
    return 'ArtifactRef kind must be a supported evidence or terminal artifact';
  if (typeof input.digest !== 'string' || input.digest.length === 0)
    return 'ArtifactRef digest must not be empty';
  if (input.uri !== undefined && typeof input.uri !== 'string')
    return 'ArtifactRef uri must be a string';
  if (input.mediaType !== undefined && typeof input.mediaType !== 'string')
    return 'ArtifactRef mediaType must be a string';
  if (
    input.sizeBytes !== undefined &&
    (typeof input.sizeBytes !== 'number' ||
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 0)
  )
    return 'ArtifactRef sizeBytes must be a non-negative safe integer';
  return undefined;
}

export function createArtifactRef(input: ArtifactRef): ArtifactRef {
  const problem = artifactRefProblem(input);
  if (problem !== undefined) throw new TypeError(problem);
  return { ...input };
}

export function createSnapshotRef(input: SnapshotRef): SnapshotRef {
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    throw new TypeError('SnapshotRef revision must be a non-negative safe integer');
  }
  if (input.digest.length === 0) throw new TypeError('SnapshotRef digest must not be empty');
  return { revision: input.revision, digest: input.digest };
}

export function validateArtifactRefs(value: unknown): value is readonly ArtifactRef[] {
  return Array.isArray(value) && value.every((entry) => artifactRefProblem(entry) === undefined);
}

export function terminalSnapshot<TResult>(
  terminal: ToolTerminal<TResult>,
): SnapshotRef | undefined {
  return terminal.snapshotAfter;
}

export function isSnapshotRef(value: unknown): value is SnapshotRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    Number.isSafeInteger(Reflect.get(value, 'revision')) &&
    Reflect.get(value, 'revision') >= 0 &&
    typeof Reflect.get(value, 'digest') === 'string' &&
    Reflect.get(value, 'digest').length > 0
  );
}
