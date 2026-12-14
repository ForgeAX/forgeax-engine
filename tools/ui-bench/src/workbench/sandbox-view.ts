import { SPECIMEN_BASE_CSS } from '../catalog/atlas-types.ts';
import type { BrowserBenchAssets } from '../harness/assets.ts';
import { type BrowserMirrorHandle, mountBrowserMirror, runBlitzCase } from '../harness/runner.ts';
import type { BenchCase, CaseRunReport } from '../harness/types.ts';
import {
  type LiveDualDragHandle,
  mountLiveDualEngineDragSession,
  wireCurtainDrag,
  wireSynchronizedPanDrag,
} from './drag-controller.ts';
import { tx, uiText } from './i18n.ts';
import { paintBlitzCanvas, paintDiffOverlay } from './panels.ts';

export interface SandboxPreset {
  readonly id: string;
  readonly labelEn: string;
  readonly labelZh: string;
  readonly width: number;
  readonly height: number;
  readonly css: string;
  readonly bodyHtml: string;
}

const WIDE_IMG = 'https://blitz-bench.local/wide-emblem.png';

export const SANDBOX_PRESETS: readonly SandboxPreset[] = [
  {
    id: 'preset-drag',
    labelEn: '1 · Live Dual-Engine Drag & Drop',
    labelZh: '1 · 双引擎实时鼠标拖拽交互',
    width: 470,
    height: 164,
    css: `#drag-arena { position:relative; width:100%; height:136px; background:#080d18; border:1px solid #2b3b59; border-radius:10px; overflow:hidden; user-select:none; touch-action:none; }
#dz-target { position:absolute; right:12px; top:12px; width:146px; height:110px; border:2px dashed #38bdf8; border-radius:9px; background:rgba(56,189,248,0.08); display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; }
#dz-target[data-hot="1"] { border-color:#22c55e; border-style:solid; background:rgba(34,197,94,0.22); box-shadow:0 0 16px rgba(34,197,94,0.35); }
.live-drag-node { position:absolute; width:126px; padding:7px 10px; border-radius:8px; font-weight:700; font-size:11px; cursor:grab; box-shadow:0 6px 14px rgba(0,0,0,0.7); }`,
    bodyHtml: `<div id="drag-arena" data-interactive-drag="1">
  <div id="dz-target">
    <strong id="dz-label" style="font-size:11px;color:#7dd3fc;">SNAP DROPZONE</strong>
    <span class="sp-caption">Drag chip into zone</span>
  </div>
  <div id="drag-chip-a" class="live-drag-node" draggable="true" style="left:14px;top:14px;background:linear-gradient(135deg,#2563eb,#06b6d4);border:1.5px solid #bae6fd;color:#fff;">
    ⠿ DRAG CHIP A
    <div id="drag-pos-a" style="font-family:'DejaVu Sans Mono',monospace;font-size:9.5px;font-weight:400;">x:14 y:14</div>
  </div>
  <div id="drag-chip-b" class="live-drag-node" draggable="true" style="left:148px;top:62px;background:linear-gradient(135deg,#7c3aed,#ec4899);border:1.5px solid #f5d0fe;color:#fff;">
    ⠿ DRAG CHIP B
    <div id="drag-pos-b" style="font-family:'DejaVu Sans Mono',monospace;font-size:9.5px;font-weight:400;">x:148 y:62</div>
  </div>
</div>`,
  },
  {
    id: 'preset-fonts-weights',
    labelEn: '2 · 4 Fonts & 100–900 Weights',
    labelZh: '2 · 4 套字体切换与 100–900 字重',
    width: 470,
    height: 176,
    css: `.fbox { padding:6px 10px; border-radius:7px; background:#131b2e; border:1px solid #2b3b59; display:flex; justify-content:space-between; align-items:baseline; }`,
    bodyHtml: `<div class="fbox" style="font-family:'Antonio',sans-serif;font-size:19px;">
  <span style="font-weight:300;color:#cbd5e1;">ANTONIO 300</span>
  <span style="font-weight:400;color:#f8fafc;">ANTONIO 400</span>
  <span style="font-weight:700;color:#fde047;">ANTONIO 700</span>
</div>
<div class="sp-grid-3">
  <div class="sp-card" style="font-family:'DejaVu Sans',sans-serif;font-weight:800;">DejaVu 800 Bold</div>
  <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">Mono 012345</div>
  <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">OCR_A_99</div>
</div>`,
  },
  {
    id: 'preset-colors',
    labelEn: '3 · OKLCH, color-mix & Gradients',
    labelZh: '3 · OKLCH 色域、混色与锥形渐变',
    width: 470,
    height: 154,
    css: `.sw { height:56px; border-radius:8px; padding:7px; font-weight:700; font-size:10.5px; border:1px solid rgba(255,255,255,0.18); }`,
    bodyHtml: `<div class="sp-grid-4">
  <div class="sw" style="background:oklch(0.7 0.18 245);">oklch(245)</div>
  <div class="sw" style="background:color-mix(in srgb,#38bdf8 50%,#f43f5e);">color-mix</div>
  <div class="sw" style="background:conic-gradient(#38bdf8,#a855f7,#f43f5e,#facc15,#38bdf8);">conic</div>
  <div class="sw" style="color:#4ade80;border:2px solid currentColor;box-shadow:inset 0 0 10px currentColor;">currentColor</div>
</div>`,
  },
  {
    id: 'preset-inputs',
    labelEn: '4 · Input Types & Validation',
    labelZh: '4 · 多类型 Input 与校验伪类',
    width: 470,
    height: 162,
    css: `input[type="text"], input[type="number"], select { width:100%; padding:6px 8px; border-radius:6px; background:#090d16; color:#fff; border:1.5px solid #38bdf8; font-size:11px; }
input:invalid { border-color:#f43f5e; background:#2a0a12; }`,
    bodyHtml: `<div class="sp-grid-3">
  <input type="text" value="Pilot_09">
  <input type="text" placeholder="Required!" required>
  <input type="number" min="1" max="100" value="75">
</div>
<div class="sp-card sp-row" style="justify-content:space-between;">
  <label><input type="checkbox" checked style="accent-color:#22c55e;"> HDR</label>
  <label><input type="radio" name="sb-r" checked style="accent-color:#a855f7;"> Ultra</label>
  <input type="range" value="72" style="width:130px;accent-color:#38bdf8;">
  <meter min="0" max="100" low="30" high="75" optimum="90" value="88" style="width:90px;"></meter>
</div>`,
  },
  {
    id: 'preset-table-defect',
    labelEn: '5 · Table Caption & Colspan Bug',
    labelZh: '5 · 表格 Caption 与跨列穿线缺陷',
    width: 470,
    height: 166,
    css: `table { width:100%; border-collapse:collapse; font-size:11px; text-align:center; }
caption { padding:5px; background:#1e3a8a; color:#fde047; font-weight:700; border:1px solid #60a5fa; }
td, th { border:1.5px solid #38bdf8; padding:6px; background:#131b2e; }`,
    bodyHtml: `<table>
  <caption>Engine Table Conformance Probe</caption>
  <tr><th>Col 1</th><th>Col 2</th><th>Col 3</th></tr>
  <tr><td colspan="2" style="background:#172554;color:#fde047;font-weight:700;">colspan="2" Merged Cell</td><td>Col 3</td></tr>
</table>`,
  },
  {
    id: 'preset-hud-card',
    labelEn: '6 · Game HUD Card & Clip-Path',
    labelZh: '6 · 游戏异形裁切与描边战斗卡',
    width: 470,
    height: 158,
    css: `.hero { display:grid; grid-template-columns:86px 1fr; gap:12px; padding:10px; border-radius:10px; background:linear-gradient(135deg,#0f172a,#1e1b4b); border:1px solid #6366f1; }
.hex { width:86px; height:64px; object-fit:cover; clip-path:polygon(12px 0,100% 0,100% calc(100% - 12px),calc(100% - 12px) 100%,0 100%,0 12px); }`,
    bodyHtml: `<div class="hero">
  <img class="hex" src="${WIDE_IMG}" alt="emblem">
  <div>
    <div style="display:flex;justify-content:space-between;align-items:baseline;">
      <span style="font-family:'Antonio',sans-serif;font-size:21px;font-weight:700;color:#facc15;-webkit-text-stroke:1px #dc2626;">VALKYRIE STRIKE</span>
      <span style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#4ade80;">CD 03.5S</span>
    </div>
    <progress value="82" max="100" style="width:100%;height:11px;accent-color:#38bdf8;margin-top:8px;"></progress>
  </div>
</div>`,
  },
];

function mustEl<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`Missing sandbox node ${selector}`);
  return el;
}

export class SandboxController {
  private mirror: BrowserMirrorHandle | null = null;
  private curtainMirror: BrowserMirrorHandle | null = null;
  private liveDrag: LiveDualDragHandle | null = null;
  private lastReport: CaseRunReport | null = null;
  private host: HTMLElement | null = null;
  private zoom = 1;
  private initialized = false;
  private needsReExecute = false;
  private runToken = 0;

  public dispose(): void {
    this.runToken += 1;
    this.liveDrag?.dispose();
    this.liveDrag = null;
    this.mirror?.dispose();
    this.curtainMirror?.dispose();
    this.mirror = null;
    this.curtainMirror = null;
    this.lastReport = null;
    if (this.host !== null) {
      for (const canvas of this.host.querySelectorAll('canvas')) {
        canvas.width = 0;
        canvas.height = 0;
      }
      this.needsReExecute = this.initialized;
    }
  }

  public openWithSnippet(
    host: HTMLElement,
    assetsLoader: () => Promise<BrowserBenchAssets>,
    getDpr: () => number,
    cssText: string,
    htmlText: string,
    width = 470,
    height = 160,
  ): void {
    this.ensureUi(host, assetsLoader, getDpr);
    const cssIn = host.querySelector<HTMLTextAreaElement>('#sb-css-input');
    const htmlIn = host.querySelector<HTMLTextAreaElement>('#sb-html-input');
    const wIn = host.querySelector<HTMLInputElement>('#sb-width');
    const hIn = host.querySelector<HTMLInputElement>('#sb-height');
    if (cssIn) cssIn.value = cssText;
    if (htmlIn) htmlIn.value = htmlText;
    if (wIn) wIn.value = String(width);
    if (hIn) hIn.value = String(Math.max(110, height));
    void this.execute(host, assetsLoader, getDpr);
  }

  public ensureUi(
    host: HTMLElement,
    assetsLoader: () => Promise<BrowserBenchAssets>,
    getDpr: () => number,
  ): void {
    this.host = host;
    if (this.initialized) {
      this.refreshLabels(host);
      if (this.needsReExecute) {
        this.needsReExecute = false;
        void this.execute(host, assetsLoader, getDpr);
      }
      return;
    }
    this.initialized = true;
    const preset = SANDBOX_PRESETS[0] as SandboxPreset;

    host.innerHTML = `
      <div class="st-sandbox-shell">
        <section class="st-hero-card">
          <div class="st-hero-top">
            <div>
              <h1 id="sb-title" class="st-hero-title"></h1>
              <p id="sb-sub" class="st-hero-subtitle"></p>
            </div>
            <div class="st-row-wrap">
              <label class="st-mini-field"><span id="sb-lbl-w">W</span><input id="sb-width" type="number" min="240" max="960" value="${preset.width}"></label>
              <label class="st-mini-field"><span id="sb-lbl-h">H</span><input id="sb-height" type="number" min="90" max="640" value="${preset.height}"></label>
              <button type="button" id="sb-run-btn" class="st-btn-primary"></button>
            </div>
          </div>
          <div id="sb-presets" class="st-token-row"></div>
        </section>

        <section class="st-sandbox-editors">
          <div class="st-editor-card">
            <div class="st-vp-bar"><span id="sb-css-hdr"></span><span id="sb-css-meta" class="st-vp-meta"></span></div>
            <textarea id="sb-css-input" spellcheck="false"></textarea>
          </div>
          <div class="st-editor-card">
            <div class="st-vp-bar"><span id="sb-html-hdr"></span><span id="sb-html-meta" class="st-vp-meta"></span></div>
            <textarea id="sb-html-input" spellcheck="false"></textarea>
          </div>
        </section>

        <section class="st-specimen-card">
          <div class="st-specimen-head">
            <div class="st-row-wrap">
              <span id="sb-parity-badge" class="st-parity-badge"></span>
              <span id="sb-drag-telemetry" class="st-stat-pill" hidden></span>
            </div>
            <div class="st-row-wrap">
              <div class="st-pill-group" id="sb-zoom-tabs">
                <button type="button" data-zoom="1" class="active"></button>
                <button type="button" data-zoom="2"></button>
                <button type="button" data-zoom="3"></button>
              </div>
              <div class="st-pill-group" id="sb-mode-tabs">
                <button type="button" data-smode="split" class="active"></button>
                <button type="button" data-smode="curtain"></button>
                <button type="button" data-smode="heatmap"></button>
              </div>
            </div>
          </div>

          <div id="sb-split-grid" class="st-specimen-grid">
            <div class="st-viewport-card" id="sb-browser-pane">
              <div class="st-vp-bar"><span class="st-vp-label"><span class="st-dot-cyan"></span><span id="sb-lbl-html"></span></span><span id="sb-meta-html" class="st-vp-meta"></span></div>
              <div class="st-vp-well" id="sb-browser-well"><div id="sb-browser-zoom"><div id="sb-browser-host"></div></div></div>
            </div>
            <div class="st-viewport-card" id="sb-blitz-pane">
              <div class="st-vp-bar"><span class="st-vp-label"><span class="st-dot-emerald"></span><span id="sb-lbl-blitz"></span></span><span id="sb-meta-blitz" class="st-vp-meta"></span></div>
              <div class="st-vp-well" id="sb-blitz-well"><div id="sb-blitz-zoom"><canvas id="sb-blitz-canvas"></canvas></div></div>
            </div>
            <div class="st-viewport-card" id="sb-heat-pane" hidden>
              <div class="st-vp-bar"><span class="st-vp-label"><span class="st-dot-amber"></span><span id="sb-lbl-heat"></span></span><span id="sb-meta-heat" class="st-vp-meta"></span></div>
              <div class="st-vp-well" id="sb-heat-well"><div id="sb-heat-zoom"><canvas id="sb-heat-canvas"></canvas></div></div>
            </div>
          </div>

          <div id="sb-curtain-wrap" hidden>
            <div class="st-curtain-bar">
              <span id="sb-lbl-curtain"></span>
              <input id="sb-curtain-slider" type="range" min="0" max="100" value="50">
              <span id="sb-curtain-val" class="st-mono">50%</span>
            </div>
            <div class="st-specimen-grid single">
              <div class="st-viewport-card">
                <div class="st-vp-bar"><span class="st-vp-label"><span class="st-dot-cyan"></span><span id="sb-curtain-pane-lbl"></span></span><span id="sb-curtain-pane-meta" class="st-vp-meta"></span></div>
                <div class="st-vp-well">
                  <div id="sb-curtain-stack" class="st-compare-stack">
                    <div id="sb-curtain-browser"></div>
                    <div id="sb-curtain-overlay" class="st-compare-overlay" style="clip-path:inset(0 0 0 50%);">
                      <canvas id="sb-curtain-blitz"></canvas>
                    </div>
                    <div id="sb-curtain-line" class="st-curtain-divider" style="left:50%;"><span class="st-curtain-handle">⇔</span></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    `;

    const cssIn = mustEl<HTMLTextAreaElement>(host, '#sb-css-input');
    const htmlIn = mustEl<HTMLTextAreaElement>(host, '#sb-html-input');
    cssIn.value = preset.css;
    htmlIn.value = preset.bodyHtml;

    this.bindSandboxEvents(host, assetsLoader, getDpr);
    this.refreshLabels(host);
    void this.execute(host, assetsLoader, getDpr);
  }

  public refreshLabels(host: HTMLElement): void {
    if (!this.initialized) return;
    const setTxt = (sel: string, val: string): void => {
      const el = host.querySelector(sel);
      if (el) el.textContent = val;
    };
    setTxt('#sb-title', uiText('sandboxTitle'));
    setTxt('#sb-sub', uiText('sandboxSub'));
    setTxt('#sb-lbl-w', tx('W', '宽'));
    setTxt('#sb-lbl-h', tx('H', '高'));
    setTxt('#sb-run-btn', uiText('sandboxRenderBtn'));
    setTxt('#sb-css-hdr', tx('CSS <style> Rules', 'CSS <style> 样式规则'));
    setTxt('#sb-css-meta', tx('Stylo + Browser CSSOM', 'Stylo + 浏览器双端样式表'));
    setTxt('#sb-html-hdr', tx('HTML <body> Markup', 'HTML <body> 结构标记'));
    setTxt('#sb-html-meta', tx('Same-HTML Dual Parser', '同源 HTML 双引擎解析'));
    setTxt('#sb-lbl-html', uiText('htmlNative'));
    setTxt('#sb-meta-html', uiText('groundTruth'));
    setTxt('#sb-lbl-blitz', uiText('blitzRaster'));
    setTxt('#sb-meta-blitz', uiText('retinaBuffer'));
    setTxt('#sb-lbl-heat', uiText('pixelDiffPane'));
    setTxt('#sb-meta-heat', tx('8×8 Hotspots', '8×8 偏差热点'));
    setTxt('#sb-lbl-curtain', uiText('dragCurtain'));
    setTxt(
      '#sb-curtain-pane-lbl',
      tx(
        'Direct On-Canvas Curtain Wipe (Grab & Drag Handle!)',
        '直接按住画布分割线手柄左右拖动比对！',
      ),
    );
    setTxt('#sb-curtain-pane-meta', tx('HTML vs ForgeAX UI', '浏览器 vs ForgeAX UI'));

    const zBtns = host.querySelectorAll('#sb-zoom-tabs button');
    if (zBtns[0]) zBtns[0].textContent = tx('100%', '100% 原大');
    if (zBtns[1]) zBtns[1].textContent = tx('200% Drag-Pan', '200% 拖拽平移');
    if (zBtns[2]) zBtns[2].textContent = tx('300% Drag-Pan', '300% 拖拽平移');

    const mBtns = host.querySelectorAll('#sb-mode-tabs button');
    if (mBtns[0]) mBtns[0].textContent = tx('1:1 Split', '1:1 并排对比');
    if (mBtns[1]) mBtns[1].textContent = tx('Curtain Drag', '卷帘拖拽对比');
    if (mBtns[2]) mBtns[2].textContent = tx('Heatmap', '像素热力图');

    this.renderBadge(host);

    const presetsWrap = host.querySelector('#sb-presets');
    if (presetsWrap) {
      presetsWrap.replaceChildren(
        ...SANDBOX_PRESETS.map((p) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'st-btn-mini';
          btn.textContent = tx(p.labelEn, p.labelZh);
          btn.setAttribute('data-preset', p.id);
          return btn;
        }),
      );
    }
  }

  private renderBadge(host: HTMLElement): void {
    const badge = host.querySelector<HTMLElement>('#sb-parity-badge');
    if (!badge) return;
    const report = this.lastReport;
    if (report === null) {
      badge.textContent = tx('Ready', '就绪');
      return;
    }
    if (report.pixelDiff !== null) {
      const match = Math.max(0, 100 - report.pixelDiff.diffPercent).toFixed(1);
      badge.textContent = tx(
        `${match}% Match · ${report.pixelDiff.psnrDb}dB · ${report.timing.p50Ms}ms WASM`,
        `还原度 ${match}% · ${report.pixelDiff.psnrDb}dB · ${report.timing.p50Ms}ms WASM`,
      );
      badge.classList.toggle('warn', report.pixelDiff.diffPercent > 12);
    } else {
      badge.textContent = `${report.timing.p50Ms}ms WASM`;
    }
  }

  private bindSandboxEvents(
    host: HTMLElement,
    assetsLoader: () => Promise<BrowserBenchAssets>,
    getDpr: () => number,
  ): void {
    host.querySelector('#sb-run-btn')?.addEventListener('click', () => {
      void this.execute(host, assetsLoader, getDpr);
    });

    host.querySelector('#sb-presets')?.addEventListener('click', (ev) => {
      const id = (ev.target as HTMLElement | null)?.getAttribute('data-preset');
      const preset = SANDBOX_PRESETS.find((p) => p.id === id);
      if (!preset) return;
      this.openWithSnippet(
        host,
        assetsLoader,
        getDpr,
        preset.css,
        preset.bodyHtml,
        preset.width,
        preset.height,
      );
    });

    const wells = [
      mustEl<HTMLElement>(host, '#sb-browser-well'),
      mustEl<HTMLElement>(host, '#sb-blitz-well'),
      mustEl<HTMLElement>(host, '#sb-heat-well'),
    ];
    wireSynchronizedPanDrag(wells, () => this.zoom > 1);

    host.querySelector('#sb-zoom-tabs')?.addEventListener('click', (ev) => {
      const z = Number((ev.target as HTMLElement | null)?.getAttribute('data-zoom'));
      if (!z) return;
      this.zoom = z;
      for (const b of host.querySelectorAll('#sb-zoom-tabs button')) {
        b.classList.toggle('active', Number(b.getAttribute('data-zoom')) === z);
      }
      for (const w of wells) w.classList.toggle('is-pannable', z > 1);
      this.applyZoomBoxes(host);
    });

    host.querySelector('#sb-mode-tabs')?.addEventListener('click', (ev) => {
      const m = (ev.target as HTMLElement | null)?.getAttribute('data-smode');
      if (m !== 'split' && m !== 'curtain' && m !== 'heatmap') return;
      for (const b of host.querySelectorAll('#sb-mode-tabs button')) {
        b.classList.toggle('active', b.getAttribute('data-smode') === m);
      }
      mustEl<HTMLElement>(host, '#sb-split-grid').hidden = m === 'curtain';
      mustEl<HTMLElement>(host, '#sb-curtain-wrap').hidden = m !== 'curtain';
      mustEl<HTMLElement>(host, '#sb-browser-pane').hidden = m === 'heatmap';
      mustEl<HTMLElement>(host, '#sb-heat-pane').hidden = m !== 'heatmap';
    });

    const curtainStack = mustEl<HTMLElement>(host, '#sb-curtain-stack');
    const curtainOverlay = mustEl<HTMLElement>(host, '#sb-curtain-overlay');
    const curtainLine = mustEl<HTMLElement>(host, '#sb-curtain-line');
    const slider = mustEl<HTMLInputElement>(host, '#sb-curtain-slider');
    const sliderVal = mustEl<HTMLElement>(host, '#sb-curtain-val');

    const setCurtainPct = (pct: number): void => {
      slider.value = String(pct);
      sliderVal.textContent = `${Math.round(pct)}%`;
      curtainOverlay.style.clipPath = `inset(0 0 0 ${pct}%)`;
      curtainLine.style.left = `${pct}%`;
    };
    slider.addEventListener('input', () => setCurtainPct(Number(slider.value) || 0));
    wireCurtainDrag(curtainStack, setCurtainPct);
  }

  private applyZoomBoxes(host: HTMLElement): void {
    const w = Number(host.querySelector<HTMLInputElement>('#sb-width')?.value) || 470;
    const h = Number(host.querySelector<HTMLInputElement>('#sb-height')?.value) || 160;
    for (const id of ['#sb-browser-zoom', '#sb-blitz-zoom', '#sb-heat-zoom']) {
      const box = host.querySelector<HTMLElement>(id);
      if (!box) continue;
      if (this.zoom === 1) {
        box.style.width = '';
        box.style.height = '';
        const inner = box.firstElementChild as HTMLElement | null;
        if (inner) inner.style.transform = '';
      } else {
        box.style.width = `${w * this.zoom}px`;
        box.style.height = `${h * this.zoom}px`;
        const inner = box.firstElementChild as HTMLElement | null;
        if (inner) {
          inner.style.transformOrigin = '0 0';
          inner.style.transform = `scale(${this.zoom})`;
        }
      }
    }
  }

  public async execute(
    host: HTMLElement,
    assetsLoader: () => Promise<BrowserBenchAssets>,
    getDpr: () => number,
  ): Promise<void> {
    if (!this.initialized) return;
    this.host = host;
    this.dispose();
    this.needsReExecute = false;
    const myToken = this.runToken;

    const width = Math.max(
      200,
      Math.min(960, Number(host.querySelector<HTMLInputElement>('#sb-width')?.value) || 470),
    );
    const height = Math.max(
      80,
      Math.min(640, Number(host.querySelector<HTMLInputElement>('#sb-height')?.value) || 160),
    );
    const cssText = host.querySelector<HTMLTextAreaElement>('#sb-css-input')?.value ?? '';
    const htmlText = host.querySelector<HTMLTextAreaElement>('#sb-html-input')?.value ?? '';

    const fullHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${SPECIMEN_BASE_CSS}\n${cssText}</style></head><body><div class="sp-root">${htmlText}</div></body></html>`;
    const benchCase: BenchCase = {
      id: 'live-sandbox-case',
      title: 'Live HTML/CSS Sandbox',
      summary: 'Interactive custom differential run',
      category: 'catalog',
      group: 'C1',
      tags: ['div'],
      attributes: ['style'],
      width,
      height,
      html: fullHtml,
    };

    const assets = await assetsLoader();
    if (myToken !== this.runToken) return;
    const dpr = getDpr();
    const browserHost = mustEl<HTMLElement>(host, '#sb-browser-host');
    const curtainBrowser = mustEl<HTMLElement>(host, '#sb-curtain-browser');
    const blitzCanvas = mustEl<HTMLCanvasElement>(host, '#sb-blitz-canvas');
    const curtainBlitz = mustEl<HTMLCanvasElement>(host, '#sb-curtain-blitz');
    const heatCanvas = mustEl<HTMLCanvasElement>(host, '#sb-heat-canvas');
    const dragPill = mustEl<HTMLElement>(host, '#sb-drag-telemetry');
    dragPill.hidden = true;

    const m1 = await mountBrowserMirror(browserHost, benchCase, undefined, assets.fontFaceCss);
    if (myToken !== this.runToken) {
      m1.dispose();
      return;
    }
    this.mirror = m1;

    const m2 = await mountBrowserMirror(curtainBrowser, benchCase, undefined, assets.fontFaceCss);
    if (myToken !== this.runToken) {
      m2.dispose();
      return;
    }
    this.curtainMirror = m2;

    const report: CaseRunReport = await runBlitzCase(
      benchCase,
      {
        wasm: assets.wasm,
        font: assets.font,
        fontFamily: assets.fontFamily,
        extraFonts: assets.extraFonts,
        pixelRatio: dpr,
        runStress: false,
        includeGpu: true,
        includeSelfParity: false,
      },
      m1.document,
    );
    if (myToken !== this.runToken) return;

    this.lastReport = report;
    paintBlitzCanvas(blitzCanvas, report);
    paintBlitzCanvas(curtainBlitz, report);
    paintDiffOverlay(heatCanvas, report, 'pixel');
    this.applyZoomBoxes(host);
    this.renderBadge(host);

    const drag = await mountLiveDualEngineDragSession(
      benchCase,
      m1.document,
      blitzCanvas,
      assets,
      dpr,
      (frameMs, chipId, x, y) => {
        if (myToken !== this.runToken) return;
        dragPill.hidden = false;
        dragPill.textContent = tx(
          `Live Drag ${chipId} (${x}, ${y}) · ForgeAX UI Re-Raster ${frameMs}ms`,
          `实时拖拽 ${chipId} (${x}, ${y}) · ForgeAX UI 同步重绘 ${frameMs}ms`,
        );
      },
    );
    if (myToken !== this.runToken) {
      drag?.dispose();
      return;
    }
    this.liveDrag = drag;
  }
}
