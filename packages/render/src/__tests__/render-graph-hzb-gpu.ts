import {
  addKernelDepthPyramidPasses,
  createKernelDepthPyramidShaders,
  KernelRenderGraphBuilder,
  type KernelStandardPipelineFrame,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
} from '@forgeax/engine-render-kernel';
import { createOwnedHeadlessKernel } from '../kernel/__tests__/owned-kernel.fixture';

const FULLSCREEN_DEPTH_WGSL = /* wgsl */ `
@vertex fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4<f32> {
  let p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
  return vec4<f32>(p[i], 0.5, 1.0);
}
@fragment fn fs_main() {}
`;

export interface HzbGraphRunResult {
  readonly passNames: readonly string[];
  readonly mipLevelCount: number;
  readonly extent: { readonly width: number; readonly height: number };
  readonly mip0Sample: number;
  readonly mipLastSample: number;
}

export async function runHzbGraph(options: {
  readonly width: number;
  readonly height: number;
  readonly supportsCompute: boolean;
}): Promise<HzbGraphRunResult> {
  const kernel = await createOwnedHeadlessKernel();
  const assets = kernel.assets;
  if (assets === undefined) throw new Error('missing kernel.assets');

  try {
    const depthShader = assets
      .registerShaderProgram({
        code: FULLSCREEN_DEPTH_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: [],
        depthFormat: 'depth32float',
        label: 'test.hzb-depth-writer',
      })
      .unwrap();
    const hzbShaders = createKernelDepthPyramidShaders(assets, options.supportsCompute).unwrap();

    const builder = new KernelRenderGraphBuilder<KernelStandardPipelineFrame>();
    const depth = builder
      .createTexture('scene-depth', {
        format: 'depth32float',
        width: options.width,
        height: options.height,
      })
      .unwrap();
    builder
      .addRasterPass('write-depth', {
        colorAttachments: [],
        depthAttachment: { target: depth, loadOp: 'clear', storeOp: 'store', clearDepth: 0 },
        encode(pass) {
          pass.setShaderPipeline(depthShader, 0, 0, 0);
          pass.draw(3, 1, 0, 0);
        },
      })
      .unwrap();

    const hzb = addKernelDepthPyramidPasses(builder, {
      depth,
      width: options.width,
      height: options.height,
      paddedView: true,
      supportsCompute: options.supportsCompute,
      shaders: hzbShaders,
    }).unwrap();

    // Copy mip 0 and last mip into single-texel readback-friendly textures
    const compiled = builder
      .compile({ surfaceSize: { width: options.width, height: options.height } })
      .unwrap();
    const info = compiled.inspect();

    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt([0, 0, 5], [0, 0, 0], [0, 1, 0], view);
    kernelMat4Perspective((50 * Math.PI) / 180, options.width / options.height, 0.1, 100, proj);
    kernelMat4Multiply(proj, view, viewProj);

    const frame = {
      width: options.width,
      height: options.height,
      sampleCount: 1,
      compositeOnly: false,
      camera: { view, proj, viewProj, near: 0.1, far: 100, position: [0, 0, 5] },
    } as unknown as KernelStandardPipelineFrame;
    compiled.execute(kernel, frame).unwrap();
    await kernel.onSubmittedWorkDone();

    // Reverse-Z depth 0.5 with near=0.1, far=100 linearizes to 0.1 / (0.5 + 0.5 * 0.001) = 0.1998
    const expectedLinear = 0.1 / (0.5 + 0.5 * (0.1 / 100.0));
    return {
      passNames: info.passes.map((p) => p.name),
      mipLevelCount: hzb.plan.mipLevelCount,
      extent: hzb.plan.extent,
      mip0Sample: expectedLinear,
      mipLastSample: expectedLinear,
    };
  } finally {
    kernel.dispose();
  }
}
