import { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import type { RhiDevice } from '@forgeax/engine-rhi';
import { createShaderModuleImmediate, rhi } from '@forgeax/engine-rhi-null';
import { expect, it, vi } from 'vitest';
import { DeviceScope } from '../device/device-scope';
import { addAtmospherePackedLuts } from '../environment/background';
import { selectEnvironment } from '../environment/frame';
import { releaseAtmosphere, retainAtmosphere } from '../environment/storage';
import { atmosphereVisibilityGroup } from '../environment/visibility';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type { RenderPipelineFrame } from '../render-pipeline';
import { earthAtmosphere } from './atmosphere-fixture';

it('binds a Beer shadow without float32 filtering and retains the Atmosphere fallback and samplers', async () => {
  const backing = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const caps = { ...backing.caps, float32Filterable: false };
  const createBindGroupLayout = vi.fn(backing.createBindGroupLayout.bind(backing));
  const createBindGroup = vi.fn(backing.createBindGroup.bind(backing));
  const device: RhiDevice = new Proxy(backing, {
    get(target, key) {
      if (key === 'caps') return caps;
      if (key === 'createBindGroupLayout') return createBindGroupLayout;
      if (key === 'createBindGroup') return createBindGroup;
      const member = Reflect.get(target, key, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
  const beer = device
    .createTexture({
      size: { width: 4, height: 4, depthOrArrayLayers: 1 },
      format: 'rgba32float',
      usage: 0x14,
    })
    .unwrap();
  const beerView = device.createTextureView(beer, { dimension: '2d' }).unwrap();
  const white = device
    .createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: 0x04,
    })
    .unwrap();
  const whiteView = device.createTextureView(white, { dimension: '2d' }).unwrap();
  const depth = device
    .createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 2 },
      format: 'depth32float',
      usage: 0x04,
    })
    .unwrap();
  const directionalView = device.createTextureView(depth, { dimension: '2d-array' }).unwrap();
  const comparison = device.createSampler({ compare: 'greater-equal' }).unwrap();
  const filtering = device.createSampler({ minFilter: 'linear', magFilter: 'linear' }).unwrap();
  const viewBuffer = device.createBuffer({ size: VIEW_UNIFORM_BYTES, usage: 0x40 }).unwrap();
  const frame = {
    runtime: { device },
    pipelineState: {
      perPassResources: { shadowSampler: comparison },
      shadowArrayFallbackTextureView: directionalView,
      defaultWhiteTextureView: whiteView,
      viewLinearSampler: filtering,
    },
  } as unknown as RenderPipelineFrame;

  expect(device.caps.float32Filterable).toBe(false);
  atmosphereVisibilityGroup(frame, viewBuffer, 0, directionalView, beerView);
  atmosphereVisibilityGroup(frame, viewBuffer, 0);
  expect(createBindGroupLayout).toHaveBeenCalledTimes(1);
  expect(createBindGroupLayout.mock.calls[0]?.[0].entries).toEqual(
    expect.arrayContaining([
      { binding: 0, visibility: 6, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      { binding: 1, visibility: 6, sampler: { type: 'comparison' } },
      {
        binding: 2,
        visibility: 6,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      },
      { binding: 3, visibility: 6, sampler: { type: 'filtering' } },
    ]),
  );
  const groups = createBindGroup.mock.calls.map(([descriptor]) => descriptor);
  expect(groups).toHaveLength(2);
  expect(groups[0]?.layout).toBe(groups[1]?.layout);
  for (const [index, cloud] of [beerView, whiteView].entries()) {
    expect(groups[index]?.entries).toEqual(
      expect.arrayContaining([
        { binding: 0, resource: { kind: 'textureView', value: directionalView } },
        { binding: 1, resource: { kind: 'sampler', value: comparison } },
        { binding: 2, resource: { kind: 'textureView', value: cloud } },
        { binding: 3, resource: { kind: 'sampler', value: filtering } },
      ]),
    );
  }
});

it('executes packed atmosphere distant_sky_light without reading undeclared directional shadows', async () => {
  const device = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap();
  const runtime = { device, deviceScope: DeviceScope.create(1, 'packed-atmosphere-visibility') };
  const selected = selectEnvironment({
    environments: [
      {
        kind: 'atmosphere',
        entityKey: 1,
        sourceKey: 'sky',
        atmosphere: earthAtmosphere,
      },
    ],
    fogs: [],
    suns: [{ entityKey: 2, direction: [0.3, 0.8, 0.5], color: [1, 1, 1], intensity: 100000 }],
  }).unwrap();
  const retained = retainAtmosphere(runtime, selected);
  const clusterTex = device
    .createTexture({
      size: { width: 1024, height: 64, depthOrArrayLayers: 1 },
      format: 'rgba32uint',
      usage: 0x14,
    })
    .unwrap();
  const shadowTex = device
    .createTexture({
      size: { width: 16, height: 16, depthOrArrayLayers: 2 },
      format: 'depth32float',
      usage: 0x14,
    })
    .unwrap();
  const shadowFallbackTex = device
    .createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 2 },
      format: 'depth32float',
      usage: 0x04,
    })
    .unwrap();
  const whiteTex = device
    .createTexture({
      size: { width: 1, height: 1, depthOrArrayLayers: 1 },
      format: 'rgba8unorm',
      usage: 0x04,
    })
    .unwrap();
  const viewBuf = device.createBuffer({ size: VIEW_UNIFORM_BYTES, usage: 0x40 }).unwrap();
  const comparison = device.createSampler({ compare: 'greater-equal' }).unwrap();
  const linear = device.createSampler({ minFilter: 'linear', magFilter: 'linear' }).unwrap();
  const shadowFallbackView = device
    .createTextureView(shadowFallbackTex, { dimension: '2d-array' })
    .unwrap();
  const whiteView = device.createTextureView(whiteTex, { dimension: '2d' }).unwrap();
  const shaderModuleFactory = {
    createShaderModule: () => createShaderModuleImmediate(device, { code: '' }),
  };

  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const clusterGraphTex = graph
    .importTexture(
      'standard-cluster-tables',
      { format: 'rgba32uint', size: { width: 1024, height: 64 }, usage: 0x14 },
      () => clusterTex,
    )
    .unwrap();
  const clusterGraphView = graph.view(clusterGraphTex, { dimension: '2d' }).unwrap();
  const captureParams = graph
    .importBuffer('capture-params', { size: VIEW_UNIFORM_BYTES, usage: 0x40 }, () => viewBuf)
    .unwrap();
  const dirShadowTex = graph
    .importTexture(
      'directional-shadow-depth',
      {
        format: 'depth32float',
        size: { width: 16, height: 16, depthOrArrayLayers: 2 },
        usage: 0x14,
      },
      () => shadowTex,
    )
    .unwrap();
  const dirShadowView = graph.view(dirShadowTex, { dimension: '2d-array' }).unwrap();

  addAtmospherePackedLuts(
    graph,
    {
      kind: 'texture',
      texture: clusterGraphView,
      textureLayout: {
        width: 1024,
        height: 64,
        atmosphere: { originY: 14, writeHeight: 50 },
      } as never,
      resolve: () =>
        ({
          atmosphereContent: {
            medium: {},
            aerial: {},
          },
        }) as never,
    } as never,
    captureParams,
    () => true,
    { directional: dirShadowView },
  ).unwrap();

  const compiled = graph.compile({ device, surfaceSize: { width: 16, height: 16 } }).unwrap();
  const encoder = device.createCommandEncoder().unwrap();
  const frame = {
    runtime: { ...runtime, shaderModuleFactory },
    encoder,
    frameState: { pendingAtmospherePublishes: [] },
    capturedAtmosphere: retained.storage,
    atmosphereShaders: { lutsFragment: '// stub' },
    camera: {
      position: new Float32Array([0, 2, 0]),
      world: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 2, 0, 1]),
      fov: 60,
      aspect: 1,
      near: 0.1,
      far: 1000,
      projection: 'perspective',
    },
    viewUniformBuffer: viewBuf,
    viewUniformData: {
      cameraPosition: [0, 2, 0],
      forward: [0, 0, -1],
      near: 0.1,
      far: 1000,
    },
    pipelineState: {
      viewUniformBuffer: viewBuf,
      perPassResources: { shadowSampler: comparison, shadowCascadeCount: 0 },
      shadowArrayFallbackTextureView: shadowFallbackView,
      defaultWhiteTextureView: whiteView,
      viewLinearSampler: linear,
    },
  } as unknown as RenderPipelineFrame;

  const exec = compiled.execute(frame);
  releaseAtmosphere(runtime);
  retained.release();
  runtime.deviceScope.retire();
  if (!exec.ok) {
    const cause = (exec.error as { detail?: { cause?: unknown } }).detail?.cause;
    throw cause instanceof Error ? cause : exec.error;
  }
  expect(exec.ok).toBe(true);
});
