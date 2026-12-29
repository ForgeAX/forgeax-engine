import type { ReplayReadbackResult, RhiDebugError } from '@forgeax/engine-rhi-debug';
import { EmptyState, SearchField } from '@forgeax/view-components';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { bufferRange, formatBufferHex, formatBufferTyped } from '../buffer-view';
import { useViewerTranslation } from '../i18n';
import { useSelection } from '../selection-context';
import { resourceInspectorAnchor, resourceRowAnchor } from '../selectors';
import { useReadResource, useViewModel } from '../viewer-context';

function scrollResourceRowIntoContainer(
  container: HTMLDivElement | null,
  list: HTMLDivElement | null,
  resourceId: string,
): boolean {
  if (!container || !list) return false;
  const rows = list.querySelectorAll<HTMLElement>(`[${resourceRowAnchor()}]`);
  const targetRow = Array.from(rows).find(
    (row) => row.getAttribute(resourceRowAnchor()) === resourceId,
  );
  if (!targetRow) return false;
  if (container.clientHeight > 0 && targetRow.offsetHeight > 0) {
    const containerRect = container.getBoundingClientRect();
    const rowRect = targetRow.getBoundingClientRect();
    const rowTopInScroll = container.scrollTop + (rowRect.top - containerRect.top);
    container.scrollTop = Math.max(
      0,
      Math.round(rowTopInScroll - (container.clientHeight - targetRow.offsetHeight) / 2),
    );
    return true;
  }
  if (typeof targetRow.scrollIntoView === 'function')
    targetRow.scrollIntoView({ block: 'nearest' });
  return false;
}

function useScrollSelectedResource({
  listContainerRef,
  listRef,
  selectedResourceId,
  selectedVisible,
  resourceFocusNonce,
}: {
  readonly listContainerRef: React.RefObject<HTMLDivElement | null>;
  readonly listRef: React.RefObject<HTMLDivElement | null>;
  readonly selectedResourceId: string | null;
  readonly selectedVisible: boolean;
  readonly resourceFocusNonce: number;
}) {
  const pendingScrollIdRef = useRef<string | null>(null);
  const tryScroll = useCallback(
    (id: string) => scrollResourceRowIntoContainer(listContainerRef.current, listRef.current, id),
    [listContainerRef, listRef],
  );
  useEffect(() => {
    if (selectedResourceId === null || !selectedVisible) {
      pendingScrollIdRef.current = null;
      return;
    }
    pendingScrollIdRef.current = selectedResourceId;
    if (resourceFocusNonce >= 0 && tryScroll(selectedResourceId)) {
      pendingScrollIdRef.current = null;
      return;
    }
    const flushPending = () => {
      if (pendingScrollIdRef.current && tryScroll(pendingScrollIdRef.current)) {
        pendingScrollIdRef.current = null;
      }
    };
    const frameId =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(flushPending) : undefined;
    const container = listContainerRef.current;
    const observer =
      container && typeof ResizeObserver === 'function'
        ? new ResizeObserver(flushPending)
        : undefined;
    if (container) observer?.observe(container);
    return () => {
      if (frameId !== undefined && typeof cancelAnimationFrame === 'function')
        cancelAnimationFrame(frameId);
      observer?.disconnect();
    };
  }, [listContainerRef, resourceFocusNonce, selectedResourceId, selectedVisible, tryScroll]);
}

export function ResourceInspector(_props?: { readonly className?: string }) {
  const t = useViewerTranslation();
  const model = useViewModel();
  const readResource = useReadResource();
  const { selectedWorkIndex, selectedResourceId, resourceFocusNonce, selectResource, selectWork } =
    useSelection();
  const [filter, setFilter] = useState('');
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const [readback, setReadback] = useState<ReplayReadbackResult | null>(null);
  const [readbackError, setReadbackError] = useState<RhiDebugError | null>(null);
  const resources = useMemo(() => {
    const all = model?.resources ?? [];
    const needle = filter.trim().toLowerCase();
    return needle.length === 0
      ? all
      : all.filter((resource) => resource.resourceId.toLowerCase().includes(needle));
  }, [filter, model]);
  const listContainerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const selectedResource =
    selectedResourceId === null
      ? undefined
      : model?.resources.find((resource) => resource.resourceId === selectedResourceId);
  const focusedResource =
    selectedResource ??
    (selectedWorkIndex >= 0
      ? resources.find((resource) =>
          resource.consumers.some((consumer) => consumer.workIndex === selectedWorkIndex),
        )
      : undefined);

  // When jumping from Pipeline State, clear a stale filter if it hides the target resource.
  useEffect(() => {
    if (resourceFocusNonce === 0 || selectedResourceId === null) return;
    const needle = filterRef.current.trim().toLowerCase();
    if (needle.length > 0 && !selectedResourceId.toLowerCase().includes(needle)) {
      setFilter('');
    }
  }, [resourceFocusNonce, selectedResourceId]);

  const selectedVisible =
    selectedResourceId !== null &&
    resources.some((resource) => resource.resourceId === selectedResourceId);

  useScrollSelectedResource({
    listContainerRef,
    listRef,
    selectedResourceId,
    selectedVisible,
    resourceFocusNonce,
  });

  const readsBytes = selectedResource?.kind === 'buffer';
  const selected = selectedWorkIndex >= 0 || selectedResourceId !== null;

  const inspectResource = (resourceId: string) => {
    const resource = model
      ? model.resources.find((item) => item.resourceId === resourceId)
      : undefined;
    const consumer = resource?.consumers.find((item) => item.workIndex !== null);
    if (consumer?.workIndex !== null && consumer?.workIndex !== undefined)
      selectWork(consumer.workIndex, consumer.eventIndex, resource?.createEventIndex ?? -1);
    selectResource(resourceId);
  };

  useEffect(() => {
    setReadback(null);
    setReadbackError(null);
    if (selectedResourceId === null || readResource === null || !readsBytes) return;
    const request = new AbortController();
    void readResource(selectedResourceId, undefined, request.signal).then((result) => {
      if (request.signal.aborted) return;
      if (result.ok) setReadback(result.value);
      else setReadbackError(result.error);
    });
    return () => request.abort();
  }, [readResource, readsBytes, selectedResourceId]);

  return (
    <section
      className="forgeax-panel flex flex-col overflow-hidden"
      {...{ [resourceInspectorAnchor()]: selected ? 'selected' : 'empty' }}
    >
      <div className="forgeax-panel-toolbar gap-fx-8">
        <SearchField
          clearLabel={t('clearSearch')}
          className="flex-1"
          label={t('filterResources')}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onClear={() => setFilter('')}
          placeholder="texture:, buffer:, pipeline:..."
        />
        <span className="shrink-0 text-caption text-muted-foreground">
          {t('shown', { count: resources.length })}
        </span>
      </div>
      <div ref={listContainerRef} className="flex-1 min-h-0 overflow-auto p-fx-12">
        <div ref={listRef} className="flex flex-col space-y-fx-4 pr-fx-4">
          {resources.length === 0 ? (
            <EmptyState
              title={t(filter ? 'noMatching' : 'noResources')}
              description={filter ? t('tryResource') : ''}
            />
          ) : (
            resources.map((resource) => {
              const isSelected = selectedResourceId === resource.resourceId;
              return (
                <button
                  type="button"
                  key={resource.resourceId}
                  className={
                    isSelected
                      ? 'forgeax-resource-row--selected w-full rounded px-fx-8 py-fx-6 text-left text-compact text-foreground'
                      : 'w-full rounded px-fx-8 py-fx-6 text-left text-compact transition-colors hover:bg-muted'
                  }
                  onClick={() => inspectResource(resource.resourceId)}
                  {...{
                    [resourceRowAnchor()]: resource.resourceId,
                    ...(isSelected ? { 'data-forgeax-selected': 'true' } : {}),
                  }}
                >
                  <span className="font-mono">{resource.resourceId}</span>
                  <span className="ml-fx-8 text-muted-foreground">{resource.kind}</span>
                </button>
              );
            })
          )}
        </div>
      </div>
      {(selected || focusedResource !== undefined) && (
        <ResourceDetailsPane
          selected={selected}
          selectedWorkIndex={selectedWorkIndex}
          selectedResourceId={selectedResourceId}
          focusedResource={focusedResource}
          readsBytes={readsBytes}
          readback={readback}
          readbackError={readbackError}
        />
      )}
    </section>
  );
}

function ResourceDetailsPane({
  selected,
  selectedWorkIndex,
  selectedResourceId,
  focusedResource,
  readsBytes,
  readback,
  readbackError,
}: {
  readonly selected: boolean;
  readonly selectedWorkIndex: number;
  readonly selectedResourceId: string | null;
  readonly focusedResource:
    | {
        readonly resourceId: string;
        readonly kind: string;
        readonly descriptor: unknown;
        readonly lifecycle: { readonly state: string };
        readonly consumers: readonly {
          readonly eventIndex: number;
          readonly workIndex: number | null;
          readonly access: string;
        }[];
      }
    | undefined;
  readonly readsBytes: boolean;
  readonly readback: ReplayReadbackResult | null;
  readonly readbackError: RhiDebugError | null;
}) {
  const t = useViewerTranslation();
  return (
    <div
      className="forgeax-resource-details-pane shrink-0 overflow-auto border-t border-border p-fx-12 text-compact"
      data-forgeax-resource-details={focusedResource?.resourceId ?? ''}
    >
      {selected && (
        <p className="pb-fx-8 text-caption text-muted-foreground">
          {t('linkedWork', { index: selectedWorkIndex })}
        </p>
      )}
      {focusedResource !== undefined && (
        <div className="space-y-fx-4">
          <div className="flex items-center justify-between gap-fx-8">
            <span className="text-caption font-medium text-foreground">
              {t('resourceFacts')} · <span className="font-mono">{focusedResource.resourceId}</span>
            </span>
            <span className="text-caption text-muted-foreground">{focusedResource.kind}</span>
          </div>
          <pre className="forgeax-code-block">
            {JSON.stringify(focusedResource.descriptor, null, 2)}
          </pre>
          <div>{t('lifecycle', { state: focusedResource.lifecycle.state })}</div>
          <div>{t('consumers', { count: focusedResource.consumers.length })}</div>
          {focusedResource.consumers.map((consumer) => (
            <div key={`${consumer.eventIndex}:${consumer.access}`} className="font-mono">
              eventIndex {consumer.eventIndex} workIndex {consumer.workIndex ?? 'none'}{' '}
              {consumer.access}
            </div>
          ))}
        </div>
      )}
      {readsBytes && selectedResourceId !== null && readback !== null && (
        <div className="mt-fx-12 border-t border-border pt-fx-12 text-compact">
          <div className="text-success">{t('readback', { id: selectedResourceId })}</div>
          {readback.kind === 'texture' ? (
            <div className="font-mono">
              {readback.format ?? 'texture'} {readback.width ?? 0}x{readback.height ?? 0}
              <div data-forgeax-resource-provenance>
                {readback.provenance.resourceId} {JSON.stringify(readback.provenance.subresource)}
              </div>
            </div>
          ) : (
            <BufferResult result={readback} />
          )}
        </div>
      )}
      {readsBytes && selectedResourceId !== null && readbackError !== null && (
        <div className="mt-fx-12 border-t border-border pt-fx-12 text-compact text-danger">
          <div data-forgeax-buffer-status={readbackError.code}>{readbackError.code}</div>
          <div>{readbackError.code}</div>
          <div>{readbackError.hint}</div>
        </div>
      )}
      {readsBytes && selectedResourceId !== null && readback === null && readbackError === null && (
        <div
          className="mt-fx-12 text-caption text-muted-foreground"
          data-forgeax-buffer-status="pending"
        >
          {t('readbackPending')}
        </div>
      )}
    </div>
  );
}

function BufferResult({ result }: { readonly result: ReplayReadbackResult }) {
  const range = bufferRange(result);
  return (
    <div className="space-y-fx-4 font-mono" data-forgeax-buffer-status="ok">
      <div>offset {range.offset}</div>
      <div>size {range.size}</div>
      <div>hex {formatBufferHex(result.bytes)}</div>
      <div>{formatBufferTyped(result.bytes)}</div>
    </div>
  );
}
