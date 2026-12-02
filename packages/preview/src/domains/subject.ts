import { type Plugin, registerTools } from '@forgeax/engine-plugin';
import {
  type ArtifactRef,
  defineTool,
  defineToolCapability,
  type JsonValue,
  type SnapshotRef,
  type ToolContribution,
  type ToolDescriptor,
  type ToolSchema,
} from '@forgeax/engine-tool-runtime';
import type { ResourcePreviewFailure } from '../evidence/manifest.js';
import type { PreviewOracle } from '../evidence/oracle.js';
import { isNonemptyString, isRecord, REQUIRED_PREVIEW_EVIDENCE } from '../host.js';
import { canonicalPresentation, createCanonicalPreviewRecipe } from '../kit/canonical.js';
import type { PreviewSubjectKind } from '../kit/presentation.js';

export interface PreviewRenderRuntime {
  readonly rendererReady: boolean;
  readonly worldReady: boolean;
  readonly drawCalls: number;
  readonly nonBlackPixels: number;
  readonly observation?: Readonly<Record<string, string | number | boolean | readonly number[]>>;
  readonly vfx?: {
    readonly dispatches: number;
    readonly indirectDraws: number;
    readonly subjectOutputs: number;
  };
  readonly texture?: { readonly drawCalls: number };
}

export interface PreviewHostMechanisms {
  readonly runId: string;
  readonly snapshot: SnapshotRef;
  readonly projectRoot: string;
  readonly backend: 'webgpu';
  readonly signal: AbortSignal;
  readonly subject?: {
    readonly guid: string;
    readonly asset: Readonly<Record<string, unknown>>;
    readonly digest?: string;
    readonly ownerFacts?: Readonly<Record<string, string | number | boolean>>;
  };
  readonly renderer?: PreviewRenderRuntime;
  readonly artifacts?: readonly ArtifactRef[];
}

export interface PreviewHost {
  readonly withSession: <T>(
    execute: (mechanisms: PreviewHostMechanisms) => Promise<T>,
  ) => Promise<T>;
}

export const previewHostCapability = defineToolCapability<PreviewHost>('preview.host');

export function previewHostPlugin(host: PreviewHost): Plugin {
  return {
    name: 'forgeax-preview-host',
    provide: previewHostCapability.id,
    apply(ctx) {
      ctx.provide(previewHostCapability.id, host);
    },
  };
}

export function bindPreviewHost(plugin: Plugin, host: PreviewHost): Plugin {
  return {
    name: 'forgeax:preview-session',
    apply(ctx) {
      ctx.plugin(previewHostPlugin(host));
      ctx.plugin(plugin);
    },
  };
}

export function createPreviewHost(input: PreviewHostMechanisms): PreviewHost {
  let active = true;
  return {
    async withSession(execute) {
      if (!active || input.signal.aborted) throw new Error('preview-host-session-terminal');
      try {
        return await execute(input);
      } finally {
        active = false;
      }
    },
  };
}

/** Mechanisms sampled once by the existing preview Host session. */
export type ResourcePreviewInput = Pick<
  PreviewHostMechanisms,
  'subject' | 'renderer' | 'runId' | 'artifacts'
>;

export interface ResourceSubject
  extends Pick<NonNullable<PreviewHostMechanisms['subject']>, 'digest' | 'ownerFacts'> {
  readonly guid: string;
  readonly asset: unknown;
}

export function readResourceSubject(
  guid: string,
  input: ResourcePreviewInput,
  kind: PreviewSubjectKind,
) {
  const subject = input.subject;
  if (subject === undefined || subject.guid !== guid)
    return subjectFailure(
      'resource-preview-subject-invalid',
      `the Host to supply the requested ${kind} source facts`,
      {
        phase: 'subject',
        runId: input.runId,
        requestedGuid: guid,
        suppliedGuid: subject?.guid ?? null,
      },
    );
  return { ok: true as const, value: subject };
}

export interface ResourcePreviewArgs {
  readonly guid: string;
  /** Square screenshot edge in device pixels. Defaults to 512 and must be a power of two. */
  readonly size?: number;
}

export const RESOURCE_PREVIEW_DEFAULT_SIZE = 512;
export const RESOURCE_PREVIEW_MIN_SIZE = 64;
export const RESOURCE_PREVIEW_MAX_SIZE = 4096;

export function isResourcePreviewSize(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= RESOURCE_PREVIEW_MIN_SIZE &&
    value <= RESOURCE_PREVIEW_MAX_SIZE &&
    (value & (value - 1)) === 0
  );
}

/** Keep the public result contract concrete at the ToolRuntime boundary. */
function isResourcePreviewResult(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const subject = value.subject;
  if (
    !isRecord(subject) ||
    !isNonemptyString(subject.kind) ||
    !isNonemptyString(subject.guid) ||
    !isNonemptyString(subject.digest)
  )
    return false;
  if (!isRecord(value.presentation) || !isNonemptyString(value.presentation.kind)) return false;
  if (
    !isRecord(value.recipe) ||
    !isNonemptyString(value.recipe.schemaVersion) ||
    !isNonemptyString(value.recipe.recipeDigest)
  )
    return false;
  if (!isRecord(value.oracle) || !isNonemptyString(value.oracle.status)) return false;
  return Array.isArray(value.artifacts);
}

export const resourcePreviewResultSchema: ToolSchema<unknown> = {
  parse(value) {
    return isResourcePreviewResult(value)
      ? { ok: true, value }
      : {
          ok: false,
          error:
            'resource preview result must include subject, presentation, recipe, oracle, and artifacts',
        };
  },
  describe: '{"type":"object","required":["subject","presentation","recipe","oracle","artifacts"]}',
};

export const resourcePreviewArgsSchema: ToolSchema<ResourcePreviewArgs> = {
  parse(value) {
    if (!isRecord(value) || typeof value.guid !== 'string') {
      return { ok: false, error: 'expected { guid: string }' };
    }
    const guid = value.guid;
    if (guid.length === 0) return { ok: false, error: 'guid must not be empty' };
    const size = value.size;
    if (size === undefined) return { ok: true, value: { guid } };
    return isResourcePreviewSize(size)
      ? { ok: true, value: { guid, size } }
      : {
          ok: false,
          error: `size must be a power of two between ${RESOURCE_PREVIEW_MIN_SIZE} and ${RESOURCE_PREVIEW_MAX_SIZE}`,
        };
  },
  describe: `{"type":"object","required":["guid"],"properties":{"guid":{"type":"string"},"size":{"type":"integer","minimum":${RESOURCE_PREVIEW_MIN_SIZE},"maximum":${RESOURCE_PREVIEW_MAX_SIZE},"description":"square power-of-two screenshot edge; defaults to ${RESOURCE_PREVIEW_DEFAULT_SIZE}"}}}`,
};

export function subjectDescriptor(
  kind: PreviewSubjectKind,
): ToolDescriptor<ResourcePreviewArgs, unknown> {
  return {
    id: `asset.${kind}.preview`,
    title: `Preview ${kind}`,
    summary: `Preview one ${kind} asset in the Engine-owned resource host.`,
    realm: 'host',
    argsSchema: resourcePreviewArgsSchema,
    resultSchema: resourcePreviewResultSchema,
    evidence: REQUIRED_PREVIEW_EVIDENCE,
  };
}

export function nativePreviewTool(
  kind: PreviewSubjectKind,
  execute: (args: ResourcePreviewArgs, input: ResourcePreviewInput) => Promise<unknown>,
): ToolContribution<ResourcePreviewArgs, unknown> {
  return defineTool(subjectDescriptor(kind), (args, context) => {
    const host = context.require(previewHostCapability);
    if (!host.ok) return host;
    return host.value.withSession((mechanisms) => execute(args, mechanisms));
  });
}

export interface ResourceSubjectFailure {
  readonly ok: false;
  readonly error: ResourcePreviewFailure;
}

export function subjectKindMismatch(
  input: ResourceSubject,
  expected: string,
): ResourceSubjectFailure {
  const asset = input.asset;
  return subjectFailure('resource-preview-kind-mismatch', expected, {
    phase: 'subject',
    guid: input.guid,
    actualKind: isRecord(asset) && typeof asset.kind === 'string' ? asset.kind : 'unknown',
  });
}

export function invalidSubjectField(
  guid: string,
  field: string,
  expected: string,
): ResourceSubjectFailure {
  return subjectFailure('resource-preview-subject-invalid', expected, {
    phase: 'subject',
    guid,
    field,
  });
}

export const nonEmptyString = (value: unknown): string | undefined =>
  isNonemptyString(value) ? value : undefined;

export function finiteVector(value: unknown, length: number): number[] | undefined {
  return Array.isArray(value) &&
    value.length === length &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
    ? value
    : undefined;
}

export function obsStrings<K extends string>(
  obs: NonNullable<PreviewRenderRuntime['observation']>,
  keys: readonly K[],
): Record<K, string> {
  return Object.fromEntries(keys.map((key) => [key, nonEmptyString(obs[key]) ?? ''])) as Record<
    K,
    string
  >;
}

export function requireReadyRenderer(
  input: ResourcePreviewInput,
  expected = 'shared World and Renderer to be ready',
  requirePixels = true,
):
  | {
      readonly ok: true;
      readonly renderer: PreviewRenderRuntime;
      readonly observation: NonNullable<PreviewRenderRuntime['observation']>;
    }
  | ResourceSubjectFailure {
  const renderer = input.renderer;
  if (
    renderer?.rendererReady !== true ||
    renderer.worldReady !== true ||
    renderer.observation === undefined ||
    (requirePixels && (renderer.drawCalls <= 0 || renderer.nonBlackPixels <= 0))
  ) {
    return subjectFailure('resource-preview-oracle-failed', expected, {
      phase: 'renderer',
      runId: input.runId,
    });
  }
  return { ok: true, renderer, observation: renderer.observation };
}

export function resolveOwnerFacts(
  asset: Record<string, unknown>,
  fallback?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  return isRecord(asset.ownerFacts) ? asset.ownerFacts : fallback;
}

export function finishPreviewResult<
  K extends PreviewSubjectKind,
  TExtra extends Record<string, unknown>,
>(
  kind: K,
  guid: string,
  subjectDigest: string,
  input: ResourcePreviewInput,
  oracle: PreviewOracle,
  mismatchExpected: string,
  extra?: TExtra,
) {
  if (oracle.status !== 'passed') {
    return subjectFailure('resource-preview-oracle-failed', mismatchExpected, {
      phase: 'oracle',
      runId: input.runId,
      ...oracle.detail,
    });
  }
  const artifacts = input.artifacts ?? [];
  return {
    ok: true as const,
    value: {
      subject: { kind, guid, digest: subjectDigest },
      presentation: canonicalPresentation(kind),
      recipe: createCanonicalPreviewRecipe(kind),
      ...extra,
      oracle,
      artifacts,
    },
    artifacts,
  };
}

export function subjectFailure(
  code: ResourceSubjectFailure['error']['code'],
  expected: string,
  detail: Readonly<Record<string, JsonValue>>,
): ResourceSubjectFailure {
  return {
    ok: false,
    error: {
      code,
      expected,
      hint: 'Read the requested source through the Catalog owner and repair its facts before retrying.',
      detail,
    },
  };
}

// Keep emitted preview declarations tied to the declared Engine plugin owner.
// Inferred Cordis types can resolve a different ancestor dependency in consumers.
export interface NativePreviewPlugin extends Plugin.Object {
  name: string;
  inject: string[];
}

export function nativePreviewPlugin(
  kind: PreviewSubjectKind,
  contribution: ToolContribution<ResourcePreviewArgs, unknown>,
): NativePreviewPlugin {
  return {
    name: `forgeax-preview-${kind}`,
    inject: ['toolApi', previewHostCapability.id],
    apply(ctx) {
      ctx.effect(() =>
        registerTools(ctx, [contribution as ToolContribution<unknown, unknown>], { realm: 'host' }),
      );
    },
  };
}
