import { isRecord } from '../host.js';

export interface CanonicalKitReceipt {
  readonly schemaVersion: '1.0.0';
  readonly producer: 'packages/devkit/scripts/build-canonical-kit.mjs';
  readonly source: {
    readonly sourceKey: string;
    readonly guid: string;
    readonly digest: string;
    readonly metaDigest: string;
  };
  readonly recipe: {
    readonly digest: string;
    readonly value: {
      readonly schemaVersion: '1.0.0';
      readonly rig: 'handle-sphere';
      readonly environment: 'engine-canonical';
      readonly skybox: 'engine-canonical';
      readonly skylight: 'engine-canonical';
      readonly directionalLight: 'engine-canonical';
      readonly stage: 'neutral-material-checker-unlit';
      readonly camera: 'bounds-derived';
    };
  };
  readonly cooked: {
    readonly importer: 'image';
    readonly kind: 'equirect';
    readonly sourceDigest: string;
    readonly metaDigest: string;
  };
  readonly package: {
    readonly name: '@forgeax/engine-devkit';
    readonly root: 'assets/canonical-kit';
  };
  readonly transport: {
    readonly dev: 'pluginPack';
    readonly build: 'pluginPack';
    readonly sdk: 'files/assets/canonical-kit';
    readonly source: 'sky.hdr';
    readonly meta: 'sky.hdr.meta.json';
  };
}

export type CanonicalKitReceiptValidation =
  | { readonly ok: true; readonly value: CanonicalKitReceipt }
  | {
      readonly ok: false;
      readonly error: {
        readonly code: 'preview-kit-receipt-invalid';
        readonly expected: string;
        readonly hint: string;
        readonly detail: { readonly field: string; readonly phase: 'receipt' };
      };
    };

const digestPattern = /^sha256:[0-9a-f]{64}$/;
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && digestPattern.test(value);

function invalid(field: string): CanonicalKitReceiptValidation {
  return {
    ok: false,
    error: {
      code: 'preview-kit-receipt-invalid',
      expected: `canonical kit receipt field ${field} to be producer-owned and content-addressed`,
      hint: 'Run the canonical kit producer and consume its current receipt; do not derive identity from a path or project preset.',
      detail: { field, phase: 'receipt' },
    },
  };
}

function firstMismatchField(
  record: Record<string, unknown>,
  expected: Record<string, string>,
): string | undefined {
  return Object.keys(expected).find((field) => record[field] !== expected[field]);
}

const RECIPE_FIELDS: Record<string, string> = {
  schemaVersion: '1.0.0',
  rig: 'handle-sphere',
  environment: 'engine-canonical',
  skybox: 'engine-canonical',
  skylight: 'engine-canonical',
  directionalLight: 'engine-canonical',
  stage: 'neutral-material-checker-unlit',
  camera: 'bounds-derived',
};

const PACKAGE_FIELDS: Record<string, string> = {
  name: '@forgeax/engine-devkit',
  root: 'assets/canonical-kit',
};

const TRANSPORT_FIELDS: Record<string, string> = {
  dev: 'pluginPack',
  build: 'pluginPack',
  sdk: 'files/assets/canonical-kit',
  source: 'sky.hdr',
  meta: 'sky.hdr.meta.json',
};

function isValidReceiptSource(source: unknown): source is CanonicalKitReceipt['source'] {
  return (
    isRecord(source) &&
    typeof source.sourceKey === 'string' &&
    source.sourceKey.endsWith('sky.hdr') &&
    typeof source.guid === 'string' &&
    isDigest(source.digest) &&
    isDigest(source.metaDigest)
  );
}

function isValidCookedLineage(cooked: unknown, source: CanonicalKitReceipt['source']): boolean {
  return (
    isRecord(cooked) &&
    cooked.importer === 'image' &&
    cooked.kind === 'equirect' &&
    cooked.sourceDigest === source.digest &&
    cooked.metaDigest === source.metaDigest
  );
}

export function validateCanonicalKitReceipt(value: unknown): CanonicalKitReceiptValidation {
  if (!isRecord(value)) return invalid('root');
  if (value.schemaVersion !== '1.0.0') return invalid('schemaVersion');
  if (value.producer !== 'packages/devkit/scripts/build-canonical-kit.mjs')
    return invalid('producer');
  if (!isValidReceiptSource(value.source)) return invalid('source');
  if (!isRecord(value.recipe) || !isDigest(value.recipe.digest) || !isRecord(value.recipe.value))
    return invalid('recipe');
  const recipeMismatch = firstMismatchField(value.recipe.value, RECIPE_FIELDS);
  if (recipeMismatch !== undefined) return invalid(`recipe.value.${recipeMismatch}`);
  if (!isValidCookedLineage(value.cooked, value.source)) return invalid('cooked');
  if (!isRecord(value.package) || firstMismatchField(value.package, PACKAGE_FIELDS) !== undefined)
    return invalid('package');
  if (
    !isRecord(value.transport) ||
    firstMismatchField(value.transport, TRANSPORT_FIELDS) !== undefined
  )
    return invalid('transport');
  return { ok: true, value: value as unknown as CanonicalKitReceipt };
}
