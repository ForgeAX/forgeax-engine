import { RhiNullCommandEncoder, RhiNullDevice, RhiNullQueue } from '@forgeax/engine-rhi-null';
import { describe, expect, it, vi } from 'vitest';
import { buildGpuDrivenPbrReadyLayouts } from '../assembly/webgpu-pbr-ready';
import { GPU_SHADER_STAGE_FRAGMENT, GPU_SHADER_STAGE_VERTEX } from '../gpu-stage';
import {
  buildPbrPipelineLayouts,
  createHdrpBindGroupLayoutDescriptor,
  skinMeshArrayLayoutDescriptor,
} from '../pbr-pipeline';

describe('HDRP group(2) mesh visibility contract', () => {
  it('exposes the mesh window to both vertex and fragment stages', () => {
    const descriptor = createHdrpBindGroupLayoutDescriptor();
    const mesh = descriptor.entries?.find((entry) => entry.binding === 0);
    expect(mesh?.visibility).toBe(GPU_SHADER_STAGE_VERTEX | GPU_SHADER_STAGE_FRAGMENT);
  });

  it('keeps skin palettes vertex-only while sharing mesh visibility', () => {
    const descriptor = skinMeshArrayLayoutDescriptor({ storageBuffer: true });
    const mesh = descriptor.entries?.find((entry) => entry.binding === 0);
    const currentPalette = descriptor.entries?.find((entry) => entry.binding === 1);
    const previousPalette = descriptor.entries?.find((entry) => entry.binding === 2);
    expect(mesh?.visibility).toBe(GPU_SHADER_STAGE_VERTEX | GPU_SHADER_STAGE_FRAGMENT);
    expect(currentPalette?.visibility).toBe(GPU_SHADER_STAGE_VERTEX);
    expect(previousPalette?.visibility).toBe(GPU_SHADER_STAGE_VERTEX);
  });
});

describe.each([false, true])('Standard geometry layouts with storage %s', (storageBuffer) => {
  it.each([
    false,
    true,
  ])('creates one device layout for each published ABI (published %s)', (published) => {
    const device = new RhiNullDevice(
      new RhiNullQueue(),
      (bookkeeper, owner) => new RhiNullCommandEncoder(bookkeeper, owner),
    );
    const created = vi.spyOn(device, 'createPipelineLayout');
    try {
      const pbr = buildPbrPipelineLayouts(device, { storageBuffer });
      const state = buildGpuDrivenPbrReadyLayouts(device, storageBuffer, pbr, published);
      expect(state.hdrpPbrPipelineLayout).toBe(published ? pbr.pipelineLayout : null);
      expect(state.hdrpProbePbrPipelineLayout).toBe(published ? pbr.probePipelineLayout : null);
      expect(state.hdrpSkinMeshBindGroupLayout).toBe(state.pbrSkinMeshBindGroupLayout);
      expect(state.hdrpSkinPipelineLayout).toBe(state.pbrSkinPipelineLayout);
      expect(state.hdrpSkinProbePipelineLayout !== null).toBe(storageBuffer);
      expect(state.pbrSkinPipelineLayout !== null).toBe(published);
      expect(state.sceneDirectPipelineLayout !== null).toBe(published);
      expect(state.sceneDirectClusterPipelineLayout).toBe(
        storageBuffer ? null : state.sceneDirectPipelineLayout,
      );
      expect(state.gpuDrivenPbrSkinPipelineLayout !== null).toBe(published && storageBuffer);
      const layouts = created.mock.calls.map(([descriptor]) => descriptor.bindGroupLayouts);
      for (const [index, groups] of layouts.entries()) {
        expect(
          layouts
            .slice(0, index)
            .some(
              (previous) =>
                previous.length === groups.length &&
                previous.every((group, slot) => group === groups[slot]),
            ),
        ).toBe(false);
      }
    } finally {
      created.mockRestore();
    }
  });
});
