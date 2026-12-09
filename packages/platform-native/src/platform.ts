// `@forgeax/engine-platform` implementation for native runtimes (Desktop / Android / iOS).
import {
  createPlatformClock,
  createPlatformLifecycle,
  type DisplayFacts,
  type Platform,
  type PlatformError,
  type PlatformEvent,
  type PlatformRelease,
  platformError,
} from '@forgeax/engine-platform';
import { ok, type Result } from '@forgeax/engine-types';
import type { NativeHostSpi } from './spi.js';

export interface NativePlatformOptions {
  readonly spi: NativeHostSpi;
  readonly initialDisplay: DisplayFacts;
  readonly requestHostFrame?: (callback: () => void) => () => void;
}

export class NativePlatform implements Platform {
  private currentDisplay: DisplayFacts;
  private isVisible = true;
  private readonly clock;
  private readonly lifecycle = createPlatformLifecycle();
  private readonly requestHostFrame: (callback: () => void) => () => void;

  constructor(private readonly options: NativePlatformOptions) {
    this.currentDisplay = options.initialDisplay;
    this.clock = createPlatformClock(() => this.options.spi.nowMs(), 'milliseconds');
    this.requestHostFrame =
      options.requestHostFrame ??
      ((cb) => {
        const timer = setTimeout(cb, 16);
        return () => clearTimeout(timer);
      });
  }

  now(): Result<number, PlatformError> {
    if (this.lifecycle.disposed) {
      return platformError('platform-disposed', { operation: 'NativePlatform.now' });
    }
    return this.clock.now();
  }

  requestFrame(callback: () => void): Result<PlatformRelease, PlatformError> {
    return this.lifecycle.requestFrame(this.requestHostFrame, callback);
  }

  display(): Result<DisplayFacts, PlatformError> {
    if (this.lifecycle.disposed) {
      return platformError('platform-disposed', { operation: 'NativePlatform.display' });
    }
    return ok(this.currentDisplay);
  }

  visible(): boolean {
    return this.isVisible;
  }

  subscribe(listener: (event: PlatformEvent) => void): Result<PlatformRelease, PlatformError> {
    return this.lifecycle.subscribe(listener);
  }

  /** Pushes an OS/window lifecycle update (display resize, visibility, memory pressure, surface lost). */
  pushEvent(event: PlatformEvent): void {
    if (this.lifecycle.disposed) return;
    if (event.kind === 'display') {
      this.currentDisplay = event.display;
    } else if (event.kind === 'visibility') {
      this.isVisible = event.visible;
    }
    this.lifecycle.emit(event);
  }

  dispose(): void {
    this.lifecycle.dispose();
  }
}

export function createNativePlatform(options: NativePlatformOptions): NativePlatform {
  return new NativePlatform(options);
}

/**
 * Minimal structural OpenXR frame-pacing controller accepted by
 * `createOpenXrHostPlatform` so `@forgeax/engine-platform-native` stays decoupled
 * from `@forgeax/engine-xr`.
 */
export interface OpenXrFramePacer<TTransport = unknown> {
  readonly transport: TTransport;
  readonly displayRefreshRateHz: number;
  readonly eyeWidth: number;
  readonly eyeHeight: number;
  readonly scheduleFrame?: (callback: () => void) => () => void;
}

export interface OpenXrHostPlatformOptions<TTransport = unknown> {
  readonly spi: NativeHostSpi;
  readonly xr: OpenXrFramePacer<TTransport>;
}

export interface OpenXrHostPlatform<TTransport = unknown> extends NativePlatform {
  readonly xrTransport: TTransport;
  readonly xrRefreshRateHz: number;
}

/**
 * Creates a native `Platform` whose `requestFrame` cadence is driven by the
 * OpenXR 1.1 runtime (`xrWaitFrame`) rather than a flat-screen `Choreographer`
 * or `60Hz` timer, exposing the bound `xrTransport` cleanly for `@forgeax/engine-xr`.
 */
export function createOpenXrHostPlatform<TTransport>(
  options: OpenXrHostPlatformOptions<TTransport>,
): OpenXrHostPlatform<TTransport> {
  const periodMs = Math.max(1, 1000 / Math.max(1, options.xr.displayRefreshRateHz));
  const platform = new NativePlatform({
    spi: options.spi,
    initialDisplay: {
      width: options.xr.eyeWidth,
      height: options.xr.eyeHeight,
      pixelRatio: 1,
      safeArea: {
        x: 0,
        y: 0,
        width: options.xr.eyeWidth,
        height: options.xr.eyeHeight,
      },
      drawingWidth: options.xr.eyeWidth,
      drawingHeight: options.xr.eyeHeight,
    },
    requestHostFrame:
      options.xr.scheduleFrame ??
      ((cb) => {
        const timer = setTimeout(cb, periodMs);
        return () => clearTimeout(timer);
      }),
  });
  return Object.assign(platform, {
    xrTransport: options.xr.transport,
    xrRefreshRateHz: options.xr.displayRefreshRateHz,
  });
}
