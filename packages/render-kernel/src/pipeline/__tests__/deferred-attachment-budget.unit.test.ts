import {
  buildStandardTopologyKey,
  resolveDeferredGbufferBytesPerSample,
  resolveMaxColorAttachmentBytesPerSample,
  type StandardTopologyBaseInput,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import type { RenderKernelExecutionTarget } from '../../contract.js';
import {
  resolveCompactViewInput,
  resolveEffectiveGbufferNormalMode,
} from '../standard-renderer-passes.js';

function baseTopologyInput(
  overrides: Partial<StandardTopologyBaseInput> = {},
): StandardTopologyBaseInput {
  return {
    hdrFormat: 'rgba16float',
    outputFormat: 'rgba8unorm',
    headless: false,
    supportsScene4Bgl: true,
    supportsCompute: true,
    compositeOnly: false,
    hasShadowLight: true,
    hasStaticShadowLayer: false,
    shadowAtlasDim: 2048,
    shadowAtlasHeight: 2048,
    primaryShadowTileDim: 1024,
    bloomFormat: 'rgba16float',
    hasTransparent: false,
    hasDebugLines: false,
    hasUiOverlay: false,
    directTargetOutput: false,
    outputColorFormats: [],
    hasExternalOutputTarget: false,
    hasExternalDepthTarget: false,
    hasBackgroundTexture: false,
    hasStencil: false,
    hasTransmission: false,
    hasContactShadow: false,
    rgba16floatRenderable: true,
    ...overrides,
  };
}

const minimalFrameInput = {
  width: 640,
  height: 360,
  camera: {
    viewProj: new Float32Array(16),
    position: [0, 5, 10] as const,
    near: 0.1,
    far: 1000,
  },
  lights: [],
  deferredPath: true,
};

describe('Deferred GBuffer color-attachment byte-per-sample budget', () => {
  it('computes exact byte-per-sample footprints for full and compact deferred layouts', () => {
    expect(resolveDeferredGbufferBytesPerSample('rgba16float', false, false, false, false)).toBe(
      36,
    );
    expect(resolveDeferredGbufferBytesPerSample('rgba16float', false, false, false, true)).toBe(44);
    expect(resolveDeferredGbufferBytesPerSample('rgba16float', false, true, false, true)).toBe(48);
    expect(resolveDeferredGbufferBytesPerSample('rgba16float', true, false, false, false)).toBe(24);
    expect(resolveDeferredGbufferBytesPerSample('rgba16float', true, false, true, false)).toBe(28);
    expect(resolveDeferredGbufferBytesPerSample('rgba16float', true, false, false, true)).toBe(32);
    expect(resolveDeferredGbufferBytesPerSample('rgba16float', true, false, true, true)).toBe(36);
  });

  it('auto-promotes compact GBuffer on 32-byte WebGPU baseline devices and bounds compact channels', () => {
    const base32 = baseTopologyInput({ maxColorAttachmentBytesPerSample: 32 });
    const plain = buildStandardTopologyKey(minimalFrameInput, base32, []);
    expect(plain.topology.deferredPath).toBe(true);
    expect(plain.topology.compactGbuffer).toBe(true);

    const withSsr = buildStandardTopologyKey(
      {
        ...minimalFrameInput,
        deferredSsr: { enabled: true },
        compactGbufferChannels: true,
      },
      base32,
      [],
    );
    expect(withSsr.topology.compactGbuffer).toBe(true);
    // 8 (hdr) + 16 (4x r32uint) + 8 (temporal) = 32 B/px; channels (+4 B/px = 36) must be omitted.
    expect(withSsr.topology.compactGbufferChannels).not.toBe(true);

    const channelsWithoutTemporal = buildStandardTopologyKey(
      {
        ...minimalFrameInput,
        compactGbufferChannels: true,
      },
      base32,
      [],
    );
    expect(channelsWithoutTemporal.topology.compactGbuffer).toBe(true);
    // 8 (hdr) + 16 (4x r32uint) + 4 (channels) = 28 B/px <= 32.
    expect(channelsWithoutTemporal.topology.compactGbufferChannels).toBe(true);
  });

  it('preserves full deferred on >= 64-byte devices and mocks without an explicit limit', () => {
    const base64 = baseTopologyInput({ maxColorAttachmentBytesPerSample: 64 });
    expect(
      buildStandardTopologyKey({ ...minimalFrameInput, deferredSsr: { enabled: true } }, base64, [])
        .topology.compactGbuffer,
    ).toBe(false);

    expect(
      buildStandardTopologyKey(minimalFrameInput, baseTopologyInput(), []).topology.compactGbuffer,
    ).toBe(false);
  });

  it('resolves maxColorAttachmentBytesPerSample from kernel methods, deviceLimits(), or plain objects', () => {
    expect(
      resolveMaxColorAttachmentBytesPerSample({
        maxColorAttachmentBytesPerSample: () => 32,
      } as unknown as RenderKernelExecutionTarget),
    ).toBe(32);
    expect(
      resolveMaxColorAttachmentBytesPerSample({
        deviceLimits: () => ({ maxColorAttachmentBytesPerSample: 64 }),
      } as unknown as RenderKernelExecutionTarget),
    ).toBe(64);
    expect(
      resolveMaxColorAttachmentBytesPerSample({
        deviceLimits: { maxColorAttachmentBytesPerSample: 48 },
      } as unknown as RenderKernelExecutionTarget),
    ).toBe(48);
    expect(
      resolveMaxColorAttachmentBytesPerSample({} as RenderKernelExecutionTarget),
    ).toBeUndefined();
  });

  it('keeps view uniform input and normal encoding aligned with auto-promoted compact topology', () => {
    const base32 = baseTopologyInput({ maxColorAttachmentBytesPerSample: 32 });
    const fullInput = {
      ...minimalFrameInput,
      deferredSsr: { enabled: true },
      compactGbufferChannels: true,
      gbufferNormalMode: 'view' as const,
    };
    const { topology } = buildStandardTopologyKey(fullInput, base32, []);
    const viewInput = resolveCompactViewInput(topology, fullInput);
    expect(viewInput.compactGbuffer).toBe(true);
    expect(viewInput.compactGbufferChannels).toBe(false);
    expect(viewInput.gbufferNormalMode).toBe('view-packed');
    expect(resolveEffectiveGbufferNormalMode(topology, 'view')).toBe('view-packed');
    expect(resolveEffectiveGbufferNormalMode(topology, 'world')).toBe('world');

    // When input already matches topology, return the original reference (zero per-frame alloc).
    const base64 = baseTopologyInput({ maxColorAttachmentBytesPerSample: 64 });
    const unchangedInput = { ...minimalFrameInput, gbufferNormalMode: 'view' as const };
    const full64 = buildStandardTopologyKey(unchangedInput, base64, []).topology;
    expect(resolveCompactViewInput(full64, unchangedInput)).toBe(unchangedInput);
  });
});
