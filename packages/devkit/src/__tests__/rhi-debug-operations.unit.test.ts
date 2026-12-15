import { encodeTape, tapeDigest, type V7Tape } from '@forgeax/engine-rhi-debug';
import { ok, type Result } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import {
  type ArtifactRef,
  type CapturedRhiTape,
  discoverRhiDebugOperations,
  type ReplayBackendLease,
  type RhiDebugOperationContext,
  runRhiDebugOperation,
} from '../rhi-debug/operations';
import type { CommandResult } from '../types';
import { createStubReplayDevice } from './helpers/stub-gpu-device';

const tape: V7Tape = {
  header: { formatVersion: 7, rhiCaps: {}, eventCount: 0, blobCount: 0 },
  bootstrap: [],
  events: [],
  blobs: [],
};

const workTape: V7Tape = {
  header: { formatVersion: 7, rhiCaps: {}, eventCount: 7, blobCount: 0 },
  bootstrap: [
    {
      handleId: 'buffer:probes',
      kind: 'buffer',
      create: { kind: 'createBuffer', handleId: 'buffer:probes', desc: { size: 64, usage: 0x8c } },
      initialData: [],
    },
  ],
  events: [
    { kind: 'createCommandEncoder', cmdHandleId: 'encoder:1', desc: {} },
    { kind: 'beginComputePass', cmdHandleId: 'encoder:1', passHandleId: 'pass:1', desc: {} },
    { kind: 'dispatchWorkgroups', passHandleId: 'pass:1', x: 1, y: 1, z: 1 },
    { kind: 'endComputePass', passHandleId: 'pass:1' },
    { kind: 'finish', cmdHandleId: 'encoder:1' },
    { kind: 'submit', cmdHandleIds: ['encoder:1'] },
    { kind: 'frameMark', frameIdx: 0 },
  ],
  blobs: [],
};

function makeContext(bytes: Uint8Array): {
  readonly context: RhiDebugOperationContext;
  readonly artifact: ArtifactRef;
} {
  const artifact: ArtifactRef = {
    kind: 'rhi-tape',
    digest: tapeDigest(bytes),
    source: 'rhi.capture',
  };
  const captured: CapturedRhiTape = { ...artifact, bytes };
  const context: RhiDebugOperationContext = {
    captureFrame: async (): Promise<Result<CapturedRhiTape, never>> => ok(captured),
    readArtifact: async (ref) =>
      ref.digest === artifact.digest
        ? { ok: true, value: bytes }
        : {
            ok: false,
            error: {
              code: 'artifact-not-found',
              expected: 'the requested rhi-tape artifact to exist',
              hint: 'capture a new rhi-tape and pass its ArtifactRef unchanged',
              detail: { digest: ref.digest },
            },
          },
  };
  return { context, artifact };
}

const leases = { opened: 0, released: 0 };

async function createReplayBackend(): Promise<CommandResult<ReplayBackendLease>> {
  leases.opened += 1;
  return ok({
    device: createStubReplayDevice([]),
    release: () => {
      leases.released += 1;
    },
  });
}

describe('DevKit RHI debug operations', () => {
  it('reports the artifact admitted for reading if the input reference changes in flight', async () => {
    const bytes = encodeTape(tape).unwrap();
    const fixture = makeContext(bytes);
    const artifact = { ...fixture.artifact };
    const result = await runRhiDebugOperation(
      'rhi.summary',
      { artifact },
      {
        ...fixture.context,
        async readArtifact(ref) {
          artifact.digest = 'replaced-after-admission';
          return fixture.context.readArtifact(ref);
        },
      },
    );
    expect(result).toMatchObject({ ok: true, value: { artifact: fixture.artifact } });
  });

  it('discovers only the six canonical operations from an empty context', () => {
    expect(discoverRhiDebugOperations().map((operation) => operation.name)).toEqual([
      'rhi.capture',
      'rhi.summary',
      'rhi.inspect',
      'rhi.read',
      'rhi.timing',
      'rhi.diff',
    ]);
  });

  it('hands one ArtifactRef digest from capture to summary', async () => {
    const encoded = encodeTape(tape);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    const { context } = makeContext(encoded.value);

    const captured = await runRhiDebugOperation('rhi.capture', {}, context);
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;

    const summary = await runRhiDebugOperation(
      'rhi.summary',
      { artifact: captured.value },
      context,
    );
    expect(summary.ok).toBe(true);
    if (!summary.ok) return;
    expect(summary.value.artifact).toEqual(captured.value);
    expect(summary.value.summary.works).toEqual([]);
  });

  it('rejects an artifact that changes kind or digest at the operation boundary', async () => {
    const encoded = encodeTape(tape);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    const { context, artifact } = makeContext(encoded.value);

    const invalid = await runRhiDebugOperation(
      'rhi.summary',
      { artifact: { ...artifact, kind: 'other' as 'rhi-tape' } },
      context,
    );
    expect(invalid.ok).toBe(false);
    if (invalid.ok) return;
    expect(invalid.error.code).toBe('artifact-kind-invalid');
  });

  it('inspects a workIndex through a fresh stub GPUDevice replay backend', async () => {
    const encoded = encodeTape(workTape);
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    const { context, artifact } = makeContext(encoded.value);
    const inspectContext: RhiDebugOperationContext = { ...context, createReplayBackend };
    const result = await runRhiDebugOperation(
      'rhi.inspect',
      { artifact, workIndex: 0 },
      inspectContext,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.inspection.workIndex).toBe(0);
    const missingBuffer = await runRhiDebugOperation(
      'rhi.inspect',
      {
        artifact,
        workIndex: 0,
        buffer: {
          resourceId: 'buffer:missing',
          first: 0,
          count: 1,
          layout: { stride: 4, fields: [{ name: 'id', offset: 0, type: 'u32', components: 1 }] },
        },
      },
      inspectContext,
    );
    expect(missingBuffer).toMatchObject({ ok: false, error: { code: 'readback-failed' } });
  });

  it('routes rhi.read requests and keeps per-read failures inside one replay', async () => {
    const encoded = encodeTape(workTape);
    if (!encoded.ok) throw new Error(encoded.error.hint);
    const { context, artifact } = makeContext(encoded.value);
    const readContext: RhiDebugOperationContext = { ...context, createReplayBackend };
    const result = await runRhiDebugOperation(
      'rhi.read',
      {
        artifact,
        reads: [
          { binding: { group: 0, binding: 0 }, workIndex: 0 },
          { binding: { group: 0, binding: 0 } },
          { resourceId: 'buffer:probes', binding: { group: 0, binding: 0 } },
          { resourceId: 'buffer:probes', workIndex: 9 },
        ],
      },
      readContext,
    );
    if (!result.ok) throw new Error(result.error.hint);
    expect(result.value.artifact).toEqual(artifact);
    expect(result.value.reads.map((read) => (read.ok ? 'ok' : read.error.code))).toEqual([
      'readback-failed',
      'read-request-invalid',
      'read-request-invalid',
      'replay-position-invalid',
    ]);
    expect(
      await runRhiDebugOperation('rhi.read', { artifact, reads: [] }, readContext),
    ).toMatchObject({ ok: false, error: { code: 'read-request-invalid' } });
  });

  it('routes rhi.timing and reports a device without timestamps as a capability mismatch', async () => {
    const encoded = encodeTape(workTape);
    if (!encoded.ok) throw new Error(encoded.error.hint);
    const { context, artifact } = makeContext(encoded.value);
    expect(await runRhiDebugOperation('rhi.timing', { artifact }, context)).toMatchObject({
      ok: false,
      error: { code: 'replay-backend-unavailable' },
    });
    expect(
      await runRhiDebugOperation('rhi.timing', { artifact }, { ...context, createReplayBackend }),
    ).toMatchObject({ ok: false, error: { code: 'replay-capability-mismatch' } });
  });

  it('releases every fresh replay device it opens, including failed operations', async () => {
    const encoded = encodeTape(workTape);
    if (!encoded.ok) throw new Error(encoded.error.hint);
    const { context, artifact } = makeContext(encoded.value);
    const leased = { ...context, createReplayBackend };
    const before = { ...leases };
    await runRhiDebugOperation(
      'rhi.inspect',
      { artifact, workIndex: 0, fields: ['pipeline', 'outputs'] },
      leased,
    );
    await runRhiDebugOperation(
      'rhi.read',
      { artifact, reads: [{ resourceId: 'buffer:probes' }] },
      leased,
    );
    await runRhiDebugOperation('rhi.timing', { artifact }, leased);
    expect(leases.opened - before.opened).toBe(3);
    expect(leases.released - before.released).toBe(3);
  });

  it('releases the backend if replay admission throws', async () => {
    const { context, artifact } = makeContext(encodeTape(workTape).unwrap());
    const error = new Error('replay admission fault');
    const before = leases.released;
    await expect(
      runRhiDebugOperation(
        'rhi.read',
        { artifact, reads: [{ resourceId: 'buffer:probes' }] },
        {
          ...context,
          async createReplayBackend() {
            const backend = await createReplayBackend();
            if (!backend.ok) return backend;
            const device = new Proxy(backend.value.device, {
              get(target, key, receiver) {
                if (key === 'features') throw error;
                return Reflect.get(target, key, receiver);
              },
            });
            return ok({ ...backend.value, device });
          },
        },
      ),
    ).rejects.toBe(error);
    expect(leases.released - before).toBe(1);
  });

  it('answers pipeline and bindings inspection and the per-pass summary without a replay device', async () => {
    const encoded = encodeTape(workTape);
    if (!encoded.ok) throw new Error(encoded.error.hint);
    const { context, artifact } = makeContext(encoded.value);
    const leased = { ...context, createReplayBackend };
    const before = { ...leases };
    const inspect = await runRhiDebugOperation('rhi.inspect', { artifact, workIndex: 0 }, leased);
    expect(inspect.ok).toBe(true);
    const passes = await runRhiDebugOperation('rhi.summary', { artifact, passes: true }, leased);
    expect(passes.ok).toBe(true);
    if (passes.ok) {
      expect(passes.value.summary.passes.length).toBeGreaterThan(0);
      expect(passes.value.summary.works).toBeUndefined();
    }
    const badLabel = await runRhiDebugOperation(
      'rhi.summary',
      { artifact, passes: true, label: '(' },
      leased,
    );
    expect(badLabel.ok).toBe(false);
    expect(leases.opened - before.opened).toBe(0);
  });

  it('runs rhi.diff across candidate and baseline tapes, validates options, and releases both leases', async () => {
    const bytes = encodeTape(workTape).unwrap();
    const { context, artifact } = makeContext(bytes);
    const leased = { ...context, createReplayBackend };

    const badRegex = await runRhiDebugOperation(
      'rhi.diff',
      { artifact, compare: artifact, label: '(' },
      leased,
    );
    expect(badRegex).toMatchObject({ ok: false, error: { code: 'label-invalid' } });

    const badThreshold = await runRhiDebugOperation(
      'rhi.diff',
      { artifact, compare: artifact, maeThreshold: -0.1 },
      leased,
    );
    expect(badThreshold).toMatchObject({ ok: false, error: { code: 'diff-input-invalid' } });

    const noWriter = await runRhiDebugOperation(
      'rhi.diff',
      { artifact, compare: artifact, heatmapDir: '/tmp/heatmaps' },
      leased,
    );
    expect(noWriter).toMatchObject({ ok: false, error: { code: 'artifact-write-failed' } });

    const before = { ...leases };
    const diff = await runRhiDebugOperation('rhi.diff', { artifact, compare: artifact }, leased);
    expect(diff.ok).toBe(true);
    if (diff.ok) {
      expect(diff.value.artifact).toEqual(artifact);
      expect(diff.value.baseline).toEqual(artifact);
      expect(diff.value.summary.matchedPassCount).toBe(1);
      expect(diff.value.summary.comparedPassCount).toBe(0);
      expect(diff.value.summary.divergedPassCount).toBe(0);
      expect(diff.value.passes[0]?.status).toBe('no-readable-output');
      expect(diff.value.table).toContain('matched 1 passes');
    }
    expect(leases.opened - before.opened).toBe(2);
    expect(leases.released - before.released).toBe(2);
  });
});
