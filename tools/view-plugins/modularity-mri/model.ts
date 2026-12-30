import type {
  AnalyzeTarget,
  ModularityMriReport,
  MriCategory,
  MriPackageEntry,
  MriPluginBuildStatus,
  MriPluginCatalogEntry,
  MriPluginDomain,
  MriPluginRealm,
  MriPluginTier,
  MriTargetProfileId,
} from '../../../packages/devkit/src/analyze/types.ts';

export const MODULARITY_MRI_SCHEMA_VERSION: ModularityMriReport['schemaVersion'] =
  'forgeax-modularity-mri/1';

export const CATEGORY_ORDER: readonly MriCategory[] = [
  'js',
  'wasm',
  'asset',
  'shader',
  'font',
  'html',
  'other',
];

export const ANALYZE_TARGETS: readonly AnalyzeTarget[] = ['browser', 'wechat', 'native'];

export const PLUGIN_STATUS_ORDER: readonly MriPluginBuildStatus[] = [
  'kernel',
  'bundled-eager',
  'bundled-lazy',
  'pruned',
  'unsupported',
];

export type MriValidationResult =
  | { readonly ok: true; readonly report: ModularityMriReport }
  | { readonly ok: false; readonly code: string; readonly hint: string };

export interface MriNormalizedError {
  readonly code: string;
  readonly hint: string;
  readonly busy: boolean;
  readonly aborted: boolean;
  readonly command?: string;
}

export interface TreemapInputItem {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly value: number;
  readonly secondaryValue?: number;
}

export interface TreemapRect {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly value: number;
  readonly secondaryValue?: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface TopologyDomainLane {
  readonly domain: MriPluginDomain;
  readonly plugins: readonly MriPluginCatalogEntry[];
}

export interface TopologyIndex {
  readonly kernelPackages: readonly string[];
  readonly kernelPlugins: readonly MriPluginCatalogEntry[];
  readonly domainLanes: readonly TopologyDomainLane[];
  readonly undescribedPackages: readonly MriPackageEntry[];
  readonly pkgByName: ReadonlyMap<string, MriPackageEntry>;
  readonly byPluginId: ReadonlyMap<string, MriPluginCatalogEntry>;
  readonly dependents: ReadonlyMap<string, readonly string[]>;
  readonly byFallbackGroup: ReadonlyMap<string, readonly MriPluginCatalogEntry[]>;
  readonly domains: readonly MriPluginDomain[];
  readonly realms: readonly MriPluginRealm[];
  readonly statuses: readonly MriPluginBuildStatus[];
  readonly tiers: readonly MriPluginTier[];
}

export interface TopologyFilter {
  readonly domain: string;
  readonly realm: string;
  readonly status: string;
  readonly tier: string;
  readonly query: string;
}

export type FocusedEdgeKind = 'dependsOn' | 'dependent' | 'child' | 'fallback';

export interface FocusedEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: FocusedEdgeKind;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTarget(value: unknown): value is AnalyzeTarget {
  return value === 'browser' || value === 'wechat' || value === 'native';
}

function hasValidProject(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.root === 'string'
  );
}

function hasValidSummary(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.totalFiles === 'number' &&
    typeof value.totalRawBytes === 'number' &&
    typeof value.totalGzipBytes === 'number' &&
    isRecord(value.byCategory) &&
    Array.isArray(value.duplicateModuleWarnings)
  );
}

function hasValidArchitecture(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  return (
    Array.isArray(value.kernelPackages) &&
    Array.isArray(value.plugins) &&
    isRecord(value.coverage) &&
    Array.isArray(value.targetMatrix)
  );
}

/** Validate the minimal runtime contract of a `forgeax-modularity-mri/1` JSON report. */
export function validateMriReport(value: unknown): MriValidationResult {
  if (!isRecord(value)) {
    return {
      ok: false,
      code: 'analyze-invalid-report',
      hint: 'Expected a JSON object matching forgeax-modularity-mri/1.',
    };
  }
  if (value.schemaVersion !== MODULARITY_MRI_SCHEMA_VERSION) {
    return {
      ok: false,
      code: 'analyze-invalid-report',
      hint: `Unsupported schemaVersion "${String(value.schemaVersion ?? '')}". Expected "${MODULARITY_MRI_SCHEMA_VERSION}".`,
    };
  }
  if (!isTarget(value.target) || typeof value.generatedAt !== 'string') {
    return {
      ok: false,
      code: 'analyze-invalid-report',
      hint: 'Report is missing valid target or generatedAt metadata.',
    };
  }
  if (
    !hasValidProject(value.project) ||
    !hasValidSummary(value.summary) ||
    !Array.isArray(value.files) ||
    !Array.isArray(value.wasm) ||
    !Array.isArray(value.packages) ||
    !Array.isArray(value.capabilities) ||
    !hasValidArchitecture(value.architecture)
  ) {
    return {
      ok: false,
      code: 'analyze-invalid-report',
      hint: 'Report is missing required summary, files, wasm, packages, or capabilities arrays.',
    };
  }
  return { ok: true, report: value as unknown as ModularityMriReport };
}

export function formatBytes(bytes: number): string {
  const n = Number.isFinite(bytes) ? bytes : 0;
  if (n === 0) return '0 B';
  const abs = Math.abs(n);
  if (abs < 1024) return `${Math.round(n)} B`;
  if (abs < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatPct(part: number, total: number): string {
  if (!Number.isFinite(total) || total <= 0) return '0.0%';
  return `${((part / total) * 100).toFixed(1)}%`;
}

export function formatNumber(value: number): string {
  return (Number.isFinite(value) ? value : 0).toLocaleString('en-US');
}

export function targetToProfileId(target: AnalyzeTarget): MriTargetProfileId {
  if (target === 'wechat') return 'wechat';
  if (target === 'native') return 'native-desktop';
  return 'browser-webgpu';
}

function splitTreemap(
  items: readonly TreemapInputItem[],
  total: number,
  x: number,
  y: number,
  width: number,
  height: number,
  out: TreemapRect[],
): void {
  if (items.length === 0 || width <= 0 || height <= 0 || total <= 0) return;
  if (items.length === 1) {
    const item = items[0];
    if (item !== undefined) {
      out.push({ ...item, x, y, width, height });
    }
    return;
  }
  let splitIndex = 0;
  let running = 0;
  const half = total / 2;
  for (let i = 0; i < items.length - 1; i++) {
    running += items[i]?.value ?? 0;
    splitIndex = i + 1;
    if (running >= half) break;
  }
  const leftItems = items.slice(0, splitIndex);
  const rightItems = items.slice(splitIndex);
  const leftTotal = leftItems.reduce((sum, item) => sum + item.value, 0);
  const rightTotal = total - leftTotal;
  const ratio = Math.min(1, Math.max(0, leftTotal / total));

  if (width >= height) {
    const leftWidth = width * ratio;
    splitTreemap(leftItems, leftTotal, x, y, leftWidth, height, out);
    splitTreemap(rightItems, rightTotal, x + leftWidth, y, width - leftWidth, height, out);
  } else {
    const topHeight = height * ratio;
    splitTreemap(leftItems, leftTotal, x, y, width, topHeight, out);
    splitTreemap(rightItems, rightTotal, x, y + topHeight, width, height - topHeight, out);
  }
}

/** Binary proportional treemap layout with exact area conservation and Top-N cap. */
export function buildTreemapRects(
  items: readonly TreemapInputItem[],
  width: number,
  height: number,
  limit = 64,
): readonly TreemapRect[] {
  if (width <= 0 || height <= 0 || limit <= 0) return [];
  const filtered = items
    .filter((item) => Number.isFinite(item.value) && item.value > 0)
    .slice()
    .sort((a, b) => b.value - a.value || a.id.localeCompare(b.id))
    .slice(0, limit);
  const total = filtered.reduce((sum, item) => sum + item.value, 0);
  const out: TreemapRect[] = [];
  splitTreemap(filtered, total, 0, 0, width, height, out);
  return out;
}

function appendMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function pluginTier(plugin: MriPluginCatalogEntry): MriPluginTier {
  return plugin.tier === 'kernel' ? 'kernel' : 'domain';
}

/** Derive topology tiers, domain lanes, reverse edges, and undescribed packages from the report. */
export function buildTopologyIndex(report: ModularityMriReport): TopologyIndex | null {
  const arch = report.architecture;
  if (!arch) return null;

  const pkgByName = new Map<string, MriPackageEntry>();
  for (const pkg of report.packages) pkgByName.set(pkg.name, pkg);

  const byPluginId = new Map<string, MriPluginCatalogEntry>();
  const dependents = new Map<string, string[]>();
  const byFallbackGroup = new Map<string, MriPluginCatalogEntry[]>();
  const describedPackages = new Set<string>(arch.kernelPackages);
  const kernelPlugins: MriPluginCatalogEntry[] = [];
  const domainMap = new Map<MriPluginDomain, MriPluginCatalogEntry[]>();
  const realmSet = new Set<MriPluginRealm>();
  const statusSet = new Set<MriPluginBuildStatus>();
  const tierSet = new Set<MriPluginTier>();

  for (const plugin of arch.plugins) {
    byPluginId.set(plugin.id, plugin);
    describedPackages.add(plugin.packageName);
    realmSet.add(plugin.realm);
    statusSet.add(plugin.status);
    const tier = pluginTier(plugin);
    tierSet.add(tier);
    if (tier === 'kernel') kernelPlugins.push(plugin);
    else appendMapList(domainMap, plugin.domain, plugin);
    if (plugin.fallbackGroup) appendMapList(byFallbackGroup, plugin.fallbackGroup, plugin);
  }

  for (const plugin of arch.plugins) {
    for (const dep of plugin.dependsOn) {
      if (byPluginId.has(dep)) appendMapList(dependents, dep, plugin.id);
    }
  }

  const sortPlugins = (list: MriPluginCatalogEntry[]) =>
    list.sort((a, b) => (b.rawBytes - a.rawBytes) || a.id.localeCompare(b.id));
  sortPlugins(kernelPlugins);
  for (const list of dependents.values()) list.sort();
  for (const list of byFallbackGroup.values()) sortPlugins(list);

  const domains = [...domainMap.keys()].sort();
  const domainLanes: TopologyDomainLane[] = domains.map((domain) => ({
    domain,
    plugins: sortPlugins(domainMap.get(domain) ?? []),
  }));
  const undescribedPackages = report.packages
    .filter((pkg) => pkg.kind === 'engine' && !describedPackages.has(pkg.name))
    .slice()
    .sort((a, b) => (b.rawBytes - a.rawBytes) || a.name.localeCompare(b.name));

  return {
    kernelPackages: arch.kernelPackages,
    kernelPlugins,
    domainLanes,
    undescribedPackages,
    pkgByName,
    byPluginId,
    dependents,
    byFallbackGroup,
    domains: [...new Set([...domains, ...arch.plugins.map((p) => p.domain)])].sort(),
    realms: [...realmSet].sort(),
    statuses: PLUGIN_STATUS_ORDER.filter((status) => statusSet.has(status)),
    tiers: (['kernel', 'domain'] as const).filter((tier) => tierSet.has(tier)),
  };
}

export function matchesTopologyFilter(plugin: MriPluginCatalogEntry, filter: TopologyFilter): boolean {
  if (filter.domain !== 'all' && plugin.domain !== filter.domain) return false;
  if (filter.realm !== 'all' && plugin.realm !== filter.realm) return false;
  if (filter.status !== 'all' && plugin.status !== filter.status) return false;
  if (filter.tier !== 'all' && pluginTier(plugin) !== filter.tier) return false;
  const q = filter.query.trim().toLowerCase();
  if (!q) return true;
  return (
    plugin.id.toLowerCase().includes(q) ||
    plugin.displayName.toLowerCase().includes(q) ||
    plugin.packageName.toLowerCase().includes(q) ||
    (plugin.summary?.toLowerCase().includes(q) ?? false) ||
    plugin.capabilities.some((cap) => cap.toLowerCase().includes(q))
  );
}

/** Compute only the edges directly incident to the currently hovered or selected plugin. */
export function computeFocusedEdges(
  index: TopologyIndex,
  focusId: string | null,
): readonly FocusedEdge[] {
  if (!focusId) return [];
  const focus = index.byPluginId.get(focusId);
  if (!focus) return [];

  const edges: FocusedEdge[] = [];
  for (const dep of focus.dependsOn) {
    if (index.byPluginId.has(dep)) edges.push({ from: focus.id, to: dep, kind: 'dependsOn' });
  }
  for (const dependent of index.dependents.get(focus.id) ?? []) {
    edges.push({ from: dependent, to: focus.id, kind: 'dependent' });
  }
  for (const child of focus.children ?? []) {
    if (index.byPluginId.has(child)) edges.push({ from: focus.id, to: child, kind: 'child' });
  }
  if (focus.fallbackGroup) {
    for (const peer of index.byFallbackGroup.get(focus.fallbackGroup) ?? []) {
      if (peer.id !== focus.id) edges.push({ from: focus.id, to: peer.id, kind: 'fallback' });
    }
  }
  return edges;
}

export function focusedNeighborIds(
  focusId: string | null,
  edges: readonly FocusedEdge[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!focusId) return ids;
  ids.add(focusId);
  for (const edge of edges) {
    ids.add(edge.from);
    ids.add(edge.to);
  }
  return ids;
}

function firstString(values: readonly unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function ensurePnpmExec(command: string): string {
  const trimmed = command.trim();
  return trimmed.startsWith('forgeax ') ? `pnpm exec ${trimmed}` : trimmed;
}

export function fallbackAnalyzeCommand(
  root: string | undefined,
  target: AnalyzeTarget,
  runtime: boolean,
): string {
  const rootArg = root ? ` --root ${JSON.stringify(root)}` : '';
  return `pnpm exec forgeax project analyze${rootArg} --target ${target}${runtime ? ' --runtime' : ''} --json`;
}

/** Normalize workspace errors and CommandResult failures into a closed UI error shape. */
export function normalizeMriError(
  error: unknown,
  target: AnalyzeTarget,
  runtime: boolean,
  projectRoot?: string,
): MriNormalizedError {
  const rec = isRecord(error) ? error : undefined;
  if (!rec) {
    return {
      code: 'project-analyze-failed',
      hint: String(error),
      busy: false,
      aborted: false,
      command: fallbackAnalyzeCommand(projectRoot, target, runtime),
    };
  }
  const detail = isRecord(rec.detail) ? rec.detail : undefined;
  const failure = isRecord(detail?.failure) ? detail.failure : undefined;
  const failureDetail = isRecord(failure?.detail) ? failure.detail : undefined;
  const payload = isRecord(failureDetail?.payload) ? failureDetail.payload : undefined;

  const rawCode =
    firstString([
      failureDetail?.code,
      payload?.code,
      failure?.code,
      detail?.remoteCode,
      detail?.code,
      rec.code,
    ]) ?? 'project-analyze-failed';
  const aborted =
    rawCode === 'analyze-aborted' ||
    rawCode === 'host-assembly-request-aborted' ||
    rec.name === 'AbortError';
  const code = aborted ? 'analyze-aborted' : rawCode;
  const hint = aborted
    ? 'Analysis was cancelled before completion. Previous report is preserved.'
    : resolveErrorHint(
        code,
        firstString([failure?.hint, rec.hint, rec.message]),
        firstString([failureDetail?.reason, payload?.reason, detail?.reason, rec.reason]),
      );
  const rawCommand = firstString([
    payload?.command,
    failureDetail?.command,
    detail?.command,
  ]);
  const command = rawCommand
    ? ensurePnpmExec(rawCommand)
    : fallbackAnalyzeCommand(projectRoot, target, runtime);
  const busy = code === 'analyze-busy' || payload?.busy === true || detail?.busy === true;
  return { code, hint, busy, aborted, command };
}

const GENERIC_ANALYZE_HINT = 'Inspect the underlying diagnostic and repair the owning input.';

function resolveErrorHint(
  code: string,
  baseHint: string | undefined,
  reason: string | undefined,
): string {
  const distinctReason = reason && reason !== code ? reason : undefined;
  if (distinctReason && (!baseHint || baseHint === GENERIC_ANALYZE_HINT)) return distinctReason;
  if (distinctReason && baseHint && !baseHint.includes(distinctReason)) {
    return `${baseHint} (${distinctReason})`;
  }
  return baseHint ?? 'Modularity analysis failed.';
}

export function formatCachedTime(iso: string | undefined, locale?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const intlLocale = locale === 'zh' ? 'zh-CN' : locale === 'en' ? 'en-US' : undefined;
  return date.toLocaleString(intlLocale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const ZH_DOMAIN_LABELS: Readonly<Record<string, string>> = {
  kernel: '内核',
  render: '渲染',
  simulation: '仿真',
  assets: '资产',
  platform: '平台',
  diagnostics: '诊断',
};

const ZH_GROUP_LABELS: Readonly<Record<string, string>> = {
  lighting: '光照',
  'anti-aliasing': '抗锯齿',
  shadows: '阴影',
  geometry: '几何',
  atmosphere: '大气',
  'post-process': '后处理',
  reflections: '反射',
  rendering: '渲染',
  materials: '材质',
  transparency: '透明',
  environment: '环境',
  subsystem: '子系统',
  diagnostics: '诊断',
};

const ZH_REALM_LABELS: Readonly<Record<string, string>> = {
  world: '世界',
  render: '渲染',
  host: '宿主',
  shared: '共享',
};

const ZH_TIER_LABELS: Readonly<Record<string, string>> = {
  kernel: '内核',
  domain: '域',
};

const ZH_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  js: 'JS',
  wasm: 'WASM',
  asset: '资产',
  shader: '着色器',
  font: '字体',
  html: 'HTML',
  other: '其他',
};

const ZH_KIND_LABELS: Readonly<Record<string, string>> = {
  engine: '引擎',
  npm: 'NPM',
  project: '项目',
  virtual: '虚拟',
};

function lookupLabel(map: Readonly<Record<string, string>>, value: string, locale: string): string {
  return locale === 'zh' ? (map[value] ?? value) : value;
}

export function formatDomainLabel(domain: string, locale: string): string {
  return lookupLabel(ZH_DOMAIN_LABELS, domain, locale);
}

export function formatGroupLabel(group: string, locale: string): string {
  return lookupLabel(ZH_GROUP_LABELS, group, locale);
}

export function formatRealmLabel(realm: string, locale: string): string {
  return lookupLabel(ZH_REALM_LABELS, realm, locale);
}

export function formatTierLabel(tier: string, locale: string): string {
  return lookupLabel(ZH_TIER_LABELS, tier, locale);
}

export function formatCategoryLabel(category: string, locale: string): string {
  return lookupLabel(ZH_CATEGORY_LABELS, category, locale);
}

export function formatKindLabel(kind: string, locale: string): string {
  return lookupLabel(ZH_KIND_LABELS, kind, locale);
}

const DUP_HEAVY_MODULE_RE =
  /^Duplicate heavy module "([^"]+)" \((\d+) B max\) appears in (\d+) chunks: (.+)$/;
const DUP_WASM_SIZED_RE =
  /^Duplicate WASM artifact "([^"]+)" \((\d+) B\) emitted (\d+) times: (.+)$/;
const DUP_WASM_PLAIN_RE = /^Duplicate WASM artifact "([^"]+)" emitted (\d+) times: (.+)$/;

export type DuplicateWarningKey = 'dupHeavyModule' | 'dupWasmSized' | 'dupWasmPlain';

/** Format canonical duplicate warnings through the active locale catalog. */
export function localizeDuplicateWarning(
  warning: string,
  translate: (key: DuplicateWarningKey, vars: Record<string, string | number>) => string,
): string {
  const heavy = DUP_HEAVY_MODULE_RE.exec(warning);
  if (heavy) {
    return translate('dupHeavyModule', {
      label: heavy[1] ?? '',
      bytes: formatBytes(Number(heavy[2] ?? 0)),
      count: Number(heavy[3] ?? 0),
      items: heavy[4] ?? '',
    });
  }
  const wasmSized = DUP_WASM_SIZED_RE.exec(warning);
  if (wasmSized) {
    return translate('dupWasmSized', {
      stem: wasmSized[1] ?? '',
      bytes: formatBytes(Number(wasmSized[2] ?? 0)),
      count: Number(wasmSized[3] ?? 0),
      items: wasmSized[4] ?? '',
    });
  }
  const wasmPlain = DUP_WASM_PLAIN_RE.exec(warning);
  if (wasmPlain) {
    return translate('dupWasmPlain', {
      stem: wasmPlain[1] ?? '',
      count: Number(wasmPlain[2] ?? 0),
      items: wasmPlain[3] ?? '',
    });
  }
  return warning;
}

export function sortByField<T>(
  rows: readonly T[],
  direction: 1 | -1,
  readValue: (row: T) => string | number,
  tieBreak: (row: T) => string,
): readonly T[] {
  return rows.slice().sort((a, b) => {
    const va = readValue(a);
    const vb = readValue(b);
    const cmp =
      typeof va === 'number' && typeof vb === 'number'
        ? va - vb
        : String(va).localeCompare(String(vb));
    if (cmp !== 0) return cmp * direction;
    return tieBreak(a).localeCompare(tieBreak(b));
  });
}
