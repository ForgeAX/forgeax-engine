// biome-ignore-all lint/suspicious/noExplicitAny: stub mock objects at test boundary
// biome-ignore-all lint/style/noNonNullAssertion: test assertions guarded by expect

import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeTape } from '../protocol/codec';
import { type DebugGpuRecorder, instrumentGpuDevice } from '../recorder';
import { assembleTape } from '../recorder/assemble';
import { RecorderBootstrap } from '../recorder/bootstrap';
import { createStubGpuCanvasContext, createStubGpuDevice } from './helpers/stub-gpu-device';
import { recordedFrame } from './recorded-frame.fixture';

function setupRecorder(withSurface = false): {
  debugInst: DebugGpuRecorder;
  device: GPUDevice;
  surface: ReturnType<typeof createStubGpuCanvasContext> | undefined;
} {
  const device = createStubGpuDevice();
  const surface = withSurface ? createStubGpuCanvasContext(1280, 720) : undefined;
  const debugInst = instrumentGpuDevice(device, surface === undefined ? {} : { surface });
  return { debugInst, device, surface };
}

describe('B1: direct GPUDevice bootstrap recording', () => {
  it('registers created resources in bootstrapCreates and produces self-contained v7 tape', () => {
    const { debugInst, device } = setupRecorder();

    const buf = device.createBuffer({ size: 64, usage: 16 });
    expect(debugInst.bootstrapCreatesSize()).toBe(1);

    debugInst.arm(1);
    device.queue.writeBuffer(buf, 0, new Uint8Array([1, 2, 3, 4]));
    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst) as any;
    expect(tape).toBeDefined();
    expect(assembleTape(debugInst).unwrap().tape.header.eventCount).toBeGreaterThan(0);
    expect(tape).not.toHaveProperty('code');

    const prefixEvents = tape.events.filter((e: any) => e.kind === 'createBuffer');
    expect(prefixEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('bootstrapCreates preserved across arm cycles', () => {
    const { debugInst, device } = setupRecorder();

    device.createBuffer({ size: 64, usage: 16 });
    expect(debugInst.bootstrapCreatesSize()).toBe(1);

    debugInst.arm(1);
    debugInst.onFrameEnd();
    expect(debugInst.bootstrapCreatesSize()).toBe(1);

    debugInst.arm(1);
    device.createBuffer({ size: 128, usage: 16 });
    debugInst.onFrameEnd();
    expect(debugInst.bootstrapCreatesSize()).toBe(2);
  });

  it('adds a requested view format to a synthetic swapchain texture event', () => {
    const { debugInst, device, surface } = setupRecorder(true);
    surface!.configure({ device, format: 'bgra8unorm', usage: 23 });
    debugInst.arm(1);

    const swapchainTexture = surface!.getCurrentTexture();
    swapchainTexture.createView({ format: 'bgra8unorm-srgb' });

    const create = debugInst
      .bootstrapEvents()
      .find((event: any) => event.kind === 'createTexture' && event.origin === 'swapchain') as any;
    expect(create?.desc.viewFormats).toEqual(['bgra8unorm-srgb']);
  });
});

describe('B1: getTape inFrameHandleIds backward-refs (fix 2)', () => {
  it('persistent resource referenced by in-frame createBindGroup gets bootstrap prefix', () => {
    const { debugInst, device } = setupRecorder();

    const buf = device.createBuffer({ size: 64, usage: 16 });
    const bgl = device.createBindGroupLayout({ entries: [] });

    debugInst.arm(1);
    device.createBindGroup({
      layout: bgl,
      entries: [{ binding: 0, resource: { buffer: buf, offset: 0, size: 64 } }],
    });
    device.queue.writeBuffer(buf, 0, new Uint8Array([9, 0, 0, 0]));
    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst) as any;
    expect(tape).toBeDefined();
    expect(tape).not.toHaveProperty('code');
    expect(tape.events.filter((e: any) => e.kind === 'createBuffer').length).toBeGreaterThanOrEqual(
      1,
    );
  });

  it('pre-arm resource referenced ONLY by in-frame createBindGroup is prefixed', () => {
    const { debugInst, device } = setupRecorder();

    const buf = device.createBuffer({ size: 64, usage: 16 });
    const bgl = device.createBindGroupLayout({ entries: [] });

    debugInst.arm(1);
    device.createBindGroup({
      layout: bgl,
      entries: [{ binding: 0, resource: { buffer: buf, offset: 0, size: 64 } }],
    });
    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst) as any;
    expect(tape).toBeDefined();
    expect(tape).not.toHaveProperty('code');
    const bufferCreates = tape.events.filter((e: any) => e.kind === 'createBuffer');
    expect(bufferCreates.length).toBeGreaterThanOrEqual(1);
  });
});

function controlFinalization() {
  const registrations = new Map<object, { callback: (value: unknown) => void; value: unknown }[]>();
  const tokens = new Map<object, object>();
  vi.stubGlobal(
    'FinalizationRegistry',
    class {
      constructor(private readonly callback: (value: unknown) => void) {}
      register(target: object, value: unknown, token?: object) {
        const entries = registrations.get(target) ?? [];
        entries.push({ callback: this.callback, value });
        registrations.set(target, entries);
        if (token !== undefined) tokens.set(token, target);
      }
      unregister(token: object) {
        const target = tokens.get(token);
        if (target === undefined) return false;
        tokens.delete(token);
        registrations.delete(target);
        return true;
      }
    },
  );
  return (target: object) => {
    const entries = registrations.get(target) ?? [];
    registrations.delete(target);
    for (const entry of entries) entry.callback(entry.value);
  };
}

describe('recorder bootstrap lifetime', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('releases a collected bind group and its retired dependency closure', () => {
    const collect = controlFinalization();
    const { debugInst, device } = setupRecorder();
    const buffer = device.createBuffer({ size: 64, usage: 16 });
    const texture = device.createTexture({
      size: { width: 1, height: 1 },
      format: 'rgba8unorm',
      usage: 4,
    });
    const view = texture.createView({});
    const sampler = device.createSampler({});
    const layout = device.createBindGroupLayout({ entries: [] });
    const group = device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer } },
        { binding: 1, resource: view },
        { binding: 2, resource: sampler },
      ],
    });
    expect(debugInst.bootstrapCreatesSize()).toBe(6);

    buffer.destroy();
    texture.destroy();
    collect(view);
    collect(sampler);
    collect(layout);
    expect(debugInst.bootstrapCreatesSize()).toBe(6);
    expect(debugInst.bootstrapEvents().map((event) => event.kind)).toEqual([
      'createBuffer',
      'createTexture',
      'createTextureView',
      'createSampler',
      'createBindGroupLayout',
      'createBindGroup',
    ]);

    collect(group);
    expect(debugInst.bootstrapCreatesSize()).toBe(0);
  });

  it.each([
    'release',
    'rearm',
  ] as const)('retains a destroyed resource for its completed capture until %s', (cleanup) => {
    controlFinalization();
    const { debugInst, device } = setupRecorder();
    const buffer = device.createBuffer({ size: 64, usage: 16 });
    debugInst.arm(1);
    device.queue.writeBuffer(buffer, 0, new Uint8Array([7, 0, 0, 0]));
    buffer.destroy();
    debugInst.onFrameEnd();
    expect(debugInst.bootstrapCreatesSize()).toBe(1);
    const tape = recordedFrame(debugInst) as any;
    expect(tape).not.toHaveProperty('code');
    expect(tape.events.map((event: any) => event.kind)).toEqual([
      'createBuffer',
      'writeBuffer',
      'destroyBuffer',
      'frameMark',
    ]);

    const encoded = assembleTape(debugInst);
    expect(encoded.ok).toBe(true);
    if (cleanup === 'release') debugInst.releaseTape();
    else debugInst.arm(1);
    expect(debugInst.bootstrapCreatesSize()).toBe(0);
    if (!encoded.ok) return;
    expect(decodeTape(encoded.value.bytes).ok).toBe(true);
  });

  it('keeps captured collected creates until the tape releases them', () => {
    const collect = controlFinalization();
    const { debugInst, device } = setupRecorder();
    const layout = device.createBindGroupLayout({ entries: [] });
    debugInst.arm(1);
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    collect(layout);
    collect(pipelineLayout);
    debugInst.onFrameEnd();
    const tape = recordedFrame(debugInst) as any;
    expect(tape).not.toHaveProperty('code');
    expect(tape.events.map((event: any) => event.kind)).toEqual([
      'createBindGroupLayout',
      'createPipelineLayout',
      'frameMark',
    ]);
    debugInst.releaseTape();
    expect(debugInst.bootstrapCreatesSize()).toBe(0);
  });

  it('keeps diagnostic labels without retaining a resource just because its handle is mentioned', () => {
    const { debugInst, device } = setupRecorder();
    device.createBuffer({ size: 32, usage: 0x28 });
    const resource = debugInst.bootstrapEvents()[0];
    if (resource?.kind !== 'createBuffer') throw new Error('missing bootstrap buffer');
    debugInst.arm(1);
    debugInst.pushExternalEvent(resource);
    debugInst.pushExternalEvent({
      kind: 'createCommandEncoder',
      cmdHandleId: 'encoder:label-test',
    });
    debugInst.pushExternalEvent({
      kind: 'insertDebugMarker',
      cmdHandleId: 'encoder:label-test',
      markerLabel: resource.handleId,
    });
    debugInst.onFrameEnd();
    const tape = assembleTape(debugInst).unwrap().tape;
    expect(tape.events).toContainEqual(expect.objectContaining({ markerLabel: resource.handleId }));
    expect(tape.bootstrap.map((entry) => entry.handleId)).not.toContain(resource.handleId);
  });

  it('does not inspect unrelated recipes when an unreferenced buffer is destroyed', () => {
    const { debugInst, device } = setupRecorder();
    let reads = 0;
    for (let index = 0; index < 128; index++) {
      debugInst.pushExternalCreateEvent({}, 'sampler', {
        get kind() {
          reads++;
          return 'createSampler' as const;
        },
        handleId: '',
        desc: {},
      });
    }
    const buffer = device.createBuffer({ size: 64, usage: 16 });
    reads = 0;
    buffer.destroy();
    expect(reads).toBe(0);
    expect(debugInst.bootstrapCreatesSize()).toBe(128);
  });

  it('assembles a capture without revisiting unrelated live recipes', () => {
    const { debugInst, device } = setupRecorder();
    let reads = 0;
    const unrelated = {};
    debugInst.pushExternalCreateEvent(unrelated, 'sampler', {
      get kind() {
        reads++;
        return 'createSampler' as const;
      },
      handleId: '',
      desc: {},
    });
    const buffer = device.createBuffer({ size: 64, usage: 16 });
    debugInst.arm(1);
    device.queue.writeBuffer(buffer, 0, new Uint8Array([1, 2, 3, 4]));
    debugInst.onFrameEnd();
    reads = 0;
    const captured = assembleTape(debugInst).unwrap();
    expect(captured.tape.bootstrap.map((entry) => entry.kind)).toEqual(['buffer']);
    expect(reads).toBe(0);
  });

  it('isolates finalization from the lost device generation', () => {
    const collect = controlFinalization();
    const { debugInst, device } = setupRecorder();
    const oldSampler = device.createSampler({});
    debugInst.resetForDeviceLoss();
    device.createSampler({});
    collect(oldSampler);
    expect(debugInst.bootstrapCreatesSize()).toBe(1);
  });

  it('updates dependency ownership when the same recipe is patched', () => {
    const collect = controlFinalization();
    const owner = new RecorderBootstrap();
    const previous = {};
    const current = {};
    const group = {};
    owner.register('buffer:old', previous);
    owner.register('buffer:new', current);
    owner.register('bindGroup:child', group);
    owner.set('buffer:old', {
      kind: 'createBuffer',
      handleId: 'buffer:old',
      desc: { size: 64, usage: 16 },
    });
    owner.set('buffer:new', {
      kind: 'createBuffer',
      handleId: 'buffer:new',
      desc: { size: 64, usage: 16 },
    });
    const event = {
      kind: 'createBindGroup' as const,
      handleId: 'bindGroup:child',
      layoutHandleId: 'layout:missing',
      entries: [],
      resourceHandleIds: ['buffer:old'],
    };
    owner.set('bindGroup:child', event);
    collect(previous);
    expect(owner.get('buffer:old')).toBeDefined();
    event.resourceHandleIds[0] = 'buffer:new';
    owner.set('bindGroup:child', event);
    expect(owner.get('buffer:old')).toBeUndefined();
    collect(current);
    expect(owner.get('buffer:new')).toBeDefined();
    expect(owner.get('bindGroup:child')).toBe(event);
    collect(group);
    expect(owner.size).toBe(0);
  });

  it('detaches handed-off create recipes from later source changes', () => {
    const { debugInst } = setupRecorder();
    const event = { kind: 'createSampler' as const, handleId: '', desc: { label: 'first' } };
    debugInst.arm(1);
    debugInst.pushExternalCreateEvent({}, 'sampler', event);
    debugInst.onFrameEnd();
    const tape = recordedFrame(debugInst) as any;
    event.desc.label = 'later';
    expect(tape.events[0].desc.label).toBe('first');
  });

  it('captures render attachments as values and canonical handles without opaque objects', () => {
    const device = createStubGpuDevice();
    const beginRenderPass = vi.fn(() => ({ end: vi.fn() }) as unknown as GPURenderPassEncoder);
    device.createCommandEncoder = () =>
      ({
        beginRenderPass,
        finish: vi.fn(() => ({}) as GPUCommandBuffer),
      }) as unknown as GPUCommandEncoder;
    const debugInst = instrumentGpuDevice(device);

    const texture = device.createTexture({
      size: { width: 1, height: 1 },
      format: 'rgba8unorm',
      usage: 16,
    });
    const views = Array.from({ length: 3 }, () => {
      const view = texture.createView({});
      (view as unknown as { uncloneable?: () => void }).uncloneable = () => undefined;
      return view;
    });
    const clearValue = { r: 0.1, g: 0.2, b: 0.3, a: 1 };
    const descriptor: GPURenderPassDescriptor = {
      colorAttachments: [
        {
          view: views[0]!,
          resolveTarget: views[1]!,
          clearValue,
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: views[2]!,
        depthClearValue: 0,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
        stencilReadOnly: true,
      },
    };
    debugInst.arm(1);
    const encoder = device.createCommandEncoder();
    encoder.beginRenderPass(descriptor).end();
    encoder.finish();
    debugInst.onFrameEnd();
    const tape = recordedFrame(debugInst) as any;
    expect(tape).not.toHaveProperty('code');
    const event = tape.events.find((entry: any) => entry.kind === 'beginRenderPass');
    expect(event.desc.colorAttachments).toEqual([
      { clearValue, loadOp: 'clear', storeOp: 'store' },
    ]);
    expect(event.desc.depthStencilAttachment).toEqual({
      depthClearValue: 0,
      depthLoadOp: 'clear',
      depthStoreOp: 'store',
      stencilReadOnly: true,
    });
    const viewIds = tape.events
      .filter((entry: any) => entry.kind === 'createTextureView')
      .map((entry: any) => entry.resultHandleId);
    expect(event.colorAttachmentViewHandleIds).toEqual([viewIds[0]]);
    expect(event.colorAttachmentResolveTargetHandleIds).toEqual([viewIds[1]]);
    expect(event.depthStencilViewHandleId).toBe(viewIds[2]);
    expect(beginRenderPass).toHaveBeenCalledWith(descriptor);
    const captured = assembleTape(debugInst).unwrap();
    clearValue.r = 0.9;
    expect(event.desc.colorAttachments[0].clearValue.r).toBe(0.1);
    const capturedPass = decodeTape(captured.bytes)
      .unwrap()
      .events.find((entry) => entry.kind === 'beginRenderPass');
    expect(capturedPass?.desc.colorAttachments).toEqual([
      { clearValue: { ...clearValue, r: 0.1 }, loadOp: 'clear', storeOp: 'store' },
    ]);
  });

  it('keeps idle swapchain frames bounded while preserving preexisting resources on first capture', () => {
    const { debugInst, device, surface } = setupRecorder(true);
    surface!.configure({ device, format: 'bgra8unorm', usage: 23 });

    // Preexisting resource created before capture starts.
    const preBuf = device.createBuffer({ size: 64, usage: 0x48 });
    const preTex = device.createTexture({
      size: { width: 4, height: 4 },
      format: 'rgba8unorm',
      usage: 0x06,
    });
    const baselineCreates = debugInst.bootstrapCreatesSize();
    expect(baselineCreates).toBe(2);

    // Run 60 idle frames acquiring swapchain views and submitting commands.
    for (let frame = 0; frame < 60; frame += 1) {
      const swapTex = surface!.getCurrentTexture();
      const swapView = swapTex.createView({ format: 'bgra8unorm' });
      const enc = device.createCommandEncoder();
      enc
        .beginRenderPass({
          colorAttachments: [{ view: swapView, loadOp: 'clear', storeOp: 'store' }],
        })
        .end();
      device.queue.submit([enc.finish()]);
      debugInst.onFrameEnd();
    }

    // Idle frames must not grow bootstrapCreates, recorded events, or blobPool.
    expect(debugInst.bootstrapCreatesSize()).toBe(baselineCreates);
    expect(debugInst.getEvents()).toHaveLength(0);
    expect(debugInst.getBlobPool().size).toBe(0);

    // First active capture still captures preexisting resources + swapchain presentation.
    debugInst.arm(1).unwrap();
    device.queue.writeBuffer(preBuf, 0, new Uint8Array([1, 2, 3, 4]));
    device.queue.writeTexture(
      { texture: preTex },
      new Uint8Array(4 * 4 * 4),
      { bytesPerRow: 16, rowsPerImage: 4 },
      { width: 4, height: 4 },
    );
    const swapTex = surface!.getCurrentTexture();
    const swapView = swapTex.createView({ format: 'bgra8unorm' });
    const enc = device.createCommandEncoder();
    enc
      .beginRenderPass({
        colorAttachments: [{ view: swapView, loadOp: 'clear', storeOp: 'store' }],
      })
      .end();
    device.queue.submit([enc.finish()]);
    debugInst.onFrameEnd();

    const assembled = assembleTape(debugInst).unwrap();
    const decoded = decodeTape(assembled.bytes).unwrap();
    expect(decoded.bootstrap.some((r) => r.kind === 'buffer')).toBe(true);
    expect(
      decoded.bootstrap.some(
        (r) =>
          r.kind === 'texture' &&
          r.create.kind === 'createTexture' &&
          r.create.origin === 'swapchain',
      ),
    ).toBe(true);
    expect(decoded.bootstrap.some((r) => r.kind === 'texture-view')).toBe(true);
    expect(decoded.events.some((e) => e.kind === 'beginRenderPass')).toBe(true);
    expect(decoded.events.some((e) => e.kind === 'submit')).toBe(true);
  });

  it('lazily records a swapchain view created while idle when reused in a captured render pass', () => {
    const { debugInst, device, surface } = setupRecorder(true);
    surface!.configure({ device, format: 'bgra8unorm', usage: 23 });

    const swapTex = surface!.getCurrentTexture();
    const cachedSwapView = swapTex.createView({ format: 'bgra8unorm' });
    expect(debugInst.bootstrapCreatesSize()).toBe(0);

    debugInst.arm(1).unwrap();
    const enc = device.createCommandEncoder();
    enc
      .beginRenderPass({
        colorAttachments: [{ view: cachedSwapView, loadOp: 'clear', storeOp: 'store' }],
      })
      .end();
    device.queue.submit([enc.finish()]);
    debugInst.onFrameEnd();

    const decoded = decodeTape(assembleTape(debugInst).unwrap().bytes).unwrap();
    const pass = decoded.events.find((e) => e.kind === 'beginRenderPass');
    expect(pass?.kind).toBe('beginRenderPass');
    if (pass?.kind === 'beginRenderPass') {
      expect(pass.colorAttachmentViewHandleIds[0]).toBeTruthy();
    }
    expect(decoded.bootstrap.some((r) => r.kind === 'texture-view')).toBe(true);
  });
});
