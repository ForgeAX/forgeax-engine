import type {
  MaterialAsset,
  MaterialCookProgramContext,
  MaterialCookRasterContext,
  MaterialLightFunctionDeclaration,
  MaterialParameter,
  MaterialPass,
  MaterialProgramAbi,
  MaterialProgramAddress,
  MaterialRasterSourceInputs,
  MaterialRasterSourceSelection,
  MaterialSourcePublication,
  MaterialStaticSwitches,
  MaterialSurfaceDeclaration,
  MaterialTextureValue,
  MaterialValue,
  Result,
} from '@forgeax/engine-types';
import {
  deriveStandardLayerPlan,
  err,
  isMaterialLightFunctionDeclaration,
  isMaterialProgramAbi,
  isMaterialRootDomain,
  isMaterialStaticSwitches,
  isMaterialSurfaceDeclaration,
  isMaterialTextureParameterType,
  isStandardRootModule,
  MATERIAL_TEXTURE_SLOTS,
  ok,
  sha256Bytes,
  standardMaterialParameterEnabled,
} from '@forgeax/engine-types';
import { AssetGuid } from '../guid.js';
import {
  compareCanonicalStrings,
  isRecord,
  canonicalJsonValue as jsonValue,
} from '../internal-json.js';

export type {
  MaterialCookProgramContext,
  MaterialCookRasterContext,
  MaterialCookRayContext,
  MaterialSourcePublication,
} from '@forgeax/engine-types';

export interface MaterialCookRefs {
  readonly parent: readonly string[];
  readonly textures: readonly string[];
  readonly samplers: readonly string[];
  readonly modules: readonly string[];
}

export interface MaterialCookArtifactIdentity {
  readonly mediaType: string;
  readonly path: string;
  readonly digest: string;
}

export interface MaterialCookArtifact extends MaterialCookArtifactIdentity {
  readonly bytes: Uint8Array;
}

export interface MaterialCookRasterSourceArtifact extends MaterialCookArtifactIdentity {
  readonly backing: 'raster-source';
}

export const MATERIAL_RASTER_SOURCES_PATH = 'materials/raster-sources.json';
export const MATERIAL_RASTER_SOURCES_SCHEMA = 'material-raster-sources/1';

export interface MaterialRasterSourcePublication {
  readonly schemaVersion: typeof MATERIAL_RASTER_SOURCES_SCHEMA;
  readonly programSetDigest: string;
  readonly modules: MaterialSourcePublication;
  readonly vertexColorOverrides: Readonly<Record<string, boolean>>;
}

/** Programs are derived artifacts, never independently authored assets. */
export interface MaterialCookProgram<
  Artifact extends MaterialCookArtifactIdentity = MaterialCookArtifact,
> {
  readonly specializationKey: string;
  readonly artifact: Artifact;
  readonly selections: readonly {
    readonly pass: string;
    readonly context: MaterialCookProgramContext;
    /** Renderer submission address selected by this publication. */
    readonly address?: MaterialProgramAddress;
    /** Actual entry point paired with the selected address. */
    readonly entry?: string;
    /** Producer-reflected ABI facts for the selected artifact/entry. */
    readonly abi?: MaterialProgramAbi;
  }[];
}

export interface MaterialCookWasmProvenance {
  readonly sourceContentKey: string;
  readonly artifactSha256: string;
  readonly glueSha256: string;
}

export interface MaterialCookIdentity {
  readonly materialContractDigest: string;
  readonly sourceRevision: string;
  readonly sourceClosureDigest: string;
  readonly layoutIdentity: string;
  readonly programIdentity: string;
  readonly pipelineIdentity: string;
  readonly materialPublicationIdentity: string;
  readonly cookIdentity: string;
  readonly compilerFingerprint: string;
  readonly wasm: MaterialCookWasmProvenance;
  readonly artifactDigest: string;
  readonly valueGeneration: number;
  readonly dependencyGeneration: number;
  readonly cookGeneration: number;
}

export type MaterialCookIdentityInput = Omit<MaterialCookIdentity, 'cookIdentity'>;

export interface MaterialCookReceipt {
  readonly schemaVersion: 'material-cook/5';
  readonly sourceClosure: readonly string[];
  readonly profile: string;
  readonly compilerVersion: string;
  readonly identity: MaterialCookIdentity;
  readonly derivedInterface: {
    readonly layoutIdentity: string;
    /** Build-time Standard physical lowering identity, when the root is Standard. */
    readonly layerPlanIdentity?: string;
  };
}

export interface MaterialParameterContract {
  readonly parameters: readonly MaterialParameter[];
  readonly values: Readonly<Record<string, MaterialValue | null>>;
}

export interface CookedMaterialRecord {
  readonly schemaVersion: 'material-cook/5';
  readonly guid: string;
  readonly authored?: MaterialAsset;
  readonly materialGuid?: string;
  readonly publicationGeneration?: number;
  readonly specializationKey?: string;
  readonly programs: readonly MaterialCookProgram[];
  /** Digest of the complete program/Pass/context manifest. */
  readonly artifactDigest?: string;
  readonly sourceClosure?: readonly string[];
  readonly parameterContract?: MaterialParameterContract;
  readonly resolved: {
    readonly passes: readonly MaterialPass[];
    readonly parameters: readonly MaterialParameter[];
    readonly values: Readonly<Record<string, MaterialValue | null>>;
    readonly domain?: import('@forgeax/engine-types').MaterialRootDomain;
    readonly surface?: MaterialSurfaceDeclaration;
    readonly lightFunction?: MaterialLightFunctionDeclaration;
    readonly staticSwitches?: MaterialStaticSwitches;
  };
  readonly refs: MaterialCookRefs;
  readonly receipt: MaterialCookReceipt;
}

/** Source-backed transport retains the same producer receipt and program identities. */
export interface SourceCookedMaterialRecord
  extends Omit<CookedMaterialRecord, 'schemaVersion' | 'programs'> {
  readonly schemaVersion: 'material-cook/6';
  readonly programs: readonly MaterialCookProgram<
    MaterialCookArtifact | MaterialCookRasterSourceArtifact
  >[];
}

export interface MaterialCookRecordError {
  readonly code: 'material-cook-record-invalid';
  readonly expected: string;
  readonly hint: string;
  readonly detail: {
    readonly field: string;
    readonly actual?: unknown;
    readonly action: string;
  };
}

export interface MaterialCookIdentityExpectation {
  readonly layoutIdentity?: string;
  readonly artifactDigest?: string;
  readonly inputDigest?: string;
}

export { isStandardRootModule } from '@forgeax/engine-types';

export function isStandardMaterialRecord(record: Pick<CookedMaterialRecord, 'resolved'>): boolean {
  return record.resolved.passes.some((pass) => isStandardRootModule(pass.program.module));
}

/**
 * Recompute the Standard layer identity from the admitted resolved root.
 * Material admission and runtime loading share this owner so a stale receipt
 * cannot select a different physical layer plan after cooking.
 */
export function materialLayerPlanIdentity(
  record: Pick<CookedMaterialRecord, 'resolved'>,
): string | undefined {
  if (!isStandardMaterialRecord(record)) return undefined;
  return deriveStandardLayerPlan(
    record.resolved.parameters,
    record.resolved.passes,
    record.resolved.staticSwitches,
  ).identity;
}

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

function guidText(value: string | Uint8Array): string {
  return typeof value === 'string' ? value : AssetGuid.format(value as AssetGuid);
}

function cookGuidText(
  value: MaterialTextureValue['texture'] | MaterialTextureValue['sampler'],
): string | undefined {
  return typeof value === 'string' || value instanceof Uint8Array ? guidText(value) : undefined;
}

function textureValues(
  values: Readonly<Record<string, MaterialValue | null>> | undefined,
  textureFields: ReadonlySet<string>,
): readonly MaterialTextureValue[] {
  return Object.entries(values ?? {}).flatMap(([name, value]) => {
    if (value === null) return [];
    if (typeof value === 'string') return textureFields.has(name) ? [{ texture: value }] : [];
    return value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      'texture' in value
      ? [value as MaterialTextureValue]
      : [];
  });
}

export function collectMaterialCookRefs(material: Partial<MaterialAsset>): MaterialCookRefs {
  const textureFields =
    material.parameters === undefined
      ? new Set<string>(MATERIAL_TEXTURE_SLOTS)
      : new Set(
          material.parameters
            .filter((parameter) => isMaterialTextureParameterType(parameter.type))
            .map((parameter) => parameter.name),
        );
  const textures = textureValues(material.values, textureFields);
  return {
    parent: [],
    textures: unique(
      textures.flatMap((value) => {
        const guid = cookGuidText(value.texture);
        return guid === undefined ? [] : [guid];
      }),
    ),
    samplers: unique(
      textures.flatMap((value) => {
        if (value.sampler === undefined) return [];
        const guid = cookGuidText(value.sampler);
        return guid === undefined ? [] : [guid];
      }),
    ),
    modules: unique([
      ...(material.passes ?? []).map((pass) => pass.program.module),
      ...(material.surface === undefined ? [] : [material.surface.module]),
      ...(material.surface?.deformation === undefined ? [] : [material.surface.deformation.module]),
      ...(material.lightFunction === undefined ? [] : [material.lightFunction.module]),
    ]),
  };
}

export function createMaterialArtifactDigest(bytes: Uint8Array): string {
  return `sha256:${sha256Bytes(bytes)}`;
}

export function createMaterialCookIdentity(input: MaterialCookIdentityInput): MaterialCookIdentity {
  const cookIdentity = createMaterialArtifactDigest(
    new TextEncoder().encode(
      JSON.stringify(
        jsonValue({
          materialContractDigest: input.materialContractDigest,
          sourceRevision: input.sourceRevision,
          sourceClosureDigest: input.sourceClosureDigest,
          layoutIdentity: input.layoutIdentity,
          programIdentity: input.programIdentity,
          pipelineIdentity: input.pipelineIdentity,
          compilerFingerprint: input.compilerFingerprint,
          wasm: input.wasm,
          artifactDigest: input.artifactDigest,
        }),
      ),
    ),
  );
  return { ...input, cookIdentity };
}

export function serializeCookedMaterialRecord(record: CookedMaterialRecord): string {
  return JSON.stringify(jsonValue(record));
}

export function serializeMaterialCookReceipt(receipt: MaterialCookReceipt): string {
  return JSON.stringify(jsonValue({ ...receipt, sourceClosure: unique(receipt.sourceClosure) }));
}

function invalid(field: string, actual?: unknown): Result<never, MaterialCookRecordError> {
  return err({
    code: 'material-cook-record-invalid',
    expected: 'a complete material Cook record with layered identity and provenance',
    hint: 're-cook the material and publish its record, artifact, references, and receipt together',
    detail: {
      field,
      ...(actual === undefined ? {} : { actual }),
      action: 'inspect the named field and recook the material generation',
    },
  });
}

function normalizeArtifactBytes(value: unknown): Uint8Array | undefined {
  if (Array.isArray(value))
    return value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
      ? Uint8Array.from(value)
      : undefined;
  if (!ArrayBuffer.isView(value)) return undefined;
  const view = value as ArrayBufferView;
  // Program bytes are immutable once published; the record keeps the owner's view.
  return view instanceof Uint8Array
    ? view
    : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

const IDENTITY_FIELDS = [
  'materialContractDigest',
  'sourceRevision',
  'sourceClosureDigest',
  'layoutIdentity',
  'programIdentity',
  'pipelineIdentity',
  'materialPublicationIdentity',
  'cookIdentity',
  'compilerFingerprint',
  'artifactDigest',
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function checkFields(
  candidate: Record<string, unknown>,
  fields: readonly string[],
  predicate: (value: unknown) => boolean,
  prefix: string,
): Result<void, MaterialCookRecordError> {
  for (const field of fields) {
    if (!predicate(candidate[field])) return invalid(`${prefix}${field}`, candidate[field]);
  }
  return ok(undefined);
}

function validateIdentity(value: unknown): Result<MaterialCookIdentity, MaterialCookRecordError> {
  if (!isObject(value)) return invalid('receipt.identity', value);
  const strings = checkFields(value, IDENTITY_FIELDS, isNonEmptyString, 'receipt.identity.');
  if (!strings.ok) return strings;
  if (!isObject(value.wasm)) return invalid('receipt.identity.wasm', value.wasm);
  const wasmStrings = checkFields(
    value.wasm,
    ['sourceContentKey', 'artifactSha256', 'glueSha256'],
    isNonEmptyString,
    'receipt.identity.wasm.',
  );
  if (!wasmStrings.ok) return wasmStrings;
  const generations = checkFields(
    value,
    ['valueGeneration', 'dependencyGeneration', 'cookGeneration'],
    isGeneration,
    'receipt.identity.',
  );
  if (!generations.ok) return generations;
  return ok({
    ...value,
    wasm: value.wasm as unknown as MaterialCookWasmProvenance,
  } as MaterialCookIdentity);
}

export function validateMaterialCookReceipt(
  value: unknown,
  expected: MaterialCookIdentityExpectation = {},
): Result<MaterialCookReceipt, MaterialCookRecordError> {
  if (!isObject(value)) return invalid('receipt');
  if (value.schemaVersion !== 'material-cook/5')
    return invalid('receipt.schemaVersion', value.schemaVersion);
  const identityResult = validateIdentity(value.identity);
  if (!identityResult.ok) return identityResult;
  const identity = identityResult.value;
  if (!isObject(value.derivedInterface))
    return invalid('receipt.derivedInterface', value.derivedInterface);
  const derivedInterface = value.derivedInterface;
  if (derivedInterface.layoutIdentity !== identity.layoutIdentity)
    return invalid('receipt.derivedInterface.layoutIdentity', derivedInterface.layoutIdentity);
  if (
    derivedInterface.layerPlanIdentity !== undefined &&
    !isNonEmptyString(derivedInterface.layerPlanIdentity)
  )
    return invalid(
      'receipt.derivedInterface.layerPlanIdentity',
      derivedInterface.layerPlanIdentity,
    );
  if (!Array.isArray(value.sourceClosure))
    return invalid('receipt.sourceClosure', value.sourceClosure);
  const metaStrings = checkFields(
    value,
    ['profile', 'compilerVersion'],
    (v) => typeof v === 'string',
    'receipt.',
  );
  if (!metaStrings.ok) return metaStrings;
  if (!isStringArray(value.sourceClosure))
    return invalid('receipt.sourceClosure', value.sourceClosure);
  const expectations: readonly [string | undefined, string, string][] = [
    [expected.layoutIdentity, identity.layoutIdentity, 'receipt.identity.layoutIdentity'],
    [expected.artifactDigest, identity.artifactDigest, 'receipt.identity.artifactDigest'],
    [expected.inputDigest, identity.cookIdentity, 'receipt.identity.cookIdentity'],
  ];
  for (const [want, got, field] of expectations)
    if (want !== undefined && got !== want) return invalid(field, got);
  return ok({
    schemaVersion: 'material-cook/5',
    sourceClosure: value.sourceClosure,
    profile: value.profile as string,
    compilerVersion: value.compilerVersion as string,
    identity,
    derivedInterface: {
      layoutIdentity: derivedInterface.layoutIdentity as string,
      ...(derivedInterface.layerPlanIdentity === undefined
        ? {}
        : { layerPlanIdentity: derivedInterface.layerPlanIdentity }),
    },
  });
}

function validateRecordHeader(
  candidate: Record<string, unknown>,
  schemaVersion:
    | CookedMaterialRecord['schemaVersion']
    | SourceCookedMaterialRecord['schemaVersion'],
): Result<void, MaterialCookRecordError> {
  if (candidate.schemaVersion !== schemaVersion)
    return invalid('schemaVersion', candidate.schemaVersion);
  if (!isNonEmptyString(candidate.guid)) return invalid('guid');
  if (candidate.materialGuid !== undefined && typeof candidate.materialGuid !== 'string')
    return invalid('materialGuid');
  if (
    candidate.publicationGeneration !== undefined &&
    !isGeneration(candidate.publicationGeneration)
  )
    return invalid('publicationGeneration', candidate.publicationGeneration);
  if (candidate.specializationKey !== undefined && typeof candidate.specializationKey !== 'string')
    return invalid('specializationKey');
  if ('artifact' in candidate || 'variants' in candidate || 'variantContext' in candidate)
    return invalid('programs', 'legacy single-artifact publication');
  if (candidate.artifactDigest !== undefined && typeof candidate.artifactDigest !== 'string')
    return invalid('artifactDigest');
  if (candidate.sourceClosure !== undefined && !isStringArray(candidate.sourceClosure))
    return invalid('sourceClosure');
  const pc = candidate.parameterContract;
  if (pc === undefined) return ok(undefined);
  if (!isObject(pc)) return invalid('parameterContract');
  if (!Array.isArray(pc.parameters)) return invalid('parameterContract.parameters');
  if (!isRecord(pc.values)) return invalid('parameterContract.values');
  return ok(undefined);
}

/** Validate the resolved material contract and return its unique Pass names. */
function validateResolvedMaterial(
  resolved: Record<string, unknown>,
): Result<Set<string>, MaterialCookRecordError> {
  const checks: readonly [string, (v: unknown) => boolean][] = [
    ['passes', Array.isArray],
    ['parameters', Array.isArray],
    ['values', isRecord],
    ['domain', (v) => v === undefined || isMaterialRootDomain(v)],
    ['surface', (v) => v === undefined || isMaterialSurfaceDeclaration(v)],
    ['lightFunction', (v) => v === undefined || isMaterialLightFunctionDeclaration(v)],
    ['staticSwitches', (v) => v === undefined || isMaterialStaticSwitches(v)],
  ];
  for (const [field, predicate] of checks) {
    if (!predicate(resolved[field])) return invalid(`resolved.${field}`, resolved[field]);
  }
  if (
    resolved.staticSwitches !== undefined &&
    (resolved.parameters as MaterialParameter[]).some(
      (parameter) =>
        !standardMaterialParameterEnabled(
          parameter,
          resolved.staticSwitches as MaterialStaticSwitches,
        ),
    )
  )
    return invalid(
      'resolved.parameters',
      'inactive static parameters must be removed before publication',
    );
  const passNames = new Set<string>();
  for (const [index, pass] of (resolved.passes as MaterialPass[]).entries()) {
    if (
      !isObject(pass) ||
      !isNonEmptyString(pass.name) ||
      passNames.has(pass.name) ||
      !isObject(pass.program) ||
      typeof pass.program.module !== 'string'
    )
      return invalid(`resolved.passes[${index}]`);
    passNames.add(pass.name);
  }
  return ok(passNames);
}

type MaterialCookSelection = MaterialCookProgram['selections'][number];

/** Cross-program facts a program set must keep consistent while its selections are read. */
interface ProgramSetScan {
  readonly passNames: ReadonlySet<string>;
  readonly programKeys: Set<string>;
  readonly selections: Set<string>;
  readonly submissionSelections: Map<string, Set<MaterialProgramAddress>>;
  readonly selectedPasses: Set<string>;
  modernPublication: boolean;
  legacySelectionField: string | undefined;
}

type ProgramArtifactReader<Artifact extends MaterialCookArtifactIdentity> = (
  value: unknown,
  field: string,
) => Result<Artifact, MaterialCookRecordError>;

function validateProgramSet<Artifact extends MaterialCookArtifactIdentity>(
  value: unknown,
  passNames: ReadonlySet<string>,
  readArtifact: ProgramArtifactReader<Artifact>,
): Result<MaterialCookProgram<Artifact>[], MaterialCookRecordError> {
  if (!Array.isArray(value) || value.length === 0) return invalid('programs');
  const scan: ProgramSetScan = {
    passNames,
    programKeys: new Set<string>(),
    selections: new Set<string>(),
    submissionSelections: new Map<string, Set<MaterialProgramAddress>>(),
    selectedPasses: new Set<string>(),
    modernPublication: false,
    legacySelectionField: undefined,
  };
  const programs: MaterialCookProgram<Artifact>[] = [];
  for (const [index, entry] of value.entries()) {
    const program = validateProgram(entry, `programs[${index}]`, scan, readArtifact);
    if (!program.ok) return program;
    programs.push(program.value);
  }
  const complete = validateProgramSetCompleteness(scan);
  if (!complete.ok) return complete;
  return ok(programs);
}

function validateProgramSetCompleteness(
  scan: ProgramSetScan,
): Result<void, MaterialCookRecordError> {
  if (scan.modernPublication && scan.legacySelectionField !== undefined)
    return invalid(
      scan.legacySelectionField,
      'modern material publications require address, entry, and ABI facts on every selection',
    );
  for (const [selectionKey, addresses] of scan.submissionSelections) {
    if (addresses.size !== 2)
      return invalid('programs.selections', `incomplete submission address pair: ${selectionKey}`);
  }
  if ([...scan.passNames].some((pass) => !scan.selectedPasses.has(pass)))
    return invalid('programs.selections', 'unpublished Pass');
  return ok(undefined);
}

function validateProgram<Artifact extends MaterialCookArtifactIdentity>(
  entry: unknown,
  field: string,
  scan: ProgramSetScan,
  readArtifact: ProgramArtifactReader<Artifact>,
): Result<MaterialCookProgram<Artifact>, MaterialCookRecordError> {
  if (entry === null || typeof entry !== 'object') return invalid(field);
  const program = entry as Record<string, unknown>;
  if (
    typeof program.specializationKey !== 'string' ||
    !program.specializationKey ||
    scan.programKeys.has(program.specializationKey)
  )
    return invalid(`${field}.specializationKey`);
  scan.programKeys.add(program.specializationKey);
  const artifact = readArtifact(program.artifact, field);
  if (!artifact.ok) return artifact;
  if (!Array.isArray(program.selections) || program.selections.length === 0)
    return invalid(`${field}.selections`);
  const programSelections: MaterialCookSelection[] = [];
  for (const [selectionIndex, rawSelection] of program.selections.entries()) {
    const selection = validateProgramSelection(
      rawSelection,
      `${field}.selections[${selectionIndex}]`,
      scan,
    );
    if (!selection.ok) return selection;
    programSelections.push(selection.value);
  }
  return ok({
    specializationKey: program.specializationKey,
    artifact: artifact.value,
    selections: programSelections,
  });
}

function validateProgramArtifact(
  value: unknown,
  field: string,
  externalBytes?: (path: string, digest: string) => Uint8Array | undefined,
): Result<MaterialCookArtifact, MaterialCookRecordError> {
  if (
    !isObject(value) ||
    value.mediaType !== 'text/wgsl' ||
    !isNonEmptyString(value.path) ||
    !isNonEmptyString(value.digest)
  )
    return invalid(`${field}.artifact`);
  const bytes =
    value.bytes === undefined
      ? externalBytes?.(value.path, value.digest)
      : normalizeArtifactBytes(value.bytes);
  if (bytes === undefined) return invalid(`${field}.artifact`);
  return ok({ mediaType: 'text/wgsl', path: value.path, digest: value.digest, bytes });
}

const readSourceProgramArtifact: ProgramArtifactReader<
  MaterialCookArtifact | MaterialCookRasterSourceArtifact
> = (value, field) => {
  if (!isObject(value)) return invalid(`${field}.artifact`);
  if (value.backing === undefined) return validateProgramArtifact(value, field);
  if (
    value.backing !== 'raster-source' ||
    value.mediaType !== 'text/wgsl' ||
    typeof value.digest !== 'string' ||
    !/^sha256:[0-9a-f]{64}$/.test(value.digest) ||
    value.path !== `materials/programs/${value.digest.slice(7)}.wgsl` ||
    Object.hasOwn(value, 'bytes')
  )
    return invalid(`${field}.artifact`);
  return ok({
    backing: 'raster-source',
    mediaType: 'text/wgsl',
    digest: value.digest,
    path: value.path,
  });
};

function validateProgramSelection(
  rawSelection: unknown,
  selectionField: string,
  scan: ProgramSetScan,
): Result<MaterialCookSelection, MaterialCookRecordError> {
  if (rawSelection === null || typeof rawSelection !== 'object') return invalid(selectionField);
  const selection = rawSelection as Record<string, unknown>;
  if (typeof selection.pass !== 'string' || !scan.passNames.has(selection.pass))
    return invalid(selectionField);
  const context = validateMaterialCookProgramContext(selection.context);
  if (!context.ok)
    return invalid(`${selectionField}.${context.error.detail.field}`, context.error.detail.actual);
  if (context.value.pipeline === 'ray')
    return validateRaySelection(selection, selection.pass, context.value, selectionField, scan);
  return validateRasterSelection(selection, selection.pass, context.value, selectionField, scan);
}

function validateRaySelection(
  selection: Record<string, unknown>,
  pass: string,
  context: MaterialCookProgramContext,
  selectionField: string,
  scan: ProgramSetScan,
): Result<MaterialCookSelection, MaterialCookRecordError> {
  if (selection.address !== undefined || selection.abi !== undefined)
    return invalid(selectionField, 'Surface derivatives have no raster submission address or ABI');
  const entry = context.pass === 'ray-hit' ? 'cs_surface' : 'vs_card';
  if (selection.entry !== entry)
    return invalid(`${selectionField}.entry`, `${context.pass} Surface entry must be ${entry}`);
  const key = JSON.stringify([pass, materialProgramContextKey(context)]);
  if (scan.selections.has(key)) return invalid(selectionField, 'ambiguous Pass/context selection');
  scan.selections.add(key);
  return ok({ pass, context, entry });
}

function hasColorVertexInput(abi: MaterialProgramAbi): boolean {
  return abi.vertexInputs.some((input) => input.semantic === 'color');
}

function validateRasterSelection(
  selection: Record<string, unknown>,
  pass: string,
  context: MaterialCookProgramContext,
  selectionField: string,
  scan: ProgramSetScan,
): Result<MaterialCookSelection, MaterialCookRecordError> {
  const address = selection.address === undefined ? 'direct' : selection.address;
  if (address !== 'direct' && address !== 'scene-index')
    return invalid(`${selectionField}.address`, selection.address);
  const hasAddressFacts =
    selection.address !== undefined || selection.entry !== undefined || selection.abi !== undefined;
  scan.modernPublication ||= hasAddressFacts;
  if (!hasAddressFacts) scan.legacySelectionField ??= selectionField;
  const rawEntry = selection.entry;
  const entry = typeof rawEntry === 'string' ? rawEntry : undefined;
  let abi: MaterialProgramAbi | undefined;
  if (hasAddressFacts) {
    const addressed = validateAddressedSelection(
      selection,
      pass,
      context,
      address,
      selectionField,
      scan,
    );
    if (!addressed.ok) return addressed;
    abi = addressed.value;
  }
  const key = JSON.stringify([
    pass,
    materialProgramContextKey(context),
    address,
    abi !== undefined && hasColorVertexInput(abi),
  ]);
  if (scan.selections.has(key)) return invalid(selectionField, 'ambiguous Pass/context selection');
  scan.selections.add(key);
  scan.selectedPasses.add(pass);
  return ok({
    pass,
    context,
    ...(selection.address === undefined ? {} : { address }),
    ...(entry === undefined ? {} : { entry }),
    ...(selection.abi === undefined ? {} : { abi: selection.abi as MaterialProgramAbi }),
  });
}

/** Validate a selection's address/entry/ABI facts and record its submission address. */
function validateAddressedSelection(
  selection: Record<string, unknown>,
  pass: string,
  context: MaterialCookProgramContext,
  address: MaterialProgramAddress,
  selectionField: string,
  scan: ProgramSetScan,
): Result<MaterialProgramAbi, MaterialCookRecordError> {
  const rawEntry = selection.entry;
  const entry = typeof rawEntry === 'string' ? rawEntry : undefined;
  if (entry === undefined || entry.length === 0)
    return invalid(`${selectionField}.entry`, rawEntry);
  if (!isMaterialProgramAbi(selection.abi)) return invalid(`${selectionField}.abi`, selection.abi);
  const abi = selection.abi;
  const expectedEntry = address === 'direct' ? abi.directEntry : abi.sceneIndexEntry;
  if (entry !== expectedEntry)
    return invalid(`${selectionField}.entry`, 'entry does not match published ABI');
  if (abi.sceneIndexEntry !== undefined) {
    const submissionKey = JSON.stringify([
      pass,
      materialProgramContextKey(context),
      hasColorVertexInput(abi),
    ]);
    const addresses =
      scan.submissionSelections.get(submissionKey) ?? new Set<MaterialProgramAddress>();
    addresses.add(address);
    scan.submissionSelections.set(submissionKey, addresses);
  }
  return ok(abi);
}

/** Validate the receipt against the program-set digest, layer plan, and record generation. */
function validateRecordReceipt(
  candidate: Record<string, unknown>,
  resolved: Record<string, unknown>,
): Result<MaterialCookReceipt, MaterialCookRecordError> {
  const receiptResult = validateMaterialCookReceipt(candidate.receipt);
  if (!receiptResult.ok) return receiptResult;
  let expectedLayerPlanIdentity: string | undefined;
  try {
    expectedLayerPlanIdentity = materialLayerPlanIdentity({
      resolved: resolved as unknown as CookedMaterialRecord['resolved'],
    });
  } catch (error) {
    return invalid('resolved.layerPlanIdentity', error instanceof Error ? error.message : error);
  }
  if (
    expectedLayerPlanIdentity !== undefined &&
    receiptResult.value.derivedInterface.layerPlanIdentity !== expectedLayerPlanIdentity
  )
    return invalid(
      'receipt.derivedInterface.layerPlanIdentity',
      receiptResult.value.derivedInterface.layerPlanIdentity,
    );
  if (
    candidate.artifactDigest !== undefined &&
    candidate.artifactDigest !== receiptResult.value.identity.artifactDigest
  )
    return invalid('artifactDigest', candidate.artifactDigest);
  if (
    candidate.publicationGeneration !== undefined &&
    receiptResult.value.identity.cookGeneration !== candidate.publicationGeneration
  )
    return invalid('receipt.identity.cookGeneration', receiptResult.value.identity.cookGeneration);
  return receiptResult;
}

function readMaterialCookRecord<
  RecordType extends CookedMaterialRecord | SourceCookedMaterialRecord,
>(
  value: unknown,
  version: RecordType['schemaVersion'],
  readArtifact: ProgramArtifactReader<RecordType['programs'][number]['artifact']>,
): Result<RecordType, MaterialCookRecordError> {
  if (!isObject(value)) return invalid('record');
  const header = validateRecordHeader(value, version);
  if (!header.ok) return header;
  for (const field of ['resolved', 'refs', 'receipt'] as const)
    if (!isObject(value[field])) return invalid(field);
  const refs = value.refs as Record<string, unknown>;
  if (Array.isArray(refs.parent) && refs.parent.length > 0)
    return invalid('refs.parent', 'material parent inheritance is unsupported');
  const resolved = value.resolved as Record<string, unknown>;
  const passNames = validateResolvedMaterial(resolved);
  if (!passNames.ok) return passNames;
  const programs = validateProgramSet(value.programs, passNames.value, readArtifact);
  if (!programs.ok) return programs;
  // The program-set digest is computed once by the producer and carried by the receipt.
  const receipt = validateRecordReceipt(value, resolved);
  if (!receipt.ok) return receipt;
  return ok({
    ...value,
    programs: programs.value,
    receipt: receipt.value,
  } as unknown as RecordType);
}

export function validateCookedMaterialRecord(
  value: unknown,
  externalBytes?: (path: string, digest: string) => Uint8Array | undefined,
): Result<CookedMaterialRecord, MaterialCookRecordError> {
  return readMaterialCookRecord(value, 'material-cook/5', (artifact, field) =>
    validateProgramArtifact(artifact, field, externalBytes),
  );
}

export function validateSourceCookedMaterialRecord(
  value: unknown,
): Result<SourceCookedMaterialRecord, MaterialCookRecordError> {
  const record = readMaterialCookRecord<SourceCookedMaterialRecord>(
    value,
    'material-cook/6',
    readSourceProgramArtifact,
  );
  if (!record.ok) return record;
  const sourcePrograms = record.value.programs.filter(({ artifact }) => 'backing' in artifact);
  if (sourcePrograms.length === 0)
    return invalid('programs', 'source publication has no source-backed program');
  for (const { selections } of sourcePrograms) {
    if (
      selections.some(
        ({ context, address, abi }) =>
          context.pipeline === 'ray' || address === undefined || abi === undefined,
      )
    )
      return invalid(
        'programs.selections',
        'source-backed program requires complete raster selections',
      );
  }
  return checkMaterialProgramSetDigest(record.value);
}

function validMaterialSourceModules(value: unknown): value is MaterialSourcePublication {
  if (!isRecord(value)) return false;
  const { schemaVersion, modules } = value;
  if (
    schemaVersion !== 'material-source-modules/1' ||
    !Array.isArray(modules) ||
    modules.length === 0
  )
    return false;
  const identifiers = new Set<string>();
  for (const item of modules) {
    if (!isRecord(item)) return false;
    const { kind, module: id, digest, source } = item;
    if (
      !isNonEmptyString(id) ||
      identifiers.has(id) ||
      typeof digest !== 'string' ||
      !/^[0-9a-f]{64}$/.test(digest)
    )
      return false;
    if (
      kind === 'engine'
        ? Object.hasOwn(item, 'source')
        : kind !== 'project' || typeof source !== 'string'
    )
      return false;
    identifiers.add(id);
  }
  return true;
}

/** A verified Cook row names the reproducible raster program without carrying its byte result. */
export function materialRasterSourceSelection(
  material: string,
  publication: MaterialRasterSourcePublication,
  program: MaterialCookProgram<MaterialCookArtifactIdentity>,
): MaterialRasterSourceSelection | undefined {
  const selected = program.selections[0];
  if (
    selected?.context.pipeline === 'ray' ||
    selected?.address === undefined ||
    selected.abi === undefined
  )
    return undefined;
  const overrides = publication.vertexColorOverrides;
  const key = program.specializationKey;
  const vertexColorAvailable = Object.hasOwn(overrides, key) ? overrides[key] : undefined;
  return {
    material,
    pass: selected.pass,
    context: selected.context,
    address: selected.address,
    artifactDigest: program.artifact.digest,
    ...(vertexColorAvailable === undefined ? {} : { vertexColorAvailable }),
  };
}

export function validMaterialRasterSourceInputs(
  value: unknown,
): value is MaterialRasterSourceInputs {
  if (!isRecord(value)) return false;
  const table = value.materials;
  return (
    validMaterialSourceModules(value.modules) &&
    isRecord(table) &&
    Object.entries(table).every(
      ([guid, material]) =>
        AssetGuid.parse(guid).ok && isRecord(material) && material.kind === 'material',
    )
  );
}

export function validMaterialRasterSourceSelection(
  value: unknown,
  inputs: MaterialRasterSourceInputs,
): value is MaterialRasterSourceSelection {
  if (!isRecord(value)) return false;
  const context = validateMaterialCookProgramContext(value.context);
  return (
    context.ok &&
    context.value.pipeline !== 'ray' &&
    typeof value.material === 'string' &&
    Object.hasOwn(inputs.materials, value.material) &&
    isNonEmptyString(value.pass) &&
    (value.address === 'direct' || value.address === 'scene-index') &&
    typeof value.artifactDigest === 'string' &&
    /^sha256:[a-f0-9]{64}$/.test(value.artifactDigest) &&
    (value.vertexColorAvailable === undefined || typeof value.vertexColorAvailable === 'boolean')
  );
}

/** Read the declared source closure paired with an already admitted Cook record. */
export function validateMaterialRasterSourcePublication(
  value: unknown,
  record: CookedMaterialRecord | SourceCookedMaterialRecord,
): Result<MaterialRasterSourcePublication, MaterialCookRecordError> {
  if (!isRecord(value)) return invalid('rasterSources');
  if (
    value.schemaVersion !== MATERIAL_RASTER_SOURCES_SCHEMA ||
    value.programSetDigest !== record.receipt.identity.artifactDigest
  )
    return invalid('rasterSources.programSetDigest', value.programSetDigest);
  if (!validMaterialSourceModules(value.modules)) return invalid('rasterSources.modules');
  const overrides = value.vertexColorOverrides;
  if (!isRecord(overrides)) return invalid('rasterSources.vertexColorOverrides');
  const colorOverrideRows = Object.entries(overrides);
  if (colorOverrideRows.length !== 0) {
    const rasterKeys = new Set(
      record.programs.flatMap((program) =>
        program.selections.every(({ context }) => context.pipeline !== 'ray')
          ? [program.specializationKey]
          : [],
      ),
    );
    for (const [key, enabled] of colorOverrideRows)
      if (typeof enabled !== 'boolean' || !rasterKeys.has(key))
        return invalid('rasterSources.vertexColorOverrides', key);
  }
  return ok(value as unknown as MaterialRasterSourcePublication);
}

/**
 * Recompute a record's program-set digest against its resolved passes. Build-time
 * readers of an existing cook use it; runtime admission trusts the verified Pack.
 */
export function checkMaterialProgramSetDigest<
  RecordType extends CookedMaterialRecord | SourceCookedMaterialRecord,
>(record: RecordType): Result<RecordType, MaterialCookRecordError> {
  const digest = createMaterialProgramSetDigest(record.programs, record.resolved.passes);
  return digest === record.receipt.identity.artifactDigest
    ? ok(record)
    : invalid('receipt.identity.artifactDigest', 'stale program-set manifest');
}

/** Bind an immutable cooked record to an accepted publication without recooking programs. */
export function withMaterialPublicationGeneration(
  value: unknown,
  generation: number,
): Result<CookedMaterialRecord, MaterialCookRecordError> {
  if (!isGeneration(generation)) return invalid('publicationGeneration', generation);
  const checked = validateCookedMaterialRecord(value);
  if (!checked.ok) return checked;
  return rebindMaterialPublicationGeneration(checked.value, generation);
}

/**
 * {@link withMaterialPublicationGeneration} for a record this producer already
 * validated, such as an integrity-checked DDC entry stored after validation.
 * Revalidating its program set is the largest cost of a warm Pack cache hit.
 */
export function rebindMaterialPublicationGeneration(
  record: CookedMaterialRecord,
  generation: number,
): Result<CookedMaterialRecord, MaterialCookRecordError> {
  if (!isGeneration(generation)) return invalid('publicationGeneration', generation);
  return ok({
    ...record,
    publicationGeneration: generation,
    receipt: {
      ...record.receipt,
      identity: { ...record.receipt.identity, cookGeneration: generation },
    },
  });
}

/** Canonical context key shared by publication validation and runtime selection. */
export function materialProgramContextKey(context: MaterialCookProgramContext): string {
  return JSON.stringify(jsonValue(context));
}

/** One pass-domain projection for both the cooker and runtime selector. */
export function materialProgramContextForPass(
  context: MaterialCookRasterContext,
  lightMode: string,
): MaterialCookRasterContext {
  const pass = /shadow/i.test(lightMode)
    ? 'shadow'
    : /depth/i.test(lightMode)
      ? 'depth'
      : 'forward';
  const { visibleSurface, inlineReflection, ...base } = context;
  const pipeline = /deferred|gbuffer/i.test(lightMode) ? 'deferred' : context.pipeline;
  const visible = pass === 'forward' && visibleSurface === true;
  return {
    ...base,
    pipeline,
    pass,
    ...(visible ? { visibleSurface: true } : {}),
    // Inline reflections belong to the forward colour program alone. The visible-surface
    // ABI has its own outputs and no room for them.
    ...(inlineReflection === true && pass === 'forward' && pipeline === 'forward' && !visible
      ? { inlineReflection: true }
      : {}),
  };
}

const RASTER_CONTEXT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  backend: ['webgpu', 'webgl2', 'wgpu-native'],
  capability: [
    'storage-buffer-minimum',
    'storage-buffer-projector',
    'storage-buffer',
    'storage-buffer-atmosphere',
    'uniform-fallback',
  ],
  pipeline: ['forward', 'deferred'],
  geometry: ['mesh', 'skinned', 'terrain'],
  pass: ['forward', 'shadow', 'depth'],
  profile: ['forgeax-material-wgsl-v1'],
  toolchain: ['naga-oil'],
  instrumentation: ['none', 'validation'],
};
const RASTER_CONTEXT_FLAGS = new Set([
  'visibleSurface',
  'viewClipping',
  'lodCoverage',
  'inlineReflection',
]);

export function validateMaterialCookProgramContext(
  value: unknown,
): Result<MaterialCookProgramContext, MaterialCookRecordError> {
  if (!isRecord(value)) return invalid('context', value);
  const ray = value.pipeline === 'ray';
  const fields: Readonly<Record<string, readonly string[]>> = ray
    ? {
        backend: ['webgpu', 'wgpu-native'],
        capability: ['storage-buffer'],
        pipeline: ['ray'],
        geometry: ['mesh'],
        pass: ['ray-hit', 'card-capture'],
        profile: [
          value.pass === 'card-capture' ? 'forgeax-material-card-v4' : 'forgeax-material-ray-v1',
        ],
        toolchain: ['naga-oil'],
        instrumentation: ['none'],
      }
    : RASTER_CONTEXT_FIELDS;
  for (const field of Object.keys(value)) {
    if (!ray && RASTER_CONTEXT_FLAGS.has(field)) {
      if (value[field] !== true) return invalid(`context.${field}`, value[field]);
    } else if (!(field in fields)) return invalid(`context.${field}`, value[field]);
  }
  for (const [field, allowed] of Object.entries(fields)) {
    if (!allowed.includes(value[field] as string)) return invalid(`context.${field}`, value[field]);
  }
  return ok({ ...value } as unknown as MaterialCookProgramContext);
}

function materialProgramSetManifest(
  programs: readonly MaterialCookProgram<MaterialCookArtifactIdentity>[],
  passes: readonly MaterialPass[],
): string {
  const manifest = {
    // Keep these known manifest fields in canonical order. Nested author data
    // is normalized once before sorting and serialization.
    passes: jsonValue(passes),
    programs: programs
      .map((program) => ({
        artifact: {
          digest: program.artifact.digest,
          mediaType: program.artifact.mediaType,
          path: program.artifact.path,
        },
        selections: program.selections
          .map(jsonValue)
          .sort((a, b) => compareCanonicalStrings(JSON.stringify(a), JSON.stringify(b))),
        specializationKey: program.specializationKey,
      }))
      .sort((a, b) => compareCanonicalStrings(a.specializationKey, b.specializationKey)),
  };
  return JSON.stringify(manifest);
}

/** Covers every selection and artifact while excluding transport copies of the bytes. */
export function createMaterialProgramSetDigest(
  programs: readonly MaterialCookProgram<MaterialCookArtifactIdentity>[],
  passes: readonly MaterialPass[],
): string {
  return createMaterialArtifactDigest(
    new TextEncoder().encode(materialProgramSetManifest(programs, passes)),
  );
}
