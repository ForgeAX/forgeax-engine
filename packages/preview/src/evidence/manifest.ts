import {
  createPreviewArtifactManifest,
  type JsonValue,
  type PreviewArtifactManifest,
  type PreviewArtifactManifestEntry,
  type PreviewArtifactManifestValidation,
  type PreviewArtifactRole,
  type SnapshotRef,
  type ToolRecoveryAction,
  type ToolRuntimeError,
  validatePreviewArtifactManifest,
} from '@forgeax/engine-tool-runtime';
import { isRecord } from '../host.js';
import type { PreviewPresentation, PreviewSubject } from '../kit/presentation.js';
import type { PreviewOracle } from './oracle.js';

export {
  createPreviewArtifactManifest,
  type PreviewArtifactIdentity,
  type PreviewArtifactKind,
  type PreviewArtifactManifest,
  type PreviewArtifactManifestEntry,
  type PreviewArtifactManifestValidation,
  type PreviewArtifactRole,
  validatePreviewArtifactManifest,
} from '@forgeax/engine-tool-runtime';

export type ResourcePreviewFailureCode =
  | 'resource-preview-kind-mismatch'
  | 'resource-preview-subject-invalid'
  | 'resource-preview-oracle-failed';

export interface ResourcePreviewFailure {
  readonly code: ResourcePreviewFailureCode;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, JsonValue>>;
}

export interface ResourcePreviewRecovery {
  readonly failure: ResourcePreviewFailure;
  readonly suggestedOperation?: string;
  readonly actions: readonly ToolRecoveryAction[];
}

const PREVIEW_KINDS = new Set<unknown>(['material', 'mesh', 'vfx', 'texture']);
const RECOVERY_ACTIONS: Record<ResourcePreviewFailureCode, readonly ToolRecoveryAction[]> = {
  'resource-preview-kind-mismatch': [
    { action: 'repair-owner', hint: 'Repair the asset owner kind facts and reload the GUID.' },
    { action: 'stop', hint: 'Stop when the GUID does not belong to a supported preview kind.' },
  ],
  'resource-preview-subject-invalid': [
    { action: 'repair-owner', hint: 'Repair the owner facts or recook the subject, then retry.' },
    {
      action: 'retry',
      hint: 'Retry the same operation after the producer publishes a new digest.',
    },
    { action: 'stop', hint: 'Stop when the owner cannot produce a valid subject.' },
  ],
  'resource-preview-oracle-failed': [
    { action: 'inspect-evidence', hint: 'Inspect the report and RHI diagnostics before retrying.' },
    { action: 'retry', hint: 'Retry only after the renderer or binding producer is repaired.' },
    { action: 'stop', hint: 'Stop publication when fresh evidence still falsifies the oracle.' },
  ],
};

export function describeResourcePreviewFailure(
  failure: ToolRuntimeError,
): ResourcePreviewRecovery | undefined {
  if (failure.code !== 'tool-domain-failed') return undefined;
  const code = failure.detail.code;
  if (!Object.hasOwn(RECOVERY_ACTIONS, code)) return undefined;
  const failureCode = code as ResourcePreviewFailureCode;
  const detail = isRecord(failure.detail.payload)
    ? (failure.detail.payload as Readonly<Record<string, JsonValue>>)
    : {};
  const operation =
    failureCode === 'resource-preview-kind-mismatch' && PREVIEW_KINDS.has(detail.actualKind)
      ? `${detail.actualKind as string}.preview`
      : undefined;
  return {
    failure: { code: failureCode, expected: failure.expected, hint: failure.hint, detail },
    ...(operation === undefined ? {} : { suggestedOperation: operation }),
    actions: [
      ...(operation === undefined
        ? []
        : [
            {
              action: 'switch-operation' as const,
              operation,
              hint: 'Run the suggested operation for the loaded asset kind.',
            },
          ]),
      ...RECOVERY_ACTIONS[failureCode],
    ],
  };
}

export interface ResourcePreviewReport {
  readonly mediaType: 'application/vnd.forgeax.resource-preview+json';
  readonly schemaVersion: '1.0.0';
  readonly runId: string;
  readonly snapshot: SnapshotRef;
  readonly subject: PreviewSubject;
  readonly presentation: PreviewPresentation;
  readonly oracle: PreviewOracle;
  readonly artifacts: readonly PreviewArtifactManifestEntry[];
}

export function createResourcePreviewReport(
  input: Omit<ResourcePreviewReport, 'mediaType' | 'schemaVersion'>,
): ResourcePreviewReport {
  return {
    mediaType: 'application/vnd.forgeax.resource-preview+json',
    schemaVersion: '1.0.0',
    ...input,
    artifacts: input.artifacts.map((a) => ({ ...a, derivedFrom: [...a.derivedFrom] })),
  };
}

export interface AtomicPreviewPublisher {
  readonly stage: (manifest: PreviewArtifactManifest) => void;
  readonly publish: (
    requiredRoles: readonly PreviewArtifactRole[],
  ) => PreviewArtifactManifestValidation;
  readonly discard: () => void;
  readonly published: () => PreviewArtifactManifest | undefined;
}

/** In-memory atomic boundary shared by Browser, Dawn, and visible carriers. */
export function createAtomicPreviewPublisher(): AtomicPreviewPublisher {
  let staged: PreviewArtifactManifest | undefined;
  let committed: PreviewArtifactManifest | undefined;
  return {
    stage(manifest) {
      staged = createPreviewArtifactManifest(manifest);
    },
    publish(requiredRoles) {
      const target = staged ?? {
        schemaVersion: '2.0.0' as const,
        identity: undefined as never,
        artifacts: [],
      };
      const wasEmpty = staged === undefined;
      staged = undefined;
      const validated = validatePreviewArtifactManifest(target, requiredRoles);
      if (wasEmpty) {
        if (validated.ok) throw new Error('preview publisher rejected an empty stage');
        return validated;
      }
      if (!validated.ok) return validated;
      committed = validated.value;
      return { ok: true, value: committed };
    },
    discard() {
      staged = undefined;
    },
    published: () => committed,
  };
}
