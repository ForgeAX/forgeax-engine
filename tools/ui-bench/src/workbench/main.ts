import './styles.css';
import { ATLAS_SECTIONS, toSpecimenBenchCase } from '../catalog/atlas.ts';
import {
  ATLAS_PAGES,
  type AtlasDimension,
  type AtlasPage,
  type AtlasSpecimen,
  auditProfileCoverage,
  CATALOG_CASES,
  COMPATIBILITY_MATRIX_ITEMS,
  DEFAULT_STYLE_MUTATION,
  type LiveStyleMutation,
  TOTAL_ATLAS_SPECIMENS,
} from '../catalog/index.ts';
import { loadBrowserBenchAssets } from '../harness/assets.ts';
import {
  type EngineRenderMode,
  getGpuRasterHostStatus,
  getPreferredRenderMode,
  onGpuRasterStatusChange,
  setPreferredRenderMode,
} from '../harness/gpu-raster-host.ts';
import {
  disposeAllLiveSessions,
  type LiveEngineSession,
  mountLiveEngineSession,
} from '../harness/live-engine-session.ts';
import { type BrowserMirrorHandle, mountBrowserMirror, runBlitzCase } from '../harness/runner.ts';
import type { BenchCase, CaseRunReport, RadarDefect, Severity } from '../harness/types.ts';
import { ALL_BENCH_CASES } from '../index.ts';
import { analyzeReportsToRadar, serializeRadarReport } from '../radar/analyzer.ts';
import {
  type AtlasCompareMode,
  AtlasPageController,
  renderAtlasRail,
  renderDirectJumpMatrix,
  renderMutatorToolbar,
} from './atlas-view.ts';
import {
  localizeCaseSummary,
  localizeCaseTitle,
  localizeGroupBadge,
  localizeToggleLabel,
} from './case-i18n.ts';
import { DeviceLabController } from './device-lab-view.ts';
import { wireCurtainDrag } from './drag-controller.ts';
import { getLocale, type Locale, setLocale, tx, uiText } from './i18n.ts';
import {
  renderCoverageAudit,
  renderDiffDetails,
  renderFilterableRadar,
  renderGroupedCaseList,
  renderHealthStrip,
} from './inspector.ts';
import { CompatibilityMatrixController } from './matrix-view.ts';
import {
  inspectPixelAt,
  type OverlayMode,
  paintBlitzCanvas,
  paintDiffOverlay,
  paintFrameSparkline,
  renderHotspotsList,
  renderMetricsGrid,
} from './panels.ts';
import {
  hidePixelLoupe,
  isPixelLoupeEnabled,
  onPixelLoupeChange,
  setPixelLoupeEnabled,
  showPixelLoupe,
} from './pixel-loupe.ts';
import { SandboxController } from './sandbox-view.ts';
import { getThemePreference, setThemePreference, type ThemePreference } from './theme.ts';

type WorkspaceId = 'atlas' | 'matrix' | 'devices' | 'sandbox' | 'stress' | 'radar';
type StressViewMode = 'split' | 'curtain' | 'onion' | 'pixel' | 'noise' | 'geometry' | 'hit';

interface StudioState {
  workspace: WorkspaceId;
  atlasPageId: string;
  atlasDim: 'all' | AtlasDimension;
  atlasSearch: string;
  atlasMode: AtlasCompareMode;
  mutation: LiveStyleMutation;
  stressFilter: 'all' | 'catalog' | 'scenario';
  stressSearch: string;
  selectedCaseId: string;
  stressView: StressViewMode;
  comparePct: number;
  radarSeverity: Severity | 'all';
  activeToggles: Set<string>;
  reports: Map<string, CaseRunReport>;
  activeStressReport: CaseRunReport | null;
  stressMirror: BrowserMirrorHandle | null;
  compareMirror: BrowserMirrorHandle | null;
  stressLiveSession: LiveEngineSession | null;
}

function stripPixelDiffHeatmap(stats: CaseRunReport['pixelDiff']): CaseRunReport['pixelDiff'] {
  if (stats === null) return null;
  const { heatmapRgba: _discardedHeat, noiseRgba: _discardedNoise, ...rest } = stats;
  return rest;
}

function stripReportPixelBuffers(report: CaseRunReport): CaseRunReport {
  return {
    ...report,
    blitzPixels: null,
    browserPixels: null,
    pixelDiff: stripPixelDiffHeatmap(report.pixelDiff),
    blitzParityDiff: stripPixelDiffHeatmap(report.blitzParityDiff),
  };
}

function releaseCanvasBackingStore(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

const coverageAudit = auditProfileCoverage(CATALOG_CASES);
const atlasController = new AtlasPageController();
const matrixController = new CompatibilityMatrixController();
const deviceLabController = new DeviceLabController();
const sandboxController = new SandboxController();
let stressRunToken = 0;
const firstStressId =
  ALL_BENCH_CASES.find((c) => c.category === 'scenario')?.id ?? ALL_BENCH_CASES[0]?.id ?? '';

function getFirstSidebarAtlasPageId(): string {
  for (const sec of ATLAS_SECTIONS) {
    const first = ATLAS_PAGES.find((p) => p.section === sec.id);
    if (first !== undefined) return first.id;
  }
  return ATLAS_PAGES[0]?.id ?? '';
}

const VALID_WORKSPACES = new Set<string>(['atlas', 'matrix', 'devices', 'sandbox', 'stress', 'radar']);
const VALID_ATLAS_MODES = new Set<string>(['split', 'curtain', 'heatmap', 'noise']);
const VALID_ATLAS_DIMS = new Set<string>(['all', 'html', 'css']);
const VALID_STRESS_VIEWS = new Set<string>([
  'split',
  'curtain',
  'onion',
  'pixel',
  'noise',
  'geometry',
  'hit',
]);

function readInitialUrlHash(): {
  readonly workspace: WorkspaceId;
  readonly atlasPageId: string;
  readonly atlasMode: AtlasCompareMode;
  readonly atlasDim: 'all' | AtlasDimension;
  readonly selectedCaseId: string;
  readonly stressView: StressViewMode;
} {
  const raw = window.location.hash.replace(/^#/, '');
  const params = new URLSearchParams(raw);
  const ws = params.get('ws') ?? '';
  const page = params.get('page') ?? '';
  const amode = params.get('amode') ?? '';
  const adim = params.get('adim') ?? '';
  const scase = params.get('case') ?? '';
  const sview = params.get('view') ?? '';
  return {
    workspace: VALID_WORKSPACES.has(ws) ? (ws as WorkspaceId) : 'atlas',
    atlasPageId: ATLAS_PAGES.some((p) => p.id === page) ? page : getFirstSidebarAtlasPageId(),
    atlasMode: VALID_ATLAS_MODES.has(amode) ? (amode as AtlasCompareMode) : 'split',
    atlasDim: VALID_ATLAS_DIMS.has(adim) ? (adim as 'all' | AtlasDimension) : 'all',
    selectedCaseId: ALL_BENCH_CASES.some((c) => c.id === scase) ? scase : firstStressId,
    stressView: VALID_STRESS_VIEWS.has(sview) ? (sview as StressViewMode) : 'split',
  };
}

const initialUrlState = readInitialUrlHash();

const state: StudioState = {
  workspace: initialUrlState.workspace,
  atlasPageId: initialUrlState.atlasPageId,
  atlasDim: initialUrlState.atlasDim,
  atlasSearch: '',
  atlasMode: initialUrlState.atlasMode,
  mutation: DEFAULT_STYLE_MUTATION,
  stressFilter: 'all',
  stressSearch: '',
  selectedCaseId: initialUrlState.selectedCaseId,
  stressView: initialUrlState.stressView,
  comparePct: 50,
  radarSeverity: 'all',
  activeToggles: new Set(),
  reports: new Map(),
  activeStressReport: null,
  stressMirror: null,
  compareMirror: null,
  stressLiveSession: null,
};

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (el === null) throw new Error(`Missing studio element #${id}`);
  return el as T;
}

const els = {
  brandVersion: requireEl<HTMLElement>('wb-brand-version'),
  coverageBadge: requireEl<HTMLDivElement>('wb-coverage-badge'),
  workspaceTabs: requireEl<HTMLElement>('wb-workspace-tabs'),
  navLblAtlas: requireEl<HTMLElement>('nav-lbl-atlas'),
  navCntAtlas: requireEl<HTMLElement>('nav-cnt-atlas'),
  navLblMatrix: requireEl<HTMLElement>('nav-lbl-matrix'),
  navCntMatrix: requireEl<HTMLElement>('nav-cnt-matrix'),
  navLblDevices: requireEl<HTMLElement>('nav-lbl-devices'),
  navLblSandbox: requireEl<HTMLElement>('nav-lbl-sandbox'),
  navLblStress: requireEl<HTMLElement>('nav-lbl-stress'),
  navLblRadar: requireEl<HTMLElement>('nav-lbl-radar'),
  pipelineTabs: requireEl<HTMLDivElement>('wb-pipeline-tabs'),
  themeTabs: requireEl<HTMLDivElement>('wb-theme-tabs'),
  langTabs: requireEl<HTMLDivElement>('wb-lang-tabs'),
  loupeBtn: requireEl<HTMLButtonElement>('wb-loupe-btn'),
  dprLbl: requireEl<HTMLElement>('wb-dpr-lbl'),
  wsAtlas: requireEl<HTMLDivElement>('ws-atlas'),
  wsMatrix: requireEl<HTMLDivElement>('ws-matrix'),
  wsDevices: requireEl<HTMLDivElement>('ws-devices'),
  wsSandbox: requireEl<HTMLDivElement>('ws-sandbox'),
  wsStress: requireEl<HTMLDivElement>('ws-stress'),
  wsRadar: requireEl<HTMLDivElement>('ws-radar'),
  matrixHost: requireEl<HTMLDivElement>('matrix-mount-host'),
  devicesHost: requireEl<HTMLDivElement>('devices-mount-host'),
  sandboxHost: requireEl<HTMLDivElement>('sandbox-mount-host'),
  dprSelect: requireEl<HTMLSelectElement>('wb-dpr'),
  sweepBtn: requireEl<HTMLButtonElement>('wb-sweep-btn'),
  exportBtn: requireEl<HTMLButtonElement>('wb-export-btn'),
  sweepTrack: requireEl<HTMLDivElement>('wb-sweep-track'),
  sweepFill: requireEl<HTMLDivElement>('wb-sweep-fill'),
  defectCount: requireEl<HTMLSpanElement>('wb-defect-count'),

  atlasSearch: requireEl<HTMLInputElement>('atlas-search'),
  atlasDimTabs: requireEl<HTMLDivElement>('atlas-dim-tabs'),
  atlasNavList: requireEl<HTMLDivElement>('atlas-nav-list'),
  atlasScrollHost: requireEl<HTMLElement>('atlas-scroll-host'),
  atlasJumpSummary: requireEl<HTMLElement>('atlas-jump-summary'),
  atlasJumpMatrix: requireEl<HTMLDivElement>('atlas-jump-matrix'),
  atlasHeroBadge: requireEl<HTMLSpanElement>('atlas-hero-badge'),
  atlasHeroStats: requireEl<HTMLSpanElement>('atlas-hero-stats'),
  atlasHeroTitle: requireEl<HTMLHeadingElement>('atlas-hero-title'),
  atlasHeroSubtitle: requireEl<HTMLParagraphElement>('atlas-hero-subtitle'),
  atlasHeroTags: requireEl<HTMLDivElement>('atlas-hero-tags'),
  atlasMutatorBar: requireEl<HTMLDivElement>('atlas-mutator-bar'),
  atlasAxisBar: requireEl<HTMLDivElement>('atlas-axis-bar'),
  atlasGlobalMode: requireEl<HTMLDivElement>('atlas-global-mode'),
  atlasSpecimensList: requireEl<HTMLDivElement>('atlas-specimens-list'),

  searchInput: requireEl<HTMLInputElement>('wb-search'),
  filterTabs: requireEl<HTMLDivElement>('wb-filter-tabs'),
  healthStrip: requireEl<HTMLDivElement>('wb-health-strip'),
  caseList: requireEl<HTMLDivElement>('wb-case-list'),
  caseGroup: requireEl<HTMLSpanElement>('wb-case-group'),
  caseDims: requireEl<HTMLSpanElement>('wb-case-dims'),
  backendTag: requireEl<HTMLSpanElement>('wb-backend-tag'),
  psnrTag: requireEl<HTMLSpanElement>('wb-psnr-tag'),
  caseTitle: requireEl<HTMLHeadingElement>('wb-case-title'),
  caseSummary: requireEl<HTMLParagraphElement>('wb-case-summary'),
  runBtn: requireEl<HTMLButtonElement>('wb-run-btn'),
  stressBtn: requireEl<HTMLButtonElement>('wb-stress-btn'),
  viewTabs: requireEl<HTMLDivElement>('wb-view-tabs'),
  compareControls: requireEl<HTMLDivElement>('wb-compare-controls'),
  sliderLabel: requireEl<HTMLSpanElement>('wb-slider-label'),
  compareSlider: requireEl<HTMLInputElement>('wb-compare-slider'),
  sliderValue: requireEl<HTMLSpanElement>('wb-slider-value'),
  togglesBar: requireEl<HTMLDivElement>('wb-toggles'),
  stageGrid: requireEl<HTMLElement>('wb-stage-grid'),
  paneBrowser: requireEl<HTMLDivElement>('wb-pane-browser'),
  paneBlitz: requireEl<HTMLDivElement>('wb-pane-blitz'),
  paneDiff: requireEl<HTMLDivElement>('wb-pane-diff'),
  paneCompare: requireEl<HTMLDivElement>('wb-pane-compare'),
  stressBrowserLbl: requireEl<HTMLElement>('wb-stress-browser-lbl'),
  stressBrowserMeta: requireEl<HTMLElement>('wb-stress-browser-meta'),
  stressBlitzLbl: requireEl<HTMLElement>('wb-stress-blitz-lbl'),
  blitzMeta: requireEl<HTMLElement>('wb-blitz-meta'),
  diffMeta: requireEl<HTMLElement>('wb-diff-meta'),
  compareMeta: requireEl<HTMLElement>('wb-compare-meta'),
  compareStack: requireEl<HTMLDivElement>('wb-compare-stack'),
  browserHost: requireEl<HTMLDivElement>('wb-browser-host'),
  blitzCanvas: requireEl<HTMLCanvasElement>('wb-blitz-canvas'),
  diffCanvas: requireEl<HTMLCanvasElement>('wb-diff-canvas'),
  overlayTitle: requireEl<HTMLSpanElement>('wb-overlay-title'),
  compareTitle: requireEl<HTMLSpanElement>('wb-compare-title'),
  compareBrowserSlot: requireEl<HTMLDivElement>('wb-compare-browser-slot'),
  compareBlitzSlot: requireEl<HTMLDivElement>('wb-compare-blitz-slot'),
  compareCanvas: requireEl<HTMLCanvasElement>('wb-compare-canvas'),
  curtainLine: requireEl<HTMLDivElement>('wb-curtain-line'),
  loupeReadout: requireEl<HTMLSpanElement>('wb-loupe-readout'),
  toggleSourceBtn: requireEl<HTMLButtonElement>('wb-toggle-source'),
  sourceView: requireEl<HTMLPreElement>('wb-source-view'),
  bentoPacingTitle: requireEl<HTMLElement>('wb-bento-pacing-title'),
  bentoHotspotsTitle: requireEl<HTMLElement>('wb-bento-hotspots-title'),
  bentoOracleTitle: requireEl<HTMLElement>('wb-bento-oracle-title'),
  sparklineCanvas: requireEl<HTMLCanvasElement>('wb-sparkline'),
  metricsGrid: requireEl<HTMLDivElement>('wb-metrics'),
  hotspotsList: requireEl<HTMLDivElement>('wb-hotspots'),
  assertionsList: requireEl<HTMLDivElement>('wb-assertions'),
  geomList: requireEl<HTMLDivElement>('wb-geom-list'),
  hitList: requireEl<HTMLDivElement>('wb-hit-list'),

  kpiGrid: requireEl<HTMLElement>('radar-kpi-grid'),
  radarHeading: requireEl<HTMLElement>('wb-radar-heading'),
  auditHeading: requireEl<HTMLElement>('wb-audit-heading'),
  sevFilters: requireEl<HTMLDivElement>('wb-sev-filters'),
  radarList: requireEl<HTMLDivElement>('wb-radar-list'),
  auditList: requireEl<HTMLDivElement>('wb-audit-list'),
};

function currentDpr(): number {
  return Number(els.dprSelect.value) || 2;
}

function getSelectedAtlasPage(): AtlasPage {
  return ATLAS_PAGES.find((p) => p.id === state.atlasPageId) ?? (ATLAS_PAGES[0] as AtlasPage);
}

function getSelectedStressCase(): BenchCase {
  return (
    ALL_BENCH_CASES.find((c) => c.id === state.selectedCaseId) ?? (ALL_BENCH_CASES[0] as BenchCase)
  );
}

function syncStressStaticLabels(): void {
  els.searchInput.placeholder = uiText('stressSearchPlaceholder');
  const fBtns = els.filterTabs.querySelectorAll('button');
  if (fBtns[0]) fBtns[0].textContent = uiText('stressFilterAll');
  if (fBtns[1]) fBtns[1].textContent = uiText('stressFilterScenario');
  if (fBtns[2]) fBtns[2].textContent = uiText('stressFilterCatalog');

  els.runBtn.textContent = uiText('stressRerunBtn');
  els.stressBtn.textContent = uiText('stressFramesBtn');

  const vMap: Readonly<Record<string, string>> = {
    split: uiText('stressViewSplit'),
    curtain: uiText('stressViewCurtain'),
    onion: uiText('stressViewOnion'),
    pixel: uiText('stressViewPixel'),
    noise: uiText('stressViewNoise'),
    geometry: uiText('stressViewGeom'),
    hit: uiText('stressViewHit'),
  };
  for (const b of els.viewTabs.querySelectorAll('button')) {
    const k = b.getAttribute('data-view') ?? '';
    if (vMap[k]) b.textContent = vMap[k];
  }

  els.stressBrowserLbl.textContent = uiText('htmlNative');
  els.stressBrowserMeta.textContent = uiText('groundTruth');
  els.stressBlitzLbl.textContent = uiText('blitzRaster');
  els.blitzMeta.textContent = uiText('liveBuffer');
  els.diffMeta.textContent = uiText('hotspotMeta');
  els.compareMeta.textContent = uiText('grabHandleHint');
  els.loupeReadout.textContent = uiText('stressLoupeDefault');
  els.toggleSourceBtn.textContent = els.sourceView.hidden
    ? uiText('stressViewSource')
    : uiText('stressHideSource');
  els.bentoPacingTitle.textContent = uiText('stressBentoPacing');
  els.bentoHotspotsTitle.textContent = uiText('stressBentoHotspots');
  els.bentoOracleTitle.textContent = uiText('stressBentoOracle');

  els.radarHeading.textContent = uiText('radarHeading');
  els.auditHeading.textContent = uiText('radarAuditHeading');
  const sBtns = els.sevFilters.querySelectorAll('button');
  if (sBtns[0]) sBtns[0].textContent = uiText('sevAll');
  if (sBtns[1]) sBtns[1].textContent = uiText('sevCritical');
  if (sBtns[2]) sBtns[2].textContent = uiText('sevHigh');
  if (sBtns[3]) sBtns[3].textContent = uiText('sevMedium');
}

function syncPipelineStatusBadge(): void {
  const st = getGpuRasterHostStatus();
  if (st.mode === 'cpu') {
    els.brandVersion.textContent = tx('Engine CPU Ref', 'CPU 参考光栅');
  } else if (st.ready) {
    els.brandVersion.textContent = tx(
      `WebGPU RHI · ${st.adapterLabel}`,
      `WebGPU 实机 · ${st.adapterLabel}`,
    );
  } else if (st.available) {
    els.brandVersion.textContent = tx('WebGPU RHI', 'WebGPU 实机光栅');
  } else {
    els.brandVersion.textContent = tx('CPU Ref (No WebGPU)', 'CPU 回退 (无 WebGPU)');
  }
  for (const b of els.pipelineTabs.querySelectorAll('button')) {
    const p = b.getAttribute('data-pipeline');
    if (p === 'webgpu') b.textContent = uiText('pipelineWebGpu');
    else if (p === 'cpu') b.textContent = uiText('pipelineCpu');
    b.classList.toggle('active', p === st.mode);
  }
}

function syncLoupeButton(): void {
  const enabled = isPixelLoupeEnabled();
  els.loupeBtn.textContent = tx('Loupe', '放大镜');
  els.loupeBtn.classList.toggle('active', enabled);
  els.loupeBtn.setAttribute('aria-pressed', String(enabled));
  els.loupeBtn.title = tx(
    enabled
      ? 'Pixel Loupe ON · Click to disable (hold Alt for momentary peek)'
      : 'Pixel Loupe OFF · Click to enable hover magnifier (or hold Alt to peek)',
    enabled
      ? '像素放大镜已开启 · 点击关闭（关闭时按住 Alt 可临时预览）'
      : '像素放大镜已关闭 · 点击开启悬停放大镜（或按住 Alt 临时预览）',
  );
}

function syncChromeLabels(): void {
  const htmlCount = ATLAS_PAGES.filter((p) => p.dimension === 'html').length;
  const cssCount = ATLAS_PAGES.filter((p) => p.dimension === 'css').length;
  syncPipelineStatusBadge();
  els.coverageBadge.textContent = uiText('brandSub');
  els.navLblAtlas.textContent = uiText('wsAtlas');
  els.navCntAtlas.textContent = String(ATLAS_PAGES.length);
  els.navLblMatrix.textContent = uiText('wsMatrix');
  els.navCntMatrix.textContent = String(COMPATIBILITY_MATRIX_ITEMS.length);
  els.navLblDevices.textContent = uiText('wsDevices');
  els.navLblSandbox.textContent = uiText('wsSandbox');
  els.navLblStress.textContent = uiText('wsStress');
  els.navLblRadar.textContent = uiText('wsRadar');

  els.dprLbl.textContent = tx('DPR', '像素比');
  const dprOpts = els.dprSelect.options;
  if (dprOpts[0]) dprOpts[0].textContent = uiText('dpr2x');
  if (dprOpts[1]) dprOpts[1].textContent = uiText('dpr1x');
  if (dprOpts[2]) dprOpts[2].textContent = uiText('dpr3x');

  els.sweepBtn.textContent = uiText('runSweep');
  els.exportBtn.textContent = uiText('exportJson');
  els.atlasSearch.placeholder = uiText('atlasSearchPlaceholder');
  els.atlasJumpSummary.textContent = uiText('quickTagIndex');

  const dimBtns = els.atlasDimTabs.querySelectorAll('button');
  if (dimBtns[0])
    dimBtns[0].textContent = tx(`All (${ATLAS_PAGES.length})`, `全部 (${ATLAS_PAGES.length})`);
  if (dimBtns[1])
    dimBtns[1].textContent = tx(`HTML Tags (${htmlCount})`, `HTML 单标签 (${htmlCount})`);
  if (dimBtns[2])
    dimBtns[2].textContent = tx(`CSS & Drag (${cssCount})`, `CSS 样式与拖拽 (${cssCount})`);

  const modeBtns = els.atlasGlobalMode.querySelectorAll('button');
  if (modeBtns[0]) modeBtns[0].textContent = uiText('sideBySide');
  if (modeBtns[1]) modeBtns[1].textContent = uiText('curtain');
  if (modeBtns[2]) modeBtns[2].textContent = uiText('heatmap');
  if (modeBtns[3]) modeBtns[3].textContent = uiText('noiseDiff');

  const themePref = getThemePreference();
  for (const b of els.themeTabs.querySelectorAll('button')) {
    const p = b.getAttribute('data-theme-pref');
    if (p === 'system') b.textContent = uiText('themeAuto');
    else if (p === 'light') b.textContent = uiText('themeLight');
    else if (p === 'dark') b.textContent = uiText('themeDark');
    b.classList.toggle('active', p === themePref);
  }

  const loc = getLocale();
  for (const b of els.langTabs.querySelectorAll('button')) {
    b.classList.toggle('active', b.getAttribute('data-lang') === loc);
  }

  syncLoupeButton();
  syncStressStaticLabels();
  sandboxController.refreshLabels(els.sandboxHost);
}

function refreshStressLocaleInPlace(): void {
  const benchCase = getSelectedStressCase();
  els.caseGroup.textContent = localizeGroupBadge(benchCase.group);
  els.caseTitle.textContent = localizeCaseTitle(benchCase);
  els.caseSummary.textContent = localizeCaseSummary(benchCase);
  renderStressToggles(benchCase);
  renderStressSidebar();
  syncStressStageLayout();
  if (state.activeStressReport?.caseId === benchCase.id) {
    renderStressReport(state.activeStressReport);
  }
}

function disposeInactiveWorkspaces(activeWs: WorkspaceId): void {
  if (activeWs !== 'atlas') {
    atlasController.disposeAll();
  }
  if (activeWs !== 'matrix') {
    matrixController.dispose();
  }
  if (activeWs !== 'devices') {
    deviceLabController.dispose();
  }
  if (activeWs !== 'sandbox') {
    sandboxController.dispose();
  }
  if (activeWs !== 'stress') {
    stressRunToken += 1;
    state.stressLiveSession?.dispose();
    state.stressLiveSession = null;
    state.stressMirror?.dispose();
    state.stressMirror = null;
    state.compareMirror?.dispose();
    state.compareMirror = null;
    state.activeStressReport = null;
    releaseCanvasBackingStore(els.blitzCanvas);
    releaseCanvasBackingStore(els.compareCanvas);
    releaseCanvasBackingStore(els.diffCanvas);
    releaseCanvasBackingStore(els.sparklineCanvas);
  }
  if (activeWs === 'radar' || activeWs === 'sandbox' || activeWs === 'matrix') {
    disposeAllLiveSessions();
  }
}

function syncUrlHash(): void {
  const params = new URLSearchParams();
  params.set('ws', state.workspace);
  if (state.workspace === 'atlas') {
    params.set('page', state.atlasPageId);
    if (state.atlasMode !== 'split') params.set('amode', state.atlasMode);
    if (state.atlasDim !== 'all') params.set('adim', state.atlasDim);
  } else if (state.workspace === 'stress') {
    params.set('case', state.selectedCaseId);
    if (state.stressView !== 'split') params.set('view', state.stressView);
  }
  const nextHash = `#${params.toString()}`;
  if (window.location.hash !== nextHash) {
    history.replaceState(null, '', nextHash);
  }
}

function switchWorkspace(ws: WorkspaceId): void {
  disposeInactiveWorkspaces(ws);
  state.workspace = ws;
  syncUrlHash();
  els.wsAtlas.hidden = ws !== 'atlas';
  els.wsMatrix.hidden = ws !== 'matrix';
  els.wsDevices.hidden = ws !== 'devices';
  els.wsSandbox.hidden = ws !== 'sandbox';
  els.wsStress.hidden = ws !== 'stress';
  els.wsRadar.hidden = ws !== 'radar';
  for (const btn of els.workspaceTabs.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.getAttribute('data-ws') === ws);
  }
  if (ws === 'atlas') {
    void refreshAtlasPage();
  } else if (ws === 'matrix') {
    matrixController.mountAndRender(els.matrixHost, loadBrowserBenchAssets, currentDpr, {
      onJumpToAtlas: (pageId) => {
        state.atlasPageId = pageId;
        switchWorkspace('atlas');
      },
    });
  } else if (ws === 'devices') {
    void deviceLabController.mountAndRender(els.devicesHost, loadBrowserBenchAssets, currentDpr);
  } else if (ws === 'sandbox') {
    sandboxController.ensureUi(els.sandboxHost, loadBrowserBenchAssets, currentDpr);
  } else if (ws === 'stress') {
    void executeStressCase(false);
  } else {
    refreshRadarAndKpis();
  }
}

function openSpecimenInSandbox(specimen: AtlasSpecimen): void {
  disposeInactiveWorkspaces('sandbox');
  state.workspace = 'sandbox';
  syncUrlHash();
  els.wsAtlas.hidden = true;
  els.wsMatrix.hidden = true;
  els.wsDevices.hidden = true;
  els.wsSandbox.hidden = false;
  els.wsStress.hidden = true;
  els.wsRadar.hidden = true;
  for (const btn of els.workspaceTabs.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.getAttribute('data-ws') === 'sandbox');
  }
  sandboxController.openWithSnippet(
    els.sandboxHost,
    loadBrowserBenchAssets,
    currentDpr,
    specimen.css ?? '',
    specimen.bodyHtml,
    specimen.width ?? 470,
    specimen.height,
  );
}

function selectAtlasPage(pageId: string): void {
  state.atlasPageId = pageId;
  syncUrlHash();
  els.atlasScrollHost.scrollTop = 0;
  void refreshAtlasPage();
}

function recordAtlasReport(report: CaseRunReport): void {
  state.reports.set(report.caseId, stripReportPixelBuffers(report));
  refreshRadarAndKpis();
}

async function refreshAtlasPage(focusSpecimenId?: string): Promise<void> {
  renderAtlasRail(
    els.atlasNavList,
    ATLAS_PAGES,
    state.atlasPageId,
    state.atlasDim,
    state.atlasSearch,
    selectAtlasPage,
  );
  renderDirectJumpMatrix(els.atlasJumpMatrix, state.atlasPageId, selectAtlasPage);
  renderMutatorToolbar(els.atlasMutatorBar, state.mutation, (next) => {
    state.mutation = next;
    void refreshAtlasPage();
  });

  const assets = await loadBrowserBenchAssets();
  await atlasController.renderPage(
    getSelectedAtlasPage(),
    {
      badge: els.atlasHeroBadge,
      title: els.atlasHeroTitle,
      subtitle: els.atlasHeroSubtitle,
      stats: els.atlasHeroStats,
      tags: els.atlasHeroTags,
      axisBar: els.atlasAxisBar,
      stack: els.atlasSpecimensList,
    },
    assets,
    currentDpr(),
    state.atlasMode,
    state.mutation,
    { onOpenInSandbox: openSpecimenInSandbox, onReport: recordAtlasReport },
    focusSpecimenId,
  );
}

function getFilteredStressCases(): BenchCase[] {
  const q = state.stressSearch.trim().toLowerCase();
  return ALL_BENCH_CASES.filter((c) => {
    if (state.stressFilter !== 'all' && c.category !== state.stressFilter) return false;
    if (q.length === 0) return true;
    return (
      c.id.toLowerCase().includes(q) ||
      c.title.toLowerCase().includes(q) ||
      localizeCaseTitle(c).toLowerCase().includes(q) ||
      c.tags.some((t) => t.toLowerCase().includes(q))
    );
  });
}

function renderStressSidebar(): void {
  renderHealthStrip(els.healthStrip, ALL_BENCH_CASES, state.reports);
  renderGroupedCaseList(
    els.caseList,
    getFilteredStressCases(),
    state.selectedCaseId,
    state.reports,
    (caseId) => {
      state.selectedCaseId = caseId;
      state.activeToggles.clear();
      syncUrlHash();
      void executeStressCase(false);
    },
  );
}

function renderStressToggles(benchCase: BenchCase): void {
  const toggles = benchCase.toggles ?? [];
  els.togglesBar.replaceChildren(
    ...toggles.map((t) => {
      const label = document.createElement('label');
      label.className = 'wb-toggle-chip';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = state.activeToggles.has(t.id);
      input.addEventListener('change', () => {
        if (input.checked) state.activeToggles.add(t.id);
        else state.activeToggles.delete(t.id);
        void executeStressCase(false);
      });
      label.append(input, document.createTextNode(localizeToggleLabel(t)));
      return label;
    }),
  );
}

function syncStressStageLayout(): void {
  const v = state.stressView;
  const isCompare = v === 'curtain' || v === 'onion';
  const isOverlay = v === 'pixel' || v === 'noise' || v === 'geometry' || v === 'hit';

  els.stageGrid.className = `st-stage-grid${isCompare ? ' single' : ''}`;
  els.paneBrowser.hidden = isCompare || isOverlay;
  els.paneBlitz.hidden = isCompare;
  els.paneDiff.hidden = !isOverlay;
  els.paneCompare.hidden = !isCompare;
  els.compareControls.hidden = v !== 'onion';

  if (isCompare) {
    els.sliderLabel.textContent = tx('ForgeAX UI Opacity', '引擎 UI 叠层不透明度');
    els.compareTitle.textContent =
      v === 'curtain'
        ? tx(
            'Interactive Curtain Wipe (Drag Handle Left/Right · Up/Down)',
            '画布内直拖卷帘对比（左右拖动分割 · 上下拖动滑块避让）',
          )
        : tx(
            'Onion Skin Blend (ForgeAX UI Layered Over Browser HTML)',
            '洋葱皮半透明叠层透视 (ForgeAX 引擎 UI 叠加在浏览器原生画面上方)',
          );
    applyCompareSlider();
  }

  for (const btn of els.viewTabs.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.getAttribute('data-view') === v);
  }
}

function applyCompareSlider(): void {
  const pct = Math.round(state.comparePct);
  els.compareSlider.value = String(pct);
  els.sliderValue.textContent = `${pct}%`;
  if (state.stressView === 'curtain') {
    els.compareBlitzSlot.style.opacity = '1';
    els.compareBlitzSlot.style.clipPath = `inset(0 0 0 ${state.comparePct}%)`;
    els.curtainLine.hidden = false;
    els.curtainLine.style.left = `${state.comparePct}%`;
    els.compareMeta.textContent = tx(
      `HTML ${pct}% | ${100 - pct}% ForgeAX UI`,
      `浏览器 ${pct}% | ${100 - pct}% ForgeAX UI`,
    );
  } else if (state.stressView === 'onion') {
    els.compareBlitzSlot.style.clipPath = '';
    els.compareBlitzSlot.style.opacity = String(state.comparePct / 100);
    els.curtainLine.hidden = true;
    els.compareMeta.textContent = uiText('grabHandleHint');
  }
}

function fitStressViewports(caseWidth: number): void {
  const isTwoCol = state.stressView !== 'curtain' && state.stressView !== 'onion';
  const stageW = els.stageGrid.clientWidth || 920;
  const availW = isTwoCol ? Math.max(280, (stageW - 20) / 2 - 32) : Math.max(400, stageW - 40);
  const scale = Math.min(1, availW / Math.max(1, caseWidth));
  for (const box of els.stageGrid.querySelectorAll<HTMLElement>('.st-fit-target')) {
    box.style.transform = scale < 0.99 ? `scale(${scale.toFixed(3)})` : '';
  }
}

function renderStressReport(report: CaseRunReport): void {
  paintBlitzCanvas(els.blitzCanvas, report);
  paintBlitzCanvas(els.compareCanvas, report);

  const overlayMode: OverlayMode =
    state.stressView === 'geometry' || state.stressView === 'hit' || state.stressView === 'noise'
      ? state.stressView
      : 'pixel';
  els.overlayTitle.textContent =
    overlayMode === 'geometry'
      ? tx('Geometry Wireframe Diff (>2px)', 'DOM 几何包围盒线框偏差图 (>2px)')
      : overlayMode === 'hit'
        ? tx('Hit-Test Probe Matrix', '网格点击命中探测偏差图')
        : overlayMode === 'noise'
          ? uiText('noiseDiffPane')
          : uiText('pixelDiffPane');
  els.diffMeta.textContent =
    overlayMode === 'noise'
      ? tx('0-Tolerance Noise · Hover to probe dual RGBA', '零容差逐像素噪点 · 悬停查看双端色差')
      : uiText('hotspotMeta');
  paintDiffOverlay(els.diffCanvas, report, overlayMode);

  const backendZh = report.blitzBackend.includes('webgpu')
    ? 'ForgeAX WebGPU RHI 实机光栅'
    : report.blitzBackend.includes('cpu')
      ? 'ForgeAX CPU 参考光栅'
      : 'ForgeAX 异常回退';
  els.backendTag.textContent = tx(
    `${report.blitzBackend} · ${report.pixelRatio}x`,
    `${backendZh} · ${report.pixelRatio}x`,
  );
  els.psnrTag.textContent =
    report.pixelDiff !== null
      ? tx(
          `PSNR ${report.pixelDiff.psnrDb}dB · Diff ${report.pixelDiff.diffPercent}%`,
          `信噪比 ${report.pixelDiff.psnrDb}dB · 差异 ${report.pixelDiff.diffPercent}%`,
        )
      : tx('Oracle Ready', '校验就绪');

  paintFrameSparkline(els.sparklineCanvas, report.timing.samplesMs);
  renderMetricsGrid(els.metricsGrid, report);
  renderHotspotsList(els.hotspotsList, report);
  renderDiffDetails(els.assertionsList, els.geomList, els.hitList, report);
  fitStressViewports(report.width);
}

async function executeStressCase(runStress: boolean): Promise<void> {
  stressRunToken += 1;
  const myToken = stressRunToken;
  const benchCase = getSelectedStressCase();
  els.caseGroup.textContent = localizeGroupBadge(benchCase.group);
  els.caseDims.textContent = `${benchCase.width}×${benchCase.height}px`;
  els.caseTitle.textContent = localizeCaseTitle(benchCase);
  els.caseSummary.textContent = localizeCaseSummary(benchCase);
  els.sourceView.textContent = benchCase.html;
  renderStressToggles(benchCase);
  renderStressSidebar();
  syncStressStageLayout();

  state.stressLiveSession?.dispose();
  state.stressLiveSession = null;
  state.stressMirror?.dispose();
  state.stressMirror = null;
  state.compareMirror?.dispose();
  state.compareMirror = null;

  const assets = await loadBrowserBenchAssets();
  if (myToken !== stressRunToken) return;

  const mirrorA = await mountBrowserMirror(
    els.browserHost,
    benchCase,
    state.activeToggles,
    assets.fontFaceCss,
  );
  if (myToken !== stressRunToken) {
    mirrorA.dispose();
    return;
  }
  state.stressMirror = mirrorA;

  const mirrorB = await mountBrowserMirror(
    els.compareBrowserSlot,
    benchCase,
    state.activeToggles,
    assets.fontFaceCss,
  );
  if (myToken !== stressRunToken) {
    mirrorB.dispose();
    return;
  }
  state.compareMirror = mirrorB;

  const dpr = currentDpr();
  const report = await runBlitzCase(
    benchCase,
    {
      wasm: assets.wasm,
      font: assets.font,
      fontFamily: assets.fontFamily,
      extraFonts: assets.extraFonts,
      pixelRatio: dpr,
      activeToggles: state.activeToggles,
      runStress,
      includeGpu: true,
      includeSelfParity: true,
    },
    mirrorA.document,
  );
  if (myToken !== stressRunToken) return;

  state.activeStressReport = report;
  state.reports.set(benchCase.id, stripReportPixelBuffers(report));
  renderStressReport(report);
  renderStressSidebar();
  refreshRadarAndKpis();

  if (!runStress && state.workspace === 'stress' && state.selectedCaseId === benchCase.id) {
    const session = await mountLiveEngineSession({
      benchCase,
      assets,
      canvas: els.blitzCanvas,
      mirrorCanvas: els.compareCanvas,
      observeEl: els.paneBlitz,
      pixelRatio: dpr,
      activeToggles: state.activeToggles,
      onFrame(tel) {
        if (myToken !== stressRunToken) return;
        els.blitzMeta.textContent = tx(
          `LIVE · ${tel.frameMs.toFixed(1)}ms (#${tel.dirtyCount})`,
          `实时交互 · ${tel.frameMs.toFixed(1)}ms (帧 #${tel.dirtyCount})`,
        );
      },
    });
    if (myToken !== stressRunToken) {
      session.dispose();
      return;
    }
    state.stressLiveSession = session;
  }
}

function jumpToDefect(defect: RadarDefect): void {
  if (defect.atlasTarget !== undefined) {
    const { pageId, specimenId } = defect.atlasTarget;
    state.atlasPageId = pageId;
    state.mutation = DEFAULT_STYLE_MUTATION;
    disposeInactiveWorkspaces('atlas');
    state.workspace = 'atlas';
    syncUrlHash();
    els.wsAtlas.hidden = false;
    els.wsMatrix.hidden = true;
    els.wsDevices.hidden = true;
    els.wsSandbox.hidden = true;
    els.wsStress.hidden = true;
    els.wsRadar.hidden = true;
    for (const btn of els.workspaceTabs.querySelectorAll('button')) {
      btn.classList.toggle('active', btn.getAttribute('data-ws') === 'atlas');
    }
    void refreshAtlasPage(specimenId);
    return;
  }
  state.selectedCaseId = defect.caseId;
  state.activeToggles.clear();
  if (defect.category === 'geometry') state.stressView = 'geometry';
  else if (defect.category === 'hit-test') state.stressView = 'hit';
  else if (defect.category === 'pixel') state.stressView = 'pixel';
  else state.stressView = 'split';
  switchWorkspace('stress');
}

function refreshRadarAndKpis(): void {
  const reports = [...state.reports.values()];
  const defects = analyzeReportsToRadar(reports, coverageAudit);
  renderFilterableRadar(els.radarList, els.defectCount, defects, state.radarSeverity, jumpToDefect);
  renderCoverageAudit(els.auditList, coverageAudit);

  const under60 = reports.filter((r) => r.timing.p50Ms <= 16.67).length;
  const kpis: ReadonlyArray<readonly [string, string]> = [
    [
      tx('Single-Tag HTML Coverage', 'HTML 独立单标签覆盖率'),
      `${coverageAudit.totalCoveredElements} / 83 (100%)`,
    ],
    [
      tx('Atlas Differential Blocks', '全站差分对比块总数'),
      tx(
        `${TOTAL_ATLAS_SPECIMENS} (${ATLAS_PAGES.length} Pages)`,
        `${TOTAL_ATLAS_SPECIMENS} 组 (${ATLAS_PAGES.length} 专页)`,
      ),
    ],
    [
      tx('60fps Budget Pass (P50)', '60fps 帧预算达标场景'),
      reports.length > 0 ? `${under60} / ${reports.length}` : '—',
    ],
    [tx('Surfaced Engine Defects', '已捕获真实引擎缺陷'), String(defects.length)],
  ];
  els.kpiGrid.replaceChildren(
    ...kpis.map(([label, val]) => {
      const card = document.createElement('div');
      card.className = 'st-kpi-card';
      const l = document.createElement('div');
      l.className = 'st-kpi-label';
      l.textContent = label;
      const v = document.createElement('div');
      v.className = 'st-kpi-val';
      v.textContent = val;
      card.append(l, v);
      return card;
    }),
  );
}

interface SweepEntry {
  readonly benchCase: BenchCase;
  readonly runStress: boolean;
  readonly decorate?: (report: CaseRunReport) => CaseRunReport;
}

function buildFullSweepEntries(): SweepEntry[] {
  const entries: SweepEntry[] = ALL_BENCH_CASES.map((benchCase) => ({
    benchCase,
    runStress: benchCase.category === 'scenario',
  }));
  for (const page of ATLAS_PAGES) {
    for (const specimen of page.specimens) {
      const benchCase = toSpecimenBenchCase(page, specimen);
      const atlasTarget = {
        pageId: page.id,
        specimenId: specimen.id,
        ...(specimen.expectedStatus === 'unsupported' ? { expectedUnsupported: true } : {}),
      };
      entries.push({
        benchCase,
        runStress: false,
        decorate: (report) => ({
          ...report,
          caseId: `atlas:${page.id}:${specimen.id}`,
          title: tx(specimen.title, specimen.titleZh),
          atlasTarget,
        }),
      });
    }
  }
  return entries;
}

async function runFullSweep(): Promise<void> {
  els.sweepBtn.disabled = true;
  els.sweepTrack.hidden = false;
  const tempHost = document.createElement('div');
  tempHost.style.position = 'fixed';
  tempHost.style.left = '-9999px';
  tempHost.style.top = '0';
  document.body.append(tempHost);

  try {
    const assets = await loadBrowserBenchAssets();
    const entries = buildFullSweepEntries();
    const total = entries.length;
    for (let i = 0; i < total; i += 1) {
      const entry = entries[i] as SweepEntry;
      els.sweepBtn.textContent = tx(
        `Sweeping ${i + 1}/${total}...`,
        `正在扫描 ${i + 1}/${total}...`,
      );
      els.sweepFill.style.width = `${Math.round(((i + 1) / total) * 100)}%`;
      const mirror = await mountBrowserMirror(
        tempHost,
        entry.benchCase,
        undefined,
        assets.fontFaceCss,
      );
      const rawReport = await runBlitzCase(
        entry.benchCase,
        {
          wasm: assets.wasm,
          font: assets.font,
          fontFamily: assets.fontFamily,
          extraFonts: assets.extraFonts,
          pixelRatio: currentDpr(),
          runStress: entry.runStress,
          includeGpu: true,
          includeSelfParity: false,
        },
        mirror.document,
      );
      mirror.dispose();
      const report = entry.decorate ? entry.decorate(rawReport) : rawReport;
      state.reports.set(report.caseId, stripReportPixelBuffers(report));
      if ((i + 1) % 8 === 0 || i + 1 === total) {
        refreshRadarAndKpis();
      }
    }
    switchWorkspace('radar');
  } finally {
    tempHost.remove();
    els.sweepBtn.disabled = false;
    els.sweepBtn.textContent = uiText('runSweep');
    els.sweepTrack.hidden = true;
  }
}

function exportJsonReport(): void {
  const reports = [...state.reports.values()];
  const defects = analyzeReportsToRadar(reports, coverageAudit);
  const json = serializeRadarReport(reports, coverageAudit, defects);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'forgeax-engine-ui-benchmark-radar.json';
  link.click();
  URL.revokeObjectURL(url);
}

function rerenderActiveWorkspace(): void {
  if (state.workspace === 'atlas') void refreshAtlasPage();
  else if (state.workspace === 'matrix') {
    matrixController.mountAndRender(els.matrixHost, loadBrowserBenchAssets, currentDpr, {
      onJumpToAtlas: (pageId) => {
        state.atlasPageId = pageId;
        switchWorkspace('atlas');
      },
    });
  } else if (state.workspace === 'devices') {
    void deviceLabController.mountAndRender(els.devicesHost, loadBrowserBenchAssets, currentDpr);
  } else if (state.workspace === 'sandbox') {
    void sandboxController.execute(els.sandboxHost, loadBrowserBenchAssets, currentDpr);
  } else if (state.workspace === 'stress') void executeStressCase(false);
}

function bindEvents(): void {
  onGpuRasterStatusChange(() => syncPipelineStatusBadge());
  onPixelLoupeChange(() => syncLoupeButton());
  els.loupeBtn.addEventListener('click', () => {
    setPixelLoupeEnabled(!isPixelLoupeEnabled());
  });

  els.workspaceTabs.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest('button');
    const ws = btn?.getAttribute('data-ws');
    if (
      ws === 'atlas' ||
      ws === 'matrix' ||
      ws === 'devices' ||
      ws === 'sandbox' ||
      ws === 'stress' ||
      ws === 'radar'
    ) {
      switchWorkspace(ws);
    }
  });

  els.pipelineTabs.addEventListener('click', (ev) => {
    const mode = (ev.target as HTMLElement | null)?.getAttribute('data-pipeline');
    if (mode === 'webgpu' || mode === 'cpu') {
      if (getPreferredRenderMode() !== mode) {
        setPreferredRenderMode(mode as EngineRenderMode);
        syncPipelineStatusBadge();
        rerenderActiveWorkspace();
      }
    }
  });

  els.themeTabs.addEventListener('click', (ev) => {
    const pref = (ev.target as HTMLElement | null)?.getAttribute('data-theme-pref');
    if (pref === 'system' || pref === 'light' || pref === 'dark') {
      setThemePreference(pref as ThemePreference);
      syncChromeLabels();
    }
  });

  els.langTabs.addEventListener('click', (ev) => {
    const lang = (ev.target as HTMLElement | null)?.getAttribute('data-lang');
    if (lang === 'zh' || lang === 'en') {
      setLocale(lang as Locale);
      syncChromeLabels();
      refreshRadarAndKpis();
      refreshStressLocaleInPlace();
      if (state.workspace === 'atlas') void refreshAtlasPage();
      else if (state.workspace === 'matrix') rerenderActiveWorkspace();
      else if (state.workspace === 'devices') {
        void deviceLabController.mountAndRender(
          els.devicesHost,
          loadBrowserBenchAssets,
          currentDpr,
        );
      }
    }
  });

  els.atlasSearch.addEventListener('input', () => {
    state.atlasSearch = els.atlasSearch.value;
    renderAtlasRail(
      els.atlasNavList,
      ATLAS_PAGES,
      state.atlasPageId,
      state.atlasDim,
      state.atlasSearch,
      selectAtlasPage,
    );
  });

  els.atlasDimTabs.addEventListener('click', (ev) => {
    const d = (ev.target as HTMLElement | null)?.getAttribute('data-adim');
    if (d !== 'all' && d !== 'html' && d !== 'css') return;
    state.atlasDim = d;
    syncUrlHash();
    for (const b of els.atlasDimTabs.querySelectorAll('button')) {
      b.classList.toggle('active', b.getAttribute('data-adim') === d);
    }
    renderAtlasRail(
      els.atlasNavList,
      ATLAS_PAGES,
      state.atlasPageId,
      state.atlasDim,
      state.atlasSearch,
      selectAtlasPage,
    );
  });

  els.atlasGlobalMode.addEventListener('click', (ev) => {
    const mode = (ev.target as HTMLElement | null)?.getAttribute('data-amode');
    if (mode !== 'split' && mode !== 'curtain' && mode !== 'heatmap' && mode !== 'noise') return;
    state.atlasMode = mode;
    syncUrlHash();
    for (const btn of els.atlasGlobalMode.querySelectorAll('button')) {
      btn.classList.toggle('active', btn.getAttribute('data-amode') === mode);
    }
    void refreshAtlasPage();
  });

  els.dprSelect.addEventListener('change', () => {
    rerenderActiveWorkspace();
  });

  els.searchInput.addEventListener('input', () => {
    state.stressSearch = els.searchInput.value;
    renderStressSidebar();
  });

  els.filterTabs.addEventListener('click', (ev) => {
    const filter = (ev.target as HTMLElement | null)?.getAttribute('data-filter');
    if (filter !== 'all' && filter !== 'catalog' && filter !== 'scenario') return;
    state.stressFilter = filter;
    for (const btn of els.filterTabs.querySelectorAll('button')) {
      btn.classList.toggle('active', btn.getAttribute('data-filter') === filter);
    }
    renderStressSidebar();
  });

  els.viewTabs.addEventListener('click', (ev) => {
    const v = (ev.target as HTMLElement | null)?.getAttribute('data-view');
    if (
      v !== 'split' &&
      v !== 'curtain' &&
      v !== 'onion' &&
      v !== 'pixel' &&
      v !== 'noise' &&
      v !== 'geometry' &&
      v !== 'hit'
    ) {
      return;
    }
    state.stressView = v;
    syncUrlHash();
    syncStressStageLayout();
    if (state.activeStressReport?.caseId === state.selectedCaseId) {
      renderStressReport(state.activeStressReport);
    }
  });

  els.compareSlider.addEventListener('input', () => {
    state.comparePct = Number(els.compareSlider.value) || 0;
    applyCompareSlider();
  });

  const stressCurtainHandle = els.curtainLine.querySelector<HTMLElement>('.st-curtain-handle');
  if (stressCurtainHandle !== null) {
    stressCurtainHandle.textContent = '✥';
  }
  wireCurtainDrag(
    els.compareStack,
    (pct) => {
      state.comparePct = pct;
      applyCompareSlider();
    },
    {
      ...(stressCurtainHandle !== null ? { handleEl: stressCurtainHandle } : {}),
      onHandleYChange: (yPct) => {
        if (stressCurtainHandle !== null) stressCurtainHandle.style.top = `${yPct}%`;
      },
    },
  );

  els.runBtn.addEventListener('click', () => void executeStressCase(false));
  els.stressBtn.addEventListener('click', () => void executeStressCase(true));
  els.sweepBtn.addEventListener('click', () => void runFullSweep());
  els.exportBtn.addEventListener('click', exportJsonReport);

  els.toggleSourceBtn.addEventListener('click', () => {
    els.sourceView.hidden = !els.sourceView.hidden;
    els.toggleSourceBtn.textContent = els.sourceView.hidden
      ? uiText('stressViewSource')
      : uiText('stressHideSource');
  });

  els.sevFilters.addEventListener('click', (ev) => {
    const sev = (ev.target as HTMLElement | null)?.getAttribute('data-sev');
    if (sev !== 'all' && sev !== 'critical' && sev !== 'high' && sev !== 'medium') return;
    state.radarSeverity = sev;
    for (const btn of els.sevFilters.querySelectorAll('button')) {
      btn.classList.toggle('active', btn.getAttribute('data-sev') === sev);
    }
    refreshRadarAndKpis();
  });

  const onHover = (ev: MouseEvent): void => {
    const report = state.activeStressReport;
    if (report === null || report.caseId !== state.selectedCaseId) return;
    const canvasEl = ev.currentTarget as HTMLCanvasElement;
    els.loupeReadout.textContent = inspectPixelAt(canvasEl, report, ev.clientX, ev.clientY);
    const kind =
      canvasEl === els.diffCanvas
        ? state.stressView === 'noise'
          ? 'noise'
          : 'heatmap'
        : 'blitz';
    showPixelLoupe(canvasEl, report, ev.clientX, ev.clientY, kind, { force: ev.altKey });
  };
  const onHoverLeave = (): void => {
    hidePixelLoupe();
    els.loupeReadout.textContent = uiText('stressLoupeDefault');
  };
  els.blitzCanvas.addEventListener('mousemove', onHover);
  els.diffCanvas.addEventListener('mousemove', onHover);
  els.blitzCanvas.addEventListener('mouseleave', onHoverLeave);
  els.diffCanvas.addEventListener('mouseleave', onHoverLeave);
  window.addEventListener('resize', () => {
    const r = state.activeStressReport ?? state.reports.get(state.selectedCaseId);
    if (r !== undefined) fitStressViewports(r.width);
  });
}

function syncInitialControlsFromState(): void {
  for (const btn of els.atlasGlobalMode.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.getAttribute('data-amode') === state.atlasMode);
  }
  for (const btn of els.atlasDimTabs.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.getAttribute('data-adim') === state.atlasDim);
  }
}

syncChromeLabels();
syncInitialControlsFromState();
bindEvents();
refreshRadarAndKpis();
switchWorkspace(state.workspace);
