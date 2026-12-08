import {
  createRuntimePackPublication,
  finalizePackageTransportSource,
  type PackageFinalizePolicy,
  type RuntimePackPublication,
  type RuntimePackPublicationInput,
} from '@forgeax/engine-pack/build';
import type { NativeCooker } from '@forgeax/engine-pack/native-cooker';
import type {
  CookProduct,
  ImportError,
  ImportedAsset,
  ImportProduct,
  ImportProductFinalizeOptions,
  ImportProductFinalizeResult,
  Result,
} from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import type { TerminalImportProduct } from './import-product.js';
import type { ImportRunnerFs, RunImportMeta } from './import-runner.js';
import { runImport } from './import-runner.js';
import type { ImporterRegistry } from './importer-registry.js';
import { projectImportProductForBuild } from './pack-projection.js';
import { lowerGuidSet } from './pack-value.js';
import { createCookerRegistry } from './scriptable-pack-build.js';
import {
  persistSourcePackageBuildProduct,
  prepareSourcePackageBuildProduct,
  type SourcePackageBuildDdc,
} from './source-package-build-product.js';

export type ProducerReadiness = 'before-consume' | 'on-demand';

export interface ProducerReadinessError {
  readonly code: 'producer-readiness-invalid';
  readonly expected: "'before-consume' or 'on-demand'";
  readonly hint: 'set producerReadiness to before-consume or on-demand';
  readonly detail: { readonly value: unknown };
}

export type ProducerReadinessResult =
  | { readonly ok: true; readonly value: ProducerReadiness }
  | { readonly ok: false; readonly error: ProducerReadinessError };

export function parseProducerReadiness(value: unknown): ProducerReadinessResult {
  if (value === undefined || value === 'before-consume' || value === 'on-demand')
    return ok(value ?? 'before-consume');
  return err({
    code: 'producer-readiness-invalid',
    expected: "'before-consume' or 'on-demand'",
    hint: 'set producerReadiness to before-consume or on-demand',
    detail: { value },
  });
}

export interface SourcePackageProducerInput {
  readonly meta: RunImportMeta;
  readonly registry: ImporterRegistry;
  readonly fs: ImportRunnerFs;
  readonly cookers?: readonly NativeCooker[];
  readonly ddc?: SourcePackageBuildDdc;
}

export interface SourcePackageClosureDetail {
  readonly stage: 'closure';
  readonly declaredGuids: readonly string[];
  readonly producedGuids: readonly string[];
  readonly missingGuids: readonly string[];
  readonly unexpectedGuids: readonly string[];
  readonly duplicateGuids: readonly string[];
}

export interface SourcePackageClosureError {
  readonly code: 'source-package-guid-closure-mismatch';
  readonly expected: string;
  readonly hint: string;
  readonly detail: SourcePackageClosureDetail;
}

export interface SourcePackageProduct {
  readonly anchorGuid: string;
  readonly declaredGuids: readonly string[];
  readonly product: ImportProduct<unknown>;
}

type SourcePackageFinalizeError = Extract<
  ImportProductFinalizeResult,
  { readonly ok: false }
>['error'];

/** Apply an importer-owned transport finalizer without teaching the adapter its kind. */
export async function finalizeSourcePackage(
  product: ImportProduct<unknown>,
  finalizer:
    | ((
        product: ImportProduct<unknown>,
        options: ImportProductFinalizeOptions,
      ) => ImportProductFinalizeResult | Promise<ImportProductFinalizeResult>)
    | undefined,
  artifactUrl: ImportProductFinalizeOptions['artifactUrl'],
): Promise<Result<ImportProduct<unknown>, SourcePackageFinalizeError>> {
  if (finalizer === undefined) return ok(product);
  const result = await finalizer(product, { artifactUrl });
  if (!result.ok) return err(result.error);
  return ok({
    ...product,
    assets: product.assets.map((asset, index) =>
      index === 0 ? { ...asset, payload: result.value.asset } : asset,
    ),
  });
}

type ImportedPackTransport = Awaited<ReturnType<typeof finalizePackageTransportSource>>;
type ImportedPackIdentity = Omit<
  RuntimePackPublicationInput,
  'pack' | 'digest' | 'packageUrl' | 'sourceRevision'
> &
  Partial<Pick<RuntimePackPublicationInput, 'packageUrl' | 'sourceRevision'>>;

/** Assemble the published Pack and its navigation facts after the host finalizes URLs. */
export async function prepareImportedPackPublication(
  source: ImportProduct<unknown>,
  policy: PackageFinalizePolicy,
  identity: (
    transport: ImportedPackTransport,
    product: ImportProduct<unknown>,
  ) => ImportedPackIdentity,
  owner?: {
    readonly finalize: NonNullable<Parameters<typeof finalizeSourcePackage>[1]>;
    readonly artifactUrl: ImportProductFinalizeOptions['artifactUrl'];
  },
): Promise<
  Result<
    RuntimePackPublication & {
      readonly artifacts: ImportedPackTransport['artifacts'];
    },
    SourcePackageFinalizeError
  >
> {
  const result =
    owner === undefined
      ? ok(source)
      : await finalizeSourcePackage(source, owner.finalize, owner.artifactUrl);
  if (!result.ok) return result;
  const product = result.value;
  const finalized = await finalizePackageTransportSource(
    projectImportProductForBuild(product),
    policy,
  );
  return ok({
    ...createRuntimePackPublication({
      packageUrl: finalized.packageUrl,
      sourceRevision: finalized.sourceRevision,
      ...identity(finalized, product),
      pack: finalized.pack,
      digest: finalized.digest,
    }),
    artifacts: finalized.artifacts,
  });
}

export type SourcePackageProducerResult =
  | { readonly ok: true; readonly value: SourcePackageProduct }
  | { readonly ok: false; readonly error: SourcePackageClosureError | ImportError };

function closureError(
  declaredGuids: readonly string[],
  producedGuids: readonly string[],
): SourcePackageClosureError {
  const declared = lowerGuidSet(declaredGuids);
  const produced = lowerGuidSet(producedGuids);
  const counts = new Map<string, number>();
  for (const guid of producedGuids) {
    const key = guid.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    code: 'source-package-guid-closure-mismatch',
    expected: 'the importer to return exactly one asset for every declared Meta GUID',
    hint: 'repair the Meta declaration or importer output, then rebuild the whole source package',
    detail: {
      stage: 'closure',
      declaredGuids,
      producedGuids,
      missingGuids: declaredGuids.filter((g) => !produced.has(g.toLowerCase())),
      unexpectedGuids: producedGuids.filter((g) => !declared.has(g.toLowerCase())),
      duplicateGuids: [...counts].flatMap(([g, c]) => (c > 1 ? [g] : [])),
    },
  };
}

type SourcePackageImportResult =
  | {
      readonly ok: true;
      readonly value:
        | { readonly skipped: 'shader' }
        | {
            readonly product: TerminalImportProduct;
            readonly cookProducts?: readonly CookProduct[];
          };
    }
  | { readonly ok: false; readonly error: ImportError };

function hasExactGuidClosure(
  declaredGuids: readonly string[],
  producedGuids: readonly string[],
): boolean {
  if (declaredGuids.length !== producedGuids.length) return false;
  const declared = lowerGuidSet(declaredGuids);
  const produced = lowerGuidSet(producedGuids);
  return (
    produced.size === declared.size &&
    declared.size === declaredGuids.length &&
    producedGuids.every((g) => declared.has(g.toLowerCase()))
  );
}

/** Share product admission; only consumers needing publication receipts reconstruct cached CookProducts. */
export async function runSourcePackageImport(
  input: SourcePackageProducerInput,
): Promise<SourcePackageImportResult> {
  const cookers = createCookerRegistry(input.cookers);
  const prepared =
    input.ddc &&
    (await prepareSourcePackageBuildProduct(input.meta, input.fs, input.ddc).catch(
      () => undefined,
    ));
  const cached =
    prepared && (await input.ddc?.products.read(prepared.subject).catch(() => undefined));
  if (cached !== undefined && (await input.ddc?.isCurrent?.().catch(() => false)) !== false)
    return ok({ product: cached.product });
  const result = await runImport(
    prepared?.meta ?? input.meta,
    input.registry,
    prepared?.fs ?? input.fs,
    cookers,
  );
  if (
    result.ok &&
    !('skipped' in result.value) &&
    hasExactGuidClosure(
      input.meta.subAssets.map((a) => a.guid),
      result.value.product.assets.map((a) => a.guid),
    )
  )
    await persistSourcePackageBuildProduct(input.ddc, prepared, result.value.product);
  return result;
}

export async function produceSourcePackage(
  input: SourcePackageProducerInput,
): Promise<SourcePackageProducerResult> {
  const declaredGuids = input.meta.subAssets.map((a) => a.guid);
  const result = await runSourcePackageImport(input);
  if (!result.ok) {
    // Only output-topology failures describe GUID closure. Preserve the owning
    // import error for missing modules, unreadable sources and conversion failures.
    if (result.error.code !== 'guid-mismatch' && result.error.code !== 'import-produced-no-assets')
      return result;
    const { detail } = result.error;
    const produced =
      'missingGuids' in detail
        ? declaredGuids.filter((g) => !detail.missingGuids.includes(g))
        : 'unexpectedGuids' in detail
          ? [...declaredGuids, ...detail.unexpectedGuids]
          : [];
    return err(closureError(declaredGuids, produced));
  }
  if ('skipped' in result.value) return err(closureError(declaredGuids, []));

  const producedGuids = result.value.product.assets.map((a) => a.guid);
  const anchorGuid = [...declaredGuids].sort((a, b) => a.localeCompare(b))[0];
  if (!hasExactGuidClosure(declaredGuids, producedGuids) || anchorGuid === undefined)
    return err(closureError(declaredGuids, producedGuids));
  return ok({ anchorGuid, declaredGuids, product: result.value.product });
}

export function sourcePackageAssetsByGuid(
  source: SourcePackageProduct,
): ReadonlyMap<string, ImportedAsset<unknown>> {
  return new Map(source.product.assets.map((asset) => [asset.guid.toLowerCase(), asset]));
}
