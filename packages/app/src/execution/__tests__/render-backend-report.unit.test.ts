import { describe, expect, it } from 'vitest';
import { createExecutionReport } from '../report';
import { isExecutionReport } from '../schema';
import { selectExecutionWorkers } from '../selector';
import { EXECUTION_CAPABILITY_NAMES, type ExecutionCapabilities } from '../types';

function capabilities(available = true): ExecutionCapabilities {
  return Object.fromEntries(
    EXECUTION_CAPABILITY_NAMES.map((name) => [
      name,
      { available, reason: available ? 'observed' : 'missing' },
    ]),
  ) as unknown as ExecutionCapabilities;
}

describe('ExecutionReport render backend selection contract', () => {
  it('accepts consistent WebGPU, explicit WebGL2, and retried fallback backend reports', () => {
    const base = createExecutionReport(
      capabilities(),
      selectExecutionWorkers({ capabilities: capabilities() }).unwrap(),
    );

    const webgpuRender = {
      epoch: 1,
      state: 'alive' as const,
      submittedFrame: 3,
      completedFrame: 2,
      capabilities: { backendKind: 'webgpu' as const, compute: true, storageBuffer: true },
      limits: { maxStorageBuffersPerShaderStage: 8 },
      backend: {
        requested: 'auto' as const,
        attempted: ['webgpu' as const],
        selected: 'webgpu' as const,
        reason: 'auto-webgpu-adapter-available',
      },
    };
    expect(isExecutionReport({ ...base, render: webgpuRender })).toBe(true);

    const retriedWebGl2Render = {
      epoch: 2,
      state: 'alive' as const,
      submittedFrame: 1,
      completedFrame: 1,
      capabilities: { backendKind: 'wgpu-webgl2' as const, compute: false, storageBuffer: false },
      limits: { maxStorageBuffersPerShaderStage: 0 },
      backend: {
        requested: 'auto' as const,
        attempted: ['webgpu' as const, 'webgl2' as const],
        selected: 'wgpu-webgl2' as const,
        reason: 'auto-webgpu-retry-webgl2',
        fallbackReason: 'kernel-wgpu-device-unavailable:limits',
        qualityLoss: [
          'compute' as const,
          'storage-buffer' as const,
          'rgba16float-renderable' as const,
        ],
      },
      lastLoss: { epoch: 2, cause: 'device-lost' },
    };
    expect(isExecutionReport({ ...base, render: retriedWebGl2Render })).toBe(true);
  });

  it('rejects contradictory backend reports that disagree with created host capabilities or silently downgrade explicit webgpu', () => {
    const base = createExecutionReport(
      capabilities(),
      selectExecutionWorkers({ capabilities: capabilities() }).unwrap(),
    );

    // Mismatched backend.selected vs capabilities.backendKind must fail validation.
    expect(
      isExecutionReport({
        ...base,
        render: {
          epoch: 1,
          state: 'alive' as const,
          submittedFrame: 1,
          completedFrame: 1,
          capabilities: {
            backendKind: 'wgpu-webgl2' as const,
            compute: false,
            storageBuffer: false,
          },
          backend: {
            requested: 'auto' as const,
            attempted: ['webgpu' as const],
            selected: 'webgpu' as const,
            reason: 'auto-webgpu-adapter-available',
          },
        },
      }),
    ).toBe(false);

    // Explicit webgpu request silently reporting wgpu-webgl2 must fail validation.
    expect(
      isExecutionReport({
        ...base,
        render: {
          epoch: 1,
          state: 'alive' as const,
          submittedFrame: 1,
          completedFrame: 1,
          capabilities: {
            backendKind: 'wgpu-webgl2' as const,
            compute: false,
            storageBuffer: false,
          },
          backend: {
            requested: 'webgpu' as const,
            attempted: ['webgpu' as const, 'webgl2' as const],
            selected: 'wgpu-webgl2' as const,
            reason: 'auto-webgpu-retry-webgl2',
            fallbackReason: 'silent-downgrade',
          },
        },
      }),
    ).toBe(false);
  });
});
