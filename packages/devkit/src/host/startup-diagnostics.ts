/**
 * Compact environment, version, and GPU/driver diagnostics for host fatal screens.
 *
 * Emits a 3-line header (`App`, `Env`, `GPU`) above the failure cause so mobile
 * screenshots immediately identify game/engine versions, OS/device, browser/WebView
 * or native runtime, render backend, and GPU/driver. Raw `navigator.userAgent` is
 * kept off-screen and appended only when copying diagnostics.
 */

import type { HostVersions } from './versions.js';

export interface StartupDiagnosticsAdapterInfo {
  readonly vendor?: string;
  readonly architecture?: string;
  readonly device?: string;
  readonly description?: string;
  readonly isFallbackAdapter?: boolean | null;
}

export interface StartupDiagnosticsEnvironment {
  readonly os?: string;
  readonly device?: string;
  readonly arch?: string;
  readonly runtime?: string;
  readonly backend?: string;
  readonly gpu?: string;
  readonly driver?: string;
  readonly userAgent?: string;
}

export interface ParsedUserAgentEnvironment {
  readonly os?: string;
  readonly device?: string;
  readonly runtime?: string;
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

function parseContainerTag(ua: string): string {
  const tags: readonly (readonly [RegExp, string])[] = [
    [/MicroMessenger\/([\d.]+)/i, 'WeChat'],
    [/\bQQ\/([\d.]+)/i, 'QQ'],
    [/ArkWeb\/([\d.]+)/i, 'ArkWeb'],
    [/HuaweiBrowser\/([\d.]+)/i, 'HuaweiBrowser'],
    [/\bTBS\/([\d.]+)/i, 'TBS'],
    [/\bXWEB\/([\d.]+)/i, 'XWEB'],
  ];
  for (const [pattern, label] of tags) {
    const match = pattern.exec(ua);
    if (match?.[1]) return `${label} ${match[1]}`;
  }
  return '';
}

function parseAndroidModel(text: string): string {
  const modelMatch = /Android\s+[\d.]+;\s*([^;)]+?)(?:\s+Build\/|[;)])/i.exec(text);
  const candidate = cleanText(modelMatch?.[1]);
  if (
    !candidate ||
    candidate === 'K' ||
    /^(?:Mobile|wv|Linux|U|zh[-_][a-z]{2}|en[-_][a-z]{2})$/i.test(candidate)
  ) {
    return '';
  }
  return candidate;
}

function parseWindowsVersion(nt: string): string {
  if (nt === '10.0') return 'Windows 10/11';
  if (nt === '6.3') return 'Windows 8.1';
  if (nt === '6.1') return 'Windows 7';
  return `Windows ${nt}`;
}

function parseOsAndDevice(
  text: string,
  maxTouchPoints: number,
): {
  readonly os: string;
  readonly device: string;
  readonly isAndroid: boolean;
  readonly isIos: boolean;
} {
  const harmony = /(?:HarmonyOS|OpenHarmony)\s+([\d.]+)/i.exec(text);
  if (harmony?.[1]) {
    return {
      os: `${harmony[0].split(/\s+/)[0]} ${harmony[1]}`,
      device: '',
      isAndroid: false,
      isIos: false,
    };
  }
  const iosMatch = /(iPhone|iPad|iPod)[^)]*OS\s+([\d_]+)/i.exec(text);
  if (iosMatch?.[1] && iosMatch[2]) {
    const ver = iosMatch[2].replaceAll('_', '.');
    const major = Number.parseInt(ver.split('.')[0] ?? '', 10);
    const device = iosMatch[1];
    const os = device === 'iPad' && major >= 13 ? `iPadOS ${ver}` : `iOS ${ver}`;
    return { os, device, isAndroid: false, isIos: true };
  }
  const androidMatch = /Android\s+([\d.]+)/i.exec(text);
  if (androidMatch?.[1]) {
    return {
      os: `Android ${androidMatch[1]}`,
      device: parseAndroidModel(text),
      isAndroid: true,
      isIos: false,
    };
  }
  const macMatch = /Mac OS X\s+([\d_]+)/i.exec(text);
  if (macMatch?.[1]) {
    if (maxTouchPoints > 1) return { os: 'iPadOS', device: 'iPad', isAndroid: false, isIos: true };
    return {
      os: `macOS ${macMatch[1].replaceAll('_', '.')}`,
      device: '',
      isAndroid: false,
      isIos: false,
    };
  }
  const winMatch = /Windows NT\s+([\d.]+)/i.exec(text);
  if (winMatch?.[1]) {
    return { os: parseWindowsVersion(winMatch[1]), device: '', isAndroid: false, isIos: false };
  }
  const crosMatch = /CrOS\s+\S+\s+([\d.]+)/i.exec(text);
  if (crosMatch?.[1]) {
    return { os: `ChromeOS ${crosMatch[1]}`, device: '', isAndroid: false, isIos: false };
  }
  const isIosDesktopUa = /Macintosh/i.test(text) && maxTouchPoints > 1;
  return {
    os: /Linux/i.test(text) ? 'Linux' : '',
    device: '',
    isAndroid: false,
    isIos: isIosDesktopUa,
  };
}

function parseAndroidWebViewRuntime(
  chromeVer: string,
  webkitVer: string,
  container: string,
): string {
  const base = chromeVer
    ? `Android WebView ${chromeVer}`
    : webkitVer
      ? `Android WebView (WebKit ${webkitVer})`
      : 'Android WebView';
  return container ? `${base} (${container})` : base;
}

function parseIosRuntime(text: string, webkitVer: string, container: string): string {
  const crios = /CriOS\/([\d.]+)/i.exec(text)?.[1];
  if (crios) return `Chrome iOS ${crios}`;
  const edgios = /EdgiOS\/([\d.]+)/i.exec(text)?.[1];
  if (edgios) return `Edge iOS ${edgios}`;
  const fxios = /FxiOS\/([\d.]+)/i.exec(text)?.[1];
  if (fxios) return `Firefox iOS ${fxios}`;
  const safariVer = /Version\/([\d.]+)/i.exec(text)?.[1];
  if (!/\bSafari\/([\d.]+)/i.test(text)) {
    const base = webkitVer ? `iOS WKWebView (WebKit ${webkitVer})` : 'iOS WKWebView';
    return container ? `${base} (${container})` : base;
  }
  const name = safariVer ? `Safari ${safariVer}` : 'Safari';
  return webkitVer ? `${name} (WebKit ${webkitVer})` : name;
}

function parseDesktopRuntime(
  text: string,
  chromeVer: string,
  webkitVer: string,
  container: string,
): string {
  const edge = /EdgA?\/([\d.]+)/i.exec(text)?.[1];
  if (edge) return `Edge ${edge}`;
  const opera = /OPR\/([\d.]+)/i.exec(text)?.[1];
  if (opera) return `Opera ${opera}`;
  if (chromeVer) return container ? `Chrome ${chromeVer} (${container})` : `Chrome ${chromeVer}`;
  const firefox = /Firefox\/([\d.]+)/i.exec(text)?.[1];
  if (firefox) return `Firefox ${firefox}`;
  const safariVer = /Version\/([\d.]+)/i.exec(text)?.[1];
  if (safariVer && /\bSafari\//i.test(text)) {
    return webkitVer ? `Safari ${safariVer} (WebKit ${webkitVer})` : `Safari ${safariVer}`;
  }
  if (container) return container;
  return webkitVer ? `WebKit ${webkitVer}` : '';
}

/** Parse OS, device, and browser/WebView runtime from a User-Agent string. */
export function parseUserAgentEnvironment(
  ua: string,
  maxTouchPoints = 0,
): ParsedUserAgentEnvironment {
  const text = cleanText(ua);
  if (!text) return {};

  const { os, device, isAndroid, isIos } = parseOsAndDevice(text, maxTouchPoints);
  const container = parseContainerTag(text);
  const chromeVer = /Chrome\/([\d.]+)/i.exec(text)?.[1] ?? '';
  const webkitVer = /AppleWebKit\/([\d.]+)/i.exec(text)?.[1] ?? '';
  const isAndroidWebView =
    isAndroid &&
    (/;\s*wv\)/i.test(text) ||
      (/Version\/[\d.]+/i.test(text) && Boolean(chromeVer)) ||
      /ArkWeb\/|TBS\/|XWEB\//i.test(text));

  let runtime = '';
  if (isAndroidWebView) {
    runtime = parseAndroidWebViewRuntime(chromeVer, webkitVer, container);
  } else if (isIos) {
    runtime = parseIosRuntime(text, webkitVer, container);
  } else {
    runtime = parseDesktopRuntime(text, chromeVer, webkitVer, container);
  }

  return {
    ...(os ? { os } : {}),
    ...(device ? { device } : {}),
    ...(runtime ? { runtime } : {}),
  };
}

/** Format a compact 1-to-3 line diagnostics header suitable for mobile screenshots. */
export function formatDiagnosticsHeader(
  versions: Partial<HostVersions> | undefined,
  env: StartupDiagnosticsEnvironment | undefined,
): string {
  const lines: string[] = [];
  const game = cleanText(versions?.game);
  const engine = cleanText(versions?.engine);
  const appParts = [game ? `game ${game}` : '', engine ? `engine ${engine}` : ''].filter(Boolean);
  if (appParts.length > 0) lines.push(`App: ${appParts.join(' | ')}`);

  const os = cleanText(env?.os);
  const device = cleanText(env?.device);
  const arch = cleanText(env?.arch);
  const runtime = cleanText(env?.runtime);
  const osDevice = [os, device].filter(Boolean).join(' · ');
  const hostSide = [osDevice, arch && !osDevice.includes(arch) ? arch : '']
    .filter(Boolean)
    .join(' ');
  const envParts = [hostSide, runtime].filter(Boolean);
  if (envParts.length > 0) lines.push(`Env: ${envParts.join(' | ')}`);

  const backend = cleanText(env?.backend);
  const gpu = cleanText(env?.gpu);
  const driver = cleanText(env?.driver);
  const gpuParts = [backend, gpu, driver && !gpu.includes(driver) ? driver : ''].filter(Boolean);
  if (gpuParts.length > 0) lines.push(`GPU: ${gpuParts.join(' | ')}`);

  return lines.join('\n');
}

/**
 * Self-contained classic JS expression embedded in `hostStartupScript`.
 * Runs lazily on fatal screen display; zero work on healthy startup.
 */
export function startupDiagnosticsCollectorSource(versions?: HostVersions): string {
  const verLiteral = JSON.stringify(
    versions === undefined ? null : { game: versions.game, engine: versions.engine },
  ).replaceAll('<', '\\u003c');
  return `(() => {
    const versions = ${verLiteral};
    const clean = (v) => typeof v === 'string' ? v.trim().replace(/\\s+/g, ' ') : '';
    const trimZero = (v) => { const p = v.split('.'); while (p.length > 1 && p[p.length - 1] === '0') p.pop(); return p.join('.'); };
    const formatBackend = (k) => k === 'webgpu' ? 'WebGPU' : k === 'wgpu-webgl2' ? 'WebGL2' : k === 'wgpu-native' ? 'Native' : clean(k);
    const parseContainer = (ua) => {
      const list = [[/MicroMessenger\\/([\\d.]+)/i, 'WeChat'], [/\\bQQ\\/([\\d.]+)/i, 'QQ'], [/ArkWeb\\/([\\d.]+)/i, 'ArkWeb'], [/HuaweiBrowser\\/([\\d.]+)/i, 'HuaweiBrowser'], [/\\bTBS\\/([\\d.]+)/i, 'TBS'], [/\\bXWEB\\/([\\d.]+)/i, 'XWEB']];
      for (const [re, name] of list) { const m = re.exec(ua); if (m?.[1]) return name + ' ' + m[1]; }
      return '';
    };
    const parseUa = (ua, touchPoints) => {
      const text = clean(ua); if (!text) return {};
      let os = '', device = '', runtime = '';
      const harmony = /(?:HarmonyOS|OpenHarmony)\\s+([\\d.]+)/i.exec(text);
      const ios = /(iPhone|iPad|iPod)[^)]*OS\\s+([\\d_]+)/i.exec(text);
      const android = /Android\\s+([\\d.]+)/i.exec(text);
      const mac = /Mac OS X\\s+([\\d_]+)/i.exec(text);
      const win = /Windows NT\\s+([\\d.]+)/i.exec(text);
      const cros = /CrOS\\s+\\S+\\s+([\\d.]+)/i.exec(text);
      if (harmony?.[1]) os = harmony[0].split(/\\s+/)[0] + ' ' + harmony[1];
      else if (ios?.[1] && ios[2]) { const v = ios[2].replaceAll('_', '.'), maj = Number.parseInt(v.split('.')[0] || '', 10); device = ios[1]; os = device === 'iPad' && Number.isFinite(maj) && maj >= 13 ? 'iPadOS ' + v : 'iOS ' + v; }
      else if (android?.[1]) {
        os = 'Android ' + android[1];
        const mm = /Android\\s+[\\d.]+;\\s*([^;)]+?)(?:\\s+Build\\/|[;)])/i.exec(text), cand = clean(mm?.[1]);
        if (cand && cand !== 'K' && !/^(?:Mobile|wv|Linux|U|zh[-_][a-z]{2}|en[-_][a-z]{2})$/i.test(cand)) device = cand;
      } else if (mac?.[1]) { if (touchPoints > 1) { os = 'iPadOS'; device = 'iPad'; } else os = 'macOS ' + mac[1].replaceAll('_', '.'); }
      else if (win?.[1]) os = win[1] === '10.0' ? 'Windows 10/11' : win[1] === '6.3' ? 'Windows 8.1' : win[1] === '6.1' ? 'Windows 7' : 'Windows ' + win[1];
      else if (cros?.[1]) os = 'ChromeOS ' + cros[1];
      else if (/Linux/i.test(text)) os = 'Linux';
      const container = parseContainer(text), chrome = /Chrome\\/([\\d.]+)/i.exec(text)?.[1] || '', webkit = /AppleWebKit\\/([\\d.]+)/i.exec(text)?.[1] || '';
      const isAndroidWv = Boolean(android) && (/;\\s*wv\\)/i.test(text) || (/Version\\/[\\d.]+/i.test(text) && Boolean(chrome)) || /ArkWeb\\/|TBS\\/|XWEB\\//i.test(text));
      const isIos = Boolean(ios) || (/Macintosh/i.test(text) && touchPoints > 1);
      if (isAndroidWv) { const base = chrome ? 'Android WebView ' + chrome : webkit ? 'Android WebView (WebKit ' + webkit + ')' : 'Android WebView'; runtime = container ? base + ' (' + container + ')' : base; }
      else if (isIos) {
        const crios = /CriOS\\/([\\d.]+)/i.exec(text)?.[1], edgios = /EdgiOS\\/([\\d.]+)/i.exec(text)?.[1], fxios = /FxiOS\\/([\\d.]+)/i.exec(text)?.[1], saf = /Version\\/([\\d.]+)/i.exec(text)?.[1], hasSaf = /\\bSafari\\/[\\d.]+/i.test(text);
        if (crios) runtime = 'Chrome iOS ' + crios; else if (edgios) runtime = 'Edge iOS ' + edgios; else if (fxios) runtime = 'Firefox iOS ' + fxios;
        else if (!hasSaf) { const base = webkit ? 'iOS WKWebView (WebKit ' + webkit + ')' : 'iOS WKWebView'; runtime = container ? base + ' (' + container + ')' : base; }
        else runtime = (saf ? 'Safari ' + saf : 'Safari') + (webkit ? ' (WebKit ' + webkit + ')' : '');
      } else {
        const edge = /EdgA?\\/([\\d.]+)/i.exec(text)?.[1], opera = /OPR\\/([\\d.]+)/i.exec(text)?.[1], ff = /Firefox\\/([\\d.]+)/i.exec(text)?.[1], saf = /Version\\/([\\d.]+)/i.exec(text)?.[1];
        if (edge) runtime = 'Edge ' + edge; else if (opera) runtime = 'Opera ' + opera;
        else if (chrome) runtime = container ? 'Chrome ' + chrome + ' (' + container + ')' : 'Chrome ' + chrome;
        else if (ff) runtime = 'Firefox ' + ff;
        else if (saf && /\\bSafari\\//i.test(text)) runtime = webkit ? 'Safari ' + saf + ' (WebKit ' + webkit + ')' : 'Safari ' + saf;
        else if (container) runtime = container; else if (webkit) runtime = 'WebKit ' + webkit;
      }
      return { os, device, runtime };
    };
    const parseAngleRenderer = (renderer, vendor, glVersion) => {
      const r = clean(renderer), v = clean(vendor), ver = clean(glVersion);
      if (!r) return { gpu: '', driver: '' };
      let gpu = r, driver = '';
      const angle = /^ANGLE\\s*\\(([^,]+),\\s*([^,]+),\\s*([^)]+)\\)$/i.exec(r);
      if (angle) {
        const mid = clean(angle[2])
          .replace(/^ANGLE\\s+(?:Metal|Vulkan|D3D11|OpenGL)\\s+Renderer:\\s*/i, '')
          .replace(/\\s+Direct3D(?:11|9Ex?)\\s+vs_[\\d_]+\\s+ps_[\\d_]+$/i, '')
          .replace(/\\s*\\(0x[0-9a-fA-F]+\\)$/i, '');
        const tail = clean(angle[3]);
        gpu = mid || clean(angle[1]);
        if (tail && !/^Unspecified Version$/i.test(tail)) driver = /^(?:D3D11|D3D9|Metal|Vulkan|OpenGL)$/i.test(tail) ? 'ANGLE ' + tail : tail;
        else { const api = /ANGLE\\s+(Metal|Vulkan|D3D11|OpenGL)\\s+Renderer/i.exec(angle[2])?.[1]; if (api) driver = 'ANGLE ' + api; }
      } else {
        const vHead = v.split(/\\s+/)[0]?.toLowerCase() || '';
        if (v && (!vHead || !r.toLowerCase().includes(vHead)) && !/^Google Inc\\./i.test(v)) gpu = v + ' ' + r;
        const esVer = /OpenGL ES\\s+[\\d.]+\\s+(.+?)\\)?$/i.exec(ver)?.[1];
        if (esVer && !/^Chromium$/i.test(esVer.trim())) driver = esVer.trim();
      }
      return { gpu, driver };
    };
    const probeWebGl = () => {
      if (host !== undefined || typeof document?.createElement !== 'function') return {};
      if (typeof globalThis.WebGL2RenderingContext !== 'function' && typeof globalThis.WebGLRenderingContext !== 'function' && /jsdom/i.test(clean(globalThis.navigator?.userAgent || document?.defaultView?.navigator?.userAgent))) return {};
      try {
        const c = document.createElement('canvas');
        if (typeof c?.getContext !== 'function') return {};
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        if (!gl) return { glAvailable: false };
        try {
          const dbg = gl.getExtension?.('WEBGL_debug_renderer_info');
          const renderer = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
          const vendor = dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
          const glVersion = gl.getParameter(gl.VERSION);
          const parsed = parseAngleRenderer(renderer, vendor, glVersion);
          return { glAvailable: true, gpu: parsed.gpu, driver: parsed.driver };
        } finally { try { gl.getExtension?.('WEBGL_lose_context')?.loseContext?.(); } catch {} }
      } catch { return {}; }
    };
    const formatAdapter = (info) => {
      if (!info || typeof info !== 'object') return '';
      const desc = clean(info.description), dev = clean(info.device), vendor = clean(info.vendor), arch = clean(info.architecture);
      const primary = desc || dev || [vendor, arch].filter(Boolean).join(' ');
      if (!primary) return '';
      const suffix = [];
      if (arch && !primary.toLowerCase().includes(arch.toLowerCase())) suffix.push(arch);
      if (info.isFallbackAdapter === true) suffix.push('fallback');
      return suffix.length > 0 ? primary + ' (' + suffix.join(', ') + ')' : primary;
    };
    let runtimeBackend = '', runtimeAdapter = null, cachedEnv = null;
    const setSessionInfo = (backendKind, adapterInfo) => {
      if (typeof backendKind === 'string' && backendKind) runtimeBackend = formatBackend(backendKind);
      if (adapterInfo && typeof adapterInfo === 'object') runtimeAdapter = adapterInfo;
    };
    const readHostEnv = () => {
      if (host === undefined) return undefined;
      try { const raw = typeof host.environment === 'function' ? host.environment() : host.environment; return raw && typeof raw === 'object' ? raw : undefined; } catch { return undefined; }
    };
    const collectSync = () => {
      const hostEnv = readHostEnv();
      if (hostEnv !== undefined) {
        const backend = clean(hostEnv.backend) || runtimeBackend;
        const gpu = clean(hostEnv.gpu) || formatAdapter(runtimeAdapter);
        cachedEnv = { os: clean(hostEnv.os), device: clean(hostEnv.device), arch: clean(hostEnv.arch), runtime: clean(hostEnv.runtime), backend, gpu, driver: clean(hostEnv.driver), userAgent: clean(hostEnv.userAgent) };
        return cachedEnv;
      }
      const nav = typeof globalThis.navigator === 'object' && globalThis.navigator !== null ? globalThis.navigator : undefined;
      const ua = clean(nav?.userAgent);
      const parsed = parseUa(ua, typeof nav?.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0);
      const hasWebGpu = typeof nav?.gpu === 'object' && nav.gpu !== null;
      const gl = probeWebGl();
      const gpuTag = hasWebGpu ? 'gpu:on' : 'gpu:off';
      const backend = runtimeBackend ? runtimeBackend + ' (' + gpuTag + ')' : (gl.glAvailable === false ? 'no-webgl (' + gpuTag + ')' : gpuTag);
      const adapterText = formatAdapter(runtimeAdapter);
      cachedEnv = { os: parsed.os || '', device: parsed.device || '', arch: '', runtime: parsed.runtime || '', backend, gpu: adapterText || gl.gpu || '', driver: gl.driver || '', userAgent: ua };
      return cachedEnv;
    };
    const enrichAsync = (onUpdate) => {
      if (host !== undefined) return;
      const nav = typeof globalThis.navigator === 'object' && globalThis.navigator !== null ? globalThis.navigator : undefined;
      if (!nav || !cachedEnv) return;
      const tasks = [];
      if (typeof nav.userAgentData?.getHighEntropyValues === 'function') {
        tasks.push(Promise.resolve().then(() => nav.userAgentData.getHighEntropyValues(['platform', 'platformVersion', 'model', 'fullVersionList', 'architecture'])).then((hi) => {
          if (!hi || typeof hi !== 'object' || !cachedEnv) return false;
          let changed = false;
          const plat = clean(hi.platform), pv = clean(hi.platformVersion), model = clean(hi.model), arch = clean(hi.architecture);
          if (plat && pv) {
            let nextOs = '';
            if (/^Android$/i.test(plat)) nextOs = 'Android ' + trimZero(pv);
            else if (/^macOS$/i.test(plat)) nextOs = 'macOS ' + trimZero(pv);
            else if (/^Windows$/i.test(plat)) { const maj = Number.parseInt(pv.split('.')[0] || '', 10); nextOs = Number.isFinite(maj) && maj >= 13 ? 'Windows 11' : Number.isFinite(maj) && maj >= 1 ? 'Windows 10' : 'Windows'; }
            if (nextOs && nextOs !== cachedEnv.os) { cachedEnv.os = nextOs; changed = true; }
          }
          if (model && model !== cachedEnv.device) { cachedEnv.device = model; changed = true; }
          if (arch) { const normArch = /^arm$/i.test(arch) ? 'arm64' : /^x86$/i.test(arch) ? 'x64' : arch; if (normArch !== cachedEnv.arch) { cachedEnv.arch = normArch; changed = true; } }
          if (Array.isArray(hi.fullVersionList)) {
            const pick = (name) => hi.fullVersionList.find((b) => clean(b?.brand).toLowerCase() === name.toLowerCase() && clean(b?.version));
            const entry = pick('Android WebView') || pick('Microsoft Edge') || pick('Google Chrome') || pick('Chromium');
            if (entry?.version && cachedEnv.runtime) {
              const upgraded = cachedEnv.runtime.replace(/\\b\\d+\\.\\d+(?:\\.\\d+)*\\b/, clean(entry.version));
              if (upgraded !== cachedEnv.runtime) { cachedEnv.runtime = upgraded; changed = true; }
            }
          }
          return changed;
        }).catch(() => false));
      }
      if (runtimeAdapter === null && typeof nav.gpu?.requestAdapter === 'function') {
        tasks.push(Promise.race([
          Promise.resolve().then(() => nav.gpu.requestAdapter()).then(async (adapter) => {
            if (!adapter) return false;
            const info = adapter.info || (typeof adapter.requestAdapterInfo === 'function' ? await adapter.requestAdapterInfo().catch(() => undefined) : undefined);
            const text = formatAdapter(info);
            if (!text || !cachedEnv) return false;
            if (!cachedEnv.gpu) { cachedEnv.gpu = text; return true; }
            if (info?.isFallbackAdapter === true && !cachedEnv.gpu.includes('fallback')) { cachedEnv.gpu += ' (fallback)'; return true; }
            return false;
          }).catch(() => false),
          new Promise((resolve) => setStartupTimeout(() => resolve(false), 1500)),
        ]));
      }
      if (tasks.length === 0) return;
      void Promise.all(tasks).then((results) => { if (results.some(Boolean)) onUpdate(); });
    };
    const formatHeader = (env) => {
      const lines = [];
      const appParts = [versions?.game ? 'game ' + versions.game : '', versions?.engine ? 'engine ' + versions.engine : ''].filter(Boolean);
      if (appParts.length > 0) lines.push('App: ' + appParts.join(' | '));
      if (env) {
        const osDev = [env.os, env.device].filter(Boolean).join(' · ');
        const hostSide = [osDev, env.arch && !osDev.includes(env.arch) ? env.arch : ''].filter(Boolean).join(' ');
        const envParts = [hostSide, env.runtime].filter(Boolean);
        if (envParts.length > 0) lines.push('Env: ' + envParts.join(' | '));
        const gpuParts = [env.backend, env.gpu, env.driver && !env.gpu.includes(env.driver) ? env.driver : ''].filter(Boolean);
        if (gpuParts.length > 0) lines.push('GPU: ' + gpuParts.join(' | '));
      }
      return lines.join('\\n');
    };
    return {
      setSessionInfo,
      header: () => formatHeader(cachedEnv || collectSync()),
      rawUserAgent: () => cachedEnv?.userAgent || '',
      collectSync,
      enrichAsync,
    };
  })()`;
}
