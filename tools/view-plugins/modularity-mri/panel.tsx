import type {
  AnalyzeTarget,
  ModularityMriReport,
  MriCapabilityEntry,
  MriCategory,
  MriFileEntry,
  MriPackageEntry,
  MriPluginBuildStatus,
  MriPluginCatalogEntry,
  MriPullChain,
  MriWasmFileReport,
} from '../../../packages/devkit/src/analyze/types.ts';
import {
  Button,
  Checkbox,
  EmptyState,
  InlineFeedback,
  LoadingState,
  PanelHeader,
  SearchField,
  Select,
  Spinner,
  Status,
  Toolbar,
  Tooltip,
} from '@forgeax/view-components';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getViewLocale, useDiagnosticTranslation } from '../i18n.ts';
import type { ModularityMriHost } from './frontend.ts';
import locales from './locales.json';
import {
  ANALYZE_TARGETS,
  buildTopologyIndex,
  buildTreemapRects,
  CATEGORY_ORDER,
  formatBytes,
  formatCachedTime,
  formatCategoryLabel,
  formatGroupLabel,
  formatKindLabel,
  formatNumber,
  formatPct,
  formatRealmLabel,
  formatTierLabel,
  localizeDuplicateWarning,
  type MriNormalizedError,
  normalizeMriError,
  sortByField,
  type TopologyFilter,
  type TopologyIndex,
  type TreemapInputItem,
  validateMriReport,
} from './model.ts';
import './style.css';
import { ModularityTopology } from './topology.tsx';

export type MriTextKey = keyof typeof locales.en;

type ActiveTab = 'overview' | 'topology' | 'attribution';
type AttrSubTab = 'capabilities' | 'packages' | 'files';
type Phase = 'idle' | 'loading-cache' | 'running';
type ByteMode = 'raw' | 'gzip';
type TreemapMode = 'files' | 'packages';

type Selection =
  | { readonly kind: 'plugin'; readonly id: string }
  | { readonly kind: 'capability'; readonly id: string }
  | { readonly kind: 'package'; readonly name: string }
  | { readonly kind: 'file'; readonly path: string }
  | null;

interface ReportMeta {
  readonly source: 'cache' | 'run' | 'file';
  readonly cachedAt?: string;
  readonly durationMs?: number;
  readonly fileName?: string;
}

const CAT_COLOR: Record<MriCategory, string> = {
  js: 'var(--fx-mri-cat-js)',
  wasm: 'var(--fx-mri-cat-wasm)',
  asset: 'var(--fx-mri-cat-asset)',
  shader: 'var(--fx-mri-cat-shader)',
  font: 'var(--fx-mri-cat-font)',
  html: 'var(--fx-mri-cat-html)',
  other: 'var(--fx-mri-cat-other)',
};

const KIND_COLOR: Record<string, string> = {
  engine: 'var(--fx-mri-cat-js)',
  npm: 'var(--fx-mri-cat-shader)',
  project: 'var(--fx-mri-cat-asset)',
  virtual: 'var(--fx-mri-cat-other)',
};

const DEFAULT_FILTER: TopologyFilter = {
  domain: 'all',
  realm: 'all',
  status: 'all',
  tier: 'all',
  query: '',
};

const STATUS_LABEL_KEY: Record<MriPluginBuildStatus, MriTextKey> = {
  kernel: 'statusKernel',
  'bundled-eager': 'statusBundledEager',
  'bundled-lazy': 'statusBundledLazy',
  pruned: 'statusPruned',
  unsupported: 'statusUnsupported',
};

function makeTranslator() {
  const catalog = getViewLocale() === 'zh' ? locales.zh : locales.en;
  return (key: MriTextKey, vars?: Record<string, string | number>): string => {
    const message = catalog[key];
    return vars
      ? message.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ''))
      : message;
  };
}

function PullChainView({
  pullChain,
  t,
}: {
  readonly pullChain: MriPullChain | undefined;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  if (!pullChain || pullChain.hops.length === 0) {
    return <p className="fx-mri-muted" style={{ margin: 0 }}>{t('pullChainEmpty')}</p>;
  }
  const hops = pullChain.hops;
  const appendTarget = hops[hops.length - 1] !== pullChain.target;
  return (
    <div className="fx-mri-chain" data-mri-pull-chain="true">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
        <span>{t('pullChainTitle')}</span>
        <span className={`fx-mri-badge ${pullChain.dynamic ? 'fx-mri-badge--bundled-lazy' : 'fx-mri-badge--kernel'}`}>
          {pullChain.dynamic ? t('importDynamic') : t('importStatic')}
        </span>
      </div>
      {hops.map((hop, idx) => (
        <div key={`${idx}:${hop}`} className="fx-mri-chain-step">
          <span className="fx-mri-chain-arrow">{idx === 0 ? t('pullChainEntry') : '->'}</span>
          <span>{hop}</span>
        </div>
      ))}
      {appendTarget && (
        <div className="fx-mri-chain-step">
          <span className="fx-mri-chain-arrow">{'->'}</span>
          <strong>{pullChain.target}</strong>
        </div>
      )}
    </div>
  );
}

function PluginInspectorBody({
  plugin,
  index,
  onSelectPlugin,
  t,
}: {
  readonly plugin: MriPluginCatalogEntry;
  readonly index: TopologyIndex | null;
  readonly onSelectPlugin: (id: string) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  const locale = getViewLocale();
  const dependents = index?.dependents.get(plugin.id) ?? [];
  const fallbackPeers =
    plugin.fallbackGroup && index
      ? (index.byFallbackGroup.get(plugin.fallbackGroup) ?? []).filter((p) => p.id !== plugin.id)
      : [];
  return (
    <>
      <div className="fx-mri-inspector-title">
        <span className="fx-mri-mono" style={{ wordBreak: 'break-all' }}>{plugin.id}</span>
        <span className={`fx-mri-badge fx-mri-badge--${plugin.status}`}>{t(STATUS_LABEL_KEY[plugin.status])}</span>
      </div>
      {plugin.summary && <p className="fx-mri-muted" style={{ margin: 0 }}>{plugin.summary}</p>}
      <dl className="fx-mri-kv">
        <dt>{t('packageLabel')}</dt>
        <dd className="fx-mri-mono">{plugin.packageName}</dd>
        <dt>{t('sourcePath')}</dt>
        <dd className="fx-mri-mono">{plugin.sourcePath}</dd>
        <dt>{t('tierRealmLabel')}</dt>
        <dd className="fx-mri-mono">{formatTierLabel(plugin.tier ?? 'domain', locale)} / {formatRealmLabel(plugin.realm, locale)}</dd>
        <dt>{t('colRaw')}</dt>
        <dd className="fx-mri-mono">{formatBytes(plugin.rawBytes)}</dd>
      </dl>
      {plugin.capabilities.length > 0 && (
        <div>
          <p className="fx-mri-section-label">{t('capabilities')}</p>
          <div className="fx-mri-chips">
            {plugin.capabilities.map((cap) => (
              <span key={cap} className="fx-mri-chip">{cap}</span>
            ))}
          </div>
        </div>
      )}
      {plugin.unsupportedCapabilities && plugin.unsupportedCapabilities.length > 0 && (
        <div>
          <p className="fx-mri-section-label">{t('unsupportedCapabilities')}</p>
          <div className="fx-mri-chips">
            {plugin.unsupportedCapabilities.map((cap) => (
              <span key={cap} className="fx-mri-badge fx-mri-badge--unsupported">{cap}</span>
            ))}
          </div>
        </div>
      )}
      {plugin.dependsOn.length > 0 && (
        <div>
          <p className="fx-mri-section-label">{t('dependsOn')}</p>
          <div className="fx-mri-chips">
            {plugin.dependsOn.map((id) => (
              <button key={id} type="button" className="fx-mri-chip" onClick={() => onSelectPlugin(id)}>
                {id}
              </button>
            ))}
          </div>
        </div>
      )}
      {dependents.length > 0 && (
        <div>
          <p className="fx-mri-section-label">{t('dependents')}</p>
          <div className="fx-mri-chips">
            {dependents.map((id) => (
              <button key={id} type="button" className="fx-mri-chip" onClick={() => onSelectPlugin(id)}>
                {id}
              </button>
            ))}
          </div>
        </div>
      )}
      {plugin.fallbackGroup && (
        <div>
          <p className="fx-mri-section-label">
            {t('fallbackSiblings', { group: plugin.fallbackGroup })}
          </p>
          <div className="fx-mri-chips">
            {fallbackPeers.map((peer) => (
              <button
                key={peer.id}
                type="button"
                className="fx-mri-chip"
                onClick={() => onSelectPlugin(peer.id)}
              >
                {peer.id}
              </button>
            ))}
          </div>
        </div>
      )}
      <PullChainView pullChain={plugin.pullChain} t={t} />
    </>
  );
}

function FileInspectorBody({
  file,
  wasmReport,
  locale,
  onJumpToWasm,
  t,
}: {
  readonly file: MriFileEntry;
  readonly wasmReport: MriWasmFileReport | undefined;
  readonly locale: string;
  readonly onJumpToWasm: (path: string) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  const isBundleBin = file.category === 'asset' && file.path.endsWith('.bin');
  const topModules = (file.topModules ?? []).slice().sort((a, b) => b.rawBytes - a.rawBytes).slice(0, 5);
  return (
    <aside className="fx-mri-inspector" data-mri-inspector="file">
      <div className="fx-mri-inspector-title">
        <span className="fx-mri-mono" style={{ wordBreak: 'break-all' }}>{file.path}</span>
        <span className="fx-mri-badge">{formatCategoryLabel(file.category, locale)}</span>
      </div>
      <p className="fx-mri-muted fx-mri-mono" style={{ margin: 0 }}>
        {formatBytes(file.rawBytes)} raw · {formatBytes(file.gzipBytes)} gzip
        {file.isEntry ? ` · ${t('entryBadge')}` : ''}
      </p>
      {wasmReport ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <p className="fx-mri-muted" style={{ margin: 0 }}>
            {t('wasmInspectorSummary', {
              sections: wasmReport.sections.length,
              debug:
                wasmReport.debugNameBytes === 0
                  ? t('wasmStripped')
                  : t('wasmDebugBytes', { bytes: formatBytes(wasmReport.debugNameBytes) }),
            })}
          </p>
          <div>
            <Button
              size="compact"
              variant="primary"
              data-mri-jump-wasm="true"
              onClick={() => onJumpToWasm(file.path)}
            >
              {t('wasmJumpButton')}
            </Button>
          </div>
        </div>
      ) : (
        <div>
          <p className="fx-mri-section-label">{isBundleBin ? t('topAssetsTitle') : t('topModulesTitle')}</p>
          {topModules.length === 0 ? (
            <p className="fx-mri-muted" style={{ margin: 0 }}>{t('topModulesEmpty')}</p>
          ) : (
            <div className="fx-mri-table-wrap" data-mri-top-modules="true">
              <table className="fx-mri-table">
                <tbody>
                  {topModules.map((mod) => (
                    <tr key={mod.id}>
                      <td className="fx-mri-mono" style={{ fontSize: '11px', wordBreak: 'break-all' }}>{mod.id}</td>
                      <td className="is-num fx-mri-mono">{formatBytes(mod.rawBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}

function SharedInspector({
  report,
  index,
  selection,
  onSelectPlugin,
  onJumpToWasm,
  t,
}: {
  readonly report: ModularityMriReport;
  readonly index: TopologyIndex | null;
  readonly selection: Selection;
  readonly onSelectPlugin: (id: string) => void;
  readonly onJumpToWasm: (path: string) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  if (!selection) {
    return (
      <aside className="fx-mri-inspector" data-mri-inspector="empty">
        <h3 className="fx-mri-inspector-title">{t('inspectorTitle')}</h3>
        <p className="fx-mri-muted" style={{ margin: 0 }}>{t('inspectorEmpty')}</p>
      </aside>
    );
  }
  if (selection.kind === 'plugin') {
    const plugin = index?.byPluginId.get(selection.id);
    if (!plugin) return null;
    return (
      <aside className="fx-mri-inspector" data-mri-inspector="plugin">
        <PluginInspectorBody
          plugin={plugin}
          index={index}
          onSelectPlugin={onSelectPlugin}
          t={t}
        />
      </aside>
    );
  }
  const locale = getViewLocale();
  if (selection.kind === 'capability') {
    const cap: MriCapabilityEntry | undefined = report.capabilities.find((c) => c.id === selection.id);
    if (!cap) return null;
    return (
      <aside className="fx-mri-inspector" data-mri-inspector="capability">
        <div className="fx-mri-inspector-title">
          <span className="fx-mri-mono">{cap.id}</span>
          <span className={`fx-mri-badge ${cap.status === 'bundled' ? 'fx-mri-badge--bundled-eager' : 'fx-mri-badge--pruned'}`}>
            {cap.status === 'pruned' ? t('statusPrunedZero') : t('attrBundled')}
          </span>
        </div>
        <p className="fx-mri-muted" style={{ margin: 0 }}>
          {cap.displayName} · {formatGroupLabel(cap.group, locale)} · {formatBytes(cap.rawBytes)} · {t('filesUnit', { count: formatNumber(cap.fileCount) })}
        </p>
        <PullChainView pullChain={cap.pullChain} t={t} />
      </aside>
    );
  }
  if (selection.kind === 'package') {
    const pkg: MriPackageEntry | undefined = report.packages.find((p) => p.name === selection.name);
    if (!pkg) return null;
    return (
      <aside className="fx-mri-inspector" data-mri-inspector="package">
        <div className="fx-mri-inspector-title">
          <span className="fx-mri-mono" style={{ wordBreak: 'break-all' }}>{pkg.name}</span>
          <span className={`fx-mri-badge ${pkg.used ? 'fx-mri-badge--bundled-eager' : 'fx-mri-badge--pruned'}`}>
            {pkg.used ? t('attrUsed') : t('attrUnused')}
          </span>
        </div>
        <p className="fx-mri-muted fx-mri-mono" style={{ margin: 0 }}>
          {formatKindLabel(pkg.kind, locale)} · {t('modsUnit', { count: formatNumber(pkg.moduleCount) })} · {formatBytes(pkg.rawBytes)} raw ({t('rawPreMinifySuffix')}) / {formatBytes(pkg.gzipBytesEst)} gzip {t('estSuffix')}
        </p>
        {pkg.chunks.length > 0 && (
          <div>
            <p className="fx-mri-section-label">{t('chunksTitle', { count: pkg.chunks.length })}</p>
            <div className="fx-mri-chips">
              {pkg.chunks.map((chunk) => (
                <span key={chunk} className="fx-mri-chip">{chunk}</span>
              ))}
            </div>
          </div>
        )}
        <PullChainView pullChain={pkg.pullChain} t={t} />
      </aside>
    );
  }
  const file: MriFileEntry | undefined = report.files.find((f) => f.path === selection.path);
  if (!file) return null;
  const wasmReport =
    file.category === 'wasm' ? report.wasm.find((w) => w.path === file.path) : undefined;
  return (
    <FileInspectorBody
      file={file}
      wasmReport={wasmReport}
      locale={locale}
      onJumpToWasm={onJumpToWasm}
      t={t}
    />
  );
}

function WasmBreakdownCard({
  wasmFiles,
  focusedWasmPath,
  t,
}: {
  readonly wasmFiles: readonly MriWasmFileReport[];
  readonly focusedWasmPath: string | null;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  const totalDebugBytes = wasmFiles.reduce((sum, file) => sum + file.debugNameBytes, 0);
  useEffect(() => {
    if (!focusedWasmPath) return;
    const node = [...document.querySelectorAll<HTMLElement>('[data-mri-wasm-path]')].find(
      (el) => el.dataset.mriWasmPath === focusedWasmPath,
    );
    node?.scrollIntoView({ block: 'center' });
  }, [focusedWasmPath]);

  return (
    <section className="fx-mri-card" data-mri-wasm="true" data-mri-wasm-debug-total={totalDebugBytes}>
      <div className="fx-mri-card-head">
        <h3 className="fx-mri-card-title">{t('wasmTitle')}</h3>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
          {totalDebugBytes > 0 && (
            <span className="fx-mri-badge fx-mri-badge--warn">
              {t('wasmDebugTotal', { bytes: formatBytes(totalDebugBytes) })}
            </span>
          )}
          <span className="fx-mri-mono fx-mri-muted">{wasmFiles.length}</span>
        </div>
      </div>
      {wasmFiles.length === 0 ? (
        <p className="fx-mri-muted" style={{ margin: 0 }}>{t('wasmEmpty')}</p>
      ) : (
        wasmFiles.map((file) => {
          const sections = file.sections.slice().sort((a, b) => b.rawBytes - a.rawBytes);
          const total = Math.max(1, file.rawBytes);
          const isFocused = focusedWasmPath === file.path;
          return (
            <div
              key={file.path}
              data-mri-wasm-path={file.path}
              className={isFocused ? 'fx-mri-wasm-block is-focused' : 'fx-mri-wasm-block'}
            >
              <div className="fx-mri-card-head" style={{ marginBottom: 6 }}>
                <span className="fx-mri-mono" style={{ fontSize: '12px', fontWeight: 600 }}>{file.path}</span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className="fx-mri-mono fx-mri-muted">
                    {formatBytes(file.rawBytes)} / {formatBytes(file.gzipBytes)} gzip
                  </span>
                  {file.debugNameBytes === 0 ? (
                    <span className="fx-mri-badge fx-mri-badge--ok">{t('wasmStripped')}</span>
                  ) : (
                    <span className="fx-mri-badge fx-mri-badge--warn">
                      {t('wasmDebugBytes', { bytes: formatBytes(file.debugNameBytes) })}
                    </span>
                  )}
                </div>
              </div>
              <svg viewBox="0 0 600 18" style={{ width: '100%', height: 18, display: 'block', marginBottom: 8 }} aria-label={file.path}>
                {sections.reduce<{ x: number; nodes: React.ReactNode[] }>(
                  (acc, sec, idx) => {
                    const w = Math.max(1, (sec.rawBytes / total) * 600);
                    const isDebug = sec.name === 'custom (name)';
                    const fill = isDebug ? 'var(--fx-mri-cat-font)' : idx % 2 === 0 ? 'var(--fx-mri-cat-wasm)' : 'var(--fx-mri-cat-js)';
                    acc.nodes.push(
                      <rect key={`${sec.id}:${sec.name}`} x={acc.x} y={0} width={w} height={18} fill={fill}>
                        <title>{`${sec.name}: ${formatBytes(sec.rawBytes)} (${sec.sharePct.toFixed(1)}%)`}</title>
                      </rect>,
                    );
                    acc.x += w;
                    return acc;
                  },
                  { x: 0, nodes: [] },
                ).nodes}
              </svg>
              <div className="fx-mri-table-wrap">
                <table className="fx-mri-table">
                  <thead>
                    <tr>
                      <th>{t('wasmSection')}</th>
                      <th className="is-num">{t('wasmBytes')}</th>
                      <th className="is-num">{t('wasmShare')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sections.map((sec) => {
                      const isDebug = sec.name === 'custom (name)';
                      return (
                        <tr key={`${sec.id}:${sec.name}`} className={isDebug ? 'is-warn-row' : undefined}>
                          <td className="fx-mri-mono">{sec.name}</td>
                          <td className="is-num fx-mri-mono">{formatBytes(sec.rawBytes)}</td>
                          <td className="is-num fx-mri-mono">{sec.sharePct.toFixed(1)}%</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          );
        })
      )}
    </section>
  );
}

function RuntimeProbeCard({
  runtime,
  totalRawBytes,
  t,
}: {
  readonly runtime: ModularityMriReport['runtime'];
  readonly totalRawBytes: number;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  if (!runtime) {
    return (
      <section className="fx-mri-card" data-mri-runtime="absent">
        <div className="fx-mri-card-head">
          <h3 className="fx-mri-card-title">{t('runtimeTitle')}</h3>
          <Status tone="info" pill>{t('staticOnly')}</Status>
        </div>
        <p className="fx-mri-muted" style={{ margin: 0 }}>{t('runtimeNotRun')}</p>
      </section>
    );
  }
  const hasErrors = runtime.consoleErrors.length > 0 || runtime.pageErrors.length > 0;
  const overEmitted = runtime.bootWireRawBytes > totalRawBytes && totalRawBytes > 0;
  return (
    <section className="fx-mri-card" data-mri-runtime="present">
      <div className="fx-mri-card-head">
        <h3 className="fx-mri-card-title">{t('runtimeTitle')}</h3>
        <Status tone="success" pill>{t('runtimeCaptured')}</Status>
      </div>
      <div className="fx-mri-runtime-grid">
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('runtimeWireRaw')}</div>
          <div className="fx-mri-kpi-value">{formatBytes(runtime.bootWireRawBytes)}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('runtimeWireGzip')}</div>
          <div className="fx-mri-kpi-value">{formatBytes(runtime.bootWireGzipBytes)}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('runtimeRequests')}</div>
          <div className="fx-mri-kpi-value">{formatNumber(runtime.requestCount)}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('runtimeConsoleErrors')}</div>
          <div className="fx-mri-kpi-value">{runtime.consoleErrors.length}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('runtimePageErrors')}</div>
          <div className="fx-mri-kpi-value">{runtime.pageErrors.length}</div>
        </div>
        {overEmitted && (
          <div style={{ gridColumn: '1 / -1' }} data-mri-runtime-over="true">
            <InlineFeedback
              tone="warning"
              title={t('runtimeWireOverTitle', {
                ratio: (runtime.bootWireRawBytes / totalRawBytes).toFixed(2),
              })}
            >
              {t('runtimeWireOverNote', {
                wire: formatBytes(runtime.bootWireRawBytes),
                total: formatBytes(totalRawBytes),
              })}
            </InlineFeedback>
          </div>
        )}
        {runtime.repeatedUrls && runtime.repeatedUrls.length > 0 && (
          <div style={{ gridColumn: '1 / -1' }} data-mri-runtime-repeated="true">
            <p className="fx-mri-section-label">
              {t('runtimeRepeatedTitle', { count: runtime.repeatedUrls.length })}
            </p>
            <p className="fx-mri-muted" style={{ margin: '0 0 6px' }}>
              {t('runtimeRepeatedNote')}
            </p>
            <div className="fx-mri-table-wrap">
              <table className="fx-mri-table">
                <thead>
                  <tr>
                    <th>{t('runtimeRepeatedUrl')}</th>
                    <th className="is-num">{t('runtimeRepeatedCount')}</th>
                    <th className="is-num">{t('runtimeRepeatedUnit')}</th>
                    <th className="is-num">{t('runtimeRepeatedTotal')}</th>
                    <th className="is-num">{t('runtimeRepeatedWasted')}</th>
                  </tr>
                </thead>
                <tbody>
                  {runtime.repeatedUrls.map((row) => (
                    <tr key={row.url}>
                      <td className="fx-mri-mono" style={{ wordBreak: 'break-all' }}>{row.url}</td>
                      <td className="is-num fx-mri-mono">{formatNumber(row.count)}x</td>
                      <td className="is-num fx-mri-mono">{formatBytes(row.unitBytes)}</td>
                      <td className="is-num fx-mri-mono">{formatBytes(row.totalRawBytes)}</td>
                      <td className="is-num fx-mri-mono">{formatBytes(row.repeatedRawBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {runtime.renderPasses && runtime.renderPasses.length > 0 && (
          <div style={{ gridColumn: '1 / -1' }}>
            <p className="fx-mri-section-label">{t('runtimePasses')}</p>
            <div className="fx-mri-chips">
              {runtime.renderPasses.map((pass) => (
                <span key={pass} className="fx-mri-chip">{pass}</span>
              ))}
            </div>
          </div>
        )}
        {runtime.pluginTree !== undefined && (
          <details style={{ gridColumn: '1 / -1' }} data-mri-plugin-tree="true">
            <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 12 }}>
              {t('runtimePluginTree')}
            </summary>
            <pre className="fx-mri-pre">{JSON.stringify(runtime.pluginTree, null, 2)}</pre>
          </details>
        )}
        {hasErrors && (
          <div style={{ gridColumn: '1 / -1' }}>
            <InlineFeedback tone="error" title={t('runtimeConsoleErrors')}>
              <ul className="fx-mri-list">
                {[...runtime.consoleErrors, ...runtime.pageErrors].map((msg, i) => (
                  <li key={`${i}:${msg}`}>{msg}</li>
                ))}
              </ul>
            </InlineFeedback>
          </div>
        )}
      </div>
    </section>
  );
}

function OverviewView({
  report,
  selection,
  focusedWasmPath,
  onSelect,
  t,
}: {
  readonly report: ModularityMriReport;
  readonly selection: Selection;
  readonly focusedWasmPath: string | null;
  readonly onSelect: (next: Selection) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  const [byteMode, setByteMode] = useState<ByteMode>('raw');
  const [treemapMode, setTreemapMode] = useState<TreemapMode>('files');
  const s = report.summary;
  const fallbackPeers = s.fallbackPeers ?? [];
  const totalMetric = byteMode === 'raw' ? s.totalRawBytes : s.totalGzipBytes;

  const treemapRects = useMemo(() => {
    const items: TreemapInputItem[] =
      treemapMode === 'files'
        ? report.files.map((file) => ({
            id: file.path,
            label: file.path.split('/').at(-1) ?? file.path,
            group: file.category,
            value: byteMode === 'raw' ? file.rawBytes : file.gzipBytes,
          }))
        : report.packages
            .filter((pkg) => pkg.used && pkg.rawBytes > 0)
            .map((pkg) => ({
              id: pkg.name,
              label: pkg.name.replace(/^@forgeax\/(?:engine-)?/, ''),
              group: pkg.kind,
              value: byteMode === 'raw' ? pkg.rawBytes : pkg.gzipBytesEst,
            }));
    return buildTreemapRects(items, 920, 260, 64);
  }, [report, treemapMode, byteMode]);

  const locale = getViewLocale();
  const cov = report.architecture?.coverage;
  const warningLabel =
    s.duplicateModuleWarnings.length === 1
      ? t('warningOne')
      : t('warningMany', { count: s.duplicateModuleWarnings.length });
  const peerLabel =
    fallbackPeers.length === 1
      ? t('peerOne')
      : t('peerMany', { count: fallbackPeers.length });

  return (
    <div className="fx-mri-main" data-mri-view="overview">
      <div className="fx-mri-kpis">
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('kpiTotal')}</div>
          <div className="fx-mri-kpi-value" data-mri-kpi="total-raw">{formatBytes(s.totalRawBytes)}</div>
          <div className="fx-mri-kpi-note" data-mri-kpi="total-gzip">
            {t('kpiTotalNote', { gzip: formatBytes(s.totalGzipBytes), files: formatNumber(s.totalFiles) })}
          </div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('kpiEnginePkgs')}</div>
          <div className="fx-mri-kpi-value">{s.enginePackagesUsed} / {s.enginePackagesTotal}</div>
          <div className="fx-mri-kpi-note">{t('kpiEnginePkgsNote', { unused: s.enginePackagesUnused })}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('kpiCaps')}</div>
          <div className="fx-mri-kpi-value">{s.capabilitiesBundled}</div>
          <div className="fx-mri-kpi-note">{t('kpiCapsNote', { pruned: s.capabilitiesPruned })}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('kpiPlugins')}</div>
          <div className="fx-mri-kpi-value">{cov ? formatNumber(cov.totalPlugins) : '—'}</div>
          <div className="fx-mri-kpi-note" data-mri-kpi="plugins-note">
            {cov
              ? t('kpiPluginsNote', {
                  kernel: cov.kernelCount,
                  eager: cov.bundledEagerCount,
                  lazy: cov.bundledLazyCount,
                  pruned: cov.prunedCount,
                  unsupported: cov.unsupportedCount,
                })
              : t('kpiPluginsUnavailable')}
          </div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('kpiWarnings')}</div>
          <div className="fx-mri-kpi-value">
            {s.duplicateModuleWarnings.length} / {fallbackPeers.length}
          </div>
          <div className="fx-mri-kpi-note">
            {t('kpiWarningsNote', { warnings: warningLabel, peers: peerLabel })}
          </div>
        </div>
      </div>

      {s.duplicateModuleWarnings.length > 0 && (
        <div data-mri-duplicates="true">
          <InlineFeedback
            tone="warning"
            title={t('dupWarningsTitle', { count: s.duplicateModuleWarnings.length })}
          >
            <ul className="fx-mri-list">
              {s.duplicateModuleWarnings.map((warning) => (
                <li key={warning}>{localizeDuplicateWarning(warning, t)}</li>
              ))}
            </ul>
          </InlineFeedback>
        </div>
      )}

      {fallbackPeers.length > 0 && (
        <div data-mri-fallback-peers="true">
          <InlineFeedback
            tone="info"
            title={t('fallbackPeersTitle', { count: fallbackPeers.length })}
          >
            <p className="fx-mri-muted" style={{ margin: '2px 0 4px' }}>{t('fallbackPeersNote')}</p>
            <ul className="fx-mri-list">
              {fallbackPeers.map((peer) => (
                <li key={`${peer.fallbackGroup}:${peer.stem}`}>
                  {t('fallbackPeerRow', {
                    group: peer.fallbackGroup,
                    stem: peer.stem,
                    peers: peer.peers.map((p) => `${p.path} ${formatBytes(p.rawBytes)}`).join(', '),
                  })}
                </li>
              ))}
            </ul>
          </InlineFeedback>
        </div>
      )}

      <section className="fx-mri-card">
        <div className="fx-mri-card-head">
          <h3 className="fx-mri-card-title">{t('catBreakdown')}</h3>
          <div className="fx-mri-seg" role="group" aria-label={t('catBreakdown')}>
            <button
              type="button"
              className={byteMode === 'raw' ? 'is-active' : undefined}
              onClick={() => setByteMode('raw')}
            >
              {t('catRaw')}
            </button>
            <button
              type="button"
              className={byteMode === 'gzip' ? 'is-active' : undefined}
              onClick={() => setByteMode('gzip')}
            >
              {t('catGzip')}
            </button>
          </div>
        </div>
        <div className="fx-mri-stack-bar">
          {CATEGORY_ORDER.map((cat) => {
            const entry = s.byCategory[cat];
            const val = byteMode === 'raw' ? entry.rawBytes : entry.gzipBytes;
            if (val <= 0 || totalMetric <= 0) return null;
            const pct = (val / totalMetric) * 100;
            return (
              <div
                key={cat}
                className="fx-mri-stack-seg"
                style={{ width: `${pct}%`, background: CAT_COLOR[cat] }}
                title={`${cat}: ${formatBytes(val)} (${pct.toFixed(1)}%)`}
              >
                {pct >= 7 ? `${cat} ${pct.toFixed(0)}%` : ''}
              </div>
            );
          })}
        </div>
        <div className="fx-mri-legend">
          {CATEGORY_ORDER.map((cat) => {
            const entry = s.byCategory[cat];
            const val = byteMode === 'raw' ? entry.rawBytes : entry.gzipBytes;
            return (
              <span key={cat} className="fx-mri-legend-item">
                <span className="fx-mri-swatch" style={{ background: CAT_COLOR[cat] }} />
                <span>{formatCategoryLabel(cat, locale)}:</span>
                <span className="fx-mri-mono">{formatBytes(val)}</span>
              </span>
            );
          })}
        </div>
      </section>

      <section className="fx-mri-card">
        <div className="fx-mri-card-head">
          <h3 className="fx-mri-card-title">{t('treemapTitle')}</h3>
          <div className="fx-mri-seg" role="group" aria-label={t('treemapTitle')}>
            <button
              type="button"
              className={treemapMode === 'files' ? 'is-active' : undefined}
              data-mri-treemap-toggle="files"
              onClick={() => setTreemapMode('files')}
            >
              {t('treemapFiles')}
            </button>
            <button
              type="button"
              className={treemapMode === 'packages' ? 'is-active' : undefined}
              data-mri-treemap-toggle="packages"
              onClick={() => setTreemapMode('packages')}
            >
              {t('treemapPackages')}
            </button>
          </div>
        </div>
        {treemapRects.length === 0 ? (
          <p className="fx-mri-muted" style={{ margin: 0 }}>{t('treemapEmpty')}</p>
        ) : (
          <div className="fx-mri-svg-wrap">
            <svg viewBox="0 0 920 260" role="img" aria-label={t('treemapTitle')} data-mri-treemap={treemapMode}>
              <defs>
                {treemapRects.map((rect, idx) => (
                  <clipPath key={`clip:${rect.id}`} id={`fx-mri-tm-clip-${idx}`}>
                    <rect
                      x={rect.x + 2}
                      y={rect.y + 2}
                      width={Math.max(0, rect.width - 4)}
                      height={Math.max(0, rect.height - 4)}
                    />
                  </clipPath>
                ))}
              </defs>
              {treemapRects.map((rect, idx) => {
                const isSelected =
                  (treemapMode === 'files' && selection?.kind === 'file' && selection.path === rect.id) ||
                  (treemapMode === 'packages' && selection?.kind === 'package' && selection.name === rect.id);
                const fill =
                  treemapMode === 'files'
                    ? (CAT_COLOR[rect.group as MriCategory] ?? 'var(--fx-mri-cat-other)')
                    : (KIND_COLOR[rect.group] ?? 'var(--fx-mri-cat-other)');
                const maxChars = Math.max(1, Math.floor((rect.width - 14) / 6.8));
                const shortLabel =
                  rect.label.length > maxChars
                    ? `${rect.label.slice(0, Math.max(1, maxChars - 1))}…`
                    : rect.label;
                return (
                  <g
                    key={rect.id}
                    className={isSelected ? 'fx-mri-tm-cell is-selected' : 'fx-mri-tm-cell'}
                    onClick={() =>
                      onSelect(
                        treemapMode === 'files'
                          ? { kind: 'file', path: rect.id }
                          : { kind: 'package', name: rect.id },
                      )
                    }
                  >
                    <rect x={rect.x} y={rect.y} width={rect.width} height={rect.height} fill={fill} fillOpacity={0.92} rx={2}>
                      <title>{`${rect.id} (${formatBytes(rect.value)})`}</title>
                    </rect>
                    {rect.width > 64 && rect.height > 26 && (
                      <g clipPath={`url(#fx-mri-tm-clip-${idx})`} style={{ pointerEvents: 'none' }}>
                        <text
                          x={rect.x + 6}
                          y={rect.y + 16}
                          fill="#ffffff"
                          fontSize={11}
                          fontWeight={600}
                        >
                          {shortLabel}
                        </text>
                        {rect.height > 42 && (
                          <text
                            x={rect.x + 6}
                            y={rect.y + 30}
                            fill="rgba(255,255,255,0.92)"
                            fontSize={10}
                          >
                            {formatBytes(rect.value)}
                          </text>
                        )}
                      </g>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </section>

      <WasmBreakdownCard wasmFiles={report.wasm} focusedWasmPath={focusedWasmPath} t={t} />
      <RuntimeProbeCard runtime={report.runtime} totalRawBytes={s.totalRawBytes} t={t} />
    </div>
  );
}

function AttributionFilterControls({
  subTab,
  statusFilter,
  groupFilter,
  capGroups,
  onStatusChange,
  onGroupChange,
  t,
}: {
  readonly subTab: AttrSubTab;
  readonly statusFilter: string;
  readonly groupFilter: string;
  readonly capGroups: readonly string[];
  readonly onStatusChange: (next: string) => void;
  readonly onGroupChange: (next: string) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  const locale = getViewLocale();
  if (subTab === 'capabilities') {
    return (
      <>
        <Select aria-label={t('colStatus')} value={statusFilter} onChange={(e) => onStatusChange(e.target.value)}>
          <option value="all">{t('attrAllStatus')}</option>
          <option value="bundled">{t('attrBundled')}</option>
          <option value="pruned">{t('attrPruned')}</option>
        </Select>
        <Select aria-label={t('colGroup')} value={groupFilter} onChange={(e) => onGroupChange(e.target.value)}>
          <option value="all">{t('attrAllGroups')}</option>
          {capGroups.map((g) => <option key={g} value={g}>{formatGroupLabel(g, locale)}</option>)}
        </Select>
      </>
    );
  }
  if (subTab === 'packages') {
    return (
      <>
        <Select aria-label={t('colStatus')} value={statusFilter} onChange={(e) => onStatusChange(e.target.value)}>
          <option value="all">{t('attrAllUsage')}</option>
          <option value="used">{t('attrUsed')}</option>
          <option value="unused">{t('attrUnused')}</option>
        </Select>
        <Select aria-label={t('colKind')} value={groupFilter} onChange={(e) => onGroupChange(e.target.value)}>
          <option value="all">{t('attrAllKinds')}</option>
          <option value="engine">{formatKindLabel('engine', locale)}</option>
          <option value="npm">{formatKindLabel('npm', locale)}</option>
          <option value="project">{formatKindLabel('project', locale)}</option>
          <option value="virtual">{formatKindLabel('virtual', locale)}</option>
        </Select>
      </>
    );
  }
  return (
    <Select aria-label={t('catCategory')} value={groupFilter} onChange={(e) => onGroupChange(e.target.value)}>
      <option value="all">{t('attrAllCategories')}</option>
      {CATEGORY_ORDER.map((c) => <option key={c} value={c}>{formatCategoryLabel(c, locale)}</option>)}
    </Select>
  );
}

function AttributionRows({
  subTab,
  filteredCaps,
  filteredPkgs,
  filteredFiles,
  selection,
  onSelect,
  onJumpToWasm,
  t,
}: {
  readonly subTab: AttrSubTab;
  readonly filteredCaps: readonly ModularityMriReport['capabilities'][number][];
  readonly filteredPkgs: readonly ModularityMriReport['packages'][number][];
  readonly filteredFiles: readonly ModularityMriReport['files'][number][];
  readonly selection: Selection;
  readonly onSelect: (next: Selection) => void;
  readonly onJumpToWasm: (path: string) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  const locale = getViewLocale();
  if (subTab === 'capabilities') {
    const maxCapBytes = Math.max(1, ...filteredCaps.map((c) => c.rawBytes));
    if (filteredCaps.length === 0) {
      return (
        <tr>
          <td colSpan={7} className="fx-mri-muted" style={{ textAlign: 'center', padding: 18 }}>
            {t('attrEmpty')}
          </td>
        </tr>
      );
    }
    return (
      <>
        {filteredCaps.map((cap) => {
          const selected = selection?.kind === 'capability' && selection.id === cap.id;
          return (
            <tr
              key={cap.id}
              data-mri-row={`cap:${cap.id}`}
              className={selected ? 'is-clickable is-selected' : 'is-clickable'}
              onClick={() => onSelect({ kind: 'capability', id: cap.id })}
            >
              <td>
                <div className="fx-mri-mono">{cap.id}</div>
                <div className="fx-mri-muted">{cap.displayName}</div>
              </td>
              <td>{formatGroupLabel(cap.group, locale)}</td>
              <td>
                <span className={`fx-mri-badge ${cap.status === 'bundled' ? 'fx-mri-badge--bundled-eager' : 'fx-mri-badge--pruned'}`}>
                  {cap.status === 'pruned' ? t('statusPrunedZero') : t('attrBundled')}
                </span>
              </td>
              <td className="is-num fx-mri-mono">{formatNumber(cap.fileCount)}</td>
              <td style={{ width: 90 }}>
                <div className="fx-mri-inline-bar">
                  <div style={{ width: `${(cap.rawBytes / maxCapBytes) * 100}%`, background: 'var(--fx-mri-cat-asset)' }} />
                </div>
              </td>
              <td className="is-num fx-mri-mono">{formatBytes(cap.rawBytes)}</td>
            </tr>
          );
        })}
      </>
    );
  }
  if (subTab === 'packages') {
    const maxPkgBytes = Math.max(1, ...filteredPkgs.map((p) => p.rawBytes));
    if (filteredPkgs.length === 0) {
      return (
        <tr>
          <td colSpan={7} className="fx-mri-muted" style={{ textAlign: 'center', padding: 18 }}>
            {t('attrEmpty')}
          </td>
        </tr>
      );
    }
    return (
      <>
        {filteredPkgs.map((pkg) => {
          const selected = selection?.kind === 'package' && selection.name === pkg.name;
          const loadBadge =
            pkg.used && pkg.pullChain !== undefined
              ? pkg.pullChain.dynamic
                ? { cls: 'fx-mri-badge--bundled-lazy', label: t('loadLazy') }
                : { cls: 'fx-mri-badge--kernel', label: t('loadEager') }
              : undefined;
          return (
            <tr
              key={pkg.name}
              data-mri-row={`pkg:${pkg.name}`}
              className={selected ? 'is-clickable is-selected' : 'is-clickable'}
              onClick={() => onSelect({ kind: 'package', name: pkg.name })}
            >
              <td className="fx-mri-mono">{pkg.name}</td>
              <td>{formatKindLabel(pkg.kind, locale)}</td>
              <td>
                <div style={{ display: 'inline-flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className={`fx-mri-badge ${pkg.used ? 'fx-mri-badge--bundled-eager' : 'fx-mri-badge--pruned'}`}>
                    {pkg.used ? t('attrUsed') : t('attrUnused')}
                  </span>
                  {loadBadge && (
                    <span className={`fx-mri-badge ${loadBadge.cls}`}>{loadBadge.label}</span>
                  )}
                </div>
              </td>
              <td className="is-num fx-mri-mono">{formatNumber(pkg.moduleCount)}</td>
              <td style={{ width: 90 }}>
                <div className="fx-mri-inline-bar">
                  <div style={{ width: `${(pkg.rawBytes / maxPkgBytes) * 100}%`, background: KIND_COLOR[pkg.kind] ?? 'var(--fx-mri-cat-other)' }} />
                </div>
              </td>
              <td className="is-num fx-mri-mono">{formatBytes(pkg.rawBytes)}</td>
              <td className="is-num fx-mri-mono">{formatBytes(pkg.gzipBytesEst)}</td>
            </tr>
          );
        })}
      </>
    );
  }
  const maxFileBytes = Math.max(1, ...filteredFiles.map((f) => f.rawBytes));
  if (filteredFiles.length === 0) {
    return (
      <tr>
        <td colSpan={7} className="fx-mri-muted" style={{ textAlign: 'center', padding: 18 }}>
          {t('attrEmpty')}
        </td>
      </tr>
    );
  }
  return (
    <>
      {filteredFiles.map((file) => {
        const selected = selection?.kind === 'file' && selection.path === file.path;
        return (
          <tr
            key={file.path}
            data-mri-row={`file:${file.path}`}
            className={selected ? 'is-clickable is-selected' : 'is-clickable'}
            onClick={() => {
              onSelect({ kind: 'file', path: file.path });
              if (file.category === 'wasm') onJumpToWasm(file.path);
            }}
          >
            <td className="fx-mri-mono">{file.path}</td>
            <td>{formatCategoryLabel(file.category, locale)}</td>
            <td className="is-num fx-mri-mono">{formatBytes(file.gzipBytes)}</td>
            <td style={{ width: 90 }}>
              <div className="fx-mri-inline-bar">
                <div style={{ width: `${(file.rawBytes / maxFileBytes) * 100}%`, background: CAT_COLOR[file.category] }} />
              </div>
            </td>
            <td className="is-num fx-mri-mono">{formatBytes(file.rawBytes)}</td>
          </tr>
        );
      })}
    </>
  );
}

function AttributionView({
  report,
  selection,
  query,
  onQueryChange,
  onSelect,
  onJumpToWasm,
  t,
}: {
  readonly report: ModularityMriReport;
  readonly selection: Selection;
  readonly query: string;
  readonly onQueryChange: (next: string) => void;
  readonly onSelect: (next: Selection) => void;
  readonly onJumpToWasm: (path: string) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  const [subTab, setSubTab] = useState<AttrSubTab>('capabilities');
  const [statusFilter, setStatusFilter] = useState('all');
  const [groupFilter, setGroupFilter] = useState('all');
  const [sortByTab, setSortByTab] = useState<
    Record<AttrSubTab, { readonly key: 'name' | 'rawBytes'; readonly dir: 1 | -1 }>
  >({
    capabilities: { key: 'rawBytes', dir: -1 },
    packages: { key: 'rawBytes', dir: -1 },
    files: { key: 'rawBytes', dir: -1 },
  });
  const { key: sortKey, dir: sortDir } = sortByTab[subTab];

  const toggleSort = (key: 'name' | 'rawBytes') => {
    setSortByTab((prev) => {
      const current = prev[subTab];
      const next =
        current.key === key
          ? { key, dir: (current.dir === 1 ? -1 : 1) as 1 | -1 }
          : { key, dir: (key === 'name' ? 1 : -1) as 1 | -1 };
      return { ...prev, [subTab]: next };
    });
  };
  const q = query.trim().toLowerCase();

  const capGroups = useMemo(
    () => [...new Set(report.capabilities.map((c) => c.group))].sort(),
    [report.capabilities],
  );

  const filteredCaps = useMemo(() => {
    const rows = report.capabilities.filter((cap) => {
      if (statusFilter !== 'all' && cap.status !== statusFilter) return false;
      if (groupFilter !== 'all' && cap.group !== groupFilter) return false;
      if (!q) return true;
      return cap.id.toLowerCase().includes(q) || cap.displayName.toLowerCase().includes(q);
    });
    return sortByField(rows, sortDir, (r) => (sortKey === 'name' ? r.id : r.rawBytes), (r) => r.id);
  }, [report.capabilities, statusFilter, groupFilter, q, sortKey, sortDir]);

  const filteredPkgs = useMemo(() => {
    const rows = report.packages.filter((pkg) => {
      if (statusFilter === 'used' && !pkg.used) return false;
      if (statusFilter === 'unused' && pkg.used) return false;
      if (groupFilter !== 'all' && pkg.kind !== groupFilter) return false;
      if (!q) return true;
      return pkg.name.toLowerCase().includes(q);
    });
    return sortByField(rows, sortDir, (r) => (sortKey === 'name' ? r.name : r.rawBytes), (r) => r.name);
  }, [report.packages, statusFilter, groupFilter, q, sortKey, sortDir]);

  const filteredFiles = useMemo(() => {
    const rows = report.files.filter((file) => {
      if (groupFilter !== 'all' && file.category !== groupFilter) return false;
      if (!q) return true;
      return file.path.toLowerCase().includes(q);
    });
    return sortByField(rows, sortDir, (r) => (sortKey === 'name' ? r.path : r.rawBytes), (r) => r.path);
  }, [report.files, groupFilter, q, sortKey, sortDir]);

  const switchSub = (next: AttrSubTab) => {
    setSubTab(next);
    setStatusFilter('all');
    setGroupFilter('all');
  };

  return (
    <div className="fx-mri-main" data-mri-view="attribution">
      <Toolbar className="fx-mri-filter-bar">
        <div className="fx-mri-seg" role="group" aria-label={t('tabAttribution')}>
          <button
            type="button"
            className={subTab === 'capabilities' ? 'is-active' : undefined}
            data-mri-attr-tab="capabilities"
            onClick={() => switchSub('capabilities')}
          >
            {t('attrCapabilities')} ({report.capabilities.length})
          </button>
          <button
            type="button"
            className={subTab === 'packages' ? 'is-active' : undefined}
            data-mri-attr-tab="packages"
            onClick={() => switchSub('packages')}
          >
            {t('attrPackages')} ({report.packages.length})
          </button>
          <button
            type="button"
            className={subTab === 'files' ? 'is-active' : undefined}
            data-mri-attr-tab="files"
            onClick={() => switchSub('files')}
          >
            {t('attrFiles')} ({report.files.length})
          </button>
        </div>

        <AttributionFilterControls
          subTab={subTab}
          statusFilter={statusFilter}
          groupFilter={groupFilter}
          capGroups={capGroups}
          onStatusChange={setStatusFilter}
          onGroupChange={setGroupFilter}
          t={t}
        />

        <SearchField
          label={t('attrSearch')}
          clearLabel={t('clearSearch')}
          placeholder={t('attrSearch')}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onClear={() => onQueryChange('')}
        />
      </Toolbar>

      <div className="fx-mri-card" style={{ padding: 0 }}>
        {subTab === 'packages' && (
          <p className="fx-mri-table-note" data-mri-packages-preminify-note="true">
            {t('packagesRawNote')}
          </p>
        )}
        <div className="fx-mri-table-wrap fx-mri-attr-table-wrap" style={{ border: 0 }}>
          <table className="fx-mri-table">
            <thead>
              <tr>
                <th className="is-sortable" onClick={() => toggleSort('name')}>{t('colName')}</th>
                <th>{subTab === 'packages' ? t('colKind') : subTab === 'files' ? t('catCategory') : t('colGroup')}</th>
                {subTab !== 'files' && <th>{t('colStatus')}</th>}
                <th className="is-num">{subTab === 'packages' ? t('colMods') : subTab === 'files' ? t('colGzip') : t('colFiles')}</th>
                <th>{t('colSize')}</th>
                <th className="is-sortable is-num" onClick={() => toggleSort('rawBytes')}>
                  {subTab === 'packages' ? (
                    <Tooltip content={t('packagesRawNote')} placement="bottom">
                      <span>{t('colRawPreMinify')}</span>
                    </Tooltip>
                  ) : (
                    t('colRaw')
                  )}
                </th>
                {subTab === 'packages' && <th className="is-num">{t('colGzipEst')}</th>}
              </tr>
            </thead>
            <tbody>
              <AttributionRows
                subTab={subTab}
                filteredCaps={filteredCaps}
                filteredPkgs={filteredPkgs}
                filteredFiles={filteredFiles}
                selection={selection}
                onSelect={onSelect}
                onJumpToWasm={onJumpToWasm}
                t={t}
              />
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function MriHeaderBar({
  target,
  runtimeAllowed,
  runtimeProbe,
  phase,
  report,
  metaBadge,
  fileInputRef,
  onTargetChange,
  onRuntimeChange,
  onRun,
  onCancel,
  onFileSelected,
  t,
}: {
  readonly target: AnalyzeTarget;
  readonly runtimeAllowed: boolean;
  readonly runtimeProbe: boolean;
  readonly phase: Phase;
  readonly report: ModularityMriReport | null;
  readonly metaBadge: string | undefined;
  readonly fileInputRef: React.RefObject<HTMLInputElement | null>;
  readonly onTargetChange: (next: AnalyzeTarget) => void;
  readonly onRuntimeChange: (checked: boolean) => void;
  readonly onRun: () => void;
  readonly onCancel: () => void;
  readonly onFileSelected: (file?: File) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  return (
    <PanelHeader
      className="fx-mri-header"
      start={
        <div className="fx-mri-controls">
          <label className="fx-mri-control-label">
            <span>{t('target')}</span>
            <Select
              aria-label={t('target')}
              value={target}
              disabled={phase === 'running'}
              onChange={(e) => onTargetChange(e.target.value as AnalyzeTarget)}
            >
              {ANALYZE_TARGETS.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </Select>
          </label>
          <Tooltip content={t('runtimeDisabledHint')} disabled={runtimeAllowed} placement="bottom">
            <span className="fx-mri-checkbox-wrap">
              <Checkbox
                label={t('runtimeProbe')}
                checked={runtimeAllowed && runtimeProbe}
                disabled={!runtimeAllowed || phase === 'running'}
                onChange={(e) => onRuntimeChange(e.target.checked)}
              />
            </span>
          </Tooltip>
          {phase === 'running' ? (
            <Button size="compact" variant="danger" onClick={onCancel}>
              {t('cancel')}
            </Button>
          ) : (
            <Button size="compact" variant="primary" data-mri-run="true" onClick={onRun}>
              {t('runAnalysis')}
            </Button>
          )}
          <Button size="compact" onClick={() => fileInputRef.current?.click()}>
            {t('openJson')}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json"
            hidden
            onChange={(e) => {
              onFileSelected(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
        </div>
      }
      end={
        <div className="fx-mri-meta">
          {report && (
            <>
              <Status tone={report.runtime ? 'success' : 'info'} pill>
                {report.runtime ? t('runtimeCaptured') : t('staticOnly')}
              </Status>
              <span className="fx-mri-badge">{report.schemaVersion}</span>
            </>
          )}
          {metaBadge && <span className="fx-mri-mono">{metaBadge}</span>}
        </div>
      }
    />
  );
}

function MriErrorBanner({
  error,
  copied,
  onDismiss,
  onCopy,
  t,
}: {
  readonly error: MriNormalizedError;
  readonly copied: boolean;
  readonly onDismiss: () => void;
  readonly onCopy: (command: string) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  const feedbackTitle = error.busy
    ? t('errorBusyTitle')
    : error.aborted
      ? t('errorAbortedTitle')
      : error.code === 'diagnostics-project-required'
        ? t('errorProjectTitle')
        : t('errorFailedTitle');

  return (
    <div className="fx-mri-feedback-wrap" data-mri-error={error.code}>
      <InlineFeedback
        tone={error.aborted ? 'info' : error.busy ? 'warning' : 'error'}
        title={`${feedbackTitle} (${error.code})`}
        action={
          <Button size="compact" variant="quiet" onClick={onDismiss}>
            {t('dismiss')}
          </Button>
        }
      >
        <div>{error.hint}</div>
        {error.command && !error.busy && !error.aborted && (
          <div className="fx-mri-command">
            <code>{error.command}</code>
            <Button size="compact" onClick={() => onCopy(error.command ?? '')}>
              {copied ? t('copied') : t('copyCommand')}
            </Button>
          </div>
        )}
      </InlineFeedback>
    </div>
  );
}

function MriReportWorkspace({
  report,
  topologyIndex,
  activeTab,
  selection,
  focusedWasmPath,
  topoFilter,
  attrQuery,
  onTabChange,
  onSelect,
  onJumpToWasm,
  onTopoFilterChange,
  onAttrQueryChange,
  t,
}: {
  readonly report: ModularityMriReport;
  readonly topologyIndex: ReturnType<typeof buildTopologyIndex> | null;
  readonly activeTab: ActiveTab;
  readonly selection: Selection;
  readonly focusedWasmPath: string | null;
  readonly topoFilter: TopologyFilter;
  readonly attrQuery: string;
  readonly onTabChange: (next: ActiveTab) => void;
  readonly onSelect: (next: Selection) => void;
  readonly onJumpToWasm: (path: string) => void;
  readonly onTopoFilterChange: (next: TopologyFilter) => void;
  readonly onAttrQueryChange: (next: string) => void;
  readonly t: ReturnType<typeof makeTranslator>;
}) {
  return (
    <>
      <div className="fx-mri-tabs" role="tablist" aria-label={t('title')}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'overview'}
          className={activeTab === 'overview' ? 'fx-mri-tab is-active' : 'fx-mri-tab'}
          data-mri-tab="overview"
          onClick={() => onTabChange('overview')}
        >
          {t('tabOverview')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'topology'}
          className={activeTab === 'topology' ? 'fx-mri-tab is-active' : 'fx-mri-tab'}
          data-mri-tab="topology"
          onClick={() => onTabChange('topology')}
        >
          {t('tabTopology')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'attribution'}
          className={activeTab === 'attribution' ? 'fx-mri-tab is-active' : 'fx-mri-tab'}
          data-mri-tab="attribution"
          onClick={() => onTabChange('attribution')}
        >
          {t('tabAttribution')}
        </button>
      </div>

      <div className="fx-mri-body">
        {activeTab === 'overview' && (
          <OverviewView
            report={report}
            selection={selection}
            focusedWasmPath={focusedWasmPath}
            onSelect={onSelect}
            t={t}
          />
        )}
        {activeTab === 'topology' && (
          <ModularityTopology
            report={report}
            index={topologyIndex}
            selectedPluginId={selection?.kind === 'plugin' ? selection.id : null}
            filter={topoFilter}
            onFilterChange={onTopoFilterChange}
            onSelectPlugin={(id) => onSelect(id ? { kind: 'plugin', id } : null)}
            t={t}
          />
        )}
        {activeTab === 'attribution' && (
          <AttributionView
            report={report}
            selection={selection}
            query={attrQuery}
            onQueryChange={onAttrQueryChange}
            onSelect={onSelect}
            onJumpToWasm={onJumpToWasm}
            t={t}
          />
        )}
        <SharedInspector
          report={report}
          index={topologyIndex}
          selection={selection}
          onSelectPlugin={(id) => onSelect({ kind: 'plugin', id })}
          onJumpToWasm={onJumpToWasm}
          t={t}
        />
      </div>
    </>
  );
}

function buildMetaBadge(
  meta: ReportMeta | null,
  report: ModularityMriReport | null,
  locale: string,
  t: ReturnType<typeof makeTranslator>,
): string | undefined {
  if (meta?.cachedAt) return t('cachedLabel', { time: formatCachedTime(meta.cachedAt, locale) });
  if (report) return t('generatedLabel', { time: formatCachedTime(report.generatedAt, locale) });
  return undefined;
}

export function ModularityMriPanel({ host }: { readonly host: ModularityMriHost }) {
  useDiagnosticTranslation();
  const locale = getViewLocale();
  const t = makeTranslator();

  const [target, setTarget] = useState<AnalyzeTarget>('browser');
  const [runtimeProbe, setRuntimeProbe] = useState(false);
  const [report, setReport] = useState<ModularityMriReport | null>(null);
  const [meta, setMeta] = useState<ReportMeta | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<MriNormalizedError | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [activeTab, setActiveTab] = useState<ActiveTab>('overview');
  const [selection, setSelection] = useState<Selection>(null);
  const [focusedWasmPath, setFocusedWasmPath] = useState<string | null>(null);
  const [topoFilter, setTopoFilter] = useState<TopologyFilter>(DEFAULT_FILTER);
  const [attrQuery, setAttrQuery] = useState('');
  const [copied, setCopied] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const skipCacheTargetRef = useRef<AnalyzeTarget | null>(null);
  const runtimeAllowed = target === 'browser';

  useEffect(() => {
    if (!runtimeAllowed && runtimeProbe) setRuntimeProbe(false);
  }, [runtimeAllowed, runtimeProbe]);

  useEffect(() => {
    if (phase !== 'running') {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 500);
    return () => clearInterval(timer);
  }, [phase]);

  useEffect(() => {
    if (skipCacheTargetRef.current === target) {
      skipCacheTargetRef.current = null;
      return;
    }
    const controller = new AbortController();
    let active = true;
    setReport(null);
    setMeta(null);
    setSelection(null);
    setError(null);
    setPhase('loading-cache');
    void host.readCached(target, controller.signal).then((outcome) => {
      if (!active || controller.signal.aborted) return;
      setPhase('idle');
      if (!outcome.ok) {
        if (outcome.error.code !== 'diagnostics-project-required' && outcome.error.code !== 'analyze-aborted') {
          setError(outcome.error);
        }
        return;
      }
      if (outcome.report) {
        setReport(outcome.report);
        setMeta({
          source: 'cache',
          ...(outcome.cachedAt === undefined ? {} : { cachedAt: outcome.cachedAt }),
        });
        setError(null);
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [host, target]);

  useEffect(() => () => {
    abortRef.current?.abort();
  }, []);

  const topologyIndex = useMemo(() => (report ? buildTopologyIndex(report) : null), [report]);

  async function runAnalysis() {
    if (phase === 'running') return;
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase('running');
    setError(null);
    setCopied(false);
    const outcome = await host.runAnalysis(target, runtimeAllowed && runtimeProbe, controller.signal);
    if (abortRef.current === controller) abortRef.current = null;
    setPhase('idle');
    if (!outcome.ok) {
      setError(outcome.error);
      return;
    }
    setReport(outcome.report);
    setMeta({
      source: 'run',
      ...(outcome.cachedAt === undefined ? {} : { cachedAt: outcome.cachedAt }),
      ...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
    });
    setSelection(null);
  }

  async function openJsonFile(file?: File) {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const validated = validateMriReport(parsed);
      if (!validated.ok) {
        setError(normalizeMriError({ code: validated.code, hint: validated.hint }, target, false, host.projectRoot()));
        return;
      }
      setReport(validated.report);
      if (validated.report.target !== target) {
        skipCacheTargetRef.current = validated.report.target;
        setTarget(validated.report.target);
      }
      setMeta({ source: 'file', fileName: file.name });
      setError(null);
      setSelection(null);
    } catch (cause) {
      setError(
        normalizeMriError(
          { code: 'analyze-invalid-report', hint: cause instanceof Error ? cause.message : String(cause) },
          target,
          false,
          host.projectRoot(),
        ),
      );
    }
  }

  const jumpToWasm = (path: string) => {
    setSelection({ kind: 'file', path });
    setFocusedWasmPath(path);
    setActiveTab('overview');
  };

  const statusAttr = report ? 'loaded' : phase === 'loading-cache' ? 'loading' : 'empty';

  return (
    <div className="fx-mri" data-mri-status={statusAttr}>
      <MriHeaderBar
        target={target}
        runtimeAllowed={runtimeAllowed}
        runtimeProbe={runtimeProbe}
        phase={phase}
        report={report}
        metaBadge={buildMetaBadge(meta, report, locale, t)}
        fileInputRef={fileInputRef}
        onTargetChange={setTarget}
        onRuntimeChange={setRuntimeProbe}
        onRun={() => void runAnalysis()}
        onCancel={() => abortRef.current?.abort()}
        onFileSelected={(file) => void openJsonFile(file)}
        t={t}
      />

      {phase === 'running' && (
        <div className="fx-mri-progress" role="status">
          <Spinner label={t('runningElapsed', { seconds: elapsedSec })} />
          <span>{t('runningElapsed', { seconds: elapsedSec })}</span>
        </div>
      )}

      {error && (
        <MriErrorBanner
          error={error}
          copied={copied}
          onDismiss={() => setError(null)}
          onCopy={(cmd) => void navigator.clipboard?.writeText(cmd).then(() => setCopied(true))}
          t={t}
        />
      )}

      {!report && phase === 'loading-cache' && <LoadingState title={t('loadingCache')} />}

      {!report && phase !== 'loading-cache' && (
        <EmptyState
          title={t('emptyTitle')}
          description={t('emptyDesc')}
          action={<Button onClick={() => fileInputRef.current?.click()}>{t('openJson')}</Button>}
        />
      )}

      {report && (
        <MriReportWorkspace
          report={report}
          topologyIndex={topologyIndex}
          activeTab={activeTab}
          selection={selection}
          focusedWasmPath={focusedWasmPath}
          topoFilter={topoFilter}
          attrQuery={attrQuery}
          onTabChange={(next) => {
            setActiveTab(next);
            if (next !== 'overview') setFocusedWasmPath(null);
          }}
          onSelect={(next) => {
            setSelection(next);
            if (next?.kind !== 'file' || !report.wasm.some((w) => w.path === next.path)) {
              setFocusedWasmPath(null);
            }
          }}
          onJumpToWasm={jumpToWasm}
          onTopoFilterChange={setTopoFilter}
          onAttrQueryChange={setAttrQuery}
          t={t}
        />
      )}
    </div>
  );
}
