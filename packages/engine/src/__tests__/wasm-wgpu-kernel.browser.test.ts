import {
  compileKernelRenderPipeline,
  type KernelRenderFeature,
  type KernelRenderPipeline,
  type KernelStandardPipelineFrame,
  type KernelStandardRenderObjectInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  type MeshId,
  mountRenderPluginsSync,
  packKernelMeshVertices,
  type SamplerId,
  type ShaderProgramId,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { ensureReady } from '@forgeax/engine-render-wasm';
import { expect, it } from 'vitest';

const IDENTITY_VP = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function createCanvas(w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  document.body.append(canvas);
  return canvas;
}

function readCanvasCenterPixel(canvas: HTMLCanvasElement): [number, number, number, number] {
  const gl = canvas.getContext('webgl2');
  if (gl === null) throw new Error('WebGL2 context unavailable');
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  const px = new Uint8Array(4);
  gl.readPixels(
    Math.floor(canvas.width / 2),
    Math.floor(canvas.height / 2),
    1,
    1,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    px,
  );
  return [px[0] ?? 0, px[1] ?? 0, px[2] ?? 0, px[3] ?? 0];
}

it('executes declarative KernelRenderGraph (2-MRT + MipGen + Custom KernelRenderFeature + bindUniformSlice) in single WebGL2 WASM closure', async () => {
  const wgpuWasmMod = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const w = 64;
  const h = 64;
  const canvas = createCanvas(w, h);

  const kernel = await WasmWgpuRenderKernel.createForCanvas(wgpuWasmMod, canvas, 'webgl2');
  expect(kernel.backendKind).toBe('rust-wgpu-wasm');

  const MRT_WGSL = /* wgsl */ `
struct SceneUniform {
  albedo: vec4<f32>,
  aux_data: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_scene: SceneUniform;
struct MrtOut {
  @location(0) color: vec4<f32>,
  @location(1) aux_rg: vec4<f32>,
};
@vertex
fn vs_main(@location(0) pos: vec2<f32>) -> @builtin(position) vec4<f32> {
  return vec4<f32>(pos, 0.0, 1.0);
}
@fragment
fn fs_main() -> MrtOut {
  var o: MrtOut;
  o.color = u_scene.albedo;
  o.aux_rg = u_scene.aux_data;
  return o;
}
`;

  const FEATURE_WGSL = /* wgsl */ `
struct FeatUniform {
  tint: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u_feat: FeatUniform;
@group(0) @binding(1) var color_mip1: texture_2d<f32>;
@group(0) @binding(2) var meta_tex: texture_2d<f32>;
@group(0) @binding(3) var smp: sampler;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSample(color_mip1, smp, in.uv);
  let m = textureSample(meta_tex, smp, in.uv);
  return vec4<f32>(
    saturate(c.r * u_feat.tint.r + m.r * 0.2),
    saturate(c.g * u_feat.tint.g + m.g * 0.2),
    saturate(c.b * u_feat.tint.b),
    1.0,
  );
}
`;

  interface WebGlGraphFrame {
    readonly quadMesh: MeshId;
    readonly mrtShader: ShaderProgramId;
    readonly featureShader: ShaderProgramId;
    readonly sampler: SamplerId;
    readonly tint: readonly [number, number, number];
  }

  const feature: KernelRenderFeature<WebGlGraphFrame> = {
    name: 'webgl-custom-mip-feature',
    stage: 'before-present',
    install(builder, targets) {
      const meta = targets.extras?.meta;
      if (!meta) throw new Error('missing meta target');
      const mip1 = builder.view(targets.sceneColor, { baseMipLevel: 1, mipLevelCount: 1 });
      let bgId = 0;
      return builder.addRasterPass('feature-composite', {
        reads: [mip1, meta],
        colorAttachments: [
          {
            target: targets.outputTarget,
            loadOp: 'clear',
            storeOp: 'store',
            clearColor: [0, 0, 0, 1],
          },
        ],
        prepare(frame, res) {
          const u = res.writeUniform(
            new Float32Array([frame.tint[0], frame.tint[1], frame.tint[2], 1]),
          );
          const bs = res.beginBindingSet();
          bs.bindUniformSlice(0, u.offset, u.length);
          res.bindTexture(bs, 1, mip1);
          res.bindTexture(bs, 2, meta);
          bs.bindSampler(3, frame.sampler);
          bgId = bs.finish();
        },
        encode(pass, frame) {
          pass.drawFullscreen(frame.featureShader, bgId as never);
        },
      });
    },
  };

  const pipeline: KernelRenderPipeline<WebGlGraphFrame> = {
    name: 'webgl-mrt-mip-pipeline',
    build(builder, features) {
      const color = builder
        .createTexture('color', { format: 'rgba8unorm', mipLevelCount: 3 })
        .unwrap();
      const meta = builder.createTexture('meta', { format: 'rgba8unorm' }).unwrap();
      const surface = builder.importSurface('swapchain', { format: 'rgba8unorm' }).unwrap();
      let mrtBg = 0;
      builder
        .addRasterPass('mrt-scene', {
          colorAttachments: [
            { target: color, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
            { target: meta, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          prepare(_frame, res) {
            const u = res.writeUniform(new Float32Array([0.6, 0.8, 0.4, 1, 0.5, 0.25, 0, 1]));
            mrtBg = res.beginBindingSet().bindUniformSlice(0, u.offset, u.length).finish();
          },
          encode(pass, frame) {
            pass.setShaderPipeline(frame.mrtShader, 0, 1, 1);
            pass.setBindGroup(0, mrtBg as never);
            pass.setVertexBuffer(0, frame.quadMesh);
            pass.draw(6, 1, 0, 0);
          },
        })
        .unwrap();
      builder.addMipGenPass('color-mipgen', color).unwrap();
      return builder.installFeatures('before-present', features, {
        sceneColor: color,
        outputTarget: surface,
        extras: { meta },
      });
    },
  };

  try {
    const quadVerts = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);
    const quadMesh = kernel.assets
      .createMesh(
        { vertexLayoutId: 1, vertexCount: 6, indexCount: 0 },
        new Uint8Array(quadVerts.buffer),
      )
      .unwrap();
    const sampler = kernel.assets
      .createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' })
      .unwrap();
    const mrtShader = kernel.assets
      .registerShaderProgram({
        code: MRT_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        vertexBufferLayouts: [
          { arrayStride: 8, attributes: [{ format: 'float32x2', offset: 0, shaderLocation: 0 }] },
        ],
        colorTargets: [
          { format: 'rgba8unorm', blendMode: 'none' },
          { format: 'rgba8unorm', blendMode: 'none' },
        ],
        label: 'webgl-mrt',
      })
      .unwrap();
    const featureShader = kernel.assets
      .registerShaderProgram({
        code: FEATURE_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba8unorm'],
        label: 'webgl-feature',
      })
      .unwrap();

    const compiled = compileKernelRenderPipeline(pipeline, [feature], {
      surfaceSize: { width: w, height: h },
    }).unwrap();

    const receipt = compiled
      .execute(kernel, {
        quadMesh,
        mrtShader,
        featureShader,
        sampler,
        tint: [1.0, 0.5, 0.75],
      })
      .unwrap();
    expect(receipt.status).toBe('ready');
    await Promise.resolve();

    const px = readCanvasCenterPixel(canvas);
    // R = 0.6*1.0 + 0.5*0.2 = 0.70 (~178), G = 0.8*0.5 + 0.25*0.2 = 0.45 (~115), B = 0.4*0.75 = 0.30 (~76)
    expect(px[0]).toBeGreaterThan(165);
    expect(px[0]).toBeLessThan(192);
    expect(px[1]).toBeGreaterThan(102);
    expect(px[1]).toBeLessThan(128);
    expect(px[2]).toBeGreaterThan(64);
    expect(px[2]).toBeLessThan(90);
    expect(px[3]).toBe(255);
  } finally {
    kernel.dispose();
    canvas.remove();
  }
});

it('executes full KernelStandardSceneRenderer (Skybox + 3D PBR + Bloom + Tonemap + FXAA + custom post KernelRenderFeature) in single Browser WebGL2 WASM closure', async () => {
  const wgpuWasmMod = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const w = 96;
  const h = 96;
  const canvas = createCanvas(w, h);

  const kernel = await WasmWgpuRenderKernel.createForCanvas(wgpuWasmMod, canvas, 'webgl2');
  expect(kernel.backendKind).toBe('rust-wgpu-wasm');
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: false,
    outputFormat: 'rgba8unorm',
  }).unwrap();
  mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

  const WEBGL_GRADE_WGSL = /* wgsl */ `
struct Grade { mul: vec4<f32> };
@group(0) @binding(0) var t_in: texture_2d<f32>;
@group(0) @binding(1) var s_in: sampler;
@group(0) @binding(2) var<uniform> u_g: Grade;
struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut; o.pos = vec4<f32>(p[idx], 0.0, 1.0); o.uv = uv[idx]; return o;
}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let c = textureSample(t_in, s_in, in.uv);
  return vec4<f32>(saturate(c.rgb * u_g.mul.rgb), 1.0);
}
`;

  try {
    const quadVerts = packKernelMeshVertices(
      [-1.3, -1.3, 0, 1.3, -1.3, 0, 1.3, 1.3, 0, -1.3, 1.3, 0],
      [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
      [0, 0, 1, 0, 1, 1, 0, 1],
    );
    const quadIdx = new Uint16Array([0, 1, 2, 0, 2, 3]);
    renderer.ensureMesh({ key: 'quad', vertices: quadVerts, indices: quadIdx }).unwrap();
    renderer
      .ensureMaterial({
        key: 'white',
        baseColor: [0.95, 0.95, 0.95, 1.0],
        roughness: 0.4,
      })
      .unwrap();

    const gradeShader = kernel.assets
      .registerShaderProgram({
        code: WEBGL_GRADE_WGSL,
        vertexEntryPoint: 'vs_main',
        fragmentEntryPoint: 'fs_main',
        layoutFamilyId: 0,
        colorFormats: ['rgba8unorm'],
        label: 'webgl.post-grade',
      })
      .unwrap();

    const gradeFeature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: 'webgl-post-grade',
      stage: 'post',
      install(builder, targets) {
        const src = targets.currentColor ?? targets.sceneColor;
        const dst = builder.createTexture('webgl-grade-out', { format: 'rgba8unorm' });
        if (!dst.ok) return dst;
        let bg = 0;
        const res = builder.addRasterPass('webgl-grade-pass', {
          reads: [src],
          colorAttachments: [{ target: dst.value, loadOp: 'clear', storeOp: 'store' }],
          prepare(frame, r) {
            const u = r.writeUniform(new Float32Array([1.0, 0.35, 0.25, 1.0]));
            const b = r.beginBindingSet();
            r.bindTexture(b, 0, src);
            b.bindSampler(1, frame.postSampler).bindUniformSlice(2, u.offset, u.length);
            bg = b.finish();
          },
          encode(pass) {
            pass.drawFullscreen(gradeShader, bg as never);
          },
        });
        if (!res.ok) return res;
        targets.setCurrentColor?.(dst.value);
        return res;
      },
    };
    renderer.registerFeature(gradeFeature).unwrap();

    const proj = kernelMat4Perspective((50 * Math.PI) / 180, w / h, 0.1, 100, new Float32Array(16));
    const view = kernelMat4LookAt([0, 0, 3.8], [0, 0, 0], [0, 1, 0], new Float32Array(16));
    const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

    const receipt = renderer
      .renderFrame({
        width: w,
        height: h,
        camera: {
          viewProj,
          position: [0, 0, 3.8],
          clearColor: [0.02, 0.03, 0.05, 1],
          exposure: 1.2,
          tonemap: 'aces',
          bloom: { enabled: true, threshold: 0.7, intensity: 0.35 },
          fxaa: true,
        },
        skybox: { zenithColor: [0.1, 0.2, 0.45], horizonColor: [0.3, 0.4, 0.6], intensity: 1.0 },
        skylight: { skyColor: [0.35, 0.35, 0.4], intensity: 0.4 },
        lights: [
          { id: 1, kind: 'directional', direction: [0, 0, -1], color: [1, 1, 1], intensity: 3.0 },
        ],
        objects: [
          {
            entityId: 1,
            meshKey: 'quad',
            materialKey: 'white',
            worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
          },
        ],
      })
      .unwrap();
    expect(receipt.status).toBe('ready');
    await Promise.resolve();

    const px = readCanvasCenterPixel(canvas);
    // White lit quad graded by [1.0, 0.35, 0.25] -> strongly warm red center!
    expect(px[0]).toBeGreaterThan(145);
    expect(px[1]).toBeLessThan(px[0] * 0.65);
    expect(px[2]).toBeLessThan(px[0] * 0.55);
    expect(px[3]).toBe(255);
  } finally {
    renderer.dispose();
    kernel.dispose();
    canvas.remove();
  }
});

it('filters camera layers and blends transparent draws back to front on WebGL2', async () => {
  const wasm = (await ensureReady()) as unknown as WasmWgpuKernelModule;
  const canvas = createCanvas(64, 64);
  const kernel = await WasmWgpuRenderKernel.createForCanvas(wasm, canvas, 'webgl2');
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    outputFormat: 'rgba8unorm',
  }).unwrap();
  mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
  try {
    expect(renderer.supportsScene4Bgl).toBe(false);
    const vertices = packKernelMeshVertices(
      [-1, -1, 0, 1, -1, 0, 0, 1, 0],
      [0, 0, 1, 0, 0, 1, 0, 0, 1],
      [0, 0, 1, 0, 0.5, 1],
    );
    renderer.ensureMesh({ key: 'tri', vertices, indices: new Uint16Array([0, 1, 2]) }).unwrap();
    for (const [key, color, transparent] of [
      ['solid', [1, 0, 0, 1], false],
      ['red', [1, 0, 0, 0.5], true],
      ['blue', [0, 0, 1, 0.5], true],
    ] as const)
      renderer.ensureMaterial({ key, baseColor: color, transparent, unlit: true }).unwrap();
    const proj = kernelMat4Perspective(Math.PI / 3, 1, 0.1, 10, new Float32Array(16));
    const view = kernelMat4LookAt([0, 0, 3], [0, 0, 0], [0, 1, 0], new Float32Array(16));
    const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
    function object(entityId: number, materialKey: string, z: number) {
      const worldMatrix = IDENTITY_VP.slice();
      worldMatrix[14] = z;
      return { entityId, materialKey, meshKey: 'tri', worldMatrix, layerMask: 1 };
    }
    async function pixel(objects: readonly KernelStandardRenderObjectInput[], cullMask: number) {
      renderer
        .renderFrame({
          width: 64,
          height: 64,
          objects,
          lights: [],
          camera: {
            viewProj,
            position: [0, 0, 3],
            cullMask,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
          },
        })
        .unwrap();
      await Promise.resolve();
      return readCanvasCenterPixel(canvas);
    }
    const solid = object(1, 'solid', 0);
    expect((await pixel([solid], 1))[0]).toBeGreaterThan(200);
    expect.soft(await pixel([solid], 2)).toEqual([0, 0, 0, 255]);
    const near = object(2, 'red', 0.3);
    const far = object(3, 'blue', -0.3);
    const blended = await pixel([near, far], 1);
    expect.soft(blended).toEqual(await pixel([far, near], 1));
    expect.soft(blended[0]).toBeGreaterThan(blended[2]);
    expect(blended[2]).toBeGreaterThan(0);
  } finally {
    renderer.dispose();
    kernel.dispose();
    canvas.remove();
  }
});
