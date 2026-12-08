import {
  type ArtifactRef,
  defineTool,
  type JsonValue,
  type SnapshotRef,
  type ToolCleanupCensus,
  type ToolCleanupReport,
  type ToolContribution,
  type ToolDescriptor,
  type ToolDomainFailure,
  type ToolEvidenceKind,
  type ToolExecutionContext,
  type ToolPreviewContract,
  type ToolSchema,
  type ToolSchemaResult,
  type ToolSubjectRef,
  toolCleanupFailure,
} from '@forgeax/engine-tool-runtime';
import type { CatalogEntry } from '@forgeax/engine-types';

export const THUMBNAIL_PREVIEW = {
  size: 128,
  background: 'transparent',
  textureChannels: [true, true, true, true],
  lighting: 'neutral',
  antialias: 0,
  bloom: 0,
  vfxFrames: 30,
} as const;

export function previewThumbnailInput(
  entries: ReadonlyMap<string, CatalogEntry>,
  guid: string,
): string | undefined {
  const visited = new Set<string>();
  const closure: [string, string, string][] = [];
  const visit = (id: string): boolean => {
    if (visited.has(id)) return true;
    visited.add(id);
    const entry = entries.get(id);
    if (!entry || entry.lifecycle !== 'current') return false;
    const output = entry.publication?.outputs.find((item) => item.guid === id);
    const digest = output?.digest ?? entry.revision?.digest;
    if (!digest) return false;
    closure.push([id, entry.kind, digest]);
    return (output?.refs ?? entry.refs ?? []).every(visit);
  };
  return visit(guid) ? JSON.stringify(closure.sort(([a], [b]) => a.localeCompare(b))) : undefined;
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isNonemptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

export const isSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);

export const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

/** Admit the shared envelope before a domain reads any binding fields. */
export function parsePreviewRequest(
  value: unknown,
  kind: string,
): ToolSchemaResult<
  Record<string, unknown> & {
    readonly subject: ToolSubjectRef;
    readonly snapshot: SnapshotRef;
    readonly binding: Record<string, unknown>;
  }
> {
  if (!isRecord(value)) return { ok: false, error: `expected a ${kind} preview request object` };
  const { subject, snapshot, binding } = value;
  if (!isRecord(subject) || subject.kind !== kind || typeof subject.guid !== 'string')
    return { ok: false, error: `expected a ${kind} subject` };
  if (
    !isRecord(snapshot) ||
    !isSafeInteger(snapshot.revision) ||
    typeof snapshot.digest !== 'string'
  )
    return { ok: false, error: 'expected a revisioned snapshot' };
  if (!isRecord(binding) || binding.guid !== subject.guid)
    return { ok: false, error: `expected a bound ${kind} binding` };
  return {
    ok: true,
    value: {
      ...value,
      subject: { kind, guid: subject.guid },
      snapshot: { revision: snapshot.revision, digest: snapshot.digest },
      binding,
    },
  };
}
export function previewArgsSchema<TRequest>(
  kind: string,
  bindingFields: readonly string[],
  parseBody: (
    request: Record<string, unknown> & {
      readonly subject: ToolSubjectRef;
      readonly snapshot: SnapshotRef;
      readonly binding: Record<string, unknown>;
    },
  ) => ToolSchemaResult<TRequest>,
  extraProps?: Record<string, readonly string[]>,
): ToolSchema<TRequest> {
  const extraKeys = extraProps ? Object.keys(extraProps) : [];
  return {
    parse(value) {
      const envelope = parsePreviewRequest(value, kind);
      return envelope.ok ? parseBody(envelope.value) : envelope;
    },
    describe: JSON.stringify({
      type: 'object',
      required: ['subject', 'snapshot', 'binding', ...extraKeys],
      properties: {
        subject: {
          type: 'object',
          required: ['kind', 'guid'],
          properties: { kind: { const: kind }, guid: { type: 'string' } },
        },
        snapshot: { type: 'object', required: ['revision', 'digest'] },
        binding: { type: 'object', required: bindingFields },
        ...Object.fromEntries(
          extraKeys.map((k) => [k, { type: 'object', required: extraProps?.[k] }]),
        ),
      },
    }),
  };
}

export interface PreviewHostRequest {
  readonly subject: ToolSubjectRef;
  readonly snapshot: SnapshotRef;
}

export interface PreviewAssetBinding {
  readonly guid: string;
  readonly bytes: number;
}

export interface PreviewFrameInput {
  readonly frame: number;
  readonly deltaSeconds: number;
}

export interface PreviewCapture {
  readonly digest: string;
  readonly bytes: number;
}

/**
 * The only resource surface exposed to a preview contribution. The adapter owns
 * the actual Engine resources; callers receive POD bindings and bounded actions.
 */
export interface PreviewHostSession {
  readonly subject: ToolSubjectRef;
  readonly snapshot: SnapshotRef;
  readonly loadAsset: (guid: string) => Promise<PreviewAssetBinding>;
  readonly frame: (input: PreviewFrameInput) => Promise<void>;
  readonly capture: () => Promise<PreviewCapture & { readonly artifact?: ArtifactRef }>;
  readonly census: () => ToolCleanupCensus;
  readonly dispose: () => Promise<void>;
}

export interface PreviewHostAdapter {
  readonly open: (request: PreviewHostRequest) => PreviewHostSession | Promise<PreviewHostSession>;
}

export interface PreviewDomainValue<TReport = unknown> {
  readonly subject: ToolSubjectRef;
  readonly snapshot: SnapshotRef;
  readonly report: TReport;
  readonly artifacts: readonly ArtifactRef[];
}

export type PreviewDomainResult<TReport = unknown> =
  | { readonly ok: true; readonly value: PreviewDomainValue<TReport> }
  | { readonly ok: false; readonly error: ToolDomainFailure };

export type PreviewDomainRunner<TRequest, TReport = unknown> = (
  request: TRequest,
  context: ToolExecutionContext,
) => Promise<PreviewDomainResult<TReport>>;

export const REQUIRED_PREVIEW_EVIDENCE: readonly ToolEvidenceKind[] = [
  'rhi-tape',
  'png',
  'profile-capture',
];

/** Engine-realm previews publish the same request identity and evidence envelope. */
export function enginePreviewDescriptor<T>(
  domain: string,
  title: string,
  kind: string,
  summary: string,
  argsSchema: ToolSchema<T>,
) {
  const resultSchema: ToolSchema<unknown> = {
    parse: (value) => ({ ok: true, value }),
    describe: '{"type":"object","required":["subject","snapshot","report","artifacts"]}',
  };
  return {
    id: `asset.${domain}.preview`,
    title,
    summary,
    realm: 'engine' as const,
    argsSchema,
    resultSchema,
    evidence: REQUIRED_PREVIEW_EVIDENCE,
    preview: {
      realm: 'engine' as const,
      subject: { kind, guid: '<request>' },
      snapshot: { revision: 0, digest: '<request>' },
      requiredEvidence: REQUIRED_PREVIEW_EVIDENCE,
    } satisfies ToolPreviewContract,
  };
}

export function domainFailure(
  code: string,
  expected: string,
  hint: string,
  detail: Record<string, JsonValue>,
): { readonly ok: false; readonly error: ToolDomainFailure } {
  return { ok: false, error: { code, expected, hint, detail } };
}

/**
 * The default contribution is deliberately fail-closed. A real Project GUID
 * loader must install a PreviewHost/Browser/Dawn runner; a data-only request
 * must never manufacture PNG, RHI, or profile references from its arguments.
 */
export function previewRuntimeUnavailable(
  subject: ToolSubjectRef,
  snapshot: SnapshotRef,
  domain: string,
): { readonly ok: false; readonly error: ToolDomainFailure } {
  return domainFailure(
    'preview-runtime-unavailable',
    'a Project GUID cold-load and an active PreviewHost/Browser/Dawn runner',
    'Install the Project preview provider and retry; no synthetic artifact is published.',
    {
      domain,
      subjectKind: subject.kind,
      subjectGuid: subject.guid,
      snapshotRevision: snapshot.revision,
      snapshotDigest: snapshot.digest,
      requiredEvidence: REQUIRED_PREVIEW_EVIDENCE as unknown as JsonValue,
    },
  );
}

export function validateDomainValue<TReport>(
  value: PreviewDomainValue<TReport>,
  request: PreviewHostRequest,
): PreviewDomainResult<TReport> {
  if (
    value.subject.kind !== request.subject.kind ||
    value.subject.guid !== request.subject.guid ||
    value.snapshot.revision !== request.snapshot.revision ||
    value.snapshot.digest !== request.snapshot.digest
  ) {
    return domainFailure(
      'preview-subject-identity-mismatch',
      'the terminal subject and snapshot to match the request',
      'Repair the domain producer so evidence remains bound to the requested subject.',
      {
        requestGuid: request.subject.guid,
        resultGuid: value.subject.guid,
        requestSnapshot: request.snapshot.digest,
        resultSnapshot: value.snapshot.digest,
      },
    );
  }
  const kinds = new Set(value.artifacts.map((artifact) => artifact.kind));
  const missing = REQUIRED_PREVIEW_EVIDENCE.filter((kind) => !kinds.has(kind));
  if (missing.length > 0) {
    return domainFailure(
      'preview-evidence-incomplete',
      'one subject-bound artifact for each required evidence kind',
      'Repair the RHI, PNG, and profile producers before retrying.',
      { missing: missing as unknown as JsonValue },
    );
  }
  return { ok: true, value };
}

export function createPreviewContribution<TRequest extends PreviewHostRequest, TReport>(
  domain: string,
  descriptor: ToolDescriptor<TRequest, unknown>,
  runner: PreviewDomainRunner<TRequest, TReport> | undefined,
  falsified: (
    request: TRequest,
    report: TReport,
  ) =>
    | {
        readonly expected: string;
        readonly hint: string;
        readonly detail: Record<string, JsonValue>;
      }
    | undefined,
): ToolContribution<TRequest, unknown> {
  const execute: PreviewDomainRunner<TRequest, TReport> =
    runner ??
    (async (request) => previewRuntimeUnavailable(request.subject, request.snapshot, domain));
  return defineTool(descriptor, async (request, context) => {
    const result = await execute(request, context);
    if (!result.ok) return result;
    const failure = falsified(request, result.value.report);
    if (failure !== undefined) {
      return domainFailure(
        'preview-subject-falsified',
        failure.expected,
        failure.hint,
        failure.detail,
      );
    }
    return validateDomainValue(result.value, request);
  });
}

export class PreviewCleanupError extends Error {
  readonly code = 'preview-cleanup-live-resources';
  readonly census: ToolCleanupCensus;

  constructor(census: ToolCleanupCensus, failures: readonly string[] = []) {
    super(
      failures.length === 0
        ? 'preview session left live resources after disposal'
        : `preview session cleanup failed: ${failures.join('; ')}`,
    );
    this.name = 'PreviewCleanupError';
    this.census = census;
  }
}

/** Open, use and dispose one adapter-owned resource lease. */
export async function withPreviewSession<TResult>(
  adapter: PreviewHostAdapter,
  request: PreviewHostRequest,
  run: (session: PreviewHostSession) => TResult | Promise<TResult>,
): Promise<{ readonly value: TResult; readonly cleanup: ToolCleanupReport }> {
  const session = await adapter.open(request);
  let result: TResult;
  try {
    result = await run(session);
  } finally {
    await session.dispose();
  }
  const cleanup: ToolCleanupReport = { census: session.census(), failures: [] };
  if (toolCleanupFailure(cleanup) !== undefined) {
    throw new PreviewCleanupError(cleanup.census, cleanup.failures);
  }
  return { value: result, cleanup };
}
