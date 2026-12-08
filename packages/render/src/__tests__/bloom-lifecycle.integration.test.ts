import { mat4, vec3 } from '@forgeax/engine-math';
import { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import { type RhiDevice, RhiError } from '@forgeax/engine-rhi';
import { rhi } from '@forgeax/engine-rhi-null';
import { err, ok } from '@forgeax/engine-types';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createViewPipelineState } from '../assembly/view-pipeline-state';
import { DeviceScope, LifecycleTransaction } from '../device/device-scope';
import { RhiErrorListenerRegistry } from '../lifecycle';
import { prepareStandardLighting } from '../pipeline/standard-lighting/prepare';
import { deriveStandardTopologyInput } from '../pipeline/standard-lighting/topology';
import { standardPipeline } from '../pipeline/standard-pipeline';
import { DEFAULT_STANDARD_PROFILE, STANDARD_PIPELINE_ID } from '../pipeline/standard-profile';
import type { PipelineState, RenderSystemInternals } from '../record/render-context';
import type { RenderPipelineFrame, RenderPipelineTopology } from '../render-pipeline';
import { selectTestStandardClusterTransport as selectStandardClusterTransport } from './cluster-test-abi';

let device: RhiDevice;

beforeAll(async () => {
  const adapter = await rhi.requestAdapter();
  if (!adapter.ok) throw adapter.error;
  const result = await adapter.value.requestDevice();
  if (!result.ok) throw result.error;
  device = result.value;
});

function build(bloom: 'off' | 'on', tonemap: 'none' | 'aces-filmic' = 'aces-filmic') {
  const topology: RenderPipelineTopology = {
    pipelineId: STANDARD_PIPELINE_ID,
    standardProfile: DEFAULT_STANDARD_PROFILE,
    config: { ambientOcclusion: { enabled: false } },
    surface: {
      width: 320,
      height: 180,
      storageFormat: 'bgra8unorm',
      viewFormat: 'bgra8unorm-srgb',
    },
    camera: {
      tonemap,
      antialias: 'fxaa',
      bloom,
      bloomIntensity: 1,
    },
    shadow: {
      directional: { mapSize: 64, cascadeCount: 1 },
      spotMapSize: 64,
      pointCount: 0,
      pointFaceSize: 64,
      spotCount: 0,
    },
    lane: {
      compute: true,
      storageBuffer: true,
      multisample: false,
      maxColorAttachments: 8,
    },
    featureTopologySignature: 'none',
    gpuDrivenTopologySignature: '',
    opaque: { lane: 'forward', lateOcclusion: true },
  };
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const prepared = prepareStandardLighting({
    directional: undefined,
    local: [{ kind: 'point' as const, shadowed: false, position: vec3.create(0, 0, -4), range: 2 }],
    view: mat4.lookAt(mat4.create(), [0, 0, 0], [0, 0, -1], [0, 1, 0]),
    projection: mat4.perspective(mat4.create(), Math.PI / 3, 1, 0.1, 100),
    near: 0.1,
    far: 100,
    grid: { x: 4, y: 3, z: 4 },
    lightCount: DEFAULT_STANDARD_PROFILE.lightCount,
    renderPath: 'forward',
  });
  if (!prepared.ok) throw prepared.error;
  const transport = selectStandardClusterTransport(
    { compute: true, storageBuffer: true, membershipPipelineReady: true },
    prepared.value,
  );
  if (!transport.ok) throw transport.error;
  const standardLighting = deriveStandardTopologyInput({
    kind: 'clustered',
    prepared: prepared.value,
    transport: transport.value,
  });
  if (!standardLighting.ok) throw standardLighting.error;
  const built = standardPipeline.build(
    {
      graph,
      standardLighting: standardLighting.value,
      projectGpuDriven: () => ok(undefined),
      contributeFeatures: () => ok(undefined),
    },
    topology,
  );
  if (!built.ok) throw built.error;
  const compiled = graph.compile({ device, surfaceSize: { width: 320, height: 180 } });
  if (!compiled.ok) throw compiled.error;
  return compiled.value.inspect();
}

function bloomSummary(info: ReturnType<typeof build>) {
  return {
    passes: info.passes.filter((pass) => pass.name.startsWith('bloom-')).map((pass) => pass.name),
    resources: info.resources
      .filter((resource) => resource.label.startsWith('bloom-'))
      .map((resource) => resource.label),
  };
}

describe('Standard Bloom lifecycle contract', () => {
  it('supports on -> off -> on for the Standard clustered graph', () => {
    const on = bloomSummary(build('on'));
    const off = bloomSummary(build('off'));
    const recovered = bloomSummary(build('on'));
    expect(on.passes).toHaveLength(15);
    expect(on.resources.length).toBeGreaterThan(0);
    expect(off).toEqual({ passes: [], resources: [] });
    expect(recovered).toEqual(on);
  });

  it('keeps post order scene -> Bloom -> output transform -> FXAA -> debug', () => {
    const names = build('on').passes.map((pass) => pass.name);
    const order = [
      'forward',
      'bloom-downsample-1',
      'bloom-downsample-2',
      'bloom-downsample-3',
      'bloom-downsample-4',
      'bloom-horizontal-4',
      'bloom-vertical-4',
      'bloom-horizontal-3',
      'bloom-vertical-3',
      'bloom-horizontal-2',
      'bloom-vertical-2',
      'bloom-horizontal-1',
      'bloom-vertical-1',
      'bloom-horizontal-0',
      'bloom-vertical-0',
      'bloom-composite',
      'output-transform',
      'fxaa',
      'debug-overlay',
    ];
    for (let index = 1; index < order.length; index += 1) {
      expect(names.indexOf(order[index] ?? '')).toBeGreaterThan(
        names.indexOf(order[index - 1] ?? ''),
      );
    }
  });

  it('creates HDR and Bloom independently of tone mapping', () => {
    const info = build('on', 'none');
    expect(bloomSummary(info).passes).toHaveLength(15);
    expect(
      info.resources.some(
        (resource) =>
          resource.label === 'scene-color' &&
          resource.descriptor.kind === 'texture' &&
          resource.descriptor.format === 'rgba16float',
      ),
    ).toBe(true);
    expect(info.passes.some((pass) => pass.name === 'output-transform')).toBe(true);
  });

  it('owns a Bloom transient lease in a child DeviceScope and retires it', async () => {
    const renderer = DeviceScope.create(71, 'renderer');
    const bloom = renderer.createChild('standard-bloom');
    const transaction = new LifecycleTransaction(bloom);
    transaction.add({
      kind: 'texture',
      create: () => ({ label: 'bloom-horizontal-0' }),
      cleanup: () => undefined,
    });
    const committed = await transaction.commit();
    expect(committed.ok).toBe(true);
    expect(renderer.resourceDelta()).toBe(0);
    expect(bloom.resourceDelta()).toBe(1);
    bloom.retire();
    expect(bloom.state).toBe('retired');
    expect(bloom.resourceDelta()).toBe(0);
  });

  it('FALSIFY rejects an injected Bloom contribution on the off path', () => {
    const off = bloomSummary(build('off'));
    const injected = { ...off, passes: ['bloom-falsified'] };
    expect(injected).not.toEqual({ passes: [], resources: [] });
    expect(off).toEqual({ passes: [], resources: [] });
  });
});

it('reclaims partially allocated view Bloom buffers before retrying a generation', () => {
  const scope = DeviceScope.create(1, 'view-bloom');
  const base = {
    perPassResources: { getBloomResources: () => ({ scope }) },
  } as PipelineState;
  const internals = {
    device,
    errorRegistry: new RhiErrorListenerRegistry(),
  } as RenderSystemInternals;
  const owner = createViewPipelineState(base, internals, scope).state.perPassResources;
  const create = device.createBuffer.bind(device);
  const failure = RhiError.unavailable('view Bloom vertical buffer', 'retry the generation');
  const alloc = vi
    .spyOn(device, 'createBuffer')
    .mockImplementation((descriptor) =>
      descriptor.label === 'bloom-vertical' ? err(failure) : create(descriptor),
    );
  const destroy = vi.spyOn(device, 'destroyBuffer');
  try {
    expect(() => owner.ensureBloomResources?.()).toThrow(failure);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(owner.getBloomResources?.()).toBeNull();
    alloc.mockImplementation(create);
    owner.ensureBloomResources?.();
    const candidate = owner.getBloomResources?.();
    expect(candidate?.scope.resourceDelta()).toBe(3);
    owner.ensureBloomResources?.();
    expect(owner.getBloomResources?.()).toBe(candidate);
    owner.commitBloomResources?.();
    expect(owner.inspectBloomResources?.().state).toBe('active');
    owner.drainBloomResources?.();
    expect(destroy).toHaveBeenCalledTimes(4);
  } finally {
    alloc.mockRestore();
    destroy.mockRestore();
    scope.retire();
  }
});
