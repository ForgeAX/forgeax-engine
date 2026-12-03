import { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import { expect, it, vi } from 'vitest';
import type {
  RenderPipelineBuildContext,
  RenderPipelineFrame,
  RenderPipelineTopology,
} from '../../render-pipeline';
import { createRenderPipelineTarget } from '../../render-pipeline';
import { addWaterSlwPasses } from '../slw-graph';

it('clears all optical outputs to zero coverage so non-Water pixels preserve the paired scene', () => {
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const size = { width: 16, height: 16 };
  const color = createRenderPipelineTarget(graph, 'scene', {
    format: 'rgba16float',
    size,
  }).unwrap();
  const depth = createRenderPipelineTarget(graph, 'depth', {
    format: 'depth32float-stencil8',
    size,
  }).unwrap();
  const temporal = createRenderPipelineTarget(graph, 'scene-temporal', {
    format: 'rgba16float',
    size,
  }).unwrap();
  const view = graph.createBuffer('view', { size: 2048 }).unwrap();
  const raster = vi.spyOn(graph, 'addRasterPass');
  const result = addWaterSlwPasses({
    graph,
    topology: {} as RenderPipelineTopology,
    context: { graph } as RenderPipelineBuildContext<RenderPipelineFrame>,
    color,
    depth,
    opaqueTemporal: temporal,
    receiver: { sampled: [], spotShadow: depth, extraAccesses: [] },
    view,
    foamSimulation: { kind: 'no-simulation' },
    ...size,
  });
  expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true);
  const optical = raster.mock.calls.find(([name]) => name === 'water-slw-inner-color')?.[1];
  expect(optical?.colorAttachments).toHaveLength(3);
  for (const attachment of optical?.colorAttachments ?? []) {
    expect(attachment).toMatchObject({ loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 } });
  }
  const prepass = raster.mock.calls.find(([name]) => name === 'water-depth-prepass')?.[1];
  expect(prepass?.colorAttachments).toMatchObject([
    { loadOp: 'clear' },
    { view: temporal.view, loadOp: 'load' },
  ]);
  expect(prepass?.depthStencilAttachment).toBeDefined();
  expect(raster.mock.calls.some(([name]) => name === 'water-scene-temporal')).toBe(false);
});

it('writes Deferred SLW directly into scene color and GBuffer and classifies 8x8 water tiles', () => {
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const size = { width: 32, height: 16 };
  const color = createRenderPipelineTarget(graph, 'hdrp-scene-color', {
    format: 'rgba16float',
    size,
  }).unwrap();
  const depth = createRenderPipelineTarget(graph, 'hdrp-depth', {
    format: 'depth32float-stencil8',
    size,
  }).unwrap();
  const gbufferA = createRenderPipelineTarget(graph, 'gbuffer-normal-roughness', {
    format: 'r32uint',
    size,
  }).unwrap();
  const gbufferB = createRenderPipelineTarget(graph, 'gbuffer-dielectric-specular', {
    format: 'r32uint',
    size,
  }).unwrap();
  const temporal = createRenderPipelineTarget(graph, 'standard-scene-temporal', {
    format: 'rgba16float',
    size,
  }).unwrap();
  const view = graph.createBuffer('view', { size: 2048 }).unwrap();
  const raster = vi.spyOn(graph, 'addRasterPass');
  const compute = vi.spyOn(graph, 'addComputePass');
  const result = addWaterSlwPasses({
    graph,
    topology: {} as RenderPipelineTopology,
    context: { graph } as RenderPipelineBuildContext<RenderPipelineFrame>,
    color,
    depth,
    opaqueTemporal: temporal,
    gbuffer: { compact: true, normal: gbufferA, material: gbufferB },
    receiver: { sampled: [], spotShadow: depth, extraAccesses: [] },
    view,
    foamSimulation: { kind: 'no-simulation' },
    ...size,
  });
  expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true);
  if (!result.ok) return;
  expect(result.value.depth).toBe(depth);
  expect(result.value.tileList).toBeDefined();
  expect(result.value.tileIndirect).toBeDefined();
  expect(raster.mock.calls.some(([name]) => name === 'water-depth-prepass')).toBe(false);
  const inner = raster.mock.calls.find(([name]) => name === 'water-slw-inner-color')?.[1];
  expect(inner?.colorAttachments).toMatchObject([
    { view: color.view, loadOp: 'load' },
    { view: gbufferA.view, loadOp: 'load' },
    { view: gbufferB.view, loadOp: 'load' },
    { view: temporal.view, loadOp: 'load' },
  ]);
  expect(compute.mock.calls.map(([name]) => name)).toEqual(
    expect.arrayContaining(['water-tile-reset', 'water-tile-classify']),
  );
  const composite = raster.mock.calls.find(([name]) => name === 'water-reflection-composite')?.[1];
  expect(composite?.colorAttachments).toMatchObject([{ view: color.view, loadOp: 'load' }]);
});

it('writes Direct Forward SLW without water-depth-prepass and splits TAA transmission reactivity', () => {
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const size = { width: 32, height: 16 };
  const color = createRenderPipelineTarget(graph, 'scene-color', {
    format: 'rgba16float',
    size,
  }).unwrap();
  const depth = createRenderPipelineTarget(graph, 'scene-depth', {
    format: 'depth32float-stencil8',
    size,
  }).unwrap();
  const velocity = createRenderPipelineTarget(graph, 'scene-velocity', {
    format: 'r32uint',
    size,
  }).unwrap();
  const view = graph.createBuffer('view', { size: 2048 }).unwrap();
  const raster = vi.spyOn(graph, 'addRasterPass');
  const copy = vi.spyOn(graph, 'addCopyPass');
  const result = addWaterSlwPasses({
    graph,
    topology: { camera: { antialias: 'taa' } } as RenderPipelineTopology,
    context: { graph } as RenderPipelineBuildContext<RenderPipelineFrame>,
    color,
    forward: true,
    depth,
    sceneVelocity: velocity,
    receiver: { sampled: [], spotShadow: depth, extraAccesses: [] },
    view,
    foamSimulation: { kind: 'no-simulation' },
    ...size,
  });
  expect(result.ok, result.ok ? '' : JSON.stringify(result.error)).toBe(true);
  if (!result.ok) return;
  expect(result.value.depth).toBe(depth);
  expect(result.value.coverage).toBeUndefined();
  expect(result.value.transmissionReactivity).toBeDefined();
  const rasterNames = raster.mock.calls.map(([name]) => name);
  expect(rasterNames).not.toContain('water-depth-prepass');
  expect(rasterNames).not.toContain('water-nearest-raw-depth');
  expect(copy.mock.calls.map(([name]) => name)).not.toContain('water-depth-copy');
  expect(rasterNames.indexOf('water-opaque-motion')).toBeGreaterThanOrEqual(0);
  expect(rasterNames.indexOf('water-opaque-motion')).toBeLessThan(
    rasterNames.indexOf('water-slw-inner-color'),
  );
  expect(rasterNames.indexOf('water-slw-inner-color')).toBeLessThan(
    rasterNames.indexOf('water-transmission-reactivity'),
  );
  const inner = raster.mock.calls.find(([name]) => name === 'water-slw-inner-color')?.[1];
  expect(inner?.colorAttachments).toMatchObject([
    { view: color.view, loadOp: 'load' },
    { view: velocity.view, loadOp: 'load' },
  ]);
  expect(inner?.depthStencilAttachment).toMatchObject({ view: depth.view, depthLoadOp: 'load' });
});
