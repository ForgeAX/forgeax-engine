import type {
  ModularityMriReport,
  MriPluginBuildStatus,
  MriPluginCatalogEntry,
} from '../../../packages/devkit/src/analyze/types.ts';
import {
  Button,
  EmptyState,
  SearchField,
  Select,
  Status,
  Toolbar,
} from '@forgeax/view-components';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getViewLocale } from '../i18n.ts';
import {
  computeFocusedEdges,
  type FocusedEdgeKind,
  focusedNeighborIds,
  formatBytes,
  formatDomainLabel,
  formatNumber,
  formatRealmLabel,
  formatTierLabel,
  matchesTopologyFilter,
  targetToProfileId,
  type TopologyFilter,
  type TopologyIndex,
} from './model.ts';
import type { MriTextKey } from './panel.tsx';

interface EdgeLine {
  readonly key: string;
  readonly d: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly kind: FocusedEdgeKind;
}

function buildEdgeGeometry(ra: DOMRect, rb: DOMRect, stageRect: DOMRect) {
  const ax = ra.left - stageRect.left + ra.width / 2;
  const ay = ra.top - stageRect.top + ra.height / 2;
  const bx = rb.left - stageRect.left + rb.width / 2;
  const by = rb.top - stageRect.top + rb.height / 2;
  const dx = bx - ax;
  const dy = by - ay;
  if (Math.abs(dx) >= Math.abs(dy)) {
    const dir = dx >= 0 ? 1 : -1;
    const x1 = ax + dir * (ra.width / 2);
    const x2 = bx - dir * (rb.width / 2);
    const mx = (x1 + x2) / 2;
    return { x1, y1: ay, x2, y2: by, d: `M ${x1} ${ay} C ${mx} ${ay}, ${mx} ${by}, ${x2} ${by}` };
  }
  const dir = dy >= 0 ? 1 : -1;
  const y1 = ay + dir * (ra.height / 2);
  const y2 = by - dir * (rb.height / 2);
  const curveOffset = Math.min(48, Math.max(20, Math.abs(y2 - y1) * 0.35));
  const cx = Math.max(ax, bx) + curveOffset;
  return { x1: ax, y1, x2: bx, y2, d: `M ${ax} ${y1} C ${cx} ${y1}, ${cx} ${y2}, ${bx} ${y2}` };
}

const EDGE_COLOR_VAR: Record<FocusedEdgeKind, string> = {
  dependsOn: 'var(--fx-mri-edge-dep)',
  dependent: 'var(--fx-mri-edge-rev)',
  child: 'var(--fx-mri-edge-child)',
  fallback: 'var(--fx-mri-edge-fallback)',
};

const STATUS_LABEL_KEY: Record<MriPluginBuildStatus, MriTextKey> = {
  kernel: 'statusKernel',
  'bundled-eager': 'statusBundledEager',
  'bundled-lazy': 'statusBundledLazy',
  pruned: 'statusPruned',
  unsupported: 'statusUnsupported',
};

function PluginNodeButton({
  plugin,
  selected,
  focused,
  isNeighbor,
  dimmed,
  t,
  onSelect,
  onHover,
  registerRef,
}: {
  readonly plugin: MriPluginCatalogEntry;
  readonly selected: boolean;
  readonly focused: boolean;
  readonly isNeighbor: boolean;
  readonly dimmed: boolean;
  readonly t: (key: MriTextKey, vars?: Record<string, string | number>) => string;
  readonly onSelect: (id: string) => void;
  readonly onHover: (id: string | null) => void;
  readonly registerRef: (id: string, node: HTMLButtonElement | null) => void;
}) {
  const cls = [
    'fx-mri-pnode',
    `fx-mri-pnode--${plugin.status}`,
    focused || selected ? 'is-focused' : '',
    !focused && isNeighbor ? 'is-neighbor' : '',
    dimmed ? 'is-dimmed' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <button
      ref={(el) => registerRef(plugin.id, el)}
      type="button"
      className={cls}
      data-mri-plugin={plugin.id}
      data-mri-status={plugin.status}
      aria-pressed={selected}
      title={`${plugin.displayName || plugin.id}\n${plugin.id}\n${plugin.packageName} · ${plugin.realm}`}
      onClick={() => onSelect(plugin.id)}
      onMouseEnter={() => onHover(plugin.id)}
      onMouseLeave={() => onHover(null)}
    >
      <span className="fx-mri-pnode-name">{plugin.displayName || plugin.id}</span>
      <span className="fx-mri-pnode-meta fx-mri-mono">
        <span>{t(STATUS_LABEL_KEY[plugin.status])}</span>
        <span>{formatBytes(plugin.rawBytes)}</span>
      </span>
    </button>
  );
}

export function ModularityTopology({
  report,
  index,
  selectedPluginId,
  filter,
  onFilterChange,
  onSelectPlugin,
  t,
}: {
  readonly report: ModularityMriReport;
  readonly index: TopologyIndex | null;
  readonly selectedPluginId: string | null;
  readonly filter: TopologyFilter;
  readonly onFilterChange: (next: TopologyFilter) => void;
  readonly onSelectPlugin: (id: string | null) => void;
  readonly t: (key: MriTextKey, vars?: Record<string, string | number>) => string;
}) {
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [edgeLines, setEdgeLines] = useState<readonly EdgeLine[]>([]);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const registerRef = useCallback((id: string, node: HTMLButtonElement | null) => {
    if (node) nodeRefs.current.set(id, node);
    else nodeRefs.current.delete(id);
  }, []);

  const focusId = hoverId ?? selectedPluginId;
  const focusedEdges = useMemo(
    () => (index ? computeFocusedEdges(index, focusId) : []),
    [index, focusId],
  );
  const neighborIds = useMemo(
    () => focusedNeighborIds(focusId, focusedEdges),
    [focusId, focusedEdges],
  );

  // Measure only the currently focused node and its direct neighbors (never all nodes).
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage || focusedEdges.length === 0) {
      setEdgeLines([]);
      return;
    }
    const measure = () => {
      const stageRect = stage.getBoundingClientRect();
      if (stageRect.width <= 0 || stageRect.height <= 0) return;
      const lines: EdgeLine[] = [];
      for (const edge of focusedEdges) {
        const a = nodeRefs.current.get(edge.from);
        const b = nodeRefs.current.get(edge.to);
        if (!a || !b) continue;
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const geom = buildEdgeGeometry(ra, rb, stageRect);
        lines.push({
          key: `${edge.kind}:${edge.from}->${edge.to}`,
          ...geom,
          kind: edge.kind,
        });
      }
      setEdgeLines(lines);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [focusedEdges, filter]);

  if (!report.architecture || !index) {
    return (
      <div className="fx-mri-card">
        <EmptyState title={t('topoMissingTitle')} description={t('topoMissingDesc')} />
      </div>
    );
  }

  const locale = getViewLocale();
  const coverage = report.architecture.coverage;
  const activeProfileId = targetToProfileId(report.target);
  const filteredKernel = index.kernelPlugins.filter((p) => matchesTopologyFilter(p, filter));
  const filteredLanes = index.domainLanes
    .map((lane) => ({
      domain: lane.domain,
      plugins: lane.plugins.filter((p) => matchesTopologyFilter(p, filter)),
    }))
    .filter((lane) => lane.plugins.length > 0);
  const hasMatches = filteredKernel.length > 0 || filteredLanes.length > 0;

  return (
    <div className="fx-mri-main" data-mri-view="topology">
      <div className="fx-mri-coverage-strip" data-mri-coverage-total={coverage.totalPlugins}>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('topoCoverageTotal')}</div>
          <div className="fx-mri-kpi-value">{formatNumber(coverage.totalPlugins)}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('topoCoverageSideEffects')}</div>
          <div className="fx-mri-kpi-value">
            {formatNumber(coverage.sideEffectsFalseCount)} / {formatNumber(coverage.totalPackages)}
          </div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('topoCoverageEdges')}</div>
          <div className="fx-mri-kpi-value">{formatNumber(coverage.addonDependencyEdges)}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('topoCoverageDescriptors')}</div>
          <div className="fx-mri-kpi-value">{formatNumber(coverage.packagesWithDescriptors)}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('topoCoverageKernelBytes')}</div>
          <div className="fx-mri-kpi-value">{formatBytes(coverage.kernelBytes)}</div>
        </div>
        <div className="fx-mri-kpi">
          <div className="fx-mri-kpi-label">{t('topoCoveragePluginBytes')}</div>
          <div className="fx-mri-kpi-value">{formatBytes(coverage.pluginBytes)}</div>
        </div>
      </div>

      <Toolbar className="fx-mri-filter-bar">
        <Select
          aria-label={t('topoFilterDomain')}
          value={filter.domain}
          onChange={(e) => onFilterChange({ ...filter, domain: e.target.value })}
        >
          <option value="all">{t('topoFilterDomain')}</option>
          {index.domains.map((domain) => (
            <option key={domain} value={domain}>
              {formatDomainLabel(domain, locale)}
            </option>
          ))}
        </Select>
        <Select
          aria-label={t('topoFilterRealm')}
          value={filter.realm}
          onChange={(e) => onFilterChange({ ...filter, realm: e.target.value })}
        >
          <option value="all">{t('topoFilterRealm')}</option>
          {index.realms.map((realm) => (
            <option key={realm} value={realm}>
              {formatRealmLabel(realm, locale)}
            </option>
          ))}
        </Select>
        <Select
          aria-label={t('topoFilterStatus')}
          value={filter.status}
          onChange={(e) => onFilterChange({ ...filter, status: e.target.value })}
        >
          <option value="all">{t('topoFilterStatus')}</option>
          {index.statuses.map((status) => (
            <option key={status} value={status}>
              {t(STATUS_LABEL_KEY[status])}
            </option>
          ))}
        </Select>
        <Select
          aria-label={t('topoFilterTier')}
          value={filter.tier}
          onChange={(e) => onFilterChange({ ...filter, tier: e.target.value })}
        >
          <option value="all">{t('topoFilterTier')}</option>
          {index.tiers.map((tier) => (
            <option key={tier} value={tier}>
              {formatTierLabel(tier, locale)}
            </option>
          ))}
        </Select>
        <SearchField
          label={t('topoSearch')}
          clearLabel={t('clearSearch')}
          placeholder={t('topoSearch')}
          value={filter.query}
          onChange={(e) => onFilterChange({ ...filter, query: e.target.value })}
          onClear={() => onFilterChange({ ...filter, query: '' })}
        />
        {selectedPluginId !== null && (
          <Button size="compact" variant="quiet" onClick={() => onSelectPlugin(null)}>
            {t('topoClearFocus')}
          </Button>
        )}
      </Toolbar>

      <p className="fx-mri-muted" style={{ margin: 0 }}>
        {t('topoEdgeLegend')}
      </p>

      <div className="fx-mri-topo-stage" ref={stageRef}>
        <svg
          className="fx-mri-topo-svg"
          data-mri-edge-count={edgeLines.length}
          aria-hidden="true"
        >
          {edgeLines.map((line) => (
            <g key={line.key} data-mri-edge-kind={line.kind}>
              <path
                d={line.d}
                fill="none"
                stroke={EDGE_COLOR_VAR[line.kind]}
                strokeWidth={line.kind === 'fallback' ? 2 : 1.75}
                strokeDasharray={line.kind === 'fallback' ? '5 3' : line.kind === 'child' ? '2 2' : undefined}
                strokeOpacity={0.88}
              />
              <circle cx={line.x1} cy={line.y1} r={3} fill={EDGE_COLOR_VAR[line.kind]} />
              <circle cx={line.x2} cy={line.y2} r={3} fill={EDGE_COLOR_VAR[line.kind]} />
            </g>
          ))}
        </svg>

        <section className="fx-mri-band fx-mri-band--kernel">
          <div className="fx-mri-band-head">
            <span>{t('topoKernelPkgs')}</span>
            <span className="fx-mri-mono fx-mri-muted">
              {index.kernelPackages.length} · {formatBytes(coverage.kernelBytes)}
            </span>
          </div>
          <div className="fx-mri-kernel-grid">
            {index.kernelPackages.map((pkgName) => {
              const pkg = index.pkgByName.get(pkgName);
              return (
                <div key={pkgName} className="fx-mri-kernel-card">
                  <span className="fx-mri-mono" style={{ fontSize: '11.5px', fontWeight: 600 }}>
                    {pkgName}
                  </span>
                  <span className="fx-mri-mono fx-mri-muted" style={{ fontSize: '11px' }}>
                    {pkg ? formatBytes(pkg.rawBytes) : '0 B'}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        {filteredKernel.length > 0 && (
          <section className="fx-mri-band fx-mri-band--l0">
            <div className="fx-mri-band-head">
              <span>{t('topoL0')}</span>
              <span className="fx-mri-mono fx-mri-muted">{filteredKernel.length}</span>
            </div>
            <div className="fx-mri-plugin-grid">
              {filteredKernel.map((plugin) => (
                <PluginNodeButton
                  key={plugin.id}
                  plugin={plugin}
                  selected={selectedPluginId === plugin.id}
                  focused={focusId === plugin.id}
                  isNeighbor={neighborIds.has(plugin.id)}
                  dimmed={focusId !== null && !neighborIds.has(plugin.id)}
                  t={t}
                  onSelect={(id) => onSelectPlugin(id)}
                  onHover={setHoverId}
                  registerRef={registerRef}
                />
              ))}
            </div>
          </section>
        )}

        {filteredLanes.length > 0 && (
          <section className="fx-mri-band">
            <div className="fx-mri-band-head">
              <span>{t('topoL1')}</span>
              <span className="fx-mri-mono fx-mri-muted">
                {filteredLanes.reduce((sum, lane) => sum + lane.plugins.length, 0)}
              </span>
            </div>
            <div className="fx-mri-domain-grid">
              {filteredLanes.map((lane) => (
                <div key={lane.domain} className="fx-mri-band">
                  <div className="fx-mri-band-head">
                    <span>{formatDomainLabel(lane.domain, locale)}</span>
                    <span className="fx-mri-mono fx-mri-muted">{lane.plugins.length}</span>
                  </div>
                  <div className="fx-mri-plugin-grid">
                    {lane.plugins.map((plugin) => (
                      <PluginNodeButton
                        key={plugin.id}
                        plugin={plugin}
                        selected={selectedPluginId === plugin.id}
                        focused={focusId === plugin.id}
                        isNeighbor={neighborIds.has(plugin.id)}
                        dimmed={focusId !== null && !neighborIds.has(plugin.id)}
                        t={t}
                        onSelect={(id) => onSelectPlugin(id)}
                        onHover={setHoverId}
                        registerRef={registerRef}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {!hasMatches && (
          <div className="fx-mri-card">
            <EmptyState title={t('topoNoMatch')} description={t('topoEdgeLegend')} />
          </div>
        )}

        {index.undescribedPackages.length > 0 && (
          <section className="fx-mri-band">
            <div className="fx-mri-band-head">
              <span>{t('topoUndescribed')}</span>
              <span className="fx-mri-mono fx-mri-muted">{index.undescribedPackages.length}</span>
            </div>
            <div className="fx-mri-undescribed-strip">
              {index.undescribedPackages.map((pkg) => (
                <span key={pkg.name} className="fx-mri-undescribed-pkg">
                  {pkg.name} · {formatBytes(pkg.rawBytes)}
                </span>
              ))}
            </div>
          </section>
        )}
      </div>

      <section className="fx-mri-card">
        <div className="fx-mri-card-head">
          <h3 className="fx-mri-card-title">{t('topoMatrixTitle')}</h3>
          <Status tone="info" pill>
            {activeProfileId}
          </Status>
        </div>
        <div className="fx-mri-table-wrap">
          <table className="fx-mri-table" data-mri-matrix="true">
            <thead>
              <tr>
                <th>{t('topoMatrixTarget')}</th>
                <th className="is-num">{t('topoMatrixEligible')}</th>
                <th className="is-num">{t('topoMatrixPruned')}</th>
                <th>{t('topoMatrixNotable')}</th>
              </tr>
            </thead>
            <tbody>
              {report.architecture.targetMatrix.map((row) => {
                const active = row.target === activeProfileId;
                return (
                  <tr
                    key={row.target}
                    data-mri-matrix-target={row.target}
                    data-mri-matrix-active={active ? 'true' : undefined}
                    className={active ? 'fx-mri-matrix-row is-active-target' : 'fx-mri-matrix-row'}
                  >
                    <td>
                      <div className="fx-mri-mono" style={{ fontWeight: active ? 600 : 400 }}>
                        {row.target}
                      </div>
                      <div className="fx-mri-muted">{row.label}</div>
                    </td>
                    <td className="is-num fx-mri-mono">
                      {formatNumber(row.eligibleCount)} / {formatNumber(row.totalPlugins)}
                    </td>
                    <td className="is-num fx-mri-mono">{formatNumber(row.prunedCount)}</td>
                    <td className="fx-mri-mono" style={{ fontSize: '11px' }}>
                      {row.notablePruned.length > 0 ? row.notablePruned.join(', ') : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
