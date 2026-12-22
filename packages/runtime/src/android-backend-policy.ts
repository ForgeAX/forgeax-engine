/// <reference types="@webgpu/types" />
// Android-only dual-policy browser/WebView backend admission (WebGPU/Vulkan vs
// render-wasm/WebGL2) with persistent crash watchdog and 1-frame offscreen self-test.
//
// Non-Android platforms (macOS/iOS/Windows/Linux) bypass this module immediately
// with zero adapter probes or storage access.

import type { AndroidBackendPolicy } from '@forgeax/engine-render';

import { androidGpuFamily, mobileGpuPolicy } from '@forgeax/engine-render/internal/host-data';

export type { AndroidBackendPolicy };

export type AndroidWatchdogState = 'unknown' | 'pending' | 'ok' | 'failed';

export interface AndroidBrowserHostInfo {
  readonly userAgent?: string | undefined;
  readonly platform?: string | undefined;
  readonly platformVersion?: string | undefined;
}

export interface AndroidGpuProfile {
  readonly androidMajor: number | undefined;
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
  readonly isFallbackAdapter: boolean;
}

export interface AndroidWatchdogStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type AndroidWebGpuDecision =
  | {
      readonly backend: 'webgpu';
      readonly reason: string;
      readonly needsSelftest: boolean;
    }
  | {
      readonly backend: 'wgpu-webgl2';
      readonly reason: string;
    };

export interface AndroidBrowserResolution {
  readonly backend: 'webgpu' | 'wgpu-webgl2';
  readonly reason: string;
  readonly fingerprint?: string | undefined;
}

const CONSERVATIVE_MIN_ANDROID_MAJOR = 12;
const PERMISSIVE_MIN_ANDROID_MAJOR = 10;
const WATCHDOG_STORAGE_KEY = 'forgeax.android.webgpu.probe.v1';

const SELFTEST_WGSL = /* wgsl */ `
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4<f32> {
  var p = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  return vec4<f32>(p[idx], 0.0, 1.0);
}

@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.25, 0.75, 0.50, 1.0);
}
`;

function readDefaultHostInfo(): AndroidBrowserHostInfo {
  const nav = (
    globalThis as {
      navigator?: {
        userAgent?: string;
        userAgentData?: { platform?: string };
      };
    }
  ).navigator;
  return {
    userAgent: nav?.userAgent,
    platform: nav?.userAgentData?.platform,
  };
}

/** Returns true strictly for Android browsers/WebViews; desktop and iOS always return false. */
export function isAndroidBrowserHost(
  host: AndroidBrowserHostInfo = readDefaultHostInfo(),
): boolean {
  if (typeof host.platform === 'string' && host.platform.toLowerCase() === 'android') {
    return true;
  }
  return typeof host.userAgent === 'string' && /\bandroid\b/i.test(host.userAgent);
}

/** Parses Android OS major version from User-Agent or User-Agent Client Hints. */
export function parseAndroidOsMajor(
  host: AndroidBrowserHostInfo = readDefaultHostInfo(),
): number | undefined {
  if (!isAndroidBrowserHost(host)) return undefined;
  if (typeof host.platformVersion === 'string') {
    const hintMatch = /^(\d+)/.exec(host.platformVersion.trim());
    if (hintMatch?.[1] !== undefined) {
      const parsed = Number.parseInt(hintMatch[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  if (typeof host.userAgent === 'string') {
    const uaMatch = /\bAndroid\s+(\d+)/i.exec(host.userAgent);
    if (uaMatch?.[1] !== undefined) {
      const parsed = Number.parseInt(uaMatch[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function cleanField(value: string): string {
  return value.trim().replace(/[|\r\n]/g, '_');
}

/** Stable driver fingerprint; an OS or GPU driver upgrade invalidates cached probe state. */
export function buildAndroidGpuFingerprint(profile: AndroidGpuProfile): string {
  const api = profile.androidMajor === undefined ? 'unknown' : String(profile.androidMajor);
  return `api=${api}|vendor=${cleanField(profile.vendor)}|arch=${cleanField(profile.architecture)}|device=${cleanField(profile.device)}|desc=${cleanField(profile.description)}`;
}

function extractFirstNumberAfter(haystackLower: string, needle: string): number | undefined {
  let searchFrom = 0;
  let best: number | undefined;
  while (searchFrom < haystackLower.length) {
    const idx = haystackLower.indexOf(needle, searchFrom);
    if (idx < 0) break;
    searchFrom = idx + needle.length;
    const rest = haystackLower.slice(searchFrom);
    let digits = '';
    let started = false;
    let aborted = false;
    let nextChar = '';
    for (let i = 0; i < rest.length; i++) {
      const ch = rest[i] ?? '';
      if (ch >= '0' && ch <= '9') {
        started = true;
        digits += ch;
        if (digits.length >= 4) {
          nextChar = rest[i + 1] ?? '';
          break;
        }
      } else if (started) {
        nextChar = ch;
        break;
      } else if (![' ', '-', '_', '(', ')', 't', 'm', 'g'].includes(ch)) {
        aborted = true;
        break;
      }
    }
    // Skip architecture family wildcards such as "adreno-7xx".
    if (!aborted && digits.length > 0 && nextChar !== 'x') {
      const parsed = Number.parseInt(digits, 10);
      if (Number.isFinite(parsed) && (best === undefined || parsed > best)) {
        best = parsed;
      }
    }
  }
  return best;
}

function combinedGpuText(profile: AndroidGpuProfile): string {
  return `${profile.vendor} ${profile.architecture} ${profile.device} ${profile.description}`.toLowerCase();
}

/** Explicit known-broken Android Vulkan GPU families rejected under both policies. */
export function isKnownBrokenAndroidGpu(profile: AndroidGpuProfile): boolean {
  if (profile.isFallbackAdapter) return true;
  const text = combinedGpuText(profile);
  if (
    text.includes('swiftshader') ||
    text.includes('llvmpipe') ||
    text.includes('lavapipe') ||
    text.includes('software') ||
    text.includes('subzero')
  ) {
    return true;
  }
  if (text.includes('powervr') || text.includes('imagination')) {
    return true;
  }
  if (text.includes('mali-t')) {
    return true;
  }
  const adreno = extractFirstNumberAfter(text, 'adreno');
  if (
    adreno !== undefined &&
    ((adreno >= 500 && adreno < 600) || mobileGpuPolicy(`Adreno ${adreno}`).avoidVulkan)
  ) {
    return true;
  }
  return false;
}

/** Conservative known-good Android GPU tier required by `WebGLRenderer` (`conservative`). */
export function isConservativeAndroidGpu(profile: AndroidGpuProfile): boolean {
  if (isKnownBrokenAndroidGpu(profile)) return false;
  const text = combinedGpuText(profile);
  const adreno = extractFirstNumberAfter(text, 'adreno');
  if (adreno !== undefined) {
    return adreno >= 640;
  }
  if (
    text.includes('immortalis') ||
    text.includes('mali-g1-ultra') ||
    text.includes('mali-g1-premium') ||
    text.includes('mali-g1-pro')
  ) {
    return true;
  }
  if (text.includes('mali-g')) {
    const mali = extractFirstNumberAfter(text, 'mali-g');
    if (mali !== undefined) {
      return mali === 77 || mali === 78 || mali >= 710;
    }
  }
  const xclipse = extractFirstNumberAfter(text, 'xclipse');
  if (xclipse !== undefined) {
    return xclipse >= 920;
  }
  return false;
}

/** Pure, deterministic Android browser/WebView backend policy evaluator. */
export function evaluateAndroidWebGpuPolicy(
  policy: AndroidBackendPolicy,
  profile: AndroidGpuProfile,
  watchdog: AndroidWatchdogState,
): AndroidWebGpuDecision {
  if (watchdog === 'pending') {
    return { backend: 'wgpu-webgl2', reason: 'watchdog-previous-crash' };
  }
  if (watchdog === 'failed') {
    return { backend: 'wgpu-webgl2', reason: 'watchdog-previous-failure' };
  }
  if (isKnownBrokenAndroidGpu(profile)) {
    return { backend: 'wgpu-webgl2', reason: 'gpu-known-broken-vulkan' };
  }

  const needsSelftest = watchdog !== 'ok';

  if (policy === 'conservative') {
    if (
      profile.androidMajor === undefined ||
      profile.androidMajor < CONSERVATIVE_MIN_ANDROID_MAJOR
    ) {
      return { backend: 'wgpu-webgl2', reason: 'conservative-android-version-below-12' };
    }
    if (!isConservativeAndroidGpu(profile)) {
      return { backend: 'wgpu-webgl2', reason: 'conservative-gpu-not-in-known-good-tier' };
    }
    return {
      backend: 'webgpu',
      reason: 'conservative-all-checks-passed',
      needsSelftest,
    };
  }

  if (profile.androidMajor !== undefined && profile.androidMajor < PERMISSIVE_MIN_ANDROID_MAJOR) {
    return { backend: 'wgpu-webgl2', reason: 'permissive-android-version-below-10' };
  }
  return {
    backend: 'webgpu',
    reason: 'permissive-default-webgpu',
    needsSelftest,
  };
}

function defaultStorage(): AndroidWatchdogStorage | undefined {
  try {
    const ls = (globalThis as { localStorage?: AndroidWatchdogStorage }).localStorage;
    if (ls !== undefined && typeof ls.getItem === 'function' && typeof ls.setItem === 'function') {
      return ls;
    }
  } catch {
    // Sandboxed iframes or privacy modes may throw on localStorage access.
  }
  return undefined;
}

export function readAndroidWatchdogState(
  fingerprint: string,
  storage: AndroidWatchdogStorage | undefined = defaultStorage(),
): AndroidWatchdogState {
  if (storage === undefined) return 'unknown';
  try {
    const raw = storage.getItem(WATCHDOG_STORAGE_KEY);
    if (raw === null) return 'unknown';
    const sep = raw.indexOf('|');
    if (sep <= 0) return 'unknown';
    const status = raw.slice(0, sep);
    const recorded = raw.slice(sep + 1);
    if (recorded !== fingerprint) return 'unknown';
    if (status === 'pending' || status === 'ok' || status === 'failed') {
      return status;
    }
  } catch {
    // Ignore storage read errors.
  }
  return 'unknown';
}

export function writeAndroidWatchdogState(
  fingerprint: string,
  state: AndroidWatchdogState,
  storage: AndroidWatchdogStorage | undefined = defaultStorage(),
): void {
  if (storage === undefined) return;
  try {
    storage.setItem(WATCHDOG_STORAGE_KEY, `${state}|${fingerprint}`);
  } catch {
    // Ignore storage write errors (quota / private mode).
  }
}

interface ProbeAdapterLike {
  readonly isFallbackAdapter?: boolean;
  readonly info?: {
    readonly vendor?: string;
    readonly architecture?: string;
    readonly device?: string;
    readonly description?: string;
  };
  requestAdapterInfo?: () => Promise<{
    readonly vendor?: string;
    readonly architecture?: string;
    readonly device?: string;
    readonly description?: string;
  }>;
  requestDevice?: () => Promise<GPUDevice>;
}

/** Runs a minimal 16x16 offscreen WebGPU render+readback self-test on a temporary device. */
export async function runWebGpuOneFrameSelftest(adapter: ProbeAdapterLike): Promise<boolean> {
  if (typeof adapter.requestDevice !== 'function') return false;
  let device: GPUDevice | undefined;
  try {
    device = await adapter.requestDevice();
    if (device === undefined || device === null) return false;
    const dim = 16;
    const bytesPerRow = 256;
    const shader = device.createShaderModule({ code: SELFTEST_WGSL });
    const pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: shader, entryPoint: 'vs_main' },
      fragment: {
        module: shader,
        entryPoint: 'fs_main',
        targets: [{ format: 'rgba8unorm' }],
      },
      primitive: { topology: 'triangle-list' },
    });
    const texture = device.createTexture({
      size: { width: dim, height: dim, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const readback = device.createBuffer({
      size: bytesPerRow * dim,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: texture.createView(),
          loadOp: 'clear',
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.draw(3);
    pass.end();
    encoder.copyTextureToBuffer(
      { texture },
      { buffer: readback, bytesPerRow, rowsPerImage: dim },
      { width: dim, height: dim, depthOrArrayLayers: 1 },
    );
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8Array(readback.getMappedRange());
    const center = 8 * bytesPerRow + 8 * 4;
    const r = bytes[center] ?? 0;
    const g = bytes[center + 1] ?? 0;
    const b = bytes[center + 2] ?? 0;
    const a = bytes[center + 3] ?? 0;
    readback.unmap();
    readback.destroy();
    texture.destroy();
    const close = (actual: number, expected: number): boolean => Math.abs(actual - expected) <= 8;
    return close(r, 64) && close(g, 191) && close(b, 128) && close(a, 255);
  } catch {
    return false;
  } finally {
    try {
      device?.destroy();
    } catch {
      // Ignore cleanup errors on broken drivers.
    }
  }
}

export interface ResolveAndroidBrowserBackendOptions {
  readonly policy?: AndroidBackendPolicy | undefined;
  readonly host?: AndroidBrowserHostInfo | undefined;
  readonly gpu?: { requestAdapter: () => Promise<ProbeAdapterLike | null> } | null | undefined;
  readonly storage?: AndroidWatchdogStorage | undefined;
  readonly runSelftest?: ((adapter: ProbeAdapterLike) => Promise<boolean>) | undefined;
}

async function probeAndroidWebGpuAdapter(
  options: ResolveAndroidBrowserBackendOptions,
): Promise<
  | { readonly ok: true; readonly adapter: ProbeAdapterLike }
  | { readonly ok: false; readonly reason: string }
> {
  const gpu =
    options.gpu !== undefined
      ? options.gpu
      : (
          globalThis as {
            navigator?: { gpu?: { requestAdapter: () => Promise<ProbeAdapterLike | null> } };
          }
        ).navigator?.gpu;
  if (gpu === undefined || gpu === null || typeof gpu.requestAdapter !== 'function') {
    return { ok: false, reason: 'webgpu-unavailable' };
  }
  try {
    const adapter = await gpu.requestAdapter();
    if (adapter === null || adapter === undefined) {
      return { ok: false, reason: 'webgpu-adapter-null' };
    }
    return { ok: true, adapter };
  } catch {
    return { ok: false, reason: 'webgpu-adapter-threw' };
  }
}

async function readAndroidGpuProfile(
  host: AndroidBrowserHostInfo,
  adapter: ProbeAdapterLike,
): Promise<AndroidGpuProfile> {
  let info = adapter.info;
  if (info === undefined && typeof adapter.requestAdapterInfo === 'function') {
    try {
      info = await adapter.requestAdapterInfo();
    } catch {
      info = undefined;
    }
  }
  return {
    androidMajor: parseAndroidOsMajor(host),
    vendor: info?.vendor ?? '',
    architecture: info?.architecture ?? '',
    device: info?.device ?? '',
    description: info?.description ?? '',
    isFallbackAdapter: adapter.isFallbackAdapter === true,
  };
}

/**
 * Resolves WebGPU vs render-wasm/WebGL2 for Android browsers/WebViews.
 * On non-Android platforms, returns `'webgpu'` immediately with zero GPU calls.
 */
export async function resolveAndroidBrowserBackend(
  options: ResolveAndroidBrowserBackendOptions = {},
): Promise<AndroidBrowserResolution> {
  const host = options.host ?? readDefaultHostInfo();
  if (!isAndroidBrowserHost(host)) {
    return { backend: 'webgpu', reason: 'non-android' };
  }

  // Select before requesting an adapter, including in a split render worker.
  // WebGPU metadata alone can mask the affected series as adreno-6xx.
  if (mobileGpuPolicy(androidGpuFamily()).avoidVulkan) {
    return { backend: 'wgpu-webgl2', reason: 'gpu-known-broken-vulkan' };
  }

  const probe = await probeAndroidWebGpuAdapter(options);
  if (!probe.ok) {
    return { backend: 'wgpu-webgl2', reason: probe.reason };
  }

  const profile = await readAndroidGpuProfile(host, probe.adapter);
  const fingerprint = buildAndroidGpuFingerprint(profile);
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const watchdog = readAndroidWatchdogState(fingerprint, storage);
  const decision = evaluateAndroidWebGpuPolicy(options.policy ?? 'permissive', profile, watchdog);

  if (decision.backend === 'wgpu-webgl2') {
    return { backend: 'wgpu-webgl2', reason: decision.reason, fingerprint };
  }

  if (decision.needsSelftest) {
    writeAndroidWatchdogState(fingerprint, 'pending', storage);
    const selftest = options.runSelftest ?? runWebGpuOneFrameSelftest;
    const passed = await selftest(probe.adapter);
    if (!passed) {
      writeAndroidWatchdogState(fingerprint, 'failed', storage);
      return { backend: 'wgpu-webgl2', reason: 'selftest-failed', fingerprint };
    }
    writeAndroidWatchdogState(fingerprint, 'ok', storage);
  }

  return { backend: 'webgpu', reason: decision.reason, fingerprint };
}
