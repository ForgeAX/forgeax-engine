import { mat4, vec3 } from '@forgeax/engine-math';
import { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import { type RhiDevice, RhiError } from '@forgeax/engine-rhi';
import { rhi } from '@forgeax/engine-rhi-null';
import { err, ok } from '@forgeax/engine-types';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DEPTH_OF_FIELD_PARAMS,
  type DepthOfFieldParams,
} from '../features/depth-of-field/depth-of-field-params';
import { addAnalyticFogPass } from '../pipeline/analytic-fog-pass';
import type { RenderExtent } from '../pipeline/render-extent';
import { prepareStandardLighting } from '../pipeline/standard-lighting/prepare';
import { deriveStandardTopologyInput } from '../pipeline/standard-lighting/topology';
import { standardPipeline } from '../pipeline/standard-pipeline';
import { DEFAULT_STANDARD_PROFILE, STANDARD_PIPELINE_ID } from '../pipeline/standard-profile';
import { scenePipelinePreparations } from '../record/scene-pipeline-preparation';
import type { RenderPipelineFrame, RenderPipelineTopology } from '../render-pipeline';
import { createRenderPipelineTarget } from '../render-pipeline';
import { selectTestStandardClusterTransport as selectStandardClusterTransport } from './cluster-test-abi';

let device: RhiDevice;

beforeAll(async () => {
  const adapter = await rhi.requestAdapter();
  if (!adapter.ok) throw adapter.error;
  const result = await adapter.value.requestDevice();
  if (!result.ok) throw result.error;
  device = result.value;
});

function topology(
  bloom: 'off' | 'on',
  options: {
    readonly antialias?: 'fxaa' | 'taa' | 'msaa' | 'msaa-fxaa';
    readonly depthOfField?: boolean;
    readonly extent?: RenderExtent;
  } = {},
): RenderPipelineTopology {
  return {
    pipelineId: STANDARD_PIPELINE_ID,
    standardProfile: DEFAULT_STANDARD_PROFILE,
    config: { ambientOcclusion: { enabled: false } },
    surface: {
      width: 640,
      height: 360,
      storageFormat: 'bgra8unorm',
      viewFormat: 'bgra8unorm-srgb',
    },
    ...(options.extent === undefined ? {} : { extent: options.extent }),
    temporal: { taa: options.antialias === 'taa', motionBlur: false },
    camera: {
      tonemap: 'aces-filmic',
      antialias: options.antialias ?? 'fxaa',
      bloom,
      bloomIntensity: 1,
      ...(options.depthOfField === true
        ? { depthOfField: { blurSide: 'both' as const, useNear: true, useFar: true } }
        : {}),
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
      multisample: true,
      maxColorAttachments: 8,
      maxColorAttachmentBytesPerSample: 64,
    },
    featureTopologySignature: 'none',
    gpuDrivenTopologySignature: '',
    opaque: { lane: 'forward', lateOcclusion: true },
  };
}

function clusteredStandardLighting() {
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
  const lighting = deriveStandardTopologyInput({
    kind: 'clustered',
    prepared: prepared.value,
    transport: transport.value,
  });
  if (!lighting.ok) throw lighting.error;
  return lighting.value;
}

function importedTaaHistory(graph: RenderGraphBuilder<RenderPipelineFrame>) {
  const target = (
    label: string,
    format: 'rgba16float' | 'r8unorm' | 'rgba8unorm' = 'rgba16float',
  ) => {
    const texture = graph.importTexture(
      label,
      { format, size: 'surface', usage: 0x17 },
      (frame) => frame.outputTarget().texture,
    );
    if (!texture.ok) throw texture.error;
    const view = graph.importView(
      texture.value,
      { label: `${label}.view` },
      (frame) => frame.outputTarget().view,
    );
    if (!view.ok) throw view.error;
    return { texture: texture.value, view: view.value, format, sampleCount: 1 as const };
  };
  return {
    currentColor: target('taa-history-current-color'),
    previousColor: target('taa-history-previous-color'),
    currentTemporal: target('taa-history-current-temporal'),
    previousTemporal: target('taa-history-previous-temporal'),
    currentStability: target('taa-history-current-stability', 'r8unorm'),
    previousStability: target('taa-history-previous-stability', 'r8unorm'),
    currentFlicker: target('taa-history-current-flicker', 'rgba8unorm'),
    previousFlicker: target('taa-history-previous-flicker', 'rgba8unorm'),
  };
}

function inspect(
  fog: boolean,
  options: {
    readonly antialias?: 'fxaa' | 'taa' | 'msaa' | 'msaa-fxaa';
    readonly depthOfField?: boolean;
    readonly extent?: RenderExtent;
    readonly unfoggedOpaque?: true;
    readonly volumeLane?: 'forward' | 'deferred';
  } = {},
) {
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const taaHistory = options.antialias === 'taa' ? importedTaaHistory(graph) : undefined;
  const built = standardPipeline.build(
    {
      graph,
      standardLighting: clusteredStandardLighting(),
      capabilities: { rgba16floatRenderable: true },
      ...(taaHistory === undefined ? {} : { taaHistory }),
      ...(options.depthOfField === true
        ? {
            camera: {
              depthOfField: DEFAULT_DEPTH_OF_FIELD_PARAMS satisfies DepthOfFieldParams,
            },
          }
        : {}),
      projectGpuDriven: () => ok(undefined),
      contributeFeatures: (request) => {
        if (
          options.volumeLane === undefined ||
          request.placement !== 'scene' ||
          request.passNames?.length !== 0
        )
          return ok(undefined);
        const color = request.targets.find(
          (target) => target.kind === 'scene-color' && target.name === 'linear-hdr',
        );
        if (color === undefined) return ok(undefined);
        return graph.addComputePass('observe-fogged-scene', {
          accesses: [{ resource: color.view, usage: 'sampled-read' }],
          encode: () => {},
        });
      },
    },
    {
      ...topology('on', options),
      analyticFog: fog,
      ...(options.volumeLane === undefined
        ? {}
        : {
            standardProfile: { ...DEFAULT_STANDARD_PROFILE, renderPath: options.volumeLane },
            opaque: { lane: options.volumeLane, lateOcclusion: true },
            transmissionDemand: { activeCount: 1, needsRoughMips: false },
            volumetricFog: {
              enabled: true,
              format: 'rgba16float' as const,
              extent: { width: 12, height: 8, depth: 8 },
            },
          }),
      ...(options.unfoggedOpaque === undefined ? {} : { unfoggedOpaque: true }),
    },
  );
  if (!built.ok) throw built.error;
  const compiled = graph.compile({ device, surfaceSize: { width: 640, height: 360 } });
  if (!compiled.ok) throw compiled.error;
  return compiled.value.inspect();
}

describe('analytic distance and height fog graph', () => {
  it('blends the shared fog kernel into the actual 4x opaque target and resolves its average', async () => {
    const localDevice = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
    const shader = (await rhi.createShaderModule(localDevice, { code: 'synthetic' })).unwrap();
    const graph = new RenderGraphBuilder<RenderPipelineFrame>();
    const color = createRenderPipelineTarget(graph, 'color-msaa', {
      format: 'rgba16float',
      size: 'surface',
      sampleCount: 4,
    }).unwrap();
    const resolve = createRenderPipelineTarget(graph, 'color-average', {
      format: 'rgba16float',
      size: 'surface',
      sampleCount: 1,
    }).unwrap();
    const depth = createRenderPipelineTarget(graph, 'depth-msaa', {
      format: 'depth32float-stencil8',
      size: 'surface',
      sampleCount: 4,
    }).unwrap();
    graph
      .addRasterPass('opaque', {
        accesses: [
          { resource: color.view, usage: 'color-attachment' },
          { resource: depth.view, usage: 'depth-stencil-write' },
        ],
        colorAttachments: [
          {
            view: color.view,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 1, g: 1, b: 1, a: 1 },
          },
        ],
        depthStencilAttachment: {
          view: depth.view,
          depthLoadOp: 'clear',
          depthStoreOp: 'store',
          depthClearValue: 0,
          stencilLoadOp: 'clear',
          stencilStoreOp: 'store',
          stencilClearValue: 0,
        },
        encodeDirect: () => {},
      })
      .unwrap();
    const depthSample = graph.view(depth.texture, { aspect: 'depth-only' }).unwrap();
    const rasters = vi.spyOn(graph, 'addRasterPass');
    addAnalyticFogPass(graph, { color, depth: depthSample, resolve }).unwrap();
    expect(rasters.mock.calls.at(-1)?.[1].colorAttachments).toEqual([
      expect.objectContaining({
        view: color.view,
        resolveTarget: resolve.view,
        loadOp: 'load',
        storeOp: 'store',
      }),
    ]);
    const pipelines = vi.spyOn(localDevice, 'createRenderPipeline');
    const layouts = vi.spyOn(localDevice, 'createBindGroupLayout');
    const groups = vi.spyOn(localDevice, 'createBindGroup');
    const uniform = localDevice.createBuffer({ size: 4096, usage: 72 }).unwrap();
    const compiled = graph
      .compile({ device: localDevice, surfaceSize: { width: 8, height: 8 } })
      .unwrap();
    let moduleReady = false;
    const pending = new RhiError({
      code: 'rhi-not-available',
      expected: 'the lazy fog shader module finishes preparation',
      hint: 'retry preparation after the module is ready',
    });
    const createModule = vi.fn(() => (moduleReady ? ok(shader) : err(pending)));
    const frame = {
      encoder: localDevice.createCommandEncoder().unwrap(),
      runtime: {
        device: localDevice,
        lookupPostProcess: () => ({ source: 'synthetic' }),
        shaderModuleFactory: { createShaderModule: createModule },
      },
      pipelineState: { viewUniformBuffer: uniform },
      frameState: {},
    } as unknown as RenderPipelineFrame;
    const preparations = scenePipelinePreparations(graph);
    expect(preparations).toHaveLength(1);
    const prepare = preparations[0];
    if (prepare === undefined) throw new Error('Missing graph-owned fog preparation');
    expect(prepare.kind).toBe('utility');
    const context = frame as Parameters<typeof prepare>[0];
    expect(() => prepare(context, new Map())).not.toThrow();
    expect(context.frameState.pipelinePreparationPendingReason).toEqual({
      code: 'scene-pipeline-preparation',
    });
    expect(pipelines).not.toHaveBeenCalled();
    moduleReady = true;
    prepare(context, new Map());
    expect(pipelines).toHaveBeenCalledTimes(1);
    createModule.mockClear();
    compiled.execute(frame).unwrap();
    expect(createModule).not.toHaveBeenCalled();
    expect(pipelines).toHaveBeenCalledTimes(1);
    expect(pipelines.mock.calls.at(-1)?.[0]).toMatchObject({
      multisample: { count: 4 },
      fragment: {
        entryPoint: 'fs_msaa',
        targets: [
          {
            format: 'rgba16float',
            blend: {
              color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
              alpha: { srcFactor: 'zero', dstFactor: 'one' },
            },
          },
        ],
      },
    });
    expect(layouts.mock.calls.at(-1)?.[0].entries).toContainEqual(
      expect.objectContaining({
        binding: 2,
        texture: { sampleType: 'depth', viewDimension: '2d', multisampled: true },
      }),
    );
    const entries = groups.mock.calls.at(-1)?.[0].entries;
    expect(entries === undefined ? [] : Array.from(entries, (entry) => entry.binding)).toEqual([
      0, 2,
    ]);
    (await compiled.retire()).unwrap();
    localDevice.destroyBuffer(uniform).unwrap();
  });
  it('keeps native FXAA after multisampled fog and resolve', () => {
    const names = inspect(true, { antialias: 'msaa-fxaa' }).passes.map((pass) => pass.name);
    expect(names).toContain('fxaa');
    expect(names.indexOf('main')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('fxaa')).toBeGreaterThan(names.indexOf('main'));
  });
  it('keeps ordinary MSAA height fog in surface writers without a fullscreen fog pass', () => {
    const info = inspect(true, { antialias: 'msaa' });
    expect(info.passes.some((pass) => pass.name === 'analytic-fog')).toBe(false);
    expect(
      info.resources.find((resource) => resource.label === 'scene-color-msaa')?.descriptor,
    ).toMatchObject({ sampleCount: 4 });
    expect(
      info.resources.find((resource) => resource.label === 'scene-depth')?.descriptor,
    ).toMatchObject({ sampleCount: 4 });
    const main = info.passes.find((pass) => pass.name === 'main');
    expect(main?.accesses).toContainEqual({
      resource: 'scene-color-msaa',
      usage: 'color-attachment',
    });
    const names = info.passes.map((pass) => pass.name);
    expect(names.indexOf('main')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('transparent')).toBeGreaterThan(names.indexOf('main'));
  });
  it('is absent when disabled, with no fog target or volume history', () => {
    const info = inspect(false);
    expect(info.passes.some((p) => p.name === 'analytic-fog')).toBe(false);
    expect(info.resources.filter((r) => r.label.startsWith('analytic-fog'))).toHaveLength(0);
  });
  it.each([
    'forward',
    'deferred',
  ] as const)('orders opaque fog, translucent surfaces and the integrated volume in %s', (volumeLane) => {
    const names = inspect(true, { volumeLane }).passes.map((pass) => pass.name);
    const stages = [
      volumeLane === 'forward' ? 'main' : 'analytic-fog',
      'transparent-before-transmission',
      'transmission-backdrop-copy',
      'transmission-forward',
      'volume-integrate',
      'volume-composite',
      'observe-fogged-scene',
    ];
    expect(names.filter((name) => stages.includes(name))).toEqual(stages);
  });

  it('adds no depth reconstruction or volume history for native surface height fog', () => {
    const info = inspect(true);
    const names = info.passes.map((pass) => pass.name);
    expect(names).not.toContain('analytic-fog');
    expect(names.indexOf('main')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('transparent')).toBeGreaterThan(names.indexOf('main'));
    expect(names.indexOf('bloom-horizontal-0')).toBeGreaterThan(names.indexOf('transparent'));
    expect(names.some((name) => name.startsWith('volume-'))).toBe(false);
    expect(info.resources.some((resource) => resource.label.startsWith('analytic-fog'))).toBe(
      false,
    );
  });

  it('adds no unfogged opaque pass unless a fog:false opaque material is present', () => {
    const names = inspect(true).passes.map((p) => p.name);
    expect(names).not.toContain('main-unfogged');
  });

  it('keeps fog:false opaque materials on their View slot without a second geometry pass', () => {
    const names = inspect(true, { unfoggedOpaque: true }).passes.map((pass) => pass.name);
    expect(names).not.toContain('analytic-fog');
    expect(names).not.toContain('main-unfogged');
    expect(names.filter((name) => name === 'main')).toHaveLength(1);
    expect(names).toEqual(inspect(false, { unfoggedOpaque: true }).passes.map((pass) => pass.name));
  });

  it('keeps fog on the internal lattice before TAA and DoF', () => {
    const extent: RenderExtent = {
      outputWidth: 640,
      outputHeight: 360,
      internalWidth: 320,
      internalHeight: 176,
      scale: 0.5,
      generation: 1,
    };
    for (const antialias of ['taa', 'fxaa'] as const) {
      const info = inspect(true, { antialias, depthOfField: true, extent });
      const names = info.passes.map((p) => p.name);
      const color = info.resources.find((resource) => resource.label === 'scene-color');
      const depth = info.resources.find((resource) => resource.label === 'scene-depth');
      expect(color?.descriptor).toEqual(expect.objectContaining({ width: 320, height: 176 }));
      expect(depth?.descriptor).toEqual(expect.objectContaining({ width: 320, height: 176 }));
      const resolve = names.indexOf(antialias === 'taa' ? 'taa-resolve' : 'fxaa');
      expect(names).not.toContain('analytic-fog');
      if (resolve >= 0) expect(names.indexOf('main')).toBeLessThan(resolve);
    }
  });
});

it('retains fog bindings until physical resources change and retries failed replacement', async () => {
  const adapter = (await rhi.requestAdapter()).unwrap();
  const localDevice = (await adapter.requestDevice()).unwrap();
  const shader = (await rhi.createShaderModule(localDevice, { code: 'synthetic' })).unwrap();
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const color = createRenderPipelineTarget(graph, 'color', {
    format: 'rgba8unorm',
    size: 'surface',
  }).unwrap();
  const depth = graph
    .importTexture(
      'depth',
      { format: 'depth32float', size: 'surface', usage: 20 },
      (frame) => frame.outputTarget().texture,
    )
    .unwrap();
  const view = graph
    .importView(depth, { aspect: 'depth-only' }, (frame) => frame.outputTarget().view)
    .unwrap();
  graph
    .addRasterPass('clear', {
      accesses: [{ resource: color.view, usage: 'color-attachment' }],
      colorAttachments: [
        {
          view: color.view,
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
      encode: () => {},
    })
    .unwrap();
  addAnalyticFogPass(graph, { color, depth: view }).unwrap();
  const compiled = graph
    .compile({ device: localDevice, surfaceSize: { width: 8, height: 8 } })
    .unwrap();
  const makeDepth = () => {
    const texture = localDevice
      .createTexture({ format: 'depth32float', size: { width: 8, height: 8 }, usage: 20 })
      .unwrap();
    return {
      texture,
      view: localDevice.createTextureView(texture, { aspect: 'depth-only' }).unwrap(),
    };
  };
  const buffer = () => localDevice.createBuffer({ size: 4096, usage: 72 }).unwrap();
  let currentDepth = makeDepth();
  let uniform = buffer();
  const create = vi.spyOn(localDevice, 'createBindGroup');
  const execute = () =>
    compiled.execute({
      encoder: localDevice.createCommandEncoder().unwrap(),
      outputTarget: () => ({ texture: currentDepth.texture, view: currentDepth.view }),
      runtime: {
        device: localDevice,
        lookupPostProcess: () => ({ source: 'synthetic' }),
        shaderModuleFactory: { createShaderModule: () => ok(shader) },
      },
      pipelineState: { viewUniformBuffer: uniform },
    } as unknown as RenderPipelineFrame);
  execute().unwrap();
  execute().unwrap();
  expect(create).toHaveBeenCalledTimes(1);
  const original = currentDepth;
  currentDepth = makeDepth();
  execute().unwrap();
  expect(create).toHaveBeenCalledTimes(2);
  const originalUniform = uniform;
  uniform = buffer();
  create.mockReturnValueOnce(
    err(new RhiError({ code: 'webgpu-runtime-error', expected: 'bindings', hint: 'test failure' })),
  );
  expect(execute().ok).toBe(false);
  execute().unwrap();
  execute().unwrap();
  expect(create).toHaveBeenCalledTimes(4);
  expect(create.mock.calls.at(-1)?.[0].entries).toEqual([
    {
      binding: 0,
      resource: { kind: 'buffer', value: { buffer: uniform, size: expect.any(Number) } },
    },
    { binding: 1, resource: { kind: 'textureView', value: currentDepth.view } },
  ]);
  (await compiled.retire()).unwrap();
  localDevice.destroyTexture(original.texture).unwrap();
  localDevice.destroyTexture(currentDepth.texture).unwrap();
  localDevice.destroyBuffer(originalUniform).unwrap();
  localDevice.destroyBuffer(uniform).unwrap();
});
