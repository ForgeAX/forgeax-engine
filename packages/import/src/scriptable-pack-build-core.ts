import type { NativeCookerRegistry } from '@forgeax/engine-pack/native-cooker';
import {
  type AnyScriptablePackDefinition,
  AssetGuid,
  executePackBuild,
  isScriptablePackAssetKind,
  isValidPackSourceKey,
  type PackAuthoringError,
  PackageId,
  type PackBuildContextWithoutParameters,
  type PackBuildContextWithParameters,
  type PackCookSource,
  type PackOutput,
  type PackOutputMap,
  type PackParameterDefinition,
  type PackParameterValue,
  type ParticleEffectAssetSource,
  type PluginAssetSource,
  packSourceKeyFailure,
  projectScriptablePackRuntimeOutputs,
  resolvePackParameterValues,
} from '@forgeax/engine-pack/source';
import type {
  Asset,
  AssetGuid as AssetGuidType,
  AssetPublicationEnvelope,
  AssetPublicationExternalEvidence,
  ImportedAsset,
  MaterialTable,
  Result,
} from '@forgeax/engine-types';
import {
  AssetError,
  collectWaterAssetReferences,
  err,
  ImportError,
  materialGuidText,
  ok,
} from '@forgeax/engine-types';
import {
  createImportProduct,
  flattenAssetArtifacts,
  type ImportAssetProduct,
  type TerminalImportProduct,
} from './import-product.js';
import {
  defined,
  errorMessage,
  guidKey,
  isRecord,
  lowerGuidSet,
  lowerKindMap,
  mergeUniqueRefs,
} from './pack-value.js';
import type {
  AssetOutputProducer,
  AssetOutputProducerRegistry,
  AssetOutputProduct,
  PackBuildProduct,
  ScriptablePackAssetSnapshotSource,
  ScriptablePackDomainError,
  ScriptablePackSourceClosureEntry,
  ScriptablePackStagedOutput,
} from './scriptable-pack.js';
import { scriptablePackFingerprintAsync as digest } from './scriptable-pack-fingerprint.js';
import {
  materialAssetOutputProducer,
  projectNativeMaterial,
} from './scriptable-pack-output-producers.js';

/** Refill idle lanes while retaining at most two windows of unpublished products. */
async function* orderedPackPreparation<T, R>(
  inputs: readonly T[],
  concurrency: number,
  prepare: (input: T) => Promise<R>,
  fatal: (value: R) => boolean,
): AsyncGenerator<PromiseSettledResult<R>> {
  const pending = new Map<number, Promise<PromiseSettledResult<R>>>();
  let next = 0;
  let consumed = 0;
  let active = 0;
  let stopped = false;
  const window = concurrency === 1 ? 1 : 2 * concurrency;
  const fill = (): void => {
    while (!stopped && active < concurrency && next < inputs.length && next - consumed < window) {
      const index = next++;
      active++;
      pending.set(
        index,
        Promise.resolve()
          .then(() => prepare(inputs[index] as T))
          .then(
            (value): PromiseSettledResult<R> => {
              if (fatal(value)) stopped = true;
              return { status: 'fulfilled', value };
            },
            (reason: unknown): PromiseSettledResult<R> => {
              stopped = true;
              return { status: 'rejected', reason };
            },
          )
          .finally(() => {
            active--;
            fill();
          }),
      );
    }
  };
  fill();
  try {
    while (consumed < next) {
      const task = pending.get(consumed);
      if (task === undefined) throw new Error('missing admitted Pack preparation');
      yield await task;
      pending.delete(consumed++);
      fill();
    }
  } finally {
    stopped = true;
    await Promise.all(pending.values());
  }
}

/** A serial producer is a barrier between bounded runs of parallel producers. */
export async function* orderedPackProduction<T, R>(
  inputs: readonly T[],
  parallel: (input: T) => boolean,
  produce: (input: T) => Promise<R>,
  failed: (result: R) => boolean,
): AsyncGenerator<PromiseSettledResult<R>> {
  for (let start = 0; start < inputs.length; ) {
    let end = start + 1;
    const overlaps = parallel(inputs[start] as T);
    if (overlaps) while (end < inputs.length && parallel(inputs[end] as T)) end++;
    yield* orderedPackPreparation(inputs.slice(start, end), overlaps ? 4 : 1, produce, failed);
    start = end;
  }
}

export interface ScriptablePackBuildWorkItem {
  readonly definition: AnyScriptablePackDefinition;
  readonly sourcePath: string;
  /** Instance identity. Omitted for a root source and defaults to definition.packageId. */
  readonly subjectPackageId?: PackageId;
  /** Sparse instance values; defaults are applied before build. */
  readonly values?: Readonly<Record<string, unknown>>;
  /** Effective parent values supplied by the inheritance resolver. */
  readonly inheritedValues?: Readonly<Record<string, PackParameterValue>>;
  readonly sourceClosure?: readonly ScriptablePackSourceClosureEntry[];
  /** Producer-owned generation shared with every cooked output receipt. */
  readonly publicationGeneration?: number;
}

export interface ScriptablePackBuildOptions extends ScriptablePackBuildWorkItem {
  readonly projectRoot?: string;
  readonly assetSource?: ScriptablePackAssetSnapshotSource;
  readonly outputs: AssetOutputProducerRegistry;
  /** Optional build-time cookers for authored producer outputs that need artifacts. */
  readonly cookers?: Pick<NativeCookerRegistry, 'get' | 'runDraft'>;
  readonly authoringContractVersion?: string;
  /** Known published GUIDs used for the optional global reference gate. */
  readonly availableGuids?: ReadonlySet<string>;
  /** Catalog kind facts for reference validation without forcing soft-reference content reads. */
  readonly availableKinds?: ReadonlyMap<string, string>;
  /** Worklist mode defers reference closure until every subject is materialized. */
  readonly deferReferenceValidation?: boolean;
  readonly publication?: AssetPublicationEnvelope;
}

type PackOutputPlanOptions = Omit<
  ScriptablePackBuildOptions,
  'definition' | 'values' | 'inheritedValues' | 'subjectPackageId' | 'assetSource'
>;

export interface ScriptablePackBuildProduct extends PackBuildProduct {
  readonly publication?: AssetPublicationEnvelope;
}

type ScriptablePackBuildFailure =
  | PackAuthoringError
  | ScriptablePackDomainError
  | AssetError
  | ImportError;

export type ScriptablePackBuildResult = Result<
  ScriptablePackBuildProduct,
  ScriptablePackBuildFailure
>;

interface ObservedRead {
  readonly guid: string;
  readonly asset: PackOutput;
  readonly generation: number;
  readonly digest: string;
}

function isAsset(value: unknown): value is Asset | PluginAssetSource | ParticleEffectAssetSource {
  return isRecord(value) && typeof value.kind === 'string' && isScriptablePackAssetKind(value.kind);
}

function observedReader(source: ScriptablePackAssetSnapshotSource | undefined) {
  const reads = new Map<string, ObservedRead>();
  return {
    reads,
    reader: {
      async readByGuid<TAsset extends PackOutput = Asset>(
        guid: AssetGuidType,
      ): Promise<Result<TAsset, unknown>> {
        const key = guidKey(guid);
        const cached = reads.get(key);
        if (cached !== undefined) return ok(structuredClone(cached.asset) as TAsset);
        if (source === undefined)
          return err(
            new AssetError({
              code: 'asset-not-found',
              expected: `a published Asset snapshot for content dependency ${key}`,
              hint: 'publish the dependency or remove the content read from the Pack build',
              detail: { sourcePath: key },
            }),
          );
        const result = await source.readByGuid(guid);
        if (!result.ok) return result;
        const asset = structuredClone(result.value.asset);
        reads.set(key, {
          guid: key,
          asset,
          generation: result.value.generation,
          digest: result.value.digest,
        });
        return ok(structuredClone(asset) as TAsset);
      },
    },
  };
}

function buildContext(
  packageId: PackageId,
  values: Readonly<Record<string, PackParameterValue>> | undefined,
  reader: ReturnType<typeof observedReader>['reader'],
) {
  if (values === undefined)
    return { packageId, readByGuid: reader.readByGuid } as PackBuildContextWithoutParameters;
  return { packageId, values, readByGuid: reader.readByGuid } as PackBuildContextWithParameters<
    readonly [PackParameterDefinition, ...PackParameterDefinition[]]
  >;
}

export function packError<C extends PackAuthoringError['code']>(
  code: C,
  expected: string,
  hint: string,
  detail: Record<string, unknown>,
): PackAuthoringError {
  return { code, expected, hint, detail } as PackAuthoringError;
}

function outputValueError(
  sourcePath: string,
  sourceKey: string,
  expected: string,
  actual: unknown,
): PackAuthoringError {
  return packError(
    'pack-parameter-invalid',
    expected,
    'repair the build output and rebuild the Pack from a fresh generation',
    { sourcePath, sourceKey, actual: typeof actual === 'string' ? actual : typeof actual },
  );
}

export function referenceError(
  code: 'pack-output-reference-missing' | 'pack-output-reference-conflict',
  sourcePath: string,
  guids: readonly string[],
): PackAuthoringError {
  const missing = code === 'pack-output-reference-missing';
  return packError(
    code,
    missing
      ? 'every output reference to resolve to a local or published AssetGuid'
      : 'removed output GUIDs to have no incoming references',
    missing
      ? 'build or publish the referenced Pack before verifying this output'
      : 'migrate incoming references before publishing the topology change',
    { sourcePath, guids: [...guids].sort() },
  );
}

export function waterPackReferenceKindFailure(
  sourcePath: string,
  sourceKey: string,
  asset: unknown,
  knownKinds: ReadonlyMap<string, string>,
): PackAuthoringError | undefined {
  for (const [reference, expectedKind, field] of collectWaterAssetReferences(asset)) {
    const normalized = reference.toLowerCase();
    const actualKind = knownKinds.get(normalized);
    const matches =
      typeof expectedKind === 'string'
        ? actualKind === expectedKind
        : actualKind !== undefined && expectedKind.includes(actualKind);
    if (actualKind !== undefined && !matches) {
      const expectedLabel =
        typeof expectedKind === 'string' ? expectedKind : expectedKind.join(' or ');
      return packError(
        'pack-output-reference-kind-invalid',
        `${field} to reference a ${expectedLabel} output in the available published or staged closure`,
        'repair the Water source reference kind before publishing this Pack',
        { sourcePath, sourceKey, guid: normalized, field, expectedKind: expectedLabel, actualKind },
      );
    }
  }
  return undefined;
}

export function validateWaterReferenceKinds(
  sourcePath: string,
  items: Iterable<{ readonly sourceKey: string; readonly asset: unknown }>,
  knownKinds: ReadonlyMap<string, string>,
): PackAuthoringError | undefined {
  for (const { sourceKey, asset } of items) {
    const failure = waterPackReferenceKindFailure(sourcePath, sourceKey, asset, knownKinds);
    if (failure !== undefined) return failure;
  }
  return undefined;
}

function productError(
  sourcePath: string,
  sourceKey: string,
  producer: Pick<AssetOutputProducer, 'kind'>,
  product: unknown,
): PackAuthoringError | undefined {
  const fail = (expected: string, actual: unknown) =>
    outputValueError(sourcePath, sourceKey, expected, actual);
  if (!isRecord(product))
    return fail(`producer ${producer.kind} to return an asset product object`, product);
  if (!Array.isArray(product.refs))
    return fail(`producer ${producer.kind} to return a refs array`, product.refs);
  if (!isRecord(product.artifacts))
    return fail(`producer ${producer.kind} to return an artifacts object`, product.artifacts);
  if (!isRecord(product.payload) || product.payload.kind !== producer.kind)
    return fail(`producer ${producer.kind} to return a matching payload kind`, product.payload);
  for (const ref of product.refs) {
    if (!isRecord(ref) || typeof ref.guid !== 'string' || !AssetGuid.parse(ref.guid).ok)
      return fail('producer refs to contain valid AssetGuid values', ref);
  }
  for (const [key, artifact] of Object.entries(product.artifacts)) {
    if (
      key.length === 0 ||
      key.startsWith('/') ||
      key.includes('..') ||
      key.includes('\\') ||
      !isRecord(artifact) ||
      typeof artifact.mediaType !== 'string' ||
      !(artifact.bytes instanceof Uint8Array)
    )
      return fail('asset-local artifacts with safe keys and bytes', key);
  }
  return undefined;
}

function errorCode(value: unknown): string | undefined {
  return isRecord(value) && typeof value.code === 'string' ? value.code : undefined;
}

function admitStructuredResult<T>(
  raw: unknown,
  malformed: () => ScriptablePackBuildFailure,
  unstructuredExpected: string,
  reasonPrefix: string,
): Result<T, ScriptablePackBuildFailure> {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean') return err(malformed());
  if (!raw.ok)
    return err(
      errorCode(raw.error) !== undefined
        ? (raw.error as ScriptablePackBuildFailure)
        : ImportError.internal(
            unstructuredExpected,
            { reason: `${reasonPrefix}: ${String(raw.error)}` },
            'return an error carrying code, expected, hint and detail',
          ),
    );
  return ok(raw.value as T);
}
/** One authored output projected to its imported form and optional native cook fingerprint. */
interface ProducedOutput {
  readonly imported: ImportedAsset<unknown>;
  readonly nativeFingerprint: string | undefined;
  readonly sourceDependencies?: readonly string[];
}

function effectiveParameterValues(
  options: ScriptablePackBuildWorkItem,
): Result<Readonly<Record<string, PackParameterValue>> | undefined, ScriptablePackBuildFailure> {
  if ('parameters' in options.definition)
    return resolvePackParameterValues(
      options.definition,
      options.values ?? {},
      options.inheritedValues,
    );
  if (options.values !== undefined && Object.keys(options.values).length > 0)
    return err(
      outputValueError(
        options.sourcePath,
        '$.values',
        'zero-parameter Packs to omit values and instance capabilities',
        options.values,
      ),
    );
  if (
    options.subjectPackageId !== undefined &&
    PackageId.format(options.subjectPackageId).toLowerCase() !==
      PackageId.format(options.definition.packageId).toLowerCase()
  )
    return err({
      code: 'pack-parent-has-no-parameters',
      expected: 'a ScriptablePack source with parameters for an independent instance packageId',
      hint: 'use clone for a zero-parameter Pack instead of building it as an instance',
      detail: {
        sourcePath: options.sourcePath,
        rootPackageId: PackageId.format(options.definition.packageId),
        subjectPackageId: PackageId.format(options.subjectPackageId),
      },
    });
  return ok(undefined);
}

/** Whether an author throw already carries the structured error fields as own data properties. */
function structuredThrow(cause: Record<string, unknown>): PropertyDescriptorMap | undefined {
  let fields: PropertyDescriptorMap | undefined;
  try {
    fields = Object.getOwnPropertyDescriptors(cause);
  } catch {
    // Opaque author objects retain the ordinary unknown-throw fallback.
  }
  return typeof fields?.code?.value === 'string' &&
    typeof fields?.expected?.value === 'string' &&
    typeof fields?.hint?.value === 'string' &&
    (fields?.detail === undefined || 'value' in fields.detail)
    ? fields
    : undefined;
}

function thrownBuildFailure(cause: unknown, sourcePath: string): ScriptablePackBuildFailure {
  const fields = isRecord(cause) ? structuredThrow(cause) : undefined;
  if (fields !== undefined) {
    if (fields.code?.value === 'pack-source-key-invalid') {
      const value: unknown = fields.detail?.value;
      const detail = isRecord(value) ? value : {};
      return packSourceKeyFailure(detail.sourceKey, { ...detail, sourcePath });
    }
    return cause as unknown as ScriptablePackDomainError;
  }
  return ImportError.internal(
    'Pack build to return a structured Result without throwing',
    { reason: `${sourcePath}: ${errorMessage(cause)}` },
    'repair the authoring function and return err(...) for expected failures',
  );
}

async function runPackBuild(
  options: ScriptablePackBuildWorkItem,
  subjectPackageId: PackageId,
  effectiveValues: Readonly<Record<string, PackParameterValue>> | undefined,
  reader: ReturnType<typeof observedReader>['reader'],
): Promise<Result<PackOutputMap, ScriptablePackBuildFailure>> {
  let built: unknown;
  try {
    built = await executePackBuild(
      options.definition,
      buildContext(subjectPackageId, effectiveValues, reader),
    );
  } catch (cause) {
    return err(thrownBuildFailure(cause, options.sourcePath));
  }
  const admitted = admitStructuredResult<PackOutputMap>(
    built,
    () =>
      ImportError.internal(
        'Pack build to return a Result object',
        { reason: `${options.sourcePath}: malformed build result` },
        'return ok(sourceKeyToAsset) or err(structuredError) from the authoring function',
      ),
    'a structured Pack build error',
    options.sourcePath,
  );
  if (!admitted.ok) return admitted;
  if (!isRecord(admitted.value))
    return err(
      outputValueError(
        options.sourcePath,
        '$',
        'build to return a sourceKey-to-Asset object',
        admitted.value,
      ),
    );
  return admitted;
}

function declaresCookedExecution(asset: PackOutput): asset is PackCookSource {
  return isRecord(asset) && 'execution' in asset && asset.execution === 'cooked';
}

/** Reject outputs whose shape no producer path can own, before any identity is derived. */
function outputShapeFailure(
  options: PackOutputPlanOptions,
  sourceKey: string,
  asset: PackOutput,
): PackAuthoringError | undefined {
  const customSource = declaresCookedExecution(asset);
  if (
    customSource &&
    (typeof asset.kind !== 'string' ||
      asset.kind.trim().length === 0 ||
      isScriptablePackAssetKind(asset.kind) ||
      !('source' in asset) ||
      Object.keys(asset).some((key) => !['kind', 'execution', 'source'].includes(key)))
  ) {
    return outputValueError(
      options.sourcePath,
      sourceKey,
      'a custom kind with only execution: cooked and source; ordinary Assets use their standard producers',
      asset,
    );
  }
  if (!customSource && !isAsset(asset)) {
    return outputValueError(
      options.sourcePath,
      sourceKey,
      'a concrete Asset with a supported kind',
      asset,
    );
  }
  return undefined;
}

async function cookCustomOutput(
  options: PackOutputPlanOptions,
  sourceKey: string,
  guid: string,
  asset: PackCookSource,
  materialTable: MaterialTable,
) {
  const cookerRegistry = options.cookers;
  if (cookerRegistry === undefined)
    return err(
      outputValueError(
        options.sourcePath,
        sourceKey,
        'a producer-prepared Asset; runtime execution cannot cook source',
        asset,
      ),
    );
  const cooked = await cookerRegistry.runDraft(asset.kind, {
    guid,
    sourceKey,
    sourcePath: options.sourcePath,
    source: asset.source,
    refs: [],
  });
  if (!cooked.ok) return err(cooked.error);
  if (cooked.value.guid.toLowerCase() !== guid.toLowerCase())
    return err({
      code: 'pack-source-output-invalid' as const,
      expected: 'the custom cooker to preserve the derived AssetGuid',
      hint: 'remove cooker-owned identity generation and retain the host GUID',
      detail: {
        sourcePath: options.sourcePath,
        sourceKey,
        expectedGuid: guid,
        actualGuid: cooked.value.guid,
      },
    });
  const cookedAsset = cooked.value.payload;
  const produced = isAsset(cookedAsset)
    ? await produceOrdinaryOutput(options, sourceKey, guid, cookedAsset, materialTable)
    : undefined;
  if (produced !== undefined && !produced.ok) return produced;
  const ordinary = produced?.ok ? produced.value : undefined;
  const kind = ordinary?.imported.kind ?? asset.kind;
  const refs = cooked.value.refs.map((g) => ({ guid: g }));
  const product =
    ordinary === undefined
      ? { payload: cookedAsset, refs, artifacts: cooked.value.artifacts }
      : {
          payload: ordinary.imported.payload,
          refs: mergeUniqueRefs(ordinary.imported.refs, refs),
          artifacts: { ...cooked.value.artifacts, ...ordinary.imported.artifacts },
        };
  const invalid = productError(options.sourcePath, sourceKey, { kind }, product);
  if (invalid !== undefined) return err(invalid);
  return ok<ProducedOutput>({
    imported: { guid, kind, ...product },
    nativeFingerprint:
      ordinary?.nativeFingerprint === undefined
        ? cooked.value.inputFingerprint
        : `${cooked.value.inputFingerprint}+${ordinary.nativeFingerprint}`,
  });
}

async function invokeOutputProducer(
  options: PackOutputPlanOptions,
  sourceKey: string,
  guid: string,
  asset: Asset | PluginAssetSource | ParticleEffectAssetSource,
  producer: AssetOutputProducer,
) {
  let produced: unknown;
  try {
    produced = await producer.produce({
      guid,
      sourceKey,
      asset,
      sourcePath: options.sourcePath,
      ...defined({ cookers: options.cookers, projectRoot: options.projectRoot }),
    });
  } catch (cause) {
    return err(
      ImportError.internal(
        `producer ${producer.kind} to return a structured Result without throwing`,
        { reason: `${options.sourcePath}:${sourceKey}: ${errorMessage(cause)}` },
        'repair the output producer and return err(...) for expected failures',
      ),
    );
  }
  const admitted = admitStructuredResult<AssetOutputProduct>(
    produced,
    () =>
      outputValueError(
        options.sourcePath,
        sourceKey,
        `producer ${producer.kind} to return a Result`,
        produced,
      ),
    `producer ${producer.kind} to return a structured error`,
    `${options.sourcePath}:${sourceKey}`,
  );
  if (!admitted.ok) return admitted;
  const invalid = productError(options.sourcePath, sourceKey, producer, admitted.value);
  return invalid !== undefined ? err(invalid) : admitted;
}

async function cookAuthoredMaterial(
  options: PackOutputPlanOptions,
  sourceKey: string,
  guid: string,
  asset: Asset | PluginAssetSource | ParticleEffectAssetSource,
  product: ImportAssetProduct<unknown>,
  cookerRegistry: Pick<NativeCookerRegistry, 'get' | 'runDraft'>,
  materialTable: MaterialTable,
) {
  const cooked = await cookerRegistry.runDraft('material', {
    guid,
    source: asset,
    table: materialTable,
    sourceKey,
    sourcePath: options.sourcePath,
    refs: product.refs.map((r) => r.guid),
    publication: 'templates',
    ...defined({ cookGeneration: options.publicationGeneration }),
  });
  if (!cooked.ok) return err(cooked.error);
  const projected = await projectNativeMaterial(guid, sourceKey, cooked.value);
  if (!projected.ok) {
    if ('code' in projected.error) return err(projected.error);
    return err({
      code: 'pack-source-output-invalid' as const,
      expected: projected.error.expected,
      hint: 'repair the native material cooker output and rebuild the Pack',
      detail: { sourcePath: options.sourcePath, sourceKey, expectedGuid: guid, ...projected.error },
    });
  }
  const invalid = productError(
    options.sourcePath,
    sourceKey,
    materialAssetOutputProducer,
    projected.value,
  );
  if (invalid !== undefined) return err(invalid);
  return ok<ProducedOutput>({
    imported: {
      guid,
      kind: asset.kind,
      payload: projected.value.payload,
      refs: projected.value.refs,
      artifacts: { ...product.artifacts, ...cooked.value.artifacts, ...projected.value.artifacts },
    },
    nativeFingerprint: cooked.value.inputFingerprint,
    ...defined({ sourceDependencies: cooked.value.sourceDependencies }),
  });
}

async function produceOrdinaryOutput(
  options: PackOutputPlanOptions,
  sourceKey: string,
  guid: string,
  asset: PackOutput,
  materialTable: MaterialTable,
): Promise<Result<ProducedOutput, ScriptablePackBuildFailure>> {
  // A custom source has been handled by its cooker; ordinary producers retain the closed Asset union.
  if (!isAsset(asset))
    return err(outputValueError(options.sourcePath, sourceKey, 'an ordinary Asset', asset));
  const producer = options.outputs.get(asset.kind);
  if (producer === undefined)
    return err(
      outputValueError(
        options.sourcePath,
        sourceKey,
        `a registered output producer for ${asset.kind}`,
        asset.kind,
      ),
    );
  const product = await invokeOutputProducer(options, sourceKey, guid, asset, producer);
  if (!product.ok) return product;
  if (asset.kind === 'material' && options.cookers?.get('material') !== undefined)
    return cookAuthoredMaterial(
      options,
      sourceKey,
      guid,
      asset,
      product.value,
      options.cookers,
      materialTable,
    );
  const { payload, refs, artifacts, inputFingerprint, sourceDependencies } = product.value;
  return ok({
    imported: { guid, kind: asset.kind, payload, refs, artifacts },
    nativeFingerprint: inputFingerprint,
    ...defined({ sourceDependencies }),
  });
}

async function collectMaterialCookTable(
  options: PackOutputPlanOptions,
  packageId: PackageId,
  outputs: PackOutputMap,
  reader: ReturnType<typeof observedReader>['reader'],
): Promise<Result<MaterialTable, ScriptablePackBuildFailure>> {
  const table: Record<string, MaterialTable[string]> = {};
  if (options.cookers?.get('material') === undefined) return ok(table);
  for (const [sourceKey, asset] of Object.entries(outputs))
    if (isAsset(asset) && (asset.kind === 'material' || asset.kind === 'subsurface-profile'))
      table[AssetGuid.format(AssetGuid.derive(packageId, sourceKey))] = asset;
  const pending = Object.values(table);
  for (const entry of pending) {
    if (entry.kind !== 'material') continue;
    for (const [reference, kind] of [
      [entry.parent, 'material'],
      [entry.subsurfaceProfile, 'subsurface-profile'],
    ] as const) {
      if (reference === undefined) continue;
      const key = materialGuidText(reference);
      if (table[key]?.kind === kind) continue;
      const parsed = AssetGuid.parse(key);
      if (!parsed.ok) return err(parsed.error);
      const canonical = AssetGuid.format(parsed.value);
      let asset = table[canonical];
      if (!asset) {
        const read = await reader.readByGuid(parsed.value);
        if (!read.ok) return err(thrownBuildFailure(read.error, options.sourcePath));
        if (!isAsset(read.value) || read.value.kind !== kind)
          return err(outputValueError(options.sourcePath, key, kind, read.value));
        asset = read.value;
        pending.push(asset);
      }
      if (asset.kind !== kind) return err(outputValueError(options.sourcePath, key, kind, asset));
      table[key] = table[canonical] = asset;
    }
  }
  return ok(table);
}

/** Lower-case GUIDs referenced by outputs that this Pack does not itself produce. */
function externalReferences(
  imported: readonly ImportedAsset<unknown>[],
  localGuids: ReadonlySet<string>,
) {
  const referenced = new Set<string>();
  for (const asset of imported)
    for (const ref of asset.refs) {
      const guid = ref.guid.toLowerCase();
      if (!localGuids.has(guid)) referenced.add(guid);
    }
  return referenced;
}

function missingReferenceFailure(
  options: PackOutputPlanOptions,
  availableGuids: ReadonlySet<string> | undefined,
  referenced: ReadonlySet<string>,
) {
  if (options.deferReferenceValidation === true || availableGuids === undefined) return undefined;
  const missing = [...referenced].filter((guid) => !availableGuids.has(guid));
  return missing.length > 0
    ? referenceError('pack-output-reference-missing', options.sourcePath, missing)
    : undefined;
}

function externalEvidenceFor(
  reads: ReadonlyMap<string, ObservedRead>,
  referenced: ReadonlySet<string>,
): AssetPublicationExternalEvidence[] {
  const evidence: AssetPublicationExternalEvidence[] = [...reads.values()].map(
    ({ guid, generation, digest }) => ({
      guid,
      usage: referenced.has(guid) ? 'both' : 'content',
      generation,
      digest,
    }),
  );
  for (const guid of referenced) if (!reads.has(guid)) evidence.push({ guid, usage: 'reference' });
  return evidence.sort((a, b) => a.guid.localeCompare(b.guid));
}

async function packInputFingerprint(
  options: PackOutputPlanOptions,
  subjectPackageId: PackageId,
  effectiveValues: Readonly<Record<string, PackParameterValue>> | undefined,
  externalEvidence: readonly AssetPublicationExternalEvidence[],
  nativeFingerprints: ReadonlyMap<string, string>,
): Promise<string> {
  const authoredInputFingerprint = await digest({
    packageId: PackageId.format(subjectPackageId),
    ...packRelativeIdentity(options.sourcePath, options.sourceClosure ?? []),
    values: effectiveValues,
    externalEvidence: externalEvidence.map(({ guid, usage, digest: evidenceDigest }) => ({
      guid,
      usage,
      digest: evidenceDigest,
    })),
    authoringContractVersion: options.authoringContractVersion ?? 'scriptable-pack/1',
    producerVersions: options.outputs.versions(),
  });
  if (nativeFingerprints.size === 0) return authoredInputFingerprint;
  return digest({
    sourceRevision: authoredInputFingerprint,
    nativeCookers: [...nativeFingerprints.entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  });
}

function packImportProduct(
  sourcePath: string,
  imported: ImportedAsset<unknown>[],
  inputFingerprint: string,
  sourceDependencies: readonly string[],
) {
  return createImportProduct({
    assets: imported,
    sourceDependencies: [...new Set(sourceDependencies)].sort(),
    refs: imported.flatMap((asset) => asset.refs),
    artifacts: flattenAssetArtifacts(imported),
    receipts: imported.map((asset) => ({
      guid: asset.guid,
      origin: 'authoredPack' as const,
      status: 'succeeded' as const,
      inputFingerprint,
    })),
    diagnostics: [],
    sourceRevision: inputFingerprint,
    sourceKey: sourcePath,
  });
}

interface WorklistIndex {
  readonly visible: ReadonlyMap<string, ScriptablePackStagedOutput>;
  readonly kinds: Map<string, string>;
}

/**
 * Execute a v2 Pack source and project its dynamic output map through the
 * existing importer producers. No output GUID or output manifest is read.
 */
export function buildScriptablePack(
  options: ScriptablePackBuildOptions,
): Promise<ScriptablePackBuildResult> {
  return buildSubject(options, options);
}

async function buildSubject(
  subject: ScriptablePackBuildWorkItem,
  options: PackOutputPlanOptions & Pick<ScriptablePackBuildOptions, 'assetSource'>,
  worklist?: WorklistIndex,
): Promise<ScriptablePackBuildResult> {
  const subjectPackageId = subject.subjectPackageId ?? subject.definition.packageId;
  const observed = observedReader(options.assetSource);
  const values = effectiveParameterValues(subject);
  if (!values.ok) return values;
  const effectiveValues = values.value;

  // The worklist captures the selected declaration before its asynchronous build begins.
  const source =
    worklist === undefined
      ? subject
      : { definition: subject.definition, sourcePath: options.sourcePath };
  const built = await runPackBuild(source, subjectPackageId, effectiveValues, observed.reader);
  if (!built.ok) return built;

  const plan = await planPackOutputMap(
    options,
    subjectPackageId,
    built.value,
    source.definition.plugins,
    observed,
    effectiveValues,
    worklist,
  );
  return plan.ok ? sealPackOutputPlan(options.sourcePath, plan.value, options.publication) : plan;
}

export interface PackOutputPlan
  extends Omit<ScriptablePackBuildProduct, 'product' | 'publication'> {
  readonly imported: ImportedAsset<unknown>[];
  readonly sourceDependencies: readonly string[];
}

export function sealPackOutputPlan(
  sourcePath: string,
  plan: PackOutputPlan,
  publication?: AssetPublicationEnvelope,
): ScriptablePackBuildResult {
  const { imported, sourceDependencies, ...facts } = plan;
  const product = packImportProduct(
    sourcePath,
    imported,
    facts.inputFingerprint,
    sourceDependencies,
  );
  return product.ok
    ? ok({ ...facts, product: product.value, ...defined({ publication }) })
    : err(product.error);
}

/** Collect producer facts before sealing receipts and the immutable ImportProduct. */
export async function planPackOutputMap(
  options: PackOutputPlanOptions,
  subjectPackageId: PackageId,
  built: PackOutputMap,
  plugins?: true,
  observed = observedReader(undefined),
  effectiveValues?: Readonly<Record<string, PackParameterValue>>,
  worklist?: WorklistIndex,
): Promise<Result<PackOutputPlan, ScriptablePackBuildFailure>> {
  const availableGuids =
    worklist === undefined
      ? options.availableGuids && lowerGuidSet(options.availableGuids)
      : options.availableGuids;
  const imported: ImportedAsset<unknown>[] = [];
  const stagedOutputs: ScriptablePackStagedOutput[] = [];
  const ownedOutputs = structuredClone(built);
  const localGuids = new Set<string>();
  const nativeFingerprints = new Map<string, string>();
  const sourceDependencies = new Set<string>();
  const sourceKeys = Object.keys(built).sort();
  const materialTable = await collectMaterialCookTable(
    options,
    subjectPackageId,
    ownedOutputs,
    observed.reader,
  );
  if (!materialTable.ok) return materialTable;
  const parallel = (sourceKey: string): boolean => {
    const asset = ownedOutputs[sourceKey];
    return (
      asset !== undefined &&
      (declaresCookedExecution(asset) ||
        (isAsset(asset) &&
          asset.kind === 'material' &&
          options.cookers?.get(asset.kind)?.concurrency === 'parallel'))
    );
  };
  const produce = async (sourceKey: string) => {
    const asset = ownedOutputs[sourceKey];
    const raw: unknown = asset;
    // Without the plugin capability, keep ordinary outputs and omit plugin siblings.
    if (isRecord(raw) && raw.kind === 'plugin' && plugins !== true) return ok(undefined);
    if (!isValidPackSourceKey(sourceKey))
      return err(packSourceKeyFailure(sourceKey, { sourcePath: options.sourcePath }));
    if (asset === undefined)
      return err(
        outputValueError(
          options.sourcePath,
          sourceKey,
          'a concrete Asset with a supported kind',
          asset,
        ),
      );
    const shapeFailure = outputShapeFailure(options, sourceKey, asset);
    if (shapeFailure !== undefined) return err(shapeFailure);
    // Flatten the formatted UUID before the product and lookup tables retain it.
    const guid = guidKey(AssetGuid.derive(subjectPackageId, sourceKey));
    if (localGuids.has(guid) || availableGuids?.has(guid) || worklist?.visible.has(guid))
      return err(
        guidCollisionError(
          'derived output GUIDs to be unique in the global source index',
          { sourcePath: options.sourcePath, guid },
          'change the colliding packageId or repair the source index before publishing',
        ),
      );
    localGuids.add(guid);
    const produced = declaresCookedExecution(asset)
      ? await cookCustomOutput(options, sourceKey, guid, asset, materialTable.value)
      : await produceOrdinaryOutput(options, sourceKey, guid, asset, materialTable.value);
    if (!produced.ok) return produced;
    return ok({
      sourceKey,
      produced: produced.value,
      staged: {
        guid: AssetGuid.derive(subjectPackageId, sourceKey),
        sourceKey,
        asset,
        digest: await digest(asset),
      },
    });
  };
  // Preserve serial barriers and canonical acceptance. Parallel outputs refill
  // idle lanes through the same bounded owner as source-package preparation;
  // failures stop admission and drain every accepted sibling before returning.
  for await (const settled of orderedPackProduction(
    sourceKeys,
    parallel,
    produce,
    (result) => !result.ok,
  )) {
    if (settled.status === 'rejected') throw settled.reason;
    if (!settled.value.ok) return settled.value;
    if (settled.value.value === undefined) continue;
    const { sourceKey, produced, staged } = settled.value.value;
    imported.push(produced.imported);
    for (const path of produced.sourceDependencies ?? []) sourceDependencies.add(path);
    if (produced.nativeFingerprint !== undefined)
      nativeFingerprints.set(sourceKey, produced.nativeFingerprint);
    stagedOutputs.push(staged);
  }

  const referenced = externalReferences(imported, localGuids);
  const knownKinds = addStagedKinds(
    worklist?.kinds ?? lowerKindMap(options.availableKinds),
    stagedOutputs,
  );
  const kindFailure = validateWaterReferenceKinds(options.sourcePath, stagedOutputs, knownKinds);
  if (kindFailure !== undefined) return err(kindFailure);
  const missing = missingReferenceFailure(options, availableGuids, referenced);
  if (missing !== undefined) return err(missing);

  const externalEvidence = externalEvidenceFor(observed.reads, referenced);
  const inputFingerprint = await packInputFingerprint(
    options,
    subjectPackageId,
    effectiveValues,
    externalEvidence,
    nativeFingerprints,
  );
  return ok({
    imported,
    stagedOutputs,
    externalEvidence,
    inputFingerprint,
    sourceDependencies: [
      ...(options.sourceClosure ?? []).map((entry) => entry.path),
      ...sourceDependencies,
    ],
  });
}

const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|[\\/])/;
const PATH_SEPARATORS = /[\\/]+/;

/** Pure '/'-spelled relative path; a path on another root stays unchanged. */
function relativePackPath(directory: readonly string[], path: string): string {
  const parts = path.split(PATH_SEPARATORS);
  if (parts[0] !== directory[0]) return path;
  let shared = 0;
  while (shared < directory.length && parts[shared] === directory[shared]) shared++;
  return [...directory.slice(shared).map(() => '..'), ...parts.slice(shared)].join('/');
}

/**
 * Fingerprint paths spelled relative to the Pack's own directory. The digest
 * names the authored layout and bytes rather than where a checkout sits, so
 * equal sources in different worktrees publish one identity. Logical
 * (non-filesystem) source paths keep their spelling.
 */
function packRelativeIdentity(
  sourcePath: string,
  sourceClosure: readonly ScriptablePackSourceClosureEntry[],
): {
  readonly sourcePath: string;
  readonly sourceClosure: readonly ScriptablePackSourceClosureEntry[];
} {
  if (!ABSOLUTE_PATH.test(sourcePath)) return { sourcePath, sourceClosure };
  const directory = sourcePath.split(PATH_SEPARATORS).slice(0, -1);
  return {
    sourcePath: relativePackPath(directory, sourcePath),
    sourceClosure: sourceClosure.map((entry) =>
      ABSOLUTE_PATH.test(entry.path)
        ? { ...entry, path: relativePackPath(directory, entry.path) }
        : entry,
    ),
  };
}

/** Identity and captured files shared by every Pack producer's existing DDC. */
export interface PackBuildCacheSubject extends Omit<ScriptablePackBuildWorkItem, 'definition'> {
  readonly definition: Pick<AnyScriptablePackDefinition, 'packageId'>;
  /** Before producer execution, only these files are available for discovery. */
  readonly discoverySourceClosure?: readonly ScriptablePackSourceClosureEntry[];
}

export interface ScriptablePackBuildWorklistOptions {
  readonly subjects: readonly ScriptablePackBuildWorkItem[];
  readonly outputs: AssetOutputProducerRegistry;
  readonly cache?: ScriptablePackBuildProductCache;
  /** Optional build-time cookers forwarded to each authored Pack subject. */
  readonly cookers?: Pick<NativeCookerRegistry, 'get' | 'runDraft'>;
  readonly assetSource?: ScriptablePackAssetSnapshotSource;
  readonly availableGuids?: ReadonlySet<string>;
  readonly availableKinds?: ReadonlyMap<string, string>;
  readonly incomingRefs?: ReadonlyMap<string, readonly string[]>;
  readonly maxPasses?: number;
  readonly maxConcurrency?: number;
  readonly onProgress?: (event: {
    readonly phase: 'cache' | 'cook' | 'persist' | 'ready';
    readonly sourcePath: string;
    readonly completed: number;
    readonly total: number;
    readonly cache?: 'hit' | 'miss';
  }) => void;
}

/** Current content digest of a dependency GUID, or undefined while it is unavailable. */
export type ScriptablePackDependencyResolver = (guid: string) => Promise<string | undefined>;

/** Optional producer cache; the worklist still owns current-generation reference validation. */
export interface ScriptablePackBuildProductCache {
  /** Advisory prior topology only; current production and reference validation remain authoritative. */
  dependencies?(subject: PackBuildCacheSubject): Promise<
    | {
        readonly outputs: readonly string[];
        readonly reads: readonly string[];
      }
    | undefined
  >;
  read(
    subject: PackBuildCacheSubject,
    resolve?: ScriptablePackDependencyResolver,
  ): Promise<ScriptablePackBuildProduct | undefined>;
  write(subject: PackBuildCacheSubject, product: ScriptablePackBuildProduct): Promise<void>;
}

export interface ScriptablePackBuildWorklistProduct {
  readonly products: readonly TerminalImportProduct<unknown>[];
  readonly buildProducts: readonly ScriptablePackBuildProduct[];
  readonly stagedOutputs: readonly ScriptablePackStagedOutput[];
  readonly iterations: number;
}

function stagedSource(
  staged: ReadonlyMap<string, ScriptablePackStagedOutput>,
  fallback: ScriptablePackAssetSnapshotSource | undefined,
): ScriptablePackAssetSnapshotSource {
  return {
    async readByGuid(guid) {
      const key = guidKey(guid);
      const local = staged.get(key);
      if (local !== undefined)
        return ok({
          asset: structuredClone(local.asset),
          generation: 1,
          digest: local.digest ?? 'sha256:staged',
        });
      return fallback !== undefined
        ? fallback.readByGuid(guid)
        : err({
            code: 'asset-not-found',
            expected: 'a staged or published content dependency',
            hint: 'wait for the dependency subject to materialize',
            detail: { guid: key },
          });
    },
  };
}

async function orderSubjectsByCachedDependencies(
  subjects: readonly ScriptablePackBuildWorkItem[],
  cache: ScriptablePackBuildProductCache | undefined,
  contentReads: Map<ScriptablePackBuildWorkItem, readonly string[]>,
): Promise<ScriptablePackBuildWorkItem[]> {
  const ordered = [...subjects].sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
  const cachedDependencies = cache?.dependencies?.bind(cache);
  if (cachedDependencies === undefined) return ordered;
  const metadata = await Promise.all(
    ordered.map((subject) => cachedDependencies(subject).catch(() => undefined)),
  );
  const owners = new Map<string, number>();
  const ambiguous = new Set<string>();
  for (const [index, row] of metadata.entries()) {
    const subject = ordered[index];
    if (subject !== undefined && row !== undefined) {
      const ownOutputs = lowerGuidSet(row.outputs);
      contentReads.set(
        subject,
        row.reads.map((guid) => guid.toLowerCase()).filter((guid) => !ownOutputs.has(guid)),
      );
    }
    for (const guid of row?.outputs ?? []) {
      if (owners.has(guid)) ambiguous.add(guid);
      else owners.set(guid, index);
    }
  }
  for (const guid of ambiguous) owners.delete(guid);
  const remaining = new Set(ordered.map((_, index) => index));
  const order: number[] = [];
  while (remaining.size) {
    const ready = [...remaining].filter((index) =>
      (metadata[index]?.reads ?? []).every((guid) => {
        const owner = owners.get(guid);
        return owner === undefined || owner === index || !remaining.has(owner);
      }),
    );
    // Stale or cyclic hints never block the ordinary bounded dependency worklist.
    if (!ready.length) {
      order.push(...remaining);
      break;
    }
    for (const index of ready) {
      remaining.delete(index);
      order.push(index);
    }
  }
  return order.flatMap((index) => (ordered[index] === undefined ? [] : [ordered[index]]));
}

function admitPublishedContentReaders(
  pending: ReadonlyMap<string, ScriptablePackBuildWorkItem>,
  contentReads: ReadonlyMap<ScriptablePackBuildWorkItem, readonly string[]>,
  staged: ReadonlyMap<string, ScriptablePackStagedOutput>,
): [string, ScriptablePackBuildWorkItem][] {
  const remaining = [...pending];
  // Preparation can refill before the consumer publishes a preceding result.
  // Admit content readers only after that publication, including producers
  // whose older discovery row does not yet identify its output GUIDs.
  const ready =
    pending.size === 1
      ? remaining
      : remaining.filter(([, subject]) =>
          (contentReads.get(subject) ?? []).every((guid) => staged.has(guid)),
        );
  // Discovery is advisory: missing, external or cyclic hints must retain the
  // ordinary bounded cook/retry path rather than deadlock preparation lanes.
  return ready.length === 0 ? remaining : ready;
}

async function* preparePublishedContentReaders<R>(
  pending: ReadonlyMap<string, ScriptablePackBuildWorkItem>,
  ready: readonly [string, ScriptablePackBuildWorkItem][],
  concurrency: number,
  prepare: (input: [string, ScriptablePackBuildWorkItem]) => Promise<R>,
  fatal: (value: R) => boolean,
  madeProgress: () => boolean,
): AsyncGenerator<PromiseSettledResult<R>> {
  yield* orderedPackPreparation(ready, concurrency, prepare, fatal);
  // Hints can select a nonempty subset whose actual reads are not ready.
  // Only after that subset stalls, try the subjects it excluded in this same
  // bounded pass. Never retry an already attempted subject within the pass.
  if (madeProgress()) return;
  const attempted = new Set(ready.map(([key]) => key));
  const remaining = [...pending].filter(([key]) => !attempted.has(key));
  yield* orderedPackPreparation(remaining, concurrency, prepare, fatal);
}

function missingContentGuid(error: unknown): string | undefined {
  const detail = isRecord(error) && isRecord(error.detail) ? error.detail : undefined;
  return detail !== undefined && typeof detail.guid === 'string' ? detail.guid : undefined;
}

function stalledError(
  expected: string,
  hint: string,
  pending: ReadonlyMap<string, ScriptablePackBuildWorkItem>,
  waitingGuids: readonly string[],
  iterations: number,
) {
  return err<ScriptablePackBuildFailure>({
    code: 'pack-content-dependency-stalled',
    expected,
    hint,
    detail: {
      waitingGuids,
      pendingSubjects: [...pending.values()].map((subject) => subject.sourcePath).sort(),
      iterations,
    },
  });
}

function guidCollisionError(
  expected: string,
  detail: Record<string, string>,
  hint = 'give the colliding asset source its own packageId or source key',
): PackAuthoringError {
  return { code: 'pack-guid-collision', expected, hint, detail };
}

function addStagedKinds(
  target: Map<string, string>,
  outputs: Iterable<ScriptablePackStagedOutput>,
) {
  for (const output of outputs)
    target.set(
      guidKey(output.guid),
      String((output.asset as { kind?: unknown }).kind ?? 'unknown'),
    );
  return target;
}

function collectDeclaredRuntimeKinds(
  subjects: readonly ScriptablePackBuildWorkItem[],
  builtGuids: ReadonlySet<string>,
): Result<ReadonlyMap<string, string>, PackAuthoringError> {
  const kinds = new Map<string, string>();
  for (const subject of subjects) {
    // The source declaration reserves its own GUIDs. Build-time instances
    // have separate identities and do not acquire implicit runtime outputs.
    if (subject.subjectPackageId !== undefined) continue;
    for (const { guid, sourceKey, kind } of projectScriptablePackRuntimeOutputs(
      subject.definition,
    )) {
      if (builtGuids.has(guid) || kinds.has(guid))
        return err(
          guidCollisionError('globally distinct built and runtime declared GUIDs', {
            sourcePath: subject.sourcePath,
            sourceKey,
            guid,
          }),
        );
      kinds.set(guid, kind);
    }
  }
  return ok(kinds);
}

function removedWorklistReferenceFailure(
  incoming: ScriptablePackBuildWorklistOptions['incomingRefs'],
  staged: ReadonlyMap<string, ScriptablePackStagedOutput>,
  runtime: ReadonlyMap<string, string>,
) {
  if (incoming === undefined) return undefined;
  const referencedRemoved = [...incoming].flatMap(([guid, references]) => {
    const normalized = guid.toLowerCase();
    return references.length > 0 && !staged.has(normalized) && !runtime.has(normalized)
      ? [guid]
      : [];
  });
  return referencedRemoved.length === 0
    ? undefined
    : err(referenceError('pack-output-reference-conflict', 'worklist', referencedRemoved));
}

function waitForReplacedOutputs(
  evidence: readonly AssetPublicationExternalEvidence[],
  visible: ReadonlyMap<string, ScriptablePackStagedOutput>,
  staged: ReadonlyMap<string, ScriptablePackStagedOutput>,
  waiting: Set<string>,
): boolean {
  let stale = false;
  for (const { guid } of evidence) {
    const key = guid.toLowerCase();
    if (staged.has(key) && staged.get(key) !== visible.get(key)) {
      waiting.add(key);
      stale = true;
    }
  }
  return stale;
}

/** Build subjects in stable passes; content reads may wait for a later subject. */
export async function buildScriptablePackWorklist(
  options: ScriptablePackBuildWorklistOptions,
): Promise<Result<ScriptablePackBuildWorklistProduct, ScriptablePackBuildFailure>> {
  const contentReads = new Map<ScriptablePackBuildWorkItem, readonly string[]>();
  const orderedSubjects = await orderSubjectsByCachedDependencies(
    options.subjects,
    options.cache,
    contentReads,
  );
  const maxConcurrency = options.maxConcurrency ?? 1;
  if (!Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 4)
    throw new RangeError('Pack build concurrency must be an integer between 1 and 4');
  const pending = new Map(
    orderedSubjects.map((subject, index) => [`${index}:${subject.sourcePath}`, subject]),
  );
  const staged = new Map<string, ScriptablePackStagedOutput>();
  const results: { sourcePath: string; product: ScriptablePackBuildProduct }[] = [];
  const builtGuids = lowerGuidSet(options.availableGuids);
  const runtimeKinds = collectDeclaredRuntimeKinds(options.subjects, builtGuids);
  if (!runtimeKinds.ok) return runtimeKinds;
  const availableGuids = new Set([...builtGuids, ...runtimeKinds.value.keys()]);
  const availableKinds = new Map([...lowerKindMap(options.availableKinds), ...runtimeKinds.value]);
  const maxPasses = options.maxPasses ?? Math.max(1, options.subjects.length + 1);
  let iterations = 0;
  for (; iterations < maxPasses && pending.size > 0; iterations += 1) {
    let progress = false;
    const waiting = new Set<string>();
    const pass = admitPublishedContentReaders(pending, contentReads, staged);
    const prepare = async ([key, subject]: [string, ScriptablePackBuildWorkItem]) => {
      const visible = new Map(staged);
      const report = (phase: 'cache' | 'cook' | 'persist' | 'ready', cache?: 'hit' | 'miss') =>
        options.onProgress?.({
          phase,
          sourcePath: subject.sourcePath,
          completed: results.length,
          total: orderedSubjects.length,
          ...defined({ cache }),
        });
      report('cache');
      let cached = await options.cache?.read(subject, async (guid) => {
        const parsed = AssetGuid.parse(guid);
        if (!parsed.ok) return undefined;
        const local = visible.get(guidKey(parsed.value));
        if (local !== undefined) return local.digest ?? (await digest(local.asset));
        if (pending.size > 1) return undefined;
        const read = await options.assetSource?.readByGuid(parsed.value);
        return read?.ok ? read.value.digest : undefined;
      });
      if (
        cached !== undefined &&
        subject.definition.plugins !== true &&
        cached.product.assets.some((asset) => asset.kind === 'plugin')
      )
        cached = undefined;
      if (cached === undefined) report('cook', 'miss');
      const result =
        cached === undefined
          ? await buildSubject(
              subject,
              {
                sourcePath: subject.sourcePath,
                outputs: options.outputs,
                assetSource: stagedSource(visible, options.assetSource),
                availableGuids,
                deferReferenceValidation: true,
                ...defined({
                  sourceClosure: subject.sourceClosure,
                  publicationGeneration: subject.publicationGeneration,
                  cookers: options.cookers,
                }),
              },
              { visible, kinds: addStagedKinds(new Map(availableKinds), visible.values()) },
            )
          : ok(cached);
      return { key, subject, cached, result, report, visible };
    };
    const fatal = ({ result }: Awaited<ReturnType<typeof prepare>>) =>
      !result.ok && errorCode(result.error) !== 'asset-not-found';
    const prepared =
      pass.length < pending.size
        ? preparePublishedContentReaders(
            pending,
            pass,
            maxConcurrency,
            prepare,
            fatal,
            () => progress,
          )
        : orderedPackPreparation(pass, maxConcurrency, prepare, fatal);
    for await (const outcome of prepared) {
      if (outcome.status === 'rejected') throw outcome.reason;
      const { key, subject, cached, result, report, visible } = outcome.value;
      if (result.ok) {
        // Retry speculative content reads replaced by an earlier producer.
        if (waitForReplacedOutputs(result.value.externalEvidence, visible, staged, waiting))
          continue;
        if (cached === undefined && options.cache !== undefined) {
          report('persist', 'miss');
          await options.cache.write(subject, result.value);
        }
        results.push({ sourcePath: subject.sourcePath, product: result.value });
        report('ready', cached === undefined ? 'miss' : 'hit');
        for (const output of result.value.stagedOutputs) staged.set(guidKey(output.guid), output);
        pending.delete(key);
        progress = true;
        continue;
      }
      if (errorCode(result.error) === 'asset-not-found') {
        const guid = missingContentGuid(result.error);
        if (guid !== undefined) waiting.add(guid.toLowerCase());
        continue;
      }
      return result;
    }
    if (pending.size === 0) break;
    if (!progress)
      return stalledError(
        'the content dependency worklist to make progress',
        'inspect waitingGuids and repair the missing output or content-read cycle, then rebuild',
        pending,
        [...waiting].sort(),
        iterations + 1,
      );
  }
  if (pending.size > 0)
    return stalledError(
      'the content dependency worklist to finish within its bounded retry budget',
      'inspect pendingSubjects and waitingGuids, then repair the dependency graph',
      pending,
      [],
      iterations,
    );
  const validateCompletedReferences = () => {
    const knownKinds = addStagedKinds(new Map(availableKinds), staged.values());
    for (const { sourcePath, product } of results) {
      for (const output of product.stagedOutputs) {
        const guid = guidKey(output.guid);
        if (runtimeKinds.value.has(guid))
          return err(
            guidCollisionError('built output GUIDs distinct from declared runtime outputs', {
              sourcePath,
              guid,
              sourceKey: output.sourceKey,
            }),
          );
        const kindFailure = waterPackReferenceKindFailure(
          sourcePath,
          output.sourceKey,
          output.asset,
          knownKinds,
        );
        if (kindFailure !== undefined) return err(kindFailure);
      }
    }
    const knownGuid = (guid: string) => staged.has(guid) || availableGuids.has(guid);
    const missingReferences = new Set<string>();
    for (const { product } of results) {
      for (const read of product.externalEvidence) {
        const guid = read.guid.toLowerCase();
        if (read.usage === 'reference' && !knownGuid(guid)) missingReferences.add(guid);
      }
      const contentReads = new Set(
        product.externalEvidence
          .filter((read) => read.usage !== 'reference')
          .map((read) => read.guid.toLowerCase()),
      );
      for (const output of product.stagedOutputs)
        for (const [reference] of collectWaterAssetReferences(output.asset)) {
          const guid = reference.toLowerCase();
          if (!knownGuid(guid) && !contentReads.has(guid)) missingReferences.add(guid);
        }
    }
    if (missingReferences.size > 0)
      return err(
        referenceError('pack-output-reference-missing', 'worklist', [...missingReferences].sort()),
      );
    return removedWorklistReferenceFailure(options.incomingRefs, staged, runtimeKinds.value);
  };
  const referenceFailure = validateCompletedReferences();
  if (referenceFailure !== undefined) return referenceFailure;
  const buildProducts = results.map(({ product }) => product);
  return ok({
    products: buildProducts.map((result) => result.product),
    buildProducts,
    stagedOutputs: [...staged.values()],
    iterations: pending.size === 0 && options.subjects.length > 0 ? iterations + 1 : iterations,
  });
}
