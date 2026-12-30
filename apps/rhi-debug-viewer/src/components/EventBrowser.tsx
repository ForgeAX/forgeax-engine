import { EmptyState, Switch } from '@forgeax/view-components';
import { ChevronDown, ChevronRight, List, Play } from 'lucide-react';
import { useMemo, useState } from 'react';
import { type Translate, useViewerTranslation } from '../i18n';
import { useSelection } from '../selection-context';
import {
  commandRowAnchor,
  eventBrowserAnchor,
  isolatePassesAnchor,
  passAnchor,
  passFilterAnchor,
  selectedAnchor,
  sortGpuAnchor,
  tbdrOverlapAnchor,
} from '../selectors';
import { hasTbdrPassOverlap, useViewerContext, useViewModel } from '../viewer-context';
import type { FramePass, ViewerModel } from '../viewer-model';

function extractLabel(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const direct = record.label;
  if (typeof direct === 'string' && direct.trim().length > 0) return direct.trim();
  const desc = record.desc;
  if (desc && typeof desc === 'object' && !Array.isArray(desc)) {
    const descLabel = (desc as Record<string, unknown>).label;
    if (typeof descLabel === 'string' && descLabel.trim().length > 0) return descLabel.trim();
  }
  return null;
}

/** Extract the producer-supplied semantic pass label from beginRenderPass/beginComputePass. */
export function passSemanticLabel(
  pass: FramePass,
  commands: ViewerModel['commands'],
  events?: ViewerModel['events'],
): string | null {
  const firstCommandIndex = pass.commandIndices[0];
  if (firstCommandIndex !== undefined) {
    const label = extractLabel(commands[firstCommandIndex]?.params);
    if (label !== null) return label;
  }
  const beginCommand = commands.find(
    (command) =>
      command.passIndex === pass.passIndex &&
      (command.kind === 'beginRenderPass' || command.kind === 'beginComputePass'),
  );
  const fromCommand = extractLabel(beginCommand?.params);
  if (fromCommand !== null) return fromCommand;
  const beginEvent = events?.[pass.beginEventIndex];
  if (
    beginEvent &&
    (beginEvent.kind === 'beginRenderPass' || beginEvent.kind === 'beginComputePass')
  ) {
    const fromEvent = extractLabel(beginEvent);
    if (fromEvent !== null) return fromEvent;
  }
  return null;
}

export function formatPassGpuDuration(ns: number): string {
  if (ns >= 1_000_000) return `${(ns / 1_000_000).toFixed(2)} ms`;
  if (ns >= 1_000) return `${(ns / 1_000).toFixed(1)} us`;
  return `${Math.round(ns)} ns`;
}

function resolveTimingMetrics(
  gpuTiming: NonNullable<ReturnType<typeof useViewerContext>>['gpuTiming'],
) {
  const benchmark = gpuTiming?.benchmark ?? null;
  const unionNs = benchmark?.base.frame.union.p50 ?? gpuTiming?.timing?.totalGpuNanoseconds ?? null;
  const sumNs = benchmark?.base.frame.sum.p50 ?? null;
  const envelopeNs = benchmark?.base.frame.envelope.p50 ?? null;
  const isIsolated = gpuTiming?.isolate === true || benchmark?.isolate === true;
  const hasOverlap =
    !isIsolated && sumNs !== null && unionNs !== null && hasTbdrPassOverlap(sumNs, unionNs);
  return { benchmark, unionNs, sumNs, envelopeNs, isIsolated, hasOverlap };
}

function ReadyTimingSummary({
  metrics,
  isolatePasses,
  measureGpuTiming,
  t,
}: {
  readonly metrics: ReturnType<typeof resolveTimingMetrics>;
  readonly isolatePasses: boolean;
  readonly measureGpuTiming: ((options?: { readonly isolate?: boolean }) => void) | undefined;
  readonly t: Translate;
}) {
  const { benchmark, unionNs, sumNs, envelopeNs, isIsolated, hasOverlap } = metrics;
  if (unionNs === null) return null;
  return (
    <span
      className="flex flex-wrap items-center gap-x-fx-6 gap-y-fx-2 font-mono min-w-0"
      data-forgeax-frame-gpu-timing="ready"
    >
      <span className="whitespace-nowrap text-foreground">
        {benchmark !== null
          ? t('gpuTimingFrameUnion', { duration: formatPassGpuDuration(unionNs) })
          : t('gpuTimingFrameTotal', { duration: formatPassGpuDuration(unionNs) })}
      </span>
      {sumNs !== null && envelopeNs !== null && (
        <span className="whitespace-nowrap text-muted-foreground">
          {t('gpuTimingSumEnvelope', {
            sum: formatPassGpuDuration(sumNs),
            envelope: formatPassGpuDuration(envelopeNs),
          })}
        </span>
      )}
      {isIsolated && (
        <span className="rounded border border-border px-fx-4 text-foreground whitespace-nowrap">
          {t('gpuTimingIsolatedBadge')}
        </span>
      )}
      {hasOverlap && (
        <span
          className="rounded border border-border bg-muted/60 px-fx-6 py-fx-2 text-warning whitespace-normal leading-snug"
          title={t('tbdrOverlapWarning')}
          {...{ [tbdrOverlapAnchor()]: 'true' }}
        >
          {t('tbdrOverlapWarning')}
        </span>
      )}
      {measureGpuTiming !== undefined && (
        <button
          type="button"
          className="forgeax-inline-action whitespace-nowrap shrink-0"
          onClick={() => measureGpuTiming({ isolate: isolatePasses })}
        >
          {t('reMeasureGpuTiming')}
        </button>
      )}
    </span>
  );
}

function TimingSummaryContent({
  gpuTiming,
  isolatePasses,
  measureGpuTiming,
  t,
}: {
  readonly gpuTiming: NonNullable<ReturnType<typeof useViewerContext>>['gpuTiming'];
  readonly isolatePasses: boolean;
  readonly measureGpuTiming: ((options?: { readonly isolate?: boolean }) => void) | undefined;
  readonly t: Translate;
}) {
  const metrics = resolveTimingMetrics(gpuTiming);
  if (gpuTiming?.status === 'ready' && metrics.unionNs !== null) {
    return (
      <ReadyTimingSummary
        metrics={metrics}
        isolatePasses={isolatePasses}
        measureGpuTiming={measureGpuTiming}
        t={t}
      />
    );
  }
  if (gpuTiming?.status === 'measuring') {
    return <span className="whitespace-nowrap">{t('measuringGpuTiming')}</span>;
  }
  if (gpuTiming?.status === 'error') {
    return (
      <span className="flex items-center gap-fx-6" data-forgeax-frame-gpu-timing="error">
        <span className="text-danger truncate" title={gpuTiming.error ?? undefined}>
          {t('gpuTimingErrorShort')}
        </span>
        {measureGpuTiming !== undefined && (
          <button
            type="button"
            className="forgeax-inline-action whitespace-nowrap shrink-0"
            onClick={() => measureGpuTiming({ isolate: isolatePasses })}
          >
            {t('retry')}
          </button>
        )}
      </span>
    );
  }
  if (measureGpuTiming === undefined) return null;
  return (
    <button
      type="button"
      className="forgeax-inline-action whitespace-nowrap shrink-0"
      onClick={() => measureGpuTiming({ isolate: isolatePasses })}
    >
      {t('measureGpuTiming')}
    </button>
  );
}

function TimingSummaryBar({
  gpuTiming,
  isolatePasses,
  setIsolatePasses,
  measureGpuTiming,
  t,
}: {
  readonly gpuTiming: NonNullable<ReturnType<typeof useViewerContext>>['gpuTiming'];
  readonly isolatePasses: boolean;
  readonly setIsolatePasses: ((isolate: boolean) => void) | undefined;
  readonly measureGpuTiming: ((options?: { readonly isolate?: boolean }) => void) | undefined;
  readonly t: Translate;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-fx-8 gap-y-fx-4 text-caption text-muted-foreground min-w-0">
      <TimingSummaryContent
        gpuTiming={gpuTiming}
        isolatePasses={isolatePasses}
        measureGpuTiming={measureGpuTiming}
        t={t}
      />
      {measureGpuTiming !== undefined && setIsolatePasses !== undefined && (
        <label className="inline-flex items-center gap-fx-4 whitespace-nowrap shrink-0 cursor-pointer">
          <input
            type="checkbox"
            checked={isolatePasses}
            disabled={gpuTiming?.status === 'measuring'}
            onChange={(event) => setIsolatePasses(event.target.checked)}
            {...{ [isolatePassesAnchor()]: '' }}
          />
          <span>{t('isolatePasses')}</span>
        </label>
      )}
    </div>
  );
}

interface PanelProps {
  readonly className?: string;
}

export function EventBrowser(_props?: PanelProps) {
  const t = useViewerTranslation();
  const viewerContext = useViewerContext();
  const model = useViewModel();
  const gpuTiming = viewerContext?.gpuTiming;
  const measureGpuTiming = viewerContext?.measureGpuTiming;
  const isolatePasses = viewerContext?.isolatePasses ?? gpuTiming?.isolate ?? false;
  const setIsolatePasses = viewerContext?.setIsolatePasses;
  const passGpuNs = useMemo(() => {
    const map = new Map<number, number>();
    for (const entry of gpuTiming?.timing?.passes ?? []) {
      if (entry.gpuNanoseconds !== null) map.set(entry.passIndex, entry.gpuNanoseconds);
    }
    return map;
  }, [gpuTiming?.timing]);
  const { selectedWorkIndex, selectCommand, selectWork } = useSelection();
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(new Set());
  const [mode, setMode] = useState<'works-only' | 'all-commands'>('works-only');
  const [passQuery, setPassQuery] = useState('');
  const [sortByGpu, setSortByGpu] = useState(false);

  const passes = model?.passes ?? [];
  const works = model?.works ?? [];
  const commands = model?.commands ?? [];
  const workByPass = useMemo(() => {
    const result = new Map<number, (typeof works)[number][]>();
    for (const work of works) {
      const list = result.get(work.passIndex) ?? [];
      list.push(work);
      result.set(work.passIndex, list);
    }
    return result;
  }, [works]);
  const commandsByPass = useMemo(() => {
    const result = new Map<number, (typeof commands)[number][]>();
    for (const command of commands) {
      const list = result.get(command.passIndex) ?? [];
      list.push(command);
      result.set(command.passIndex, list);
    }
    return result;
  }, [commands]);

  const visiblePasses = useMemo(() => {
    const normalized = passQuery.trim().toLowerCase();
    const annotated = passes.map((pass) => ({
      pass,
      label: model === null ? null : passSemanticLabel(pass, commands, model.events),
      gpuNs: passGpuNs.get(pass.passIndex) ?? null,
    }));
    const filtered =
      normalized.length === 0
        ? annotated
        : annotated.filter(({ pass, label }) => {
            if (`#${pass.passIndex}`.includes(normalized)) return true;
            if (pass.kind.toLowerCase().includes(normalized)) return true;
            if (label?.toLowerCase().includes(normalized)) return true;
            const passCmds = commandsByPass.get(pass.passIndex) ?? [];
            return passCmds.some(
              (cmd) =>
                cmd.kind.toLowerCase().includes(normalized) ||
                cmd.marker?.toLowerCase().includes(normalized) ||
                cmd.group.some((g) => g.toLowerCase().includes(normalized)),
            );
          });
    if (!sortByGpu || passGpuNs.size === 0) return filtered;
    return [...filtered].sort((a, b) => {
      const av = a.gpuNs ?? -1;
      const bv = b.gpuNs ?? -1;
      return bv - av || a.pass.passIndex - b.pass.passIndex;
    });
  }, [commands, commandsByPass, model, passGpuNs, passQuery, passes, sortByGpu]);

  if (!model) {
    return (
      <div className="forgeax-panel flex">
        <EmptyState title={t('noTape')} description={t('importOrDrop')} />
      </div>
    );
  }

  const toggle = (passIndex: number) => {
    const next = new Set(collapsed);
    if (next.has(passIndex)) next.delete(passIndex);
    else next.add(passIndex);
    setCollapsed(next);
  };

  return (
    <section className="forgeax-panel flex flex-col min-w-0" {...{ [eventBrowserAnchor()]: mode }}>
      <div className="forgeax-panel-toolbar flex-wrap justify-between gap-fx-8">
        <TimingSummaryBar
          gpuTiming={gpuTiming}
          isolatePasses={isolatePasses}
          setIsolatePasses={setIsolatePasses}
          measureGpuTiming={measureGpuTiming}
          t={t}
        />
        <Switch
          label={t('allCommands')}
          checked={mode === 'all-commands'}
          onCheckedChange={(checked) => setMode(checked ? 'all-commands' : 'works-only')}
        />
      </div>
      <div className="flex items-center gap-fx-6 border-b border-border px-fx-8 py-fx-6">
        <input
          type="search"
          className="min-w-0 flex-1"
          placeholder={t('filterPasses')}
          aria-label={t('filterPasses')}
          value={passQuery}
          onChange={(event) => setPassQuery(event.target.value)}
          {...{ [passFilterAnchor()]: '' }}
        />
        {passQuery.length > 0 && (
          <button
            type="button"
            className="forgeax-inline-action shrink-0 whitespace-nowrap"
            onClick={() => setPassQuery('')}
          >
            {t('clearPassFilter')}
          </button>
        )}
        <button
          type="button"
          className={
            sortByGpu
              ? 'forgeax-inline-action shrink-0 whitespace-nowrap bg-muted font-medium'
              : 'forgeax-inline-action shrink-0 whitespace-nowrap'
          }
          disabled={passGpuNs.size === 0}
          aria-pressed={sortByGpu}
          onClick={() => setSortByGpu((prev) => !prev)}
          {...{ [sortGpuAnchor()]: sortByGpu ? 'true' : 'false' }}
        >
          {t('sortByGpu')}
        </button>
      </div>
      <div className="flex-1 overflow-auto p-fx-6">
        {visiblePasses.map(({ pass, label: passLabel }) => {
          const passWorks = workByPass.get(pass.passIndex) ?? [];
          const isCollapsed = collapsed.has(pass.passIndex);
          const baseTitle = t(pass.kind === 'render' ? 'renderPass' : 'computePass', {
            index: pass.passIndex,
          });
          const fullPassTitle = passLabel === null ? baseTitle : `${baseTitle} · ${passLabel}`;
          return (
            <div key={pass.passIndex}>
              <button
                type="button"
                className="flex w-full min-w-0 items-center gap-fx-6 rounded px-fx-8 py-fx-6 text-left text-compact font-medium text-foreground transition-colors hover:bg-muted"
                onClick={() => toggle(pass.passIndex)}
                title={fullPassTitle}
                {...{
                  [passAnchor()]: String(pass.passIndex),
                  ...(passLabel === null ? {} : { 'data-forgeax-pass-label': passLabel }),
                }}
              >
                {isCollapsed ? (
                  <ChevronRight className="fx-icon shrink-0" />
                ) : (
                  <ChevronDown className="fx-icon shrink-0" />
                )}
                <List className="fx-icon shrink-0" />
                <span className="shrink-0 whitespace-nowrap">{baseTitle}</span>
                {passLabel !== null && (
                  <span className="forgeax-pass-label truncate font-mono text-caption text-muted-foreground">
                    · {passLabel}
                  </span>
                )}
                <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                  (
                  {mode === 'works-only'
                    ? passWorks.length
                    : (commandsByPass.get(pass.passIndex)?.length ?? 0)}
                  )
                </span>
                {passGpuNs.has(pass.passIndex) && (
                  <span
                    className="ml-auto shrink-0 whitespace-nowrap font-mono text-caption text-muted-foreground"
                    data-forgeax-pass-gpu-ns={String(passGpuNs.get(pass.passIndex))}
                  >
                    {formatPassGpuDuration(passGpuNs.get(pass.passIndex) as number)}
                  </span>
                )}
              </button>
              {!isCollapsed && (
                <div className="ml-fx-12 border-l border-border/80 pl-fx-6">
                  {(mode === 'works-only'
                    ? passWorks.map((work) => ({
                        kind: 'work' as const,
                        work,
                        command: commands[work.commandIndex],
                      }))
                    : (commandsByPass.get(pass.passIndex) ?? []).map((command) => ({
                        kind: 'command' as const,
                        command,
                        work: works.find(
                          (candidate) => candidate.eventIndex === command.eventIndex,
                        ),
                      }))
                  ).map((entry) => {
                    const work = entry.work;
                    const command = entry.command;
                    const selected = work !== undefined && selectedWorkIndex === work.workIndex;
                    return (
                      <button
                        type="button"
                        key={command?.eventIndex ?? work?.workIndex}
                        className={
                          selected
                            ? 'flex w-full min-w-0 items-center gap-fx-6 rounded bg-muted px-fx-8 py-fx-6 text-left text-compact text-foreground'
                            : 'flex w-full min-w-0 items-center gap-fx-6 rounded px-fx-8 py-fx-6 text-left text-compact text-foreground transition-colors hover:bg-muted'
                        }
                        onClick={() => {
                          if (work !== undefined)
                            selectWork(work.workIndex, work.eventIndex, work.passIndex);
                          else if (command !== undefined)
                            selectCommand(command.eventIndex, command.passIndex);
                        }}
                        title={command === undefined ? undefined : JSON.stringify(command.params)}
                        {...{
                          [commandRowAnchor()]: String(
                            command?.eventIndex ?? work?.eventIndex ?? -1,
                          ),
                          ...(work === undefined
                            ? {}
                            : {
                                'data-forgeax-work-index': String(work.workIndex),
                                ...(selected ? { [selectedAnchor()]: 'true' } : {}),
                              }),
                        }}
                      >
                        {work === undefined ? (
                          <List className="fx-icon shrink-0" />
                        ) : (
                          <Play className="fx-icon shrink-0" />
                        )}
                        <span className="shrink-0 whitespace-nowrap font-medium">
                          {work === undefined
                            ? t('event', { index: command?.eventIndex ?? -1 })
                            : `#${work.workIndex} ${work.kind}`}
                        </span>
                        {command?.kind !== work?.kind && (
                          <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                            {command?.kind ?? 'work'}
                          </span>
                        )}
                        {command !== undefined && command.group.length > 0 && (
                          <span className="truncate">{command.group.join(' / ')}</span>
                        )}
                        {command?.marker !== undefined && (
                          <span className="truncate">{command.marker}</span>
                        )}
                      </button>
                    );
                  })}
                  {(mode === 'works-only'
                    ? passWorks.length
                    : (commandsByPass.get(pass.passIndex)?.length ?? 0)) === 0 && (
                    <p className="px-fx-8 py-fx-4 text-caption text-muted-foreground">
                      {t('noCommands')}
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {passes.length === 0 ? (
          <p className="p-fx-8 text-caption text-muted-foreground">{t('noEvents')}</p>
        ) : visiblePasses.length === 0 ? (
          <p className="p-fx-8 text-caption text-muted-foreground">{t('noMatchingPasses')}</p>
        ) : null}
        {commands.length > 0 && (
          <button
            type="button"
            className="sr-only"
            onClick={() => selectCommand(commands[0]?.eventIndex ?? 0)}
            {...{ [commandRowAnchor()]: '0' }}
          >
            {t('command')}
          </button>
        )}
      </div>
    </section>
  );
}
