import {
  createPlatformLifecycle,
  type DisplayFacts,
  type Platform,
  type PlatformError,
  platformError,
} from '@forgeax/engine-platform';
import { ok, type Result } from '@forgeax/engine-types';
import {
  createWechatClock,
  type WechatCanvas,
  type WechatHost,
  type WechatWindowInfo,
} from './wasm.js';

export * from './audio.js';
export * from './network.js';
export type { WechatCanvas, WechatHost, WechatWindowInfo };

export interface WechatTextSource {
  getFileSystemManager(): {
    readFile(options: {
      readonly filePath: string;
      readonly encoding: 'utf8';
      readonly success: (result: { readonly data: string }) => void;
      readonly fail: (cause: unknown) => void;
    }): void;
  };
}

/** Native UTF-8 file reader for ShaderRegistry and other owner-defined text inputs. */
export function createWechatTextReader(
  source: WechatTextSource,
): (path: string) => Promise<string> {
  return (path) =>
    new Promise((resolve, reject) => {
      source.getFileSystemManager().readFile({
        filePath: path,
        encoding: 'utf8',
        success: ({ data }) =>
          typeof data === 'string'
            ? resolve(data)
            : reject(new TypeError('WeChat readFile did not return UTF-8 text')),
        fail: reject,
      });
    });
}

export interface WechatPlatform extends Platform {
  readonly canvas: WechatCanvas;
}

/** Call from the generated entry before creating any auxiliary canvas. */
export function createWechatPlatform(
  host: WechatHost,
  canvas?: WechatCanvas,
): Result<WechatPlatform, PlatformError> {
  const wx = host.wx;
  for (const name of [
    'createCanvas',
    'getPerformance',
    'getDeviceInfo',
    'getWindowInfo',
    'onShow',
    'offShow',
    'onHide',
    'offHide',
    'onWindowResize',
    'offWindowResize',
    'onDeviceOrientationChange',
    'offDeviceOrientationChange',
  ] as const) {
    if (typeof wx?.[name] !== 'function') {
      return platformError('platform-unavailable', { operation: `wx.${name}` });
    }
  }
  if (
    typeof host.requestAnimationFrame !== 'function' ||
    typeof host.cancelAnimationFrame !== 'function'
  ) {
    return platformError('platform-unavailable', { operation: 'frame scheduling' });
  }
  let target: WechatCanvas;
  const clockResult = createWechatClock(wx);
  if (!clockResult.ok) return clockResult;
  const clock = clockResult.value;
  try {
    target = canvas ?? wx.createCanvas();
  } catch (cause) {
    return platformError('platform-operation-failed', { operation: 'initialize', cause });
  }
  const lifetime = createPlatformLifecycle();
  let visible = true;

  function display(): Result<DisplayFacts, PlatformError> {
    if (lifetime.disposed) return platformError('platform-disposed', { operation: 'display' });
    try {
      const info = wx.getWindowInfo();
      const { windowWidth: width, windowHeight: height, pixelRatio } = info;
      const safeArea =
        info.safeArea === undefined
          ? { x: 0, y: 0, width, height }
          : {
              x: info.safeArea.left,
              y: info.safeArea.top,
              width: info.safeArea.width,
              height: info.safeArea.height,
            };
      if (
        ![width, height, safeArea.x, safeArea.y, safeArea.width, safeArea.height].every(
          (value) => Number.isFinite(value) && value >= 0,
        ) ||
        safeArea.x + safeArea.width > width ||
        safeArea.y + safeArea.height > height ||
        !Number.isFinite(pixelRatio) ||
        pixelRatio <= 0 ||
        !Number.isSafeInteger(target.width) ||
        target.width < 0 ||
        !Number.isSafeInteger(target.height) ||
        target.height < 0
      ) {
        return platformError('platform-display-invalid', { cause: info });
      }
      return ok({
        width,
        height,
        pixelRatio,
        safeArea,
        drawingWidth: target.width,
        drawingHeight: target.height,
      });
    } catch (cause) {
      return platformError('platform-operation-failed', { operation: 'wx.getWindowInfo', cause });
    }
  }
  const initialDisplay = display();
  if (!initialDisplay.ok) return initialDisplay;

  const { emit } = lifetime;
  const show = () => {
    visible = true;
    emit({ kind: 'visibility', visible });
  };
  const hide = () => {
    visible = false;
    emit({ kind: 'visibility', visible });
  };
  const displayChanged = () => {
    const facts = display();
    if (facts.ok) emit({ kind: 'display', display: facts.value });
    else emit({ kind: 'surface-lost', cause: facts.error });
  };
  const memory = (event: { readonly level: number }) =>
    emit({
      kind: 'memory-pressure',
      level: event.level === 10 ? 'moderate' : event.level === 15 ? 'critical' : 'unknown',
    });
  const subscribed = lifetime.bind((nativeReleases) => {
    nativeReleases.push(() => wx.offShow(show));
    wx.onShow(show);
    nativeReleases.push(() => wx.offHide(hide));
    wx.onHide(hide);
    nativeReleases.push(() => wx.offWindowResize(displayChanged));
    wx.onWindowResize(displayChanged);
    // Native orientation can update window facts without a window-resize event.
    nativeReleases.push(() => wx.offDeviceOrientationChange(displayChanged));
    wx.onDeviceOrientationChange(displayChanged);
    if (typeof wx.onMemoryWarning === 'function' && typeof wx.offMemoryWarning === 'function') {
      nativeReleases.push(() => wx.offMemoryWarning?.(memory));
      wx.onMemoryWarning(memory);
    }
  });
  if (!subscribed.ok) return subscribed;

  return ok({
    canvas: target,
    now: () =>
      lifetime.disposed
        ? platformError('platform-disposed', { operation: 'clock.now' })
        : clock.now(),
    display,
    visible: () => !lifetime.disposed && visible,
    requestFrame: (callback) =>
      lifetime.requestFrame((frame) => {
        const id = host.requestAnimationFrame(frame);
        return () => host.cancelAnimationFrame(id);
      }, callback),
    subscribe: lifetime.subscribe,
    dispose: lifetime.dispose,
  });
}
export {
  createWechatInputBackend,
  type WechatInputOptions,
  type WechatKeyboardEvent,
  type WechatKeyboardSource,
  type WechatTouch,
  type WechatTouchEvent,
  type WechatTouchSource,
} from './input.js';
export * from './remote-fetch.js';
export * from './storage.js';
export { createWechatWasmHost, createWechatWgpuHost, type WechatWasmSource } from './wasm.js';
