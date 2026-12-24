// Full-screen translucent glass HUD for Ancient Canyon Sanctum:
// - Keys 1..9 instant switch across all 9 ViewportOutputMode views
// - Key 0 toggle Visibility Buffer vs Hardware GBuffer Raster
// - Key C / F1..F4 cycle 4 cinematic camera presets
// - Key Space pause/resume slow cinematic dolly
// - Key H (or ?hideUi=1) hide/show all HUD chrome for clean 1080p captures
// - Live targetPixelsPerEdge slider (0.5..4.0) + Cluster LOD v2 batch/memory & L0..L10 histogram

import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';
import type { SanctumCommand, SanctumTelemetryState } from './engine.pack.ts';
import {
  getSanctumViewportMode,
  PACKAGE_IDS,
  SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE,
  SANCTUM_MAX_TARGET_PIXELS_PER_EDGE,
  SANCTUM_MIN_TARGET_PIXELS_PER_EDGE,
  SANCTUM_VIEWPORT_MODES,
  type SanctumViewportModeId,
} from './shared/presets.ts';
import { SANCTUM_100M_CAMERAS } from './shared/sanctum-100m-tier.ts';
import { SANCTUM_CAMERAS, type SanctumCameraId } from './shared/sanctum-layout.ts';

const LEVEL_BAR_COLORS = [
  '#3b82f6',
  '#06b6d4',
  '#10b981',
  '#84cc16',
  '#eab308',
  '#f59e0b',
  '#f97316',
  '#ef4444',
  '#dc2626',
  '#b91c1c',
  '#991b1b',
  '#7f1d1d',
] as const;

const MOVE_CODES = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'KeyQ',
  'KeyE',
  'ShiftLeft',
  'ShiftRight',
]);

const HUD_CSS = `
  #sanctum-mode-pill {
    position: absolute; top: 14px; left: 16px; padding: 6px 12px; border-radius: 9px;
    background: rgba(10, 12, 18, 0.74); backdrop-filter: blur(10px);
    border: 1px solid rgba(245, 186, 98, 0.36); color: #f9eedb;
    font: 600 11px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace;
    letter-spacing: 0.06em; pointer-events: none; user-select: none;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.38);
  }
  #sanctum-mode-pill.hidden { display: none; }
  #sanctum-hud {
    position: absolute; top: 14px; right: 14px; width: 328px; max-height: calc(100vh - 28px);
    overflow-y: auto; padding: 12px 14px; border-radius: 12px;
    background: rgba(10, 12, 18, 0.78); backdrop-filter: blur(14px);
    border: 1px solid rgba(255, 255, 255, 0.14); color: #f2efe9;
    font: 12px/1.42 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.48); pointer-events: auto; user-select: none;
  }
  #sanctum-hud.hidden { display: none; }
  #sanctum-hud h1 { margin: 0; font-size: 13.5px; font-weight: 700; color: #fff6e5; letter-spacing: 0.02em; }
  #sanctum-hud .sub { font-size: 10.5px; color: #c9b99e; margin-top: 2px; }
  #sanctum-hud .sec { margin-top: 10px; padding-top: 9px; border-top: 1px solid rgba(255,255,255,0.10); }
  #sanctum-hud .sec-title { font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.09em; color: #b8a98f; margin-bottom: 6px; font-weight: 600; }
  #sanctum-hud .grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; }
  #sanctum-hud .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
  #sanctum-hud button {
    padding: 5px 6px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.13);
    background: rgba(255,255,255,0.05); color: #eae5dc; cursor: pointer;
    font: 500 10.5px/1.25 inherit; text-align: left; transition: background 0.14s, border-color 0.14s;
  }
  #sanctum-hud button:hover { background: rgba(255,255,255,0.13); }
  #sanctum-hud button.active { background: rgba(235, 164, 68, 0.25); border-color: rgba(245, 186, 98, 0.78); color: #fff8eb; }
  #sanctum-hud .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 6px; }
  #sanctum-hud .row label { font-size: 10.5px; color: #dfd6c7; white-space: nowrap; }
  #sanctum-hud .row span.val { font: 600 10.5px ui-monospace, Menlo, monospace; color: #ffd58a; min-width: 46px; text-align: right; }
  #sanctum-hud input[type="range"] { flex: 1; accent-color: #eba444; height: 4px; cursor: pointer; }
  #sanctum-hud .kpi-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; margin-top: 4px; }
  #sanctum-hud .kpi { padding: 5px 7px; border-radius: 7px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.07); }
  #sanctum-hud .kpi .k-lbl { font-size: 9.5px; color: #a99e8b; text-transform: uppercase; letter-spacing: 0.05em; }
  #sanctum-hud .kpi .k-val { font: 600 11.5px/1.35 ui-monospace, Menlo, monospace; color: #fff4df; margin-top: 1px; }
  #sanctum-hud .hist { display: grid; gap: 3px; align-items: end; height: 44px; margin-top: 6px; padding: 4px 4px 2px; border-radius: 7px; background: rgba(0,0,0,0.26); }
  #sanctum-hud .hist-col { display: flex; flex-direction: column; align-items: center; justify-content: flex-end; height: 100%; }
  #sanctum-hud .hist-bar { width: 100%; min-height: 2px; border-radius: 2px 2px 0 0; transition: height 0.15s; }
  #sanctum-hud .hist-lbl { font: 500 8px/1.1 ui-monospace, Menlo, monospace; color: #b7ac99; margin-top: 2px; }
  #sanctum-hud .meta { font: 10px/1.45 ui-monospace, Menlo, monospace; color: #bfb4a0; margin-top: 7px; white-space: pre-line; }
  #sanctum-hud-reopen {
    position: absolute; top: 14px; right: 14px; padding: 5px 10px; border-radius: 8px;
    background: rgba(10, 12, 18, 0.74); border: 1px solid rgba(255,255,255,0.18);
    color: #f7efe2; font: 600 11px system-ui, sans-serif; cursor: pointer; pointer-events: auto;
    display: none;
  }
  #sanctum-hud-reopen.visible { display: block; }
`;

function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  return n.toLocaleString('en-US');
}

function bindCanvasDragLook(
  canvas: unknown,
  send: (command: SanctumCommand) => void,
): (() => void) | null {
  if (!canvas || typeof canvas !== 'object' || !('setPointerCapture' in canvas)) return null;
  const htmlCanvas = canvas as HTMLCanvasElement;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  const onDown = (ev: Event) => {
    const e = ev as PointerEvent;
    if (e.button !== 0) return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    htmlCanvas.setPointerCapture?.(e.pointerId);
  };
  const onMove = (ev: Event) => {
    if (!dragging) return;
    const e = ev as PointerEvent;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    if (dx !== 0 || dy !== 0) send({ type: 'lookDelta', dx, dy });
  };
  const onUp = (ev: Event) => {
    if (!dragging) return;
    const e = ev as PointerEvent;
    dragging = false;
    htmlCanvas.releasePointerCapture?.(e.pointerId);
  };

  htmlCanvas.addEventListener('pointerdown', onDown);
  htmlCanvas.addEventListener('pointermove', onMove);
  htmlCanvas.addEventListener('pointerup', onUp);
  htmlCanvas.addEventListener('pointercancel', onUp);
  return () => {
    htmlCanvas.removeEventListener('pointerdown', onDown);
    htmlCanvas.removeEventListener('pointermove', onMove);
    htmlCanvas.removeEventListener('pointerup', onUp);
    htmlCanvas.removeEventListener('pointercancel', onUp);
  };
}

function buildSection(doc: Document, title: string): HTMLDivElement {
  const sec = doc.createElement('div');
  sec.className = 'sec';
  const heading = doc.createElement('div');
  heading.className = 'sec-title';
  heading.textContent = title;
  sec.append(heading);
  return sec;
}

function createKpiBox(doc: Document, parent: HTMLElement, label: string): HTMLElement {
  const box = doc.createElement('div');
  box.className = 'kpi';
  const l = doc.createElement('div');
  l.className = 'k-lbl';
  l.textContent = label;
  const v = doc.createElement('div');
  v.className = 'k-val';
  v.textContent = '—';
  box.append(l, v);
  parent.append(box);
  return v;
}

function resolveDiscreteHotkeyCommand(
  code: string,
  cameras: readonly { readonly id: SanctumCameraId }[],
  onToggleHud: () => void,
): SanctumCommand | 'handled' | null {
  for (const mode of SANCTUM_VIEWPORT_MODES) {
    if (code === mode.code) return { type: 'mode', id: mode.id };
  }
  for (let i = 0; i < cameras.length; i++) {
    if (code === `F${i + 1}`) return { type: 'camera', id: cameras[i]!.id };
  }
  if (code === 'Digit0') return { type: 'toggleVb' };
  if (code === 'KeyC') return { type: 'cycleCamera' };
  if (code === 'Space') return { type: 'toggleDolly' };
  if (code === 'KeyH') {
    onToggleHud();
    return 'handled';
  }
  return null;
}

function bindWindowKeyboard(
  cameras: readonly { readonly id: SanctumCameraId }[],
  send: (cmd: SanctumCommand) => void,
  onToggleHud: () => void,
): () => void {
  const win = globalThis.window;
  if (!win) return () => {};
  const held = new Set<string>();
  const syncMove = () => send({ type: 'moveKeys', codes: [...held] });

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (MOVE_CODES.has(e.code)) {
      if (!held.has(e.code)) {
        held.add(e.code);
        syncMove();
      }
      return;
    }
    if (e.repeat) return;
    const action = resolveDiscreteHotkeyCommand(e.code, cameras, onToggleHud);
    if (action !== null) {
      e.preventDefault();
      if (action !== 'handled') send(action);
    }
  };

  const onKeyUp = (e: KeyboardEvent) => {
    if (held.delete(e.code)) syncMove();
  };

  const onBlur = () => {
    if (held.size > 0) {
      held.clear();
      syncMove();
    }
  };

  win.addEventListener('keydown', onKeyDown);
  win.addEventListener('keyup', onKeyUp);
  win.addEventListener('blur', onBlur);
  return () => {
    win.removeEventListener('keydown', onKeyDown);
    win.removeEventListener('keyup', onKeyUp);
    win.removeEventListener('blur', onBlur);
  };
}

function syncHistogramColumns(
  doc: Document,
  histWrap: HTMLDivElement,
  histBars: HTMLDivElement[],
  levelCount: number,
): void {
  if (histBars.length === levelCount) return;
  histWrap.replaceChildren();
  histBars.length = 0;
  histWrap.style.gridTemplateColumns = `repeat(${levelCount}, 1fr)`;
  for (let level = 0; level < levelCount; level++) {
    const col = doc.createElement('div');
    col.className = 'hist-col';
    const bar = doc.createElement('div');
    bar.className = 'hist-bar';
    bar.style.background = LEVEL_BAR_COLORS[Math.min(level, LEVEL_BAR_COLORS.length - 1)]!;
    bar.style.height = '2px';
    const lbl = doc.createElement('div');
    lbl.className = 'hist-lbl';
    lbl.textContent = `L${level}`;
    col.append(bar, lbl);
    histWrap.append(col);
    histBars.push(bar);
  }
}

export const sanctumShowcaseFrontend: Plugin.Object<Record<string, never>> = {
  name: 'cluster-lod-sanctum/frontend',
  inject: ['gameHost'],
  apply(ctx) {
    const host = ctx.gameHost;
    if (!host) throw new Error('cluster-lod-sanctum/frontend requires gameHost');

    ctx.effect(function* () {
      const uiRoot = host.uiRoot;
      const doc = uiRoot?.ownerDocument ?? globalThis.document;
      const port = host.port ?? host.presentationPort;
      const send = (command: SanctumCommand) => {
        port?.postMessage({ channel: 'sanctum-control', command });
      };

      const searchParams = new URLSearchParams(globalThis.location?.search ?? '');
      const is100mTier = searchParams.get('tier') === '100m';
      const activeCameras = is100mTier ? SANCTUM_100M_CAMERAS : SANCTUM_CAMERAS;

      const unbindDrag = bindCanvasDragLook(host.canvas, send);
      if (unbindDrag) yield unbindDrag;

      const style = doc.createElement('style');
      style.textContent = HUD_CSS;
      doc.head?.append(style);
      yield () => style.remove();

      const pill = doc.createElement('div');
      pill.id = 'sanctum-mode-pill';
      pill.textContent = SANCTUM_VIEWPORT_MODES[0]!.badgeLabel;

      const panel = doc.createElement('div');
      panel.id = 'sanctum-hud';

      const reopenBtn = doc.createElement('button');
      reopenBtn.id = 'sanctum-hud-reopen';
      reopenBtn.type = 'button';
      reopenBtn.textContent = 'Show Sanctum HUD (H)';

      const hideFromQuery = searchParams.get('hideUi') === '1';
      let hudVisible = !hideFromQuery;
      let forceHideAll = hideFromQuery;
      const syncVisibility = () => {
        const showHud = hudVisible && !forceHideAll;
        panel.classList.toggle('hidden', !showHud);
        pill.classList.toggle('hidden', !showHud);
        reopenBtn.classList.toggle('visible', !hudVisible && !forceHideAll);
      };
      const toggleHud = () => {
        forceHideAll = false;
        hudVisible = !hudVisible;
        syncVisibility();
      };
      reopenBtn.addEventListener('click', toggleHud);

      const header = doc.createElement('div');
      header.style.cssText =
        'display:flex;align-items:flex-start;justify-content:space-between;gap:8px;';
      const titleBox = doc.createElement('div');
      const h1 = doc.createElement('h1');
      h1.textContent = 'Ancient Canyon Sanctum';
      const sub = doc.createElement('div');
      sub.className = 'sub';
      sub.textContent = is100mTier
        ? 'Cluster LOD v2 · Visibility Buffer · 636 Meshes'
        : 'Cluster LOD v2 · Visibility Buffer · 139 Meshes';
      titleBox.append(h1, sub);
      const hideBtn = doc.createElement('button');
      hideBtn.type = 'button';
      hideBtn.dataset.sanctumToggle = 'hud';
      hideBtn.textContent = 'Hide (H)';
      hideBtn.style.cssText = 'padding:3px 7px;font-size:10px;text-align:center;';
      hideBtn.addEventListener('click', toggleHud);
      header.append(titleBox, hideBtn);
      panel.append(header);

      const secModes = buildSection(doc, 'Viewport Visualization (Keys 1–9)');
      const modeGrid = doc.createElement('div');
      modeGrid.className = 'grid3';
      const modeButtons = new Map<SanctumViewportModeId, HTMLButtonElement>();
      for (const m of SANCTUM_VIEWPORT_MODES) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.dataset.sanctumMode = m.id;
        b.textContent = m.shortLabel;
        b.title = m.description;
        b.addEventListener('click', () => send({ type: 'mode', id: m.id }));
        modeButtons.set(m.id, b);
        modeGrid.append(b);
      }
      secModes.append(modeGrid);
      panel.append(secModes);

      const secPipe = buildSection(doc, 'Pipeline & Cut Error (Key 0 · Space)');
      const pipeGrid = doc.createElement('div');
      pipeGrid.className = 'grid2';
      const btnVb = doc.createElement('button');
      btnVb.type = 'button';
      btnVb.dataset.sanctumToggle = 'vb';
      btnVb.addEventListener('click', () => send({ type: 'toggleVb' }));
      const btnDolly = doc.createElement('button');
      btnDolly.type = 'button';
      btnDolly.dataset.sanctumToggle = 'dolly';
      btnDolly.addEventListener('click', () => send({ type: 'toggleDolly' }));
      pipeGrid.append(btnVb, btnDolly);
      secPipe.append(pipeGrid);

      const sliderRow = doc.createElement('div');
      sliderRow.className = 'row';
      const sliderLbl = doc.createElement('label');
      sliderLbl.textContent = 'Edge Threshold';
      const slider = doc.createElement('input');
      slider.type = 'range';
      slider.dataset.sanctumSlider = 'edge-px';
      slider.min = String(SANCTUM_MIN_TARGET_PIXELS_PER_EDGE);
      slider.max = String(SANCTUM_MAX_TARGET_PIXELS_PER_EDGE);
      slider.step = '0.1';
      slider.value = String(SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE);
      const sliderVal = doc.createElement('span');
      sliderVal.className = 'val';
      sliderVal.textContent = `${SANCTUM_DEFAULT_TARGET_PIXELS_PER_EDGE.toFixed(1)} px`;
      slider.addEventListener('input', () => {
        const v = Number(slider.value);
        sliderVal.textContent = `${v.toFixed(1)} px`;
        send({ type: 'targetEdgePx', value: v });
      });
      sliderRow.append(sliderLbl, slider, sliderVal);
      secPipe.append(sliderRow);
      panel.append(secPipe);

      const secCam = buildSection(doc, 'Camera Views (C · F1–F4 · Drag + WASD/QE)');
      const camGrid = doc.createElement('div');
      camGrid.className = 'grid2';
      const camButtons = new Map<SanctumCameraId, HTMLButtonElement>();
      for (const c of activeCameras) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.dataset.sanctumCamera = c.id;
        b.textContent = c.label;
        b.title = c.subtitle;
        b.addEventListener('click', () => send({ type: 'camera', id: c.id }));
        camButtons.set(c.id, b);
        camGrid.append(b);
      }
      secCam.append(camGrid);
      panel.append(secCam);

      const secStats = buildSection(doc, 'Live Cluster LOD v2 Telemetry & DAG Cut');
      const kpiGrid = doc.createElement('div');
      kpiGrid.className = 'kpi-grid';
      const kpiVirtual = createKpiBox(doc, kpiGrid, 'Virtual Source Tris');
      const kpiSubmitted = createKpiBox(doc, kpiGrid, 'Submitted Tris');
      const kpiReduction = createKpiBox(doc, kpiGrid, 'DAG Reduction');
      const kpiClusters = createKpiBox(doc, kpiGrid, 'Selected Clusters');
      secStats.append(kpiGrid);

      const histWrap = doc.createElement('div');
      histWrap.className = 'hist';
      const histBars: HTMLDivElement[] = [];
      syncHistogramColumns(doc, histWrap, histBars, is100mTier ? 11 : 9);
      secStats.append(histWrap);

      const meta = doc.createElement('div');
      meta.className = 'meta';
      meta.textContent = 'Initializing GPU-Driven Cluster LOD v2 & Visibility Buffer...';
      secStats.append(meta);
      panel.append(secStats);

      const renderTelemetry = (s: SanctumTelemetryState) => {
        const modeSpec = getSanctumViewportMode(s.modeId);
        pill.textContent = `${modeSpec.badgeLabel} · ${s.targetPixelsPerEdge.toFixed(1)} PX/EDGE`;
        sub.textContent = `Cluster LOD v2 · Visibility Buffer · ${s.instanceCount} Meshes`;
        for (const [id, b] of modeButtons) b.classList.toggle('active', id === s.modeId);
        for (const [id, b] of camButtons) b.classList.toggle('active', id === s.cameraId);

        btnVb.textContent = s.visibilityBufferRequested
          ? `0 · VB: ON (${s.visibilityFinalBins} bins)`
          : '0 · Raster: HW GBuffer';
        btnVb.classList.toggle('active', s.visibilityBufferRequested);

        btnDolly.textContent = s.dollyPaused ? 'Space · Dolly: Paused' : 'Space · Dolly: Live';
        btnDolly.classList.toggle('active', !s.dollyPaused);

        slider.value = String(s.targetPixelsPerEdge);
        sliderVal.textContent = `${s.targetPixelsPerEdge.toFixed(1)} px`;

        kpiVirtual.textContent = formatCount(s.totalVirtualTriangles);
        kpiSubmitted.textContent = formatCount(s.submittedTriangles);
        kpiReduction.textContent = `${s.reductionPct.toFixed(1)}%`;
        kpiClusters.textContent = `${formatCount(s.selectedClusters)} / ${formatCount(s.candidateClusters)}`;

        const levelCount = Math.max(9, Math.min(12, Math.max(s.maxLodLevel + 1, s.activeLevelHistogram.length)));
        syncHistogramColumns(doc, histWrap, histBars, levelCount);
        const maxBin = Math.max(1, ...s.activeLevelHistogram.slice(0, levelCount));
        for (let i = 0; i < levelCount; i++) {
          const count = s.activeLevelHistogram[i] ?? 0;
          const pct = count === 0 ? 4 : Math.max(8, Math.round((count / maxBin) * 100));
          histBars[i]!.style.height = `${Math.round((pct / 100) * 28)}px`;
          histBars[i]!.title = `L${i}: ${count} active clusters`;
        }

        const histText = Array.from(
          { length: levelCount },
          (_, i) => `L${i}:${s.activeLevelHistogram[i] ?? 0}`,
        ).join(' ');
        const [tS, tM, tL, tF] = s.tierInstanceCounts;
        meta.textContent = [
          histText,
          `V2 Batches: ${s.batchCount} (S:${tS} M:${tM} L:${tL} F:${tF}) | Dyn Buf: ${s.activeDynamicBufferMiB.toFixed(1)} MiB`,
          `Frame: ${s.frameMs.toFixed(1)} ms | Cut/Prep: ${s.cpuCutEvalMs.toFixed(2)}/${s.cpuPrepareMs.toFixed(2)} ms | Fallbacks: ${s.fallbackCount}`,
          `Backend: ${s.backendKind} | Pos: [${s.cameraPos[0]}, ${s.cameraPos[1]}, ${s.cameraPos[2]}]`,
        ].join('\n');
      };

      yield bindWindowKeyboard(activeCameras, send, toggleHud);

      if (port) {
        const onMsg = (event: MessageEvent) => {
          const data = event.data as { channel?: string; state?: SanctumTelemetryState } | null;
          if (data?.channel === 'sanctum-state' && data.state) {
            renderTelemetry(data.state);
          }
        };
        port.addEventListener?.('message', onMsg);
        port.start?.();
        yield () => port.removeEventListener?.('message', onMsg);
      }

      if (uiRoot) {
        uiRoot.append(pill, panel, reopenBtn);
        yield () => {
          pill.remove();
          panel.remove();
          reopenBtn.remove();
        };
      }

      syncVisibility();
      send({ type: 'requestState' });
    });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.frontend,
  build: () =>
    ok({
      'plugin/frontend': {
        kind: 'plugin',
        module: { specifier: './frontend.pack.ts', export: 'sanctumShowcaseFrontend' },
        config: {},
      },
    }),
});
