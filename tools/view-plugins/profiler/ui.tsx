import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  ProfileFrameModel,
  ProfileModel,
  ProfilePhaseInvocationModel,
  ProfileSkipRecord,
} from '@forgeax/engine-profiler';
import { getViewLocale, useDiagnosticTranslation } from '../i18n.ts';
import type { LiveDiagnosticsStatus } from '../live-play-helper.ts';
import type { LiveProfileOutcome } from './frontend.ts';
import {
  CHART_HEIGHT,
  CHART_WIDTH,
  computeProfileChartStats,
  computeRightGutterLabelY,
  DEFAULT_PROFILE_FRAME_LIMIT,
  hasMultipleProfileSources,
  PAD_LEFT,
  PAD_RIGHT,
  PAD_TOP,
  PLOT_HEIGHT,
  PLOT_WIDTH,
  type ProfileChartStats,
} from './live-helpers.ts';
import profilerLocales from './locales.json';
import './style.css';

type Result = { ok: true; value: ProfileModel } | { ok: false; error: { code: string; hint: string } };
type ProfilerLocalKey = keyof typeof profilerLocales.en;

interface LiveGuidance {
  readonly code: string;
  readonly hint: string;
  readonly busy?: boolean;
  readonly canStartPlay?: boolean;
  readonly startCommand?: string;
}

function profilerText(key: ProfilerLocalKey): string {
  const catalog = getViewLocale() === 'zh' ? profilerLocales.zh : profilerLocales.en;
  return catalog[key];
}

function formatDuration(micros: number | null | undefined): string {
  if (micros === null || micros === undefined || !Number.isFinite(micros)) return '—';
  if (micros >= 1_000) return `${(micros / 1_000).toFixed(2)} ms`;
  return `${Math.round(micros)} µs`;
}

function invocationDepth(
  invocation: ProfilePhaseInvocationModel,
  byRecordIndex: ReadonlyMap<number, ProfilePhaseInvocationModel>,
): number {
  let depth = 0;
  let cursor = invocation.parentRecordIndex;
  const seen = new Set<number>([invocation.recordIndex]);
  while (cursor !== undefined && !seen.has(cursor) && depth < 8) {
    seen.add(cursor);
    depth += 1;
    cursor = byRecordIndex.get(cursor)?.parentRecordIndex;
  }
  if (depth === 0 && invocation.parentPhase !== undefined) return 1;
  return depth;
}

function computeFrameBreakdown(model: ProfileModel | null, selectedFrame: ProfileFrameModel | null) {
  if (!model || !selectedFrame) return null;
  const frameInvocations = model.invocations
    .filter((inv) => inv.frameId === selectedFrame.frameId)
    .sort((a, b) => a.startMicros - b.startMicros || a.recordIndex - b.recordIndex);
  const byRecordIndex = new Map(frameInvocations.map((inv) => [inv.recordIndex, inv] as const));
  const frameOrigin =
    frameInvocations.length > 0
      ? frameInvocations.reduce((min, inv) => Math.min(min, inv.startMicros), Infinity)
      : 0;
  const denom = Math.max(1, selectedFrame.durationMicros);
  const rows = frameInvocations.map((inv) => ({
    invocation: inv,
    depth: invocationDepth(inv, byRecordIndex),
    offsetMicros: Math.max(0, inv.startMicros - frameOrigin),
    sharePct: Math.min(100, (inv.durationMicros / denom) * 100),
  }));
  const skips = selectedFrame.records.filter(
    (record): record is ProfileSkipRecord => record.kind === 'skip',
  );
  return {
    rows,
    skips,
    hasMultiSource: hasMultipleProfileSources(frameInvocations),
  };
}

function matchesPhaseQuery(query: string, source: string, phase: string, parentPhase?: string): boolean {
  if (query.length === 0) return true;
  return (
    source.toLowerCase().includes(query) ||
    phase.toLowerCase().includes(query) ||
    (parentPhase?.toLowerCase().includes(query) ?? false)
  );
}

function LiveProfileGuidanceBanner({
  liveGuidance,
  recording,
  startingPlay,
  copiedCommand,
  onStartPlayAndRecord,
  onCopyCommand,
  onDismiss,
}: {
  readonly liveGuidance: LiveGuidance;
  readonly recording: boolean;
  readonly startingPlay: boolean;
  readonly copiedCommand: boolean;
  readonly onStartPlayAndRecord?: () => void;
  readonly onCopyCommand: (cmd: string) => void;
  readonly onDismiss: () => void;
}) {
  const t = useDiagnosticTranslation();
  const showStartPlay =
    !liveGuidance.busy &&
    liveGuidance.canStartPlay === true &&
    onStartPlayAndRecord !== undefined;
  const showCli = !liveGuidance.busy && Boolean(liveGuidance.startCommand);
  return (
    <div className="fx-profile-guidance" role="status" data-profile-guidance="live">
      <div className="fx-profile-guidance-body">
        <strong>
          {liveGuidance.busy ? profilerText('liveRecordBusy') : t('liveRecordUnavailable')}
        </strong>{' '}
        <span>
          ({liveGuidance.code}): {liveGuidance.hint}
        </span>
        {showStartPlay && (
          <div className="fx-profile-command-row">
            <button
              type="button"
              className="fx-profile-primary"
              data-profile-start-play-record="true"
              disabled={recording}
              onClick={onStartPlayAndRecord}
            >
              {startingPlay
                ? profilerText('startingPlayAndRecord')
                : profilerText('startPlayAndRecord')}
            </button>
          </div>
        )}
        {showCli &&
          (showStartPlay ? (
            <details className="fx-profile-cli-fallback">
              <summary>{profilerText('cliFallback')}</summary>
              <div className="fx-profile-command-row">
                <span>{t('liveRecordStartHint')}</span>
                <code>{liveGuidance.startCommand}</code>
                <button type="button" onClick={() => onCopyCommand(liveGuidance.startCommand ?? '')}>
                  {copiedCommand ? t('copied') : t('copyCommand')}
                </button>
              </div>
            </details>
          ) : (
            <div className="fx-profile-command-row">
              <span>{t('liveRecordStartHint')}</span>
              <code>{liveGuidance.startCommand}</code>
              <button type="button" onClick={() => onCopyCommand(liveGuidance.startCommand ?? '')}>
                {copiedCommand ? t('copied') : t('copyCommand')}
              </button>
            </div>
          ))}
      </div>
      <button type="button" onClick={onDismiss}>
        {t('dismiss')}
      </button>
    </div>
  );
}

type FrameBreakdown = NonNullable<ReturnType<typeof computeFrameBreakdown>>;

function ProfileFrameDrilldown({
  selectedFrame,
  frameBreakdown,
  phaseQuery,
  onClear,
}: {
  readonly selectedFrame: ProfileFrameModel;
  readonly frameBreakdown: FrameBreakdown;
  readonly phaseQuery: string;
  readonly onClear: () => void;
}) {
  const t = useDiagnosticTranslation();
  const visibleRows = frameBreakdown.rows.filter(({ invocation }) =>
    matchesPhaseQuery(phaseQuery, invocation.source, invocation.phase, invocation.parentPhase),
  );
  return (
    <section
      className="fx-profile-drilldown"
      data-profile-frame-detail={selectedFrame.frameId}
    >
      <div className="fx-profile-drilldown-header">
        <div>
          <h3>{t('frameDetailTitle', { frame: selectedFrame.frameId })}</h3>
          <div className="fx-profile-drilldown-meta">
            <span>
              {t('frameTotal')}: <strong>{formatDuration(selectedFrame.durationMicros)}</strong>
            </span>
            {selectedFrame.selfDurationMicros !== null && (
              <span>
                {t('frameSelf')}:{' '}
                <strong>{formatDuration(selectedFrame.selfDurationMicros)}</strong>
              </span>
            )}
            <span>{t('phaseCount', { count: selectedFrame.phaseCount })}</span>
            {selectedFrame.skipCount > 0 && (
              <span>
                {t('skipped')}: {selectedFrame.skipCount}
              </span>
            )}
          </div>
          {selectedFrame.selfDurationMicros !== null && frameBreakdown.hasMultiSource && (
            <p className="fx-profile-self-note" data-profile-self-note="cross-thread">
              {profilerText('crossThreadSelfNote')}
            </p>
          )}
        </div>
        <button type="button" onClick={onClear}>
          {t('clearSelection')}
        </button>
      </div>
      {frameBreakdown.rows.length === 0 ? (
        <p className="fx-profile-muted">{t('noPhasesInFrame')}</p>
      ) : visibleRows.length === 0 ? (
        <p className="fx-profile-muted">{profilerText('noMatchingPhases')}</p>
      ) : (
        <div className="fx-profile-table-scroll">
          <table>
            <thead>
              <tr>
                <th className="fx-profile-phase-col">{t('sourcePhase')}</th>
                <th className="fx-profile-num-col">{t('startOffset')}</th>
                <th className="fx-profile-num-col">{t('duration')}</th>
                <th className="fx-profile-num-col">{t('selfDuration')}</th>
                <th>{t('shareOfFrame')}</th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map(({ invocation, depth, offsetMicros, sharePct }) => (
                <tr key={invocation.recordIndex}>
                  <td className="fx-profile-phase-col" style={{ paddingLeft: `${10 + depth * 16}px` }}>
                    <span className="fx-profile-source">{invocation.source}</span> /{' '}
                    <span className="fx-profile-phase-name">{invocation.phase}</span>
                  </td>
                  <td className="fx-profile-mono fx-profile-num-col">+{formatDuration(offsetMicros)}</td>
                  <td className="fx-profile-mono fx-profile-num-col">{formatDuration(invocation.durationMicros)}</td>
                  <td className="fx-profile-mono fx-profile-num-col">{formatDuration(invocation.selfDurationMicros)}</td>
                  <td>
                    <div className="fx-profile-share">
                      <div
                        className="fx-profile-share-bar"
                        style={{ width: `${Math.max(2, sharePct)}%` }}
                      />
                      <span className="fx-profile-mono">{sharePct.toFixed(1)}%</span>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {frameBreakdown.skips.length > 0 && (
        <div className="fx-profile-skips">
          <strong>{t('skipRecords')}</strong>:{' '}
          {frameBreakdown.skips
            .map((skip) => `${skip.source}/${skip.phase} (${skip.reason})`)
            .join(', ')}
        </div>
      )}
    </section>
  );
}

function ProfileChartSvg({
  model,
  chartStats,
  selectedFrame,
  onToggleFrame,
}: {
  readonly model: ProfileModel;
  readonly chartStats: ProfileChartStats;
  readonly selectedFrame: ProfileFrameModel | null;
  readonly onToggleFrame: (frameId: number) => void;
}) {
  const t = useDiagnosticTranslation();
  const gutterX = CHART_WIDTH - PAD_RIGHT + 8;
  const labelY = computeRightGutterLabelY(chartStats.budget60FpsY, chartStats.p95Y);
  return (
    <div className="fx-profile-chart-scroll">
      <svg
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        role="img"
        aria-label={t('frameDurations')}
        data-profile-frames={model.frames.length}
        className="fx-profile-chart"
      >
        {chartStats.yTicks.map((tick) => (
          <g key={tick.ratio}>
            <line
              x1={PAD_LEFT}
              x2={CHART_WIDTH - PAD_RIGHT}
              y1={tick.y}
              y2={tick.y}
              className="fx-profile-grid"
            />
            <text
              x={PAD_LEFT - 8}
              y={tick.y + 4}
              textAnchor="end"
              className="fx-profile-axis-label"
              data-profile-y-tick={tick.label}
            >
              {tick.label}
            </text>
          </g>
        ))}

        {model.frames.map((frame, i) => {
          const slotW = PLOT_WIDTH / model.frames.length;
          const barW = Math.max(2, slotW - 1.5);
          const barH = Math.max(2, (frame.durationMicros / chartStats.ceiling) * PLOT_HEIGHT);
          const x = PAD_LEFT + i * slotW;
          const y = PAD_TOP + PLOT_HEIGHT - barH;
          const isSelected = selectedFrame?.frameId === frame.frameId;
          const titleText = t('frameDuration', {
            frame: frame.frameId,
            duration: formatDuration(frame.durationMicros),
          });
          return (
            <rect
              key={frame.frameId}
              x={x}
              y={y}
              width={barW}
              height={barH}
              rx={1.5}
              role="button"
              tabIndex={0}
              aria-label={titleText}
              aria-pressed={isSelected}
              data-profile-frame-id={frame.frameId}
              data-profile-selected={isSelected ? 'true' : undefined}
              className={isSelected ? 'fx-profile-bar is-selected' : 'fx-profile-bar'}
              onClick={() => onToggleFrame(frame.frameId)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onToggleFrame(frame.frameId);
                }
              }}
            >
              <title>{titleText}</title>
            </rect>
          );
        })}

        <g data-profile-budget-line="60fps">
          <line
            x1={PAD_LEFT}
            x2={CHART_WIDTH - PAD_RIGHT}
            y1={chartStats.budget60FpsY}
            y2={chartStats.budget60FpsY}
            className="fx-profile-budget-line"
          />
          <text
            x={gutterX}
            y={labelY.budgetLabelY}
            textAnchor="start"
            className="fx-profile-budget-label"
          >
            {profilerText('budget60Fps')}
          </text>
        </g>

        {chartStats.p95Y !== null && chartStats.p95 !== null && labelY.p95LabelY !== null && (
          <g data-profile-p95-line="true">
            <line
              x1={PAD_LEFT}
              x2={CHART_WIDTH - PAD_RIGHT}
              y1={chartStats.p95Y}
              y2={chartStats.p95Y}
              className="fx-profile-p95-line"
            />
            <text
              x={gutterX}
              y={labelY.p95LabelY}
              textAnchor="start"
              className="fx-profile-p95-label"
            >
              P95 {formatDuration(chartStats.p95)}
            </text>
          </g>
        )}

        <line
          x1={PAD_LEFT}
          x2={CHART_WIDTH - PAD_RIGHT}
          y1={PAD_TOP + PLOT_HEIGHT}
          y2={PAD_TOP + PLOT_HEIGHT}
          className="fx-profile-axis-line"
        />
        {chartStats.xTicks.map((tick) => (
          <text
            key={tick.idx}
            x={tick.x}
            y={CHART_HEIGHT - 8}
            textAnchor="middle"
            className="fx-profile-axis-label"
            data-profile-x-tick={String(tick.frameId)}
          >
            #{tick.frameId}
          </text>
        ))}
      </svg>
    </div>
  );
}

function downloadProfileJson(fileName: string, rawJson: string): void {
  const safeName = fileName.endsWith('.json') ? fileName : `${fileName || 'profile'}.json`;
  const blob = new Blob([rawJson], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = safeName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function useLiveDiagnosticsStatus(
  rootRef: { readonly current: HTMLDivElement | null },
  readStatus: (() => Promise<LiveDiagnosticsStatus | null>) | undefined,
) {
  const [liveStatus, setLiveStatus] = useState<LiveDiagnosticsStatus | null>(null);
  const refreshStatus = useCallback(() => {
    if (!readStatus) return;
    void readStatus().then((next) => {
      if (next !== null) setLiveStatus(next);
    });
  }, [readStatus]);
  useEffect(() => {
    if (!readStatus) return;
    refreshStatus();
    const onFocus = () => refreshStatus();
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(() => {
      const el = rootRef.current;
      if (document.hidden || !el || !el.isConnected) return;
      if (el.getBoundingClientRect().width <= 0) return;
      refreshStatus();
    }, 2500);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [readStatus, refreshStatus, rootRef]);
  return { liveStatus, refreshStatus };
}

function ProfilerStatusPill({
  liveStatus,
  onRefresh,
}: {
  readonly liveStatus: LiveDiagnosticsStatus | null;
  readonly onRefresh: () => void;
}) {
  if (liveStatus === null) return null;
  const attr = liveStatus.playRunning
    ? liveStatus.rhiCapture
      ? 'running-armed'
      : 'running-off'
    : 'stopped';
  return (
    <button
      type="button"
      className="fx-profile-status-pill"
      title={profilerText('refreshStatus')}
      data-profile-diagnostics-status={attr}
      onClick={onRefresh}
    >
      <span
        className={
          liveStatus.playRunning ? 'fx-profile-status-dot is-on' : 'fx-profile-status-dot'
        }
      />
      <span>{profilerText(liveStatus.playRunning ? 'statusPlayRunning' : 'statusPlayStopped')}</span>
      <span aria-hidden="true">·</span>
      <span>{profilerText(liveStatus.rhiCapture ? 'statusRhiArmed' : 'statusRhiOff')}</span>
    </button>
  );
}

function ProfilerHeaderActions({
  captureLive,
  frameLimit,
  setFrameLimit,
  recording,
  onRecordLive,
  onOpenClick,
  canExport,
  onExport,
  inputRef,
  onFileSelected,
}: {
  readonly captureLive: ((frameLimit: number) => Promise<LiveProfileOutcome>) | undefined;
  readonly frameLimit: number;
  readonly setFrameLimit: (limit: number) => void;
  readonly recording: boolean;
  readonly onRecordLive: () => void;
  readonly onOpenClick: () => void;
  readonly canExport: boolean;
  readonly onExport: () => void;
  readonly inputRef: { readonly current: HTMLInputElement | null };
  readonly onFileSelected: (file?: File) => void;
}) {
  const t = useDiagnosticTranslation();
  return (
    <div className="fx-profile-actions">
      {captureLive !== undefined && (
        <>
          <label className="fx-profile-limit">
            <span>{t('frameLimitLabel')}</span>
            <select
              aria-label={t('frameLimitLabel')}
              value={frameLimit}
              disabled={recording}
              onChange={(event) => setFrameLimit(Number(event.target.value))}
            >
              <option value={30}>30</option>
              <option value={60}>60</option>
              <option value={120}>120</option>
            </select>
          </label>
          <button
            type="button"
            className="fx-profile-primary"
            data-profile-live-record="true"
            disabled={recording}
            onClick={onRecordLive}
          >
            {recording ? t('recordingLive') : t('recordLive')}
          </button>
        </>
      )}
      <button type="button" onClick={onOpenClick}>
        {t('openCapture')}
      </button>
      {canExport && (
        <button type="button" data-profile-export-json="true" onClick={onExport}>
          {profilerText('exportJson')}
        </button>
      )}
      <input
        ref={inputRef}
        type="file"
        accept=".json,.profile.json"
        hidden
        onChange={(event) => {
          onFileSelected(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
    </div>
  );
}

function ProfilePanel({
  readCapture,
  captureLive,
  onStartPlayAndRecord,
  readStatus,
}: {
  readCapture: (bytes: string) => Result;
  captureLive?: (frameLimit: number) => Promise<LiveProfileOutcome>;
  onStartPlayAndRecord?: (frameLimit: number) => Promise<LiveProfileOutcome>;
  readStatus?: () => Promise<LiveDiagnosticsStatus | null>;
}) {
  const t = useDiagnosticTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const [model, setModel] = useState<ProfileModel | null>(null);
  const [rawJson, setRawJson] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [captureSource, setCaptureSource] = useState<'live-dev' | 'view-play' | null>(null);
  const [frameLimit, setFrameLimit] = useState(DEFAULT_PROFILE_FRAME_LIMIT);
  const [recording, setRecording] = useState(false);
  const [startingPlay, setStartingPlay] = useState(false);
  const [liveGuidance, setLiveGuidance] = useState<LiveGuidance | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [selectedFrameId, setSelectedFrameId] = useState<number | null>(null);
  const [phaseQuery, setPhaseQuery] = useState('');
  const { liveStatus, refreshStatus } = useLiveDiagnosticsStatus(rootRef, readStatus);
  const generation = useRef(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  async function load(file?: File) {
    if (!file) return;
    const current = ++generation.current;
    setLiveGuidance(null);
    try {
      const text = await file.text();
      const result = readCapture(text);
      if (current !== generation.current) return;
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.hint}`);
      setModel(result.value);
      setRawJson(text);
      setName(file.name);
      setCaptureSource(null);
      setError(null);
      setSelectedFrameId(null);
    } catch (cause) {
      if (current === generation.current) {
        setModel(null);
        setRawJson(null);
        setSelectedFrameId(null);
        setError(String(cause));
      }
    }
  }

  async function runLiveCapture(
    runner: (limit: number) => Promise<LiveProfileOutcome>,
    withStartPlay: boolean,
  ) {
    if (recording) return;
    const current = ++generation.current;
    setRecording(true);
    setStartingPlay(withStartPlay);
    setLiveGuidance(null);
    setCopiedCommand(false);
    setError(null);
    try {
      const outcome = await runner(frameLimit);
      if (current !== generation.current) return;
      if (!outcome.ok) {
        setLiveGuidance({
          code: outcome.code,
          hint: outcome.hint,
          ...(outcome.busy ? { busy: true } : {}),
          ...(!outcome.busy && outcome.canStartPlay ? { canStartPlay: true } : {}),
          ...(!outcome.busy && outcome.startCommand !== undefined
            ? { startCommand: outcome.startCommand }
            : {}),
        });
        return;
      }
      setModel(outcome.model);
      setRawJson(outcome.rawJson);
      setName(outcome.name);
      setCaptureSource(outcome.source ?? null);
      setSelectedFrameId(null);
    } catch (cause) {
      if (current === generation.current) {
        setLiveGuidance({
          code: 'profile-capture-failed',
          hint: cause instanceof Error ? cause.message : String(cause),
        });
      }
    } finally {
      if (current === generation.current) {
        setRecording(false);
        setStartingPlay(false);
      }
      refreshStatus();
    }
  }

  const chartStats = useMemo(() => computeProfileChartStats(model), [model]);

  const selectedFrame: ProfileFrameModel | null = useMemo(() => {
    if (!model || selectedFrameId === null) return null;
    return model.frames.find((frame) => frame.frameId === selectedFrameId) ?? null;
  }, [model, selectedFrameId]);

  const frameBreakdown = useMemo(
    () => computeFrameBreakdown(model, selectedFrame),
    [model, selectedFrame],
  );

  const normalizedQuery = phaseQuery.trim().toLowerCase();

  const sortedPhases = useMemo(() => {
    if (!model) return [];
    return [...model.phases]
      .filter((phase) =>
        matchesPhaseQuery(normalizedQuery, phase.source, phase.phase, phase.parentPhase),
      )
      .sort(
        (a, b) =>
          (b.p95DurationMicros ?? -1) - (a.p95DurationMicros ?? -1) ||
          b.totalDurationMicros - a.totalDurationMicros,
      );
  }, [model, normalizedQuery]);

  return (
    <div
      ref={rootRef}
      className="fx-profile"
      data-profile-status={model ? 'loaded' : error ? 'error' : 'empty'}
    >
      <header>
        <div className="fx-profile-actions">
          <h1>{t('profiler')}</h1>
          <ProfilerStatusPill liveStatus={liveStatus} onRefresh={refreshStatus} />
        </div>
        <ProfilerHeaderActions
          captureLive={captureLive}
          frameLimit={frameLimit}
          setFrameLimit={setFrameLimit}
          recording={recording}
          onRecordLive={() => {
            if (captureLive !== undefined) void runLiveCapture(captureLive, false);
          }}
          onOpenClick={() => input.current?.click()}
          canExport={model !== null && rawJson !== null}
          onExport={() => {
            if (rawJson !== null) downloadProfileJson(name, rawJson);
          }}
          inputRef={input}
          onFileSelected={(file) => void load(file)}
        />
      </header>

      {liveGuidance && (
        <LiveProfileGuidanceBanner
          liveGuidance={liveGuidance}
          recording={recording}
          startingPlay={startingPlay}
          copiedCommand={copiedCommand}
          {...(onStartPlayAndRecord === undefined
            ? {}
            : {
                onStartPlayAndRecord: () => void runLiveCapture(onStartPlayAndRecord, true),
              })}
          onCopyCommand={(cmd) => {
            void navigator.clipboard?.writeText(cmd).then(() => setCopiedCommand(true));
          }}
          onDismiss={() => setLiveGuidance(null)}
        />
      )}

      {error && <p role="alert">{error}</p>}

      {!model && !error && <p className="fx-profile-empty">{t('captureEmpty')}</p>}

      {model && chartStats && (
        <>
          <div className="fx-profile-title-row">
            <div className="fx-profile-actions">
              <h2>{name}</h2>
              {captureSource !== null && (
                <span className="fx-profile-source" data-profile-source={captureSource}>
                  {captureSource === 'view-play'
                    ? profilerText('sourceViewPlay')
                    : profilerText('sourceLiveDev')}
                </span>
              )}
            </div>
            {model.summary.frameRange && (
              <span className="fx-profile-muted">
                {t('frameRange', {
                  first: model.summary.frameRange.first,
                  last: model.summary.frameRange.last,
                })}
              </span>
            )}
          </div>
          <div className="fx-profile-summary">
            <span>{t('frames', { count: model.summary.frameCount })}</span>
            <span>{t('records', { count: model.summary.recordCount })}</span>
            <span>P50 {formatDuration(model.summary.frameDuration.p50DurationMicros)}</span>
            <span>P95 {formatDuration(model.summary.p95DurationMicros)}</span>
            <span>Max {formatDuration(model.summary.frameDuration.maxDurationMicros)}</span>
            <span>{t(model.summary.completeness.status)}</span>
          </div>

          <p className="fx-profile-chart-hint">{t('chartHint')}</p>
          <ProfileChartSvg
            model={model}
            chartStats={chartStats}
            selectedFrame={selectedFrame}
            onToggleFrame={(frameId) =>
              setSelectedFrameId((prev) => (prev === frameId ? null : frameId))
            }
          />

          <div className="fx-profile-filter-row">
            <input
              type="search"
              className="fx-profile-filter-input"
              placeholder={profilerText('filterPhases')}
              aria-label={profilerText('filterPhases')}
              data-profile-phase-filter="true"
              value={phaseQuery}
              onChange={(event) => setPhaseQuery(event.target.value)}
            />
            {phaseQuery.length > 0 && (
              <button type="button" onClick={() => setPhaseQuery('')}>
                {profilerText('clearFilter')}
              </button>
            )}
          </div>

          {selectedFrame && frameBreakdown && (
            <ProfileFrameDrilldown
              selectedFrame={selectedFrame}
              frameBreakdown={frameBreakdown}
              phaseQuery={normalizedQuery}
              onClear={() => setSelectedFrameId(null)}
            />
          )}

          {sortedPhases.length === 0 ? (
            <p className="fx-profile-muted">{profilerText('noMatchingPhases')}</p>
          ) : (
            <div className="fx-profile-table-scroll">
              <table>
                <thead>
                  <tr>
                    <th className="fx-profile-phase-col">{t('sourcePhase')}</th>
                    <th className="fx-profile-num-col">{t('samples')}</th>
                    <th className="fx-profile-num-col">{t('skipped')}</th>
                    <th className="fx-profile-num-col">{t('avg')}</th>
                    <th className="fx-profile-num-col">P95</th>
                    <th className="fx-profile-num-col">{t('max')}</th>
                    <th className="fx-profile-num-col">{t('total')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedPhases.map((phase, i) => {
                    const avg =
                      phase.count > 0 ? phase.totalDurationMicros / phase.count : null;
                    return (
                      <tr key={`${phase.source}:${phase.parentPhase ?? ''}:${phase.phase}:${i}`}>
                        <td className="fx-profile-phase-col">
                          <span className="fx-profile-source">{phase.source}</span> /{' '}
                          {phase.parentPhase ? (
                            <span className="fx-profile-muted">{phase.parentPhase} → </span>
                          ) : null}
                          <span className="fx-profile-phase-name">{phase.phase}</span>
                        </td>
                        <td className="fx-profile-mono fx-profile-num-col">{phase.count}</td>
                        <td className="fx-profile-mono fx-profile-num-col">{phase.skipCount}</td>
                        <td className="fx-profile-mono fx-profile-num-col">{formatDuration(avg)}</td>
                        <td className="fx-profile-mono fx-profile-num-col">
                          {formatDuration(phase.p95DurationMicros)}
                        </td>
                        <td className="fx-profile-mono fx-profile-num-col">
                          {formatDuration(phase.callDuration.maxDurationMicros)}
                        </td>
                        <td className="fx-profile-mono fx-profile-num-col">
                          {formatDuration(phase.totalDurationMicros)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function mountProfilerPanel({
  mountElement,
  readCapture,
  captureLive,
  onStartPlayAndRecord,
  readStatus,
}: {
  mountElement: HTMLElement;
  readCapture: (bytes: string) => Result;
  captureLive?: (frameLimit: number) => Promise<LiveProfileOutcome>;
  onStartPlayAndRecord?: (frameLimit: number) => Promise<LiveProfileOutcome>;
  readStatus?: () => Promise<LiveDiagnosticsStatus | null>;
}) {
  const root = createRoot(mountElement);
  root.render(
    <ProfilePanel
      readCapture={readCapture}
      {...(captureLive === undefined ? {} : { captureLive })}
      {...(onStartPlayAndRecord === undefined ? {} : { onStartPlayAndRecord })}
      {...(readStatus === undefined ? {} : { readStatus })}
    />,
  );
  return () => root.unmount();
}
