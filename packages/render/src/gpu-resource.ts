// @forgeax/engine-runtime / gpu-resource
//
// feat-20260612-rhi-destroy-renderer-dispose-gpu-lifecycle / M2 / w7 + w8.
//
// Runtime-side wrappers around RHI Buffer / Texture opaque handles that
// expose an explicit `.destroy()` lifecycle and an `isDestroyed` flag.
//
// Design rationale (charter + plan-strategy + architecture-principles):
//
//   - SSOT (architecture-principles §1): the lifecycle bookkeeping (the
//     "is this handle destroyed yet?" fact) lives once in the RHI shim
//     layer (rhi-webgpu device.ts: BUFFER_META_MAP / TEXTURE_META_MAP;
//     rhi-wgpu device.ts: same shape over the wgpu wasm boundary). The
//     runtime wrapper does NOT keep its own destroyed: Set; it forwards
//     to `device.destroyBuffer(handle)` / `device.destroyTexture(handle)`
//     and lets the RHI shim be the authority. The local `destroyed`
//     boolean is a derived view (architecture-principles §2 Derive,
//     Don't Duplicate) for the synchronous `isDestroyed` getter --
//     flipped on the success branch of the forward, never on the err
//     branch (so a second destroy preserves the prior `true`).
//
//   - Concept compression (charter F1 / AGENTS.md design axiom): a
//     single union `type GpuResource = GpuBuffer | GpuTexture` covers
//     both buffer and texture lifecycles so AI-user-facing code that
//     just wants "a GPU resource I need to dispose" reaches one
//     symbol. Parallel classes (not a runtime-tagged generic
//     `GpuResource<'buffer' | 'texture'>`) so the shape mirrors the
//     RHI opaque-handle taxonomy verbatim and TS narrowing on
//     instanceof / `'data' in r` keeps each branch typed end-to-end
//     (plan-strategy D-2).
//
//   - v1 single-owner immortal (requirements §Constraints 8): no refcount,
//     no shared ownership, no move semantics. The wrapper holds the
//     handle once; whoever constructed it disposes it. A future
//     refcount layer (if needed) wraps GpuResource externally without
//     re-entering this file.
//
//   - Plain boolean isDestroyed (plan-strategy D-5): no typed-state
//     narrowing (i.e. no `Live<GpuBuffer>` / `Destroyed<GpuBuffer>`
//     compile-time partition). The check happens at runtime via the
//     getter; the RHI fail-fast on second destroy is the structural
//     guard. Keeps the public type surface flat (charter F1: one
//     symbol, not three states).
//
//   - RHI stays spec-aligned and opaque-handle-only (requirements
//     §Constraints 3): GpuResource is a runtime concept; the RHI package
//     exports no wrapper class.
//
// Failure paths (forwarded verbatim from RhiDevice):
//   - second `.destroy()` on the same wrapper -> `Result.err({ code:
//     'destroy-after-destroy', ... })` (RHI errors.ts §RhiErrorCode;
//     introduced in feat-20260612 M1 / w1).

import type {
  Buffer,
  Result,
  RhiDevice,
  RhiError,
  SamplerDescriptor,
  Texture,
  TextureFormat,
  TextureViewDescriptor,
} from '@forgeax/engine-rhi';
import { err, ok } from '@forgeax/engine-rhi';
import type { DeviceScope } from './device/device-scope';
import { GPU_BUFFER_USAGE_COPY_DST, GPU_BUFFER_USAGE_UNIFORM } from './gpu-usage';

/**
 * Runtime wrapper around an RHI `Buffer` opaque handle that exposes
 * an explicit `.destroy()` lifecycle.
 *
 * Holds the device by reference (no clone); the device's own lifetime
 * outlives the buffer. After `.destroy()` returns ok, `isDestroyed`
 * flips to true; a second `.destroy()` returns err code
 * `'destroy-after-destroy'` forwarded from `device.destroyBuffer(...)`.
 *
 * @example
 *   import { GpuBuffer } from './gpu-resource';
 *   const created = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE });
 *   if (!created.ok) return;
 *   const gpuBuf = new GpuBuffer(device, created.value);
 *   // ... use gpuBuf.handle in RHI calls ...
 *   const r = gpuBuf.destroy();
 *   if (!r.ok) {
 *     // r.error.code is one of the RhiErrorCode union members,
 *     // typically 'destroy-after-destroy' on a stale handle.
 *   }
 */
abstract class GpuResourceHandle<H> {
  readonly device: RhiDevice;
  readonly handle: H;
  private destroyed = false;
  private destroyFailure: RhiError | undefined;
  private releaseScope: (() => void) | undefined;

  constructor(kind: 'buffer' | 'texture', device: RhiDevice, handle: H, scope?: DeviceScope) {
    this.device = device;
    this.handle = handle;
    if (scope !== undefined) {
      const ref = scope._adopt(kind, this, (value) => {
        if (!value.isDestroyed) value.destroy();
      });
      this.releaseScope = () => scope._release(ref);
    }
  }

  /** First actual native destruction failure, retained across later owner cleanup. */
  get destructionFailure(): RhiError | undefined {
    return this.destroyFailure;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  protected abstract destroyNative(device: RhiDevice, handle: H): Result<void, RhiError>;

  destroy(): Result<void, RhiError> {
    const r = this.destroyNative(this.device, this.handle);
    if (!r.ok) this.destroyFailure ??= r.error;
    if (r.ok) {
      this.destroyed = true;
      this.releaseScope?.();
      this.releaseScope = undefined;
    }
    return r;
  }
}

export class GpuBuffer extends GpuResourceHandle<Buffer> {
  constructor(device: RhiDevice, handle: Buffer, scope?: DeviceScope) {
    super('buffer', device, handle, scope);
  }
  protected destroyNative(device: RhiDevice, handle: Buffer): Result<void, RhiError> {
    return device.destroyBuffer(handle);
  }
}

export class GpuTexture extends GpuResourceHandle<Texture> {
  constructor(device: RhiDevice, handle: Texture, scope?: DeviceScope) {
    super('texture', device, handle, scope);
  }
  protected destroyNative(device: RhiDevice, handle: Texture): Result<void, RhiError> {
    return device.destroyTexture(handle);
  }
}

/**
 * Union of runtime-managed GPU resources requiring explicit
 * `.destroy()`. AI-user-facing code that needs to dispose "a GPU
 * resource" types its parameter as `GpuResource` and lets TS narrow
 * via `instanceof GpuBuffer / GpuTexture` if branch-specific access
 * is required. Charter F1 single-entry indexability.
 */
export type GpuResource = GpuBuffer | GpuTexture;

/** Shared isotropic sampler descriptor for init-time resource setup. */
export function samplerDescriptor(
  label: string | undefined,
  filter: 'linear' | 'nearest' = 'linear',
  address: 'clamp-to-edge' | 'repeat' = 'clamp-to-edge',
): SamplerDescriptor {
  return definedProps({
    label,
    magFilter: filter,
    minFilter: filter,
    mipmapFilter: filter,
    addressModeU: address,
    addressModeV: address,
    addressModeW: address,
  });
}

/** Shared single-mip, single-layer 2D texture view descriptor. */
export function textureView2dDescriptor(
  label: string,
  format?: TextureFormat,
  aspect: 'all' | 'depth-only' = 'all',
): TextureViewDescriptor {
  return definedProps({
    label,
    format,
    dimension: '2d' as const,
    aspect,
    baseMipLevel: 0,
    mipLevelCount: 1,
    baseArrayLayer: 0,
    arrayLayerCount: 1,
  });
}

type DefinedKey<T, K extends keyof T> = undefined extends T[K] ? never : K;
type OptionalKey<T, K extends keyof T> = undefined extends T[K] ? K : never;

/** Copy own properties with defined values so cold/descriptor builders satisfy `exactOptionalPropertyTypes` without chained conditional spreads. */
export type DefinedProps<T extends object> = {
  [K in keyof T as DefinedKey<T, K>]: T[K];
} & {
  [K in keyof T as OptionalKey<T, K>]?: Exclude<T[K], undefined>;
};

export function definedProps<T extends object>(source: T): DefinedProps<T> {
  const out: Record<string, unknown> = {};
  for (const key in source) {
    const value = source[key];
    if (value !== undefined) out[key] = value;
  }
  return out as DefinedProps<T>;
}

/** Shared uniform buffer descriptor (UNIFORM | COPY_DST, unmapped). */
export function uniformBufferDescriptor(label: string, size: number) {
  return {
    label,
    size,
    usage: GPU_BUFFER_USAGE_UNIFORM | GPU_BUFFER_USAGE_COPY_DST,
    mappedAtCreation: false as const,
  };
}

/** Run a Result-returning sequence, short-circuiting on the first Err without touching unrelated throws. */
export function tryResult<T, E>(run: (u: <V>(result: Result<V, E>) => V) => T): Result<T, E> {
  const sentinel = {};
  let failed: E | undefined;
  try {
    return ok(
      run((result) => {
        if (!result.ok) {
          failed = result.error;
          throw sentinel;
        }
        return result.value;
      }),
    );
  } catch (thrown) {
    if (thrown === sentinel) return err(failed as E);
    throw thrown;
  }
}

/** Async counterpart of `tryResult`, short-circuiting on the first Err without catching unrelated throws. */
export async function tryResultAsync<T, E>(
  run: (u: <V>(result: Result<V, E>) => V) => Promise<T>,
): Promise<Result<T, E>> {
  const sentinel = {};
  let failed: E | undefined;
  try {
    return ok(
      await run((result) => {
        if (!result.ok) {
          failed = result.error;
          throw sentinel;
        }
        return result.value;
      }),
    );
  } catch (thrown) {
    if (thrown === sentinel) return err(failed as E);
    throw thrown;
  }
}
