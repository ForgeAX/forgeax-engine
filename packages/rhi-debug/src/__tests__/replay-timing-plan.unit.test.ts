import { describe, expect, it } from 'vitest';
import { buildTapeIndex } from '../protocol/tape-index';
import type { Tape } from '../protocol/types';
import { planReplaySkip } from '../replay/timing-plan';

function pass(label: string, id: string): Tape['events'] {
  return [
    {
      kind: 'beginRenderPass',
      cmdHandleId: 'cmd:1',
      passHandleId: id,
      desc: { label, colorAttachments: [] },
      colorAttachmentViewHandleIds: [],
    },
    {
      kind: 'draw',
      passHandleId: id,
      vertexCount: 3,
      instanceCount: 1,
      firstVertex: 0,
      firstInstance: 0,
    },
    { kind: 'endRenderPass', passHandleId: id },
  ];
}

const events: Tape['events'] = [
  { kind: 'createCommandEncoder', cmdHandleId: 'cmd:1', desc: {} },
  ...pass('shadow.cascade0', 'pass:0'),
  { kind: 'writeBuffer', handleId: 'buf:1', bufferOffset: 0, dataHash: 'h', size: 4 },
  ...pass('shadow.cascade1', 'pass:1'),
  ...pass('main', 'pass:2'),
  { kind: 'finish', cmdHandleId: 'cmd:1' },
  { kind: 'submit', cmdHandleIds: ['cmd:1'] },
];
const tape: Tape = {
  header: { formatVersion: 7, rhiCaps: {}, eventCount: events.length, blobCount: 0 },
  bootstrap: [],
  events,
  blobs: [],
};
const index = buildTapeIndex(tape);

describe('planReplaySkip', () => {
  it('drops every event of passes matched by label, keeping queue writes', () => {
    const plan = planReplaySkip(tape, index, { passLabel: '^shadow' }).unwrap();
    expect(plan.passIndices).toEqual([0, 1]);
    expect([...plan.events].sort((a, b) => a - b)).toEqual([1, 2, 3, 5, 6, 7]);
    expect(plan.events.has(4)).toBe(false);
  });

  it('combines pass indices and single works', () => {
    const plan = planReplaySkip(tape, index, { passIndices: [1], workIndices: [2, 1] }).unwrap();
    expect(plan.passIndices).toEqual([1]);
    expect(plan.workIndices).toEqual([2]);
    expect([...plan.events].sort((a, b) => a - b)).toEqual([5, 6, 7, 9]);
  });

  it('rejects out-of-range indices and invalid patterns', () => {
    const passError = planReplaySkip(tape, index, { passIndices: [7] });
    expect(passError.ok ? undefined : passError.error.code).toBe('replay-position-invalid');
    const workError = planReplaySkip(tape, index, { workIndices: [3] });
    expect(workError.ok ? undefined : workError.error.code).toBe('replay-position-invalid');
    const regexError = planReplaySkip(tape, index, { passLabel: '(' });
    expect(regexError.ok ? undefined : regexError.error.code).toBe('replay-capability-mismatch');
  });

  it('plans nothing for an empty request', () => {
    const plan = planReplaySkip(tape, index, {}).unwrap();
    expect(plan.events.size).toBe(0);
  });

  it('resolves generic kernel-compute-pass and kernel-raster-pass labels via their pipeline label', () => {
    const nativeEvents: Tape['events'] = [
      { kind: 'createCommandEncoder', cmdHandleId: 'cmd:1', desc: {} },
      {
        kind: 'beginComputePass',
        cmdHandleId: 'cmd:1',
        passHandleId: 'pass:0',
        desc: { label: 'kernel-compute-pass' },
      },
      { kind: 'setComputePipeline', passHandleId: 'pass:0', pipelineHandleId: 'cp:1' },
      { kind: 'dispatchWorkgroups', passHandleId: 'pass:0', x: 1, y: 1, z: 1 },
      { kind: 'endComputePass', passHandleId: 'pass:0' },
      {
        kind: 'beginRenderPass',
        cmdHandleId: 'cmd:1',
        passHandleId: 'pass:1',
        desc: { label: 'kernel-raster-pass', colorAttachments: [] },
        colorAttachmentViewHandleIds: [],
      },
      { kind: 'setPipeline', passHandleId: 'pass:1', pipelineHandleId: 'rp:2' },
      {
        kind: 'draw',
        passHandleId: 'pass:1',
        vertexCount: 3,
        instanceCount: 1,
        firstVertex: 0,
        firstInstance: 0,
      },
      { kind: 'endRenderPass', passHandleId: 'pass:1' },
      { kind: 'finish', cmdHandleId: 'cmd:1' },
      { kind: 'submit', cmdHandleIds: ['cmd:1'] },
    ];
    const nativeTape: Tape = {
      header: { formatVersion: 7, rhiCaps: {}, eventCount: nativeEvents.length, blobCount: 0 },
      bootstrap: [
        {
          handleId: 'cp:1',
          kind: 'pipeline',
          create: { desc: { label: 'kernel.lumen-hwrt.sp-gather.compute' } },
          initialData: [],
        },
        {
          handleId: 'rp:2',
          kind: 'pipeline',
          create: { desc: { label: 'standard.4bgl-pbr-opaque.pso.5' } },
          initialData: [],
        },
      ],
      events: nativeEvents,
      blobs: [],
    };
    const nativeIndex = buildTapeIndex(nativeTape);
    const plan = planReplaySkip(nativeTape, nativeIndex, { passLabel: 'sp-gather' }).unwrap();
    expect(plan.passIndices).toEqual([0]);
    const planRaster = planReplaySkip(nativeTape, nativeIndex, {
      passLabel: '4bgl-pbr-opaque',
    }).unwrap();
    expect(planRaster.passIndices).toEqual([1]);
  });
});
