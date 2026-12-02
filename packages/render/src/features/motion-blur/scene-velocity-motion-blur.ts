import type { RenderGraphBuilder, RenderGraphError } from '@forgeax/engine-render-graph';
import {
  MOTION_BLUR_SCENE_VELOCITY_WGSL,
  SCENE_VELOCITY_RECONSTRUCTION_WGSL,
} from '@forgeax/engine-shader';
import { ok, type Result } from '@forgeax/engine-types';
import {
  computePipelineError,
  createComputeStatePreparation,
  type GraphPassBinding,
  GraphPassBindings,
} from '../../compute-graph-state';
import {
  addFullscreenRasterStage,
  createRasterState,
  type RasterState,
} from '../../raster-graph-state';
import { registerScenePipelinePreparation } from '../../record/scene-pipeline-preparation';
import { VIEW_UNIFORM_BYTES } from '../../record/view-ubo';
import type { RenderPipelineFrame, RenderPipelineTarget } from '../../render-pipeline';
import type { SceneVelocityInputs } from '../../temporal/default-gbuffer-velocity';
import { recordMotionBlurDispatch } from './motion-blur-execution';
import {
  addMotionBlurPass,
  MOTION_BLUR_COMPUTE_WGSL,
  MOTION_BLUR_FEATURE_IDENTITY,
} from './motion-blur-feature';
import { MOTION_BLUR_PARAMS_BYTE_SIZE } from './motion-blur-params';

export const sceneVelocityComputeSource = () =>
  [
    SCENE_VELOCITY_RECONSTRUCTION_WGSL,
    '@group(0) @binding(5) var velocityDepth : texture_depth_2d;',
    '@group(0) @binding(6) var<uniform> velocityView : View;',
    MOTION_BLUR_COMPUTE_WGSL.replace(
      'flags : u32,',
      'flags : u32,\n  @size(16) jitterUv : vec2<f32>,',
    )
      .replace('var sceneTemporal : texture_2d<f32>;', 'var sceneTemporal : texture_2d<u32>;')
      .replace(
        'let dimensions = textureDimensions(sceneTemporal);',
        'let dimensions = textureDimensions(currentColor);',
      )
      .replace(
        'let samplePixel = clamp(pixel, vec2<i32>(0), dimensions - vec2<i32>(1));',
        `let size = vec2<i32>(textureDimensions(sceneTemporal));
      let uv = (vec2<f32>(pixel) + 0.5) / vec2<f32>(dimensions) + params.jitterUv;
      let samplePixel = clamp(vec2<i32>(floor(uv * vec2<f32>(size))), vec2<i32>(0), size - vec2<i32>(1));`,
      )
      .replace(
        'textureLoad(sceneTemporal, samplePixel, 0)',
        'sceneTemporalFromVelocity(samplePixel, velocityDepth, sceneTemporal, velocityView)',
      ),
  ].join('\n');

/** Own the stock blur kernels with either resolved temporal metadata or packed velocity. */
export function addNativeMotionBlur(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: RenderPipelineTarget,
  temporal: RenderPipelineTarget,
  source: SceneVelocityInputs | undefined,
  output: RenderPipelineTarget,
  width: number,
  height: number,
  compute: boolean,
): Result<void, RenderGraphError> {
  if (source === undefined && !compute) return addMotionBlurPass(graph, input, temporal, output);
  const summaryGroups = [Math.ceil(width / 16), Math.ceil(height / 16), 1] as const;
  const reconstructGroups = [Math.ceil(width / 8), Math.ceil(height / 8), 1] as const;
  const tiles = compute
    ? graph.createBuffer('motion-blur-tile-summary', {
        size: summaryGroups[0] * summaryGroups[1] * 32,
      })
    : ok(undefined);
  if (!tiles.ok) return tiles;
  const bytes = new Uint8Array(source === undefined ? MOTION_BLUR_PARAMS_BYTE_SIZE : 48);
  const jitterValues = source === undefined ? undefined : new Float32Array(bytes.buffer, 32, 2);
  const params = graph.createBuffer('motion-blur-params', { size: bytes.byteLength });
  if (!params.ok) return params;
  const upload = graph.addCopyPass('motion-blur-params', {
    accesses: [{ resource: params.value, usage: 'copy-dst' }],
    encodeDirect(_encoder, frame, resources) {
      bytes.fill(0);
      const parameters = frame.postProcessParams.get(MOTION_BLUR_FEATURE_IDENTITY);
      if (parameters !== undefined) bytes.set(parameters);
      const jitter = frame.camera.temporal?.currentJitterUv;
      if (jitter !== undefined) jitterValues?.set(jitter);
      frame.runtime.device.queue
        .writeBuffer(resources.buffer(params.value).unwrap(), 0, bytes)
        .unwrap();
    },
  });
  if (!upload.ok) return upload;
  const tileBuffer = tiles.value;
  if (tileBuffer === undefined && source !== undefined) {
    const bindings = new GraphPassBindings([
      { binding: 0, view: input.view, sampleType: 'float' },
      { binding: 1, sampler: true },
      { binding: 2, buffer: params.value },
      { binding: 3, view: temporal.view, sampleType: 'uint' },
      { binding: 4, view: source.depth, sampleType: 'depth' },
      { binding: 5, buffer: source.view, size: VIEW_UNIFORM_BYTES },
    ]);
    let program: (RasterState & { sampler: import('@forgeax/engine-rhi').Sampler }) | undefined;
    return addFullscreenRasterStage(
      graph,
      'motion-blur',
      bindings,
      [output.view],
      (frame) =>
        (program ??= {
          ...createRasterState(
            frame,
            MOTION_BLUR_SCENE_VELOCITY_WGSL,
            'motion-blur',
            bindings.layout(2),
            'vs_main',
            'fs_main',
            [output.format],
          ),
          sampler: frame.runtime.device
            .createSampler({ magFilter: 'linear', minFilter: 'linear' })
            .unwrap(),
        }),
    );
  }
  if (tileBuffer === undefined) return ok(undefined);
  const sourceWgsl = source === undefined ? MOTION_BLUR_COMPUTE_WGSL : sceneVelocityComputeSource();
  for (const [entryPoint, name, workgroups] of [
    ['tile_summary', 'motion-blur-tile-summary', summaryGroups],
    ['reconstruct', 'motion-blur', reconstructGroups],
  ] as const) {
    const slots: GraphPassBinding[] = [
      { binding: 0, view: input.view, sampleType: 'float' },
      { binding: 1, view: temporal.view, sampleType: source === undefined ? 'float' : 'uint' },
      {
        binding: 2,
        buffer: tileBuffer,
        storageAccess: entryPoint === 'tile_summary' ? 'storage-write' : 'storage-read',
      },
      { binding: 3, view: output.view, storageFormat: 'rgba16float' },
      { binding: 4, buffer: params.value },
    ];
    if (source !== undefined)
      slots.push(
        { binding: 5, view: source.depth, sampleType: 'depth' },
        { binding: 6, buffer: source.view, size: VIEW_UNIFORM_BYTES },
      );
    const bindings = new GraphPassBindings(slots);
    const prepare = createComputeStatePreparation(
      () => sourceWgsl,
      name,
      bindings.layout(4),
      entryPoint,
    );
    registerScenePipelinePreparation(
      graph,
      (frame) => {
        prepare(frame);
        return false;
      },
      'utility',
    );
    const added = graph.addComputePass(name, {
      accesses: bindings.accesses(),
      encodeDirect(pass, frame, resources) {
        const program = prepare(frame);
        if (program === undefined) throw computePipelineError(name);
        pass.setPipeline(program.pipeline);
        pass.setBindGroup(0, bindings.bind(frame, resources, program));
        pass.dispatchWorkgroups(...workgroups);
        recordMotionBlurDispatch(frame, entryPoint, workgroups);
      },
    });
    if (!added.ok) return added;
  }
  return ok(undefined);
}
