import type { RendererOptions } from '@forgeax/engine-render';
import { err } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';

const createKernelCompatRenderer = vi.hoisted(() => vi.fn());
vi.mock('../src/createKernelCompatRenderer', () => ({ createKernelCompatRenderer }));

const { createRenderer } = await import('../src/createRenderer');

describe('createRenderer options', () => {
  it('forwards RendererOptions fields into createKernelCompatRenderer', async () => {
    createKernelCompatRenderer.mockResolvedValue(err(new Error('stop after forwarding')));
    const options: RendererOptions = {
      captureGpuTimings: true,
      textureMipSkip: 1,
      publicationSource: { source: 'options-test', epoch: 1 },
      gpuPassTiming: { maxPassesPerFrame: 16 },
    };
    await createRenderer({} as HTMLCanvasElement, options);
    expect(createKernelCompatRenderer).toHaveBeenCalledTimes(1);
    expect(createKernelCompatRenderer.mock.calls[0]?.[1]).toMatchObject({
      captureGpuTimings: true,
      textureMipSkip: 1,
      publicationSource: { source: 'options-test', epoch: 1 },
      gpuPassTiming: { maxPassesPerFrame: 16 },
    });
  });
});
