import { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type {
  ProfileFrameModel,
  ProfileModel,
  ProfilePhaseInvocationModel,
  ProfileSkipRecord,
} from '@forgeax/engine-profiler';
import { getViewLocale, useDiagnosticTranslation } from '../i18n.ts';
import type { LiveProfileOutcome } from './frontend.ts';
import {
  CHART_HEIGHT,
  CHART_WIDTH,
  computeProfileChartStats,
  DEFAULT_PROFILE_FRAME_LIMIT,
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
  return { rows, skips };
}

function LiveProfileGuidanceBanner({
  liveGuidance,
  copiedCommand,
  onCopyCommand,
  onDismiss,
}: {
  readonly liveGuidance: LiveGuidance;
  readonly copiedCommand: boolean;
  readonly onCopyCommand: (cmd: string) => void;
  readonly onDismiss: () => void;
}) {
  const t = useDiagnosticTranslation();
  return (
    <div className="fx-profile-guidance" role="status" data-profile-guidance="live">
      <div className="fx-profile-guidance-body">
        <strong>
          {liveGuidance.busy ? profilerText('liveRecordBusy') : t('liveRecordUnavailable')}
        </strong>{' '}
        <span>
          ({liveGuidance.code}): {liveGuidance.hint}
        </span>
        {!liveGuidance.busy && liveGuidance.startCommand && (
          <div className="fx-profile-command-row">
            <span>{t('liveRecordStartHint')}</span>
            <code>{liveGuidance.startCommand}</code>
            <button type="button" onClick={() => onCopyCommand(liveGuidance.startCommand ?? '')}>
              {copiedCommand ? t('copied') : t('copyCommand')}
            </button>
          </div>
        )}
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
  onClear,
}: {
  readonly selectedFrame: ProfileFrameModel;
  readonly frameBreakdown: FrameBreakdown;
  readonly onClear: () => void;
}) {
  const t = useDiagnosticTranslation();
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
          {selectedFrame.selfDurationMicros !== null && (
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
      ) : (
        <table>
          <thead>
            <tr>
              <th>{t('sourcePhase')}</th>
              <th>{t('startOffset')}</th>
              <th>{t('duration')}</th>
              <th>{t('selfDuration')}</th>
              <th>{t('shareOfFrame')}</th>
            </tr>
          </thead>
          <tbody>
            {frameBreakdown.rows.map(({ invocation, depth, offsetMicros, sharePct }) => (
              <tr key={invocation.recordIndex}>
                <td style={{ paddingLeft: `${10 + depth * 16}px` }}>
                  <span className="fx-profile-source">{invocation.source}</span> /{' '}
                  <span className="fx-profile-phase-name">{invocation.phase}</span>
                </td>
                <td className="fx-profile-mono">+{formatDuration(offsetMicros)}</td>
                <td className="fx-profile-mono">{formatDuration(invocation.durationMicros)}</td>
                <td className="fx-profile-mono">{formatDuration(invocation.selfDurationMicros)}</td>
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
  return (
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
          x={PAD_LEFT + 6}
          y={Math.max(PAD_TOP + 11, chartStats.budget60FpsY - 4)}
          textAnchor="start"
          className="fx-profile-budget-label"
        >
          {profilerText('budget60Fps')}
        </text>
      </g>

      {chartStats.p95Y !== null && chartStats.p95 !== null && (
        <g data-profile-p95-line="true">
          <line
            x1={PAD_LEFT}
            x2={CHART_WIDTH - PAD_RIGHT}
            y1={chartStats.p95Y}
            y2={chartStats.p95Y}
            className="fx-profile-p95-line"
          />
          <text
            x={CHART_WIDTH - PAD_RIGHT - 4}
            y={Math.max(PAD_TOP + 10, chartStats.p95Y - 4)}
            textAnchor="end"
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
  );
}

function ProfilePanel({
  readCapture,
  captureLive,
}: {
  readCapture: (bytes: string) => Result;
  captureLive?: (frameLimit: number) => Promise<LiveProfileOutcome>;
}) {
  const t = useDiagnosticTranslation();
  const [model, setModel] = useState<ProfileModel | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [frameLimit, setFrameLimit] = useState(DEFAULT_PROFILE_FRAME_LIMIT);
  const [recording, setRecording] = useState(false);
  const [liveGuidance, setLiveGuidance] = useState<LiveGuidance | null>(null);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [selectedFrameId, setSelectedFrameId] = useState<number | null>(null);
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
      const result = readCapture(await file.text());
      if (current !== generation.current) return;
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.hint}`);
      setModel(result.value);
      setName(file.name);
      setError(null);
      setSelectedFrameId(null);
    } catch (cause) {
      if (current === generation.current) {
        setModel(null);
        setSelectedFrameId(null);
        setError(String(cause));
      }
    }
  }

  async function recordLive() {
    if (!captureLive || recording) return;
    const current = ++generation.current;
    setRecording(true);
    setLiveGuidance(null);
    setCopiedCommand(false);
    setError(null);
    try {
      const outcome = await captureLive(frameLimit);
      if (current !== generation.current) return;
      if (!outcome.ok) {
        setLiveGuidance({
          code: outcome.code,
          hint: outcome.hint,
          ...(outcome.busy ? { busy: true } : {}),
          ...(!outcome.busy && outcome.startCommand !== undefined
            ? { startCommand: outcome.startCommand }
            : {}),
        });
        return;
      }
      setModel(outcome.model);
      setName(outcome.name);
      setSelectedFrameId(null);
    } catch (cause) {
      if (current === generation.current) {
        setLiveGuidance({
          code: 'profile-capture-failed',
          hint: cause instanceof Error ? cause.message : String(cause),
        });
      }
    } finally {
      if (current === generation.current) setRecording(false);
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

  const sortedPhases = useMemo(() => {
    if (!model) return [];
    return [...model.phases].sort(
      (a, b) =>
        (b.p95DurationMicros ?? -1) - (a.p95DurationMicros ?? -1) ||
        b.totalDurationMicros - a.totalDurationMicros,
    );
  }, [model]);

  return (
    <div className="fx-profile" data-profile-status={model ? 'loaded' : error ? 'error' : 'empty'}>
      <header>
        <h1>{t('profiler')}</h1>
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
                onClick={() => void recordLive()}
              >
                {recording ? t('recordingLive') : t('recordLive')}
              </button>
            </>
          )}
          <button type="button" onClick={() => input.current?.click()}>
            {t('openCapture')}
          </button>
          <input
            ref={input}
            type="file"
            accept=".json,.profile.json"
            hidden
            onChange={(event) => {
              void load(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
        </div>
      </header>

      {liveGuidance && (
        <LiveProfileGuidanceBanner
          liveGuidance={liveGuidance}
          copiedCommand={copiedCommand}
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
            <h2>{name}</h2>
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

          {selectedFrame && frameBreakdown && (
            <ProfileFrameDrilldown
              selectedFrame={selectedFrame}
              frameBreakdown={frameBreakdown}
              onClear={() => setSelectedFrameId(null)}
            />
          )}

          <table>
            <thead>
              <tr>
                <th>{t('sourcePhase')}</th>
                <th>{t('samples')}</th>
                <th>{t('skipped')}</th>
                <th>{t('avg')}</th>
                <th>P95</th>
                <th>{t('max')}</th>
                <th>{t('total')}</th>
              </tr>
            </thead>
            <tbody>
              {sortedPhases.map((phase, i) => {
                const avg =
                  phase.count > 0 ? phase.totalDurationMicros / phase.count : null;
                return (
                  <tr key={`${phase.source}:${phase.parentPhase ?? ''}:${phase.phase}:${i}`}>
                    <td>
                      <span className="fx-profile-source">{phase.source}</span> /{' '}
                      {phase.parentPhase ? (
                        <span className="fx-profile-muted">{phase.parentPhase} → </span>
                      ) : null}
                      <span className="fx-profile-phase-name">{phase.phase}</span>
                    </td>
                    <td className="fx-profile-mono">{phase.count}</td>
                    <td className="fx-profile-mono">{phase.skipCount}</td>
                    <td className="fx-profile-mono">{formatDuration(avg)}</td>
                    <td className="fx-profile-mono">
                      {formatDuration(phase.p95DurationMicros)}
                    </td>
                    <td className="fx-profile-mono">
                      {formatDuration(phase.callDuration.maxDurationMicros)}
                    </td>
                    <td className="fx-profile-mono">
                      {formatDuration(phase.totalDurationMicros)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

export function mountProfilerPanel({
  mountElement,
  readCapture,
  captureLive,
}: {
  mountElement: HTMLElement;
  readCapture: (bytes: string) => Result;
  captureLive?: (frameLimit: number) => Promise<LiveProfileOutcome>;
}) {
  const root = createRoot(mountElement);
  root.render(
    <ProfilePanel
      readCapture={readCapture}
      {...(captureLive === undefined ? {} : { captureLive })}
    />,
  );
  return () => root.unmount();
}
