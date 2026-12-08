import { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import type { Texture } from '@forgeax/engine-rhi';
import { rhi } from '@forgeax/engine-rhi-null';
import { expect, it } from 'vitest';
import type { RenderPipelineFrame } from '../render-pipeline';
import { addSubsurfaceDiffusion } from '../subsurface/graph';

it.each([
  17, 129, 2161,
])('owns a single full-resolution Burley pass at height %i', async (height) => {
  const adapter = (await rhi.requestAdapter()).unwrap();
  const device = (await adapter.requestDevice()).unwrap();
  const graph = new RenderGraphBuilder<RenderPipelineFrame>();
  const size = { width: 128, height };
  const textures: Texture[] = [];
  const target = (label: string, format: GPUTextureFormat) => {
    const texture = device.createTexture({ size, format, usage: 0x1f }).unwrap();
    textures.push(texture);
    const resource = graph
      .importTexture(label, { size, format, usage: 0x1f }, () => texture)
      .unwrap();
    return {
      texture: resource,
      view: graph.view(resource, {}).unwrap(),
      format,
      sampleCount: 1 as const,
    };
  };
  const scene = target('scene', 'rgba16float');
  const diffuse = target('diffuse', 'rgba16float');
  const profiles = target('profiles', 'rg32uint');
  const normal = target('normal', 'rg32uint');
  const depth = target('depth', 'depth32float');
  addSubsurfaceDiffusion(graph, {
    scene,
    diffuse,
    profiles: profiles.view,
    material: profiles.view,
    normal: normal.view,
    depth: depth.view,
    size,
    albedo: profiles.view,
    quality: 'high',
  }).unwrap();
  const compiled = graph.compile({ device, surfaceSize: size }).unwrap();
  try {
    const inspection = compiled.inspect();
    expect(inspection.passes.map(({ name }) => name)).toEqual([
      'subsurface-prepare',
      'subsurface-compose',
    ]);
    expect(inspection.passes[1]?.accesses).toContainEqual({
      resource: 'scene',
      usage: 'color-attachment',
    });
    expect(
      inspection.passes.flatMap((p) => p.accesses).filter((a) => a.resource === 'scene'),
    ).toHaveLength(1);
  } finally {
    (await compiled.retire()).unwrap();
    for (const texture of textures) device.destroyTexture(texture).unwrap();
  }
});
