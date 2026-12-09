// @forgeax/engine-rhi-debug/src/recorder/gpu-device -- record a GPUDevice another owner drives.

/// <reference types="@webgpu/types" />

import {
  type Buffer,
  type ComputePipeline,
  type RenderPipeline,
  type RhiAdapter,
  type RhiCanvasContext,
  type RhiDevice,
  RhiError,
} from '@forgeax/engine-rhi';
import { err, ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from '../errors';
import {
  _internal_nativeBuffer,
  createShaderModuleImmediate,
  makeRhiDevice,
} from '../webgpu-adapter/index';
import { attachRecorder, type RecorderAttachment, type RecorderOptions } from './session';

type AnyFunction = (...args: never[]) => unknown;
type Loose = (...args: unknown[]) => unknown;
type Methods = Record<string, AnyFunction | undefined>;
type Translate = (value: unknown) => unknown;

function isResult(value: unknown): value is { ok: boolean; value?: unknown; error?: unknown } {
  return (
    typeof value === 'object' && value !== null && typeof Reflect.get(value, 'ok') === 'boolean'
  );
}

/** WebGPU methods return the object or throw; the recording device returns a `Result`. */
function unwrap(value: unknown): unknown {
  if (value instanceof Promise) return value.then(unwrap);
  if (!isResult(value)) return value;
  if (value.ok) return value.value;
  throw value.error;
}

const DEVICE_CREATORS = [
  'createBindGroupLayout',
  'createPipelineLayout',
  'createRenderPipeline',
  'createComputePipeline',
  'createRenderPipelineAsync',
  'createComputePipelineAsync',
  'createQuerySet',
] as const;
const QUEUE_METHODS = ['writeBuffer', 'writeTexture', 'copyExternalImageToTexture', 'submit'];
const ENCODER_PASSES: ReadonlySet<PropertyKey> = new Set(['beginRenderPass', 'beginComputePass']);
const NO_NESTED: ReadonlySet<PropertyKey> = new Set();

/**
 * Records every call made on `device` by its owner, for example a kernel that created the
 * device itself. Attach before the owner creates its first resource: the tape can only replay
 * resources whose creation it saw. The owner keeps holding real GPU objects; the device, its
 * queue and the encoders it hands out route through the recorder. Pass the canvas context the
 * owner presents to as `surface`, so the pass that draws to it is part of the tape.
 */
export async function attachGpuDeviceRecorder(
  device: GPUDevice,
  options: RecorderOptions & { readonly surface?: GPUCanvasContext } = {},
): Promise<Result<RecorderAttachment, RhiDebugError>> {
  // The recording device calls the same GPUDevice it is installed on. While one of its calls
  // is running, the installed methods pass straight through to the originals.
  let insideRecorder = 0;
  const guarded = <F extends AnyFunction>(call: F): F =>
    ((...args: never[]) => {
      insideRecorder += 1;
      try {
        return call(...args);
      } finally {
        insideRecorder -= 1;
      }
    }) as F;
  const guardMethods = (target: object): void => {
    const methods = target as Methods;
    for (const key of Object.keys(methods)) {
      const method = methods[key];
      if (typeof method === 'function') methods[key] = guarded(method.bind(target));
    }
  };
  const nativeCreateRenderPipelineAsync =
    typeof device.createRenderPipelineAsync === 'function'
      ? device.createRenderPipelineAsync.bind(device)
      : undefined;
  const nativeCreateComputePipelineAsync =
    typeof device.createComputePipelineAsync === 'function'
      ? device.createComputePipelineAsync.bind(device)
      : undefined;
  const real = makeRhiDevice(device).device;
  if (nativeCreateRenderPipelineAsync !== undefined) {
    (
      real as { createRenderPipelineAsync?: RhiDevice['createRenderPipelineAsync'] }
    ).createRenderPipelineAsync = async (desc) => {
      try {
        return ok(
          (await nativeCreateRenderPipelineAsync(
            desc as unknown as GPURenderPipelineDescriptor,
          )) as unknown as RenderPipeline,
        );
      } catch (cause) {
        return err(
          RhiError.runtimeFailure('GPUDevice.createRenderPipelineAsync to succeed', String(cause)),
        );
      }
    };
  }
  if (nativeCreateComputePipelineAsync !== undefined) {
    (
      real as { createComputePipelineAsync?: RhiDevice['createComputePipelineAsync'] }
    ).createComputePipelineAsync = async (desc) => {
      try {
        return ok(
          (await nativeCreateComputePipelineAsync(
            desc as unknown as GPUComputePipelineDescriptor,
          )) as unknown as ComputePipeline,
        );
      } catch (cause) {
        return err(
          RhiError.runtimeFailure('GPUDevice.createComputePipelineAsync to succeed', String(cause)),
        );
      }
    };
  }
  guardMethods(real);
  guardMethods(real.queue);

  const adapter: RhiAdapter = {
    features: real.features,
    limits: real.limits as unknown as RhiAdapter['limits'],
    requestDevice: async () => ok(real),
  };
  const compileReal = guarded(createShaderModuleImmediate);
  const surface = options.surface;
  // The owner configures the surface itself. This view only lets the recorder read back what
  // the surface presents, so the tape header carries its format and colour space.
  const observedSurface =
    surface === undefined
      ? undefined
      : ({
          configure: () => ok(undefined),
          unconfigure() {},
          getConfiguration: () =>
            (
              surface as { getConfiguration?: () => GPUCanvasConfiguration | null }
            ).getConfiguration?.() ?? undefined,
          getCurrentTexture: () => surface.getCurrentTexture(),
        } as unknown as RhiCanvasContext);
  const attached = attachRecorder(
    {
      rhi: {
        requestAdapter: async () => ok(adapter),
        ...(observedSurface === undefined
          ? {}
          : { acquireCanvasContext: () => ok(observedSurface) }),
      },
      // The owner compiles synchronously, so only the immediate factory is ever called.
      createShaderModule: async (target, desc) => compileReal(target, desc),
      createShaderModuleImmediate: compileReal,
    },
    options,
  );
  if (!attached.ok) return attached;
  const attachment = attached.value;
  const recordingAdapter = await attachment.backend.rhi.requestAdapter();
  if (!recordingAdapter.ok) return unavailable(recordingAdapter.error.message);
  const requested = await recordingAdapter.value.requestDevice();
  if (!requested.ok) return unavailable(requested.error.message);
  const recording: RhiDevice = requested.value;
  const compile = attachment.backend.createShaderModuleImmediate;
  if (compile === undefined) return unavailable('recorder dropped the shader factory');

  /** Replace `name` on a live GPU object with `record`, except under the recorder's own calls. */
  const install = (target: object, name: string, record: Loose): void => {
    const original = (target as Methods)[name];
    if (typeof original !== 'function') return;
    const direct = (original as Loose).bind(target);
    Object.defineProperty(target, name, {
      configurable: true,
      writable: true,
      value: (...args: unknown[]) =>
        insideRecorder > 0 ? direct(...args) : unwrap(record(...args)),
    });
  };
  const call = (name: string, ...args: unknown[]): unknown => {
    const method = (recording as unknown as Methods)[name];
    if (method === undefined) throw new TypeError(`recording device has no ${name}`);
    return (method as Loose).apply(recording, args);
  };

  // The owner holds GPUBuffers; the recording device knows its own buffer handles.
  const buffers = new WeakMap<object, Buffer>();
  const samplers = new WeakSet<object>();
  const externalTextures = new WeakSet<object>();
  const recorded: Translate = (value) => {
    if (typeof value !== 'object' || value === null) return value;
    const direct = buffers.get(value);
    if (direct !== undefined) return direct;
    const inner = (value as { buffer?: unknown }).buffer;
    const handle = typeof inner === 'object' && inner !== null ? buffers.get(inner) : undefined;
    return handle === undefined ? value : { ...value, buffer: handle };
  };
  const bindGroup = (descriptor: {
    entries: Iterable<{ binding: number; resource: object }>;
  }): unknown => ({
    ...descriptor,
    entries: Array.from(descriptor.entries, ({ binding, resource }) => ({
      binding,
      resource: samplers.has(resource)
        ? { kind: 'sampler', value: resource }
        : externalTextures.has(resource)
          ? { kind: 'externalTexture', value: resource }
          : 'buffer' in resource
            ? { kind: 'buffer', value: recorded(resource) }
            : { kind: 'textureView', value: resource },
    })),
  });

  for (const name of DEVICE_CREATORS) install(device, name, (descriptor) => call(name, descriptor));
  install(device, 'createBindGroup', (descriptor) =>
    call('createBindGroup', bindGroup(descriptor as Parameters<typeof bindGroup>[0])),
  );
  install(device, 'importExternalTexture', (descriptor) => {
    const external = unwrap(call('importExternalTexture', descriptor)) as object;
    externalTextures.add(external);
    return external;
  });
  install(device, 'createSampler', (descriptor) => {
    const sampler = unwrap(call('createSampler', descriptor)) as object;
    samplers.add(sampler);
    return sampler;
  });
  install(device, 'createBuffer', (descriptor) => {
    const handle = unwrap(call('createBuffer', descriptor)) as Buffer;
    const buffer = _internal_nativeBuffer(handle);
    buffers.set(buffer, handle);
    install(buffer, 'destroy', () => call('destroyBuffer', handle));
    return buffer;
  });
  install(device, 'createTexture', (descriptor) => {
    const texture = unwrap(call('createTexture', descriptor)) as object;
    install(texture, 'createView', (view) => call('createTextureView', texture, view ?? {}));
    install(texture, 'destroy', () => call('destroyTexture', texture));
    return texture;
  });
  install(device, 'createShaderModule', (descriptor) => {
    const { code, label } = descriptor as { code: string; label?: string };
    return compile(recording, { code, ...(label === undefined ? {} : { label }) });
  });
  install(device, 'createCommandEncoder', (descriptor) =>
    webGpuShape(
      unwrap(call('createCommandEncoder', descriptor)) as object,
      ENCODER_PASSES,
      recorded,
      labelOf(descriptor),
    ),
  );
  if (surface !== undefined) {
    const recordedSurface = attachment.backend.rhi.acquireCanvasContext?.(surface as never);
    const recordConfiguration = (format: GPUTextureFormat | undefined): void => {
      if (format === undefined || recordedSurface?.ok !== true) return;
      recordedSurface.value.configure({ device: recording, format } as never);
    };
    recordConfiguration(
      observedSurface?.getConfiguration()?.format as GPUTextureFormat | undefined,
    );
    const configure = surface.configure.bind(surface);
    Object.defineProperty(surface, 'configure', {
      configurable: true,
      writable: true,
      value: (configuration: GPUCanvasConfiguration) => {
        configure(configuration);
        recordConfiguration(configuration.format);
      },
    });
  }
  if (options.surface !== undefined) {
    // The surface texture is not created through the device; record views of it as they appear.
    const seen = new WeakSet<object>();
    install(options.surface, 'getCurrentTexture', () => {
      insideRecorder += 1;
      let texture: GPUTexture;
      try {
        texture = (options.surface as GPUCanvasContext).getCurrentTexture();
      } finally {
        insideRecorder -= 1;
      }
      if (!seen.has(texture)) {
        seen.add(texture);
        install(texture, 'createView', (view) => call('createTextureView', texture, view ?? {}));
      }
      return texture;
    });
  }
  const recordingQueue = recording.queue as unknown as Methods;
  for (const name of QUEUE_METHODS)
    install(device.queue, name, (...args) =>
      (recordingQueue[name] as Loose).apply(recording.queue, args.map(recorded)),
    );
  return ok(attachment);
}

/** Presents a recording encoder or pass with WebGPU's throwing method shapes. */
function webGpuShape<T extends object>(
  target: T,
  nested: ReadonlySet<PropertyKey>,
  recorded: Translate,
  label: string,
): T {
  return new Proxy(target, {
    get(inner, key) {
      // WebGPU objects always have a label; the owner reads it when it reports an error.
      if (key === 'label') return label;
      const value = Reflect.get(inner, key, inner);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const result = unwrap(value.apply(inner, args.map(recorded)));
        return nested.has(key)
          ? webGpuShape(result as object, NO_NESTED, recorded, labelOf(args[0]))
          : result;
      };
    },
  });
}

function labelOf(descriptor: unknown): string {
  const label = (descriptor as { label?: unknown } | undefined)?.label;
  return typeof label === 'string' ? label : '';
}

function unavailable(cause: string) {
  return debugFailure('capture-unavailable', { stage: 'capture', cause });
}
