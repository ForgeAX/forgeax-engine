import {
  CMD_BEGIN_RENDER_PASS,
  CMD_DRAW_FULLSCREEN,
  compileKernelRenderPipeline,
  createPipelineTargets,
  FrameRecorder,
  type KernelRenderFeature,
  type KernelRenderPipeline,
  ok,
  type ShaderProgramId,
} from '@forgeax/engine/render-kernel';
import { CheckList, defineFeature } from '../../lab/feature';
import { spawnStage } from '../../lab/stage';

const SCENE_PASS = 'lab-custom-scene';
const OUTPUT_PASS = 'lab-custom-output';
const OUTPUT_FEATURE = 'lab-output-transform';

interface CustomPipelineFrame {
  readonly outputShader: ShaderProgramId;
}

const outputFeature: KernelRenderFeature<CustomPipelineFrame> = {
  name: OUTPUT_FEATURE,
  stage: 'before-present',
  install(builder, targets) {
    return builder.addRasterPass(OUTPUT_PASS, {
      reads: [targets.sceneColor],
      colorAttachments: [
        {
          target: targets.outputTarget,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 1],
        },
      ],
      encode(pass, frame) {
        pass.drawFullscreen(frame.outputShader, 0);
      },
    });
  },
};

const pipeline: KernelRenderPipeline<CustomPipelineFrame> = {
  name: 'lab-custom-kernel-pipeline',
  build(builder, features) {
    const color = builder.createTexture('lab-color', { format: 'rgba16float' });
    if (!color.ok) return color;
    const depth = builder.createTexture('lab-depth', { format: 'depth32float-stencil8' });
    if (!depth.ok) return depth;
    const surface = builder.importSurface('lab-surface', { format: 'bgra8unorm' });
    if (!surface.ok) return surface;

    const scene = builder.addRasterPass(SCENE_PASS, {
      colorAttachments: [
        {
          target: color.value,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [1, 0, 1, 1],
        },
      ],
      depthAttachment: {
        target: depth.value,
        loadOp: 'clear',
        storeOp: 'store',
        clearDepth: 0,
      },
      encode: () => undefined,
    });
    if (!scene.ok) return scene;

    const targets = createPipelineTargets({
      sceneColor: color.value,
      sceneDepth: depth.value,
      outputTarget: surface.value,
    });
    const installed = builder.installFeatures('before-present', features, targets);
    if (!installed.ok) return installed;
    return ok(undefined);
  },
};

function countOpcode(words: Uint32Array, expected: number): number {
  let count = 0;
  let cursor = 0;
  while (cursor < words.length) {
    const header = words[cursor] ?? 0;
    const len = header >>> 16;
    if (len === 0) break;
    if ((header & 0xffff) === expected) count += 1;
    cursor += len;
  }
  return count;
}

export default defineFeature({
  title: 'Custom RenderPipeline',
  catalog: 'Custom RenderPipeline',
  kind: 'probe',
  summary:
    'compileKernelRenderPipeline() compiles a declarative KernelRenderPipeline and stage-ordered KernelRenderFeature from @forgeax/engine/render-kernel: a custom scene pass into its own HDR color/depth targets plus an output transform pass.',
  expect:
    'All checks pass: the pipeline compiles cleanly, inspect() records the custom scene and output passes with a RAW color dependency and no Standard bloom stage, and FrameRecorder captures both raster passes and the fullscreen output draw.',
  async setup({ world, frames }) {
    spawnStage(world);
    await frames(1);
    return {
      async checks() {
        const checks = new CheckList();
        const compiled = compileKernelRenderPipeline(pipeline, [outputFeature], {
          surfaceSize: { width: 64, height: 64 },
        });
        checks.ok(
          'compileKernelRenderPipeline ok',
          compiled.ok,
          compiled.ok ? undefined : compiled.error.message,
        );
        if (!compiled.ok) return checks.items;

        const info = compiled.value.inspect();
        const passes = info.passes.map((entry) => entry.name);
        const hasColorRaw = info.dependencies.some(
          (dep) =>
            dep.kind === 'RAW' &&
            dep.resource === 'lab-color' &&
            dep.fromPass === SCENE_PASS &&
            dep.toPass === OUTPUT_PASS,
        );
        checks
          .ok('custom scene pass recorded', passes.includes(SCENE_PASS), passes.join(','))
          .ok('custom output pass recorded', passes.includes(OUTPUT_PASS), passes.join(','))
          .ok(
            'no Standard bloom stage',
            !passes.some((name) => name.includes('bloom')),
            passes.join(','),
          )
          .ok(
            'feature installed at before-present',
            info.installedFeatures.some(
              (feat) => feat.name === OUTPUT_FEATURE && feat.stage === 'before-present',
            ),
            JSON.stringify(info.installedFeatures),
          )
          .ok('RAW dependency on lab-color', hasColorRaw, JSON.stringify(info.dependencies));

        const recorder = new FrameRecorder();
        compiled.value.record(recorder, { outputShader: 1 as ShaderProgramId });
        checks
          .equal(
            'two raster passes recorded',
            countOpcode(recorder.commandSlice, CMD_BEGIN_RENDER_PASS),
            2,
          )
          .equal(
            'fullscreen output draw recorded',
            countOpcode(recorder.commandSlice, CMD_DRAW_FULLSCREEN),
            1,
          );
        return checks.items;
      },
    };
  },
});
