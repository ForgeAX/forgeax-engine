import { describe, expect, it } from 'vitest';
import {
  type KernelSurfaceSubsystemHost,
  SurfaceSubsystemHostDriver,
} from '../kernel-surface-subsystem';

function createDriver(options: {
  readonly kernelDeviceLimits?:
    | Readonly<Record<string, number>>
    | (() => Readonly<Record<string, number>> | undefined)
    | undefined;
  readonly capsDeviceLimits?: Readonly<Record<string, number>> | undefined;
}): KernelSurfaceSubsystemHost {
  let captured: KernelSurfaceSubsystemHost | undefined;
  new SurfaceSubsystemHostDriver({
    createWater: (host) => {
      captured = host;
      return {
        hasSurfaces: false,
        syncFeatures() {},
        syncDraws() {},
        syncOpaqueDepth() {},
        readbacks: () => [],
        submitted() {},
        diagnostics: () => [],
        clear() {},
      };
    },
    ecsSource: { rawSource: { scopeKey: (k: string) => k }, setSurfaceSubsystem() {} } as never,
    renderer: {
      supportsScene4Bgl: true,
      supportsCubeArrayDepth: false,
      kernel:
        options.kernelDeviceLimits === undefined
          ? {}
          : { deviceLimits: options.kernelDeviceLimits },
    } as never,
    assets: {} as never,
    getCapabilities: () =>
      ({
        supportsCompute: true,
        supportsStorageBuffer: true,
        rhiCaps: {
          storageTexture: true,
          depthTextureLoad: true,
          rg16floatRenderable: true,
          rgba16floatRenderable: true,
          rgba32floatRenderable: true,
          maxColorAttachments: 4,
        },
        deviceLimits: options.capsDeviceLimits,
      }) as never,
    registerOwned: () => ({ ok: true, value: undefined }) as never,
    setFeatureEnabled: () => true,
    readbackTicket: async () =>
      ({ ok: false, error: { code: 'unavailable', message: '' } }) as never,
  });
  expect(captured).toBeDefined();
  if (captured === undefined) throw new Error('expected captured host');
  return captured;
}

describe('SurfaceSubsystemHostDriver deviceLimits forwarding', () => {
  it('invokes kernel.deviceLimits() when exposed as a method (real WasmWgpuKernel / DesktopKernel contract)', () => {
    let sampledLimit = 16;
    const host = createDriver({
      kernelDeviceLimits: () => ({
        maxSampledTexturesPerShaderStage: sampledLimit,
        maxStorageBuffersPerShaderStage: 8,
      }),
    });

    expect(host.maxSampledTexturesPerShaderStage).toBe(16);
    expect(host.maxStorageBuffersPerShaderStage).toBe(8);
    expect(host.supportsCubeArrayDepth).toBe(false);

    sampledLimit = 32;
    expect(host.maxSampledTexturesPerShaderStage).toBe(32);
  });

  it('supports plain-object deviceLimits and falls back to getCapabilities().deviceLimits', () => {
    const plainHost = createDriver({
      kernelDeviceLimits: {
        maxSampledTexturesPerShaderStage: 20,
        maxStorageBuffersPerShaderStage: 6,
      },
    });
    expect(plainHost.maxSampledTexturesPerShaderStage).toBe(20);
    expect(plainHost.maxStorageBuffersPerShaderStage).toBe(6);

    const capsFallbackHost = createDriver({
      kernelDeviceLimits: () => undefined,
      capsDeviceLimits: {
        maxSampledTexturesPerShaderStage: 16,
        maxStorageBuffersPerShaderStage: 4,
      },
    });
    expect(capsFallbackHost.maxSampledTexturesPerShaderStage).toBe(16);
    expect(capsFallbackHost.maxStorageBuffersPerShaderStage).toBe(4);
  });
});
