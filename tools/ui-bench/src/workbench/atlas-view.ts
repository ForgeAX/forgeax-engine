import {
  ATLAS_SECTIONS,
  type AtlasDimension,
  type AtlasPage,
  type AtlasSpecimen,
  buildDirectJumpChips,
  formatConciseSnippet,
  isDefaultMutation,
  type LiveStyleMutation,
  PROP_DIMENSIONS,
  type PropDimensionId,
  resolveSpecimenPropDim,
  toSpecimenBenchCase,
} from '../catalog/atlas.ts';
import { WPT_FLAG_LABELS } from '../catalog/compatibility-matrix.ts';
import type { BrowserBenchAssets } from '../harness/assets.ts';
import { type BrowserMirrorHandle, mountBrowserMirror, runBlitzCase } from '../harness/runner.ts';
import type { CaseRunReport } from '../harness/types.ts';
import {
  type LiveDualDragHandle,
  mountLiveDualEngineDragSession,
  wireCurtainDrag,
  wireSynchronizedPanDrag,
} from './drag-controller.ts';
import { tx, uiText } from './i18n.ts';
import { paintBlitzCanvas, paintDiffOverlay } from './panels.ts';

export type AtlasCompareMode = 'split' | 'curtain' | 'heatmap';
export type AxisFilterValue = 'all' | 'divergent' | PropDimensionId;

interface MountedSpecimenHandle {
  readonly mirror: BrowserMirrorHandle;
  readonly curtainMirror: BrowserMirrorHandle | null;
  readonly dragHandle: LiveDualDragHandle | null;
}

function matchesAtlasQuery(page: AtlasPage, q: string): boolean {
  if (q.length === 0) return true;
  if (page.badge.toLowerCase().includes(q)) return true;
  if (page.title.toLowerCase().includes(q) || page.titleZh.toLowerCase().includes(q)) return true;
  if (page.tags.some((t) => t.toLowerCase().includes(q))) return true;
  if ((page.inputTypes ?? []).some((t) => t.toLowerCase().includes(q))) return true;
  return page.attributes.some((a) => a.toLowerCase().includes(q));
}

export function renderAtlasRail(
  container: HTMLElement,
  pages: readonly AtlasPage[],
  selectedId: string,
  dimFilter: 'all' | AtlasDimension,
  searchQuery: string,
  onSelect: (pageId: string) => void,
): void {
  const q = searchQuery.trim().toLowerCase();
  const filtered = pages.filter(
    (p) => (dimFilter === 'all' || p.dimension === dimFilter) && matchesAtlasQuery(p, q),
  );

  const nodes: HTMLElement[] = [];
  for (const sec of ATLAS_SECTIONS) {
    const group = filtered.filter((p) => p.section === sec.id);
    if (group.length === 0) continue;
    const label = document.createElement('div');
    label.className = 'st-section-label';
    label.textContent = `${tx(sec.label, sec.labelZh)} (${group.length})`;
    nodes.push(label);

    for (const page of group) {
      nodes.push(createRailButton(page, page.id === selectedId, onSelect));
    }
  }
  container.replaceChildren(...nodes);
}

function formatRailSubtitle(page: AtlasPage): string {
  const raw = tx(page.title, page.titleZh).replace(/^<[^>]+>\s*/, '');
  const primary = raw.split(/\s+—\s+/)[0] ?? raw;
  return page.dimension === 'css' ? primary.replace(/^CSS\s+/i, '') : primary;
}

function createRailButton(
  page: AtlasPage,
  isSelected: boolean,
  onSelect: (pageId: string) => void,
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `st-nav-item${isSelected ? ' selected' : ''}`;
  btn.title = tx(page.title, page.titleZh);

  const left = document.createElement('div');
  left.className = 'st-nav-item-left';

  const tag = document.createElement('span');
  tag.className = 'st-nav-tag';
  tag.textContent = page.badge;

  const title = document.createElement('span');
  title.className = 'st-nav-title';
  title.textContent = formatRailSubtitle(page);
  left.append(tag, title);

  const count = document.createElement('span');
  count.className = 'st-nav-count-pill';
  count.textContent = `${page.specimens.length}`;
  btn.append(left, count);
  btn.addEventListener('click', () => onSelect(page.id));
  return btn;
}

export function renderDirectJumpMatrix(
  container: HTMLElement,
  selectedId: string,
  onSelect: (pageId: string) => void,
): void {
  const chips = buildDirectJumpChips();
  container.replaceChildren(
    ...chips.map((chip) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `st-jump-chip ${chip.kind}${chip.pageId === selectedId ? ' active' : ''}`;
      b.textContent = chip.label;
      b.addEventListener('click', () => onSelect(chip.pageId));
      return b;
    }),
  );
}

export function renderMutatorToolbar(
  container: HTMLElement,
  mutation: LiveStyleMutation,
  onChange: (next: LiveStyleMutation) => void,
): void {
  container.innerHTML = '';
  const title = document.createElement('span');
  title.className = 'st-mut-title';
  title.textContent = `⚡ ${uiText('mutTitle')}:`;

  const fontSel = makeSelect(
    uiText('mutFont'),
    [
      ['default', tx('Default', '默认字体')],
      ['DejaVu Sans', 'DejaVu Sans'],
      ['DejaVu Sans Mono', 'DejaVu Mono'],
      ['Antonio', 'Antonio'],
    ],
    mutation.fontFamily,
    (v) => onChange({ ...mutation, fontFamily: v as LiveStyleMutation['fontFamily'] }),
  );

  const weightSel = makeSelect(
    uiText('mutWeight'),
    [
      ['default', tx('Auto', '默认字重')],
      ['300', tx('300 Light', '300 细体')],
      ['400', tx('400 Regular', '400 常规')],
      ['700', tx('700 Bold', '700 粗体')],
      ['900', tx('900 Black', '900 特黑')],
    ],
    mutation.fontWeight,
    (v) => onChange({ ...mutation, fontWeight: v as LiveStyleMutation['fontWeight'] }),
  );

  const scaleSel = makeSelect(
    uiText('mutScale'),
    [
      ['default', tx('1.0x', '1.0x 标准')],
      ['compact', tx('0.88x', '0.88x 紧凑')],
      ['large', tx('1.18x', '1.18x 放大')],
    ],
    mutation.fontScale,
    (v) => onChange({ ...mutation, fontScale: v as LiveStyleMutation['fontScale'] }),
  );

  const themeSel = makeSelect(
    uiText('mutTheme'),
    [
      ['default', tx('Dark #0b101b', '深空黑 #0b101b')],
      ['light', tx('Light #f8fafc', '纯净白 #f8fafc')],
      ['cyber', tx('Cyber #12061f', '赛博紫 #12061f')],
    ],
    mutation.theme,
    (v) => onChange({ ...mutation, theme: v as LiveStyleMutation['theme'] }),
  );

  const dirSel = makeSelect(
    uiText('mutDir'),
    [
      ['default', tx('LTR', 'LTR 从左向右')],
      ['rtl', tx('RTL', 'RTL 从右向左')],
    ],
    mutation.dir,
    (v) => onChange({ ...mutation, dir: v as LiveStyleMutation['dir'] }),
  );

  const xrayLbl = document.createElement('label');
  xrayLbl.className = 'st-mut-check';
  const xrayIn = document.createElement('input');
  xrayIn.type = 'checkbox';
  xrayIn.checked = mutation.xray;
  xrayIn.addEventListener('change', () => onChange({ ...mutation, xray: xrayIn.checked }));
  xrayLbl.append(xrayIn, document.createTextNode(uiText('mutXray')));

  container.append(title, fontSel, weightSel, scaleSel, themeSel, dirSel, xrayLbl);

  if (!isDefaultMutation(mutation)) {
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'st-btn-mini st-mut-reset';
    resetBtn.textContent = uiText('mutReset');
    resetBtn.addEventListener('click', () =>
      onChange({
        fontFamily: 'default',
        fontWeight: 'default',
        fontScale: 'default',
        theme: 'default',
        dir: 'default',
        xray: false,
      }),
    );
    container.append(resetBtn);
  }
}

function makeSelect(
  labelText: string,
  options: ReadonlyArray<readonly [string, string]>,
  current: string,
  onPick: (val: string) => void,
): HTMLElement {
  const wrap = document.createElement('label');
  wrap.className = 'st-mut-field';
  const lbl = document.createElement('span');
  lbl.textContent = labelText;
  const sel = document.createElement('select');
  for (const [val, txt] of options) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = txt;
    opt.selected = val === current;
    sel.append(opt);
  }
  sel.addEventListener('change', () => onPick(sel.value));
  wrap.append(lbl, sel);
  return wrap;
}

export interface AtlasRenderCallbacks {
  readonly onOpenInSandbox: (specimen: AtlasSpecimen) => void;
}

export class AtlasPageController {
  private activeHandles: MountedSpecimenHandle[] = [];
  private lazyObserver: IntersectionObserver | null = null;
  private renderToken = 0;
  private stackHost: HTMLElement | null = null;

  public disposeAll(): void {
    this.renderToken += 1;
    this.lazyObserver?.disconnect();
    this.lazyObserver = null;
    for (const h of this.activeHandles) {
      h.dragHandle?.dispose();
      h.mirror.dispose();
      h.curtainMirror?.dispose();
    }
    this.activeHandles = [];
    if (this.stackHost !== null) {
      for (const canvas of this.stackHost.querySelectorAll('canvas')) {
        canvas.width = 0;
        canvas.height = 0;
      }
      this.stackHost.replaceChildren();
      this.stackHost = null;
    }
  }

  public async renderPage(
    page: AtlasPage,
    els: {
      readonly badge: HTMLElement;
      readonly title: HTMLElement;
      readonly subtitle: HTMLElement;
      readonly stats: HTMLElement;
      readonly tags: HTMLElement;
      readonly axisBar: HTMLElement;
      readonly stack: HTMLElement;
    },
    assets: BrowserBenchAssets,
    pixelRatio: number,
    defaultMode: AtlasCompareMode,
    mutation: LiveStyleMutation,
    callbacks: AtlasRenderCallbacks,
  ): Promise<void> {
    this.disposeAll();
    this.stackHost = els.stack;
    const myToken = this.renderToken;

    els.badge.textContent = page.badge;
    els.title.textContent = tx(page.title, page.titleZh);
    els.subtitle.textContent = tx(page.subtitle, page.subtitleZh);
    renderHeroTokens(els.tags, page);

    const cardSlots = page.specimens.map((sp, idx) =>
      createSpecimenSkeleton(page, sp, idx, callbacks),
    );
    for (const slot of cardSlots) {
      slot.card.style.minHeight = `${Math.max(220, slot.specimen.height + 150)}px`;
      slot.parityBadge.textContent = tx(
        'Viewport Lazy · Scroll to activate',
        '视口按需激活 · 滚动即渲染',
      );
    }
    els.stack.replaceChildren(...cardSlots.map((c) => c.card));

    let activeAxis: AxisFilterValue = 'all';
    const applyAxisFilter = (next: AxisFilterValue): void => {
      activeAxis = next;
      for (const slot of cardSlots) {
        if (next === 'all') {
          slot.card.hidden = false;
        } else if (next === 'divergent') {
          slot.card.hidden = !slot.isDivergent();
        } else {
          slot.card.hidden = slot.propDimId !== next;
        }
      }
      renderAxisButtons(els.axisBar, page, cardSlots, activeAxis, applyAxisFilter);
    };
    renderAxisButtons(els.axisBar, page, cardSlots, activeAxis, applyAxisFilter);

    const psnrs: number[] = [];
    const matches: number[] = [];
    let totalMs = 0;
    let mountedCount = 0;
    const mountedFlags = new Array<boolean>(cardSlots.length).fill(false);
    const queue: number[] = [];
    let draining = false;

    const updateHeroStats = (): void => {
      const avgPct =
        matches.length > 0
          ? (matches.reduce((a, b) => a + b, 0) / matches.length).toFixed(1)
          : null;
      const avgMatch =
        avgPct !== null ? tx(`${avgPct}% Avg Match`, `平均还原度 ${avgPct}%`) : tx('Ready', '就绪');
      const avgPsnr =
        psnrs.length > 0
          ? tx(
              `${(psnrs.reduce((a, b) => a + b, 0) / psnrs.length).toFixed(1)} dB`,
              `信噪比 ${(psnrs.reduce((a, b) => a + b, 0) / psnrs.length).toFixed(1)} dB`,
            )
          : '';
      els.stats.textContent = tx(
        `Activated ${mountedCount}/${page.specimens.length} · ${avgMatch}${avgPsnr ? ` · ${avgPsnr}` : ''} · ${totalMs.toFixed(1)}ms`,
        `已按需激活 ${mountedCount}/${page.specimens.length} 组 · ${avgMatch}${avgPsnr ? ` · ${avgPsnr}` : ''} · 耗时 ${totalMs.toFixed(1)}ms`,
      );
    };
    updateHeroStats();

    const drainQueue = async (): Promise<void> => {
      if (draining) return;
      draining = true;
      try {
        while (queue.length > 0) {
          if (myToken !== this.renderToken) return;
          const idx = queue.shift();
          if (idx === undefined) break;
          const sp = page.specimens[idx];
          const slot = cardSlots[idx];
          if (!sp || !slot) continue;

          slot.parityBadge.textContent = tx('Rendering Engine...', '引擎光栅化中...');
          const report = await this.mountAndExecuteSpecimen(
            page,
            sp,
            slot,
            assets,
            pixelRatio,
            defaultMode,
            mutation,
            myToken,
          );
          if (myToken !== this.renderToken || report === null) return;
          mountedCount += 1;
          totalMs += report.timing.p50Ms;
          if (report.pixelDiff !== null) {
            psnrs.push(report.pixelDiff.psnrDb);
            matches.push(Math.max(0, 100 - report.pixelDiff.diffPercent));
          }
          updateHeroStats();
          renderAxisButtons(els.axisBar, page, cardSlots, activeAxis, applyAxisFilter);
          await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        }
      } finally {
        draining = false;
      }
    };

    const enqueue = (idx: number): void => {
      if (mountedFlags[idx] || myToken !== this.renderToken) return;
      mountedFlags[idx] = true;
      queue.push(idx);
      void drainQueue();
    };

    if (typeof IntersectionObserver !== 'undefined') {
      const cardToIndex = new Map<Element, number>();
      this.lazyObserver = new IntersectionObserver(
        (entries) => {
          if (myToken !== this.renderToken) return;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const idx = cardToIndex.get(entry.target);
            if (idx !== undefined) {
              this.lazyObserver?.unobserve(entry.target);
              enqueue(idx);
            }
          }
        },
        { rootMargin: '180px 0px' },
      );
      for (let i = 0; i < cardSlots.length; i += 1) {
        const slot = cardSlots[i];
        if (!slot) continue;
        cardToIndex.set(slot.card, i);
        this.lazyObserver.observe(slot.card);
      }
      if (cardSlots.length > 0) enqueue(0);
    } else {
      for (let i = 0; i < cardSlots.length; i += 1) enqueue(i);
    }
  }

  private async mountAndExecuteSpecimen(
    page: AtlasPage,
    specimen: AtlasSpecimen,
    slot: SpecimenDomSlot,
    assets: BrowserBenchAssets,
    pixelRatio: number,
    initialMode: AtlasCompareMode,
    mutation: LiveStyleMutation,
    expectedToken: number,
  ): Promise<CaseRunReport | null> {
    const benchCase = toSpecimenBenchCase(page, specimen, mutation);
    const mirror = await mountBrowserMirror(
      slot.browserHost,
      benchCase,
      undefined,
      assets.fontFaceCss,
    );
    if (expectedToken !== this.renderToken) {
      mirror.dispose();
      return null;
    }

    const curtainRef: { current: BrowserMirrorHandle | null } = { current: null };
    const ensureCurtainMirror = async (): Promise<void> => {
      if (curtainRef.current !== null || expectedToken !== this.renderToken) return;
      const mounted = await mountBrowserMirror(
        slot.curtainBrowserHost,
        benchCase,
        undefined,
        assets.fontFaceCss,
      );
      if (expectedToken !== this.renderToken) {
        mounted.dispose();
        return;
      }
      curtainRef.current = mounted;
    };
    slot.onCurtainOpen(() => void ensureCurtainMirror());
    if (initialMode === 'curtain') {
      await ensureCurtainMirror();
    }

    const report = await runBlitzCase(
      benchCase,
      {
        wasm: assets.wasm,
        font: assets.font,
        fontFamily: assets.fontFamily,
        extraFonts: assets.extraFonts,
        pixelRatio,
        runStress: false,
        includeGpu: true,
        includeSelfParity: false,
      },
      mirror.document,
    );
    if (expectedToken !== this.renderToken) {
      mirror.dispose();
      curtainRef.current?.dispose();
      return null;
    }

    paintBlitzCanvas(slot.blitzCanvas, report);
    paintBlitzCanvas(slot.curtainBlitzCanvas, report);
    paintDiffOverlay(slot.heatmapCanvas, report, 'pixel');
    slot.applyReport(report);
    slot.setMode(initialMode);

    const dragHandle = await mountLiveDualEngineDragSession(
      benchCase,
      mirror.document,
      slot.blitzCanvas,
      assets,
      pixelRatio,
      (frameMs, chipId, x, y) => {
        slot.parityBadge.textContent = tx(
          `Live Drag ${chipId} (${x},${y}) · ${frameMs}ms`,
          `实时拖拽 ${chipId} (${x},${y}) · 重绘 ${frameMs}ms`,
        );
      },
    );
    if (expectedToken !== this.renderToken) {
      dragHandle?.dispose();
      mirror.dispose();
      curtainRef.current?.dispose();
      return null;
    }
    this.activeHandles.push({
      mirror,
      get curtainMirror() {
        return curtainRef.current;
      },
      dragHandle,
    });
    return report;
  }
}

function renderAxisButtons(
  bar: HTMLElement,
  page: AtlasPage,
  slots: readonly SpecimenDomSlot[],
  activeAxis: AxisFilterValue,
  onSelectAxis: (v: AxisFilterValue) => void,
): void {
  const presentDims = new Set(slots.map((s) => s.propDimId));
  const divCount = slots.filter((s) => s.isDivergent()).length;
  const nodes: HTMLElement[] = [];

  const mkPill = (val: AxisFilterValue, text: string, extraCls = ''): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `st-axis-pill ${extraCls}${activeAxis === val ? ' active' : ''}`.trim();
    b.textContent = text;
    b.addEventListener('click', () => onSelectAxis(val));
    return b;
  };

  nodes.push(mkPill('all', `${uiText('filterAllDims')} (${page.specimens.length})`));
  for (const dim of PROP_DIMENSIONS) {
    if (!presentDims.has(dim.id)) continue;
    const cnt = slots.filter((s) => s.propDimId === dim.id).length;
    nodes.push(mkPill(dim.id, `${tx(dim.label, dim.labelZh)} (${cnt})`, `dim-${dim.accent}`));
  }
  if (divCount > 0) {
    nodes.push(mkPill('divergent', `⚡ ${uiText('filterDiffOnly')} (${divCount})`, 'is-warn'));
  }

  const anchors = document.createElement('div');
  anchors.className = 'st-anchor-strip';
  slots.forEach((s, idx) => {
    const a = document.createElement('button');
    a.type = 'button';
    a.className = `st-anchor-num${s.isDivergent() ? ' warn' : ''}`;
    a.textContent = String(idx + 1).padStart(2, '0');
    a.title = tx(s.specimen.title, s.specimen.titleZh);
    a.addEventListener('click', () => {
      if (s.card.hidden) onSelectAxis('all');
      s.card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    anchors.append(a);
  });
  nodes.push(anchors);
  bar.replaceChildren(...nodes);
}

function renderHeroTokens(container: HTMLElement, page: AtlasPage): void {
  const tokens: HTMLElement[] = [];
  if (page.defaultDisplay !== undefined) {
    const d = document.createElement('span');
    d.className = 'st-token disp';
    d.textContent = `display: ${page.defaultDisplay}`;
    tokens.push(d);
  }
  for (const t of page.tags) {
    const el = document.createElement('span');
    el.className = 'st-token tag';
    el.textContent = `<${t}>`;
    tokens.push(el);
  }
  for (const it of page.inputTypes ?? []) {
    const el = document.createElement('span');
    el.className = 'st-token tag';
    el.textContent = `type="${it}"`;
    tokens.push(el);
  }
  for (const attr of page.attributes) {
    const el = document.createElement('span');
    el.className = 'st-token';
    el.textContent = attr;
    tokens.push(el);
  }
  container.replaceChildren(...tokens);
}

interface SpecimenDomSlot {
  readonly specimen: AtlasSpecimen;
  readonly propDimId: PropDimensionId;
  readonly card: HTMLElement;
  readonly parityBadge: HTMLElement;
  readonly browserHost: HTMLElement;
  readonly blitzCanvas: HTMLCanvasElement;
  readonly heatmapCanvas: HTMLCanvasElement;
  readonly curtainBrowserHost: HTMLElement;
  readonly curtainBlitzCanvas: HTMLCanvasElement;
  readonly setMode: (mode: AtlasCompareMode) => void;
  readonly onCurtainOpen: (cb: () => void) => void;
  readonly applyReport: (report: CaseRunReport) => void;
  readonly isDivergent: () => boolean;
}

function createSpecimenSkeleton(
  page: AtlasPage,
  specimen: AtlasSpecimen,
  index: number,
  callbacks: AtlasRenderCallbacks,
): SpecimenDomSlot {
  const dimMeta = resolveSpecimenPropDim(specimen, index);
  let divergent = false;
  let zoomed = false;

  const card = document.createElement('article');
  card.className = 'st-specimen-card';

  const head = document.createElement('div');
  head.className = 'st-specimen-head';

  const info = document.createElement('div');
  const titleRow = document.createElement('div');
  titleRow.className = 'st-specimen-title-row';
  const dimChip = document.createElement('span');
  dimChip.className = `st-dim-chip dim-${dimMeta.accent}`;
  dimChip.textContent = tx(dimMeta.label, dimMeta.labelZh);
  const title = document.createElement('h2');
  title.className = 'st-specimen-title';
  title.textContent = tx(specimen.title, specimen.titleZh);
  titleRow.append(dimChip, title);

  const desc = document.createElement('p');
  desc.className = 'st-specimen-desc';
  desc.textContent = tx(specimen.description, specimen.descriptionZh);

  const attrsRow = document.createElement('div');
  attrsRow.className = 'st-token-row';
  if (specimen.wptFlags !== undefined) {
    for (const fl of specimen.wptFlags) {
      const meta = WPT_FLAG_LABELS[fl];
      const tok = document.createElement('span');
      tok.className = 'st-token tag';
      tok.textContent = tx(meta.en, meta.zh);
      attrsRow.append(tok);
    }
  }
  for (const a of specimen.attrs) {
    const tok = document.createElement('span');
    tok.className = 'st-token';
    tok.textContent = a;
    attrsRow.append(tok);
  }
  info.append(titleRow, desc, attrsRow);

  const right = document.createElement('div');
  right.className = 'st-specimen-right';
  const parityBadge = document.createElement('span');
  parityBadge.className = 'st-parity-badge';
  parityBadge.textContent = tx('Running WASM...', 'WASM 渲染中...');

  const zoomBtn = makeBtn(tx('1x', '1x 原大'), false);
  zoomBtn.title = tx(
    'Toggle 2x Zoom & Synchronized Drag-to-Pan',
    '切换 2x 放大并按住鼠标同步拖拽平移',
  );
  const labBtn = makeBtn(tx('Lab ↗', '沙盒编辑 ↗'), false);
  labBtn.addEventListener('click', () => callbacks.onOpenInSandbox(specimen));

  const modeBar = document.createElement('div');
  modeBar.className = 'st-pill-group';
  const btnSplit = makeBtn(tx('Split', '并排'), true);
  const btnCurtain = makeBtn(tx('Curtain', '卷帘拖拽'), false);
  const btnHeat = makeBtn(tx('Heatmap', '热力图'), false);
  const btnCode = makeBtn(tx('Full HTML', '完整源码'), false);
  modeBar.append(btnSplit, btnCurtain, btnHeat, btnCode);
  right.append(parityBadge, zoomBtn, labBtn, modeBar);
  head.append(info, right);

  const snippetDrawer = document.createElement('details');
  snippetDrawer.className = 'st-snippet-drawer';
  const snippetSummary = document.createElement('summary');
  snippetSummary.textContent = tx(
    'CSS / HTML Snippet (Click to expand)',
    '精简代码片段 · CSS / HTML（点击展开）',
  );
  const snippetStrip = document.createElement('pre');
  snippetStrip.className = 'st-inline-snippet';
  snippetStrip.textContent = formatConciseSnippet(specimen);
  snippetDrawer.append(snippetSummary, snippetStrip);

  const splitGrid = document.createElement('div');
  splitGrid.className = 'st-specimen-grid';

  const browserHost = document.createElement('div');
  const browserZoom = wrapZoomTarget(browserHost);
  const browserPane = wrapViewportPane(
    uiText('htmlNative'),
    uiText('groundTruth'),
    'st-dot-cyan',
    browserZoom.box,
  );

  const blitzCanvas = document.createElement('canvas');
  const blitzZoom = wrapZoomTarget(blitzCanvas);
  const blitzPane = wrapViewportPane(
    uiText('blitzRaster'),
    uiText('retinaBuffer'),
    'st-dot-emerald',
    blitzZoom.box,
  );

  const heatmapCanvas = document.createElement('canvas');
  const heatZoom = wrapZoomTarget(heatmapCanvas);
  const heatPane = wrapViewportPane(
    uiText('pixelDiffPane'),
    tx('8×8 Hotspots', '8×8 偏差热点'),
    'st-dot-amber',
    heatZoom.box,
  );
  heatPane.pane.hidden = true;

  const wells = [browserPane.well, blitzPane.well, heatPane.well];
  wireSynchronizedPanDrag(wells, () => zoomed);

  const baseW = specimen.width ?? 470;
  const baseH = specimen.height;
  zoomBtn.addEventListener('click', () => {
    zoomed = !zoomed;
    zoomBtn.textContent = zoomed ? tx('2x Pan', '2x 拖拽平移') : tx('1x', '1x 原大');
    zoomBtn.classList.toggle('active', zoomed);
    for (const w of wells) w.classList.toggle('is-pannable', zoomed);
    for (const z of [browserZoom, blitzZoom, heatZoom]) {
      z.setScale(zoomed ? 2 : 1, baseW, baseH);
    }
  });

  splitGrid.append(browserPane.pane, blitzPane.pane, heatPane.pane);

  const curtainBuilt = buildCurtainSection();
  const codePre = document.createElement('pre');
  codePre.className = 'st-code-drawer';
  codePre.hidden = true;
  codePre.textContent = toSpecimenBenchCase(page, specimen).html;

  let curtainOpenCb: (() => void) | null = null;
  const setMode = (mode: AtlasCompareMode): void => {
    btnSplit.classList.toggle('active', mode === 'split');
    btnCurtain.classList.toggle('active', mode === 'curtain');
    btnHeat.classList.toggle('active', mode === 'heatmap');
    splitGrid.hidden = mode === 'curtain';
    curtainBuilt.wrap.hidden = mode !== 'curtain';
    browserPane.pane.hidden = mode === 'heatmap';
    heatPane.pane.hidden = mode !== 'heatmap';
    if (mode === 'curtain') curtainOpenCb?.();
  };

  btnSplit.addEventListener('click', () => setMode('split'));
  btnCurtain.addEventListener('click', () => setMode('curtain'));
  btnHeat.addEventListener('click', () => setMode('heatmap'));
  btnCode.addEventListener('click', () => {
    codePre.hidden = !codePre.hidden;
    btnCode.classList.toggle('active', !codePre.hidden);
  });

  const applyReport = (report: CaseRunReport): void => {
    if (report.pixelDiff !== null) {
      const matchPct = Math.max(0, 100 - report.pixelDiff.diffPercent);
      const exp = specimen.expectedStatus;
      const isKnownUnsupported = exp === 'unsupported' && matchPct < 96;
      const isBreakthrough = exp === 'unsupported' && matchPct >= 96;
      divergent = matchPct < 96;
      const suffix = isKnownUnsupported
        ? tx(' · Expected Gap', ' · 已知未实现基线')
        : isBreakthrough
          ? tx(' · Above Baseline', ' · 突破基线预期')
          : '';
      const prefix = divergent && !isKnownUnsupported ? '⚡ ' : '';
      parityBadge.textContent = tx(
        `${prefix}${matchPct.toFixed(1)}% Match · ${report.pixelDiff.psnrDb}dB · ${report.timing.p50Ms}ms${suffix}`,
        `${prefix}还原度 ${matchPct.toFixed(1)}% · ${report.pixelDiff.psnrDb}dB · ${report.timing.p50Ms}ms${suffix}`,
      );
      parityBadge.classList.toggle('warn', divergent);
      card.classList.toggle('has-divergence', divergent);
    } else {
      parityBadge.textContent = tx(
        `${report.timing.p50Ms}ms · ${report.geometryDiffs.length} geom diff`,
        `${report.timing.p50Ms}ms · ${report.geometryDiffs.length} 处几何偏差`,
      );
    }
  };

  card.append(head, snippetDrawer, splitGrid, curtainBuilt.wrap, codePre);
  return {
    specimen,
    propDimId: dimMeta.id,
    card,
    parityBadge,
    browserHost,
    blitzCanvas,
    heatmapCanvas,
    curtainBrowserHost: curtainBuilt.browserHost,
    curtainBlitzCanvas: curtainBuilt.blitzCanvas,
    setMode,
    onCurtainOpen: (cb) => {
      curtainOpenCb = cb;
    },
    applyReport,
    isDivergent: () => divergent,
  };
}

function wrapZoomTarget(inner: HTMLElement): {
  readonly box: HTMLElement;
  readonly setScale: (scale: number, w: number, h: number) => void;
} {
  const box = document.createElement('div');
  box.append(inner);
  return {
    box,
    setScale(scale, w, h) {
      if (scale <= 1) {
        box.style.width = '';
        box.style.height = '';
        inner.style.transform = '';
      } else {
        box.style.width = `${w * scale}px`;
        box.style.height = `${h * scale}px`;
        inner.style.transformOrigin = '0 0';
        inner.style.transform = `scale(${scale})`;
      }
    },
  };
}

function buildCurtainSection(): {
  readonly wrap: HTMLElement;
  readonly browserHost: HTMLElement;
  readonly blitzCanvas: HTMLCanvasElement;
} {
  const wrap = document.createElement('div');
  wrap.hidden = true;
  const sliderRow = document.createElement('div');
  sliderRow.className = 'st-curtain-bar';
  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '100';
  slider.value = '50';
  const sliderVal = document.createElement('span');
  sliderVal.className = 'st-mono';
  sliderVal.textContent = '50%';
  sliderRow.append(document.createTextNode(uiText('dragCurtain')), slider, sliderVal);

  const browserHost = document.createElement('div');
  const blitzCanvas = document.createElement('canvas');
  const overlay = document.createElement('div');
  overlay.className = 'st-compare-overlay';
  overlay.style.clipPath = 'inset(0 0 0 50%)';
  overlay.append(blitzCanvas);

  const divider = document.createElement('div');
  divider.className = 'st-curtain-divider';
  divider.style.left = '50%';
  const grip = document.createElement('span');
  grip.className = 'st-curtain-handle';
  grip.textContent = '⇔';
  divider.append(grip);

  const stack = document.createElement('div');
  stack.className = 'st-compare-stack';
  stack.append(browserHost, overlay, divider);

  const setPct = (pct: number): void => {
    slider.value = String(pct);
    sliderVal.textContent = `${Math.round(pct)}%`;
    overlay.style.clipPath = `inset(0 0 0 ${pct}%)`;
    divider.style.left = `${pct}%`;
  };
  slider.addEventListener('input', () => setPct(Number(slider.value) || 0));
  wireCurtainDrag(stack, setPct);

  const grid = document.createElement('div');
  grid.className = 'st-specimen-grid single';
  grid.append(
    wrapViewportPane(
      tx(
        'Direct On-Canvas Curtain Wipe (Grab Handle to Drag!)',
        '直接按住画布分割线左右拖动对比！',
      ),
      tx('HTML vs ForgeAX UI', '浏览器 vs ForgeAX UI'),
      'st-dot-cyan',
      stack,
    ).pane,
  );
  wrap.append(sliderRow, grid);
  return { wrap, browserHost, blitzCanvas };
}

function makeBtn(label: string, active: boolean): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'st-btn-mini';
  if (active) b.classList.add('active');
  b.textContent = label;
  return b;
}

function wrapViewportPane(
  title: string,
  meta: string,
  dotClass: string,
  child: HTMLElement,
): { readonly pane: HTMLElement; readonly well: HTMLElement } {
  const pane = document.createElement('div');
  pane.className = 'st-viewport-card';
  const bar = document.createElement('div');
  bar.className = 'st-vp-bar';
  const lbl = document.createElement('span');
  lbl.className = 'st-vp-label';
  const dot = document.createElement('span');
  dot.className = dotClass;
  lbl.append(dot, document.createTextNode(title));
  const m = document.createElement('span');
  m.className = 'st-vp-meta';
  m.textContent = meta;
  bar.append(lbl, m);
  const well = document.createElement('div');
  well.className = 'st-vp-well';
  well.append(child);
  pane.append(bar, well);
  return { pane, well };
}
