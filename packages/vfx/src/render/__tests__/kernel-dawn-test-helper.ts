import {
  type BufferId,
  type CompiledKernelGraph,
  type KernelAssetApi,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';

type Buffer = GPUBuffer;
type BindGroup = GPUBindGroup;
interface BindGroupEntry {
  readonly binding: number;
  readonly resource: {
    readonly kind: 'buffer';
    readonly value: {
      readonly buffer: Buffer;
      readonly offset?: number | undefined;
      readonly size?: number | undefined;
    };
  };
}

import { ensureReady } from '@forgeax/engine-render-wasm';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  createKernelVfxResourceOwner,
  type KernelVfxBindingsHandle,
  type KernelVfxBufferHandle,
  type KernelVfxResourceOwner,
} from './kernel-graph-projection';

const GPU_BUF_COPY_SRC = 0x0004;

export interface ObservedKernelExecution {
  readonly result: Result<void, unknown>;
  readonly begins: number;
  readonly trace: readonly unknown[][];
  readonly encodedDispatchBindings: readonly (BindGroup | undefined)[];
}

export interface ObservedKernelRunOptions {
  readonly failOnBindGroup?: (
    bindGroup: BindGroup,
    entries: readonly BindGroupEntry[] | undefined,
  ) => boolean;
  readonly failMessage?: string;
}

export interface ObservedVfxKernelHost {
  readonly kernel: WasmWgpuRenderKernel;
  readonly owner: KernelVfxResourceOwner;
  resolveRhiBuffer(id: BufferId): Buffer;
  matchesBindings(
    entries: readonly BindGroupEntry[] | undefined,
    bindings: KernelVfxBindingsHandle,
  ): boolean;
  readBuffers(
    buffers: ReadonlyMap<string, KernelVfxBufferHandle>,
  ): Promise<Map<string, Uint8Array>>;
  restoreBuffers(
    buffers: ReadonlyMap<string, KernelVfxBufferHandle>,
    bytes: ReadonlyMap<string, Uint8Array>,
  ): void;
  run<Frame>(
    graph: CompiledKernelGraph<Frame>,
    frame: Frame,
    options?: ObservedKernelRunOptions,
  ): ObservedKernelExecution;
  dispose(): void;
}

interface ActiveObservation {
  begins: number;
  failed?: string | undefined;
  readonly trace: unknown[][];
  readonly encodedDispatchBindings: (BindGroup | undefined)[];
  readonly failOnBindGroup?: ObservedKernelRunOptions['failOnBindGroup'];
  readonly failMessage: string;
}

function toRhiBindGroupEntry(entry: GPUBindGroupEntry): BindGroupEntry | undefined {
  const resource = entry.resource;
  if (typeof resource === 'object' && resource !== null && 'buffer' in resource) {
    const bufRes = resource as GPUBufferBinding;
    return {
      binding: entry.binding,
      resource: {
        kind: 'buffer',
        value: {
          buffer: bufRes.buffer as unknown as Buffer,
          ...(bufRes.offset === undefined ? {} : { offset: bufRes.offset }),
          ...(bufRes.size === undefined ? {} : { size: bufRes.size }),
        },
      },
    };
  }
  return undefined;
}

export async function createObservedVfxKernelHost(
  _device?: unknown,
): Promise<ObservedVfxKernelHost> {
  let lastCreatedBuffer: GPUBuffer | undefined;
  let nativeDevice: GPUDevice | undefined;
  const gpuBuffers = new Map<BufferId, GPUBuffer>();
  const bindGroupEntries = new WeakMap<object, readonly BindGroupEntry[]>();
  let active: ActiveObservation | undefined;

  const wrapComputePass = (pass: GPUComputePassEncoder, obs: ActiveObservation) => {
    let boundGroup: BindGroup | undefined;
    const origSetPipeline = pass.setPipeline.bind(pass);
    pass.setPipeline = ((pipeline: GPUComputePipeline) => {
      if (obs.failed !== undefined) return;
      obs.trace.push(['setPipeline', pipeline]);
      return origSetPipeline(pipeline);
    }) as typeof pass.setPipeline;
    const origSetBindGroup = pass.setBindGroup.bind(pass);
    pass.setBindGroup = ((...args: Parameters<typeof origSetBindGroup>) => {
      if (obs.failed !== undefined) return;
      const bg = args[1] as unknown as BindGroup;
      if (
        bg !== null &&
        bg !== undefined &&
        obs.failOnBindGroup?.(bg, bindGroupEntries.get(bg as unknown as object)) === true
      ) {
        obs.failed = obs.failMessage;
        return;
      }
      boundGroup = bg;
      obs.trace.push(['setBindGroup', ...args]);
      return origSetBindGroup(...args);
    }) as typeof pass.setBindGroup;
    const origDispatch = pass.dispatchWorkgroups.bind(pass);
    pass.dispatchWorkgroups = ((...args: Parameters<typeof origDispatch>) => {
      if (obs.failed !== undefined) return;
      obs.encodedDispatchBindings.push(boundGroup);
      obs.trace.push(['dispatchWorkgroups', ...args]);
      return origDispatch(...args);
    }) as typeof pass.dispatchWorkgroups;
    const origDispatchIndirect = pass.dispatchWorkgroupsIndirect.bind(pass);
    pass.dispatchWorkgroupsIndirect = ((...args: Parameters<typeof origDispatchIndirect>) => {
      if (obs.failed !== undefined) return;
      obs.encodedDispatchBindings.push(boundGroup);
      obs.trace.push(['dispatchWorkgroupsIndirect', ...args]);
      return origDispatchIndirect(...args);
    }) as typeof pass.dispatchWorkgroupsIndirect;
    return pass;
  };

  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu', {
    gpuDeviceObserver: {
      deviceCreated(dev) {
        nativeDevice = dev;
        const origCreateBuffer = dev.createBuffer.bind(dev);
        dev.createBuffer = ((desc: GPUBufferDescriptor) => {
          const buf = origCreateBuffer(desc);
          lastCreatedBuffer = buf;
          return buf;
        }) as typeof dev.createBuffer;
        const origCreateBindGroup = dev.createBindGroup.bind(dev);
        dev.createBindGroup = ((desc: GPUBindGroupDescriptor) => {
          const bg = origCreateBindGroup(desc);
          const mapped: BindGroupEntry[] = [];
          for (const entry of desc.entries) {
            const converted = toRhiBindGroupEntry(entry);
            if (converted !== undefined) mapped.push(converted);
          }
          bindGroupEntries.set(bg, mapped);
          return bg;
        }) as typeof dev.createBindGroup;
        const origCreateEncoder = dev.createCommandEncoder.bind(dev);
        dev.createCommandEncoder = ((desc?: GPUCommandEncoderDescriptor) => {
          const encoder = origCreateEncoder(desc);
          if (active === undefined) return encoder;
          const obs = active;
          const origBeginComputePass = encoder.beginComputePass.bind(encoder);
          encoder.beginComputePass = ((passDesc?: GPUComputePassDescriptor) => {
            obs.begins += 1;
            return wrapComputePass(origBeginComputePass(passDesc), obs);
          }) as typeof encoder.beginComputePass;
          return encoder;
        }) as typeof dev.createCommandEncoder;
        const origSubmit = dev.queue.submit.bind(dev.queue);
        dev.queue.submit = ((commandBuffers: Iterable<GPUCommandBuffer>) => {
          if (active?.failed !== undefined) return;
          return origSubmit(commandBuffers);
        }) as typeof dev.queue.submit;
      },
    },
  });
  if (nativeDevice === undefined) throw new Error('The kernel reported no WebGPU device');
  const rawDevice = nativeDevice;

  const trackedAssets: KernelAssetApi = {
    ...kernel.assets,
    createBuffer(desc) {
      lastCreatedBuffer = undefined;
      const res = kernel.assets.createBuffer(desc);
      if (res.ok && lastCreatedBuffer !== undefined) {
        gpuBuffers.set(res.value, lastCreatedBuffer);
      }
      return res;
    },
    destroyBuffer(id) {
      gpuBuffers.delete(id);
      return kernel.assets.destroyBuffer(id);
    },
  };

  const owner = createKernelVfxResourceOwner(trackedAssets, {
    extraBufferUsage: GPU_BUF_COPY_SRC,
  });

  const resolveGpuBuffer = (id: BufferId): GPUBuffer => {
    const buf = gpuBuffers.get(id);
    if (buf === undefined) throw new Error(`Missing tracked GPU buffer for Kernel BufferId ${id}`);
    return buf;
  };
  const resolveRhiBuffer = (id: BufferId): Buffer => resolveGpuBuffer(id) as unknown as Buffer;

  return {
    kernel,
    owner,
    resolveRhiBuffer,
    matchesBindings(entries, bindings) {
      if (entries === undefined || entries.length === 0) return false;
      for (const actual of entries) {
        if (actual.resource.kind !== 'buffer') return false;
        const expected = bindings.entries.find((e) => e.binding === actual.binding);
        if (expected === undefined) return false;
        const expectedBuf = gpuBuffers.get(expected.buffer.id) as unknown as Buffer | undefined;
        if (actual.resource.value.buffer !== expectedBuf) return false;
        if ((actual.resource.value.offset ?? 0) !== expected.offset) return false;
      }
      return true;
    },
    async readBuffers(buffers) {
      const entries = [...buffers.entries()];
      const totalSize = entries.reduce((sum, [, buf]) => sum + buf.size, 0);
      if (totalSize === 0) return new Map();
      const staging = rawDevice.createBuffer({
        size: Math.max(4, totalSize),
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      try {
        const encoder = rawDevice.createCommandEncoder();
        let offset = 0;
        for (const [, buf] of entries) {
          encoder.copyBufferToBuffer(resolveGpuBuffer(buf.id), 0, staging, offset, buf.size);
          offset += buf.size;
        }
        rawDevice.queue.submit([encoder.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        const bytes = new Uint8Array(staging.getMappedRange().slice(0));
        staging.unmap();
        const out = new Map<string, Uint8Array>();
        offset = 0;
        for (const [name, buf] of entries) {
          out.set(name, new Uint8Array(bytes.slice(offset, offset + buf.size)));
          offset += buf.size;
        }
        return out;
      } finally {
        staging.destroy();
      }
    },
    restoreBuffers(buffers, bytes) {
      for (const [name, data] of bytes) {
        const buf = buffers.get(name);
        if (buf === undefined) throw new Error(`Missing buffer '${name}' during restore`);
        rawDevice.queue.writeBuffer(
          resolveGpuBuffer(buf.id),
          0,
          data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        );
      }
    },
    run(graph, frame, options) {
      const obs: ActiveObservation = {
        begins: 0,
        trace: [],
        encodedDispatchBindings: [],
        ...(options?.failOnBindGroup === undefined
          ? {}
          : { failOnBindGroup: options.failOnBindGroup }),
        failMessage: options?.failMessage ?? 'Injected compute failure',
      };
      active = obs;
      try {
        const execRes = graph.execute(kernel, frame);
        if (obs.failed !== undefined) {
          return {
            result: err(new Error(obs.failed)),
            begins: obs.begins,
            trace: obs.trace,
            encodedDispatchBindings: obs.encodedDispatchBindings,
          };
        }
        return {
          result: execRes.ok ? ok(undefined) : err(execRes.error),
          begins: obs.begins,
          trace: obs.trace,
          encodedDispatchBindings: obs.encodedDispatchBindings,
        };
      } catch (error) {
        return {
          result: err(error),
          begins: obs.begins,
          trace: obs.trace,
          encodedDispatchBindings: obs.encodedDispatchBindings,
        };
      } finally {
        active = undefined;
      }
    },
    dispose() {
      owner.dispose();
      kernel.dispose();
      rawDevice.destroy();
    },
  };
}
