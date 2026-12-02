/// <reference types="@webgpu/types" />

import {
  type Buffer,
  err,
  type MappedBuffer,
  ok,
  type Result,
  type RhiError,
  RhiError as RhiErrorClass,
} from '@forgeax/engine-rhi';
import { webgpuRuntimeError } from './errors';

export function doubleDestroy(expected: string): Result<never, RhiError> {
  return err(
    RhiErrorClass.alreadyDestroyed(
      expected,
      'object already destroyed; track lifecycle in caller or check isDestroyed before re-destroy',
    ),
  );
}

export interface RawBufferLike {
  readonly size?: number;
  // forgeax-async-whitelist: wasm-bindgen — wgpu-wasm `Buffer.mapAsync()` raw entry
  // bug-20260610: u64 args accepted as number | bigint; the wasm-bindgen
  // class signature requires bigint, the navigator.gpu spec signature accepts
  // number. The shim coerces to BigInt at the call site.
  mapAsync?(mode: number, offset?: number | bigint, size?: number | bigint): Promise<void>;
  getMappedRange?(offset?: number | bigint, size?: number | bigint): ArrayBuffer;
  unmap?(): void;
  destroy?(): void;
  readonly mapState?: Buffer['mapState'];
}

class RhiWgpuBufferImpl {
  readonly #raw: RawBufferLike;
  private destroyed = false;

  constructor(
    raw: RawBufferLike,
    readonly byteLength: number | undefined,
  ) {
    this.#raw = raw;
  }

  static native(buffer: Buffer): unknown {
    return typeof buffer === 'object' && buffer !== null && #raw in buffer ? buffer.#raw : buffer;
  }

  destroy(): Result<void, RhiError> {
    if (this.destroyed) {
      return doubleDestroy('GPU buffer handle has not been destroyed yet');
    }
    try {
      if (typeof this.#raw.destroy === 'function') {
        this.#raw.destroy();
      }
    } catch (e) {
      return webgpuRuntimeError(e);
    }
    this.destroyed = true;
    return ok(undefined);
  }

  async mapAsync(
    mode: GPUMapModeFlags,
    offset?: number | undefined,
    size?: number | undefined,
  ): Promise<Result<MappedBuffer, RhiError>> {
    if (this.#raw.mapAsync === undefined) {
      return webgpuRuntimeError(new Error('underlying buffer handle does not expose mapAsync'));
    }
    try {
      await this.#raw.mapAsync(
        mode,
        offset !== undefined ? BigInt(offset) : undefined,
        size !== undefined ? BigInt(size) : undefined,
      );
      return ok(this as unknown as MappedBuffer);
    } catch (e) {
      return webgpuRuntimeError(e);
    }
  }

  getMappedRange(
    offset?: number | undefined,
    size?: number | undefined,
  ): Result<ArrayBuffer, RhiError> {
    if (this.#raw.getMappedRange === undefined) {
      return webgpuRuntimeError(
        new Error('underlying buffer handle does not expose getMappedRange'),
      );
    }
    try {
      const buf = this.#raw.getMappedRange(
        offset !== undefined ? BigInt(offset) : undefined,
        size !== undefined ? BigInt(size) : undefined,
      );
      return ok(buf);
    } catch (e) {
      return webgpuRuntimeError(e);
    }
  }

  unmap(): void {
    this.#raw.unmap?.();
  }

  get mapState(): Buffer['mapState'] {
    return this.#raw.mapState ?? 'unmapped';
  }
}

export function makeRhiBuffer(raw: RawBufferLike, size = raw.size): Buffer {
  return new RhiWgpuBufferImpl(raw, size) as unknown as Buffer;
}

export const unwrapBuffer = RhiWgpuBufferImpl.native;

export function bufferByteLength(buffer: Buffer): number | undefined {
  return buffer instanceof RhiWgpuBufferImpl ? buffer.byteLength : undefined;
}
