import type { RenderGraphBuilder, RenderGraphFrame } from '@forgeax/engine-render-graph';
import type { BindGroup, RhiDevice, TextureView } from '@forgeax/engine-rhi';
import { shaderSourceDescriptor } from '@forgeax/engine-types';
import { resolvedGraphBuffer } from '../compute-graph-state';
import { writeUintTableRange } from '../device/uint-table';
import { currentRenderFeaturePass } from '../features/frame-execution';
import type { RenderFeaturePlanExecutionPass } from '../features/graphics-projection';
import {
  importRenderFeatureGraphBuffer,
  type RenderFeatureGraphBufferState,
} from '../features/render-graph-resources';
import type { RenderPipelineFrame } from '../render-pipeline';
import { deformationRasterExtent } from './raster-layout';
import { deformationRasterShader } from './shader';

function createState(frame: RenderGraphFrame, volume: boolean) {
  const runtime = (frame as RenderPipelineFrame).runtime;
  const device = runtime.device;
  const label = volume ? 'soft-body-texture-vertex' : 'cloth-texture-vertex';
  const factory = runtime.immediateShaderModuleFactory ?? runtime.shaderModuleFactory;
  if (!factory) throw new Error('Cloth requires a renderer shader module factory');
  const module = factory
    .createShaderModule(shaderSourceDescriptor(deformationRasterShader(volume), label))
    .unwrap();
  const layout = device
    .createBindGroupLayout({
      label,
      entries: [
        { binding: 0, visibility: 1, texture: { sampleType: 'uint', viewDimension: '2d' } },
      ],
    })
    .unwrap();
  const pipeline = device
    .createRenderPipeline({
      label,
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap(),
      vertex: {
        module,
        entryPoint: 'deform',
        buffers: [
          {
            arrayStride: 64,
            stepMode: 'instance',
            attributes: Array.from({ length: 4 }, (_, i) => ({
              shaderLocation: i,
              offset: i * 16,
              format: 'float32x4' as const,
            })),
          },
          {
            arrayStride: 48,
            stepMode: 'instance',
            attributes: [
              { shaderLocation: 4, offset: 12, format: 'float32x3' },
              { shaderLocation: 5, offset: 24, format: 'float32x2' },
              { shaderLocation: 6, offset: 32, format: 'float32x4' },
            ],
          },
        ],
      },
      primitive: { topology: 'point-list' },
      fragment: { module, entryPoint: 'publish', targets: [{ format: 'rgba32uint' }] },
    })
    .unwrap();
  return { label, layout, pipeline, bindGroups: new WeakMap<TextureView, BindGroup>() };
}
const clothStates = new WeakMap<RhiDevice, ReturnType<typeof createState>>();
const volumeStates = new WeakMap<RhiDevice, ReturnType<typeof createState>>();

/** WebGL 2 reads unsigned texels in the vertex stage. Publish the packed GPU
 * result once per changed pose for every ordinary surface and shadow draw. */
export function addDeformationTextureGraph<F extends RenderGraphFrame>(
  graph: RenderGraphBuilder<F>,
  buffers: RenderFeatureGraphBufferState,
  pass: RenderFeaturePlanExecutionPass,
  work: NonNullable<RenderFeaturePlanExecutionPass['deformationTexture']>,
  scope?: string,
) {
  const input = importRenderFeatureGraphBuffer(
    graph,
    buffers,
    `${pass.name}.binding`,
    work.bindings,
  );
  if (!input.ok) return input;
  const nodes = graph.createTexture(`${pass.name}.nodes`, {
    format: 'rgba32uint',
    size: { width: work.width, height: work.height },
    lifetime: 'persistent',
  });
  if (!nodes.ok) return nodes;
  const sampled = graph.view(nodes.value);
  if (!sampled.ok) return sampled;
  const output = importRenderFeatureGraphBuffer(
    graph,
    buffers,
    `${pass.name}.output`,
    work.destination,
  );
  if (!output.ok) return output;
  const size = deformationRasterExtent(work.vertexCount);
  const image = graph.createTexture(`${pass.name}.rows`, { format: 'rgba32uint', size });
  if (!image.ok) return image;
  const view = graph.view(image.value);
  if (!view.ok) return view;
  const executeIf = (frame: F) =>
    (currentRenderFeaturePass(frame, pass.featureIdentity, pass.name, scope) ?? pass).enabled !==
    false;
  const upload = graph.addCopyPass(`${pass.name}.upload`, {
    executeIf,
    accesses: [{ resource: sampled.value, usage: 'copy-dst' }],
    encodeDirect(_encoder, frame, resolver) {
      const current =
        currentRenderFeaturePass(frame, pass.featureIdentity, pass.name, scope)
          ?.deformationTexture ?? work;
      const data = current.pose;
      if (!data) return;
      writeUintTableRange(
        (frame as unknown as RenderPipelineFrame).runtime.device,
        resolver.texture(nodes.value).unwrap(),
        work.width,
        data.buffer as ArrayBuffer,
        0,
        data.byteLength,
      ).unwrap();
    },
  });
  if (!upload.ok) return upload;
  const draw = graph.addRasterPass(pass.name, {
    executeIf,
    accesses: [
      { resource: sampled.value, usage: 'sampled-read' },
      { resource: input.value, usage: 'vertex-read' },
      { resource: output.value, usage: 'vertex-read' },
      { resource: view.value, usage: 'color-attachment' },
    ],
    colorAttachments: [{ view: view.value, loadOp: 'clear', storeOp: 'store' }],
    encodeDirect(encoder, frame, resolver) {
      const device = (frame as unknown as RenderPipelineFrame).runtime.device;
      const states = work.volume ? volumeStates : clothStates;
      let state = states.get(device);
      if (!state) {
        state = createState(frame, work.volume);
        states.set(device, state);
      }
      encoder.setPipeline(state.pipeline);
      const palette = resolver.textureView(sampled.value).unwrap();
      let group = state.bindGroups.get(palette);
      if (!group) {
        group = device
          .createBindGroup({
            layout: state.layout,
            entries: [{ binding: 0, resource: { kind: 'textureView', value: palette } }],
          })
          .unwrap();
        state.bindGroups.set(palette, group);
      }
      encoder.setBindGroup(0, group);
      encoder.setVertexBuffer(0, resolvedGraphBuffer(resolver, input.value));
      encoder.setVertexBuffer(1, resolvedGraphBuffer(resolver, output.value));
      encoder.draw(3, work.vertexCount);
    },
  });
  if (!draw.ok) return draw;
  return graph.addCopyPass(`${pass.name}.publish`, {
    executeIf,
    accesses: [
      { resource: view.value, usage: 'copy-src' },
      { resource: output.value, usage: 'copy-dst' },
    ],
    encodeDirect(encoder, _frame, resolver) {
      encoder.copyTextureToBuffer(
        { texture: resolver.texture(image.value).unwrap() },
        {
          buffer: resolvedGraphBuffer(resolver, output.value),
          bytesPerRow: size.width * 16,
        },
        { ...size, depthOrArrayLayers: 1 },
      );
    },
  });
}
