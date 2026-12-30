// Pure zero-Node tabbed Blitz UI HUD shared by Node dev mode and pure-V8 native builds.
import { createBlitzUi } from '@forgeax/engine-ui-blitz';
import { inferActiveScenePreset } from './native-sponza-presets.mjs';
import {
  renderSponzaStartupCover,
  SPONZA_STARTUP_COVER_STYLES,
} from './native-sponza-startup.mjs';

const HUD_STYLES = `
html,body{margin:0;width:100%;height:100%;background:transparent;font-family:Preview;font-size:13px;color:#edf3ff;overflow:hidden}
#sponza-hud-panel{position:fixed;left:18px;top:18px;display:flex;flex-direction:column;gap:8px;max-width:calc(100% - 36px)}
#sponza-hud-bar{display:flex;align-items:center;gap:6px;padding:6px 8px;background:rgba(13,20,31,0.86);border:1px solid rgba(98,130,168,0.42);border-radius:10px}
.bar-sep{width:1px;height:20px;background:rgba(116,146,182,0.32);margin:0 2px}
#sponza-hud-drawer{width:376px;padding:12px 14px;background:rgba(13,20,31,0.92);border:1px solid rgba(98,130,168,0.46);border-radius:12px}
#sponza-hud-panel[data-collapsed="true"] #sponza-hud-drawer{display:none}
.tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin-bottom:12px;padding:4px;background:rgba(24,36,54,0.85);border-radius:8px}
.tab-pane{display:none;flex-direction:column;gap:10px}
.tab-pane[data-active="true"]{display:flex}
.sec-title{font-size:11px;color:#8fa6c2;letter-spacing:0.6px;margin:2px 0 4px 0}
.grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
.seg-row{display:flex;gap:5px;align-items:center}
.seg-row button{flex:1}
.inline-row{display:flex;gap:6px;align-items:center}
.ev-readout{min-width:64px;text-align:center;font-size:12px;color:#c9dcf2;padding:6px 4px;background:rgba(24,36,54,0.75);border-radius:6px}
.view-readout{flex:1;text-align:center;font-size:12px;color:#e7f2ff;padding:6px 8px;background:rgba(24,36,54,0.75);border-radius:6px}
#sponza-hud-panel button{background:#1c2c40;color:#dce8f8;border:1px solid #3c5370;border-radius:7px;padding:6px 10px;font-family:Preview;font-size:13px}
#sponza-hud-panel button.tab-btn{background:transparent;border-color:transparent;color:#9eb5cf;padding:6px 8px}
#sponza-hud-panel button.tab-btn[aria-pressed="true"]{background:#25405c;border-color:#5b82ab;color:#ffffff}
#sponza-hud-panel button.compact{padding:6px 9px;font-size:12px}
#sponza-hud-panel button[aria-pressed="true"]{background:#1d6359;border-color:#74dec8;color:#ffffff}
#sp-toggle-panel[aria-expanded="true"]{background:#274463;border-color:#7bb0e3;color:#ffffff}
#sponza-hud-toast{align-self:flex-start;padding:6px 12px;border-radius:8px;background:rgba(16,54,47,0.94);border:1px solid #68cdb6;color:#e9fff9;font-size:12px;line-height:18px}
#sponza-hud-toast[data-hidden="true"]{display:none}
.info-box{padding:8px 10px;border-radius:8px;background:rgba(20,31,46,0.78);border:1px solid rgba(76,102,134,0.35);display:flex;flex-direction:column;gap:4px}
#sponza-hud-traversal{color:#9edbcf;font-size:11px;margin:0}
#sponza-hud-pose{color:#c9dcf2;font-size:11px;margin:0}
.hint{color:#8fa6c2;font-size:11px;margin:0;line-height:1.4}
#sponza-hud-fps{position:fixed;left:18px;bottom:14px;padding:5px 10px;border-radius:7px;background:rgba(10,16,26,0.68);border:1px solid rgba(98,130,168,0.28);color:#d7e5f7;font-size:13px;line-height:18px}
#sponza-hud-status{position:fixed;right:18px;bottom:14px;padding:5px 11px;border-radius:7px;background:rgba(10,16,26,0.72);border:1px solid rgba(98,130,168,0.28);color:#e8f1ff;font-size:13px;line-height:18px}
`;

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
${HUD_STYLES}
</style></head><body>
${startupCover}
<div id="sponza-hud-panel" data-collapsed="true"${loadingAttr}>
  <div id="sponza-hud-bar">
    <button id="sp-preset-classic" type="button">Classic</button>
    <button id="sp-preset-water" type="button">Water</button>
    <button id="sp-preset-showcase" type="button">Showcase</button>
    <button id="sp-preset-dynamic" type="button">Dynamic</button>
    <div class="bar-sep"></div>
    <button id="sp-cam-cycle" type="button">View: Courtyard</button>
    <div class="bar-sep"></div>
    <button id="sp-toggle-panel" type="button" aria-expanded="false">Controls v</button>
    <button id="sp-fullscreen" type="button">Full</button>
  </div>
  <div id="sponza-hud-toast" data-hidden="true"></div>
  <div id="sponza-hud-drawer">
    <div class="tabs">
      <button id="sp-tab-scene" class="tab-btn" type="button" aria-pressed="true">Scene</button>
      <button id="sp-tab-quality" class="tab-btn" type="button" aria-pressed="false">Quality</button>
      <button id="sp-tab-debug" class="tab-btn" type="button" aria-pressed="false">Debug</button>
    </div>

    <div id="sp-pane-scene" class="tab-pane" data-active="true">
      <div>
        <div class="sec-title">SCENE FEATURES</div>
        <div class="grid-2">
          <button id="sp-r1-water" type="button">Water &amp; Caustics</button>
          <button id="sp-r1-glass" type="button">Glass</button>
          <button id="sp-r1-clearcoat" type="button">ClearCoat</button>
          <button id="sp-r1-fog" type="button">3D Vol Fog</button>
          <button id="sp-r1-ies" type="button">IES &amp; Area Light</button>
          <button id="sp-orbs" type="button">Orbs: OFF</button>
        </div>
      </div>
      <div>
        <div class="sec-title">TIME OF DAY</div>
        <div class="seg-row">
          <button id="sp-sun-noon" class="compact" type="button">Noon</button>
          <button id="sp-sun-golden" class="compact" type="button">Golden</button>
          <button id="sp-sun-sunset" class="compact" type="button">Sunset</button>
          <button id="sp-sun-night" class="compact" type="button">Night</button>
          <button id="sp-sun-cycle" class="compact" type="button">Cycle</button>
        </div>
      </div>
      <div>
        <div class="sec-title">EXPOSURE</div>
        <div class="inline-row">
          <button id="sp-exp-auto" type="button" style="flex:1">Auto EV</button>
          <button id="sp-exp-down" class="compact" type="button">-</button>
          <div id="sp-exp-readout" class="ev-readout">+0.0 EV</div>
          <button id="sp-exp-up" class="compact" type="button">+</button>
        </div>
      </div>
      <div>
        <div class="sec-title">CAMERA</div>
        <div class="seg-row">
          <button id="sp-cam-courtyard" class="compact" type="button">Courtyard</button>
          <button id="sp-cam-pool" class="compact" type="button">Pool</button>
          <button id="sp-cam-caustics" class="compact" type="button">Caustics</button>
          <button id="sp-cam-waterline" class="compact" type="button">Reflect</button>
          <button id="sp-orbit" class="compact" type="button">Orbit</button>
        </div>
      </div>
    </div>

    <div id="sp-pane-quality" class="tab-pane" data-active="false">
      <div>
        <div class="sec-title">HYBRID GLOBAL ILLUMINATION</div>
        <div class="seg-row">
          <button id="sp-gi-off" class="compact" type="button">Off</button>
          <button id="sp-gi-field" class="compact" type="button">Irradiance</button>
          <button id="sp-gi-probe" class="compact" type="button">Screen Probe</button>
        </div>
      </div>
      <div>
        <div class="sec-title">GI LIGHTING MODE</div>
        <div class="seg-row">
          <button id="sp-lm-sc" class="compact" type="button">Surface Cache</button>
          <button id="sp-lm-refl" class="compact" type="button">Hit-Light Refl</button>
          <button id="sp-lm-full" class="compact" type="button">Hit-Light Full</button>
        </div>
      </div>
      <div>
        <div class="sec-title">SHADOWS</div>
        <div class="seg-row">
          <button id="sp-shadow-off" class="compact" type="button">Off</button>
          <button id="sp-shadow-csm" class="compact" type="button">CSM</button>
          <button id="sp-shadow-vsm" class="compact" type="button">VSM</button>
        </div>
      </div>
      <div>
        <div class="sec-title">TEMPORAL UPSCALING</div>
        <div class="seg-row">
          <button id="sp-upscale-50" class="compact" type="button">50%</button>
          <button id="sp-upscale-75" class="compact" type="button">75%</button>
          <button id="sp-upscale-100" class="compact" type="button">100%</button>
        </div>
      </div>
      <div>
        <div class="sec-title">PIPELINE &amp; REFLECTIONS</div>
        <div class="seg-row">
          <button id="sp-path-deferred" class="compact" type="button">Deferred</button>
          <button id="sp-path-forward" class="compact" type="button">Forward</button>
          <button id="sp-refl" class="compact" type="button">Refl ON</button>
        </div>
      </div>
    </div>

    <div id="sp-pane-debug" class="tab-pane" data-active="false">
      <div>
        <div class="sec-title">DEBUG VIEW (V)</div>
        <div class="inline-row">
          <button id="sp-debug-prev" class="compact" type="button">&lt;</button>
          <div id="sp-debug-name" class="view-readout">lit</div>
          <button id="sp-debug-next" class="compact" type="button">&gt;</button>
          <button id="sp-debug-reset" class="compact" type="button">Lit</button>
        </div>
      </div>
      <div>
        <div class="sec-title">GI TUNING</div>
        <div class="grid-2">
          <button id="sp-indirect" class="compact" type="button">GI Bounce: 1.0x</button>
          <button id="sp-far-field" class="compact" type="button">Far Field: ON</button>
          <button id="sp-sc-budget" class="compact" type="button">Cache: 300/f</button>
          <button id="sp-reset" class="compact" type="button">Reset Camera</button>
        </div>
      </div>
      <div>
        <div class="sec-title">CAPTURE</div>
        <div class="grid-2">
          <button id="sp-capture-case" class="compact" type="button">Screenshot (F9)</button>
          <button id="sp-rhi-capture" class="compact" type="button">RHI Tape (F12)</button>
        </div>
      </div>
      <div class="info-box">
        <p id="sponza-hud-traversal">Tracing: preparing...</p>
        <p id="sponza-hud-pose">Cam --</p>
        <p class="hint">WASD Move · Q/E Up/Down · RMB Look · Shift Fast · Tab Controls</p>
      </div>
    </div>
  </div>
</div>
<div id="sponza-hud-fps"${loadingAttr}>-- FPS</div>
<div id="sponza-hud-status"${loadingAttr}>ForgeAX Sponza · Preparing...</div>
</body></html>`;
}

const BUTTON_COMMANDS = [
  ['sp-preset-classic', 'preset-classic'],
  ['sp-preset-water', 'preset-water'],
  ['sp-preset-showcase', 'preset-showcase'],
  ['sp-preset-dynamic', 'preset-dynamic'],
  ['sp-cam-cycle', 'cycle-camera-view'],
  ['sp-fullscreen', 'toggle-fullscreen'],
  ['sp-r1-water', 'toggle-r1-water'],
  ['sp-r1-glass', 'toggle-r1-glass'],
  ['sp-r1-clearcoat', 'toggle-r1-clearcoat'],
  ['sp-r1-fog', 'toggle-r1-fog'],
  ['sp-r1-ies', 'toggle-r1-ies-light'],
  ['sp-orbs', 'cycle-orbs'],
  ['sp-sun-noon', 'sun-preset-noon'],
  ['sp-sun-golden', 'sun-preset-golden'],
  ['sp-sun-sunset', 'sun-preset-sunset'],
  ['sp-sun-night', 'sun-preset-night'],
  ['sp-sun-cycle', 'toggle-sun-cycle'],
  ['sp-exp-auto', 'toggle-exposure'],
  ['sp-exp-down', 'exposure-down'],
  ['sp-exp-up', 'exposure-up'],
  ['sp-cam-courtyard', 'cam-courtyard'],
  ['sp-cam-pool', 'cam-pool'],
  ['sp-cam-caustics', 'cam-caustics'],
  ['sp-cam-waterline', 'cam-waterline'],
  ['sp-orbit', 'toggle-orbit'],
  ['sp-gi-off', 'off'],
  ['sp-gi-field', 'irradiance-field'],
  ['sp-gi-probe', 'screen-probe'],
  ['sp-lm-sc', 'lighting-surface-cache'],
  ['sp-lm-refl', 'lighting-hit-refl'],
  ['sp-lm-full', 'lighting-hit-full'],
  ['sp-shadow-off', 'shadow-off'],
  ['sp-shadow-csm', 'shadow-csm'],
  ['sp-shadow-vsm', 'shadow-vsm'],
  ['sp-upscale-50', 'upscale-50'],
  ['sp-upscale-75', 'upscale-75'],
  ['sp-upscale-100', 'upscale-100'],
  ['sp-path-deferred', 'path-deferred'],
  ['sp-path-forward', 'path-forward'],
  ['sp-refl', 'toggle-reflections'],
  ['sp-debug-prev', 'cycle-debug-view-prev'],
  ['sp-debug-next', 'cycle-debug-view'],
  ['sp-debug-reset', 'reset-debug-view'],
  ['sp-indirect', 'cycle-indirect-intensity'],
  ['sp-far-field', 'toggle-far-field'],
  ['sp-sc-budget', 'toggle-sc-budget'],
  ['sp-reset', 'reset-camera'],
  ['sp-capture-case', 'capture-case'],
  ['sp-rhi-capture', 'capture-rhi-frame'],
];

const TAB_IDS = ['scene', 'quality', 'debug'];

function setPressed(el, pressed, label) {
  if (!el) return;
  el.setAttribute('aria-pressed', String(pressed));
  if (label !== undefined && el.textContent !== label) {
    el.textContent = label;
  }
}

function lightingModeLabel(mode) {
  if (mode === 'hit-lighting') return 'Hit-Light Full';
  if (mode === 'hit-lighting-for-reflections') return 'Hit-Light Refl';
  return 'Surface Cache';
}

function resolveShadowMode(state) {
  if (state.shadowMode) return state.shadowMode;
  return state.lightShadows === false ? 'off' : 'csm';
}

function formatTraversalReadout(state) {
  const rp = (state.renderPath ?? 'deferred') === 'deferred' ? 'Deferred' : 'Forward';
  const sh = resolveShadowMode(state).toUpperCase();
  if (state.mode === 'off') {
    return `GI Off · ${rp} · Shadows ${sh} · Exp ${state.exposureState}`;
  }
  const hwrtTag = state.rayQuerySupported ? 'HWRT' : 'No HWRT';
  const lm = lightingModeLabel(state.lightingMode ?? 'surface-cache');
  return `${hwrtTag} · ${state.mode} · ${lm} · ${rp} · ${sh}`;
}

function formatStatusBarReadout(state) {
  const rp = (state.renderPath ?? 'deferred') === 'deferred' ? 'Deferred' : 'Forward';
  const gi =
    state.mode === 'off'
      ? 'GI Off'
      : state.mode === 'irradiance-field'
        ? 'Irradiance'
        : 'Screen Probe';
  const sh = resolveShadowMode(state).toUpperCase();
  const viewTag = state.debugView && state.debugView !== 'lit' ? ` · View: ${state.debugView}` : '';
  const rhiTag = state.rhiCaptureStatus ? ` · ${state.rhiCaptureStatus}` : '';
  return `${rp} · ${gi} · ${sh} · Upscale ${state.upscalePercent}% · ${state.width}x${state.height}${viewTag}${rhiTag}`;
}

function syncSceneControls(byId, state) {
  const preset = inferActiveScenePreset(state);
  setPressed(byId('sp-preset-classic'), preset === 'classic');
  setPressed(byId('sp-preset-water'), preset === 'water');
  setPressed(byId('sp-preset-showcase'), preset === 'showcase');
  setPressed(byId('sp-preset-dynamic'), preset === 'dynamic');

  setPressed(byId('sp-r1-water'), state.r1Water === true);
  setPressed(byId('sp-r1-glass'), state.r1Glass === true);
  setPressed(byId('sp-r1-clearcoat'), state.r1Clearcoat === true);
  setPressed(byId('sp-r1-fog'), state.r1Fog === true);
  setPressed(byId('sp-r1-ies'), state.r1IesLight === true);

  const orbMode = state.orbMode ?? 'off';
  const orbLabel = orbMode === 'moving' ? 'Orbs: Moving' : orbMode === 'paused' ? 'Orbs: Paused' : 'Orbs: OFF';
  setPressed(byId('sp-orbs'), orbMode !== 'off', orbLabel);

  const sunLabel = state.sunLabel ?? 'Noon';
  const sunCycle = state.sunCycle === true;
  setPressed(byId('sp-sun-noon'), !sunCycle && sunLabel === 'Noon');
  setPressed(byId('sp-sun-golden'), !sunCycle && sunLabel === 'Golden');
  setPressed(byId('sp-sun-sunset'), !sunCycle && sunLabel === 'Sunset');
  setPressed(byId('sp-sun-night'), !sunCycle && (sunLabel === 'Midnight' || sunLabel === 'Night'));
  setPressed(byId('sp-sun-cycle'), sunCycle);

  const evSign = state.exposureEv >= 0 ? '+' : '';
  setPressed(byId('sp-exp-auto'), state.automaticExposure, state.automaticExposure ? 'Auto EV' : 'Manual EV');
  const evEl = byId('sp-exp-readout');
  if (evEl) evEl.textContent = `${evSign}${state.exposureEv.toFixed(1)} EV`;

  const camId = state.cameraViewId ?? 'courtyard';
  const camLabel =
    camId === 'pool'
      ? 'Pool'
      : camId === 'caustics'
        ? 'Caustics'
        : camId === 'waterline'
          ? 'Reflect'
          : 'Courtyard';
  setPressed(byId('sp-cam-cycle'), false, `View: ${camLabel}`);
  setPressed(byId('sp-cam-courtyard'), camId === 'courtyard');
  setPressed(byId('sp-cam-pool'), camId === 'pool');
  setPressed(byId('sp-cam-caustics'), camId === 'caustics');
  setPressed(byId('sp-cam-waterline'), camId === 'waterline');
  setPressed(byId('sp-orbit'), state.autoOrbit === true);
}

function syncQualityAndDebugControls(byId, state) {
  setPressed(byId('sp-gi-off'), state.mode === 'off');
  setPressed(byId('sp-gi-field'), state.mode === 'irradiance-field');
  setPressed(byId('sp-gi-probe'), state.mode === 'screen-probe');

  const lm = state.lightingMode ?? 'surface-cache';
  setPressed(byId('sp-lm-sc'), lm === 'surface-cache');
  setPressed(byId('sp-lm-refl'), lm === 'hit-lighting-for-reflections');
  setPressed(byId('sp-lm-full'), lm === 'hit-lighting');

  const sh = resolveShadowMode(state);
  setPressed(byId('sp-shadow-off'), sh === 'off');
  setPressed(byId('sp-shadow-csm'), sh === 'csm');
  setPressed(byId('sp-shadow-vsm'), sh === 'vsm');

  setPressed(byId('sp-upscale-50'), state.upscalePercent <= 55);
  setPressed(byId('sp-upscale-75'), state.upscalePercent > 55 && state.upscalePercent < 90);
  setPressed(byId('sp-upscale-100'), state.upscalePercent >= 90);

  const rp = state.renderPath ?? 'deferred';
  setPressed(byId('sp-path-deferred'), rp === 'deferred');
  setPressed(byId('sp-path-forward'), rp === 'forward');
  setPressed(byId('sp-refl'), state.reflections === true, state.reflections ? 'Refl ON' : 'Refl OFF');

  const activeView = state.debugView ?? 'lit';
  const debugNameEl = byId('sp-debug-name');
  if (debugNameEl) debugNameEl.textContent = activeView;
  setPressed(byId('sp-debug-reset'), activeView === 'lit');

  const ind = Number.isFinite(state.indirectIntensity) ? state.indirectIntensity : 1.0;
  setPressed(byId('sp-indirect'), Math.abs(ind - 1.0) > 0.01, `GI Bounce: ${ind.toFixed(1)}x`);
  const ffOn = state.farFieldEnabled !== false;
  setPressed(byId('sp-far-field'), ffOn, `Far Field: ${ffOn ? 'ON' : 'OFF'}`);
  const scBudget = state.scMaxCaptures ?? 300;
  setPressed(byId('sp-sc-budget'), scBudget < 100, `Cache: ${scBudget}/f`);
  setPressed(
    byId('sp-rhi-capture'),
    state.rhiCaptureBusy === true,
    state.rhiCaptureBusy === true ? 'Capturing...' : 'RHI Tape (F12)',
  );
  setPressed(byId('sp-fullscreen'), state.fullscreen === true, state.fullscreen ? 'Exit' : 'Full');
}

export async function createSponzaHud({ facts, enqueue, font, wasm, onError, startup = false }) {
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
  let activeTab = 'scene';
  let dirty = true;

  function applyExpanded(expanded) {
    expandedState = expanded;
    panel?.setAttribute('data-collapsed', String(!expanded));
    togglePanel?.setAttribute('aria-expanded', String(expanded));
    if (togglePanel) togglePanel.textContent = expanded ? 'Controls ^' : 'Controls v';
    dirty = true;
  }

  function applyActiveTab(tab) {
    if (!TAB_IDS.includes(tab)) return;
    activeTab = tab;
    for (const id of TAB_IDS) {
      setPressed(byId(`sp-tab-${id}`), id === tab);
      byId(`sp-pane-${id}`)?.setAttribute('data-active', String(id === tab));
    }
    dirty = true;
  }

  togglePanel?.addEventListener('click', () => applyExpanded(!expandedState));
  for (const id of TAB_IDS) {
    byId(`sp-tab-${id}`)?.addEventListener('click', () => applyActiveTab(id));
  }
  for (const [id, cmd] of BUTTON_COMMANDS) {
    byId(id)?.addEventListener('click', () => {
      dirty = true;
      enqueue(cmd, 'button');
    });
  }

  function syncTelemetryReadouts(state) {
    if (traversalEl) traversalEl.textContent = formatTraversalReadout(state);
    if (poseEl) poseEl.textContent = state.poseText;
    if (fpsEl) {
      fpsEl.textContent = `${state.fps.toFixed(1)} FPS · ${Math.round(state.maxGapMs)} ms`;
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
    setExpanded: applyExpanded,
    toggleExpanded() {
      applyExpanded(!expandedState);
    },
    setActiveTab: applyActiveTab,
    getActiveTab() {
      return activeTab;
    },
    showToast(message, durationMs = 3500) {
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
      const shKey = resolveShadowMode(state);
      const featKey = `${state.lightingMode ?? 'surface-cache'}|${state.renderPath ?? 'deferred'}|${state.orbMode ?? 'off'}|${shKey}|${(state.indirectIntensity ?? 1).toFixed(1)}|${state.scMaxCaptures ?? 300}|${state.farFieldEnabled !== false}|${state.r1Water === true}|${state.r1Glass === true}|${state.r1Clearcoat === true}|${state.r1Fog === true}|${state.r1IesLight === true}|${state.cameraViewId ?? 'courtyard'}`;
      const controlKey = `${state.mode}|${featKey}|${state.debugView ?? 'lit'}|${sunKey}|${state.rhiCaptureBusy === true}|${state.rhiCaptureStatus ?? ''}|${state.reflections}|${state.automaticExposure}|${state.exposureEv.toFixed(1)}|${state.fullscreen}|${state.autoOrbit}|${state.upscalePercent}|${state.width}x${state.height}|${expandedState}|${activeTab}`;
      const controlChanged = controlKey !== lastControlKey;
      const telemetryKey = `${state.fps.toFixed(1)}|${Math.round(state.maxGapMs)}|${expandedState && activeTab === 'debug' ? `${state.exposureState}|${state.poseText}` : ''}`;
      const telemetryDue =
        telemetryKey !== lastTelemetryKey && nowMs - lastTelemetryMs >= TELEMETRY_INTERVAL_MS;
      if (!controlChanged && !telemetryDue) return;

      if (controlChanged) {
        lastControlKey = controlKey;
        syncSceneControls(byId, state);
        syncQualityAndDebugControls(byId, state);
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
