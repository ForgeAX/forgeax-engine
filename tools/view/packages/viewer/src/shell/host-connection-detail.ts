import {
  extractPreparationDiagnostic,
  formatPackSourceDiagnostic,
  isPackDiagnosticError,
  type PreparationDiagnostic,
} from '@forgeax/view-workspace-core/preparation-diagnostic';

export { extractPreparationDiagnostic, formatPackSourceDiagnostic, isPackDiagnosticError };
export type { PreparationDiagnostic };

export function packDiagnosticTitleKey(diagnostic: { readonly code?: string } | null | undefined): 'view.preparation.packGuidCollision' | 'view.preparation.packSyntaxError' {
  return diagnostic?.code === 'pack-guid-collision'
    ? 'view.preparation.packGuidCollision'
    : 'view.preparation.packSyntaxError';
}

/** Keep tooltip copy friendly; raw bootstrap/network errors belong in the console, not the header. */
export function sanitizeHostConnectionDetail(detail?: string): string | undefined {
  const trimmed = detail?.trim();
  if (!trimmed) return undefined;
  if (/unexpected token|<!doctype|not valid json|failed to fetch|\bfetch failed\b|backend offline|networkerror|load failed/i.test(trimmed)) {
    return undefined;
  }
  if (trimmed.length > 120) return `${trimmed.slice(0, 117)}…`;
  return trimmed;
}

/** Abbreviate pnpm store symlinks while keeping the full path in the title tooltip. */
export function formatPreparationSourcePath(source: string): string {
  const normalized = source.replaceAll('\\', '/');
  const pnpmMatch = /(?:^|\/)node_modules\/\.pnpm\/[^/]+\/node_modules\/(.+)$/.exec(normalized);
  if (pnpmMatch?.[1]) return pnpmMatch[1];
  const nodeModulesMatch = /(?:^|\/)node_modules\/(@[^/]+\/[^/]+(?:\/.*)?|[^/]+(?:\/.*)?)$/.exec(normalized);
  if (nodeModulesMatch?.[1]) return nodeModulesMatch[1];
  return source;
}

export function isWorkspaceProjectFailed(
  snapshot: { projectPhase?: string; projectStatus?: { phase?: string; preparation?: { stage?: string } } | null } | null | undefined,
): boolean {
  return snapshot?.projectStatus?.phase === 'failed'
    || snapshot?.projectStatus?.preparation?.stage === 'failed'
    || snapshot?.projectPhase === 'failed';
}

export function normalizeOfflineHostConnection<T extends { phase: string; detail?: string }>(
  connection: T,
  hadConnected: boolean,
): T {
  if (connection.phase !== 'unconfigured') return connection;
  const offlineDetail = /fetch failed|backend offline|unable to reach|network/i.test(connection.detail ?? '');
  if (!hadConnected && !offlineDetail) return connection;
  return { ...connection, phase: 'disconnected' };
}

export function resolveEffectiveHostConnection<T extends { phase: string; detail?: string }>(
  connection: T,
  options: {
    hadConnected: boolean;
    browserOnline: boolean;
    offlineDetail?: string;
  },
): T {
  if (!options.browserOnline) {
    return {
      ...connection,
      phase: 'disconnected',
      detail: options.offlineDetail ?? connection.detail ?? 'Browser network is offline',
    };
  }
  return normalizeOfflineHostConnection(connection, options.hadConnected);
}

export function shouldShowWorkspaceProjectChooser({
  opened,
  requiresProject,
  connectionPhase,
  hydrated,
  bound,
  restoring,
  hasLauncher,
}: {
  opened: boolean;
  requiresProject: boolean;
  connectionPhase: string;
  hydrated: boolean;
  bound: boolean;
  restoring?: boolean;
  hasLauncher: boolean;
}): boolean {
  if (opened) return true;
  if (!requiresProject || restoring) return false;
  if (connectionPhase === 'connected') {
    return hydrated && !bound;
  }
  if ((connectionPhase === 'disconnected' || connectionPhase === 'unconfigured') && hasLauncher) {
    return true;
  }
  return false;
}

export function isSuppressedOfflineTransportError(code?: string, description?: string): boolean {
  const text = `${code ?? ''} ${description ?? ''}`;
  return /host-transport-failure|host-offline|transport[-_ ]?closed|websocket.*closed/i.test(text);
}

export function isNoTransformFocusError(
  operation?: string,
  code?: string,
  description?: string,
  hint?: string,
  detailsText?: string,
): boolean {
  const combined = `${code ?? ''} ${description ?? ''} ${hint ?? ''} ${detailsText ?? ''}`;
  if (/live-focus-invalid-entity/i.test(combined)) return true;
  if (operation === 'entity.focus' && /no\s+transform|missing\s+transform|has\s+no\s+transform/i.test(combined)) {
    return true;
  }
  return false;
}

function normalizeDiagnosticText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Drop exact or substring-duplicate diagnostic sentences inside a single error card. */
export function deduplicateDiagnosticMessages(
  messages: readonly (string | null | undefined)[],
): string[] {
  const cleaned: string[] = [];
  for (const entry of messages) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const normalized = normalizeDiagnosticText(trimmed);
    let duplicate = false;
    for (const existing of cleaned) {
      const existingNorm = normalizeDiagnosticText(existing);
      if (existingNorm === normalized || existingNorm.includes(normalized)) {
        duplicate = true;
        break;
      }
      if (normalized.includes(existingNorm)) {
        // Keep the concise message when the longer string only wraps it with a file location prefix.
        duplicate = true;
        break;
      }
    }
    if (!duplicate) cleaned.push(trimmed);
  }
  return cleaned;
}

export function samePreparationDiagnostic(
  left: PreparationDiagnostic | null | undefined,
  right: PreparationDiagnostic | null | undefined,
): boolean {
  if (!left || !right) return false;
  if (left.code !== right.code) return false;
  if (left.location && right.location && left.location === right.location) return true;
  const leftMsg = normalizeDiagnosticText(left.diagnosticMessage ?? left.message);
  const rightMsg = normalizeDiagnosticText(right.diagnosticMessage ?? right.message);
  return Boolean(leftMsg && rightMsg && (leftMsg === rightMsg || leftMsg.includes(rightMsg) || rightMsg.includes(leftMsg)));
}
