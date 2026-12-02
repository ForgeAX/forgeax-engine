import {
  AssetError,
  type AssetPublicationEnvelope,
  type CatalogEntry,
  type CatalogProjection,
  err,
  ok,
  type Result,
  RUNTIME_CATALOG_SNAPSHOT_SCHEMA,
  type RuntimeCatalogSnapshot,
} from '@forgeax/engine-types';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const hasText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isStringArray = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((i) => typeof i === 'string');

export interface CompactCatalogWire {
  readonly schemaVersion: 'pack-index-tables/1';
  readonly entries: readonly (Omit<CatalogEntry, 'publication' | 'projection'> & {
    readonly publicationIndex?: number;
    readonly projectionIndex?: number;
  })[];
  readonly publications: readonly AssetPublicationEnvelope[];
  readonly projections: readonly CatalogProjection[];
}

/** Scoped identity stays outside the existing publication-table transport. */
export interface RuntimeCatalogWire extends Omit<RuntimeCatalogSnapshot, 'entries'> {
  readonly entries: CompactCatalogWire | readonly CatalogEntry[];
}

/** Inline assets can lack a source path. This projection is used for identity lookup. */
export type CatalogNavigationRow = Omit<CatalogEntry, 'sourcePath'> & {
  readonly sourcePath?: string;
};

const isStr = (v: unknown) => typeof v === 'string';
const LIFECYCLES = ['missing', 'cooking', 'current', 'stale', 'failed'];
const navigationFields = {
  name: isStr,
  sourcePath: isStr,
  cookReceiptUrl: isStr,
  packageId: isStr,
  sourceKey: isStr,
  sourceIndex: (v: unknown) => typeof v === 'number',
  relations: Array.isArray,
  diagnostics: Array.isArray,
  subject: (v: unknown) => v === 'internal-asset' || v === 'imported-output',
  execution: (v: unknown) => v === 'direct' || v === 'cooked',
  lifecycle: (v: unknown) => isStr(v) && LIFECYCLES.includes(v),
} satisfies Partial<Record<keyof CatalogNavigationRow, (value: unknown) => boolean>>;
const navigationChecks = Object.entries(navigationFields);
const producerFields = [
  'authoring',
  'refs',
  'provenance',
  'revision',
  'sourceOverrides',
  'sourceOverrideDescriptors',
  'projection',
  'publication',
] as const satisfies readonly (keyof CatalogNavigationRow)[];
const locatorFields = [
  ['relative', 'Url'].join(''),
  'metadata',
  'compression',
  'artifacts',
  'assetCodec',
  'contentEncoding',
];

function isRawSourceLocator(packageUrl: string): boolean {
  const path = packageUrl.split(/[?#]/, 1)[0]?.toLowerCase() ?? packageUrl.toLowerCase();
  return (
    /\.(bin|fbx|gltf|glb|hdr|jpg|jpeg|png|wav|mp3|ogg|ttf|otf|woff|woff2|svg)$/.test(path) ||
    path.endsWith('.particle-effect.json')
  );
}

const navigationError = (expected: string): Result<never, AssetError> =>
  err(new AssetError({ code: 'asset-parse-failed', expected }));

/** Keep locator metadata in the Pack and preserve legacy inline navigation rows. */
export function readCatalogNavigationRow(raw: unknown): Result<CatalogNavigationRow, AssetError> {
  if (!isRecord(raw)) return navigationError('each catalog row to be an object');
  if (locatorFields.some((key) => key in raw))
    return navigationError('catalog rows to expose navigation fields only');
  const { guid, packageUrl, kind } = raw;
  if (!hasText(guid) || !hasText(packageUrl) || !hasText(kind))
    return navigationError('each catalog row to contain guid, packageUrl, and kind strings');
  if (isRawSourceLocator(packageUrl))
    return navigationError(`catalog packageUrl ${packageUrl} to identify a cooked package`);
  if (raw.refs !== undefined && !isStringArray(raw.refs))
    return navigationError(`catalog refs for GUID ${guid} to be a string array`);
  if (raw.sourceOverrides !== undefined && !isRecord(raw.sourceOverrides))
    return navigationError(`catalog sourceOverrides for GUID ${guid} to be an object`);
  if (raw.sourceOverrideDescriptors !== undefined && !Array.isArray(raw.sourceOverrideDescriptors))
    return navigationError(`catalog sourceOverrideDescriptors for GUID ${guid} to be an array`);
  const row = { guid, packageUrl, kind };
  const fields: Record<string, unknown> = row;
  for (const [key, check] of navigationChecks) if (check(raw[key])) fields[key] = raw[key];
  for (const key of producerFields) if (raw[key] !== undefined) fields[key] = raw[key];
  return ok(row);
}

const firstNonString = (obj: Record<string, unknown>, keys: readonly string[]) =>
  keys.find((k) => !isStr(obj[k]));

function publicationField(value: unknown): string | undefined {
  if (!isRecord(value)) return '';
  if (value.schemaVersion !== 'asset-publication/1') return '.schemaVersion';
  const badRoot = firstNonString(value, [
    'sourcePath',
    'sourceRevision',
    'digest',
    'outputSetDigest',
  ]);
  if (badRoot) return `.${badRoot}`;
  if (typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation))
    return '.generation';
  if (!Array.isArray(value.outputs)) return '.outputs';
  for (let i = 0; i < value.outputs.length; i++) {
    const out = value.outputs[i];
    if (!isRecord(out)) return `.outputs[${i}]`;
    const badOut = firstNonString(out, ['guid', 'sourceKey', 'kind', 'digest']);
    if (badOut) return `.outputs[${i}].${badOut}`;
    if (!isStringArray(out.refs)) return `.outputs[${i}].refs`;
  }
  if (!Array.isArray(value.externalEvidence)) return '.externalEvidence';
  const receipt = value.receipt;
  if (!isRecord(receipt)) return '.receipt';
  if (receipt.schemaVersion !== 'asset-publication-receipt/1') return '.receipt.schemaVersion';
  const badRec = firstNonString(receipt, [
    'sourcePath',
    'sourceRevision',
    'inputFingerprint',
    'outputDigest',
    'outputSetDigest',
  ]);
  if (badRec) return `.receipt.${badRec}`;
  return Array.isArray(receipt.externalEvidence) ? undefined : '.receipt.externalEvidence';
}

const PROJECTION_OPS = [
  'preview',
  'save',
  'rebuild',
  'sourceOverride',
  'instanceOverride',
  'promote',
];

function projectionField(value: unknown): string | undefined {
  if (!isRecord(value)) return '';
  if (!navigationFields.subject(value.subject)) return '.subject';
  if (!navigationFields.execution(value.execution)) return '.execution';
  if (!navigationFields.lifecycle(value.lifecycle)) return '.lifecycle';
  if (!isRecord(value.operations)) return '.operations';
  for (const name of PROJECTION_OPS) {
    const op = value.operations[name];
    if (!isRecord(op)) return `.operations.${name}`;
    if (op.operation !== name) return `.operations.${name}.operation`;
    if (typeof op.enabled !== 'boolean') return `.operations.${name}.enabled`;
    if (op.reason !== undefined && !isStr(op.reason)) return `.operations.${name}.reason`;
  }
  if (value.lastKnownGood !== undefined) {
    if (!isRecord(value.lastKnownGood)) return '.lastKnownGood';
    if (!isStr(value.lastKnownGood.packageUrl)) return '.lastKnownGood.packageUrl';
    if (value.lastKnownGood.receiptUrl !== undefined && !isStr(value.lastKnownGood.receiptUrl))
      return '.lastKnownGood.receiptUrl';
  }
  return undefined;
}

function catalogTable<T extends object>(invalidField: (value: unknown) => string | undefined) {
  const values: T[] = [];
  const indices = new Map<string, number>();
  const objectIndices = new Map<T, number>();
  let repeated = false;
  return {
    values,
    get repeated() {
      return repeated;
    },
    reference(value: T): number {
      const cached = objectIndices.get(value);
      if (cached !== undefined) {
        repeated = true;
        return cached;
      }
      if (invalidField(value) !== undefined) throw new TypeError('invalid catalog table entry');
      const serialized = JSON.stringify(value);
      let index = indices.get(serialized);
      if (index === undefined) {
        index = values.length;
        indices.set(serialized, index);
        values.push(value);
      } else repeated = true;
      objectIndices.set(value, index);
      return index;
    },
  };
}

/** Transport only: keep every producer field and complete publication tuple. */
export function encodeCatalogWire(
  catalog: RuntimeCatalogSnapshot | readonly CatalogEntry[],
): RuntimeCatalogWire | CompactCatalogWire | readonly CatalogEntry[] {
  return 'schemaVersion' in catalog
    ? { ...catalog, entries: encodeCatalogRows(catalog.entries) }
    : encodeCatalogRows(catalog);
}

function encodeCatalogRows(
  entries: readonly CatalogEntry[],
): CompactCatalogWire | readonly CatalogEntry[] {
  const publications = catalogTable<AssetPublicationEnvelope>(publicationField);
  const projections = catalogTable<CatalogProjection>(projectionField);
  const compact: CompactCatalogWire = {
    schemaVersion: 'pack-index-tables/1',
    entries: entries.map((entry) => {
      if (Object.hasOwn(entry, 'publicationIndex') || Object.hasOwn(entry, 'projectionIndex'))
        throw new TypeError('catalog row already contains a wire table index');
      const { publication, projection, ...row } = entry;
      return {
        ...row,
        ...(publication === undefined
          ? {}
          : { publicationIndex: publications.reference(publication) }),
        ...(projection === undefined ? {} : { projectionIndex: projections.reference(projection) }),
      };
    }),
    publications: publications.values,
    projections: projections.values,
  };
  return publications.repeated || projections.repeated ? compact : entries;
}

function wireFailure(field: string, index?: number): Result<never, AssetError> {
  return err(
    new AssetError({
      code: 'asset-parse-failed',
      expected:
        'a lossless pack-index-tables/1 document with complete referenced publications and projections',
      hint: 'rebuild the catalog with its complete tables and valid row references',
      detail: {
        field,
        value: index === undefined ? null : { index },
        reason: 'invalid compact catalog wire field',
      },
    }),
  );
}

interface WireTable {
  readonly name: 'publications' | 'projections';
  readonly target: 'publication' | 'projection';
  readonly index: string;
  readonly values: readonly unknown[];
  readonly field: (value: unknown) => string | undefined;
  readonly used: Set<number>;
}

const wireTable = (
  name: 'publications' | 'projections',
  target: 'publication' | 'projection',
  values: readonly unknown[],
  field: (value: unknown) => string | undefined,
): WireTable => ({ name, target, index: `${target}Index`, values, field, used: new Set<number>() });

function decodeCompactRows(
  rawEntries: readonly unknown[],
  tables: readonly WireTable[],
): Result<readonly CatalogEntry[], AssetError> {
  const entries: CatalogEntry[] = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (!isRecord(entry)) return wireFailure(`entries[${i}]`, i);
    if (Object.hasOwn(entry, 'publication')) return wireFailure(`entries[${i}].publication`, i);
    if (Object.hasOwn(entry, 'projection')) return wireFailure(`entries[${i}].projection`, i);
    const { publicationIndex: _pub, projectionIndex: _proj, ...row } = entry;
    for (const table of tables) {
      if (!Object.hasOwn(entry, table.index)) continue;
      const ref = entry[table.index];
      if (
        typeof ref !== 'number' ||
        !Number.isSafeInteger(ref) ||
        ref < 0 ||
        ref >= table.values.length
      )
        return wireFailure(`entries[${i}].${table.index}`, i);
      table.used.add(ref);
      row[table.target] = table.values[ref];
    }
    entries.push(row as unknown as CatalogEntry);
  }
  return ok(entries);
}

/** Restore existing readonly rows before ordinary Catalog validation. */
export function decodeCatalogWire(raw: unknown): Result<readonly CatalogEntry[], AssetError> {
  if (isRecord(raw) && raw.schemaVersion === RUNTIME_CATALOG_SNAPSHOT_SCHEMA) {
    if (!isStr(raw.scopeId)) return wireFailure('scopeId');
    if (typeof raw.generation !== 'number' || !Number.isSafeInteger(raw.generation))
      return wireFailure('generation');
    if (raw.authority !== 'authoritative') return wireFailure('authority');
    raw = raw.entries;
  }
  if (Array.isArray(raw)) return ok(raw as readonly CatalogEntry[]);
  if (!isRecord(raw)) return wireFailure('catalog');
  if (raw.schemaVersion !== 'pack-index-tables/1') return wireFailure('schemaVersion');
  const unknown = Object.keys(raw).find(
    (k) => !['schemaVersion', 'entries', 'publications', 'projections'].includes(k),
  );
  if (unknown !== undefined) return wireFailure(unknown);
  for (const field of ['entries', 'publications', 'projections'] as const)
    if (!Array.isArray(raw[field])) return wireFailure(field);
  const publications = wireTable(
    'publications',
    'publication',
    raw.publications as unknown[],
    publicationField,
  );
  const projections = wireTable(
    'projections',
    'projection',
    raw.projections as unknown[],
    projectionField,
  );
  const tables = [publications, projections];
  for (const table of tables) {
    for (let i = 0; i < table.values.length; i++) {
      const bad = table.field(table.values[i]);
      if (bad !== undefined) return wireFailure(`${table.name}[${i}]${bad}`, i);
    }
  }
  const entries = decodeCompactRows(raw.entries as unknown[], tables);
  if (!entries.ok) return entries;
  for (const table of [projections, publications]) {
    if (table.used.size === table.values.length) continue;
    const unused = table.values.findIndex((_, i) => !table.used.has(i));
    return wireFailure(`${table.name}[${unused}]`, unused);
  }
  return entries;
}
