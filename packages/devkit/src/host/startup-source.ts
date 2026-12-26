/** Shared author markup and one startup lifecycle, emitted statically for each host. */

import {
  DEFAULT_LOAD_PROGRESS_LABELS,
  type LoadProgressLabelInput,
  type LoadProgressLabels,
  resolveLoadProgressLabels,
} from '@forgeax/engine-types';
import { createStartupCacheIdentity } from './startup-cache-http.js';
import {
  type StartupCacheIdentity,
  startupCacheSource,
  startupEntrySource,
} from './startup-cache-source.js';
import { renderStartupCover, STARTUP_COVER_STYLES } from './startup-cover.js';
import { startupDiagnosticsCollectorSource } from './startup-diagnostics.js';
import type { StartupUiOptions, StartupUiTemplate } from './startup-ui.js';
import type { HostVersions } from './versions.js';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Script-safe JSON literal for an inline classic script. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

export const STARTUP_PROGRESS_IMPORTS =
  'addLoadWork, beginLoadSession, beginLoadWork, describeLoadProgress, endLoadSession, ENGINE_STARTUP_PHASES, resolveLoadProgressLabels, subscribeLoadProgress';

/** The Player and Web host observe the same work counters until the first ready frame. */
export function startupProgressSource(input?: LoadProgressLabelInput): string {
  return `const startupProgress = startupCover?.progress === undefined ? undefined : (() => {
  beginLoadSession('startup', ENGINE_STARTUP_PHASES, { startedAt: 0 });
  addLoadWork('engine-code', { total: 1, done: 1 });
  const labels = resolveLoadProgressLabels(${scriptJson(input ?? null)} ?? undefined);
  const unsubscribe = subscribeLoadProgress(snapshot => startupCover.progress(describeLoadProgress(snapshot, labels)));
  let finishFrame, stopped = false;
  const dispose = () => {
    if (stopped) return;
    stopped = true;
    unsubscribe();
    finishFrame?.();
    endLoadSession('startup');
  };
  startupCover.onEntered?.(dispose);
  return { firstFrame() { if (!stopped) finishFrame ??= beginLoadWork('first-frame'); }, dispose };
})();
`;
}

function startupMarkup(
  id: string,
  role: string,
  template: StartupUiOptions['loading'],
  fallback: string,
): string {
  if (template === 'none') return '';
  if (template === undefined || template === 'default') return fallback;
  return `<div id="${id}" class="forgeax-startup-custom" role="${role}"${role === 'alert' ? ' style="display:none"' : ''}>${template.html}</div>`;
}

/**
 * Whole UI document, before any game program is loaded. The cover first shows
 * the engine-code phase, which is the work in progress at first paint.
 */
export function hostStartupDocument(
  title: string,
  input: LoadProgressLabels = DEFAULT_LOAD_PROGRESS_LABELS,
  versions?: HostVersions,
  ui: StartupUiOptions = {},
  head = '',
): string {
  const labels = resolveLoadProgressLabels(input);
  const defaultCover = ui.loading === undefined || ui.loading === 'default';
  const styles = [ui.loading, ui.failure]
    .filter((template): template is StartupUiTemplate => typeof template === 'object')
    .map((template) => template.css ?? '')
    .join('\n');
  const customRoots = [
    typeof ui.loading === 'object' ? '#forgeax-loading' : '',
    typeof ui.failure === 'object' ? '#forgeax-fatal' : '',
  ]
    .filter(Boolean)
    .join(', ');
  const versionPrefix =
    versions === undefined
      ? ''
      : `${escapeHtml(labels.host.game)} ${escapeHtml(versions.game)} | ${escapeHtml(labels.host.engine)} ${escapeHtml(versions.engine)} | `;
  return `<!doctype html>
<html lang="${escapeHtml(labels.lang)}">
  <head>
    <meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" /><link rel="icon" href="data:," /><title>${escapeHtml(title)}</title>
    <style>html,body,#app-shell,#app{width:100%;height:100%;margin:0;overflow:hidden}body{background:transparent}#app{display:block}#app-shell{position:relative;isolation:isolate}#game-ui{position:absolute;inset:0;overflow:hidden;pointer-events:none}#forgeax-status{display:none;position:absolute;left:4px;bottom:4px;max-width:calc(100% - 8px);z-index:2147483645;color:#fff;opacity:.5;font:400 10px/14px system-ui,sans-serif;pointer-events:none;user-select:none}#forgeax-fps-history{position:absolute;left:clamp(12px,3vw,32px);top:clamp(12px,3vh,24px);width:276px;max-width:calc(100% - 24px);height:auto;z-index:2147483645;pointer-events:none;background:#101e23eb;border:1px solid #e9d4a869;border-radius:9px}${defaultCover ? STARTUP_COVER_STYLES : ''}#forgeax-loading-reload,#forgeax-fatal-copy,#forgeax-fatal-reload{border:1px solid rgb(230 235 245 / 35%);border-radius:5px;padding:7px 14px;background:transparent;color:inherit;cursor:pointer;font:inherit}#forgeax-fatal{position:absolute;inset:0;z-index:2147483647;display:none;place-items:center;overflow:auto;padding:24px;box-sizing:border-box;background:#0b0d10;color:#e6e6e6;font:15px/1.6 system-ui,sans-serif;text-align:center}#forgeax-fatal-content{display:grid;gap:12px;width:min(680px,100%);text-align:left}#forgeax-fatal-message{margin:0;font-size:18px}#forgeax-fatal-diagnostics-header{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}#forgeax-fatal-diagnostics-title{margin:0;font-size:15px;font-weight:600}#forgeax-fatal-copy-status{min-height:1.5em;margin:0;color:rgb(230 235 245 / 68%);font-size:12px}#forgeax-fatal-copy-status:empty{display:none}#forgeax-fatal-details{min-width:0;max-height:45vh;margin:0;padding:12px;border:1px solid rgb(230 235 245 / 16%);border-radius:5px;background:rgb(0 0 0 / 24%);font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow:auto;overflow-wrap:anywhere;white-space:pre-wrap}</style>
<style>${ui.loading === 'none' ? '#app-shell{background:#000}' : ''}${customRoots === '' ? '' : `${customRoots}{display:grid;padding:0;background:#000;color:#e6e6e6;font:15px/1.6 system-ui,sans-serif;text-align:initial}`}${styles.replaceAll('<', '\\3c ')}</style>
${head === '' ? '' : `${head}\n`}  </head>
  <body>
    <div id="app-shell"><canvas id="app"></canvas><div id="game-ui"></div><div id="forgeax-status">${versionPrefix}<span id="forgeax-backend"></span><span id="forgeax-fps" aria-label="${escapeHtml(labels.host.completedFramesPerSecond)}">Render FPS --</span> <span id="forgeax-frame-gap"></span></div>
${startupMarkup('forgeax-loading', 'status', ui.loading, defaultCover ? renderStartupCover(title, labels) : '')}
${startupMarkup('forgeax-fatal', 'alert', ui.failure, `<div id="forgeax-fatal" role="alert"><div id="forgeax-fatal-content"><p id="forgeax-fatal-message">${escapeHtml(labels.host.startupFailed)}</p><section id="forgeax-fatal-diagnostics" aria-labelledby="forgeax-fatal-diagnostics-title"><div id="forgeax-fatal-diagnostics-header"><h2 id="forgeax-fatal-diagnostics-title">${escapeHtml(labels.host.diagnostics)}</h2><button id="forgeax-fatal-copy" type="button">${escapeHtml(labels.host.copyDiagnostics)}</button></div><p id="forgeax-fatal-copy-status" aria-live="polite"></p><pre id="forgeax-fatal-details" tabindex="0"></pre></section><button id="forgeax-fatal-reload" type="button">${escapeHtml(labels.reload)}</button></div></div>\n`)}
    </div><noscript>${escapeHtml(labels.host.javascriptRequired)}</noscript>
  </body>
</html>
`;
}

export function browserStartupDocument(
  title: string,
  startupScreen = true,
  labels: LoadProgressLabels = DEFAULT_LOAD_PROGRESS_LABELS,
  versions?: HostVersions,
  head = '',
  projectId = title,
  revision?: string,
  startupUi?: StartupUiOptions,
  entry = './main.ts',
): string {
  const identity =
    versions === undefined
      ? undefined
      : createStartupCacheIdentity({
          ...versions,
          project: projectId,
          ...(revision === undefined ? {} : { revision }),
        });
  return hostStartupDocument(title, labels, versions, startupUi, head).replace(
    '  </body>',
    `    <script>${hostStartupScript(startupScreen, 'undefined', labels, identity, startupUi, versions)}</script>
    <script type="module">
      ${startupEntrySource(identity, entry)}
    </script>
  </body>`,
  );
}

export function nativeStartupDocument(
  title: string,
  labels?: LoadProgressLabels,
  versions?: HostVersions,
  ui?: StartupUiOptions,
): string {
  return hostStartupDocument(
    title,
    labels,
    versions,
    ui,
    '<link rel="stylesheet" href="ui-fonts/index.css">',
  );
}

function customStartupUiMountSource(ui: StartupUiOptions): string {
  return (['loading', 'failure'] as const)
    .map((kind) => {
      const template = ui[kind];
      if (typeof template !== 'object' || template.script === undefined) return '';
      const guard = kind === 'loading' ? 'gamePage && loading !== null' : 'fatal !== null';
      const rootExpr = kind === 'loading' ? 'loading' : 'fatal';
      return `if (phase !== 'destroyed' && ${guard}) {
        const root = ${rootExpr}, ownedListeners = new Set(); let retired = false, cleanup;
        uiDisposers.set('${kind}', () => { retired = true; for (const listener of ownedListeners) uiListeners.delete(listener); ownedListeners.clear(); cleanup?.(); });
        try {
          cleanup = ((screen) => {\n${template.script.replace(/<\/script/gi, '<\\/script')}\n})(Object.freeze({ kind: '${kind}', root, document, reload, copyDiagnostics, subscribe(listener) { if (retired || typeof listener !== 'function') return () => {}; ownedListeners.add(listener); uiListeners.add(listener); listener(snapshotUi()); return () => { ownedListeners.delete(listener); uiListeners.delete(listener); }; } }));
          if (typeof cleanup !== 'function') cleanup = undefined;
          if (retired) cleanup?.();
        } catch (error) { console.error('[ForgeAX startup UI mount]', error); disposeUi('${kind}'); }
      }`;
    })
    .join('\n');
}

/**
 * A JavaScript expression for static bundling, never eval/Function. Native
 * ports: document, events, surface(), now(), visible(), reload(), reducedMotion.
 */
export function hostStartupScript(
  startupScreen = true,
  hostExpression = 'undefined',
  input: LoadProgressLabels = DEFAULT_LOAD_PROGRESS_LABELS,
  cacheIdentity?: StartupCacheIdentity,
  ui: StartupUiOptions = {},
  versions?: HostVersions,
): string {
  const labels = resolveLoadProgressLabels(input);
  const resolvedVersions =
    versions ??
    (cacheIdentity === undefined
      ? undefined
      : { game: cacheIdentity.game, engine: cacheIdentity.engine });
  return `((host) => {
  const document = host?.document ?? globalThis.document, window = host?.events ?? globalThis.window, $ = (s) => document.querySelector(s);
  const findCanvas = (root) => {
    const preferred = root?.querySelector?.('canvas#app') ?? root?.querySelector?.('#app');
    if (preferred != null) return preferred;
    let fallback = root?.querySelector?.('canvas:not(#forgeax-fps-history)');
    for (const element of root?.querySelectorAll?.('*') ?? []) { const nested = findCanvas(element.shadowRoot); if (nested?.id === 'app') return nested; fallback ??= nested; }
    return fallback;
  };
  let cachedCanvas;
  const currentCanvas = () => host?.surface?.() ?? (cachedCanvas != null && cachedCanvas.isConnected !== false ? cachedCanvas : (cachedCanvas = findCanvas(document)));
  const eventCanvas = (event) => {
    if (typeof event?.composedPath === 'function') for (const node of event.composedPath()) if (node?.nodeType === 1 && node.tagName === 'CANVAS') return node;
    return event?.target;
  };
  const isElement = (node) => (host === undefined ? node instanceof HTMLElement : node?.nodeType === 1);
  const isNode = (node) => (host === undefined ? node instanceof Node : node !== null && typeof node === 'object');
  const [loading, loadingStatus, loadingSlow, loadingReload, loadingDetail, loadingProgress, loadingFill, loadingMeta, fatal, fatalMessage, fatalDetails, fatalCopy, fatalCopyStatus, fatalReload, gameUi] = ['#forgeax-loading', '#forgeax-loading-status', '#forgeax-loading-slow', '#forgeax-loading-reload', '#forgeax-loading-detail', '#forgeax-loading-progress', '#forgeax-loading-fill', '#forgeax-loading-meta', '#forgeax-fatal', '#forgeax-fatal-message', '#forgeax-fatal-details', '#forgeax-fatal-copy', '#forgeax-fatal-copy-status', '#forgeax-fatal-reload', '#game-ui'].map($);
  const labels = ${scriptJson(labels)};
  const query = typeof URLSearchParams === 'function' && typeof location === 'object' && location !== null ? new URLSearchParams(location.search) : { has: () => false, get: () => null };
  const gamePage = ${startupScreen ? 'true' : 'false'} && (!query.has('forgeaxWorkspace') || query.get('forgeaxWorkspace') === 'game') && !query.has('forgeax-tool-recipe') && !query.has('forgeax-tool-replay');
  const startupCache = ${startupCacheSource(cacheIdentity, labels.host)};
  const diagnosticsEnv = ${startupDiagnosticsCollectorSource(resolvedVersions)};
  let phase = gamePage ? 'loading' : 'disabled', slowTimer, fadeTimer, elapsedTimer, slowVisibleSince, lastView, latestSubmitted, expectedSession, inputBinding, fadeCanvasWatch, detailLayout;
  let slowRemainingMs = 60000, progressBound = false, shownPercent = 0, shownElapsed = '', shownDetail = '', shownActivity = labels.phases['engine-code'] ?? labels.loading;
  let uiMessage = '', uiDiagnostics = '', uiRecovery = 'idle', uiCopyStatus = 'idle', inputEnabled = false, sessionGeneration = 0, enteredCallbacks = [], submittedFrames = new Set();
  let failureBody = '', failureSuffix = '', fatalRuntime = false;
  const uiListeners = new Set(), uiDisposers = new Map();
  const submissionKey = (w, g, f) => JSON.stringify([w, g, f]);
  const validFrameDetail = (d, session) => d !== null && typeof d === 'object' && session !== undefined && d.worldIdentity === session && Number.isSafeInteger(d.frameId) && d.frameId >= 0 && Number.isSafeInteger(d.deviceGeneration) && d.deviceGeneration >= 0;
  const snapshotUi = () => Object.freeze({ phase, progress: Object.freeze({ percent: shownPercent, activity: shownActivity, detail: shownDetail, elapsed: shownElapsed }), slow: slowRemainingMs <= 0, message: uiMessage, diagnostics: uiDiagnostics, recovery: uiRecovery, copyStatus: uiCopyStatus });
  const notifyUi = () => { const state = snapshotUi(); for (const listener of uiListeners) { try { listener(state); } catch (e) { console.error('[ForgeAX startup UI]', e); } } };
  const disposeUi = (kind) => { const dispose = uiDisposers.get(kind); uiDisposers.delete(kind); try { dispose?.(); } catch (e) { console.error('[ForgeAX startup UI cleanup]', e); } };
  const reducedMotion = host?.reducedMotion ?? (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const fadeDurationMs = reducedMotion ? 0 : 150;
  const setStartupTimeout = typeof setTimeout === 'function' ? setTimeout : () => undefined;
  const clearStartupTimeout = (t) => { if (t !== undefined && typeof clearTimeout === 'function') clearTimeout(t); };
  const clockNow = () => host !== undefined ? host.now() : typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
  const isForeground = () => host?.visible?.() ?? (typeof document !== 'object' || document === null || document.visibilityState !== 'hidden');
  const startedAt = host === undefined ? 0 : clockNow();
  const setText = (node, text) => { if (node !== null && isElement(node) && node.textContent !== text) node.textContent = text; };
  const setDisplay = (node, display) => { if (node !== null && isElement(node)) { const custom = (node === loading && ${typeof ui.loading === 'object'}) || (node === fatal && ${typeof ui.failure === 'object'}); node.style.display = display === 'grid' && custom ? '' : display; } };
  const setAttr = (node, name, value) => { if (node !== null && isElement(node) && typeof node.setAttribute === 'function') node.setAttribute(name, value); };
  const reload = () => { if (phase === 'destroyed') return; destroy(false); if (host !== undefined) host.reload(); else if (typeof location?.reload === 'function') location.reload(); };
  const copyDiagnostics = async () => {
    if (phase === 'destroyed') return false;
    const rawUa = diagnosticsEnv.rawUserAgent();
    const text = [uiMessage, uiDiagnostics, rawUa ? 'UA: ' + rawUa : ''].map((v) => v?.trim()).filter((v) => v && v.length > 0).join('\\n\\n');
    let copied = false;
    try { const clipboard = host?.clipboard ?? globalThis.navigator?.clipboard; if (typeof clipboard?.writeText === 'function') { await clipboard.writeText(text); copied = true; } } catch {}
    if (!copied) { try { const textarea = document.createElement?.('textarea'), parent = document.body ?? document.documentElement; if (textarea !== undefined && parent != null) { textarea.value = text; textarea.setAttribute('readonly', ''); textarea.style.position = 'fixed'; textarea.style.left = '-10000px'; parent.appendChild(textarea); try { textarea.focus?.(); textarea.select(); copied = document.execCommand?.('copy') === true; } finally { textarea.remove?.(); } } } catch { copied = false; } }
    uiCopyStatus = copied ? 'copied' : 'failed'; setText(fatalCopyStatus, copied ? labels.host.diagnosticsCopied : labels.host.diagnosticsCopyFailed); notifyUi();
    return copied;
  };
  const onCopyDiagnostics = () => { void copyDiagnostics(); };
  const isStartupControlTarget = (target) => isNode(target) && [loading, fatal].some((node) => node != null && (node === target || (typeof node.contains === 'function' && node.contains(target))));
  const onStartupInputCapture = (event) => { if (inputEnabled || isStartupControlTarget(event?.target)) return; if (event?.key !== 'Tab') event?.preventDefault?.(); event?.stopImmediatePropagation?.(); event?.stopPropagation?.(); };
  const onStartupControlKey = (event) => { if (!inputEnabled) event?.stopPropagation?.(); };
  const startupInputKinds = ['keydown', 'keyup', 'pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'mousedown', 'mouseup', 'mousemove', 'wheel', 'click'];
  const toggleInputCapture = (active) => { const fn = active ? window.addEventListener : window.removeEventListener; if ((active && !gamePage) || typeof fn !== 'function') return; for (const kind of startupInputKinds) fn.call(window, kind, onStartupInputCapture, { capture: true }); };
  const toggleButton = (node, onClick, active) => { if (node === null || (active && !isElement(node))) return; const method = active ? 'addEventListener' : 'removeEventListener'; if (typeof node[method] !== 'function') return; node[method]('click', onClick); node[method]('keydown', onStartupControlKey); node[method]('keyup', onStartupControlKey); };
  const toggleUiKeys = (active) => { const method = active ? 'addEventListener' : 'removeEventListener'; for (const root of [loading, fatal]) { root?.[method]?.('keydown', onStartupControlKey); root?.[method]?.('keyup', onStartupControlKey); } };
  const setInputEnabled = (enabled) => { inputEnabled = enabled; if (gamePage && isElement(gameUi)) gameUi.inert = !enabled; if (gamePage && typeof document.documentElement?.setAttribute === 'function') document.documentElement.setAttribute('data-forgeax-input', enabled ? 'open' : 'closed'); try { inputBinding?.(enabled); } catch {} };
  const bindInput = (callback) => { if (typeof callback !== 'function') return () => {}; try { inputBinding?.(false); } catch {} inputBinding = callback; setInputEnabled(inputEnabled); return () => { if (inputBinding === callback) { inputBinding = undefined; try { callback(false); } catch {} } }; };
  const stopFadeCanvasWatch = () => { fadeCanvasWatch?.disconnect(); fadeCanvasWatch = undefined; };
  const watchFadeCanvas = (fadeCanvas) => { const parent = fadeCanvas?.parentNode, Observer = document.defaultView?.MutationObserver; if (typeof Observer !== 'function' || parent == null) return; fadeCanvasWatch = new Observer(() => { if (phase === 'fading' && currentCanvas() !== fadeCanvas) prepare(); }); fadeCanvasWatch.observe(parent, { childList: true }); };
  const clearStartupWork = () => { stopFadeCanvasWatch(); clearStartupTimeout(slowTimer); clearStartupTimeout(fadeTimer); clearStartupTimeout(elapsedTimer); slowTimer = fadeTimer = elapsedTimer = slowVisibleSince = undefined; submittedFrames = new Set(); };
  const scriptBytes = () => { if (typeof globalThis.performance?.getEntriesByType !== 'function') return 0; let bytes = 0; for (const e of globalThis.performance.getEntriesByType('resource')) if (e.initiatorType === 'script' || /\\.m?js(\\?|$)/.test(e.name)) bytes += e.transferSize || e.encodedBodySize || 0; return bytes; };
  const showDetail = () => {
    if (loadingDetail === null || !isElement(loadingDetail)) return;
    setAttr(loadingDetail, 'title', shownDetail);
    const layout = [shownDetail, loadingDetail.parentElement?.clientWidth, loadingStatus?.scrollWidth, loadingMeta?.scrollWidth].join('|');
    if (layout === detailLayout) return;
    detailLayout = layout; setText(loadingDetail, shownDetail);
    if (!(loadingDetail.clientWidth > 0) || loadingDetail.scrollWidth <= loadingDetail.clientWidth) return;
    const chars = Array.from(shownDetail); let low = 0, high = chars.length;
    while (low < high) { const mid = Math.ceil((low + high) / 2); setText(loadingDetail, chars.slice(0, mid).join('') + '…'); if (loadingDetail.scrollWidth <= loadingDetail.clientWidth) low = mid; else high = mid - 1; }
    setText(loadingDetail, chars.slice(0, low).join('') + '…');
  };
  const showMeta = () => { setText(loadingMeta, shownPercent + '%' + (shownElapsed === '' ? '' : ' · ' + shownElapsed)); showDetail(); notifyUi(); };
  const showPercent = (percent) => { shownPercent = Math.max(shownPercent, percent); showMeta(); if (loadingFill !== null && isElement(loadingFill)) loadingFill.style.width = shownPercent + '%'; setAttr(loadingProgress, 'aria-valuenow', String(shownPercent)); };
  const tickElapsed = () => { elapsedTimer = undefined; if (!gamePage || (phase !== 'loading' && phase !== 'preparing')) return; shownElapsed = String(labels.elapsed).replace('{seconds}', String(Math.max(0, Math.floor((clockNow() - startedAt) / 1000)))); showMeta(); if (!progressBound) { const bytes = scriptBytes(); if (bytes > 0) { shownDetail = (bytes / 1048576).toFixed(1) + ' MB'; showDetail(); notifyUi(); } } elapsedTimer = setStartupTimeout(tickElapsed, 500); };
  const progress = (view) => { if (!gamePage || (phase !== 'loading' && phase !== 'preparing') || view === null || typeof view !== 'object') return; progressBound = true; lastView = view; shownActivity = typeof view.activity === 'string' ? view.activity : labels.loading; shownDetail = typeof view.detail === 'string' ? view.detail : ''; setText(loadingStatus, shownActivity); if (Number.isFinite(view.percent)) showPercent(Math.max(0, Math.min(100, Math.floor(view.percent)))); else { showDetail(); notifyUi(); } };
  const onEntered = (cb) => { if (typeof cb === 'function') enteredCallbacks.push(cb); };
  const runEntered = () => { const cbs = enteredCallbacks; enteredCallbacks = []; for (const cb of cbs) { try { cb(); } catch {} } };
  const frameRate = (() => {
    const node = $('#forgeax-fps'), gap = $('#forgeax-frame-gap'), backendNode = $('#forgeax-backend'), status = $('#forgeax-status');
    const formatBackend = (kind) => kind === 'webgpu' ? 'WebGPU | ' : kind === 'wgpu-webgl2' ? 'WebGL2 | ' : kind === 'wgpu-native' ? 'Native | ' : '';
    let closed = !gamePage || node?.id !== 'forgeax-fps';
    const graph = !closed && query.get('forgeax-fps-chart') === '1' ? document.createElement('canvas') : null, ctx = graph?.getContext?.('2d');
    if (ctx && status !== null) { graph.id = 'forgeax-fps-history'; graph.width = 276; graph.height = 78; graph.hidden = true; graph.setAttribute('role', 'img'); graph.setAttribute('aria-label', 'Render FPS over the last 20 seconds'); status.after(graph); }
    const intervalMs = ctx ? 500 : 1000, historyMs = 20_000, capacity = historyMs / intervalMs + 1, rates = ctx ? new Float32Array(capacity) : undefined, times = ctx ? new Float64Array(capacity) : undefined;
    let next = 0, used = 0, session, surface, deviceGeneration = -1, lastFrame = -1, since, previousAt, count = 0, longestGap = 0, timer;
    const drawGraph = (now, fps) => {
      if (!ctx || !rates || !times) return;
      rates[next] = fps; times[next] = now; next = (next + 1) % capacity; used = Math.min(used + 1, capacity);
      const first = (next - used + capacity) % capacity; let ceiling = 60;
      for (let i = 0; i < used; i++) { const idx = (first + i) % capacity; if (now - times[idx] <= historyMs) ceiling = Math.max(ceiling, rates[idx]); }
      ceiling = Math.ceil(ceiling / 30) * 30; const left = 30, right = 266, top = 23, bottom = 67;
      ctx.clearRect(0, 0, graph.width, graph.height); ctx.font = '11px system-ui, sans-serif'; ctx.fillStyle = '#fff4de'; ctx.fillText('Render FPS · 20 s', 10, 15);
      ctx.fillStyle = '#bec9be'; ctx.strokeStyle = '#6e898055'; ctx.lineWidth = 1;
      for (let i = 0; i < 3; i++) { const y = top + (bottom - top) * i / 2; ctx.fillText(String(ceiling * (1 - i / 2)), 6, y + 3); ctx.beginPath(); ctx.moveTo(left, y + 0.5); ctx.lineTo(right, y + 0.5); ctx.stroke(); }
      ctx.strokeStyle = ctx.fillStyle = '#a9e0a9'; ctx.lineWidth = 2; ctx.beginPath(); let x = right, y = bottom;
      for (let i = 0; i < used; i++) { const idx = (first + i) % capacity, age = now - times[idx]; if (age > historyMs) continue; x = right - age * (right - left) / historyMs; y = bottom - rates[idx] * (bottom - top) / ceiling; ctx.lineTo(x, y); }
      ctx.stroke(); ctx.beginPath(); ctx.arc(x, y, 2.25, 0, Math.PI * 2); ctx.fill(); graph.hidden = false;
    };
    const reset = () => { clearStartupTimeout(timer); timer = since = previousAt = undefined; count = longestGap = next = used = 0; if (graph !== null) graph.hidden = true; setText(node, 'Render FPS --'); setText(gap, ''); setDisplay(status, 'none'); };
    const tick = () => { if (closed || !isForeground()) { reset(); return; } const now = clockNow(), elapsed = now - since; if (Number.isFinite(elapsed) && elapsed > 0) { const fps = count * 1000 / elapsed; setText(node, 'Render FPS ' + fps.toFixed(1)); setText(gap, Math.round(Math.max(longestGap, now - previousAt)) + ' ms max gap'); drawGraph(now, fps); count = longestGap = 0; since = now; } timer = setStartupTimeout(tick, intervalMs); };
    const completed = (detail) => {
      const canvas = currentCanvas();
      if (closed || (phase !== 'fading' && phase !== 'entered') || !isForeground() || !validFrameDetail(detail, session) || detail.presentation !== 'ready' || (canvas === surface && detail.deviceGeneration < deviceGeneration)) return;
      if (canvas !== surface || detail.deviceGeneration !== deviceGeneration) { reset(); surface = canvas; deviceGeneration = detail.deviceGeneration; lastFrame = -1; }
      if (detail.frameId <= lastFrame) return;
      lastFrame = detail.frameId; const now = clockNow();
      if (since === undefined) { since = now; setDisplay(status, 'block'); timer = setStartupTimeout(tick, intervalMs); } else { count += 1; longestGap = Math.max(longestGap, now - previousAt); }
      previousAt = now;
    };
    const onReceipt = (event) => { if (eventCanvas(event) === currentCanvas()) completed(event.detail); }, visibilityChanged = () => reset(), pageHidden = (event) => { if (event.persisted) reset(); else destroy(); };
    const toggle = (active) => { const method = active ? 'addEventListener' : 'removeEventListener'; if (host !== undefined) return; window[method]('forgeax:frame-completed', onReceipt, { capture: true }); window[method]('visibilitychange', visibilityChanged); window[method]('pagehide', pageHidden); };
    const destroy = () => { if (!closed) { closed = true; reset(); toggle(false); } };
    if (!closed) toggle(true);
    return { completed, visibilityChanged, destroy, bindSession(value, backendKind) { if (typeof backendKind === 'string' && backendNode !== null) setText(backendNode, formatBackend(backendKind)); if (session === value || closed) return; reset(); session = value; surface = undefined; deviceGeneration = lastFrame = -1; } };
  })();
  const accountForegroundTime = () => { if (slowVisibleSince === undefined) return; slowRemainingMs = Math.max(0, slowRemainingMs - Math.max(0, clockNow() - slowVisibleSince)); slowVisibleSince = undefined; };
  const showSlow = () => { if (!gamePage || (phase !== 'loading' && phase !== 'preparing') || !isForeground()) return; accountForegroundTime(); if (slowRemainingMs > 0) { slowVisibleSince = clockNow(); slowTimer = setStartupTimeout(showSlow, slowRemainingMs); return; } slowTimer = slowVisibleSince = undefined; setDisplay(loadingSlow, 'block'); setDisplay(loadingReload, 'inline-block'); notifyUi(); };
  const armSlowTimer = () => { if (gamePage && elapsedTimer === undefined) tickElapsed(); if (!gamePage || (phase !== 'loading' && phase !== 'preparing') || !isForeground()) return; accountForegroundTime(); clearStartupTimeout(slowTimer); if (slowRemainingMs <= 0) { showSlow(); return; } slowVisibleSince = clockNow(); slowTimer = setStartupTimeout(showSlow, slowRemainingMs); };
  const formatValue = (c) => { if (typeof c === 'string') return c; try { const e = JSON.stringify(c); if (e !== undefined) return e; } catch {} return String(c); };
  const skipDiagKeys = new Set(['evidence', 'publication', 'receipt', 'externalEvidence', 'current', 'outputs', 'outputSetDigest', 'sourceRevision', 'inputFingerprint', 'outputDigest', 'digest', 'schemaVersion', 'uid', 'cleanup']);
  const isEmptyDiag = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && typeof v.message !== 'string' && typeof v.name !== 'string' && typeof v.code !== 'string' && Object.keys(v).length === 0);
  const formatFibers = (list) => {
    const actionable = list.filter((f) => f && typeof f === 'object' && (f.state === 'failed' || (Array.isArray(f.missingServices) && f.missingServices.length > 0)));
    const picked = actionable.length > 0 ? actionable : list.filter((f) => f && typeof f === 'object' && f.state !== 'active');
    const out = [];
    for (const f of picked.slice(0, 6)) {
      const label = (typeof f.name === 'string' && f.name) || (typeof f.origin?.guid === 'string' && f.origin.guid) || 'fiber';
      const state = typeof f.state === 'string' && f.state ? ' [' + f.state + ']' : '';
      const rawProg = typeof f.origin?.program === 'string' ? f.origin.program.replace(/^project:/, '') : '';
      const missing = Array.isArray(f.missingServices) && f.missingServices.length > 0 ? ' missing=' + f.missingServices.join(',') : '';
      out.push(label + state + (rawProg ? ' (' + rawProg + ')' : '') + missing);
    }
    return out;
  };
  const appendStructuredFailure = (value, prefix, seen, lines) => {
    if (value === null || typeof value !== 'object') { if (prefix && value !== undefined && value !== '') lines.push(prefix + ': ' + formatValue(value)); return; }
    if (seen.size >= 64) { lines.push((prefix || 'cause') + ': ' + labels.host.diagnosticNodeLimit); return; }
    if (seen.has(value)) { lines.push((prefix || 'cause') + ': ' + labels.host.circularDiagnostic); return; }
    seen.add(value);
    if (Array.isArray(value)) {
      if (value.length === 0) return;
      if (/(?:^|\\.)fibers$/.test(prefix) && value.every((f) => f && typeof f === 'object' && typeof f.state === 'string')) {
        for (const row of formatFibers(value)) lines.push('fiber: ' + row);
        return;
      }
      value.forEach((n, i) => appendStructuredFailure(n, (prefix || 'cause') + '[' + i + ']', seen, lines));
      return;
    }
    const name = typeof value.name === 'string' && value.name ? value.name : undefined, code = typeof value.code === 'string' && value.code ? value.code : undefined, message = typeof value.message === 'string' && value.message ? value.message : undefined;
    if (name !== undefined || code !== undefined || message !== undefined) lines.push((prefix ? prefix + ': ' : '') + [name || 'Error', code].filter(Boolean).join(' ') + (message ? ': ' + message : ''));
    const hasFibers = Array.isArray(value.fibers) && value.fibers.length > 0;
    const sub = (key) => (prefix ? prefix + '.' : '') + key, emit = (key) => {
      if (skipDiagKeys.has(key)) return;
      if (hasFibers && ((key === 'guid' && value[key] === 'forgeax:project-root') || (key === 'reason' && value[key] === 'failed'))) return;
      const nested = value[key];
      if (isEmptyDiag(nested)) return;
      if (typeof nested === 'object') appendStructuredFailure(nested, sub(key), seen, lines);
      else lines.push(sub(key) + ': ' + formatValue(nested));
    };
    const nestedKeys = ['cause', 'detail', 'failure', 'webgpuError', 'wgpuError', 'error'], tailKeys = ['reason', 'hint', 'expected'], known = new Set(['name', 'code', 'message', ...nestedKeys, ...tailKeys]);
    for (const k of nestedKeys) emit(k);
    for (const k of Object.keys(value)) if (!known.has(k)) emit(k);
    for (const k of tailKeys) {
      if (k === 'expected' && prefix === '' && (value.cause != null || value.detail?.cause != null)) continue;
      if (k === 'reason' && prefix === 'detail' && value[k] === 'failed' && hasFibers) continue;
      if (!isEmptyDiag(value[k])) lines.push(sub(k) + ': ' + formatValue(value[k]));
    }
  };
  const compactUrl = (raw) => { if (typeof raw !== 'string' || !raw) return ''; try { const u = new URL(raw, globalThis.location?.href); return u.origin === globalThis.location?.origin ? u.pathname : u.host + u.pathname; } catch { return raw; } };
  const probeResourceFailure = (rawUrl, tagName, onReason) => {
    if (typeof fetch !== 'function' || !/^https?:/i.test(rawUrl)) return;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : undefined;
    const timer = ctrl ? setStartupTimeout(() => ctrl.abort(), 3000) : undefined;
    void Promise.resolve().then(() => fetch(rawUrl, { cache: 'no-store', ...(ctrl ? { signal: ctrl.signal } : {}) })).then((res) => {
      if (!res) return;
      if (!res.ok) { onReason('HTTP ' + res.status + (res.statusText ? ' ' + res.statusText : '')); return; }
      const ct = String(res.headers?.get?.('content-type') || '').split(';')[0].trim();
      const isJs = tagName === 'SCRIPT' || /\\.m?js(?:$|\\?)/i.test(rawUrl);
      const isCss = tagName === 'LINK' && /\\.css(?:$|\\?)/i.test(rawUrl);
      if (isJs && ct && !/javascript|ecmascript/i.test(ct)) { onReason('unexpected MIME ' + ct + ' (expected JavaScript)'); return; }
      if (isCss && ct && !/css/i.test(ct)) { onReason('unexpected MIME ' + ct + ' (expected CSS)'); return; }
      onReason('HTTP ' + res.status + (isJs ? ' (script parse/execution or CORS/SRI blocked)' : ' (resource blocked or invalid)'));
    }, (err) => {
      if (globalThis.navigator?.onLine === false) onReason('network error (offline)');
      else if (err?.name === 'AbortError') onReason('request timed out');
      else onReason('network/CORS error' + (typeof err?.message === 'string' && err.message ? ' (' + err.message + ')' : ''));
    }).finally(() => { clearStartupTimeout(timer); });
  };
  const samePreviousFailure = (prev, body) => {
    if (typeof prev !== 'string' || !prev) return false;
    const stripReason = (s) => s.replace(/\\ndetail\\.reason:[^\\n]*$/, '');
    const normBody = stripReason(body);
    if (stripReason(prev) === normBody) return true;
    const nl = prev.indexOf('\\n');
    if (nl <= 0 || stripReason(prev.slice(nl + 1)) !== normBody) return false;
    const first = prev.slice(0, nl);
    const v = ${JSON.stringify(resolvedVersions)};
    return v != null && first === labels.host.game + ' ' + v.game + ' | ' + labels.host.engine + ' ' + v.engine;
  };
  const wrapperDiagCodes = new Set(['live-not-ready', 'live-startup-failed', 'app-execution-bootstrap-failed', 'plugin-fiber-failed', 'dev-server-failed', 'catalog-rebuild-failed']);
  const firstUserStackFrame = (stack) => {
    if (typeof stack !== 'string' || !stack) return undefined;
    for (const raw of stack.split(/\\r?\\n/)) {
      const line = raw.trim();
      if (!line || (!/^at\\s+/.test(line) && !/^[^\\s@]*@(?:https?:|file:|\\/)/.test(line))) continue;
      if (/execution-bootstrap\\.[cm]?[jt]s\\b|node_modules[\\\\/]|@forgeax\\/|node:internal\\//i.test(line)) continue;
      return line;
    }
    return undefined;
  };
  const extractStartupRootCauseLines = (reason) => {
    if (reason === null || typeof reason !== 'object') return [];
    const seen = new Set(), candidates = [];
    let bestFrame;
    const walk = (cur, depth) => {
      if (depth > 8 || cur === null || typeof cur !== 'object' || seen.has(cur)) return;
      seen.add(cur);
      const code = typeof cur.code === 'string' && cur.code.trim() ? cur.code.trim() : undefined;
      const message = typeof cur.message === 'string' && cur.message.trim() ? cur.message.trim() : undefined;
      const expected = typeof cur.expected === 'string' && cur.expected.trim() ? cur.expected.trim() : undefined;
      const hint = typeof cur.hint === 'string' && cur.hint.trim() ? cur.hint.trim() : undefined;
      const frame = firstUserStackFrame(cur.stack) ?? firstUserStackFrame(cur.detail?.stack);
      if (frame && (!bestFrame || depth >= bestFrame.depth)) bestFrame = { depth, frame };
      if (code || message || expected || hint || frame) candidates.push({ depth, code, message, expected, hint, frame });
      const d = cur.detail && typeof cur.detail === 'object' && !Array.isArray(cur.detail) ? cur.detail : undefined;
      for (const next of [cur.cause, d?.cause, d?.error, Array.isArray(d?.subDiagnostics) ? d.subDiagnostics[0] : undefined, d?.errorDetail, cur.errorDetail]) walk(next, depth + 1);
    };
    walk(reason, 0);
    candidates.sort((a, b) => b.depth - a.depth);
    const leaf = candidates.find((c) => !c.code || !wrapperDiagCodes.has(c.code));
    if (!leaf) return [];
    const isWrapper = typeof reason.code === 'string' && wrapperDiagCodes.has(reason.code);
    if (!isWrapper && leaf.depth <= 1) return [];
    const frame = leaf.frame ?? bestFrame?.frame;
    if (leaf.depth === 0 && !frame) return [];
    const headline = [leaf.code, leaf.message].filter(Boolean).join(': ');
    const extras = [
      leaf.expected && !headline.includes(leaf.expected) ? 'expected ' + leaf.expected : '',
      leaf.hint && !headline.includes(leaf.hint) ? 'hint: ' + leaf.hint : '',
    ].filter(Boolean).join('; ');
    const summary = headline ? (extras ? headline + '; ' + extras : headline) : extras;
    const out = [];
    if (summary) out.push('rootCause: ' + summary);
    if (frame) out.push('at: ' + frame);
    return out;
  };
  const formatStartupFailure = (reason) => { if (reason !== null && typeof reason === 'object') { const lines = []; appendStructuredFailure(reason, '', new Set(), lines); const hoisted = extractStartupRootCauseLines(reason); if (lines.length > 0) return (hoisted.length > 0 ? [...hoisted, ...lines] : lines).join('\\n'); if (hoisted.length > 0) return hoisted.join('\\n'); try { return JSON.stringify(reason) || labels.host.unknownStructuredFailure; } catch { return labels.host.unserializableStructuredFailure; } } return String(reason ?? labels.host.unknownStartupFailure); };
  const composeDiagnostics = () => { const hdr = diagnosticsEnv.header(); const body = failureBody + failureSuffix; return hdr ? hdr + '\\n' + body : body; };
  const renderFatalText = (message) => {
    const details = composeDiagnostics();
    uiMessage = message; uiDiagnostics = details;
    if (fatal !== null && fatalMessage === fatal) fatal.textContent = (fatalRuntime ? labels.host.runtimeFailureTitle : labels.host.startupFailureTitle) + '\\n' + message + '\\n' + details;
    else { setText(fatalMessage, message); setText(fatalDetails, details); }
    notifyUi();
  };
  const show = (reason, execution) => {
    const runtimeFailure = execution?.fault != null;
    if (phase === 'failed' || phase === 'destroyed' || (phase === 'entered' && !runtimeFailure)) return;
    phase = 'failed'; fatalRuntime = runtimeFailure; frameRate.destroy(); setInputEnabled(false); clearStartupWork();
    cleanupStartupListeners(); toggleUiKeys(true); toggleInputCapture(true); toggleButton(fatalReload, reload, true); toggleButton(fatalCopy, onCopyDiagnostics, true);
    diagnosticsEnv.collectSync();
    let details = formatStartupFailure(reason); const message = runtimeFailure ? labels.host.runtimeFailed : labels.host.startupFailed;
    if (/webgpu|adapter-unavailable|no usable (rendering )?backend/i.test(details)) details += '\\n' + labels.host.rendererDiagnosis;
    failureBody = details; failureSuffix = '';
    renderFatalText(message);
    console.warn?.('[ForgeAX game failure]', message, uiDiagnostics);
    diagnosticsEnv.enrichAsync(() => { if (phase === 'failed') renderFatalText(message); });
    if (startupCache === undefined) disposeUi('loading');
    setDisplay(loading, 'none'); setDisplay(fatal, 'grid'); setDisplay(fatalReload, 'inline-block'); setAttr(loading, 'aria-hidden', 'true'); setAttr(loading, 'data-fading', 'false');
    if (gamePage && fatalReload !== null && isElement(fatalReload)) fatalReload.focus?.();
    if (startupCache !== undefined) {
      void startupCache.recover(failureBody, () => { uiRecovery = 'retrying'; notifyUi(); setDisplay(fatal, 'none'); setDisplay(loading, 'grid'); setAttr(loading, 'aria-hidden', 'false'); setText(loadingStatus, labels.host.cacheRefreshing); }).then((result) => {
        if (phase === 'destroyed') return;
        if (result.status === 'reloaded' || result.status === 'disabled') { disposeUi('loading'); return; }
        setDisplay(loading, 'none'); setAttr(loading, 'aria-hidden', 'true'); setDisplay(fatal, 'grid');
        if (result.status === 'exhausted') { uiRecovery = 'exhausted'; failureSuffix = '\\n' + labels.host.cacheRetried + (result.previous ? (samePreviousFailure(result.previous, failureBody) ? '\\n' + labels.host.firstFailure + ' (same error)' : '\\n' + labels.host.firstFailure + '\\n' + result.previous) : ''); }
        else if (result.status === 'failed') { uiRecovery = 'failed'; failureSuffix = '\\n' + labels.host.cacheRecoveryFailed + ' ' + result.error; }
        renderFatalText(message); disposeUi('loading');
      });
    }
  };
  const setLoadingControls = (active) => { if (loading !== null && isElement(loading)) { loading.inert = !active; const focused = document.activeElement; if (!active && focused != null && typeof loading.contains === 'function' && loading.contains(focused)) focused.blur?.(); } toggleButton(loadingReload, reload, active); };
  const prepare = () => { if (!gamePage || (phase !== 'loading' && phase !== 'fading')) return; if (phase === 'fading') { stopFadeCanvasWatch(); clearStartupTimeout(fadeTimer); fadeTimer = undefined; setInputEnabled(false); setLoadingControls(true); setAttr(loading, 'aria-hidden', 'false'); setAttr(loading, 'data-fading', 'false'); latestSubmitted = undefined; submittedFrames = new Set(); } else if (latestSubmitted === undefined || latestSubmitted.canvas !== currentCanvas() || latestSubmitted.worldIdentity !== expectedSession) { latestSubmitted = undefined; submittedFrames = new Set(); } phase = 'preparing'; shownActivity = labels.phases['first-frame'] ?? labels.loading; notifyUi(); setText(loadingStatus, shownActivity); armSlowTimer(); };
  const enter = (event) => {
    if (host !== undefined) frameRate.completed(event);
    if (!gamePage || !validFrameDetail(event, expectedSession)) return;
    const key = submissionKey(event.worldIdentity, event.deviceGeneration, event.frameId);
    if (phase === 'loading') { submittedFrames.delete(key); return; }
    if (phase !== 'preparing') return;
    if (latestSubmitted === undefined || latestSubmitted.canvas !== currentCanvas() || event.deviceGeneration !== latestSubmitted.deviceGeneration || (latestSubmitted.worldIdentity !== undefined && event.worldIdentity !== latestSubmitted.worldIdentity) || !submittedFrames.has(key)) return;
    submittedFrames.delete(key);
    if (event.presentation !== 'ready' || phase === 'fading') return;
    phase = 'fading'; frameRate.completed(event); clearStartupWork(); setInputEnabled(true); startupCache?.complete(); runEntered();
    const fadeGeneration = sessionGeneration, fadeCanvas = latestSubmitted.canvas;
    setLoadingControls(false); showPercent(100); setAttr(loading, 'data-fading', 'true'); setAttr(loading, 'aria-hidden', 'true'); watchFadeCanvas(fadeCanvas);
    fadeTimer = setStartupTimeout(() => { if (phase !== 'fading' || fadeGeneration !== sessionGeneration) return; if (fadeCanvas !== currentCanvas()) { prepare(); return; } stopFadeCanvasWatch(); phase = 'entered'; notifyUi(); disposeUi('loading'); setDisplay(loading, 'none'); setAttr(loading, 'data-fading', 'false'); cleanupStartupListeners(); }, fadeDurationMs);
  };
  const destroy = (releaseUi = true) => { if (phase === 'destroyed') return; sessionGeneration += 1; phase = 'destroyed'; notifyUi(); disposeUi('loading'); disposeUi('failure'); uiListeners.clear(); startupCache?.retire(); frameRate.destroy(); setInputEnabled(false); if (releaseUi && gamePage && isElement(gameUi)) gameUi.inert = false; clearStartupWork(); cleanupStartupListeners(); };
  const onSubmitted = (event) => { if (phase === 'entered' || phase === 'failed' || phase === 'destroyed') return; const canvas = eventCanvas(event); if (canvas !== currentCanvas() || !validFrameDetail(event?.detail, expectedSession)) return; const d = event.detail; if (latestSubmitted !== undefined && (d.deviceGeneration !== latestSubmitted.deviceGeneration || canvas !== latestSubmitted.canvas)) { if (phase === 'fading') prepare(); else submittedFrames = new Set(); } latestSubmitted = { canvas, frameId: d.frameId, deviceGeneration: d.deviceGeneration, worldIdentity: d.worldIdentity }; submittedFrames.add(submissionKey(d.worldIdentity, d.deviceGeneration, d.frameId)); };
  const onCompleted = (event) => { if (eventCanvas(event) === currentCanvas()) enter(event?.detail); };
  const onVisibilityChange = () => { frameRate.visibilityChanged(); if (isForeground()) armSlowTimer(); else { accountForegroundTime(); clearStartupTimeout(slowTimer); slowTimer = undefined; } };
  const onPageHide = (event) => { if (event?.persisted !== true) destroy(); };
  const onError = (event) => {
    if (event?.error != null) { show(event.error); return; }
    const target = event?.target, rawSource = target != null && (typeof target.src === 'string' || typeof target.href === 'string') ? (target.src || target.href) : undefined;
    if (rawSource) {
      const displaySource = compactUrl(rawSource);
      show({ name: 'ScriptResourceError', message: event?.message || 'startup resource failed to load', detail: { source: displaySource } });
      probeResourceFailure(rawSource, typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '', (reasonText) => {
        if (phase !== 'failed' || !reasonText || failureBody.includes('detail.reason:')) return;
        failureBody += '\\ndetail.reason: ' + reasonText;
        renderFatalText(uiMessage || labels.host.startupFailed);
      });
      return;
    }
    if (typeof event?.message === 'string' && event.message) {
      const loc = typeof event.filename === 'string' && event.filename ? compactUrl(event.filename) + (event.lineno ? ':' + event.lineno + (event.colno ? ':' + event.colno : '') : '') : undefined;
      show({ name: 'ScriptError', message: event.message, ...(loc ? { detail: { at: loc } } : {}) });
      return;
    }
    show(event);
  };
  const onUnhandledRejection = (event) => show(event?.reason ?? event);
  const cleanupStartupListeners = () => { toggleUiKeys(false); if (typeof window.removeEventListener === 'function') { window.removeEventListener('forgeax:frame-submitted', onSubmitted, { capture: true }); window.removeEventListener('forgeax:frame-completed', onCompleted, { capture: true }); window.removeEventListener('visibilitychange', onVisibilityChange); window.removeEventListener('pagehide', onPageHide); window.removeEventListener('error', onError, { capture: true }); window.removeEventListener('unhandledrejection', onUnhandledRejection); } toggleInputCapture(false); toggleButton(loadingReload, reload, false); toggleButton(fatalReload, reload, false); toggleButton(fatalCopy, onCopyDiagnostics, false); };
  toggleUiKeys(true); setLoadingControls(true);
  if (gamePage) {
    window.addEventListener('forgeax:frame-submitted', onSubmitted, { capture: true }); window.addEventListener('forgeax:frame-completed', onCompleted, { capture: true });
    window.addEventListener('visibilitychange', onVisibilityChange); window.addEventListener('pagehide', onPageHide);
    toggleInputCapture(true); setInputEnabled(false); armSlowTimer();
  } else setDisplay(loading, 'none');
  window.addEventListener('error', onError, { capture: true }); window.addEventListener('unhandledrejection', onUnhandledRejection);
  const bindSession = (session, backendKind, adapterInfo) => {
    diagnosticsEnv.setSessionInfo(backendKind, adapterInfo);
    if (typeof session !== 'string' || session.length === 0) return;
    frameRate.bindSession(session, backendKind);
    if (phase === 'entered' || phase === 'failed' || phase === 'destroyed' || expectedSession === session) return;
    expectedSession = session; sessionGeneration += 1; latestSubmitted = undefined; submittedFrames = new Set();
    if (phase === 'loading' || phase === 'preparing' || phase === 'fading') {
      accountForegroundTime(); clearStartupWork(); if (phase === 'fading') setLoadingControls(true);
      phase = 'loading'; setInputEnabled(false); setDisplay(loading, 'grid'); setDisplay(fatal, 'none'); setAttr(loading, 'aria-hidden', 'false'); setAttr(loading, 'data-fading', 'false');
      if (lastView === undefined) setText(loadingStatus, labels.loading); else progress(lastView); armSlowTimer();
    }
  };
  const startup = Object.freeze({ ready: () => startupCache?.ready() ?? Promise.resolve(), prepare, enter, fail: show, destroy, bindInput, bindSession, submitted: (detail) => onSubmitted({ target: currentCanvas(), detail }), visibilityChanged: onVisibilityChange, progress, inspect: snapshotUi, onEntered });
  ${customStartupUiMountSource(ui)}
  if (host === undefined) globalThis.__forgeaxStartup = startup;
  return startup;
})(${hostExpression});
`;
}
