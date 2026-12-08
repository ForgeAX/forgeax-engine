import type {
  GraphBuffer,
  GraphTextureView,
  RenderGraphBuilder,
  RenderGraphError,
} from '@forgeax/engine-render-graph';
import type {
  BindGroup,
  BindGroupEntry,
  Buffer,
  RhiDevice,
  Sampler,
  TextureView,
} from '@forgeax/engine-rhi';
import { type Result, shaderSourceDescriptor } from '@forgeax/engine-types';
import { bgBuf, bgSamp, bgView, getOrInit } from '../assembly/bgl-helpers';
import { tryResult } from '../gpu-resource';
import {
  GPU_BUFFER_USAGE_COPY_DST,
  GPU_BUFFER_USAGE_STORAGE,
  GPU_BUFFER_USAGE_UNIFORM,
} from '../gpu-usage';
import { IBL_UNIFORM_SLOT_STRIDE, iblPrefilterGroup0Entries } from '../ibl/IblPipelineCache';
import {
  createPmremPipeline,
  type PmremPipeline,
  pmremExtent,
  pmremLevelCount,
  pmremViewport,
} from '../ibl/pmrem';
import {
  bufferEntry,
  getKernels,
  PACKED_VECTORS,
  publishRasterCoefficients,
  REDUCE_WIDTH,
  SKY_SH_BYTES,
  group as skyShGroup,
  TILE_COUNT,
} from '../ibl/sky-sh';
import {
  ATMOSPHERE_PREFILTER_SIZE,
  ATMOSPHERE_SKY_FACES,
  atmospherePrefilterCopyPass,
  atmospherePrefilterPass,
  SkyShPass,
} from '../record/gpu-pass-timing/sky-pass-names';
import type { RenderSystemInternals } from '../record/render-context';
import type { RenderPipelineFrame } from '../render-pipeline';
import { recordContext } from '../world/view-record-context';
import { requireAtmosphereShader } from './luts';
import { atmosphereStorage } from './storage';

export interface GraphEnvironment {
  readonly atmosphere?: import('./luts').GraphAtmosphere;
  readonly sky: GraphTextureView;
  readonly skySh: GraphBuffer;
  readonly prefilter: GraphTextureView;
}

/** Atmosphere supplies the source cube; the shared PMREM kernel owns specular filtering. */
export function addAtmosphereIbl(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  sky: GraphTextureView,
  computeSkySh: boolean,
  dirty: (frame: RenderPipelineFrame) => boolean,
): Result<GraphEnvironment, RenderGraphError> {
  return tryResult<GraphEnvironment, RenderGraphError>((u) => {
    const size = ATMOSPHERE_PREFILTER_SIZE,
      levels = pmremLevelCount(size);
    const skySh = u(
      graph.importBuffer(
        'atmosphere-sky-sh',
        {
          size: SKY_SH_BYTES,
          usage:
            GPU_BUFFER_USAGE_UNIFORM |
            GPU_BUFFER_USAGE_COPY_DST |
            (computeSkySh ? GPU_BUFFER_USAGE_STORAGE : 0),
        },
        (frame) => atmosphereStorage(frame).skySh,
      ),
    );
    u(addSkyShProjection(graph, sky, skySh, computeSkySh, dirty));
    const prefilterDesc = { format: 'rgba16float' as const, size: pmremExtent(size), usage: 0x17 };
    const prefilter = u(
      graph.importTexture(
        'atmosphere-prefilter',
        prefilterDesc,
        (frame) => atmosphereStorage(frame).prefilter,
      ),
    );
    const scratch = u(
      graph.importTexture(
        'atmosphere-prefilter-scratch',
        prefilterDesc,
        (frame) => atmosphereStorage(frame).prefilterScratch,
      ),
    );
    const prefilterView = u(
      graph.importView(
        prefilter,
        { dimension: '2d' },
        (frame) => atmosphereStorage(frame).prefilterView,
      ),
    );
    const scratchView = u(graph.view(scratch, { dimension: '2d' }));
    const parameters = u(
      graph.importBuffer(
        'atmosphere-ibl-params',
        { size: levels * 6 * IBL_UNIFORM_SLOT_STRIDE, usage: 0x48 },
        (frame) => atmosphereStorage(frame).iblParams,
      ),
    );
    let state: { sampler: Sampler; prefilter: PmremPipeline; parameters: BindGroup[] } | undefined;
    const ensureState = (frame: RenderPipelineFrame) => {
      if (state !== undefined) return state;
      const device = frame.runtime.device;
      const { source: prefilterCode, factory } = requireAtmosphereShader(
        frame.runtime,
        frame.atmosphereShaders?.prefilter,
        'compiled shared PMREM program',
        'rebuild the Engine shader manifest before selecting Atmosphere lighting',
      );
      const specular = factory
        .createShaderModule(shaderSourceDescriptor(prefilterCode, 'ibl-prefilter'))
        .unwrap();
      state = {
        prefilter: createPmremPipeline(device, specular, 'rgba16float').unwrap(),
        sampler: device
          .createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
          .unwrap(),
        parameters: [],
      };
      return state;
    };
    for (let level = 0; level < levels; level++) {
      u(
        graph.addRasterPass(atmospherePrefilterPass(level), {
          accesses: [
            { resource: sky, usage: 'sampled-read' },
            { resource: scratchView, usage: 'sampled-read' },
            { resource: parameters, usage: 'uniform-read' },
            { resource: prefilterView, usage: 'color-attachment' },
          ],
          colorAttachments: [
            { view: prefilterView, loadOp: level === 0 ? 'clear' : 'load', storeOp: 'store' },
          ],
          executeIf: dirty,
          encodeDirect: (pass, frame, resources) => {
            const current = ensureState(frame);
            const inputs = frame.runtime.device
              .createBindGroup({
                layout: current.prefilter.inputLayout,
                entries: [
                  bgView(0, resources.textureView(sky).unwrap()),
                  bgSamp(1, current.sampler),
                  bgView(2, resources.textureView(scratchView).unwrap()),
                ],
              })
              .unwrap();
            pass.setPipeline(current.prefilter.pipeline);
            pass.setBindGroup(1, inputs);
            for (let face = 0; face < ATMOSPHERE_SKY_FACES; face++) {
              const index = level * 6 + face;
              current.parameters[index] ??= frame.runtime.device
                .createBindGroup({
                  layout: current.prefilter.parametersLayout,
                  entries: iblPrefilterGroup0Entries(
                    resources.buffer(parameters).unwrap(),
                    level,
                    face,
                  ),
                })
                .unwrap();
              const viewport = pmremViewport(size, level, face);
              pass.setBindGroup(0, current.parameters[index]);
              pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
              pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
              pass.draw(3);
            }
          },
        }),
      );
      u(
        graph.addCopyPass(atmospherePrefilterCopyPass(level), {
          accesses: [
            { resource: prefilterView, usage: 'copy-src' },
            { resource: scratchView, usage: 'copy-dst' },
          ],
          executeIf: dirty,
          encodeDirect: (encoder, frame, resources) => {
            for (let face = 0; face < ATMOSPHERE_SKY_FACES; face++) {
              const viewport = pmremViewport(size, level, face);
              encoder.copyTextureToTexture(
                {
                  texture: resources.texture(prefilter).unwrap(),
                  origin: [viewport.x, viewport.y, 0],
                },
                {
                  texture: resources.texture(scratch).unwrap(),
                  origin: [viewport.x, viewport.y, 0],
                },
                { width: viewport.width, height: viewport.height, depthOrArrayLayers: 1 },
              );
            }
            if (level === levels - 1) atmosphereStorage(frame).recordedEncoder = frame.encoder;
          },
        }),
      );
    }
    return { sky, skySh, prefilter: prefilterView };
  });
}

/** Record sky SH in the same graph as the changing radiance cube and its consumers. */
function addSkyShProjection(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  source: GraphTextureView,
  coefficients: GraphBuffer,
  compute: boolean,
  dirty: (frame: RenderPipelineFrame) => boolean,
): Result<void, RenderGraphError> {
  return tryResult<void, RenderGraphError>((u) => {
    const parameters = u(graph.createBuffer('sky-sh-parameters', { size: 16 }));
    const zero = new Uint32Array(4);
    u(
      graph.addCopyPass(SkyShPass.prepare, {
        accesses: [{ resource: parameters, usage: 'copy-dst' }],
        executeIf: dirty,
        encodeDirect: (_encoder, frame, resources) => {
          frame.runtime.device.queue
            .writeBuffer(resources.buffer(parameters).unwrap(), 0, zero)
            .unwrap();
        },
      }),
    );
    const state = (frame: RenderPipelineFrame) => {
      const { runtime } = frame;
      const factory = runtime.immediateShaderModuleFactory ?? runtime.shaderModuleFactory;
      if (factory === undefined)
        throw new Error('Sky SH requires the renderer shader module factory');
      return getKernels(
        runtime.device,
        recordContext(runtime as RenderSystemInternals).deviceScope,
        (desc) => factory.createShaderModule(desc),
        compute,
      );
    };
    const projectAccesses = [
      { resource: source, usage: 'sampled-read' as const },
      { resource: parameters, usage: 'uniform-read' as const },
    ];
    const samplers = new WeakMap<RhiDevice, Sampler>();
    const inputs = (device: RhiDevice, view: TextureView, params: Buffer): BindGroupEntry[] => {
      const sampler = getOrInit(samplers, device, () =>
        device.createSampler({ magFilter: 'linear', minFilter: 'linear' }).unwrap(),
      );
      return [bgView(0, view), bgSamp(1, sampler), bgBuf(2, params)];
    };
    if (compute) {
      const partial = u(graph.createBuffer('sky-sh-partials', { size: SKY_SH_BYTES * TILE_COUNT }));
      u(
        graph.addComputePass(SkyShPass.project, {
          accesses: [...projectAccesses, { resource: partial, usage: 'storage-write' }],
          executeIf: dirty,
          encodeDirect: (pass, frame, resources) => {
            const kernels = state(frame);
            if (kernels.kind !== 'compute') throw new Error('Expected Sky SH compute kernels');
            const device = frame.runtime.device;
            pass.setPipeline(kernels.project.pipeline);
            pass.setBindGroup(
              0,
              skyShGroup(device, SkyShPass.project, kernels.project, [
                ...inputs(
                  device,
                  resources.textureView(source).unwrap(),
                  resources.buffer(parameters).unwrap(),
                ),
                bufferEntry(4, resources.buffer(partial).unwrap()),
              ]),
            );
            pass.dispatchWorkgroups(Math.ceil((PACKED_VECTORS * TILE_COUNT) / 64));
          },
        }),
      );
      u(
        graph.addComputePass(SkyShPass.computeReduce, {
          accesses: [
            { resource: partial, usage: 'storage-read-write' },
            { resource: coefficients, usage: 'storage-write' },
          ],
          executeIf: dirty,
          encodeDirect: (pass, frame, resources) => {
            const kernels = state(frame);
            if (kernels.kind !== 'compute') throw new Error('Expected Sky SH compute kernels');
            pass.setPipeline(kernels.reduce.pipeline);
            pass.setBindGroup(
              0,
              skyShGroup(frame.runtime.device, SkyShPass.computeReduce, kernels.reduce, [
                bufferEntry(4, resources.buffer(partial).unwrap()),
                bufferEntry(5, resources.buffer(coefficients).unwrap()),
              ]),
            );
            pass.dispatchWorkgroups(1);
          },
        }),
      );
      return;
    }
    let previous: GraphTextureView | undefined;
    for (const [label, stage, height] of [
      [SkyShPass.project, 'project', TILE_COUNT],
      [SkyShPass.rasterReduce, 'reduce', Math.ceil(TILE_COUNT / REDUCE_WIDTH)],
      [SkyShPass.rasterFinalize, 'finish', 1],
    ] as const) {
      const texture = u(
        graph.createTexture(label, {
          size: { width: PACKED_VECTORS, height },
          format: 'rgba32float',
        }),
      );
      const view = u(graph.view(texture));
      const input = previous;
      u(
        graph.addRasterPass(label, {
          accesses: [
            ...(input === undefined
              ? projectAccesses
              : [{ resource: input, usage: 'sampled-read' as const }]),
            { resource: view, usage: 'color-attachment' },
          ],
          colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }],
          executeIf: dirty,
          encodeDirect: (pass, frame, resources) => {
            const kernels = state(frame);
            if (kernels.kind !== 'raster') throw new Error('Expected Sky SH raster kernels');
            const device = frame.runtime.device;
            const kernel = kernels[stage];
            const entries =
              input === undefined
                ? inputs(
                    device,
                    resources.textureView(source).unwrap(),
                    resources.buffer(parameters).unwrap(),
                  )
                : [bgView(3, resources.textureView(input).unwrap())];
            pass.setPipeline(kernel.pipeline);
            pass.setBindGroup(0, skyShGroup(device, label, kernel, entries));
            pass.draw(3);
          },
        }),
      );
      if (stage === 'finish') {
        u(
          graph.addCopyPass(SkyShPass.publish, {
            accesses: [
              { resource: view, usage: 'copy-src' },
              { resource: coefficients, usage: 'copy-dst' },
            ],
            executeIf: dirty,
            encodeDirect: (encoder, _frame, resources) => {
              publishRasterCoefficients(
                encoder,
                resources.texture(texture).unwrap(),
                resources.buffer(coefficients).unwrap(),
              );
            },
          }),
        );
      }
      previous = view;
    }
  });
}
