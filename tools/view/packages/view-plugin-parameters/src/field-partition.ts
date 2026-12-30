import type { PackDraftField } from '@forgeax/view-workspace-core/pack-authoring';
import type { WorkspaceAsset, WorkspaceProject } from '@forgeax/view-workspace-core/contract';

export function partitionPackFields(fields: readonly PackDraftField[], assetSourceKey?: string) {
  return {
    generation: fields.filter(field => typeof field.apply !== 'object'),
    runtime: fields.filter(field => typeof field.apply === 'object' && typeof field.apply.asset === 'string' && assetSourceKey !== undefined && field.apply.asset === assetSourceKey),
  };
}

export function generationPreviewTargetId(previews: readonly { asset?: { kind: string } | null; target?: { targetId: string } }[]): string | undefined {
  return (previews.find(preview => preview.asset?.kind === 'scene' && preview.target?.targetId)
    ?? previews.find(preview => preview.target?.targetId))?.target?.targetId;
}

export function resolveAssetPageBinding(resource: { asset: { guid: string; kind: string } } | { file: unknown } | undefined, assets: readonly WorkspaceAsset[] | null | undefined) {
  if (!resource || !('asset' in resource)) return undefined;
  const asset = assets?.find(candidate => candidate.guid === resource.asset.guid && candidate.kind === resource.asset.kind);
  const sourcePath = asset?.sourcePath ?? asset?.path;
  if (!asset || typeof asset.sourceKey !== 'string' || !asset.sourceKey || typeof sourcePath !== 'string' || !/\.pack\.(?:ts|json)$/i.test(sourcePath)) return undefined;
  return { asset, sourceKey: asset.sourceKey, sourcePath };
}

/** Detect mounted package / external read-only asset library sources that cannot be authored via project filesystem paths. */
export function isReadOnlyLibrarySourcePath(
  sourcePath: string | undefined,
  project?: Pick<WorkspaceProject, 'root' | 'assetRoots' | 'assetLibraries'> | null,
): boolean {
  if (!sourcePath) return false;
  const normalized = sourcePath.replaceAll('\\', '/').trim();
  if (!normalized) return false;
  if (/^@[^/]+\/[^/]+\//.test(normalized)) return true;
  if (/(?:^|\/)node_modules\//.test(normalized)) return true;
  const libraries = project?.assetLibraries ?? [];
  for (const specifier of libraries) {
    const clean = specifier.replaceAll('\\', '/').replace(/\/+$/, '');
    if (clean && (normalized === clean || normalized.startsWith(`${clean}/`))) return true;
  }
  return false;
}

export type NumericFieldBounds = {
  min: number;
  max: number;
  step: number;
  unit?: string;
};

const NON_NUMERIC_PARAMETER_TYPES = new Set([
  'string',
  'bool',
  'boolean',
  'enum',
  'color',
  'vec2',
  'vec3',
  'vec4',
  'asset-guid',
]);

const INTEGER_PARAMETER_TYPES = new Set(['i32', 'u32', 'int', 'integer']);

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function numericFieldBounds(field: PackDraftField): NumericFieldBounds | null {
  if (typeof field.type === 'string' && NON_NUMERIC_PARAMETER_TYPES.has(field.type.toLowerCase())) {
    return null;
  }
  const meta = field as PackDraftField & {
    min?: unknown;
    max?: unknown;
    minimum?: unknown;
    maximum?: unknown;
    step?: unknown;
    multipleOf?: unknown;
    range?: unknown;
    unit?: unknown;
  };
  let min = finiteNumber(meta.min) ?? finiteNumber(meta.minimum);
  let max = finiteNumber(meta.max) ?? finiteNumber(meta.maximum);
  if ((min === undefined || max === undefined) && Array.isArray(meta.range) && meta.range.length === 2) {
    const [lo, hi] = meta.range;
    const rangeMin = finiteNumber(lo);
    const rangeMax = finiteNumber(hi);
    if (rangeMin !== undefined && rangeMax !== undefined) {
      min ??= rangeMin;
      max ??= rangeMax;
    }
  }
  if (min === undefined || max === undefined || max <= min) return null;
  const explicitStep = finiteNumber(meta.step) ?? finiteNumber(meta.multipleOf);
  const rawStep = explicitStep !== undefined && explicitStep > 0
    ? explicitStep
    : typeof field.type === 'string' && INTEGER_PARAMETER_TYPES.has(field.type.toLowerCase())
      ? 1
      : Number(((max - min) / 100).toPrecision(2));
  const unit = typeof meta.unit === 'string' && meta.unit.trim() ? meta.unit.trim() : undefined;
  return { min, max, step: rawStep > 0 ? rawStep : 0.01, ...(unit ? { unit } : {}) };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function formatCauseLocation(record: Record<string, unknown>): string | undefined {
  const location = nonEmptyString(record.location);
  if (location) return location;
  const file = nonEmptyString(record.file);
  if (!file) return undefined;
  return [file, record.line, record.column].filter(value => value !== undefined && value !== '').join(':');
}

function formatCauseText(cause: unknown, depth = 0): string {
  if (depth > 3 || cause == null) return '';
  if (typeof cause === 'string') return cause.trim();
  if (cause instanceof Error) return cause.message.trim();
  if (typeof cause !== 'object') return String(cause);
  const record = cause as Record<string, unknown>;
  const parts: string[] = [];
  const location = formatCauseLocation(record);
  if (location) parts.push(location);
  const body = nonEmptyString(record.reason) ?? nonEmptyString(record.message) ?? nonEmptyString(record.hint);
  if (body) parts.push(body);
  const nested = record.cause === undefined ? '' : formatCauseText(record.cause, depth + 1);
  if (nested && !parts.some(part => part.includes(nested))) parts.push(nested);
  return parts.join(': ');
}

export function formatParameterErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (!error || typeof error !== 'object') return String(error);
  const record = error as Record<string, unknown>;
  const detail = record.detail && typeof record.detail === 'object' ? record.detail as Record<string, unknown> : undefined;
  const code = nonEmptyString(record.code);
  const expected = nonEmptyString(record.expected);
  const cause = formatCauseText(detail?.reason ?? detail?.cause ?? record.cause);
  const hint = nonEmptyString(record.hint);
  const headline = [code, cause].filter(Boolean).join(': ');
  if (headline) {
    const extra = [
      expected && !headline.includes(expected) ? `expected ${expected}` : '',
      hint && !headline.includes(hint) ? hint : '',
    ].filter(Boolean);
    return extra.length ? `${headline} (${extra.join('; ')})` : headline;
  }
  if (hint) return expected ? `${code ? `${code}: ` : ''}${hint} (expected ${expected})` : hint;
  return nonEmptyString(record.message) ?? String(error);
}
