import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { dismissErrorNotice, ErrorNoticeHost, showErrorNotice, updateErrorNotice } from '@forgeax/view-components';
import {
  formatWorkspaceCommandError,
  subscribeWorkspaceCommandErrors,
} from '@forgeax/view-workspace-core/command-error';
import {
  formatDeviceLostReason,
  formatPlayFailureAlert,
  isDeviceLostError,
  isPlayStartupError,
  reportRendererHealth,
} from '@forgeax/view-workspace-core/renderer-health';
import { createWorkspaceStateReader } from '@forgeax/view-workspace-core/workspace-state';
import { VIEW_PAGE_TYPES } from '@forgeax/view-workspace-core/contract';
import { useTranslation } from '../i18n';
import {
  extractPreparationDiagnostic,
  formatPackSourceDiagnostic,
  isNoTransformFocusError,
  isPackDiagnosticError,
  isSuppressedOfflineTransportError,
  packDiagnosticTitleKey,
  samePreparationDiagnostic,
} from './host-connection-detail';
import { useBrowserOnlineStatus, type HostConnection } from './HostConnectionIndicator';
import type { WorkspaceRecoveryClient } from './WorkspaceProjectRecovery';

function noticeKey(formatted: { code?: string; description: string }, operation?: string) {
  return `${operation ?? ''}|${formatted.code ?? ''}|${formatted.description}`;
}

function formatErrorCopyText(
  formatted: {
    code?: string;
    description: string;
    hint?: string;
    detailsText?: string;
  },
  operation?: string,
) {
  const lines: string[] = [];
  if (operation) lines.push(`operation: ${operation}`);
  if (formatted.code) lines.push(`code: ${formatted.code}`);
  lines.push(`description: ${formatted.description}`);
  if (formatted.hint) lines.push(`hint: ${formatted.hint}`);
  if (formatted.detailsText) {
    if (lines.length > 0) lines.push('');
    lines.push(formatted.detailsText);
  }
  return lines.join('\n');
}

function isPlayStartupFailure(
  error: unknown,
  operation: string | undefined,
  formatted: ReturnType<typeof formatWorkspaceCommandError>,
): boolean {
  return (
    operation === 'play.start'
    || operation === 'play.ready'
    || isPlayStartupError(error)
    || isPlayStartupError(`${formatted.code ?? ''} ${formatted.description} ${formatted.hint ?? ''}`)
  );
}

function isScenePageVisible(activePageType: string | undefined): boolean {
  return (
    activePageType === VIEW_PAGE_TYPES.scene
    || (typeof document !== 'undefined' && Boolean(document.querySelector('[data-forgeax-view-dock-page="scene"].is-active')))
  );
}

function shouldSuppressPlayNoticeOnScene(
  error: unknown,
  operation: string | undefined,
  formatted: ReturnType<typeof formatWorkspaceCommandError>,
  activePageType: string | undefined,
): { readonly isPlayError: boolean; readonly suppress: boolean } {
  if (!isPlayStartupFailure(error, operation, formatted)) {
    return { isPlayError: false, suppress: false };
  }
  reportRendererHealth(formatPlayFailureAlert(error, { fallback: formatted.description }));
  return { isPlayError: true, suppress: isScenePageVisible(activePageType) };
}

export function WorkspaceCommandErrorHost({
  hostConnection,
  workspaceClient,
  activePageType,
}: {
  hostConnection?: HostConnection;
  workspaceClient?: WorkspaceRecoveryClient;
  activePageType?: string;
} = {}) {
  const { t } = useTranslation();
  const openKeys = useRef(new Set<string>());
  const transportNoticeIds = useRef(new Set<number>());
  const packNoticeIds = useRef(new Set<number>());
  const playNoticeIds = useRef(new Set<number>());
  const assetOpenNoticeIds = useRef(new Set<number>());
  const activePageTypeRef = useRef(activePageType);
  activePageTypeRef.current = activePageType;
  const noticeLocalizers = useRef(new Map<number, (translate: typeof t) => {
    title: string;
    detailsLabel: string;
    copyLabel: string;
    copiedLabel: string;
    closeLabel: string;
  }>());
  const translateRef = useRef(t);
  translateRef.current = t;
  const reader = useMemo(() => createWorkspaceStateReader(workspaceClient), [workspaceClient]);
  const workspace = useSyncExternalStore(reader.subscribe, reader.getSnapshot, reader.getSnapshot);
  const projectRootRef = useRef<string | undefined>(workspace?.project?.root);
  projectRootRef.current = workspace?.project?.root;
  const activePreparationDiagnostic = extractPreparationDiagnostic(workspace);
  const activePreparationRef = useRef(activePreparationDiagnostic);
  activePreparationRef.current = activePreparationDiagnostic;
  const browserOnline = useBrowserOnlineStatus();
  const hostOffline = !browserOnline || hostConnection?.phase === 'disconnected' || hostConnection?.phase === 'unconfigured';
  const hostOfflineRef = useRef(hostOffline);
  hostOfflineRef.current = hostOffline;
  const prevPlayPhaseRef = useRef<string | undefined>(workspace?.play?.phase);

  useEffect(() => () => reader.dispose(), [reader]);

  useEffect(() => {
    if (transportNoticeIds.current.size === 0) return;
    for (const id of [...transportNoticeIds.current]) {
      dismissErrorNotice(id);
    }
    transportNoticeIds.current.clear();
  }, [hostOffline]);

  useEffect(() => {
    for (const [id, localize] of noticeLocalizers.current) {
      updateErrorNotice(id, localize(t));
    }
  }, [t]);

  const prepStage = workspace?.projectStatus?.preparation?.stage;
  const projectPhase = workspace?.projectStatus?.phase ?? workspace?.projectPhase;
  useEffect(() => {
    if (prepStage !== 'ready' && !(projectPhase === 'running' && prepStage !== 'failed')) return;
    if (packNoticeIds.current.size === 0) return;
    for (const id of [...packNoticeIds.current]) {
      dismissErrorNotice(id);
    }
    packNoticeIds.current.clear();
  }, [prepStage, projectPhase]);

  const playPhase = workspace?.play?.phase;
  useEffect(() => {
    const prevPhase = prevPlayPhaseRef.current;
    prevPlayPhaseRef.current = playPhase;
    const shouldClear =
      playPhase === 'running'
      || playPhase === 'stopped'
      || (prevPhase !== undefined && prevPhase !== 'stopped' && playPhase === undefined)
      || (prevPhase !== 'starting' && playPhase === 'starting');
    if (!shouldClear || playNoticeIds.current.size === 0) return;
    for (const id of [...playNoticeIds.current]) {
      dismissErrorNotice(id);
    }
    playNoticeIds.current.clear();
  }, [playPhase]);

  const openRequestPhase = workspace?.openRequest?.phase;
  const openRequestSequence = workspace?.openRequest?.sequence;
  useEffect(() => {
    if (openRequestPhase === 'failed' || openRequestPhase === 'opening' || openRequestPhase === undefined) return;
    if (assetOpenNoticeIds.current.size === 0) return;
    for (const id of [...assetOpenNoticeIds.current]) {
      dismissErrorNotice(id);
    }
    assetOpenNoticeIds.current.clear();
  }, [openRequestPhase, openRequestSequence]);

  useEffect(() => {
    if (activePageType !== VIEW_PAGE_TYPES.scene || playNoticeIds.current.size === 0) return;
    for (const id of [...playNoticeIds.current]) {
      dismissErrorNotice(id);
    }
    playNoticeIds.current.clear();
  }, [activePageType]);

  useEffect(() => {
    return subscribeWorkspaceCommandErrors((error: unknown, context: { operation?: string } = {}) => {
      const formatted = formatWorkspaceCommandError(error);
      const transportError = isSuppressedOfflineTransportError(formatted.code, formatted.description);
      if (transportError && hostOfflineRef.current) return;
      const operation = typeof context?.operation === 'string' ? context.operation : undefined;

      let playError = false;
      if (isDeviceLostError(error) || isDeviceLostError(`${formatted.code ?? ''} ${formatted.description}`)) {
        reportRendererHealth({
          kind: 'device-lost',
          code: formatted.code ?? 'device-lost',
          reason: formatDeviceLostReason(error, formatted.description),
          details: formatted.detailsText,
        });
      } else {
        const playResult = shouldSuppressPlayNoticeOnScene(
          error,
          operation,
          formatted,
          activePageTypeRef.current,
        );
        playError = playResult.isPlayError;
        if (playResult.suppress) {
          // SceneEmptyViewportOverlay owns the single Play failure presentation on the Scene page.
          return;
        }
      }

      if (
        isNoTransformFocusError(
          operation,
          formatted.code,
          formatted.description,
          formatted.hint,
          formatted.detailsText,
        )
      ) {
        // Transform-less entities cannot be focused; silently ignore without popping a red error notice.
        return;
      }

      const packError = isPackDiagnosticError(operation, formatted.code, formatted.description);
      const packDiagnostic = packError
        ? formatPackSourceDiagnostic(error, projectRootRef.current)
        : null;
      if (
        packDiagnostic?.isPackSource
        && samePreparationDiagnostic(packDiagnostic, activePreparationRef.current)
      ) {
        // Already surfaced cleanly by the workspace preparation card; avoid stacking a duplicate toast.
        return;
      }
      const effectiveDescription = packDiagnostic
        ? [packDiagnostic.location, packDiagnostic.diagnosticMessage ?? packDiagnostic.message]
            .filter(Boolean)
            .join('\n')
        : formatted.description;
      const key = noticeKey(
        { code: packDiagnostic?.code ?? formatted.code, description: effectiveDescription },
        operation,
      );
      if (openKeys.current.has(key)) return;
      openKeys.current.add(key);
      const localize = (translate: typeof t) => ({
        title: packDiagnostic?.isPackSource
          ? translate(packDiagnosticTitleKey(packDiagnostic))
          : operation
            ? translate('view.commandError.titleWithOperation', { operation })
            : translate('view.commandError.title'),
        detailsLabel: translate('view.commandError.details'),
        copyLabel: translate('view.commandError.copy'),
        copiedLabel: translate('view.commandError.copied'),
        closeLabel: translate('view.commandError.close'),
      });
      const localized = localize(translateRef.current);
      const noticeId = showErrorNotice({
        ...localized,
        code: packDiagnostic?.code ?? formatted.code,
        description: effectiveDescription,
        hint: packDiagnostic?.hint ?? formatted.hint,
        details: formatted.detailsText,
        copyText: packDiagnostic?.copyText ?? formatErrorCopyText(formatted, operation),
        persistent: true,
        onDismiss: () => {
          openKeys.current.delete(key);
          for (const bucket of [
            transportNoticeIds.current,
            packNoticeIds.current,
            playNoticeIds.current,
            assetOpenNoticeIds.current,
          ]) {
            bucket.delete(noticeId);
          }
          noticeLocalizers.current.delete(noticeId);
        },
      });
      noticeLocalizers.current.set(noticeId, localize);
      const trackNotice = (active: boolean, bucket: Set<number>) => {
        if (active) bucket.add(noticeId);
      };
      trackNotice(transportError, transportNoticeIds.current);
      trackNotice(packError, packNoticeIds.current);
      trackNotice(playError, playNoticeIds.current);
      trackNotice(operation === 'asset.open', assetOpenNoticeIds.current);
    });
  }, []);

  return <ErrorNoticeHost />;
}
