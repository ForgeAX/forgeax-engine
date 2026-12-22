// Full Blitz UI HUD for `native-sponza-kernel.mjs`, matching `apps/hello/gi/assets/sponza-player.pack.ts`
// (Show controls, Fullscreen F11, Capture F9, expanded GI/HWRT/CSM/Reflections/DRS/Auto-EV/Orbit panel,
// bottom status bar, and F9 toast) rendered into `KernelRenderHost.setUiOverlayRgba` with straight alpha.

import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';
import { createBlitzUi } from '@forgeax/engine-ui-blitz';
import {
  renderSponzaStartupCover,
  SPONZA_STARTUP_COVER_STYLES,
} from './native-sponza-startup.mjs';

const wasmUrl = new URL(
  './pkg/ui_blitz_bg.wasm',
  import.meta.resolve('@forgeax/engine-ui-blitz/package.json'),
);
let cachedWasmBytes;
const wasm = {
  readWasm: () => {
    cachedWasmBytes ??= readFile(wasmUrl);
    return cachedWasmBytes;
  },
  async instantiate(imports) {
    return WebAssembly.instantiate(await wasm.readWasm(), imports);
  },
};

async function loadSystemUiFont() {
  const candidates =
    process.platform === 'win32'
      ? [
          join(process.env.SystemRoot ?? 'C:/Windows', 'Fonts', 'segoeui.ttf'),
          join(process.env.SystemRoot ?? 'C:/Windows', 'Fonts', 'arial.ttf'),
        ]
      : process.platform === 'darwin'
        ? [
            '/System/Library/Fonts/Supplemental/Arial.ttf',
            '/System/Library/Fonts/SFNS.ttf',
            '/System/Library/Fonts/Helvetica.ttc',
            '/Library/Fonts/Arial.ttf',
          ]
        : [
            '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
            '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
            '/usr/share/fonts/TTF/DejaVuSans.ttf',
          ];
  for (const path of candidates) {
    try {
      await access(path);
      return await readFile(path);
    } catch {
      // Try next system font candidate
    }
  }
  throw new Error(`No system UI font found among: ${candidates.join(', ')}`);
}

function buildSponzaHudHtml(startup) {
  const startupCss = startup
    ? `${SPONZA_STARTUP_COVER_STYLES}
#forgeax-loading{font-family:Preview}
#forgeax-loading-fill{height:3px;transition:none}
#forgeax-loading[data-entered]{display:none}
#sponza-hud-panel[data-loading],#sponza-hud-fps[data-loading],#sponza-hud-status[data-loading]{display:none}
#sponza-startup-stages{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px 24px}
.sponza-startup-stage{display:flex;justify-content:space-between;gap:12px;color:#b9c3d2;font-size:13px}
.sponza-startup-stage[data-state="active"]{color:#ffc3a7}
@media(max-width:600px){#sponza-startup-stages{grid-template-columns:1fr}}`
    : '';
  const startupCover = startup
    ? renderSponzaStartupCover('Sponza', 'Preparing graphics').replace(
        '<div id="forgeax-loading-row">',
        '<div id="sponza-startup-stages"></div><div id="forgeax-loading-row">',
      )
    : '';
  const loadingAttr = startup ? ' data-loading' : '';
  return `<!doctype html><html><head><style>
${startupCss}
html,body{margin:0;width:100%;height:100%;background:transparent;font-family:Preview;font-size:13px;color:#edf3ff;overflow:hidden}
#sponza-hud-panel{position:fixed;left:22px;top:22px;width:470px;padding:16px;background:rgba(18,32,51,0.92);border:1px solid #405674;border-radius:12px;color:#edf3ff}
#sponza-hud-panel[data-collapsed="true"]{width:auto;padding:0;background:transparent;border:0}
#sponza-hud-panel[data-collapsed="true"] h1,#sponza-hud-panel[data-collapsed="true"] #sponza-hud-body{display:none}
#sponza-hud-panel h1{font-size:19px;margin:0}
#sponza-hud-panel p{margin:7px 0;line-height:1.45;color:#bbcce2;font-size:13px}
#sponza-hud-panel .hdr{display:flex;align-items:center;justify-content:space-between;gap:10px}
#sponza-hud-panel .row{display:flex;gap:8px;margin:7px 0;flex-wrap:wrap}
#sponza-hud-panel button{background:#24384f;color:#edf3ff;border:1px solid #57718f;border-radius:8px;padding:8px 13px;font-family:Preview;font-size:14px}
#sponza-hud-panel button[aria-pressed="true"]{background:#23665c;border-color:#85e0cb;color:#ffffff}
#sp-capture-quick{background:#1f4f47;border-color:#68cdb6;color:#ffffff}
#sponza-hud-toast{margin-top:8px;padding:6px 12px;border-radius:6px;background:rgba(20,56,48,0.92);border:1px solid #68cdb6;color:#e8fff9;font-size:13px;line-height:18px}
#sponza-hud-toast[data-hidden="true"]{display:none}
#sponza-hud-fps{position:fixed;left:16px;bottom:14px;padding:5px 10px;border-radius:5px;background:rgba(10,16,26,0.56);color:#c8d6e8;font-size:15px;line-height:20px}
#sponza-hud-status{position:fixed;right:16px;bottom:14px;padding:6px 13px;border-radius:6px;background:rgba(10,16,26,0.72);color:#eef4ff;font-size:16px;line-height:22px}
#sponza-hud-traversal{color:#9edbcf;font-size:12px}
#sponza-hud-pose{color:#d6e6ff;font-size:12px}
</style></head><body>
${startupCover}
<div id="sponza-hud-panel" data-collapsed="true"${loadingAttr}>
  <div class="hdr">
    <h1>Sponza · ForgeAX HWRT</h1>
    <div class="row" style="margin:0">
      <button id="sp-toggle-panel" type="button" aria-expanded="false">Show controls</button>
      <button id="sp-orbs-quick" type="button">Orbs: OFF (O)</button>
      <button id="sp-lighting-quick" type="button">Lighting: SC (H)</button>
      <button id="sp-sun-cycle-quick" type="button">Sun Cycle (U)</button>
      <button id="sp-sun-preset-quick" type="button">Time: Noon (N)</button>
      <button id="sp-fullscreen-quick" type="button">Fullscreen (F11)</button>
      <button id="sp-capture-quick" type="button">Capture (F9)</button>
    </div>
  </div>
  <div id="sponza-hud-toast" data-hidden="true"></div>
  <div id="sponza-hud-body">
    <p>GI mode</p>
    <div class="row">
      <button id="sp-gi-off" type="button">1 · Off</button>
      <button id="sp-gi-field" type="button">2 · Irradiance Field</button>
      <button id="sp-gi-probe" type="button">3 · Screen Probe</button>
    </div>
    <div class="row">
      <button id="sp-refl" type="button">L · Reflections ON</button>
      <button id="sp-tsr" type="button">T · TSR 100%</button>
    </div>
    <p>UE 5.9.0 HWRT features</p>
    <div class="row">
      <button id="sp-lighting-mode" type="button">H · Lighting: Surface Cache</button>
      <button id="sp-render-path" type="button">G · Path: Deferred</button>
    </div>
    <div class="row">
      <button id="sp-orbs" type="button">O · Orbs: OFF</button>
      <button id="sp-shadows" type="button">X · Shadows: ON</button>
      <button id="sp-indirect" type="button">I · Indirect: 1.0x</button>
    </div>
    <div class="row">
      <button id="sp-sc-budget" type="button">B · SC Budget: 300/f</button>
      <button id="sp-far-field" type="button">K · Far Field: ON</button>
    </div>
    <p id="sponza-hud-traversal">Tracing: preparing…</p>
    <div class="row">
      <button id="sp-exp-auto" type="button">F · Auto EV</button>
      <button id="sp-exp-down" type="button">[ · EV −</button>
      <button id="sp-exp-up" type="button">] · EV +</button>
    </div>
    <div class="row">
      <button id="sp-sun-cycle" type="button">U · Sun Cycle OFF</button>
      <button id="sp-sun-preset" type="button">N · Time: Noon</button>
      <button id="sp-sun-prev" type="button">, · Sun −</button>
      <button id="sp-sun-next" type="button">. · Sun +</button>
    </div>
    <div class="row">
      <button id="sp-debug-view" type="button">V · View: lit</button>
      <button id="sp-rhi-capture" type="button">F12 · RHI Tape</button>
    </div>
    <div class="row">
      <button id="sp-reset" type="button">R · Reset</button>
      <button id="sp-orbit" type="button">C · Auto Orbit</button>
      <button id="sp-fullscreen" type="button">F11 · Fullscreen</button>
      <button id="sp-capture-case" type="button">P / F9 · Capture case</button>
    </div>
    <p id="sponza-hud-pose">Cam --</p>
    <p>WASD move · Q/E down/up · Shift faster · RMB/Arrows look · H HitLight · G Deferred/Fwd · O Orbs · X Shadows · I Indirect · B SC Budget · K FarField · U Sun · N Time · V View · F9 Case · F12 RHI</p>
  </div>
</div>
<div id="sponza-hud-fps"${loadingAttr}>Render FPS --</div>
<div id="sponza-hud-status"${loadingAttr}>ForgeAX Sponza · HWRT + CSM · Preparing…</div>
</body></html>`;
}

const BUTTON_COMMANDS = [
  ['sp-gi-off', 'off'],
  ['sp-gi-field', 'irradiance-field'],
  ['sp-gi-probe', 'screen-probe'],
  ['sp-refl', 'toggle-reflections'],
  ['sp-tsr', 'cycle-tsr'],
  ['sp-lighting-quick', 'cycle-lighting-mode'],
  ['sp-lighting-mode', 'cycle-lighting-mode'],
  ['sp-render-path', 'toggle-render-path'],
  ['sp-orbs-quick', 'cycle-orbs'],
  ['sp-orbs', 'cycle-orbs'],
  ['sp-shadows', 'toggle-light-shadows'],
  ['sp-indirect', 'cycle-indirect-intensity'],
  ['sp-sc-budget', 'toggle-sc-budget'],
  ['sp-far-field', 'toggle-far-field'],
  ['sp-exp-auto', 'toggle-exposure'],
  ['sp-exp-down', 'exposure-down'],
  ['sp-exp-up', 'exposure-up'],
  ['sp-sun-cycle-quick', 'toggle-sun-cycle'],
  ['sp-sun-preset-quick', 'cycle-sun-preset'],
  ['sp-sun-cycle', 'toggle-sun-cycle'],
  ['sp-sun-preset', 'cycle-sun-preset'],
  ['sp-sun-prev', 'sun-step-prev'],
  ['sp-sun-next', 'sun-step-next'],
  ['sp-debug-view', 'cycle-debug-view'],
  ['sp-rhi-capture', 'capture-rhi-frame'],
  ['sp-reset', 'reset-camera'],
  ['sp-orbit', 'toggle-orbit'],
  ['sp-fullscreen-quick', 'toggle-fullscreen'],
  ['sp-fullscreen', 'toggle-fullscreen'],
  ['sp-capture-quick', 'capture-case'],
  ['sp-capture-case', 'capture-case'],
];

function setPressed(el, pressed, label) {
  if (!el) return;
  el.setAttribute('aria-pressed', String(pressed));
  if (label !== undefined && el.textContent !== label) {
    el.textContent = label;
  }
}

function formatTraversalReadout(state) {
  const rp = (state.renderPath ?? 'deferred') === 'deferred' ? 'Deferred' : 'Forward';
  if (state.mode === 'off') {
    return `Tracing: GI off · ${rp} · Direct CSM`;
  }
  const hwrtTag = state.rayQuerySupported ? 'Hardware Ray Query' : 'Off (No HWRT)';
  const lm = lightingModeShortLabel(state.lightingMode ?? 'surface-cache');
  const ind = (Number.isFinite(state.indirectIntensity) ? state.indirectIntensity : 1.0).toFixed(1);
  return `Actual: ${hwrtTag} · ${state.mode} · ${lm} · ${rp} · GI ${ind}x · Exp: ${state.exposureState}`;
}

function formatGiStatusTag(state) {
  if (state.mode === 'off') {
    return state.rayQuerySupported ? 'GI OFF + RT Shadow' : 'GI OFF + CSM';
  }
  if (!state.rayQuerySupported) return 'GI OFF (No HWRT) + CSM';
  return `HWRT (${lightingModeShortLabel(state.lightingMode ?? 'surface-cache')})`;
}

function formatStatusBarReadout(state) {
  const giTag = formatGiStatusTag(state);
  const rpTag = (state.renderPath ?? 'deferred') === 'deferred' ? 'Deferred' : 'Forward';
  const orbTag = state.orbMode && state.orbMode !== 'off' ? ` · Orbs ${state.orbMode}` : '';
  const viewTag = state.debugView && state.debugView !== 'lit' ? ` · View ${state.debugView}` : '';
  const sunElev = Number.isFinite(state.sunElevDeg) ? state.sunElevDeg : 63.8;
  const sunSign = sunElev >= 0 ? '+' : '';
  const cycleTag = state.sunCycle ? ' (Cycle ON)' : '';
  const rhiTag = state.rhiCaptureStatus ? ` · ${state.rhiCaptureStatus}` : '';
  return `ForgeAX Sponza · ${giTag} · ${rpTag}${orbTag} · Sun ${sunSign}${sunElev.toFixed(1)}°${cycleTag}${viewTag} · ${state.fps.toFixed(1)} FPS (${Math.round(state.maxGapMs)} ms) · ${state.width}×${state.height} (TSR ${state.tsrPercent}%)${rhiTag}`;
}

function lightingModeShortLabel(mode) {
  if (mode === 'hit-lighting') return 'Hit Light WLG';
  if (mode === 'hit-lighting-for-reflections') return 'Hit Light Refl';
  return 'Surface Cache';
}

function syncUe59ControlStates(byId, state) {
  const lm = state.lightingMode ?? 'surface-cache';
  const lmShort = lightingModeShortLabel(lm);
  setPressed(byId('sp-lighting-quick'), lm !== 'surface-cache', `Lighting: ${lm === 'hit-lighting' ? 'WLG' : lm === 'hit-lighting-for-reflections' ? 'HL-Refl' : 'SC'} (H)`);
  setPressed(byId('sp-lighting-mode'), lm !== 'surface-cache', `H · Lighting: ${lmShort}`);
  const rp = state.renderPath ?? 'deferred';
  setPressed(byId('sp-render-path'), rp === 'deferred', `G · Path: ${rp === 'deferred' ? 'Deferred' : 'Forward'}`);
  const orbMode = state.orbMode ?? 'off';
  const orbLabel = orbMode === 'moving' ? 'Moving' : orbMode === 'paused' ? 'Paused' : 'OFF';
  setPressed(byId('sp-orbs-quick'), orbMode !== 'off', `Orbs: ${orbLabel} (O)`);
  setPressed(byId('sp-orbs'), orbMode !== 'off', `O · Orbs: ${orbLabel}`);
  const shOn = state.lightShadows !== false;
  setPressed(byId('sp-shadows'), shOn, `X · Shadows: ${shOn ? 'ON' : 'OFF'}`);
  const ind = Number.isFinite(state.indirectIntensity) ? state.indirectIntensity : 1.0;
  setPressed(byId('sp-indirect'), Math.abs(ind - 1.0) > 0.01, `I · Indirect: ${ind.toFixed(1)}x`);
  const scBudget = state.scMaxCaptures ?? 300;
  setPressed(byId('sp-sc-budget'), scBudget < 100, `B · SC Budget: ${scBudget}/f`);
  const ffOn = state.farFieldEnabled !== false;
  setPressed(byId('sp-far-field'), ffOn, `K · Far Field: ${ffOn ? 'ON' : 'OFF'}`);
}

export async function createNativeSponzaKernelUi(facts, enqueue, onError, startup = false) {
  const font = await loadSystemUiFont();
  const ui = await createBlitzUi({
    ...(facts.native ? { native: facts.native } : { wasm }),
    html: buildSponzaHudHtml(startup),
    font,
    fontFamily: 'Preview',
    width: Math.max(64, facts.width | 0),
    height: Math.max(64, facts.height | 0),
    pixelRatio: facts.scaleFactor ?? 1,
    onError: onError ?? ((err) => console.warn('[sponza-kernel-ui]', err)),
  });

  const byId = (id) => ui.document.getElementById(id);
  const panel = byId('sponza-hud-panel');
  const togglePanel = byId('sp-toggle-panel');
  const toastEl = byId('sponza-hud-toast');
  const fpsEl = byId('sponza-hud-fps');
  const statusEl = byId('sponza-hud-status');
  const traversalEl = byId('sponza-hud-traversal');
  const poseEl = byId('sponza-hud-pose');
  const coverEl = byId('forgeax-loading');
  const progressEl = byId('forgeax-loading-progress');
  const fillEl = byId('forgeax-loading-fill');
  const activityEl = byId('forgeax-loading-status');
  const detailEl = byId('forgeax-loading-detail');
  const metaEl = byId('forgeax-loading-meta');
  const stageListEl = byId('sponza-startup-stages');
  const timingRows = new Map();
  let startupDismissed = !startup;

  let expandedState = false;
  let dirty = true;

  togglePanel?.addEventListener('click', () => {
    expandedState = togglePanel.getAttribute('aria-expanded') !== 'true';
    panel?.setAttribute('data-collapsed', String(!expandedState));
    togglePanel.setAttribute('aria-expanded', String(expandedState));
    togglePanel.textContent = expandedState ? 'Hide controls' : 'Show controls';
    dirty = true;
  });

  for (const [id, cmd] of BUTTON_COMMANDS) {
    byId(id)?.addEventListener('click', () => {
      dirty = true;
      enqueue(cmd, 'button');
    });
  }

  function syncControlStates(state) {
    setPressed(byId('sp-gi-off'), state.mode === 'off');
    setPressed(byId('sp-gi-field'), state.mode === 'irradiance-field');
    setPressed(byId('sp-gi-probe'), state.mode === 'screen-probe');
    setPressed(
      byId('sp-refl'),
      state.reflections,
      state.reflections ? 'L · Reflections ON' : 'L · Reflections OFF',
    );
    setPressed(byId('sp-tsr'), state.tsrPercent < 100, `T · TSR ${state.tsrPercent}%`);
    const evSign = state.exposureEv >= 0 ? '+' : '';
    const evMode = state.automaticExposure ? 'F · Auto EV' : 'F · Manual EV';
    setPressed(
      byId('sp-exp-auto'),
      state.automaticExposure,
      `${evMode} (${evSign}${state.exposureEv.toFixed(1)})`,
    );
    const sunCycle = state.sunCycle === true;
    const sunElev = Number.isFinite(state.sunElevDeg) ? state.sunElevDeg : 63.8;
    const sunSign = sunElev >= 0 ? '+' : '';
    const sunTag = `${state.sunLabel ?? 'Noon'} (${sunSign}${sunElev.toFixed(0)}°)`;
    setPressed(
      byId('sp-sun-cycle-quick'),
      sunCycle,
      sunCycle ? 'Sun Cycle ON (U)' : 'Sun Cycle (U)',
    );
    setPressed(byId('sp-sun-preset-quick'), false, `Time: ${sunTag} (N)`);
    setPressed(
      byId('sp-sun-cycle'),
      sunCycle,
      sunCycle ? 'U · Sun Cycle ON' : 'U · Sun Cycle OFF',
    );
    setPressed(byId('sp-sun-preset'), false, `N · Time: ${sunTag}`);
    const activeView = state.debugView ?? 'lit';
    setPressed(byId('sp-debug-view'), activeView !== 'lit', `V · View: ${activeView}`);
    setPressed(
      byId('sp-rhi-capture'),
      state.rhiCaptureBusy === true,
      state.rhiCaptureBusy === true ? 'F12 · Capturing…' : 'F12 · RHI Tape',
    );
    setPressed(byId('sp-orbit'), state.autoOrbit, state.autoOrbit ? 'C · Orbit ON' : 'C · Auto Orbit');
    setPressed(
      byId('sp-fullscreen-quick'),
      state.fullscreen,
      state.fullscreen ? 'Exit Fullscreen (F11)' : 'Fullscreen (F11)',
    );
    setPressed(
      byId('sp-fullscreen'),
      state.fullscreen,
      state.fullscreen ? 'F11 · Exit Fullscreen' : 'F11 · Fullscreen',
    );
    syncUe59ControlStates(byId, state);
  }

  function syncTelemetryReadouts(state) {
    if (traversalEl) traversalEl.textContent = formatTraversalReadout(state);
    if (poseEl) poseEl.textContent = state.poseText;
    if (fpsEl) {
      fpsEl.textContent = `Render FPS ${state.fps.toFixed(1)} ${Math.round(state.maxGapMs)} ms max gap`;
    }
    if (statusEl) statusEl.textContent = formatStatusBarReadout(state);
  }

  let toastUntilMs = 0;
  let lastControlKey = '';
  let lastTelemetryKey = '';
  let lastTelemetryMs = -1e9;
  const TELEMETRY_INTERVAL_MS = 500;

  function setTextIfChanged(el, value) {
    if (el && el.textContent !== value) {
      el.textContent = value;
      dirty = true;
    }
  }

  function updateStartup(snapshot) {
    if (!coverEl || !progressEl || !fillEl || !activityEl || !detailEl || !metaEl || !stageListEl) {
      return;
    }
    if (snapshot.outcome === 'ready') {
      if (!startupDismissed) {
        coverEl.setAttribute('data-entered', '');
        panel?.removeAttribute('data-loading');
        fpsEl?.removeAttribute('data-loading');
        statusEl?.removeAttribute('data-loading');
        startupDismissed = true;
        dirty = true;
      }
      return;
    }
    const view = snapshot.progress;
    setTextIfChanged(activityEl, view.activity);
    setTextIfChanged(detailEl, view.detail);
    setTextIfChanged(metaEl, `${view.percent}% · ${view.elapsed}`);
    const pctText = String(view.percent);
    if (progressEl.getAttribute('aria-valuenow') !== pctText) {
      progressEl.setAttribute('aria-valuenow', pctText);
      fillEl.setAttribute('style', `width: ${view.percent}%`);
      dirty = true;
    }
    for (const stage of snapshot.stages) {
      let row = timingRows.get(stage.id);
      if (!row) {
        const root = ui.document.createElement('div');
        root.setAttribute('class', 'sponza-startup-stage');
        const label = ui.document.createElement('span');
        label.textContent = stage.label;
        const time = ui.document.createElement('span');
        root.appendChild(label);
        root.appendChild(time);
        stageListEl.appendChild(root);
        row = { root, time };
        timingRows.set(stage.id, row);
        dirty = true;
      }
      if (row.root.getAttribute('data-state') !== stage.state) {
        row.root.setAttribute('data-state', stage.state);
        dirty = true;
      }
      setTextIfChanged(
        row.time,
        stage.elapsedMs === undefined ? 'Pending' : `${(stage.elapsedMs / 1000).toFixed(1)} s`,
      );
    }
  }

  return {
    ui,
    updateStartup,
    resize(physicalWidth, physicalHeight, scaleFactor) {
      ui.resize(
        Math.max(64, physicalWidth | 0),
        Math.max(64, physicalHeight | 0),
        Math.max(0.5, scaleFactor || 1),
      );
      dirty = true;
    },
    setExpanded(expanded) {
      expandedState = expanded;
      panel?.setAttribute('data-collapsed', String(!expanded));
      togglePanel?.setAttribute('aria-expanded', String(expanded));
      if (togglePanel) togglePanel.textContent = expanded ? 'Hide controls' : 'Show controls';
      dirty = true;
    },
    showToast(message, durationMs = 4500) {
      if (!toastEl) return;
      toastEl.textContent = message;
      toastEl.setAttribute('data-hidden', 'false');
      toastUntilMs = performance.now() + durationMs;
      dirty = true;
    },
    update(state, nowMs = performance.now()) {
      if (toastEl && toastUntilMs > 0 && nowMs >= toastUntilMs) {
        toastEl.setAttribute('data-hidden', 'true');
        toastUntilMs = 0;
        dirty = true;
      }
      const sunKey = `${state.sunCycle === true}|${state.sunLabel ?? ''}|${Math.round(state.sunElevDeg ?? 0)}`;
      const ue59Key = `${state.lightingMode ?? 'surface-cache'}|${state.renderPath ?? 'deferred'}|${state.orbMode ?? 'off'}|${state.lightShadows !== false}|${(state.indirectIntensity ?? 1).toFixed(1)}|${state.scMaxCaptures ?? 300}|${state.farFieldEnabled !== false}`;
      const controlKey = `${state.mode}|${ue59Key}|${state.debugView ?? 'lit'}|${sunKey}|${state.rhiCaptureBusy === true}|${state.rhiCaptureStatus ?? ''}|${state.reflections}|${state.automaticExposure}|${state.exposureEv.toFixed(1)}|${state.fullscreen}|${state.autoOrbit}|${state.tsrPercent}|${state.width}x${state.height}|${expandedState}`;
      const controlChanged = controlKey !== lastControlKey;
      const telemetryKey = `${state.fps.toFixed(1)}|${Math.round(state.maxGapMs)}|${expandedState ? `${state.exposureState}|${state.poseText}` : ''}`;
      const telemetryDue =
        telemetryKey !== lastTelemetryKey && nowMs - lastTelemetryMs >= TELEMETRY_INTERVAL_MS;
      if (!controlChanged && !telemetryDue) return;

      if (controlChanged) {
        lastControlKey = controlKey;
        syncControlStates(state);
      }
      lastTelemetryKey = telemetryKey;
      lastTelemetryMs = nowMs;
      syncTelemetryReadouts(state);
      dirty = true;
    },
    paint(nowMs) {
      if (!dirty) return null;
      dirty = false;
      return ui.paint(nowMs);
    },
    dispose() {
      ui.dispose?.();
    },
  };
}
