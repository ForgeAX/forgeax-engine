import type {
  ImportedOutputDeclaration,
  ProducerContractDiagnostic,
  ProducerContractResult,
  SourceOverrideMap,
} from '@forgeax/engine-types';
import { validateSourceOverrideMap } from '@forgeax/engine-types';
import { hasText, isRecord } from './internal-json.js';

type ProducerObject = Record<string, unknown>;

function issue(
  code: ProducerContractDiagnostic['code'],
  subjectId: string,
  expected: string,
  hint: string,
  actual?: string,
  authority: 'producer' | 'pack' = 'producer',
): ProducerContractResult<never> {
  return {
    ok: false,
    error: {
      code,
      subject: { type: 'asset', id: subjectId },
      expected,
      ...(actual === undefined ? {} : { actual }),
      hint,
      authority,
    },
  };
}

const factIssue = (subjectId: string, expected: string, hint: string) =>
  issue('invalid-producer-fact', subjectId, expected, hint);

function validateDiagnostics(
  diagnostics: unknown,
  subjectId: string,
): ProducerContractResult<void> {
  if (!Array.isArray(diagnostics))
    return factIssue(
      subjectId,
      'diagnostics must be an array',
      'publish structured diagnostics as an array',
    );
  for (const d of diagnostics) {
    if (!isRecord(d) || !hasText(d.code))
      return factIssue(
        subjectId,
        'each diagnostic needs a stable code',
        'publish a machine-readable diagnostic code',
      );
    if (d.severity !== 'blocking') continue;
    if (!isRecord(d.subject) || !hasText(d.subject.id))
      return factIssue(
        subjectId,
        'blocking diagnostic.subject must identify an object',
        'set subject.type and subject.id',
      );
    if (!hasText(d.expected) || !hasText(d.hint))
      return factIssue(
        subjectId,
        'blocking diagnostics need expected and hint',
        'provide an executable recovery hint',
      );
  }
  return { ok: true, value: undefined };
}

function validateFacts(
  value: ProducerObject,
  subjectId: string,
): ProducerContractResult<ProducerObject> {
  if ('packageId' in value && !hasText(value.packageId))
    return factIssue(
      subjectId,
      'packageId must be a non-empty string',
      'publish a stable package identity',
    );
  if (
    'provenance' in value &&
    (!isRecord(value.provenance) ||
      !hasText(value.provenance.provider) ||
      !hasText(value.provenance.version))
  )
    return factIssue(
      subjectId,
      'provenance.provider and provenance.version must be non-empty',
      'publish provider identity and version',
    );
  if (
    'revision' in value &&
    (!isRecord(value.revision) ||
      !hasText(value.revision.digest) ||
      !hasText(value.revision.rootId) ||
      typeof value.revision.observedAt !== 'number' ||
      !Number.isFinite(value.revision.observedAt))
  )
    return factIssue(
      subjectId,
      'revision.digest, revision.rootId and finite revision.observedAt',
      'publish a complete resource revision',
    );
  if ('diagnostics' in value) {
    const diag = validateDiagnostics(value.diagnostics, subjectId);
    if (!diag.ok) return diag;
  }
  return { ok: true, value };
}

function validateMetaSourceOverrides(
  value: ProducerObject,
  subjectId: string,
): ProducerContractResult<ProducerObject> {
  if (!('sourceOverrides' in value)) return { ok: true, value };
  const declaredSourceKeys = Array.isArray(value.subAssets)
    ? value.subAssets.flatMap((s) => (isRecord(s) && hasText(s.sourceKey) ? [s.sourceKey] : []))
    : [];
  const result = validateSourceOverrideMap(value.sourceOverrides, declaredSourceKeys);
  if (!result.ok)
    return issue(
      result.error.code,
      subjectId,
      result.error.expected,
      result.error.hint,
      result.error.actual,
      'pack',
    );
  return {
    ok: true,
    value: { ...value, sourceOverrides: result.value as SourceOverrideMap | undefined },
  };
}

function validateOutputIdentity(
  value: ProducerObject,
  subjectId: string,
): ProducerContractResult<void> {
  if (value.sourceKey !== undefined && !hasText(value.sourceKey))
    return issue(
      'invalid-source-key',
      subjectId,
      'sourceKey must be a non-empty producer-owned string',
      'publish a stable semantic sourceKey',
    );
  if (
    value.sourceIndex !== undefined &&
    (typeof value.sourceIndex !== 'number' ||
      !Number.isInteger(value.sourceIndex) ||
      value.sourceIndex < 0)
  )
    return issue(
      'invalid-source-index',
      subjectId,
      'sourceIndex must be a non-negative integer locator',
      'publish a non-negative sourceIndex without using it as identity',
    );
  if (value.sourceKey === undefined && value.sourceIndex !== undefined)
    return issue(
      'missing-source-key',
      subjectId,
      'sourceKey is required when an output declares sourceIndex',
      'publish a stable semantic key; do not derive identity from sourceIndex',
    );
  if (
    'compatiblePreviousKinds' in value &&
    (!Array.isArray(value.compatiblePreviousKinds) ||
      value.compatiblePreviousKinds.some((k) => !hasText(k)))
  )
    return factIssue(
      subjectId,
      'compatiblePreviousKinds must be an array of non-empty kind strings',
      'declare only producer-verified prior kinds that may preserve the GUID',
    );
  return { ok: true, value: undefined };
}

/** Validate one package or imported-output producer declaration. */
export function validateProducerContract(value: unknown): ProducerContractResult<ProducerObject> {
  if (!isRecord(value))
    return factIssue('unknown', 'producer declaration must be an object', 'publish a JSON object');
  const subjectId = hasText(value.guid)
    ? value.guid
    : hasText(value.packageId)
      ? value.packageId
      : 'unknown';
  const facts = validateFacts(value, subjectId);
  if (!facts.ok) return facts;
  const metaOverrides = validateMetaSourceOverrides(value, subjectId);
  if (!metaOverrides.ok) return metaOverrides;
  if ('kind' in value && !hasText(value.kind))
    return factIssue(
      subjectId,
      'kind must be a non-empty open string',
      'publish the provider-owned asset kind',
    );
  if ('execution' in value && value.execution !== 'direct' && value.execution !== 'cooked')
    return factIssue(
      subjectId,
      'execution must be either direct or cooked',
      'publish the explicit authoring execution mode',
    );
  if (!('kind' in value || 'sourceIndex' in value || 'sourceKey' in value)) return facts;
  const identity = validateOutputIdentity(value, subjectId);
  return identity.ok ? metaOverrides : identity;
}

/** Validate output topology without ever treating `sourceIndex` as identity. */
export function validateProducerOutputs(
  outputs: readonly ImportedOutputDeclaration[],
): ProducerContractResult<readonly ImportedOutputDeclaration[]> {
  const missingKey = outputs.find((o) => o.sourceKey === undefined);
  if (missingKey !== undefined)
    return issue(
      outputs.length > 1 ? 'source-index-ambiguous' : 'missing-source-key',
      missingKey.guid,
      'every output declaration needs a stable sourceKey',
      'add sourceKey to each output before matching topology',
    );
  const keys = new Set<string>();
  for (const output of outputs) {
    const result = validateProducerContract(output);
    if (!result.ok) return result;
    const sourceKey = output.sourceKey;
    if (sourceKey === undefined) continue;
    if (keys.has(sourceKey))
      return issue(
        'duplicate-source-key',
        output.guid,
        'sourceKey values must be unique within one producer package',
        'rename the duplicate semantic output key',
        sourceKey,
      );
    keys.add(sourceKey);
  }
  return { ok: true, value: outputs };
}
