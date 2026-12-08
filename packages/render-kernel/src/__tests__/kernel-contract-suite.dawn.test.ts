// Dual-Backend KernelContractSuite:
// Runs the EXACT same protocol & GPU pixel contracts on BOTH:
//   1. WebGPU / Dawn (`WasmRenderKernel` + TS `rhi-replay.ts`)
//   2. Native Rust (`NativeRenderKernel` + Rust `kernel-wgpu` on Metal/DX12/Vulkan)
// Enforces zero protocol drift across backends for Stencil, 3D/Storage Compute,
// TemporalHistoryPool, custom @group(1) layouts, and multi-SceneSource partitioning.

import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { describe, expect, it } from 'vitest';
import { createNativeRenderKernel, isNativeRenderKernelAvailable } from '../desktop/index.js';
import {
  buildKernel4BglCustomSurfaceWgsl,
  createRenderKernel,
  type KernelAssetApi,
  KernelRenderGraphBuilder,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  type RenderKernelExecutionTarget,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureFormatCode,
} from '../index.js';

interface ContractBackendHarness {
  readonly name: string;
  readonly kernel: RenderKernelExecutionTarget;
  readonly assets: KernelAssetApi;
  readonly dispose: () => void;
}

async function createDawnHarness(): Promise<ContractBackendHarness> {
  const adapterRes = await webgpuRhi.requestAdapter();
  if (!adapterRes.ok) throw new Error(`adapter failed: ${adapterRes.error.message}`);
  const deviceRes = await adapterRes.value.requestDevice();
  if (!deviceRes.ok) throw new Error(`device failed: ${deviceRes.error.message}`);
  const kernelRes = await createRenderKernel({
    device: deviceRes.value,
    createShaderModuleImmediate,
    backend: 'wasm',
  });
  if (!kernelRes.ok) throw new Error(`dawn kernel failed: ${kernelRes.error.hint}`);
  return {
    name: 'dawn-rhi-replay',
    kernel: kernelRes.value,
    assets: kernelRes.value.assets,
    dispose() {
      kernelRes.value.dispose();
    },
  };
}

function createNativeHarness(): ContractBackendHarness {
  const kernelRes = createNativeRenderKernel();
  if (!kernelRes.ok) throw new Error(`native kernel failed: ${kernelRes.error.hint}`);
  return {
    name: 'native-rust-wgpu',
    kernel: kernelRes.value,
    assets: kernelRes.value.assets,
    dispose() {
      kernelRes.value.dispose();
    },
  };
}

function sampleRgba(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const off = (y * width + x) * 4;
  return [bytes[off] ?? 0, bytes[off + 1] ?? 0, bytes[off + 2] ?? 0, bytes[off + 3] ?? 0];
}

const WGSL_LEFT_HALF_MASK = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4<f32>,
};
@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 6>(
    vec2(-1.0, -1.0), vec2(0.0, -1.0), vec2(0.0, 1.0),
    vec2(-1.0, -1.0), vec2(0.0,  1.0), vec2(-1.0, 1.0)
  );
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.5, 1.0);
  return o;
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(1.0, 0.0, 0.0, 1.0);
}
`;

const WGSL_FULLSCREEN_GREEN = /* wgsl */ `
struct VsOut {
  @builtin(position) pos: vec4<f32>,
};
@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.5, 1.0);
  return o;
}
@fragment fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.0, 1.0, 0.0, 1.0);
}
`;

const WGSL_COMPUTE_FILL_3D = /* wgsl */ `
@group(0) @binding(0) var out_vol: texture_storage_3d<rgba8unorm, write>;

@compute @workgroup_size(4, 4, 1)
fn cs_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= 16u || gid.y >= 16u || gid.z >= 4u) { return; }
  var col = vec4<f32>(1.0, 0.0, 0.0, 1.0);
  if (gid.z == 1u) { col = vec4<f32>(0.0, 1.0, 0.0, 1.0); }
  else if (gid.z == 2u) { col = vec4<f32>(0.0, 0.0, 1.0, 1.0); }
  else if (gid.z == 3u) { col = vec4<f32>(1.0, 1.0, 0.0, 1.0); }
  textureStore(out_vol, vec3<i32>(i32(gid.x), i32(gid.y), i32(gid.z)), col);
}
`;

const WGSL_SAMPLE_3D_BANDS = /* wgsl */ `
@group(0) @binding(0) var vol_tex: texture_3d<f32>;
@group(0) @binding(1) var vol_smp: sampler;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let sliceIdx = min(3.0, floor(in.uv.x * 4.0));
  let zCoord = (sliceIdx + 0.5) / 4.0;
  return textureSampleLevel(vol_tex, vol_smp, vec3<f32>(0.5, 0.5, zCoord), 0.0);
}
`;

const WGSL_TEMPORAL_ACCUM = /* wgsl */ `
@group(0) @binding(0) var prev_tex: texture_2d<f32>;
@group(0) @binding(1) var prev_smp: sampler;
struct Params {
  color: vec4<f32>,
  blend: vec4<f32>,
};
@group(0) @binding(2) var<uniform> u_params: Params;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}
@fragment fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let prev = textureSample(prev_tex, prev_smp, in.uv);
  let k = u_params.blend.x;
  return mix(u_params.color, prev, k);
}
`;

const QUAD_VERTS = packKernelMeshVertices(
  [-0.7, -0.7, 0, 0.7, -0.7, 0, 0.7, 0.7, 0, -0.7, 0.7, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

const BACKENDS: readonly {
  readonly label: string;
  readonly available: () => boolean;
  readonly create: () => Promise<ContractBackendHarness>;
}[] = [
  {
    label: 'dawn-rhi-replay',
    available: () => true,
    create: createDawnHarness,
  },
  {
    label: 'native-rust-wgpu',
    available: () => isNativeRenderKernelAvailable(),
    create: async () => createNativeHarness(),
  },
];

for (const backend of BACKENDS) {
  describe.skipIf(!backend.available())(`KernelContractSuite [${backend.label}]`, () => {
    it('executes Stencil write + setStencilReference + stencil-masked raster pass with exact pixel output', async () => {
      const h = await backend.create();
      try {
        const size = 64;
        const writeShader = h.assets
          .registerShaderProgram({
            code: WGSL_LEFT_HALF_MASK,
            layoutFamilyId: 0,
            colorFormats: ['rgba8unorm'],
            depthStencil: {
              format: 'depth24plus-stencil8',
              depthWriteEnabled: false,
              depthCompare: 'always',
              stencilFront: { compare: 'always', passOp: 'replace' },
              stencilBack: { compare: 'always', passOp: 'replace' },
              stencilReadMask: 0xff,
              stencilWriteMask: 0xff,
            },
            label: 'contract.stencil.write',
          })
          .unwrap();
        const maskShader = h.assets
          .registerShaderProgram({
            code: WGSL_FULLSCREEN_GREEN,
            layoutFamilyId: 0,
            colorFormats: ['rgba8unorm'],
            depthStencil: {
              format: 'depth24plus-stencil8',
              depthWriteEnabled: false,
              depthCompare: 'always',
              stencilFront: { compare: 'equal', passOp: 'keep' },
              stencilBack: { compare: 'equal', passOp: 'keep' },
              stencilReadMask: 0xff,
              stencilWriteMask: 0x00,
            },
            label: 'contract.stencil.mask',
          })
          .unwrap();

        const builder = new KernelRenderGraphBuilder<{ readonly ticket: number }>();
        const color = builder.createTexture('color', { format: 'rgba8unorm' }).unwrap();
        const ds = builder.createTexture('ds', { format: 'depth24plus-stencil8' }).unwrap();

        builder
          .addRasterPass('stencil-write', {
            colorAttachments: [{ target: color, loadOp: 'clear', clearColor: [1, 0, 0, 1] }],
            depthAttachment: {
              target: ds,
              loadOp: 'clear',
              clearDepth: 1.0,
              stencilLoadOp: 'clear',
              stencilStoreOp: 'store',
              clearStencil: 0,
            },
            encode(pass) {
              pass.setShaderPipeline(writeShader, 0, 1, 0);
              pass.setStencilReference(1);
              pass.draw(6, 1, 0, 0);
            },
          })
          .unwrap();

        builder
          .addRasterPass('stencil-test', {
            colorAttachments: [{ target: color, loadOp: 'load', storeOp: 'store' }],
            depthAttachment: {
              target: ds,
              loadOp: 'load',
              storeOp: 'store',
              stencilLoadOp: 'load',
              stencilStoreOp: 'store',
            },
            encode(pass) {
              pass.setStencilReference(1);
              pass.drawFullscreen(maskShader, 0, 0, 0);
            },
          })
          .unwrap();

        builder
          .addReadbackPass('readback', {
            source: color,
            ticketId: (f) => f.ticket,
          })
          .unwrap();

        const graph = builder.compile({ surfaceSize: { width: size, height: size } }).unwrap();
        graph.execute(h.kernel, { ticket: 901 }).unwrap();
        const img = (await h.kernel.readbackTicket(901)).unwrap();

        const left = sampleRgba(img.pixels, size, 16, 32);
        const right = sampleRgba(img.pixels, size, 48, 32);
        // Left half had stencil=1 -> green pass succeeded
        expect(left[1]).toBeGreaterThan(220);
        expect(left[0]).toBeLessThan(30);
        // Right half had stencil=0 -> green rejected, red clear preserved
        expect(right[0]).toBeGreaterThan(220);
        expect(right[1]).toBeLessThan(30);

        h.assets.destroyShaderProgram(writeShader);
        h.assets.destroyShaderProgram(maskShader);
      } finally {
        h.dispose();
      }
    });

    it('writes a transient 3D storage texture in compute and samples all 4 Z slices in raster', async () => {
      const h = await backend.create();
      try {
        const size = 64;
        const computeShader = h.assets
          .registerShaderProgram({
            code: WGSL_COMPUTE_FILL_3D,
            computeEntryPoint: 'cs_main',
            layoutFamilyId: 0,
            label: 'contract.compute3d.fill',
          })
          .unwrap();
        const sampleShader = h.assets
          .registerShaderProgram({
            code: WGSL_SAMPLE_3D_BANDS,
            layoutFamilyId: 0,
            colorFormats: ['rgba8unorm'],
            label: 'contract.compute3d.sample',
          })
          .unwrap();
        const smp = h.assets
          .createSampler({ magFilter: 'nearest', minFilter: 'nearest', label: 'contract.smp3d' })
          .unwrap();

        const builder = new KernelRenderGraphBuilder<{ readonly ticket: number }>();
        const vol3d = builder
          .createTexture('vol3d', {
            format: 'rgba8unorm',
            width: 16,
            height: 16,
            dimension: '3d',
            depth: 4,
          })
          .unwrap();
        const outColor = builder.createTexture('outColor', { format: 'rgba8unorm' }).unwrap();

        let computeBs = 0;
        let sampleBs = 0;
        builder
          .addComputePass('fill-3d', {
            textureWrites: [vol3d],
            prepare(_f, res) {
              const b = res.beginBindingSet();
              res.bindTexture(b, 0, vol3d);
              computeBs = b.finish();
            },
            encode(pass) {
              pass.dispatch(computeShader, computeBs as never, 0, 0, 4, 4, 4);
            },
          })
          .unwrap();

        builder
          .addRasterPass('sample-3d', {
            colorAttachments: [{ target: outColor, loadOp: 'clear', clearColor: [0, 0, 0, 1] }],
            reads: [vol3d],
            prepare(_f, res) {
              const b = res.beginBindingSet();
              res.bindTexture(b, 0, vol3d);
              b.bindSampler(1, smp);
              sampleBs = b.finish();
            },
            encode(pass) {
              pass.drawFullscreen(sampleShader, sampleBs as never, 0, 0);
            },
          })
          .unwrap();

        builder
          .addReadbackPass('readback', { source: outColor, ticketId: (f) => f.ticket })
          .unwrap();

        const graph = builder.compile({ surfaceSize: { width: size, height: size } }).unwrap();
        graph.execute(h.kernel, { ticket: 902 }).unwrap();
        const img = (await h.kernel.readbackTicket(902)).unwrap();

        const s0 = sampleRgba(img.pixels, size, 8, 32); // Red
        const s1 = sampleRgba(img.pixels, size, 24, 32); // Green
        const s2 = sampleRgba(img.pixels, size, 40, 32); // Blue
        const s3 = sampleRgba(img.pixels, size, 56, 32); // Yellow
        expect(s0[0]).toBeGreaterThan(220);
        expect(s0[1]).toBeLessThan(30);
        expect(s1[1]).toBeGreaterThan(220);
        expect(s1[0]).toBeLessThan(30);
        expect(s2[2]).toBeGreaterThan(220);
        expect(s2[0]).toBeLessThan(30);
        expect(s3[0]).toBeGreaterThan(220);
        expect(s3[1]).toBeGreaterThan(220);
        expect(s3[2]).toBeLessThan(30);

        h.assets.destroyShaderProgram(computeShader);
        h.assets.destroyShaderProgram(sampleShader);
        h.assets.destroySampler(smp);
      } finally {
        h.dispose();
      }
    });

    it('ping-pongs TemporalHistoryPool across frames and invalidates cleanly on resize', async () => {
      const h = await backend.create();
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      try {
        const shader = h.assets
          .registerShaderProgram({
            code: WGSL_TEMPORAL_ACCUM,
            layoutFamilyId: 0,
            colorFormats: ['rgba8unorm'],
            label: 'contract.temporal',
          })
          .unwrap();
        const smp = h.assets
          .createSampler({
            magFilter: 'linear',
            minFilter: 'linear',
            label: 'contract.temporal.smp',
          })
          .unwrap();

        const runFrame = async (
          size: number,
          color: readonly [number, number, number, number],
          ticket: number,
        ) => {
          const slot = renderer.historyPool
            .acquire('accum', {
              width: size,
              height: size,
              format: TEXTURE_FORMAT_RGBA8_UNORM as TextureFormatCode,
            })
            .unwrap();
          const ubo = new Float32Array([
            color[0],
            color[1],
            color[2],
            color[3],
            slot.historyValid ? 0.5 : 0.0,
            0,
            0,
            0,
          ]);
          const builder = new KernelRenderGraphBuilder<null>();
          const prevTex = builder
            .importTexture(
              'prev',
              { format: 'rgba8unorm', width: size, height: size },
              () => slot.read,
            )
            .unwrap();
          const curTex = builder
            .importTexture(
              'cur',
              { format: 'rgba8unorm', width: size, height: size },
              () => slot.write,
            )
            .unwrap();
          let bs = 0;
          builder
            .addRasterPass('accum', {
              colorAttachments: [{ target: curTex, loadOp: 'clear', clearColor: [0, 0, 0, 1] }],
              reads: [prevTex],
              prepare(_f, res) {
                const u = res.writeUniform(ubo);
                const b = res.beginBindingSet();
                res.bindTexture(b, 0, prevTex);
                b.bindSampler(1, smp);
                b.bindUniformSlice(2, u.offset, u.length);
                bs = b.finish();
              },
              encode(pass) {
                pass.drawFullscreen(shader, bs as never, 0, 0);
              },
            })
            .unwrap();
          builder.addReadbackPass('rb', { source: curTex, ticketId: ticket }).unwrap();
          const graph = builder.compile({ surfaceSize: { width: size, height: size } }).unwrap();
          graph.execute(h.kernel, null).unwrap();
          renderer.historyPool.advanceFrame();
          const pixels = (await h.kernel.readbackTicket(ticket)).unwrap().pixels;
          return { slot, pixels };
        };

        // Frame 1: cold start (historyValid=false) -> pure red
        const f1 = await runFrame(32, [1, 0, 0, 1], 911);
        expect(f1.slot.historyValid).toBe(false);
        expect(f1.slot.generation).toBe(1);
        const px1 = sampleRgba(f1.pixels, 32, 16, 16);
        expect(px1[0]).toBeGreaterThan(220);
        expect(px1[2]).toBeLessThan(20);

        // Frame 2: valid history (read=red) blended 50/50 with blue -> purple!
        const f2 = await runFrame(32, [0, 0, 1, 1], 912);
        expect(f2.slot.historyValid).toBe(true);
        expect(f2.slot.generation).toBe(1);
        const px2 = sampleRgba(f2.pixels, 32, 16, 16);
        expect(px2[0]).toBeGreaterThan(95);
        expect(px2[2]).toBeGreaterThan(95);

        // Frame 3: resize to 16x16 -> reallocates & invalidates (historyValid=false) -> pure green!
        const f3 = await runFrame(16, [0, 1, 0, 1], 913);
        expect(f3.slot.historyValid).toBe(false);
        expect(f3.slot.generation).toBe(2);
        const px3 = sampleRgba(f3.pixels, 16, 8, 8);
        expect(px3[1]).toBeGreaterThan(220);
        expect(px3[0]).toBeLessThan(20);

        h.assets.destroyShaderProgram(shader);
        h.assets.destroySampler(smp);
      } finally {
        renderer.dispose();
        h.dispose();
      }
    });

    it('binds custom @group(1) storage buffer via customMaterialLayout and isolates multi-SceneSource partitions + skin ranges', async () => {
      const h = await backend.create();
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      try {
        const size = 64;
        const storageData = new Float32Array([0.0, 1.0, 1.0, 1.0]); // Cyan
        const customBuf = h.assets
          .createBuffer(
            { size: storageData.byteLength, usage: 0x0080 | 0x0008, label: 'contract.custom.buf' },
            new Uint8Array(storageData.buffer),
          )
          .unwrap();
        const customWgsl = buildKernel4BglCustomSurfaceWgsl({
          skinned: false,
          extraVec4Count: 0,
          extraGroup1BindingsWgsl:
            '@group(1) @binding(7) var<storage, read> u_custom_tint: array<vec4<f32>>;',
          fsSurfaceWgsl: `
            let tint = u_custom_tint[0];
            base = tint.rgb;
            emissive = vec3<f32>(0.0);
          `,
          unlit: true,
        });

        const srcA = renderer.createSceneSource('partition-a').unwrap();
        const srcB = renderer.createSceneSource('partition-b').unwrap();

        // Skin range isolation & recycling
        const rangeA = srcA.allocateSkinRange(16);
        const rangeB = srcB.allocateSkinRange(8);
        expect(rangeB).toBeGreaterThanOrEqual(rangeA + 16);

        srcA
          .registerCustomShader('custom-cyan', customWgsl, {
            customMaterialLayout: [
              { binding: 1, visibility: 'fragment', kind: 'texture-2d' },
              { binding: 2, visibility: 'fragment', kind: 'sampler-filtering' },
              { binding: 3, visibility: 'fragment', kind: 'texture-2d' },
              { binding: 4, visibility: 'fragment', kind: 'texture-2d' },
              { binding: 5, visibility: 'fragment', kind: 'texture-2d' },
              { binding: 6, visibility: 'fragment', kind: 'texture-2d' },
              { binding: 7, visibility: 'fragment', kind: 'read-only-storage-buffer' },
            ],
          })
          .unwrap();
        srcA.ensureMesh({ key: 'q', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
        srcA
          .ensureMaterial({
            key: 'cyan',
            baseColor: [1, 1, 1, 1],
            unlit: true,
            customShaderKey: 'custom-cyan',
            extraParams: new Float32Array(4),
            customBindings: [{ binding: 7, kind: 'buffer', bufferId: customBuf }],
          })
          .unwrap();

        srcB.ensureMesh({ key: 'q', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
        srcB.ensureMaterial({ key: 'red', baseColor: [1, 0, 0, 1], unlit: true }).unwrap();

        const leftMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1.1, 0, 0, 1]);
        const rightMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1.1, 0, 0, 1]);

        srcA
          .syncIncremental({
            upserts: [{ entityId: 1, meshKey: 'q', materialKey: 'cyan', worldMatrix: leftMat }],
          })
          .unwrap();
        srcB
          .syncIncremental({
            upserts: [{ entityId: 1, meshKey: 'q', materialKey: 'red', worldMatrix: rightMat }],
          })
          .unwrap();

        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const viewProj = new Float32Array(16);
        kernelMat4LookAt([0, 0, 5], [0, 0, 0], [0, 1, 0], view);
        kernelMat4Perspective((55 * Math.PI) / 180, 1, 0.1, 50, proj);
        kernelMat4Multiply(proj, view, viewProj);
        const camera = {
          viewProj,
          position: [0, 0, 5] as const,
          clearColor: [0, 0, 0, 1] as const,
          tonemap: 'none' as const,
          exposure: 1.0,
        };

        renderer
          .renderCompositeFrame({ width: size, height: size, camera, readbackTicketId: 921 })
          .unwrap();
        const img1 = (await renderer.readbackTicket(921)).unwrap();
        const pxLeft1 = sampleRgba(img1.pixels, size, 18, 32);
        const pxRight1 = sampleRgba(img1.pixels, size, 46, 32);
        // Left: custom storage buffer cyan
        expect(pxLeft1[1]).toBeGreaterThan(180);
        expect(pxLeft1[2]).toBeGreaterThan(180);
        expect(pxLeft1[0]).toBeLessThan(40);
        // Right: partition-b red
        expect(pxRight1[0]).toBeGreaterThan(180);
        expect(pxRight1[1]).toBeLessThan(40);

        // Dispose ONLY srcB -> right disappears, left survives, skin range B is recycled!
        srcB.dispose();
        const rangeReused = srcA.allocateSkinRange(8);
        expect(rangeReused).toBe(rangeB);

        renderer
          .renderCompositeFrame({ width: size, height: size, camera, readbackTicketId: 922 })
          .unwrap();
        const img2 = (await renderer.readbackTicket(922)).unwrap();
        const pxLeft2 = sampleRgba(img2.pixels, size, 18, 32);
        const pxRight2 = sampleRgba(img2.pixels, size, 46, 32);
        expect(pxLeft2[1]).toBeGreaterThan(180);
        expect(pxLeft2[2]).toBeGreaterThan(180);
        expect(pxRight2[0] + pxRight2[1] + pxRight2[2]).toBeLessThan(30);

        srcA.dispose();
        h.assets.destroyBuffer(customBuf);
      } finally {
        renderer.dispose();
        h.dispose();
      }
    });
  });
}
