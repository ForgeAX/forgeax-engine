import { describe, expect, it, vi } from 'vitest';
import type { BootstrapResource, Tape } from '../protocol/types';
import type { ReplayBackend } from '../replay/session';
import { openReplay } from '../replay/session';
import { compileStubShaderModule, createStubGpuDevice } from './helpers/stub-gpu-device';

const buffer: BootstrapResource = {
  handleId: 'buffer:readback',
  kind: 'buffer',
  create: {
    kind: 'createBuffer',
    handleId: 'buffer:readback',
    desc: { size: 32, usage: 8 },
  },
  initialData: [],
};

const tape: Tape = {
  header: { formatVersion: 7, rhiCaps: {}, eventCount: 0, blobCount: 0 },
  bootstrap: [buffer],
  events: [],
  blobs: [],
};

function backendWithFailingMap(): {
  backend: ReplayBackend;
  destroy: ReturnType<typeof vi.fn>;
} {
  const device = createStubGpuDevice();
  const destroy = vi.fn();
  const origCreateBuffer = device.createBuffer.bind(device);
  device.createBuffer = (desc) => {
    const buf = origCreateBuffer(desc);
    if ((desc.usage & 0x01) !== 0) {
      const origDestroy = buf.destroy.bind(buf);
      buf.destroy = () => {
        destroy(buf);
        origDestroy();
        return undefined;
      };
      buf.mapAsync = async () => {
        throw new Error('simulated mapAsync failure');
      };
    }
    return buf;
  };
  return { backend: { device, createShaderModule: compileStubShaderModule }, destroy };
}

describe('Replay readback cleanup', () => {
  it('cleans staging resources when map/readback fails', async () => {
    const { backend, destroy } = backendWithFailingMap();
    const replay = await openReplay(tape, backend);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;

    const readback = await replay.value.readResource('buffer:readback', { offset: 4, size: 8 });
    expect(readback.ok).toBe(false);
    if (!readback.ok) expect(readback.error.code).toBe('readback-failed');
    expect(destroy).toHaveBeenCalled();
  });

  it('rejects a range that escapes the recorded buffer before GPU work', async () => {
    const replay = await openReplay(tape, backendWithFailingMap().backend);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;

    const readback = await replay.value.readResource('buffer:readback', { offset: 24, size: 16 });
    expect(readback.ok).toBe(false);
    if (!readback.ok) expect(readback.error.code).toBe('readback-failed');
  });
});
