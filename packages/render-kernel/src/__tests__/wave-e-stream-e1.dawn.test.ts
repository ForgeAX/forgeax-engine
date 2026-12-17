import { TANGENT_FRAME32_WGSL } from '@forgeax/engine-shader';
import { describe, expect, it } from 'vitest';
import {
  buildCompactVsOutStructWgsl,
  KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL,
  KernelRenderGraphBuilder,
  packFiveStreamStatic24B,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
} from '../index.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const VB_RAW_BUFFER_FLAG = 0x8000_0000;
const GPU_BUFFER_USAGE_COPY_DST = 0x0008;
const GPU_BUFFER_USAGE_VERTEX = 0x0020;

describe('Wave E Stream E1 Dawn GPU acceptance', { timeout: 120_000 }, () => {
  it('draws a 24B 5-Stream tangentFrame32 mesh with non-contiguous vertexStreamMask=0b101 and trailing instance slot on Dawn GPU', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    try {
      // 6 vertices (quad) with normal = (0, 0, 1), tangent = (1, 0, 0), handedness = -1
      const quad48 = new Float32Array([
        -0.35, -0.7, 0.5, 0, 0, 1, 0.1, 0.2, 1, 0, 0, -1, 0.35, -0.7, 0.5, 0, 0, 1, 0.9, 0.2, 1, 0,
        0, -1, 0.35, 0.7, 0.5, 0, 0, 1, 0.9, 0.8, 1, 0, 0, -1, -0.35, -0.7, 0.5, 0, 0, 1, 0.1, 0.2,
        1, 0, 0, -1, 0.35, 0.7, 0.5, 0, 0, 1, 0.9, 0.8, 1, 0, 0, -1, -0.35, 0.7, 0.5, 0, 0, 1, 0.1,
        0.8, 1, 0, 0, -1,
      ]);
      const packed24 = packFiveStreamStatic24B(quad48, 6);
      const meshId = kernel.assets
        .createMesh(
          {
            vertexLayoutId: VERTEX_LAYOUT_ID_STATIC_PACKED_24,
            vertexCount: 6,
            indexCount: 0,
            vertexStreams: packed24.streams,
          },
          packed24.bytes,
        )
        .unwrap();

      // Instance buffer at slot 2: shifts instance 0 to x=-0.5 (red tint), instance 1 to x=+0.5 (green tint)
      const instFloats = new Float32Array([-0.5, 1.0, 0.0, 0.5, 0.0, 1.0]);
      const instBuf = kernel.assets
        .createBuffer(
          {
            size: instFloats.byteLength,
            usage: GPU_BUFFER_USAGE_VERTEX | GPU_BUFFER_USAGE_COPY_DST,
          },
          new Uint8Array(instFloats.buffer),
        )
        .unwrap();

      const wgsl = /* wgsl */ `
${TANGENT_FRAME32_WGSL}
${KERNEL_REVERSE_Z_LINEAR_DEPTH_WGSL}
${buildCompactVsOutStructWgsl({ includeTangent: true })}

@vertex
fn vs_main(
  @location(0) pos: vec3<f32>,
  @location(14) tf_word: u32,
  @location(8) inst: vec3<f32>,
) -> CompactVsOut {
  let tf = decodeTangentFrame32(tf_word);
  let lin_d = kernel_reverse_z_linear_depth(0.5, 0.25, 0.0, false, 0.0);
  var out: CompactVsOut;
  out.clip = vec4<f32>(pos.x + inst.x, pos.y, 0.5, 1.0);
  out.world_n_fog = vec4<f32>(tf.normal, lin_d);
  out.obj_meta = vec4<u32>(1u, 0u, 0u, 0u);
  out.uv_pair0 = vec4<f32>(inst.y, inst.z, 0.0, 0.0);
  out.world_t = tf.tangent;
  return out;
}

@fragment
fn fs_main(in: CompactVsOut) -> @location(0) vec4<f32> {
  // lin_d for d=0.5, near=0.25, inv_far=0.0 (infinite Reverse-Z) is 0.5; bitangentSign is -1 -> blue=1.0
  let blue = select(0.0, 1.0, in.world_n_fog.z > 0.99 && in.world_t.w < -0.5 && abs(in.world_n_fog.w - 0.5) < 1e-4);
  return vec4<f32>(in.uv_pair0.x, in.uv_pair0.y, blue, 1.0);
}
`;

      const shaderId = kernel.assets
        .registerShaderProgram({
          code: wgsl,
          vertexEntryPoint: 'vs_main',
          fragmentEntryPoint: 'fs_main',
          layoutFamilyId: 0,
          // Non-contiguous mask 0b101 selects Stream 0 (pos) -> slot 0 and Stream 2 (tf32) -> slot 1,
          // skipping Stream 1 (uv0) while preserving slot 2's stepMode: 'instance' layout!
          vertexStreamMask: 0b101,
          vertexBufferLayouts: [
            {
              arrayStride: 12,
              stepMode: 'vertex',
              attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
            },
            {
              arrayStride: 4,
              stepMode: 'vertex',
              attributes: [{ shaderLocation: 14, offset: 0, format: 'uint32' }],
            },
            {
              arrayStride: 12,
              stepMode: 'instance',
              attributes: [{ shaderLocation: 8, offset: 0, format: 'float32x3' }],
            },
          ],
          colorFormats: ['rgba8unorm'],
          label: 'test.wave-e1.split-mask-inst',
        })
        .unwrap();

      const builder = new KernelRenderGraphBuilder();
      const outTex = builder.createTexture('out', { format: 'rgba8unorm' }).unwrap();
      builder
        .addRasterPass('draw-split-mask', {
          colorAttachments: [
            { target: outTex, loadOp: 'clear', storeOp: 'store', clearColor: [0, 0, 0, 1] },
          ],
          encode(pass) {
            pass.setShaderPipeline(shaderId, 0, 1, VERTEX_LAYOUT_ID_STATIC_PACKED_24);
            pass.setVertexBuffer(0, meshId);
            pass.setVertexBuffer((2 | VB_RAW_BUFFER_FLAG) >>> 0, instBuf, 0);
            pass.draw(6, 2, 0, 0);
          },
        })
        .unwrap();
      builder.addReadbackPass('readback', { source: outTex, ticketId: () => 1 }).unwrap();
      const graph = builder.compile({ surfaceSize: { width: 32, height: 32 } }).unwrap();
      graph.execute(kernel, {}).unwrap();
      const { pixels } = (await kernel.readbackTicket(1)).unwrap();

      expect(deviceErrors).toEqual([]);
      const px = (x: number, y: number) => {
        const o = (y * 32 + x) * 4;
        return [pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]];
      };
      // Left instance (x=8, y=16): red=255, green=0, blue=255 (normal=+Z, bitangentSign=-1, infinite Reverse-Z lin_d=0.5)
      expect(px(8, 16)).toEqual([255, 0, 255, 255]);
      // Center gap (x=16, y=16): clear black
      expect(px(16, 16)).toEqual([0, 0, 0, 255]);
      // Right instance (x=24, y=16): red=0, green=255, blue=255
      expect(px(24, 16)).toEqual([0, 255, 255, 255]);
    } finally {
      unsub();
      kernel.dispose();
    }
  });
});
