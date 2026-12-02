import { ok } from '@forgeax/engine-types';
import { describe, expect, it, vi } from 'vitest';
import {
  addAutoExposureExposurePass,
  addAutoExposureGraphPasses,
  createAutoExposureApplyWgsl,
  hasValidAutoExposureState,
} from '../gpu';

describe('auto exposure GPU pass contract', () => {
  it('encodes clear, histogram, and adapt in one compute pass with a fixed cohort', () => {
    type Descriptor = {
      readonly accesses: readonly unknown[];
      readonly encodeDirect: (encoder: never, frame: never, resources: never) => void;
    };
    const passes: Array<{ name: string; kind: string; descriptor: Descriptor }> = [];
    const graph = {
      addComputePass: (name: string, descriptor: Descriptor) => {
        passes.push({ name, kind: 'compute', descriptor });
        return ok(undefined);
      },
    };
    const result = addAutoExposureGraphPasses(
      { graph } as never,
      {
        source: { view: {} },
        resources: { histogram: {}, state: {}, candidate: {}, parameters: {} },
        width: 1080,
        height: 1920,
      } as never,
    );

    expect(result.ok).toBe(true);
    expect(passes.map(({ name, kind }) => [name, kind])).toEqual([
      ['auto-exposure-meter', 'compute'],
    ]);
    expect(passes[0]?.descriptor.accesses).toEqual([
      { resource: {}, usage: 'sampled-read' },
      { resource: {}, usage: 'storage-write' },
      { resource: {}, usage: 'storage-read' },
      { resource: {}, usage: 'storage-write' },
      { resource: {}, usage: 'storage-read' },
    ]);

    const pipelineNames: string[] = [];
    const setPipeline = vi.fn((pipeline: { readonly label: string }) => {
      pipelineNames.push(pipeline.label);
    });
    const setBindGroup = vi.fn();
    const dispatchWorkgroups = vi.fn();
    const shaderFactory = {
      createShaderModule: vi.fn(({ label }: { readonly label: string }) => ok({ label })),
    };
    const device = {
      createBindGroupLayout: vi.fn((descriptor: unknown) => ok({ descriptor })),
      createPipelineLayout: vi.fn((descriptor: unknown) => ok({ descriptor })),
      createComputePipeline: vi.fn((descriptor: { readonly label: string }) =>
        ok({ label: descriptor.label }),
      ),
      createBindGroup: vi.fn((descriptor: unknown) => ok({ descriptor })),
    };
    const context = {
      pass: { setPipeline, setBindGroup, dispatchWorkgroups },
      frame: { runtime: { device, immediateShaderModuleFactory: shaderFactory } },
      resources: {
        textureView: () => ok({}),
        buffer: () => ok({}),
      },
    };
    const encoded = passes[0]?.descriptor.encodeDirect(
      context.pass as never,
      context.frame as never,
      context.resources as never,
    );

    expect(encoded).toBeUndefined();
    expect(pipelineNames).toEqual([
      'auto_exposure_clear',
      'auto_exposure_histogram',
      'auto_exposure_adapt',
    ]);
    expect(dispatchWorkgroups).toHaveBeenCalledTimes(3);
    expect(dispatchWorkgroups).toHaveBeenNthCalledWith(1, 1, 1, 1);
    expect(dispatchWorkgroups).toHaveBeenNthCalledWith(2, 4, 8, 1);
    expect(dispatchWorkgroups).toHaveBeenNthCalledWith(3, 1, 1, 1);
    expect(setBindGroup).toHaveBeenCalledTimes(1);
    expect(device.createComputePipeline).toHaveBeenCalledTimes(3);
  });

  it('routes the same-frame GPU candidate into the exposure consumer', () => {
    const passes: Array<{ name: string; descriptor: { accesses: readonly unknown[] } }> = [];
    const graph = {
      createBuffer: () => ok({}),
      addCopyPass: () => ok(undefined),
      addRasterPass: (name: string, descriptor: { accesses: readonly unknown[] }) => {
        passes.push({ name, descriptor });
        return ok(undefined);
      },
    };
    const result = addAutoExposureExposurePass(
      { graph } as never,
      { view: {}, format: 'rgba16float' } as never,
      { view: {}, format: 'rgba16float' } as never,
      { histogram: {}, state: {}, candidate: {}, parameters: {} } as never,
    );
    expect(result.ok).toBe(true);
    expect(passes).toHaveLength(1);
    expect(passes[0]).toMatchObject({
      name: 'standard-exposure-white-balance',
      descriptor: {
        accesses: [
          { resource: {}, usage: 'sampled-read' },
          { resource: {}, usage: 'storage-read' },
          { resource: {}, usage: 'uniform-read' },
          { resource: {}, usage: 'color-attachment' },
        ],
      },
    });
  });

  it('keeps Bradford white balance in the sole linear-HDR consumer and preserves alpha', () => {
    const withCandidate = createAutoExposureApplyWgsl(true);
    expect(withCandidate).toContain('@group(1) @binding(0) var<storage, read> candidate');
    expect(withCandidate).toContain('@group(0) @binding(2) var<uniform> whiteBalance');
    expect(withCandidate).toContain('dot(whiteBalance[2].xyz, exposed)');
    expect(withCandidate).toContain('color.a');

    const manual = createAutoExposureApplyWgsl(false);
    expect(manual).not.toContain('var<storage, read> candidate');
    expect(manual).toContain('let radiance = color.rgb');
    expect(manual).toContain('let exposed = radiance * 1.0');
  });

  it('reports valid GPU exposure state only for an active, matching submitted revision', () => {
    expect(hasValidAutoExposureState(undefined)).toBe(false);
    const key1 = { generation: 1, view: 'main', ue: true, fallback: 1, revision: 1 };
    const key2 = { generation: 1, view: 'main', ue: true, fallback: 1, revision: 2 };
    expect(hasValidAutoExposureState({ history: { retired: false } } as never)).toBe(false);
    expect(
      hasValidAutoExposureState({
        history: { retired: false, submitted: key1, pending: key1 },
      } as never),
    ).toBe(true);
    expect(
      hasValidAutoExposureState({
        history: { retired: false, submitted: key1, pending: key2 },
      } as never),
    ).toBe(false);
    expect(
      hasValidAutoExposureState({
        history: { retired: true, submitted: key1, pending: key1 },
      } as never),
    ).toBe(false);
  });
});
