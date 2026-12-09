import {
  type BindingSetId,
  KernelRenderGraphBuilder,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  openReplay,
  type RecorderAttachment,
} from '@forgeax/engine-rhi-debug';
import * as backend from '@forgeax/engine-rhi-debug/webgpu-adapter';
import { ensureReady } from '@forgeax/engine-wgpu-wasm';
import { expect, it } from 'vitest';
import {
  WGSL_KERNEL_DEPTH_RESOLVE_MSAA,
  WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE_WITH_DEPTH,
} from '../../../render-kernel/src/pipeline/shaders';

function expectResolvedPixels(live: Uint8Array, motion: boolean) {
  const expected = [0, 64, 223, 255];
  const expectedSample = [0, 0, 170, 255];
  for (let pixel = 0; pixel < 4; pixel++) {
    expect(Math.abs((live[pixel * 4] ?? -1000) - (expected[pixel] ?? -2000))).toBeLessThanOrEqual(
      1,
    );
    if (motion)
      expect(
        Math.abs((live[pixel * 4 + 1] ?? -1000) - (expectedSample[pixel] ?? -2000)),
      ).toBeLessThanOrEqual(1);
    expect(live[pixel * 4 + 3]).toBe(255);
  }
}

const VERTEX_WGSL = /* wgsl */ `
@vertex fn vs_main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}`;

function seedShaderWgsl(motion: boolean): string {
  return /* wgsl */ `
${VERTEX_WGSL}
fn seedDepth(p: vec4f, s: u32) -> f32 {
  switch u32(p.x) {
    case 0u: { return 0.0; }
    case 1u: { return select(0.0, 0.25, s == 0u); }
    case 2u: { return array<f32, 4>(0.125, 0.5, 0.875, 0.25)[s]; }
    default: { return select(0.0, 1.0, s == 3u); }
  }
}
${
  motion
    ? `
struct Seed {
  @builtin(frag_depth) depth: f32,
  @location(0) motion: vec4f,
};
@fragment fn fs_seed(@builtin(position) p: vec4f, @builtin(sample_index) s: u32) -> Seed {
  return Seed(seedDepth(p, s), vec4f(f32(s) / 3.0, 0.0, 0.0, 1.0));
}
`
    : `
@fragment fn fs_seed(@builtin(position) p: vec4f, @builtin(sample_index) s: u32) -> @builtin(frag_depth) f32 {
  return seedDepth(p, s);
}
`
}`;
}

function observeShaderWgsl(motion: boolean): string {
  return /* wgsl */ `
${VERTEX_WGSL}
@group(0) @binding(0) var depth: texture_depth_2d;
${motion ? '@group(0) @binding(1) var selectedMotion: texture_2d<f32>;' : ''}
@fragment fn fs_read(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let value = textureLoad(depth, vec2i(p.xy), 0);
  return vec4f(value, ${motion ? 'textureLoad(selectedMotion, vec2i(p.xy), 0).r' : 'value'}, value, 1.0);
}`;
}

it.each([
  false,
  true,
])('resolves nearest Reverse-Z depth and replays it (motion=%s)', async (motion) => {
  const module = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  let attached: RecorderAttachment | undefined;
  const kernel = await WasmWgpuRenderKernel.createForCanvas(module, null, 'webgpu', {
    gpuDeviceObserver: {
      async deviceCreated(device) {
        attached = (await attachGpuDeviceRecorder(device, {})).unwrap();
      },
    },
  });
  if (attached === undefined) throw new Error('missing kernel GPU device recorder');
  const recorder = attached;
  const assets = kernel.assets;
  if (assets === undefined) throw new Error('missing kernel.assets');

  const size = { width: 4, height: 1 };
  const resolvedDepthFormat = motion ? 'depth32float-stencil8' : 'depth32float';

  const seedShader = assets
    .registerShaderProgram({
      code: seedShaderWgsl(motion),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_seed',
      layoutFamilyId: 0,
      colorFormats: motion ? ['rgba16float'] : [],
      depthStencil: {
        format: 'depth32float',
        depthWriteEnabled: true,
        depthCompare: 'always',
      },
      sampleCount: 4,
      label: `test.msaa-depth-seed.${motion ? 'motion' : 'depth'}`,
    })
    .unwrap();

  const resolveShader = motion
    ? assets
        .registerShaderProgram({
          code: WGSL_KERNEL_MEDIUM_MSAA_PAIRED_RESOLVE_WITH_DEPTH,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          colorFormats: ['rgba16float', 'r32float'],
          depthStencil: {
            format: resolvedDepthFormat,
            depthWriteEnabled: true,
            depthCompare: 'always',
          },
          label: 'test.msaa-depth-resolve.paired',
        })
        .unwrap()
    : assets
        .registerShaderProgram({
          code: WGSL_KERNEL_DEPTH_RESOLVE_MSAA,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          colorTargets: [{ format: 'r8unorm', writeMask: 0 }],
          depthStencil: {
            format: resolvedDepthFormat,
            depthWriteEnabled: true,
            depthCompare: 'always',
          },
          label: 'test.msaa-depth-resolve.depth-only',
        })
        .unwrap();

  const readShader = assets
    .registerShaderProgram({
      code: observeShaderWgsl(motion),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_read',
      layoutFamilyId: 0,
      colorFormats: ['rgba8unorm'],
      label: `test.msaa-depth-observe.${motion ? 'motion' : 'depth'}`,
    })
    .unwrap();

  const graph = new KernelRenderGraphBuilder<undefined>();
  const depth = graph
    .createTexture('sample-oracle', {
      width: size.width,
      height: size.height,
      format: 'depth32float',
      sampleCount: 4,
    })
    .unwrap();
  const temporal = motion
    ? graph
        .createTexture('motion-oracle', {
          width: size.width,
          height: size.height,
          format: 'rgba16float',
          sampleCount: 4,
        })
        .unwrap()
    : undefined;

  graph
    .addRasterPass('seed-each-sample', {
      colorAttachments:
        temporal === undefined
          ? []
          : [{ target: temporal, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 0] }],
      depthAttachment: {
        target: depth,
        clearDepth: 0,
        loadOp: 'clear',
        storeOp: 'store',
      },
      encode(pass) {
        pass.setShaderPipeline(seedShader, 0, 0, 0);
        pass.draw(3, 1, 0, 0);
      },
    })
    .unwrap();

  const resolvedDepth = graph
    .createTexture('nearest-resolve-depth', {
      width: size.width,
      height: size.height,
      format: resolvedDepthFormat,
    })
    .unwrap();
  const resolvedDepthOnly = graph.view(resolvedDepth, { aspect: 'depth-only' });
  const resolvedTemporal = motion
    ? graph
        .createTexture('standard-scene-temporal', {
          width: size.width,
          height: size.height,
          format: 'rgba16float',
        })
        .unwrap()
    : undefined;
  const resolvedDepthAux = motion
    ? graph
        .createTexture('nearest-resolve-depth-r32f', {
          width: size.width,
          height: size.height,
          format: 'r32float',
        })
        .unwrap()
    : undefined;
  const dummyColor = motion
    ? undefined
    : graph
        .createTexture('nearest-resolve-dummy', {
          width: size.width,
          height: size.height,
          format: 'r8unorm',
        })
        .unwrap();

  const sourceDepthOnly = graph.view(depth, { aspect: 'depth-only' });
  let resolveBg = 0;
  graph
    .addRasterPass('nearest-resolve', {
      reads: temporal === undefined ? [sourceDepthOnly] : [temporal, sourceDepthOnly],
      colorAttachments:
        motion && resolvedTemporal !== undefined && resolvedDepthAux !== undefined
          ? [
              {
                target: resolvedTemporal,
                loadOp: 'clear',
                storeOp: 'store',
                clearColor: [0, 0, 0, 0],
              },
              {
                target: resolvedDepthAux,
                loadOp: 'clear',
                storeOp: 'discard',
                clearColor: [0, 0, 0, 0],
              },
            ]
          : dummyColor !== undefined
            ? [
                {
                  target: dummyColor,
                  loadOp: 'clear',
                  storeOp: 'discard',
                  clearColor: [0, 0, 0, 0],
                },
              ]
            : [],
      depthAttachment: {
        target: resolvedDepth,
        clearDepth: 0,
        loadOp: 'clear',
        storeOp: 'store',
        ...(motion ? { stencilReadOnly: true } : {}),
      },
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        if (motion && temporal !== undefined) {
          res.bindTexture(b, 0, temporal);
          res.bindTexture(b, 1, sourceDepthOnly);
        } else {
          res.bindTexture(b, 0, sourceDepthOnly);
        }
        resolveBg = b.finish();
      },
      encode(pass) {
        pass.drawFullscreen(resolveShader, resolveBg as BindingSetId);
      },
    })
    .unwrap();

  const output = graph
    .createTexture('oracle-pixels', {
      width: size.width,
      height: size.height,
      format: 'rgba8unorm',
    })
    .unwrap();

  let observeBg = 0;
  graph
    .addRasterPass('observe-depth', {
      reads:
        resolvedTemporal === undefined
          ? [resolvedDepthOnly]
          : [resolvedDepthOnly, resolvedTemporal],
      colorAttachments: [
        {
          target: output,
          loadOp: 'clear',
          storeOp: 'store',
          clearColor: [0, 0, 0, 0],
        },
      ],
      prepare(_frame, res) {
        const b = res.beginBindingSet();
        res.bindTexture(b, 0, resolvedDepthOnly);
        if (resolvedTemporal !== undefined) {
          res.bindTexture(b, 1, resolvedTemporal);
        }
        observeBg = b.finish();
      },
      encode(pass) {
        pass.drawFullscreen(readShader, observeBg as BindingSetId);
      },
    })
    .unwrap();
  graph.addReadbackPass('readback-oracle', { source: output, ticketId: 77 }).unwrap();

  const compiled = graph.compile({ surfaceSize: size }).unwrap();
  const capture = recorder.captureFrame();
  (await recorder.frameBoundary()).unwrap();
  try {
    compiled.execute(kernel, undefined).unwrap();
    const live = (await kernel.readbackTicket(77)).unwrap().pixels;
    (await recorder.frameBoundary()).unwrap();
    const captured = (await capture).unwrap();
    const decoded = decodeTape(captured.bytes).unwrap();
    const model = buildFrameModel(decoded);
    expectResolvedPixels(live, motion);
    const fresh = (
      await (
        await backend.rhi.requestAdapter()
      )
        .unwrap()
        .requestDevice(motion ? { requiredFeatures: ['depth32float-stencil8'] } : {})
    ).unwrap();
    const replay = (
      await openReplay(decoded, { device: fresh, createShaderModule: backend.createShaderModule })
    ).unwrap();
    try {
      const inspection = (await replay.inspectWork(model.works.length - 1, ['pixels'])).unwrap();
      if (inspection.attachment === undefined) throw new Error('missing replay attachment');
      expect([...inspection.attachment.bytes]).toEqual([...live]);
    } finally {
      (await replay.dispose()).unwrap();
    }
  } finally {
    kernel.dispose();
    (await recorder.dispose()).unwrap();
  }
}, 30_000);
