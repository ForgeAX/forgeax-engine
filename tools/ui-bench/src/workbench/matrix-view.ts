import type { SupportStatus } from '../catalog/atlas-types.ts';
import {
  COMPATIBILITY_MATRIX_ITEMS,
  type CompatibilityItem,
  ENGINE_CAPABILITY_AUDIT,
  type LimitationCause,
  type MatrixCategory,
  toCompatibilityProbeCase,
  UNSUPPORTED_KEYWORD_MAP,
  WPT_FLAG_LABELS,
} from '../catalog/compatibility-matrix.ts';
import type { BrowserBenchAssets } from '../harness/assets.ts';
import { type BrowserMirrorHandle, mountBrowserMirror, runBlitzCase } from '../harness/runner.ts';
import { tx, uiText } from './i18n.ts';
import { paintBlitzCanvas } from './panels.ts';

export interface MatrixViewCallbacks {
  readonly onJumpToAtlas: (pageId: string) => void;
}

function releaseContainerCanvases(root: HTMLElement | null): void {
  if (root === null) return;
  for (const canvas of root.querySelectorAll('canvas')) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export class CompatibilityMatrixController {
  private statusFilter: 'all' | SupportStatus = 'all';
  private categoryFilter: 'all' | MatrixCategory = 'all';
  private searchQuery = '';
  private activeMirrors: BrowserMirrorHandle[] = [];
  private renderToken = 0;
  private listToken = 0;
  private host: HTMLElement | null = null;
  private listHost: HTMLElement | null = null;

  private disposeListProbes(): void {
    this.listToken += 1;
    for (const m of this.activeMirrors) {
      m.dispose();
    }
    this.activeMirrors = [];
    releaseContainerCanvases(this.listHost);
  }

  public dispose(): void {
    this.renderToken += 1;
    this.disposeListProbes();
    releaseContainerCanvases(this.host);
    this.host?.replaceChildren();
    this.host = null;
    this.listHost = null;
  }

  public mountAndRender(
    host: HTMLElement,
    loadAssets: () => Promise<BrowserBenchAssets>,
    getDpr: () => number,
    callbacks: MatrixViewCallbacks,
  ): void {
    this.dispose();
    this.host = host;
    const myToken = this.renderToken;

    const shell = document.createElement('div');
    shell.className = 'st-radar-container';

    // Top KPI summary
    const kpiGrid = document.createElement('section');
    kpiGrid.className = 'st-kpi-grid';
    const supCount = COMPATIBILITY_MATRIX_ITEMS.filter((i) => i.status === 'supported').length;
    const partCount = COMPATIBILITY_MATRIX_ITEMS.filter((i) => i.status === 'partial').length;
    const unsupCount = COMPATIBILITY_MATRIX_ITEMS.filter((i) => i.status === 'unsupported').length;
    const driftCount = ENGINE_CAPABILITY_AUDIT.profileDrifts.length;

    const kpis: ReadonlyArray<readonly [string, string, string]> = [
      [tx('Unsupported (HTML/CSS Gaps)', '暂不支持（不可用项）'), String(unsupCount), 'is-coral'],
      [tx('Partial / Bounded Support', '部分支持（存在边界限制）'), String(partCount), 'is-amber'],
      [tx('Verified Supported Suites', '引擎实机支持模块'), String(supCount), 'is-emerald'],
      [
        tx('Engine vs Profile Drifts', '源码已实现但 Profile 漏录'),
        String(driftCount),
        driftCount > 0 ? 'is-amber' : '',
      ],
    ];
    for (const [label, val, cls] of kpis) {
      const card = document.createElement('div');
      card.className = 'st-kpi-card';
      const l = document.createElement('div');
      l.className = 'st-kpi-label';
      l.textContent = label;
      const v = document.createElement('div');
      v.className = `st-kpi-val ${cls}`.trim();
      v.textContent = val;
      card.append(l, v);
      kpiGrid.append(card);
    }

    // Header & Filter toolbar
    const hero = document.createElement('section');
    hero.className = 'st-hero-card';

    const title = document.createElement('h1');
    title.className = 'st-hero-title';
    title.textContent = tx(
      'HTML & CSS Compatibility Matrix (Engine Source Audit + Live Probes)',
      'HTML / CSS 能力支持矩阵（引擎源码审计 + 实机对照）',
    );
    const sub = document.createElement('p');
    sub.className = 'st-hero-subtitle';
    sub.textContent = tx(
      `Audited against ${ENGINE_CAPABILITY_AUDIT.scannedRustFiles} Rust source files in blitz-paint/stylo_taffy/blitz-dom & UI_AUTHORING_PROFILE. Expand any probe card to compare Browser vs ForgeAX Engine live.`,
      `基于 third_party/blitz ${ENGINE_CAPABILITY_AUDIT.scannedRustFiles} 个 Rust 源码文件与 UI_AUTHORING_PROFILE 交叉审计，覆盖标准 HTML/CSS 常见缺口与实机对照；支持一键展开验证浏览器 vs ForgeAX 引擎真实渲染差异。`,
    );

    const filterRow = document.createElement('div');
    filterRow.className = 'st-matrix-toolbar';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'st-matrix-search';
    searchInput.value = this.searchQuery;
    searchInput.placeholder = tx(
      'Search tag or CSS (e.g. sticky, dialog, subgrid, backdrop-filter, date)...',
      '搜索任意标签或属性（如 sticky、dialog、subgrid、backdrop-filter、date）...',
    );

    const statusBar = document.createElement('div');
    statusBar.className = 'st-pill-group';
    const statuses: ReadonlyArray<readonly ['all' | SupportStatus, string]> = [
      [
        'all',
        tx(
          `All (${COMPATIBILITY_MATRIX_ITEMS.length})`,
          `全部 (${COMPATIBILITY_MATRIX_ITEMS.length})`,
        ),
      ],
      ['unsupported', tx(`Unsupported (${unsupCount})`, `暂不支持 (${unsupCount})`)],
      ['partial', tx(`Partial (${partCount})`, `部分支持 (${partCount})`)],
      ['supported', tx(`Supported (${supCount})`, `已支持 (${supCount})`)],
    ];

    const catBar = document.createElement('div');
    catBar.className = 'st-pill-group';
    const categories: ReadonlyArray<readonly ['all' | MatrixCategory, string]> = [
      ['all', tx('All Types', '全部分类')],
      ['html-tag', tx('HTML Tags', 'HTML 标签')],
      ['form-input', tx('Form Inputs', '表单控件')],
      ['css-layout', tx('CSS Layout', 'CSS 布局')],
      ['css-visual', tx('CSS 3D / Visual', 'CSS 3D 与视觉')],
      ['css-rule', tx('Selectors / Rules', '伪类与 @规则')],
      ['css-interaction', tx('Interaction', '交互属性')],
    ];

    const listHost = document.createElement('div');
    listHost.className = 'st-matrix-list';
    this.listHost = listHost;

    const renderList = (): void => {
      this.disposeListProbes();
      const myListToken = this.listToken;
      const q = this.searchQuery.trim().toLowerCase();
      const filtered = COMPATIBILITY_MATRIX_ITEMS.filter((item) => {
        if (this.statusFilter !== 'all' && item.status !== this.statusFilter) return false;
        if (this.categoryFilter !== 'all' && item.category !== this.categoryFilter) return false;
        if (q.length === 0) return true;
        const hay = [
          item.name,
          item.summary,
          item.summaryZh,
          item.details ?? '',
          item.detailsZh ?? '',
          item.workaround ?? '',
          item.workaroundZh ?? '',
          ...(item.wptFlags ?? []),
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'st-bento-card';
        empty.textContent = tx('No matching features found.', '未找到匹配的 HTML / CSS 特性。');
        listHost.replaceChildren(empty);
        return;
      }

      listHost.replaceChildren(
        ...filtered.map((item) =>
          this.buildRow(item, loadAssets, getDpr, callbacks, myToken, myListToken),
        ),
      );
    };

    for (const [st, lbl] of statuses) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = lbl;
      b.classList.toggle('active', this.statusFilter === st);
      b.addEventListener('click', () => {
        this.statusFilter = st;
        for (const el of statusBar.querySelectorAll('button')) el.classList.remove('active');
        b.classList.add('active');
        renderList();
      });
      statusBar.append(b);
    }

    for (const [cat, lbl] of categories) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = lbl;
      b.classList.toggle('active', this.categoryFilter === cat);
      b.addEventListener('click', () => {
        this.categoryFilter = cat;
        for (const el of catBar.querySelectorAll('button')) el.classList.remove('active');
        b.classList.add('active');
        renderList();
      });
      catBar.append(b);
    }

    searchInput.addEventListener('input', () => {
      this.searchQuery = searchInput.value;
      renderList();
    });

    filterRow.append(searchInput, statusBar, catBar);
    hero.append(title, sub, filterRow);

    // Engine Source vs profile.ts Drift Drawer
    const driftDrawer = document.createElement('details');
    driftDrawer.className = 'st-jump-drawer';
    const driftSummary = document.createElement('summary');
    driftSummary.textContent = tx(
      `Source Audit: ${ENGINE_CAPABILITY_AUDIT.profileDrifts.length} features implemented in engine Rust source but missing from profile.ts (click to inspect)`,
      `源码交叉审计：发现 ${ENGINE_CAPABILITY_AUDIT.profileDrifts.length} 项引擎已实现但 profile.ts 静态清单漏录的能力（点击展开）`,
    );
    const driftGrid = document.createElement('div');
    driftGrid.className = 'st-kw-grid';
    for (const d of ENGINE_CAPABILITY_AUDIT.profileDrifts) {
      const row = document.createElement('div');
      row.className = 'st-kw-row';
      const p = document.createElement('code');
      p.className = 'st-kw-prop';
      p.textContent = d.name;
      const v = document.createElement('span');
      v.className = 'st-kw-vals';
      v.textContent = `${tx(d.noteEn, d.noteZh)} [${d.evidence.join(', ')}]`;
      row.append(p, v);
      driftGrid.append(row);
    }
    driftDrawer.append(driftSummary, driftGrid);

    // Synced unsupportedKeywords drawer
    const kwDrawer = document.createElement('details');
    kwDrawer.className = 'st-jump-drawer';
    const kwSummary = document.createElement('summary');
    kwSummary.textContent = tx(
      `UI_AUTHORING_PROFILE.css.unsupportedKeywords (${Object.keys(UNSUPPORTED_KEYWORD_MAP).length} properties)`,
      `UI_AUTHORING_PROFILE.css.unsupportedKeywords 静态受限关键字（${Object.keys(UNSUPPORTED_KEYWORD_MAP).length} 项属性 · 点击展开）`,
    );
    const kwGrid = document.createElement('div');
    kwGrid.className = 'st-kw-grid';
    for (const [prop, vals] of Object.entries(UNSUPPORTED_KEYWORD_MAP)) {
      const row = document.createElement('div');
      row.className = 'st-kw-row';
      const p = document.createElement('code');
      p.className = 'st-kw-prop';
      p.textContent = prop;
      const v = document.createElement('span');
      v.className = 'st-kw-vals';
      v.textContent = vals.join(', ');
      row.append(p, v);
      kwGrid.append(row);
    }
    kwDrawer.append(kwSummary, kwGrid);

    shell.append(kpiGrid, hero, driftDrawer, kwDrawer, listHost);
    host.replaceChildren(shell);
    renderList();
  }

  private buildRow(
    item: CompatibilityItem,
    loadAssets: () => Promise<BrowserBenchAssets>,
    getDpr: () => number,
    callbacks: MatrixViewCallbacks,
    expectedToken: number,
    expectedListToken: number,
  ): HTMLElement {
    const card = document.createElement('article');
    card.className = `st-matrix-card status-${item.status}`;

    const top = document.createElement('div');
    top.className = 'st-matrix-head';

    const left = document.createElement('div');
    left.className = 'st-matrix-main';

    const titleRow = document.createElement('div');
    titleRow.className = 'st-matrix-title-row';

    const statusBadge = document.createElement('span');
    statusBadge.className = `st-compat-badge status-${item.status}`;
    statusBadge.textContent = formatStatusLabel(item.status);

    const nameEl = document.createElement('code');
    nameEl.className = 'st-matrix-name';
    nameEl.textContent = item.name;

    const causeBadge = document.createElement('span');
    causeBadge.className = 'st-dim-chip';
    causeBadge.textContent = formatCauseLabel(item.cause);

    titleRow.append(statusBadge, nameEl, causeBadge);

    if (item.wptFlags !== undefined) {
      for (const fl of item.wptFlags) {
        const meta = WPT_FLAG_LABELS[fl];
        const chip = document.createElement('span');
        chip.className = 'st-token';
        chip.textContent = tx(meta.en, meta.zh);
        titleRow.append(chip);
      }
    }

    if (item.sourceEvidence !== undefined) {
      const evChip = document.createElement('span');
      evChip.className = 'st-token';
      evChip.textContent = item.sourceEvidence;
      titleRow.append(evChip);
    }

    const summary = document.createElement('p');
    summary.className = 'st-matrix-summary';
    summary.textContent = tx(item.summary, item.summaryZh);
    left.append(titleRow, summary);

    if (item.workaround !== undefined) {
      const wk = document.createElement('div');
      wk.className = 'st-matrix-workaround';
      wk.textContent = `${tx('Workaround: ', '替代建议：')}${tx(item.workaround, item.workaroundZh)}`;
      left.append(wk);
    }

    if (item.details !== undefined) {
      const det = document.createElement('details');
      det.className = 'st-matrix-details';
      const s = document.createElement('summary');
      s.textContent = tx('Inspect full admitted list / notes', '查看完整清单 / 技术说明');
      const p = document.createElement('div');
      p.className = 'st-matrix-details-body';
      p.textContent = tx(item.details, item.detailsZh);
      det.append(s, p);
      left.append(det);
    }

    const actions = document.createElement('div');
    actions.className = 'st-matrix-actions';

    if (item.atlasPageId !== undefined) {
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'st-btn-mini';
      jumpBtn.textContent = tx('Open in Atlas ↗', '前往图鉴 ↗');
      const targetId = item.atlasPageId;
      jumpBtn.addEventListener('click', () => callbacks.onJumpToAtlas(targetId));
      actions.append(jumpBtn);
    }

    const probeHost = document.createElement('div');
    probeHost.className = 'st-matrix-probe';
    probeHost.hidden = true;

    const probeCase = toCompatibilityProbeCase(item);
    if (probeCase !== null) {
      let mounted = false;
      const probeBtn = document.createElement('button');
      probeBtn.type = 'button';
      probeBtn.className = 'st-btn-mini';
      probeBtn.textContent = tx('Live Diff ▾', '实机对照 ▾');
      probeBtn.addEventListener('click', async () => {
        const opening = Boolean(probeHost.hidden);
        probeHost.hidden = !opening;
        probeBtn.classList.toggle('active', opening);
        probeBtn.textContent = opening
          ? tx('Hide Diff ▴', '收起对照 ▴')
          : tx('Live Diff ▾', '实机对照 ▾');
        if (!opening || mounted) return;
        mounted = true;

        probeHost.textContent = tx(
          'Running Browser vs ForgeAX Engine probe...',
          '正在运行浏览器 vs ForgeAX 引擎实机对照...',
        );
        const assets = await loadAssets();
        if (expectedToken !== this.renderToken || expectedListToken !== this.listToken) return;

        const grid = document.createElement('div');
        grid.className = 'st-specimen-grid';

        const browserSlot = document.createElement('div');
        const engineCanvas = document.createElement('canvas');
        const statusLine = document.createElement('div');
        statusLine.className = 'st-matrix-probe-meta';

        const makePane = (
          lbl: string,
          meta: string,
          dot: string,
          child: HTMLElement,
        ): HTMLElement => {
          const pane = document.createElement('div');
          pane.className = 'st-viewport-card';
          const bar = document.createElement('div');
          bar.className = 'st-vp-bar';
          const span = document.createElement('span');
          span.className = 'st-vp-label';
          const d = document.createElement('span');
          d.className = dot;
          span.append(d, document.createTextNode(lbl));
          const m = document.createElement('span');
          m.className = 'st-vp-meta';
          m.textContent = meta;
          bar.append(span, m);
          const well = document.createElement('div');
          well.className = 'st-vp-well';
          well.append(child);
          pane.append(bar, well);
          return pane;
        };

        grid.append(
          makePane(uiText('htmlNative'), uiText('groundTruth'), 'st-dot-cyan', browserSlot),
          makePane(uiText('blitzRaster'), uiText('retinaBuffer'), 'st-dot-emerald', engineCanvas),
        );
        probeHost.replaceChildren(statusLine, grid);

        const mirror = await mountBrowserMirror(
          browserSlot,
          probeCase,
          undefined,
          assets.fontFaceCss,
        );
        if (expectedToken !== this.renderToken || expectedListToken !== this.listToken) {
          mirror.dispose();
          return;
        }
        this.activeMirrors.push(mirror);

        const report = await runBlitzCase(
          probeCase,
          {
            wasm: assets.wasm,
            font: assets.font,
            fontFamily: assets.fontFamily,
            extraFonts: assets.extraFonts,
            pixelRatio: getDpr(),
            runStress: false,
            includeGpu: true,
            includeSelfParity: false,
          },
          mirror.document,
        );
        if (expectedToken !== this.renderToken || expectedListToken !== this.listToken) return;

        paintBlitzCanvas(engineCanvas, report);
        if (report.pixelDiff !== null) {
          const matchPct = Math.max(0, 100 - report.pixelDiff.diffPercent);
          const verdict =
            item.status === 'supported'
              ? matchPct >= 95
                ? tx('Verified Native Parity', '实机验证通过 — 与浏览器渲染一致')
                : tx('Minor Visual Drift Detected', '已支持但存在轻微像素差异')
              : matchPct >= 96
                ? tx(
                    'Unexpectedly High Parity — candidate for promotion!',
                    '实机还原度高于预期 — 可评估升级为已支持',
                  )
                : tx(
                    'Confirmed Engine Divergence (matches expected baseline)',
                    '已确认与浏览器存在差异（符合当前未支持基线）',
                  );
          statusLine.textContent = tx(
            `Match ${matchPct.toFixed(1)}% · ${report.pixelDiff.psnrDb}dB · ${report.timing.p50Ms}ms — ${verdict}`,
            `实测还原度 ${matchPct.toFixed(1)}% · ${report.pixelDiff.psnrDb}dB · ${report.timing.p50Ms}ms — ${verdict}`,
          );
        }
      });
      actions.append(probeBtn);
    }

    top.append(left, actions);
    card.append(top, probeHost);
    return card;
  }
}

function formatStatusLabel(status: SupportStatus): string {
  if (status === 'supported') return tx('Supported', '已支持');
  if (status === 'partial') return tx('Partial', '部分支持');
  return tx('Unsupported', '暂不支持');
}

function formatCauseLabel(cause: LimitationCause): string {
  switch (cause) {
    case 'native':
      return tx('Native Engine', '原生实现');
    case 'engine-unimplemented':
      return tx('Engine Unimplemented', '底层未实现');
    case 'host-adapter-missing':
      return tx('No Host Adapter', '缺宿主适配器');
    case 'authoring-policy':
      return tx('Authoring Policy', '准入策略限制');
    case 'profile-gap':
      return tx('Profile Gap', '准入清单缺口');
  }
}
