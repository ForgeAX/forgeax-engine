import type { RenderGraphBuilder, RenderGraphError } from '@forgeax/engine-render-graph';
import { RhiError } from '@forgeax/engine-rhi';
import { TONEMAP_PARAMS_LAYOUT } from '@forgeax/engine-shader';
import type { Result } from '@forgeax/engine-types';
import type { DeviceScope } from '../../device/device-scope';
import { postProcessShaderModuleLabel } from '../../fullscreen-post-process-pass';
import type { _InternalRenderPipelineContext } from '../../record/render-context';
import { STANDARD_OUTPUT_TRANSFORM_FEATURE_ID } from '../../render-contract';
import {
  frameOutputDither,
  type OutputDither,
  type RenderPipelineFrame,
  type RenderPipelineTarget,
} from '../../render-pipeline';
import { recordContext } from '../../world/view-record-context';
import type { StandardLutGraphProjection } from './lut-gpu';
import {
  COLOR_OUTPUT_INPUT,
  getOrCreateOutputProgram,
  OutputSourceBinding,
  programsForScope,
  type StandardOutputProgram,
} from './program-cache';

const programsByScope = new WeakMap<DeviceScope, StandardOutputProgram[]>();

function unavailable(expected: string): never {
  throw RhiError.unavailable(
    expected,
    'prepare the Standard output transform and its resident LUT before encoding',
  );
}

/** Adjacent tone/LUT/encoding stages, with both original binary16 stores retained. */
export function addStandardToneLutPass(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  input: RenderPipelineTarget,
  output: RenderPipelineTarget,
  lut: StandardLutGraphProjection,
  dither: OutputDither,
  glare?: RenderPipelineTarget,
): Result<void, RenderGraphError> {
  // Unscoped test/backends may retain this graph's objects only.
  const localPrograms: StandardOutputProgram[] = [];
  const fragment = glare === undefined ? 'fs_tone_lut_encode' : 'fs_tone_lut_glare_encode';
  const payload = new Uint8Array(TONEMAP_PARAMS_LAYOUT.byteSize);
  const values = new DataView(payload.buffer);
  let sourceBinding: OutputSourceBinding | undefined;
  return graph.addRasterPass('standard-tone-lut-output', {
    accesses: [
      { resource: input.view, usage: 'sampled-read' },
      ...(glare === undefined ? [] : [{ resource: glare.view, usage: 'sampled-read' as const }]),
      { resource: lut.view, usage: 'sampled-read' },
      { resource: output.view, usage: 'color-attachment' },
    ],
    colorAttachments: [
      {
        view: output.view,
        loadOp: 'clear',
        storeOp: 'store',
        clearValue: { r: 0, g: 0, b: 0, a: 1 },
      },
    ],
    encodeDirect: (pass, frame, resources) => {
      const { runtime } = frame as _InternalRenderPipelineContext;
      const device = runtime.device;
      const binding = lut.bind(frame);
      const factory = runtime.immediateShaderModuleFactory ?? runtime.shaderModuleFactory;
      const entry = runtime.lookupPostProcess?.(STANDARD_OUTPUT_TRANSFORM_FEATURE_ID);
      const params = frame.postProcessParams.get(STANDARD_OUTPUT_TRANSFORM_FEATURE_ID);
      const paramsBuffer = runtime.getPostProcessParamsBuffer?.(
        STANDARD_OUTPUT_TRANSFORM_FEATURE_ID,
        'write',
      );
      if (
        factory === undefined ||
        entry === undefined ||
        paramsBuffer === undefined ||
        params?.byteLength !== TONEMAP_PARAMS_LAYOUT.byteSize
      ) {
        return unavailable(
          'the composed Standard tone/LUT module and 32-byte params are available',
        );
      }
      const source = factory.createShaderModule({
        code: entry.source,
        label: postProcessShaderModuleLabel(entry),
      });
      if (!source.ok) throw source.error;
      const scope = recordContext(runtime).deviceScope;
      const programs = programsForScope(programsByScope, scope, localPrograms);
      const program = getOrCreateOutputProgram({
        programs,
        scope,
        capacity: 8,
        device,
        factory,
        module: source.value,
        source: entry.source,
        variant: fragment,
        label: 'standard-tone-lut-output',
        inputs: COLOR_OUTPUT_INPUT,
        auxiliary: glare !== undefined,
        target: output,
        vertex: 'vs_main',
        fragment,
        stageLayout: binding.bindGroupLayout,
        leadingEmptyGroup: true,
        includeSampleCount: true,
      });
      const extent = resources.textureViewExtent(output.view);
      if (!extent.ok) throw extent.error;
      payload.set(params);
      values.setFloat32(
        TONEMAP_PARAMS_LAYOUT.ditherOffset,
        frameOutputDither(dither, frame) ? 1 : 0,
        true,
      );
      values.setFloat32(
        TONEMAP_PARAMS_LAYOUT.outputGamutOffset + 4,
        binding.strength ?? lut.strength,
        true,
      );
      values.setFloat32(TONEMAP_PARAMS_LAYOUT.outputWidthOffset, extent.value.width, true);
      values.setFloat32(TONEMAP_PARAMS_LAYOUT.outputHeightOffset, extent.value.height, true);
      const written = device.queue.writeBuffer(paramsBuffer, 0, payload);
      if (!written.ok) throw written.error;
      sourceBinding ??= new OutputSourceBinding();
      const sourceGroup = sourceBinding.bind(
        program,
        resources.textureView(input.view).unwrap(),
        paramsBuffer,
        glare === undefined ? undefined : resources.textureView(glare.view).unwrap(),
      );
      pass.setPipeline(program.pipeline);
      pass.setBindGroup(1, sourceGroup);
      pass.setBindGroup(2, binding.bindGroup);
      pass.draw(3, 1, 0, 0);
    },
  });
}
