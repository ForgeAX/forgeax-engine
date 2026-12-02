import { copyRetainedZstdBytes } from '@forgeax/engine-codec';
import {
  type CookedMaterialRecord,
  type MaterialCookProgramContext,
  type MaterialRasterSourcePublication,
  materialLayerPlanIdentity,
  type SourceCookedMaterialRecord,
  validateCookedMaterialRecord,
} from '@forgeax/engine-pack/material-cook';
import type { MaterialProgramAddress } from '@forgeax/engine-types';

export interface MaterialLoadRequest {
  readonly guid: string;
  readonly specializationKey: string;
}

type CompleteMaterialRecord<RecordType extends CookedMaterialRecord | SourceCookedMaterialRecord> =
  RecordType &
    Required<
      Pick<
        RecordType,
        | 'materialGuid'
        | 'publicationGeneration'
        | 'specializationKey'
        | 'artifactDigest'
        | 'sourceClosure'
        | 'parameterContract'
      >
    >;

export interface MaterialReady {
  readonly status: 'Ready';
  readonly record: CompleteMaterialRecord<CookedMaterialRecord>;
}

export interface SourceMaterialPayload {
  readonly cooked: CompleteMaterialRecord<SourceCookedMaterialRecord>;
  readonly rasterSources: MaterialRasterSourcePublication;
}

export interface MaterialPublication {
  readonly guid: string;
  readonly record: unknown;
  readonly artifactError?: {
    readonly code: 'asset-artifact-missing' | 'asset-artifact-integrity-mismatch';
    readonly expected: string;
    readonly actual?: string;
  };
  readonly artifacts?: Readonly<
    Record<string, { readonly bytes: Uint8Array; readonly digest?: string }>
  >;
}

export type MaterialLoadErrorCode =
  | 'material-specialization-not-cooked'
  | 'asset-artifact-missing'
  | 'asset-artifact-integrity-mismatch'
  | 'material-cook-record-invalid'
  | 'material-reference-not-ready';

export interface MaterialLoadErrorDetail {
  readonly guid: string;
  readonly specializationKey: string;
  readonly publicationGeneration?: number;
  readonly field?: string;
  readonly pass?: string;
  readonly context?: MaterialCookProgramContext;
  readonly address?: MaterialProgramAddress;
  readonly matches?: number;
  readonly vertexColorAvailable?: boolean;
  readonly missing?: readonly string[];
  readonly expected?: string;
  readonly actual?: string;
}

export interface MaterialLoadError {
  readonly status: 'Error';
  readonly error: {
    readonly code: MaterialLoadErrorCode;
    readonly expected: string;
    readonly hint: string;
    readonly retryable: boolean;
    readonly recoveryActions: readonly string[];
    readonly detail: MaterialLoadErrorDetail;
  };
}

export interface MaterialLoaderOptions {
  readonly loadPublication: (
    guid: string,
    specializationKey: string,
  ) => Promise<MaterialPublication | undefined>;
  readonly loadReference?: (guid: string) => Promise<boolean>;
}

function materialError(
  request: MaterialLoadRequest,
  code: MaterialLoadErrorCode,
  expected: string,
  hint: string,
  detail: Omit<MaterialLoadErrorDetail, 'guid' | 'specializationKey'> = {},
  retryable = false,
): MaterialLoadError {
  return {
    status: 'Error',
    error: {
      code,
      expected,
      hint,
      retryable,
      recoveryActions: retryable ? ['retry-material-load'] : ['recook-material-publication'],
      detail: { guid: request.guid, specializationKey: request.specializationKey, ...detail },
    },
  };
}

function missingCook(request: MaterialLoadRequest): MaterialLoadError {
  return materialError(
    request,
    'material-specialization-not-cooked',
    'a cooked material specialization record and artifact',
    'run the build-time material cooker for this specialization before loading it at runtime',
    {},
    true,
  );
}

function recordError(
  request: MaterialLoadRequest,
  field: string,
  expected = 'a complete material-cook/5 publication record',
): MaterialLoadError {
  return materialError(
    request,
    'material-cook-record-invalid',
    expected,
    're-publish the material record and its artifact as one immutable publication',
    { field },
  );
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const nonEmptyStrings = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every(nonEmpty);

function completeReceiptField(
  record: CookedMaterialRecord | SourceCookedMaterialRecord,
): string | undefined {
  const r = record.receipt;
  if (
    !nonEmptyStrings(r.sourceClosure) ||
    r.sourceClosure.length !== record.sourceClosure?.length ||
    r.sourceClosure.some((p, i) => p !== record.sourceClosure?.[i])
  )
    return 'receipt.sourceClosure';
  if (
    !nonEmpty(r.profile) ||
    !nonEmpty(r.compilerVersion) ||
    !nonEmpty(r.identity.cookIdentity) ||
    r.identity.artifactDigest !== record.artifactDigest ||
    r.identity.cookGeneration !== record.publicationGeneration
  )
    return 'receipt';
  if (
    !nonEmpty(r.identity.layoutIdentity) ||
    r.derivedInterface?.layoutIdentity !== r.identity.layoutIdentity
  )
    return 'receipt.identity.layoutIdentity';
  try {
    const expected = materialLayerPlanIdentity(record);
    return expected !== undefined && r.derivedInterface.layerPlanIdentity !== expected
      ? 'receipt.derivedInterface.layerPlanIdentity'
      : undefined;
  } catch {
    return 'resolved.layerPlanIdentity';
  }
}

function completeTupleField(
  record: CookedMaterialRecord | SourceCookedMaterialRecord,
): string | undefined {
  if (
    typeof record.materialGuid !== 'string' ||
    !Number.isSafeInteger(record.publicationGeneration) ||
    (record.publicationGeneration as number) < 1
  )
    return 'publicationGeneration';
  if (!nonEmpty(record.specializationKey)) return 'specializationKey';
  if (!nonEmpty(record.artifactDigest)) return 'artifactDigest';
  if (!nonEmptyStrings(record.sourceClosure)) return 'sourceClosure';
  const pc = record.parameterContract;
  if (
    pc === undefined ||
    !Array.isArray(pc.parameters) ||
    pc.values === null ||
    typeof pc.values !== 'object' ||
    Array.isArray(pc.values)
  )
    return 'parameterContract';
  return completeReceiptField(record);
}

/** The compact record and original source declaration have passed their Pack validators. */
export function completeSourceMaterialPayload(
  guid: string,
  record: SourceCookedMaterialRecord,
  rasterSources: MaterialRasterSourcePublication,
): SourceMaterialPayload | MaterialLoadError {
  const request = { guid, specializationKey: record.specializationKey ?? '' };
  const field = completeTupleField(record);
  if (field !== undefined) return recordError(request, field);
  if (
    record.guid.toLowerCase() !== guid.toLowerCase() ||
    record.materialGuid?.toLowerCase() !== guid.toLowerCase() ||
    record.authored?.kind !== 'material'
  )
    return recordError(
      request,
      'authored',
      'source-backed material with its original authored asset',
    );
  return { cooked: record as SourceMaterialPayload['cooked'], rasterSources };
}

/** An embedded publication already owns the exact artifact bytes admitted by Pack. */
export function completeEmbeddedMaterial(
  record: CookedMaterialRecord,
): MaterialReady | MaterialLoadError {
  const request = { guid: record.guid, specializationKey: record.specializationKey ?? '' };
  const field = completeTupleField(record);
  if (field !== undefined) return recordError(request, field);
  if (record.materialGuid?.toLowerCase() !== record.guid.toLowerCase())
    return recordError(request, 'materialGuid');
  return { status: 'Ready', record: record as MaterialReady['record'] };
}

export function createMaterialLoader(options: MaterialLoaderOptions) {
  return {
    async load(request: MaterialLoadRequest): Promise<MaterialReady | MaterialLoadError> {
      const publication = await options.loadPublication(request.guid, request.specializationKey);
      if (publication === undefined) return missingCook(request);
      if (publication.artifactError !== undefined)
        return materialError(
          request,
          publication.artifactError.code,
          publication.artifactError.expected,
          'restore the published material artifact and retry the load',
          {
            expected: publication.artifactError.expected,
            ...(publication.artifactError.actual === undefined
              ? {}
              : { actual: publication.artifactError.actual }),
          },
          true,
        );
      const parsed = validateCookedMaterialRecord(publication.record);
      if (!parsed.ok) return recordError(request, parsed.error.detail.field);
      const invalidTupleField = completeTupleField(parsed.value);
      if (invalidTupleField !== undefined) return recordError(request, invalidTupleField);
      const record = parsed.value as CompleteMaterialRecord<CookedMaterialRecord>;
      const { publicationGeneration, materialGuid } = record;
      if (
        publication.guid.toLowerCase() !== request.guid.toLowerCase() ||
        record.guid.toLowerCase() !== request.guid.toLowerCase()
      )
        return recordError(
          request,
          'guid',
          `record GUID ${request.guid} to match the requested GUID`,
        );
      if (materialGuid.toLowerCase() !== request.guid.toLowerCase())
        return recordError(request, 'materialGuid');
      if (record.specializationKey !== request.specializationKey) return missingCook(request);
      for (const program of record.programs) {
        const artifact = program.artifact;
        const published = publication.artifacts?.[artifact.path];
        if (published === undefined)
          return materialError(
            request,
            'asset-artifact-missing',
            `published artifact ${artifact.path}`,
            'publish every program artifact before loading the material',
            { publicationGeneration, field: artifact.path },
            true,
          );
        if (published.digest !== undefined && published.digest !== artifact.digest)
          return materialError(
            request,
            'asset-artifact-integrity-mismatch',
            `artifact digest ${artifact.digest}`,
            'restore the complete published generation or re-cook the material',
            {
              publicationGeneration,
              field: artifact.path,
              expected: artifact.digest,
              actual: published.digest,
            },
          );
        copyRetainedZstdBytes(published.bytes, program.artifact.bytes);
      }
      const refs = [
        ...record.refs.parent,
        ...record.refs.textures,
        ...record.refs.samplers,
        ...record.refs.modules,
      ];
      const missing = options.loadReference
        ? (
            await Promise.all(
              refs.map(async (ref) => ((await options.loadReference?.(ref)) ? undefined : ref)),
            )
          ).filter((ref): ref is string => ref !== undefined)
        : [];
      if (missing.length > 0)
        return materialError(
          request,
          'material-reference-not-ready',
          'all cooked material references to be available',
          'load referenced parent, texture, sampler, and module assets before publishing Ready',
          { publicationGeneration, missing },
          true,
        );
      return { status: 'Ready', record };
    },
  };
}
