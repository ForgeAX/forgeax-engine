import type { EngineWorkspaceAssetBinding } from '@forgeax/engine/app/workspace';
import type { WorkspaceAsset, WorkspacePreview, WorkspaceState } from './contract.ts';
import { isDeviceLostError } from './renderer-health.ts';

export type PreviewFailure = {
  code?: string;
  hint?: string;
  expected?: string;
  compile?: boolean;
  deviceLost?: boolean;
  details?: string;
};

type ErrorLikeRecord = Record<string, unknown>;

function asErrorRecord(value: unknown): ErrorLikeRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ErrorLikeRecord)
    : null;
}

function nonEmptyErrorString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function isCompileFailureText(code: string | undefined, message: string | undefined): boolean {
  const combined = `${code ?? ''} ${message ?? ''}`;
  return /shader|wgsl|compil|material[-_ ]?(?:compile|program|pipeline|invalid)|pipeline[-_ ]?creation|shader-module-not-found/i.test(
    combined,
  );
}

const GENERIC_PREVIEW_FAILURE_CODES = new Set([
  'engine-workspace-browser-failure',
  'view-workspace-provider-failed',
  'tool-domain-failed',
  'produce-failed',
  'native-cook-failed',
]);

function unwrapPreviewErrorRecord(raw: ErrorLikeRecord): ErrorLikeRecord {
  const seen = new Set<object>();
  let current = raw;
  let best = raw;
  for (let depth = 0; depth < 8; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const code = nonEmptyErrorString(current.code);
    const bestCode = nonEmptyErrorString(best.code);
    const currentSpecific = code !== undefined && !GENERIC_PREVIEW_FAILURE_CODES.has(code);
    const bestGeneric = bestCode === undefined || GENERIC_PREVIEW_FAILURE_CODES.has(bestCode);
    const detail = asErrorRecord(current.detail);
    if (depth > 0 && (currentSpecific || (bestGeneric && Boolean(nonEmptyErrorString(current.message) ?? nonEmptyErrorString(current.reason) ?? nonEmptyErrorString(detail?.reason))))) {
      best = current;
    }
    const next = asErrorRecord(
      current.rootCause ?? detail?.rootCause ?? current.cause ?? detail?.cause ?? current.error ?? detail?.error,
    );
    if (!next) break;
    current = next;
  }
  return best;
}

function previewFailureFromText(text: string, compileHint: boolean): PreviewFailure | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const deviceLost = isDeviceLostError(trimmed);
  return {
    ...(deviceLost ? { code: 'device-lost' } : {}),
    hint: trimmed,
    compile: !deviceLost && (compileHint || isCompileFailureText(undefined, trimmed)),
    ...(deviceLost ? { deviceLost: true } : {}),
  };
}

function previewFailureDetails(
  record: Record<string, unknown>,
  rawRecord: Record<string, unknown>,
  secondaryHint: string | undefined,
  detail: Record<string, unknown> | null | undefined,
  rawDetail: Record<string, unknown> | null | undefined,
): string | undefined {
  const jsonDetail = detail ?? rawDetail;
  const parts = [
    secondaryHint,
    nonEmptyErrorString(record.details) ?? nonEmptyErrorString(rawRecord.details),
    jsonDetail ? JSON.stringify(jsonDetail, null, 2) : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function extractPreviewCodeAndText(
  error: unknown,
  record: Record<string, unknown>,
  rawRecord: Record<string, unknown>,
  detail: Record<string, unknown> | null | undefined,
  rawDetail: Record<string, unknown> | null | undefined,
) {
  const code =
    nonEmptyErrorString(record.code) ??
    nonEmptyErrorString(detail?.code) ??
    nonEmptyErrorString(detail?.remoteCode) ??
    nonEmptyErrorString(rawRecord.code);
  const rawMessage =
    nonEmptyErrorString(detail?.reason) ??
    nonEmptyErrorString(record.reason) ??
    nonEmptyErrorString(record.message) ??
    nonEmptyErrorString(rawDetail?.reason) ??
    nonEmptyErrorString(rawRecord.message) ??
    (error instanceof Error ? nonEmptyErrorString(error.message) : undefined);
  const rawHint = nonEmptyErrorString(record.hint) ?? nonEmptyErrorString(rawRecord.hint);
  const expected = nonEmptyErrorString(record.expected) ?? nonEmptyErrorString(rawRecord.expected);
  const distinctMessage = rawMessage && rawMessage !== code ? rawMessage : undefined;
  const message = distinctMessage ?? rawHint ?? expected;
  const secondaryHint = rawHint && rawHint !== message ? rawHint : undefined;
  return { code, message, secondaryHint, expected };
}

export function normalizePreviewFailure(
  error: unknown,
  compileHint = false,
): PreviewFailure | undefined {
  if (!error) return undefined;
  if (typeof error === 'string') return previewFailureFromText(error, compileHint);
  const rawRecord = asErrorRecord(error);
  if (!rawRecord) return previewFailureFromText(String(error), compileHint);
  const record = unwrapPreviewErrorRecord(rawRecord);
  const detail = asErrorRecord(record.detail);
  const rawDetail = asErrorRecord(rawRecord.detail);
  const { code, message, secondaryHint, expected } = extractPreviewCodeAndText(
    error,
    record,
    rawRecord,
    detail,
    rawDetail,
  );
  if (!code && !message && !expected) return undefined;
  const details = previewFailureDetails(record, rawRecord, secondaryHint, detail, rawDetail);
  const deviceLost = isDeviceLostError(error) || isDeviceLostError(`${code ?? ''} ${message ?? ''}`);
  return {
    ...(code ? { code } : deviceLost ? { code: 'device-lost' } : {}),
    ...(message ? { hint: message } : {}),
    ...(expected && expected !== message ? { expected } : {}),
    ...(details ? { details } : {}),
    compile: !deviceLost && (compileHint || isCompileFailureText(code, message ?? expected)),
    ...(deviceLost ? { deviceLost: true } : {}),
  };
}

function failureFromEntries(value: unknown, compileFallback = true): PreviewFailure | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const item of value) {
    if (typeof item === 'string') {
      const parsed = normalizePreviewFailure(item, compileFallback);
      if (parsed) return parsed;
      continue;
    }
    const entry = asErrorRecord(item);
    if (!entry) continue;
    const severity = nonEmptyErrorString(entry.severity ?? entry.level)?.toLowerCase();
    if (severity && severity !== 'error' && severity !== 'fatal') continue;
    const parsed = normalizePreviewFailure(
      {
        code: entry.code,
        hint: entry.hint ?? entry.message ?? entry.text ?? entry.reason,
        expected: entry.expected,
        detail: entry.detail,
      },
      compileFallback,
    );
    if (parsed) return parsed;
  }
  return undefined;
}

/** Detect shader/material/mesh compile, render-backend, device-lost, or binding errors. */
export function extractPreviewFailure(
  workspace: WorkspaceState | null | undefined,
  preview: WorkspacePreview | null | undefined,
  subject: Pick<WorkspaceAsset, 'guid'> | null | undefined,
): PreviewFailure | undefined {
  const openRequest = asErrorRecord(workspace?.openRequest);
  const openAsset = asErrorRecord(openRequest?.asset);
  if (openRequest && (!subject?.guid || openAsset?.guid === subject.guid)) {
    const requestError = normalizePreviewFailure(openRequest.error ?? openRequest.failure);
    if (requestError) return requestError;
  }

  const previewRecord = asErrorRecord(preview);
  if (previewRecord) {
    const direct = normalizePreviewFailure(
      previewRecord.renderError ??
        previewRecord.backendError ??
        previewRecord.rendererError ??
        previewRecord.error ??
        previewRecord.failure,
    );
    if (direct) return direct;
    const listError = failureFromEntries(
      previewRecord.errors ?? previewRecord.rendererErrors ?? previewRecord.diagnostics,
      false,
    );
    if (listError) return listError;
  }

  const binding = asErrorRecord(preview?.assetBinding);
  if (binding) {
    const direct = normalizePreviewFailure(
      binding.compileError ??
        binding.shaderError ??
        binding.renderError ??
        binding.backendError ??
        binding.rendererError ??
        binding.error ??
        binding.failure,
      Boolean(binding.compileError ?? binding.shaderError),
    );
    if (direct) return direct;
    const diag = failureFromEntries(
      binding.diagnostics ?? binding.compileDiagnostics ?? binding.errors ?? binding.rendererErrors,
    );
    if (diag) return diag;

    const publication = asErrorRecord(binding.publication);
    if (publication) {
      const pubError = normalizePreviewFailure(
        publication.compileError ??
          publication.shaderError ??
          publication.renderError ??
          publication.error ??
          publication.failure,
        Boolean(publication.compileError ?? publication.shaderError),
      );
      if (pubError) return pubError;
      const pubDiag = failureFromEntries(publication.diagnostics ?? publication.errors);
      if (pubDiag) return pubDiag;
    }

    const meta = asErrorRecord(binding.meta);
    if (meta) {
      const metaError = normalizePreviewFailure(
        meta.compileError ??
          meta.shaderError ??
          meta.renderError ??
          meta.backendError ??
          meta.rendererError ??
          meta.error ??
          meta.failure,
        Boolean(meta.compileError ?? meta.shaderError),
      );
      if (metaError) return metaError;
      const metaDiag = failureFromEntries(
        meta.diagnostics ?? meta.compileDiagnostics ?? meta.rendererErrors ?? meta.errors,
      );
      if (metaDiag) return metaDiag;
      const status = nonEmptyErrorString(meta.status ?? meta.compileStatus)?.toLowerCase();
      if (
        status === 'failed' ||
        status === 'error' ||
        status === 'compile-failed' ||
        status === 'device-lost'
      ) {
        return {
          code: nonEmptyErrorString(meta.errorCode) ?? (status === 'device-lost' ? 'device-lost' : 'material-compile-failed'),
          hint: nonEmptyErrorString(meta.message ?? meta.reason),
          compile: status !== 'device-lost',
          ...(status === 'device-lost' ? { deviceLost: true } : {}),
        };
      }
    }
  }

  return undefined;
}

export function formatPreviewFailureCopyText(
  failure: PreviewFailure,
  context: { assetGuid?: string; targetId?: string } = {},
): string {
  const lines: string[] = [];
  if (context.assetGuid) lines.push(`asset: ${context.assetGuid}`);
  if (context.targetId) lines.push(`target: ${context.targetId}`);
  if (failure.code) lines.push(`code: ${failure.code}`);
  if (failure.hint) lines.push(`message: ${failure.hint}`);
  if (failure.expected && failure.expected !== failure.hint) {
    lines.push(`expected: ${failure.expected}`);
  }
  if (failure.details) {
    lines.push('', failure.details);
  }
  return lines.join('\n');
}

const MATERIAL_DUPLICATE_STAT_KEYS = new Set(['passCount', 'parameterCount', 'textureParameterCount']);

function formatBlendChannel(channel: unknown): string | null {
  if (!channel || typeof channel !== 'object') return null;
  const record = channel as Record<string, unknown>;
  const src = text(record.srcFactor);
  const dst = text(record.dstFactor);
  const op = text(record.operation);
  if (!src && !dst && !op) return null;
  const factors = src && dst ? `${src} / ${dst}` : (src ?? dst ?? '');
  if (!factors) return op;
  return op ? `${factors} (${op})` : factors;
}

export function formatBlendState(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || Array.isArray(value)) return String(value);
  const record = value as Record<string, unknown>;
  const color = formatBlendChannel(record.color);
  const alpha = formatBlendChannel(record.alpha);
  if (color && alpha) return color === alpha ? color : `${color}, alpha: ${alpha}`;
  if (color) return color;
  if (alpha) return `alpha: ${alpha}`;
  return JSON.stringify(value);
}

export function boundPreviewInspection(asset: WorkspaceAsset, binding: EngineWorkspaceAssetBinding) {
  const { kind, ...rest } = binding.meta ?? {};
  if (kind !== 'material') return { guid: asset.guid, asset, ...binding, meta: rest };
  const meta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (MATERIAL_DUPLICATE_STAT_KEYS.has(key)) continue;
    if (key === 'passes' && Array.isArray(value)) {
      meta[key] = value.map((entry) => {
        const pass = record(entry);
        const renderState = pass.renderState && typeof pass.renderState === 'object'
          ? {
              ...record(pass.renderState),
              ...(record(pass.renderState).blend === undefined
                ? {}
                : { blend: formatBlendState(record(pass.renderState).blend) }),
            }
          : pass.renderState;
        return { ...pass, ...(renderState === undefined ? {} : { renderState }) };
      });
      continue;
    }
    meta[key] = value;
  }
  return { guid: asset.guid, asset, ...binding, meta };
}

export type PreviewFactRow = { key: string; value: string | number | boolean | null };
const record = (value: unknown): Readonly<Record<string, unknown>> => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const text = (value: unknown): string | null => typeof value === 'string' ? value : null;
const count = (value: unknown): number | null => Array.isArray(value) ? value.length : null;
const scalar = (value: unknown): string => typeof value === 'object' ? JSON.stringify(value) : String(value);
export function previewFactValue(value: PreviewFactRow['value'], unavailable: string, yes: string, no: string): string {
  if (value === null) return unavailable;
  if (typeof value === 'boolean') return value ? yes : no;
  return String(value);
}

/** Project only facts the bound producer actually supplied; absence stays unavailable. */
export function meshPreviewFactRows(binding: EngineWorkspaceAssetBinding | undefined): PreviewFactRow[] {
  const facts = record(binding?.meta);
  const aabb = facts.aabb;
  const size = Array.isArray(aabb) && aabb.length === 6 && aabb.every(value => typeof value === 'number' && Number.isFinite(value))
    ? [0, 1, 2].map(axis => Number((aabb[axis + 3] - aabb[axis]).toPrecision(6))).join(' x ') : null;
  const collision = record(facts.collision);
  return [
    { key: 'triangles', value: number(facts.triangleCount) }, { key: 'vertices', value: number(facts.vertexCount) },
    { key: 'uvChannels', value: number(facts.uvChannelCount) }, { key: 'submeshes', value: count(facts.submeshes) },
    { key: 'materialSlots', value: count(facts.materialSlots) }, { key: 'dimensions', value: size },
    { key: 'declaredLods', value: number(facts.lodCount) }, { key: 'collisionData', value: typeof collision.present === 'boolean' ? collision.present : null },
    { key: 'collisionTriangles', value: number(collision.triangleCount) },
  ];
}

export function texturePreviewFactRows(binding: EngineWorkspaceAssetBinding | undefined): PreviewFactRow[] {
  const facts = record(binding?.meta);
  if (facts.kind === 'texture-generator') return [
    { key: 'outputs', value: Object.keys(record(facts.outputs)).length },
    { key: 'passes', value: number(facts.passCount) },
    { key: 'dataBytes', value: number(facts.dataBytes) },
  ];
  const shape = record(facts.shape);
  const extent = record(shape.extent);
  const mips = record(facts.mips);
  return [
    { key: 'dimensions', value: typeof extent.width === 'number' && typeof extent.height === 'number' ? `${extent.width} x ${extent.height}` : null },
    { key: 'dimension', value: text(shape.viewDimension) },
    ...(number(extent.layers) !== null ? [{ key: 'layers', value: number(extent.layers) }] : []),
    ...(number(extent.depth) !== null ? [{ key: 'depth', value: number(extent.depth) }] : []),
    { key: 'format', value: text(facts.format) }, { key: 'colorSpace', value: text(facts.colorSpace) },
    { key: 'mipPolicy', value: text(mips.kind) },
    ...(mips.kind === 'packed' ? [{ key: 'packedMips', value: number(mips.levelCount) }] : []),
    { key: 'dataBytes', value: number(facts.dataBytes) },
  ];
}

export function materialPreviewFacts(binding: EngineWorkspaceAssetBinding | undefined) {
  const facts = binding?.meta;
  if (!facts || facts.kind !== 'material') return undefined;
  return {
    passCount: number(facts.passCount), parameterCount: number(facts.parameterCount), textureParameterCount: number(facts.textureParameterCount),
    passes: Array.isArray(facts.passes) ? facts.passes.map(value => {
      const pass = record(value);
      return { name: text(pass.name) ?? '', program: text(pass.program), renderState: record(pass.renderState) };
    }) : [],
  };
}

export function materialPassStateRows(pass: NonNullable<ReturnType<typeof materialPreviewFacts>>['passes'][number]): PreviewFactRow[] {
  return [
    { key: 'program', value: pass.program },
    { key: 'blend', value: formatBlendState(pass.renderState.blend) },
    ...['cullMode', 'depthCompare', 'depthWriteEnabled'].map(key => ({ key, value: pass.renderState[key] === undefined ? null : scalar(pass.renderState[key]) })),
  ];
}
