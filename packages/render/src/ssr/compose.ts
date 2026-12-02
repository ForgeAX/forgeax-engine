import type {
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
} from '@forgeax/engine-render-graph';
import type { BindGroupLayout, RenderPipeline, Sampler } from '@forgeax/engine-rhi';
import { RhiError } from '@forgeax/engine-rhi';
import { shaderSourceDescriptor } from '@forgeax/engine-types';
import { type GraphPassBinding, GraphPassBindings } from '../compute-graph-state';
import { samplerDescriptor } from '../gpu-resource';
import { GPU_SHADER_STAGE_FRAGMENT } from '../gpu-stage';
import { VIEW_UNIFORM_BYTES } from '../record/view-ubo';
import type { RenderPipelineFrame, RenderPipelineTarget } from '../render-pipeline';
import {
  type SsrGBufferInput,
  ssrGBufferConstants,
  ssrShaderGBufferMismatch,
} from './shader-layout';

/** Material response is produced with the visible surface; composition never
 * redraws that surface, so equal-depth overlaps cannot apply the delta twice. */
export function addSsrCompositionPass(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: SsrGBufferInput & {
    readonly scene: RenderPipelineTarget;
    readonly resolve?: GraphTextureView | undefined;
    /** Add the entire blended reflection when lighting has deferred its environment term.
     * Forward already shaded that term, so its additive pass supplies only the signed difference. */
    readonly composeEnvironment?: boolean;
    readonly radiance: GraphTextureView;
    readonly fallback: GraphTextureView;
    readonly response: GraphTextureView;
    readonly normal: GraphTextureView;
    readonly view: GraphBuffer;
    readonly execution?: 'compute' | 'fragment';
    readonly mipLevelCount?: number;
  },
) {
  const fragment = input.execution === 'fragment';
  const createdMips = fragment
    ? graph.createBuffer('ssr-compose-mip-count', { size: 16 })
    : undefined;
  if (createdMips !== undefined && !createdMips.ok) return createdMips;
  const mipBuffer = createdMips?.ok ? createdMips.value : undefined;
  if (mipBuffer !== undefined) {
    const initialized = new WeakSet<import('@forgeax/engine-rhi').Buffer>();
    const uploaded = graph.addCopyPass('ssr-compose-mip-metadata', {
      accesses: [{ resource: mipBuffer, usage: 'copy-dst' }],
      encodeDirect: (_encoder, frame, resources) => {
        const buffer = resources.buffer(mipBuffer).unwrap();
        if (initialized.has(buffer)) return;
        frame.runtime.device.queue
          .writeBuffer(buffer, 0, new Uint32Array([Math.max(1, input.mipLevelCount ?? 1), 0, 0, 0]))
          .unwrap();
        initialized.add(buffer);
      },
    });
    if (!uploaded.ok) return uploaded;
  }
  let state:
    | {
        pipeline: RenderPipeline;
        layout: BindGroupLayout;
        sampler: Sampler;
        label: string;
        bindGroups: WeakMap<object, unknown>;
      }
    | undefined;
  const slots: GraphPassBinding[] = [
    { binding: 0, view: input.radiance, sampleType: 'float' },
    { binding: 1, view: input.fallback, sampleType: 'unfilterable-float' },
    { binding: 2, view: input.response, sampleType: 'unfilterable-float' },
    { binding: 3, view: input.normal, sampleType: 'uint' },
    { binding: 4, sampler: true },
    { binding: 5, buffer: input.view, size: VIEW_UNIFORM_BYTES },
  ];
  if (input.compactMaterial !== undefined)
    slots.push({ binding: 7, view: input.compactMaterial, sampleType: 'uint' });
  if (mipBuffer !== undefined) slots.push({ binding: 6, buffer: mipBuffer });
  const bindings = new GraphPassBindings(slots);
  const entry = fragment ? 'fs_ssr_compose_fragment' : 'fs_ssr_compose';
  return graph.addRasterPass('ssr-compose', {
    accesses: [
      ...bindings.accesses(),
      { resource: input.scene.view, usage: 'color-attachment' },
      ...(input.resolve === undefined
        ? []
        : [{ resource: input.resolve, usage: 'color-attachment' as const }]),
    ],
    colorAttachments: [
      {
        view: input.scene.view,
        ...(input.resolve === undefined ? {} : { resolveTarget: input.resolve }),
        loadOp: 'load',
        storeOp: input.resolve === undefined ? 'store' : 'auto',
      },
    ],
    encodeDirect: (pass, frame, resources) => {
      const mismatch = ssrShaderGBufferMismatch(frame.ssrShaders, input);
      if (mismatch !== undefined)
        throw new RhiError({
          code: 'shader-compile-failed',
          expected: `${mismatch.expected} SSR composition`,
          hint: 'Rebuild the Engine shader manifest.',
        });
      const source = fragment ? frame.ssrShaders?.composeFragment : frame.ssrShaders?.compose;
      if (source === undefined) return;
      const device = frame.runtime.device;
      if (state === undefined) {
        const factory =
          device.caps.backendKind === 'webgpu'
            ? (frame.runtime.immediateShaderModuleFactory ?? frame.runtime.shaderModuleFactory)
            : frame.runtime.shaderModuleFactory;
        if (factory === undefined)
          throw RhiError.unavailable(
            'SSR composition shader module factory',
            'construct the renderer through a backend pack with shader module support',
          );
        const module = factory
          .createShaderModule(
            shaderSourceDescriptor(source, fragment ? 'ssr_compose_fragment' : 'ssr_compose'),
          )
          .unwrap();
        const layout = device
          .createBindGroupLayout({
            entries: bindings.layout(GPU_SHADER_STAGE_FRAGMENT),
          })
          .unwrap();
        const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] }).unwrap();
        const pipeline = device
          .createRenderPipeline({
            label: 'ssr_compose',
            layout: pipelineLayout,
            vertex: {
              module,
              entryPoint: fragment ? 'vs_ssr_compose_fragment' : 'vs_ssr_compose',
              buffers: [],
            },
            fragment: {
              module,
              entryPoint: input.compactMaterial === undefined ? entry : `${entry}_compact`,
              constants: {
                ...ssrGBufferConstants(input),
                ...(input.composeEnvironment === true ? { '64008': 1 } : {}),
              },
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
            multisample: { count: input.scene.sampleCount },
          })
          .unwrap();
        const sampler = device.createSampler(samplerDescriptor(undefined)).unwrap();
        state = { pipeline, layout, sampler, label: 'ssr-compose', bindGroups: new WeakMap() };
      }
      const group = bindings.bind(frame, resources, state, state.sampler);
      pass.setPipeline(state.pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
    },
  });
}
