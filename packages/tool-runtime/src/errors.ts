import type { JsonValue, ToolEvidenceKind, ToolRealm, ToolRuntimeError } from './types.js';

function makeError<C extends ToolRuntimeError['code']>(
  code: C,
  expected: string,
  hint: string,
  detail: Extract<ToolRuntimeError, { code: C }>['detail'],
): Extract<ToolRuntimeError, { code: C }> {
  return { code, expected, hint, detail } as Extract<ToolRuntimeError, { code: C }>;
}

export const invalidArgsError = (message: string, value: JsonValue): ToolRuntimeError =>
  makeError(
    'tool-invalid-args',
    'arguments accepted by the contribution argsSchema',
    'Read the descriptor schema and retry with typed arguments.',
    { message, value },
  );

export const capabilityUnavailableError = (
  capability: string,
  realm: ToolRealm,
): ToolRuntimeError =>
  makeError(
    'tool-capability-unavailable',
    `capability ${capability} in realm ${realm}`,
    'Inspect the capability matrix and select an available realm or path.',
    { capability, realm },
  );

export const snapshotStaleError = (
  expectedDigest: string,
  actualDigest: string,
): ToolRuntimeError =>
  makeError(
    'tool-snapshot-stale',
    'the supplied snapshot to match the current authority',
    'Refresh the authority snapshot and retry the write.',
    { expectedDigest, actualDigest },
  );

export const domainFailureError = (
  code: string,
  expected = 'the producer operation to succeed',
  hint = 'Inspect detail and repair the owning producer before retrying.',
  payload?: JsonValue,
): ToolRuntimeError =>
  makeError('tool-domain-failed', expected, hint, {
    code,
    ...(payload === undefined ? {} : { payload }),
  });

export const artifactIncompleteError = (
  missing: readonly ToolEvidenceKind[],
  runId: string,
): ToolRuntimeError =>
  makeError(
    'tool-artifact-incomplete',
    'the requested evidence artifacts to be produced by their owners',
    'Request only supported evidence and inspect the artifact manifest before retrying.',
    { missing: [...missing], runId },
  );

export const cancellationError = (reason: string): ToolRuntimeError =>
  makeError(
    'tool-run-cancelled',
    'the tool run not to be cancelled',
    'Retry the command after resolving the cancellation source.',
    { reason },
  );

export const timeoutError = (deadlineMs: number): ToolRuntimeError =>
  makeError(
    'tool-run-timeout',
    `the tool run to complete within ${deadlineMs}ms`,
    'Increase the deadline only when the operation is expected to be bounded.',
    { deadlineMs },
  );

export const disconnectedError = (transport: string): ToolRuntimeError =>
  makeError(
    'tool-run-disconnected',
    'the tool transport to remain connected',
    'Reconnect the transport and retry from the last serialized snapshot.',
    { transport },
  );

export const terminalError = (runId: string, outcome: 'succeeded' | 'failed'): ToolRuntimeError =>
  makeError(
    'tool-run-terminal',
    'a non-terminal ToolRun',
    'Use the existing terminal and do not attach another executor.',
    { runId, outcome },
  );

export const cleanupError = (runId: string, message: string): ToolRuntimeError =>
  makeError(
    'tool-cleanup-failed',
    'all ToolRun cleanup callbacks to complete',
    'Inspect the cleanup detail and release the owning resource.',
    { runId, message },
  );

export const artifactManifestError = (
  expected: string,
  hint: string,
  detail: { readonly reason: string; readonly runId?: string },
): Extract<ToolRuntimeError, { code: 'tool-artifact-manifest-invalid' }> =>
  makeError('tool-artifact-manifest-invalid', expected, hint, detail);
