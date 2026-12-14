// biome-ignore-all lint/suspicious/noExplicitAny: stub mock objects at test boundary

import { describe, expect, it } from 'vitest';
import type { RhiDebugError } from '../errors';
import { type DebugGpuRecorder, instrumentGpuDevice } from '../recorder';
import type { HandleId } from '../types';
import { createStubGpuDevice } from './helpers/stub-gpu-device';
import { recordedFrame } from './recorded-frame.fixture';

function setupRecorder(): { debugInst: DebugGpuRecorder; device: GPUDevice } {
  const device = createStubGpuDevice();
  const debugInst = instrumentGpuDevice(device);
  return { debugInst, device };
}

describe('B2: getTape dangling handle fail-fast (AC-04)', () => {
  it('returns tape-invalid for orphan passHandleId in endRenderPass', () => {
    const { debugInst } = setupRecorder();

    debugInst.arm(1);
    const orphanPassId = 'renderPass:orphan' as HandleId;
    debugInst.pushExternalEvent({
      kind: 'createCommandEncoder',
      cmdHandleId: 'encoder:valid',
      desc: { label: orphanPassId },
    });
    const referencingIndex = debugInst.getEvents().length;
    debugInst.pushExternalEvent({
      kind: 'endRenderPass',
      passHandleId: orphanPassId,
    } as any);

    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).toHaveProperty('code', 'tape-invalid');

    const error = tape as RhiDebugError;
    expect(error.code).toBe('tape-invalid');
    expect(error.detail).toMatchObject({ handleId: orphanPassId, eventIndex: referencingIndex });
  });

  it('returns tape-invalid for orphan passHandleId in draw', () => {
    const { debugInst } = setupRecorder();
    debugInst.arm(1);

    const orphanPassId = 'renderPass:orphan' as HandleId;
    debugInst.pushExternalEvent({
      kind: 'draw',
      passHandleId: orphanPassId,
      vertexCount: 3,
      instanceCount: 1,
      firstVertex: 0,
      firstInstance: 0,
    } as any);

    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).toHaveProperty('code', 'tape-invalid');
    expect((tape as RhiDebugError).detail).toMatchObject({ handleId: orphanPassId });
  });

  it('returns tape-invalid for orphan cmdHandleId in finish', () => {
    const { debugInst } = setupRecorder();
    debugInst.arm(1);

    const orphanCmdId = 'commandEncoder:orphan' as HandleId;
    debugInst.pushExternalEvent({
      kind: 'finish',
      cmdHandleId: orphanCmdId,
    } as any);

    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).toHaveProperty('code', 'tape-invalid');
    expect((tape as RhiDebugError).detail).toMatchObject({ handleId: orphanCmdId });
  });

  it('returns tape-invalid for orphan cmdHandleId in submit', () => {
    const { debugInst } = setupRecorder();
    debugInst.arm(1);

    const orphanCmdId = 'commandEncoder:orphan' as HandleId;
    debugInst.pushExternalEvent({
      kind: 'submit',
      cmdHandleIds: [orphanCmdId],
    } as any);

    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).toHaveProperty('code', 'tape-invalid');
    expect((tape as RhiDebugError).detail).toMatchObject({ handleId: orphanCmdId });
  });

  it('returns tape-invalid for orphan cmdHandleId in beginRenderPass', () => {
    const { debugInst } = setupRecorder();
    debugInst.arm(1);

    const orphanCmdId = 'commandEncoder:orphan' as HandleId;
    debugInst.pushExternalEvent({
      kind: 'beginRenderPass',
      cmdHandleId: orphanCmdId,
      passHandleId: 'renderPass:valid' as HandleId,
      colorAttachmentViewHandleIds: [],
      desc: { colorAttachments: [] },
    } as any);

    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).toHaveProperty('code', 'tape-invalid');
    expect((tape as RhiDebugError).detail).toMatchObject({ handleId: orphanCmdId });
  });

  it('returns tape-invalid for orphan handle in setPipeline', () => {
    const { debugInst } = setupRecorder();
    debugInst.arm(1);

    debugInst.pushExternalEvent({
      kind: 'setPipeline',
      passHandleId: 'renderPass:orphan' as HandleId,
      pipelineHandleId: 'renderPipeline:ghost' as HandleId,
    } as any);

    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).toHaveProperty('code', 'tape-invalid');
  });

  it('returns tape-invalid for orphan handle in pushDebugGroup', () => {
    const { debugInst } = setupRecorder();
    debugInst.arm(1);

    const orphanCmdId = 'commandEncoder:orphan' as HandleId;
    debugInst.pushExternalEvent({
      kind: 'pushDebugGroup',
      cmdHandleId: orphanCmdId,
      groupLabel: 'test',
    } as any);

    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).toHaveProperty('code', 'tape-invalid');
    expect((tape as RhiDebugError).detail).toMatchObject({ handleId: orphanCmdId });
  });
});

describe('B2: legitimate tape production (known-good paths)', () => {
  it('returns a valid Tape when all references resolve through bootstrapCreates', () => {
    const { debugInst, device } = setupRecorder();

    const buf = device.createBuffer({ size: 64, usage: 16 });
    debugInst.arm(1);
    device.queue.writeBuffer(buf, 0, new Uint8Array([1, 0, 0, 0]));
    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).not.toHaveProperty('code');
    expect(tape).toHaveProperty('events');
  });

  it('does not flag handles declared in-frame by create* events', () => {
    const { debugInst, device } = setupRecorder();

    debugInst.arm(1);
    const buf = device.createBuffer({ size: 64, usage: 16 });
    device.queue.writeBuffer(buf, 0, new Uint8Array([1, 0, 0, 0]));
    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).not.toHaveProperty('code');
    expect(tape).toHaveProperty('events');
  });
});

describe('B2: R-3 in-frame transient handle exemption (anti-regression)', () => {
  it('does not falsely flag pass+capture chain from instrumented device', () => {
    const { debugInst, device } = setupRecorder();
    debugInst.arm(1);

    const cmdEnc = device.createCommandEncoder();
    const pass = cmdEnc.beginRenderPass({ colorAttachments: [] });
    pass.setViewport(0, 0, 800, 600, 0, 1);
    pass.setScissorRect(0, 0, 800, 600);
    pass.end();
    device.queue.submit([cmdEnc.finish()]);
    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).not.toHaveProperty('code');
    expect(tape).toHaveProperty('events');
  });

  it('does not falsely flag popDebugGroup/insertDebugMarker/finish referencing in-frame cmdHandleId', () => {
    const { debugInst, device } = setupRecorder();
    debugInst.arm(1);

    const cmdEnc = device.createCommandEncoder();
    cmdEnc.pushDebugGroup('test');
    cmdEnc.popDebugGroup();
    cmdEnc.insertDebugMarker('marker');
    device.queue.submit([cmdEnc.finish()]);
    debugInst.onFrameEnd();

    const tape = recordedFrame(debugInst);
    expect(tape).not.toHaveProperty('code');
    expect(tape).toHaveProperty('events');
  });
});
