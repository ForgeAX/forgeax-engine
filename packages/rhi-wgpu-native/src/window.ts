import { type RhiCanvasTarget, RhiError, type RhiInstance } from '@forgeax/engine-rhi';
import { type GpuLike, requestAdapterFrom, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { NativeWindowBinding } from './binding';
import { NativeGPU, NativeGPUDevice } from './gpu';
import { NativeGPUTexture } from './objects';

export type NativePresentMode =
  | 'fifo'
  | 'fifo-relaxed'
  | 'mailbox'
  | 'immediate'
  | 'auto-vsync'
  | 'auto-no-vsync';

export interface NativeWindowOptions {
  readonly title?: string;
  /** Absolute path to a native addon shipped with the player. */
  readonly addonPath?: string;
  /** Initial physical pixel dimensions; subsequent facts come from the native window. */
  readonly width: number;
  readonly height: number;
  /** Optional surface present mode; defaults to wgpu's platform default (usually fifo). */
  readonly presentMode?: NativePresentMode;
  /** Open the native window directly in borderless fullscreen on the active monitor. */
  readonly fullscreen?: boolean;
}

export interface NativeWindowFacts {
  readonly width: number;
  readonly height: number;
  readonly scaleFactor: number;
  readonly visible: boolean;
  readonly fullscreen?: boolean;
}

export interface NativeGamepad {
  readonly index: number;
  readonly buttons: readonly number[];
  readonly axes: readonly number[];
}

type NativeImeArea = readonly [x: number, y: number, width: number, height: number];

export type NativeWindowEvent =
  | { readonly kind: 'redraw' | 'display' | 'close-requested' | 'surface-lost' }
  | { readonly kind: 'visibility'; readonly visible: boolean }
  /** Physical key transitions are ordered and are never coalesced with window facts. */
  | {
      readonly kind: 'key-down' | 'key-up';
      readonly code?: string;
      readonly key: string;
      readonly text?: string;
      readonly repeat: boolean;
      readonly shiftKey: boolean;
      readonly ctrlKey: boolean;
      readonly altKey: boolean;
      readonly metaKey: boolean;
    }
  | {
      readonly kind: 'ime-preedit' | 'ime-commit';
      readonly text: string;
      readonly generation: number;
    }
  | { readonly kind: 'ime-cancel'; readonly generation: number }
  /** Physical client pixels, matching NativeWindowFacts dimensions. */
  | { readonly kind: 'pointer-move'; readonly x: number; readonly y: number }
  | {
      readonly kind: 'pointer-down' | 'pointer-up';
      readonly button: 'left' | 'right' | 'middle';
      readonly x: number;
      readonly y: number;
    }
  | { readonly kind: 'pointer-leave' }
  | { readonly kind: 'pointer-relative'; readonly dx: number; readonly dy: number }
  | {
      readonly kind: 'pointer-wheel';
      readonly x: number;
      readonly y: number;
      readonly dx: number;
      readonly dy: number;
    }
  /** Consumers must clear their held-key state when focus is lost. */
  | { readonly kind: 'focus'; readonly focused: boolean };

function operation<T>(name: string, run: () => T): Result<T, RhiError> {
  try {
    return ok(run());
  } catch (cause) {
    return err(
      RhiError.unavailable(
        `a live native window can ${name}`,
        cause instanceof Error ? cause.message : String(cause),
      ),
    );
  }
}

class NativeCanvasContext {
  private configuration: GPUCanvasConfiguration | undefined;
  private current: NativeGPUTexture | undefined;
  private removePresenter: (() => void) | undefined;
  private width = 0;
  private height = 0;

  constructor(private readonly native: NativeWindowBinding) {}

  get supportedAlphaModes(): readonly GPUCanvasAlphaMode[] {
    return Object.freeze(this.native.supportedAlphaModes());
  }

  get supportedTextureUsages(): number | undefined {
    return this.native.supportedTextureUsages?.();
  }

  configure(configuration: GPUCanvasConfiguration): void {
    if (!(configuration.device instanceof NativeGPUDevice))
      throw new TypeError('A native surface requires a device from its native GPU');
    if (
      (configuration.colorSpace ?? 'srgb') !== 'srgb' ||
      (configuration.toneMapping?.mode ?? 'standard') !== 'standard'
    )
      throw new TypeError('Native surfaces currently support standard sRGB presentation');
    const facts = JSON.parse(this.native.facts()) as NativeWindowFacts;
    this.expire();
    this.native.configure(
      configuration.device.native,
      JSON.stringify({
        format: configuration.format,
        alphaMode: configuration.alphaMode ?? 'opaque',
        usage: configuration.usage ?? 0x10,
        viewFormats: Array.from(configuration.viewFormats ?? []),
      }),
    );
    this.removePresenter?.();
    this.configuration = {
      ...configuration,
      viewFormats: Array.from(configuration.viewFormats ?? []),
    };
    this.width = facts.width;
    this.height = facts.height;
    this.removePresenter = configuration.device.attachSurface({
      present: (textures) => {
        if (this.current === undefined || !textures.has(this.current)) return;
        try {
          this.native.present();
        } finally {
          this.expire();
        }
      },
      retire: () => this.unconfigure(),
    });
  }

  unconfigure(): void {
    this.expire();
    this.removePresenter?.();
    this.removePresenter = undefined;
    this.configuration = undefined;
    this.native.unconfigure();
  }

  getConfiguration(): GPUCanvasConfiguration | null {
    return this.configuration ? { ...this.configuration } : null;
  }

  getCurrentTexture(): NativeGPUTexture {
    const configuration = this.configuration;
    if (!configuration)
      throw new DOMException('Native surface is unconfigured', 'InvalidStateError');
    const facts = JSON.parse(this.native.facts()) as NativeWindowFacts;
    if (facts.width !== this.width || facts.height !== this.height) this.configure(configuration);
    if (this.current) return this.current;
    const device = configuration.device as unknown as NativeGPUDevice;
    this.current = new NativeGPUTexture(
      device,
      {
        label: 'native-window-surface',
        size: { width: this.width, height: this.height },
        format: configuration.format,
        usage: configuration.usage ?? 0x10,
        viewFormats: Array.from(configuration.viewFormats ?? []),
      },
      this.native.acquireTexture(device.native),
    );
    return this.current;
  }

  private expire(): void {
    this.current?.expire();
    this.current = undefined;
  }
}

/** A native target with the existing canvas-context shape, without DOM identity or GPU readback. */
export interface NativeWindowCanvas extends RhiCanvasTarget {
  getContext(kind: string): NativeCanvasContext | null;
}

/** Host-owned native window. Renderer borrows its canvas and owns its ordinary GPU device. */
export class NativeWindow {
  readonly gpu: NativeGPU;
  readonly rhi: typeof webgpuRhi & RhiInstance;
  readonly canvas: NativeWindowCanvas;
  private readonly context: NativeCanvasContext;
  private closed = false;

  constructor(
    private readonly native: NativeWindowBinding,
    hidden: ReadonlySet<string>,
  ) {
    this.gpu = new NativeGPU(
      {
        requestAdapter: (power, fallback) => native.requestAdapter(power, fallback),
        preferredCanvasFormat: () => native.preferredFormat(),
      },
      hidden,
    );
    this.rhi = {
      ...webgpuRhi,
      requestAdapter: (options) => requestAdapterFrom(this.gpu as unknown as GpuLike, options),
    };
    const context = new NativeCanvasContext(native);
    this.context = context;
    this.canvas = {
      get width() {
        return (JSON.parse(native.facts()) as NativeWindowFacts).width;
      },
      get height() {
        return (JSON.parse(native.facts()) as NativeWindowFacts).height;
      },
      getContext: (kind) => (kind === 'webgpu' ? context : null),
    };
  }

  facts(): Result<NativeWindowFacts, RhiError> {
    return operation(
      'read display facts',
      () => JSON.parse(this.native.facts()) as NativeWindowFacts,
    );
  }

  pollEvents(): Result<readonly NativeWindowEvent[], RhiError> {
    return operation(
      'poll events',
      () => JSON.parse(this.native.pollEvents()) as NativeWindowEvent[],
    );
  }

  requestRedraw(): Result<void, RhiError> {
    return operation('request a native frame', () => this.native.requestRedraw());
  }

  setPointerLock(locked: boolean): Result<boolean, RhiError> {
    return operation('change native cursor grab', () => this.native.setPointerLock(locked));
  }

  /** Toggle borderless fullscreen on the window's active monitor; returns the resulting state. */
  setFullscreen(fullscreen: boolean): Result<boolean, RhiError> {
    return operation('change native fullscreen mode', () => {
      if (typeof this.native.setFullscreen !== 'function')
        throw new Error('installed native window addon does not support fullscreen toggling');
      return this.native.setFullscreen(fullscreen);
    });
  }

  /** Snapshots in the standard controller layout. Null means the host has no gamepad provider. */
  gamepads(): Result<readonly NativeGamepad[] | null, RhiError> {
    return operation('sample gamepads', () => JSON.parse(this.native.gamepads()));
  }

  /** The field rectangle is expressed in logical viewport coordinates. */
  setImeArea(area: NativeImeArea | null): Result<number, RhiError> {
    return operation('set IME area', () =>
      this.native.setImeArea(area === null ? null : JSON.stringify(area)),
    );
  }

  resize(width: number, height: number): Result<void, RhiError> {
    return operation('resize', () => {
      if (
        ![width, height].every(
          (value) => Number.isInteger(value) && value > 0 && value <= 0xffffffff,
        )
      )
        throw new RangeError('Native window dimensions must be positive u32 integers');
      this.native.resize(width, height);
    });
  }

  close(): Result<void, RhiError> {
    if (this.closed) return ok(undefined);
    this.closed = true;
    return operation('close', () => {
      const errors: unknown[] = [];
      try {
        this.context.unconfigure();
      } catch (cause) {
        errors.push(cause);
      }
      try {
        this.native.close();
      } catch (cause) {
        errors.push(cause);
      }
      if (errors.length) throw new AggregateError(errors, 'Native surface/window cleanup failed');
    });
  }
}
