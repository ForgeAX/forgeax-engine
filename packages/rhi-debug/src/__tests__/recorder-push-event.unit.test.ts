// biome-ignore-all lint/suspicious/noExplicitAny: stub types at test boundary
// biome-ignore-all lint/style/noNonNullAssertion: assertions guarded by expect.length checks

import { describe, expect, it } from 'vitest';
import { type DebugGpuRecorder, instrumentGpuDevice } from '../recorder';
import type {
  RhiCallEvent,
  RhiCallEventClearBuffer,
  RhiCallEventCopyBufferToBuffer,
  RhiCallEventDrawIndexedIndirect,
  RhiCallEventDrawIndirect,
  RhiCallEventInsertDebugMarker,
  RhiCallEventPassInsertDebugMarker,
  RhiCallEventPassPushDebugGroup,
  RhiCallEventPushDebugGroup,
  RhiCallEventSetBlendConstant,
  RhiCallEventSetScissorRect,
  RhiCallEventSetViewport,
} from '../types';
import { createStubGpuDevice } from './helpers/stub-gpu-device';
import { recordedFrame } from './recorded-frame.fixture';

function buildAndArm(): { debugInst: DebugGpuRecorder; device: GPUDevice } {
  const device = createStubGpuDevice();
  const debugInst = instrumentGpuDevice(device);
  debugInst.arm(1);
  return { debugInst, device };
}

function finalizeAndGetEvents(debugInst: DebugGpuRecorder): readonly RhiCallEvent[] {
  debugInst.onFrameEnd();
  const tape = recordedFrame(debugInst) as any;
  if (tape?.events) return tape.events as readonly RhiCallEvent[];
  throw new Error('recordedFrame() returned no events');
}

function findEventsOfKind(events: readonly RhiCallEvent[], kind: string): RhiCallEvent[] {
  return events.filter((e) => e.kind === kind);
}

describe('w8: AC-03 silent pass-through commands (7 total)', () => {
  it('copyBufferToBuffer pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const bufA = device.createBuffer({ size: 16, usage: 1 });
    const bufB = device.createBuffer({ size: 16, usage: 2 });

    enc.copyBufferToBuffer(bufA, 0, bufB, 0, 16);
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const copyEvents = findEventsOfKind(events, 'copyBufferToBuffer');
    expect(copyEvents.length).toBe(1);
    const ev = copyEvents[0] as RhiCallEventCopyBufferToBuffer;
    expect(ev.sourceHandleId).toBeDefined();
    expect(ev.destinationHandleId).toBeDefined();
    expect(ev.size).toBe(16);
  });

  it('copyBufferToTexture pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const buf = device.createBuffer({ size: 64, usage: 1 });
    const tex = device.createTexture({
      size: { width: 4, height: 4 },
      format: 'rgba8unorm',
      usage: 8,
    });

    enc.copyBufferToTexture(
      { buffer: buf, bytesPerRow: 16, rowsPerImage: 4 },
      { texture: tex, mipLevel: 0 },
      { width: 4, height: 4 },
    );
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    expect(findEventsOfKind(events, 'copyBufferToTexture')).toHaveLength(1);
  });

  it('copyTextureToBuffer pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const tex = device.createTexture({
      size: { width: 4, height: 4 },
      format: 'rgba8unorm',
      usage: 9,
    });
    const buf = device.createBuffer({ size: 64, usage: 2 });

    enc.copyTextureToBuffer(
      { texture: tex, mipLevel: 0 },
      { buffer: buf, bytesPerRow: 16, rowsPerImage: 4 },
      { width: 4, height: 4 },
    );
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    expect(findEventsOfKind(events, 'copyTextureToBuffer')).toHaveLength(1);
  });

  it('copyTextureToTexture pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const texA = device.createTexture({
      size: { width: 4, height: 4 },
      format: 'rgba8unorm',
      usage: 9,
    });
    const texB = device.createTexture({
      size: { width: 4, height: 4 },
      format: 'rgba8unorm',
      usage: 8,
    });

    enc.copyTextureToTexture(
      { texture: texA, mipLevel: 0 },
      { texture: texB, mipLevel: 0 },
      { width: 4, height: 4 },
    );
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    expect(findEventsOfKind(events, 'copyTextureToTexture')).toHaveLength(1);
  });

  it('clearBuffer pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const buf = device.createBuffer({ size: 64, usage: 1 });

    enc.clearBuffer(buf, 0, 64);
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const clearEvents = findEventsOfKind(events, 'clearBuffer');
    expect(clearEvents.length).toBe(1);
    const ev = clearEvents[0] as RhiCallEventClearBuffer;
    expect(ev.handleId).toBeDefined();
  });

  it('setViewport pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [] });
    pass.setViewport(0, 0, 800, 600, 0, 1);
    pass.end();
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const vpEvents = findEventsOfKind(events, 'setViewport');
    expect(vpEvents.length).toBe(1);
    const ev = vpEvents[0] as RhiCallEventSetViewport;
    expect(ev.w).toBe(800);
    expect(ev.h).toBe(600);
  });

  it('setScissorRect pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [] });
    pass.setScissorRect(0, 0, 800, 600);
    pass.end();
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const scEvents = findEventsOfKind(events, 'setScissorRect');
    expect(scEvents.length).toBe(1);
    const ev = scEvents[0] as RhiCallEventSetScissorRect;
    expect(ev.w).toBe(800);
    expect(ev.h).toBe(600);
  });
});

describe('w8: AC-04 encoder-level debug group (3 total)', () => {
  it('pushDebugGroup on encoder produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    enc.pushDebugGroup('test-group');
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const pdgEvents = findEventsOfKind(events, 'pushDebugGroup');
    expect(pdgEvents.length).toBe(1);
    expect((pdgEvents[0] as RhiCallEventPushDebugGroup).groupLabel).toBe('test-group');
  });

  it('popDebugGroup on encoder produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    enc.popDebugGroup();
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    expect(findEventsOfKind(events, 'popDebugGroup')).toHaveLength(1);
  });

  it('insertDebugMarker on encoder produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    enc.insertDebugMarker('marker-1');
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const idmEvents = findEventsOfKind(events, 'insertDebugMarker');
    expect(idmEvents.length).toBe(1);
    expect((idmEvents[0] as RhiCallEventInsertDebugMarker).markerLabel).toBe('marker-1');
  });
});

describe('w8: AC-05 new events (6 total)', () => {
  it('setBlendConstant pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [] });
    pass.setBlendConstant([0.1, 0.2, 0.3, 0.4]);
    pass.end();
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const bcEvents = findEventsOfKind(events, 'setBlendConstant');
    expect(bcEvents.length).toBe(1);
    expect((bcEvents[0] as RhiCallEventSetBlendConstant).color).toEqual([0.1, 0.2, 0.3, 0.4]);
  });

  it('drawIndirect pushEvent produces event kind + indirectBufferHandleId in tape', () => {
    const { debugInst, device } = buildAndArm();
    const indirectBuf = device.createBuffer({ size: 20, usage: 256 });
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [] });
    pass.drawIndirect(indirectBuf, 0);
    pass.end();
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const diEvents = findEventsOfKind(events, 'drawIndirect');
    expect(diEvents.length).toBe(1);
    const ev = diEvents[0] as RhiCallEventDrawIndirect;
    expect(ev.indirectBufferHandleId.length).toBeGreaterThan(0);
    expect(ev.indirectOffset).toBe(0);
  });

  it('drawIndexedIndirect pushEvent produces event kind + indirectBufferHandleId in tape', () => {
    const { debugInst, device } = buildAndArm();
    const indirectBuf = device.createBuffer({ size: 20, usage: 256 });
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [] });
    pass.drawIndexedIndirect(indirectBuf, 0);
    pass.end();
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const diiEvents = findEventsOfKind(events, 'drawIndexedIndirect');
    expect(diiEvents.length).toBe(1);
    const ev = diiEvents[0] as RhiCallEventDrawIndexedIndirect;
    expect(ev.indirectBufferHandleId.length).toBeGreaterThan(0);
    expect(ev.indirectOffset).toBe(0);
  });

  it('passPushDebugGroup pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [] });
    pass.pushDebugGroup('pass-group');
    pass.end();
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const ppdgEvents = findEventsOfKind(events, 'passPushDebugGroup');
    expect(ppdgEvents.length).toBe(1);
    const ev = ppdgEvents[0] as RhiCallEventPassPushDebugGroup;
    expect(ev.groupLabel).toBe('pass-group');
    expect(ev.passHandleId).toBeDefined();
  });

  it('passPopDebugGroup pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [] });
    pass.popDebugGroup();
    pass.end();
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    expect(findEventsOfKind(events, 'passPopDebugGroup')).toHaveLength(1);
  });

  it('passInsertDebugMarker pushEvent produces event kind in tape', () => {
    const { debugInst, device } = buildAndArm();
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [] });
    pass.insertDebugMarker('pass-marker');
    pass.end();
    device.queue.submit([enc.finish()]);

    const events = finalizeAndGetEvents(debugInst);
    const pidmEvents = findEventsOfKind(events, 'passInsertDebugMarker');
    expect(pidmEvents.length).toBe(1);
    const ev = pidmEvents[0] as RhiCallEventPassInsertDebugMarker;
    expect(ev.markerLabel).toBe('pass-marker');
    expect(ev.passHandleId).toBeDefined();
  });
});

describe('writeTexture blob capture', () => {
  it('records exactly the uploaded subarray of a packed mip chain', () => {
    const { debugInst, device } = buildAndArm();
    const tex = device.createTexture({
      size: { width: 2, height: 2 },
      format: 'rgba8unorm',
      usage: 2,
      mipLevelCount: 2,
    });
    const packed = new Uint8Array(20);
    packed.fill(1, 0, 16);
    packed.fill(9, 16, 20);
    device.queue.writeTexture(
      { texture: tex, mipLevel: 0 },
      packed.subarray(0, 16),
      { offset: 0, bytesPerRow: 8, rowsPerImage: 2 },
      { width: 2, height: 2 },
    );
    device.queue.writeTexture(
      { texture: tex, mipLevel: 1 },
      packed.subarray(16, 20),
      { offset: 0, bytesPerRow: 4, rowsPerImage: 1 },
      { width: 1, height: 1 },
    );
    debugInst.onFrameEnd();
    const tape = recordedFrame(debugInst) as any;
    const writes = findEventsOfKind(tape.events, 'writeTexture') as any[];
    expect(writes).toHaveLength(2);
    const pool = debugInst.getBlobPool();
    const bytesOf = (hash: string) => [...new Uint8Array(pool.get(hash)!)];
    expect(bytesOf(writes[0].dataHash)).toEqual(new Array(16).fill(1));
    expect(bytesOf(writes[1].dataHash)).toEqual([9, 9, 9, 9]);
  });
});
