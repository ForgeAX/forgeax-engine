import type {
  Buffer,
  CommandBuffer,
  MappedBuffer,
  QuerySet,
  RenderPassDescriptor,
  RhiCommandEncoder,
  RhiDevice,
  RhiRenderPassEncoder,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import { err, ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  BINDING_KIND_SAMPLER,
  BINDING_KIND_TEXTURE,
  BINDING_KIND_UNIFORM_SLICE,
  PHYS_BEGIN_COMPUTE_PASS,
  PHYS_BEGIN_RENDER_PASS,
  PHYS_DEF_BINDING_SET,
  PHYS_DRAW_FULLSCREEN,
  PHYS_END_COMPUTE_PASS,
  PHYS_END_RENDER_PASS,
} from '../command-stream.js';
import {
  RhiPhysicalExecutor,
  type RhiReplayFrameTimingHandle,
  registerRhiReplayHooks,
  unregisterRhiReplayHooks,
} from '../rhi-replay.js';

function packHdr(opcode: number, wordLen: number): number {
  return ((wordLen << 16) | (opcode & 0xffff)) >>> 0;
}

function buildTwoPassStream(): Uint32Array {
  return new Uint32Array([
    packHdr(PHYS_BEGIN_RENDER_PASS, 3),
    1,
    0,
    packHdr(PHYS_END_RENDER_PASS, 1),
    packHdr(PHYS_BEGIN_COMPUTE_PASS, 2),
    2,
    packHdr(PHYS_END_COMPUTE_PASS, 1),
  ]);
}

function makeTimingMockDevice(options?: {
  readonly backendKind?: 'webgpu' | 'wgpu-webgl2';
  readonly timestampQuery?: boolean;
  readonly timestampPeriodNanoseconds?: number | null;
  readonly ticks?: readonly bigint[];
}) {
  const timestampQuery = options?.timestampQuery ?? true;
  const period =
    options?.timestampPeriodNanoseconds !== undefined
      ? options.timestampPeriodNanoseconds
      : timestampQuery
        ? 10
        : null;
  const ticks = options?.ticks ?? [100n, 350n, 500n, 900n];
  const submitted: CommandBuffer[] = [];
  const renderPassDescs: RenderPassDescriptor[] = [];
  const computePassDescs: Record<string, unknown>[] = [];
  const resolvedQueries: Array<{ firstQuery: number; queryCount: number }> = [];
  const destroyedQuerySets: QuerySet[] = [];
  const destroyedBuffers: Buffer[] = [];
  const setBindGroupCalls: Array<{ readonly index: number; readonly bg: unknown }> = [];
  let createdPipelineLayout: unknown = 'UNSET';
  let createdBglEntries: unknown[] = [];

  const makeBuffer = (size: number, usage: number, label?: string): Buffer => {
    const rawBytes = new ArrayBuffer(size);
    const dv = new DataView(rawBytes);
    for (let i = 0; i < ticks.length && (i + 1) * 8 <= size; i++) {
      dv.setBigUint64(i * 8, ticks[i] as bigint, true);
    }
    const buf = {
      label,
      size,
      usage,
      mapAsync: vi.fn(async () =>
        ok({
          getMappedRange: (_offset?: number, len?: number) => ok(rawBytes.slice(0, len ?? size)),
          unmap: vi.fn(),
        } as unknown as MappedBuffer),
      ),
    } as unknown as Buffer;
    return buf;
  };

  const device: RhiDevice = {
    caps: {
      backendKind: options?.backendKind ?? 'webgpu',
      compute: true,
      storageBuffer: false,
      indirectDrawing: false,
      firstInstanceIndirect: false,
      rayQuery: false,
      timestampQuery,
      timestampPeriodNanoseconds: period,
      maxColorAttachments: 4,
      maxTextureDimension2D: 8192,
      maxUniformBufferBindingSize: 65536,
      maxStorageBufferBindingSize: 0,
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
    },
    features: new Set(timestampQuery ? ['timestamp-query'] : []),
    limits: {},
    queue: {
      submit: vi.fn((cmds: readonly CommandBuffer[]) => {
        submitted.push(...cmds);
        return ok(undefined);
      }),
      writeBuffer: vi.fn(() => ok(undefined)),
      writeTexture: vi.fn(() => ok(undefined)),
      onSubmittedWorkDone: vi.fn(async () => undefined),
    },
    createBuffer: vi.fn((desc: { label?: string; size: number; usage: number }) =>
      ok(makeBuffer(desc.size, desc.usage, desc.label)),
    ),
    destroyBuffer: vi.fn((buf: Buffer) => {
      destroyedBuffers.push(buf);
      return ok(undefined);
    }),
    createTexture: vi.fn(() => ok({} as Texture)),
    destroyTexture: vi.fn(() => ok(undefined)),
    createTextureView: vi.fn(() => ok({} as TextureView)),
    createSampler: vi.fn(() => ok({} as never)),
    createShaderModule: vi.fn(async () => ok({} as never)),
    createBindGroupLayout: vi.fn((desc: { entries?: unknown[] }) => {
      createdBglEntries = [...(desc.entries ?? [])];
      return ok({ __tag: 'bgl' } as never);
    }),
    createPipelineLayout: vi.fn(() => ok({ __tag: 'pl' } as never)),
    createBindGroup: vi.fn(() => ok({ __tag: 'bg' } as never)),
    createRenderPipeline: vi.fn((desc: { layout?: unknown }) => {
      createdPipelineLayout = desc.layout;
      if (options?.backendKind === 'wgpu-webgl2') {
        return ok({} as never);
      }
      return ok({ getBindGroupLayout: () => ({}) } as never);
    }),
    createComputePipeline: vi.fn(() => ok({ getBindGroupLayout: () => ({}) } as never)),
    createQuerySet: vi.fn((desc: { type: string; count: number }) => {
      if (desc.type === 'timestamp' && !timestampQuery) {
        return err({ code: 'feature-not-enabled', hint: 'no timestamp-query' } as never);
      }
      return ok({ type: desc.type, count: desc.count } as unknown as QuerySet);
    }),
    destroyQuerySet: vi.fn((qs: QuerySet) => {
      destroyedQuerySets.push(qs);
      return ok(undefined);
    }),
    createCommandEncoder: vi.fn(() => {
      const encoder: RhiCommandEncoder = {
        beginRenderPass: vi.fn((desc: RenderPassDescriptor) => {
          renderPassDescs.push(desc);
          return {
            setPipeline: vi.fn(),
            setBindGroup: vi.fn((index: number, bg: unknown) => {
              setBindGroupCalls.push({ index, bg });
            }),
            setVertexBuffer: vi.fn(),
            setIndexBuffer: vi.fn(),
            setViewport: vi.fn(),
            setScissorRect: vi.fn(),
            setStencilReference: vi.fn(),
            draw: vi.fn(),
            drawIndexed: vi.fn(),
            drawIndirect: vi.fn(),
            drawIndexedIndirect: vi.fn(),
            end: vi.fn(),
          } as unknown as RhiRenderPassEncoder;
        }),
        beginComputePass: vi.fn((desc?: Record<string, unknown>) => {
          computePassDescs.push(desc ?? {});
          return {
            setPipeline: vi.fn(),
            setBindGroup: vi.fn((index: number, bg: unknown) => {
              setBindGroupCalls.push({ index, bg });
            }),
            dispatchWorkgroups: vi.fn(),
            dispatchWorkgroupsIndirect: vi.fn(),
            end: vi.fn(),
          } as never;
        }),
        copyBufferToBuffer: vi.fn(() => ok(undefined)),
        copyBufferToTexture: vi.fn(() => ok(undefined)),
        copyTextureToBuffer: vi.fn(() => ok(undefined)),
        copyTextureToTexture: vi.fn(() => ok(undefined)),
        clearBuffer: vi.fn(() => ok(undefined)),
        resolveQuerySet: vi.fn((_qs, firstQuery: number, queryCount: number) => {
          resolvedQueries.push({ firstQuery, queryCount });
          return ok(undefined);
        }),
        finish: vi.fn(() => ok({} as CommandBuffer)),
      };
      return ok(encoder);
    }),
    lost: new Promise(() => undefined),
  } as unknown as RhiDevice;

  return {
    device,
    submitted,
    renderPassDescs,
    computePassDescs,
    resolvedQueries,
    destroyedQuerySets,
    destroyedBuffers,
    setBindGroupCalls,
    getCreatedPipelineLayout: () => createdPipelineLayout,
    getCreatedBglEntries: () => createdBglEntries,
  };
}

describe('RhiPhysicalExecutor instrumentation and GPU pass timing', () => {
  it('invokes beforeSubmit and aborts queue.submit on injected submit fault', () => {
    const mock = makeTimingMockDevice({ timestampQuery: false });
    const executor = new RhiPhysicalExecutor(mock.device);
    const onFrameBoundary = vi.fn();
    let rejectNext = true;

    registerRhiReplayHooks(mock.device, {
      beforeSubmit: () =>
        rejectNext
          ? { code: 'queue-submit-failed', hint: 'injected submit fault for test' }
          : undefined,
      onFrameBoundary,
    });

    const failed = executor.executePhysicalStream(buildTwoPassStream(), new Uint8Array(0));
    expect(failed.ok).toBe(false);
    expect(mock.submitted.length).toBe(0);
    expect(onFrameBoundary).not.toHaveBeenCalled();

    rejectNext = false;
    const passed = executor.executePhysicalStream(buildTwoPassStream(), new Uint8Array(0));
    expect(passed.ok).toBe(true);
    expect(mock.submitted.length).toBe(1);
    expect(onFrameBoundary).toHaveBeenCalledTimes(1);

    unregisterRhiReplayHooks(mock.device);
    executor.dispose();
  });

  it('records render and compute pass timestampWrites, resolves queries, and decodes nanoseconds', async () => {
    const mock = makeTimingMockDevice({
      timestampQuery: true,
      timestampPeriodNanoseconds: 10,
      ticks: [100n, 350n, 500n, 500n],
    });
    const executor = new RhiPhysicalExecutor(mock.device);
    const handles: RhiReplayFrameTimingHandle[] = [];

    registerRhiReplayHooks(mock.device, {
      gpuPassTiming: {
        maxPassesPerFrame: 8,
        maxFramesInFlight: 2,
        onFrameTimingCapture: (h) => handles.push(h),
      },
    });

    const res = executor.executePhysicalStream(buildTwoPassStream(), new Uint8Array(0));
    expect(res.ok).toBe(true);
    expect(mock.renderPassDescs[0]?.timestampWrites).toEqual({
      querySet: expect.anything(),
      beginningOfPassWriteIndex: 0,
      endOfPassWriteIndex: 1,
    });
    expect(mock.computePassDescs[0]?.timestampWrites).toEqual({
      querySet: expect.anything(),
      beginningOfPassWriteIndex: 2,
      endOfPassWriteIndex: 3,
    });
    expect(mock.resolvedQueries).toEqual([{ firstQuery: 0, queryCount: 4 }]);
    expect(handles.length).toBe(1);

    const firstHandle = handles[0];
    expect(firstHandle).toBeDefined();
    if (firstHandle === undefined) return;
    const decoded = await firstHandle.resolve();
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.value.timestampPeriodNanoseconds).toBe(10);
      expect(decoded.value.droppedPassCount).toBe(0);
      expect(decoded.value.passes).toEqual([
        {
          labelId: 1,
          passKind: 'raster',
          executionIndex: 0,
          beginningTick: 100n,
          endTick: 350n,
          durationNanoseconds: 2500,
          equalTicks: false,
          invertedTicks: false,
        },
        {
          labelId: 2,
          passKind: 'compute',
          executionIndex: 1,
          beginningTick: 500n,
          endTick: 500n,
          durationNanoseconds: 0,
          equalTicks: true,
          invertedTicks: false,
        },
      ]);
    }

    unregisterRhiReplayHooks(mock.device);
    executor.dispose();
    expect(mock.destroyedQuerySets.length).toBe(2);
    const destroyedTimingBuffers = mock.destroyedBuffers.filter((b) =>
      String((b as unknown as { label?: string }).label ?? '').startsWith('kernel.timing.'),
    );
    expect(destroyedTimingBuffers.length).toBe(4);
  });

  it('reports droppedPassCount when passes exceed maxPassesPerFrame and exhausts in-flight slots safely', async () => {
    const mock = makeTimingMockDevice({ timestampQuery: true, timestampPeriodNanoseconds: 1 });
    const executor = new RhiPhysicalExecutor(mock.device);
    const handles: RhiReplayFrameTimingHandle[] = [];

    registerRhiReplayHooks(mock.device, {
      gpuPassTiming: {
        maxPassesPerFrame: 1,
        maxFramesInFlight: 1,
        onFrameTimingCapture: (h) => handles.push(h),
      },
    });

    expect(executor.executePhysicalStream(buildTwoPassStream(), new Uint8Array(0)).ok).toBe(true);
    expect(executor.executePhysicalStream(buildTwoPassStream(), new Uint8Array(0)).ok).toBe(true);
    expect(handles.length).toBe(2);

    const [h0, h1] = handles;
    expect(h0).toBeDefined();
    expect(h1).toBeDefined();
    if (h0 === undefined || h1 === undefined) return;
    const second = await h1.resolve();
    expect(second.ok).toBe(false);

    const first = await h0.resolve();
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value.passes.length).toBe(1);
      expect(first.value.droppedPassCount).toBe(1);
    }

    // Slot was freed once first resolved; a third submit acquires it cleanly.
    expect(executor.executePhysicalStream(buildTwoPassStream(), new Uint8Array(0)).ok).toBe(true);
    const h2 = handles[2];
    expect(h2).toBeDefined();
    if (h2 === undefined) return;
    const third = await h2.resolve();
    expect(third.ok).toBe(true);

    unregisterRhiReplayHooks(mock.device);
    executor.dispose();
  });

  it('omits auto pipeline layout string on wgpu-webgl2 backend devices', () => {
    const mock = makeTimingMockDevice({ backendKind: 'wgpu-webgl2', timestampQuery: false });
    const executor = new RhiPhysicalExecutor(mock.device, () => ok({} as never));
    const shaderRes = executor.registerShaderProgram(1, {
      code: '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4(0.0); } @fragment fn fs_main() -> @location(0) vec4<f32> { return vec4(1.0); }',
      layoutFamilyId: 0,
      colorFormats: ['rgba8unorm'],
    });
    expect(shaderRes.ok).toBe(true);
    // Trigger direct pipeline creation via executeDirectCustomDraw (returns ok after creating pipeline).
    executor.executeDirectCustomDraw({
      shaderId: 1,
      meshId: 999,
      colorTargets: [],
      clearColorOp: 'load',
      clearColor: [0, 0, 0, 1],
      indexCount: 0,
      firstIndex: 0,
      baseVertex: 0,
      vertexCount: 0,
      firstVertex: 0,
      isUint32Index: false,
    });
    expect(mock.getCreatedPipelineLayout()).toBeUndefined();
    executor.dispose();
  });

  it('derives explicit group-0 BindGroupLayout and binds group 0 on wgpu-webgl2 fullscreen draws without getBindGroupLayout', () => {
    const mock = makeTimingMockDevice({ backendKind: 'wgpu-webgl2', timestampQuery: false });
    const executor = new RhiPhysicalExecutor(mock.device, () => ok({} as never));
    expect(executor.createTexture(1, { width: 4, height: 4, format: 'rgba8unorm' }).ok).toBe(true);
    expect(executor.createSampler(1, {}).ok).toBe(true);
    expect(
      executor.registerShaderProgram(2, {
        label: 'standard.tonemap-output',
        code: [
          '@group(0) @binding(0) var t_hdr: texture_2d<f32>;',
          '@group(0) @binding(1) var s_hdr: sampler;',
          '@group(0) @binding(2) var<uniform> u_out: vec4<f32>;',
          '@vertex fn vs_main() -> @builtin(position) vec4<f32> { return vec4(0.0); }',
          '@fragment fn fs_main() -> @location(0) vec4<f32> { return u_out; }',
        ].join('\n'),
        layoutFamilyId: 0,
        colorFormats: ['rgba8unorm'],
      }).ok,
    ).toBe(true);

    const stream = new Uint32Array([
      packHdr(PHYS_DEF_BINDING_SET, 12),
      10,
      3,
      (BINDING_KIND_TEXTURE << 16) | 0,
      1,
      0,
      (BINDING_KIND_SAMPLER << 16) | 1,
      1,
      0,
      (BINDING_KIND_UNIFORM_SLICE << 16) | 2,
      0,
      16,
      packHdr(PHYS_BEGIN_RENDER_PASS, 3),
      1,
      0,
      packHdr(PHYS_DRAW_FULLSCREEN, 3),
      2,
      10,
      packHdr(PHYS_END_RENDER_PASS, 1),
    ]);

    const res = executor.executePhysicalStream(stream, new Uint8Array(16));
    expect(res.ok).toBe(true);
    expect(mock.getCreatedPipelineLayout()).toEqual({ __tag: 'pl' });
    expect(mock.getCreatedBglEntries()).toHaveLength(3);
    expect(mock.setBindGroupCalls).toContainEqual({ index: 0, bg: { __tag: 'bg' } });
    executor.dispose();
  });
});
