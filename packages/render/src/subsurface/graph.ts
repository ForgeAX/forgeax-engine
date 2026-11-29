import type {
  GraphAccess,
  GraphBuffer,
  GraphResourceResolver,
  GraphTextureView,
  RenderGraphBuilder,
} from '@forgeax/engine-render-graph';
import {
  type BindGroupEntry,
  type BindGroupLayoutEntry,
  type RenderPipeline,
  RhiError,
  type ShaderModule,
} from '@forgeax/engine-rhi';
import { shaderSourceDescriptor } from '@forgeax/engine-types';
import { getOrCreateFromChain } from '../record/mesh-ssbo';
import type { _InternalRenderPipelineContext } from '../record/render-context';
import { registerScenePipelinePreparation } from '../record/scene-pipeline-preparation';
import type { RenderPipelineFrame, RenderPipelineTarget } from '../render-pipeline';
import { markPipelinePreparationPending } from '../render-system-presentation';
import { STANDARD_GBUFFER_COMPACT_PIPELINE_CONSTANTS } from '../standard-attachments';

const PARAM_BYTES = 96;
type Binding = {
  readonly layout: Omit<BindGroupLayoutEntry, 'visibility'>;
  readonly access: GraphAccess;
  readonly resolve: (resources: GraphResourceResolver) => BindGroupEntry['resource'];
};

function sampled(
  binding: number,
  view: GraphTextureView,
  sampleType: GPUTextureSampleType,
): Binding {
  return {
    layout: { binding, texture: { sampleType, viewDimension: '2d' } },
    access: { resource: view, usage: 'sampled-read' },
    resolve: (resources) => ({ kind: 'textureView', value: resources.textureView(view).unwrap() }),
  };
}

function bufferBinding(
  binding: number,
  resource: GraphBuffer,
  type: 'uniform' | 'storage' | 'read-only-storage',
  minBindingSize: number,
  initialized = false,
): Binding {
  return {
    layout: { binding, buffer: { type, minBindingSize } },
    access: {
      resource,
      usage:
        type === 'uniform'
          ? 'uniform-read'
          : type === 'read-only-storage'
            ? 'storage-read'
            : initialized
              ? 'storage-read-write'
              : 'storage-write',
    },
    resolve: (resources) => ({
      kind: 'buffer',
      value: { buffer: resources.buffer(resource).unwrap() },
    }),
  };
}

/** Full-resolution normalized diffusion and recombination of the separated lighting. */
export function addSubsurfaceDiffusion(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: {
    readonly scene: RenderPipelineTarget;
    readonly diffuse: RenderPipelineTarget;
    readonly profiles: GraphTextureView;
    readonly material: GraphTextureView;
    readonly normal: GraphTextureView;
    readonly depth: GraphTextureView;
    readonly size: { readonly width: number; readonly height: number };
    readonly albedo: GraphTextureView;
    readonly quality: 'low' | 'high';
    readonly compact?: true;
  },
) {
  const params = graph.createBuffer('subsurface-params', { size: PARAM_BYTES });
  if (!params.ok) return params;
  const payload = new ArrayBuffer(PARAM_BYTES);
  const viewParams = new Float32Array(payload, 0, 8);
  const profiles = new Uint32Array(payload, viewParams.byteLength);
  const upload = graph.addCopyPass(
    'subsurface-prepare',
    {
      accesses: [{ resource: params.value, usage: 'copy-dst' }],
      encodeDirect: (_encoder, frame, resources) => {
        const { camera, runtime } = frame;
        const orthographic = camera.projection === 'orthographic';
        const focalY = orthographic
          ? 1 / (camera.orthoTop - camera.orthoBottom)
          : 0.5 / Math.tan(camera.fov / 2);
        const focalX = orthographic
          ? 1 / (camera.orthoRight - camera.orthoLeft)
          : focalY / camera.aspect;
        viewParams[0] = camera.near;
        viewParams[1] = camera.far;
        viewParams[2] = Number(orthographic);
        viewParams[3] = input.quality === 'high' ? 8 : 4;
        viewParams[4] = 0.001 * focalX * input.size.width;
        viewParams[5] = 0.001 * focalY * input.size.height;
        const table = (frame as _InternalRenderPipelineContext).frameState
          .compactSubsurfaceProfiles;
        if (table !== undefined) profiles.set(table);
        runtime.device.queue
          .writeBuffer(resources.buffer(params.value).unwrap(), 0, payload)
          .unwrap();
      },
    },
    'transfer',
  );
  if (!upload.ok) return upload;

  let module: ShaderModule | undefined;
  const shader = (frame: _InternalRenderPipelineContext) => {
    if (module !== undefined) return module;
    const code = frame.runtime.standardSceneShaders?.subsurface;
    const factory = frame.runtime.shaderModuleFactory;
    if (code === undefined || factory === undefined)
      throw new RhiError({
        code: 'shader-compile-failed',
        expected: 'cooked Standard subsurface diffusion shader and module factory',
        hint: 'rebuild shared shader inputs and initialize the Renderer',
      });
    const created = factory.createShaderModule(
      shaderSourceDescriptor(code, 'forgeax::engine-subsurface-diffusion'),
    );
    if (!created.ok && factory.isPending?.(created.error) === true) {
      markPipelinePreparationPending(frame.frameState, { code: 'scene-pipeline-preparation' });
      return;
    }
    module = created.unwrap();
    return module;
  };

  const surface = [
    sampled(1, input.profiles, 'uint'),
    sampled(16, input.material, 'uint'),
    sampled(2, input.normal, 'uint'),
    sampled(3, input.depth, 'depth'),
    bufferBinding(4, params.value, 'uniform', PARAM_BYTES),
  ];
  const original = sampled(0, input.diffuse.view, 'unfilterable-float');
  const prepareStage = (
    bindings: readonly Binding[],
    visibility: number,
    label: string,
    frame: RenderPipelineFrame,
  ) => {
    const { device } = frame.runtime;
    const layout = device
      .createBindGroupLayout({
        label,
        entries: bindings.map(({ layout }) => ({ ...layout, visibility })),
      })
      .unwrap();
    const groups = new WeakMap<object, unknown>();
    return {
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap(),
      group(context: _InternalRenderPipelineContext, resources: GraphResourceResolver) {
        const entries = bindings.map(({ layout, resolve }) => ({
          binding: layout.binding,
          resource: resolve(resources),
        }));
        return getOrCreateFromChain(
          groups,
          entries.map(({ resource }) =>
            resource.kind === 'buffer' ? resource.value.buffer : resource.value,
          ),
          label,
          () => device.createBindGroup({ layout, entries }).unwrap(),
          context.bindGroupCounts,
        );
      },
    };
  };

  const constants = input.compact === true ? STANDARD_GBUFFER_COMPACT_PIPELINE_CONSTANTS : {};
  const label = 'subsurface-compose';
  const compose = [original, ...surface, sampled(5, input.albedo, 'uint')];
  let stage: ReturnType<typeof prepareStage> | undefined;
  let pipeline: RenderPipeline | undefined;
  const result = graph.addRasterPass(label, {
    accesses: [
      ...compose.map(({ access }) => access),
      { resource: input.scene.view, usage: 'color-attachment' },
    ],
    colorAttachments: [{ view: input.scene.view, loadOp: 'load', storeOp: 'store' }],
    encodeDirect: (pass, frame, resources) => {
      const context = frame as _InternalRenderPipelineContext;
      const source = shader(context);
      if (source === undefined) return;
      stage ??= prepareStage(compose, 2, label, frame);
      pipeline ??= frame.runtime.device
        .createRenderPipeline({
          label,
          layout: stage.layout,
          vertex: { module: source, entryPoint: 'vs_subsurface', buffers: [] },
          fragment: {
            module: source,
            entryPoint: 'fs_subsurface',
            constants,
            targets: [
              {
                format: input.scene.format,
                blend: {
                  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
                  alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one' },
                },
              },
            ],
          },
          primitive: { topology: 'triangle-list' },
        })
        .unwrap();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, stage.group(context, resources));
      pass.draw(3);
    },
  });
  if (result.ok)
    registerScenePipelinePreparation(
      graph,
      (context) => {
        shader(context);
        return false;
      },
      'utility',
    );
  return result;
}
