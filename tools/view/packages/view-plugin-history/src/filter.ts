import type { OperationHistorySummary } from '@forgeax/engine/devkit';
import { VIEW_WORKSPACE_OPERATION_EFFECTS } from '@forgeax/view-workspace-core/contract';

const WORKSPACE_QUERY_OPERATIONS = new Set<string>(
  Object.entries(VIEW_WORKSPACE_OPERATION_EFFECTS)
    .filter(([, effect]) => effect === 'query')
    .map(([operation]) => operation),
);

const READ_ONLY_EXACT = new Set<string>([
  'backend.status',
  'view.status',
  'view.display.status',
  'engine.run.status',
  'engine.run.find',
  'engine.run.camera.get',
  'engine.history.list',
  'engine.history.get',
  'engine.history.artifact.read',
  'engine.asset.list',
  'engine.asset.inspect',
  'engine.project.status',
  'engine.project.engine.status',
  'project.engine.status',
  'project.status',
  'capabilities',
]);

function stripOperationPrefix(operation: string): string {
  return operation
    .trim()
    .replace(/^view\.workspace\./, '')
    .replace(/^view\./, '')
    .replace(/^engine\./, '');
}

/** Identify high-frequency read-only polling/query operations that crowd out mutations and artifacts. */
export function isReadOnlyHistoryOperation(operation: string | null | undefined): boolean {
  if (typeof operation !== 'string') return false;
  const trimmed = operation.trim();
  if (!trimmed) return false;
  if (READ_ONLY_EXACT.has(trimmed)) return true;
  const stripped = stripOperationPrefix(trimmed);
  if (WORKSPACE_QUERY_OPERATIONS.has(stripped)) return true;
  if (/(?:^|\.)(?:get|list|status|find|browse|thumbnails|capabilities|tree\.get|artifact\.read)$/.test(trimmed)) {
    return true;
  }
  return false;
}

export function historyEntryHasArtifacts(
  entry: { readonly artifactCount?: number; readonly artifacts?: readonly unknown[] },
): boolean {
  if (typeof entry.artifactCount === 'number' && entry.artifactCount > 0) return true;
  return Array.isArray(entry.artifacts) && entry.artifacts.length > 0;
}

export function filterHistoryEntries<
  T extends Pick<OperationHistorySummary, 'operation' | 'state'> & {
    readonly artifactCount?: number;
    readonly artifacts?: readonly unknown[];
  },
>(entries: readonly T[], { hideReadOnly }: { hideReadOnly: boolean }): T[] {
  if (!hideReadOnly) return [...entries];
  return entries.filter(
    (entry) =>
      !isReadOnlyHistoryOperation(entry.operation)
      || historyEntryHasArtifacts(entry)
      || entry.state === 'failed',
  );
}
