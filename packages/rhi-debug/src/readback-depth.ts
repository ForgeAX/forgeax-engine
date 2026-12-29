/// <reference types="@webgpu/types" />

import { ok, type Result } from '@forgeax/engine-types';
import { debugFailure, type RhiDebugError } from './errors';
import { unwrapGpuDevice } from './internal/unwrap-gpu-handle';
import { readbackSingleTextureSlice } from './readback';

function readbackFailure(cause: string): Result<never, RhiDebugError> {
  return debugFailure('readback-failed', { stage: 'readback', cause });
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function isDepth32FloatCopySource(
  format: string | undefined,
  usage: number | undefined,
): boolean {
  return format === 'depth32float' && ((usage ?? 0) & 0x01) !== 0;
}

function depthBlitShader(arrayed: boolean, mipLevel: number, arrayLayer: number): string {
  return `
@group(0) @binding(0) var sourceDepth: texture_depth_${arrayed ? '2d_array' : '2d'};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var positions = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 3.0, -1.0),
    vec2<f32>(-1.0,  3.0),
  );
  var output: VertexOutput;
  output.position = vec4<f32>(positions[vertexIndex], 0.0, 1.0);
  return output;
}

@fragment
fn fs_main(@builtin(position) position: vec4<f32>) -> @location(0) vec4<f32> {
  let pixel = vec2<i32>(i32(position.x), i32(position.y));
  return vec4<f32>(textureLoad(sourceDepth, pixel, ${arrayed ? `${arrayLayer}, ` : ''}${mipLevel}), 0.0, 0.0, 1.0);
}
`;
}

async function checkShaderCompilation(module: GPUShaderModule): Promise<string | undefined> {
  if (typeof module.getCompilationInfo !== 'function') return undefined;
  try {
    const info = await module.getCompilationInfo();
    const firstError = info.messages.find((m) => m.type === 'error');
    return firstError?.message;
  } catch {
    return undefined;
  }
}

type CommandScope = <T>(issue: () => T) => T;

async function depthBlitBindings(
  device: GPUDevice,
  source: GPUTexture,
  mipLevel: number,
  arrayLayer: number,
  arrayed: boolean,
  issueCommands: CommandScope,
  isCancelled?: () => boolean,
): Promise<Result<{ pipeline: GPURenderPipeline; bindGroup: GPUBindGroup }, RhiDebugError>> {
  try {
    const sourceView = source.createView({
      dimension: arrayed ? '2d-array' : '2d',
      aspect: 'depth-only',
    });
    const layout = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: 0x2,
          texture: {
            sampleType: 'depth',
            viewDimension: arrayed ? '2d-array' : '2d',
            multisampled: false,
          },
        },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const shader = device.createShaderModule({
      code: depthBlitShader(arrayed, mipLevel, arrayLayer),
      label: 'rhi-debug-depth-readback',
    });
    const compileError = await checkShaderCompilation(shader);
    if (compileError !== undefined) {
      return readbackFailure(`depth readback shader failed: ${compileError}`);
    }
    if (isCancelled?.()) return readbackFailure('depth snapshot was cancelled');
    return issueCommands(() => {
      const pipeline = device.createRenderPipeline({
        layout: pipelineLayout,
        vertex: { module: shader, entryPoint: 'vs_main', buffers: [] },
        fragment: {
          module: shader,
          entryPoint: 'fs_main',
          targets: [{ format: 'r32float' }],
        },
        primitive: { topology: 'triangle-list' },
      });
      const bindGroup = device.createBindGroup({
        layout,
        entries: [{ binding: 0, resource: sourceView }],
      });
      return ok({ pipeline, bindGroup });
    });
  } catch (cause) {
    return readbackFailure(`depth readback setup failed: ${errorMessage(cause)}`);
  }
}

export async function readbackDepthTexture(
  rawDevice: GPUDevice,
  source: GPUTexture,
  width: number,
  height: number,
  mipLevel: number,
  arrayLayer: number,
  arrayed: boolean,
  isCancelled?: () => boolean,
  copySource = false,
  issueCommands: CommandScope = (fn) => fn(),
): Promise<Result<Uint8Array, RhiDebugError>> {
  const device = unwrapGpuDevice(rawDevice);
  let output: GPUTexture | undefined;
  try {
    if (isCancelled?.()) return readbackFailure('depth snapshot was cancelled');
    if (copySource) {
      return await readbackSingleTextureSlice(device, 'depth-source', source, width, height, {
        aspect: 'depth-only',
        bytesPerBlock: 4,
        mipLevel,
        baseArrayLayer: arrayLayer,
        isCancelled,
      });
    }
    const bindings = await depthBlitBindings(
      device,
      source,
      mipLevel,
      arrayLayer,
      arrayed,
      issueCommands,
      isCancelled,
    );
    if (!bindings.ok) return bindings;

    const read = await issueCommands(() => {
      output = device.createTexture({
        size: { width, height, depthOrArrayLayers: 1 },
        format: 'r32float',
        dimension: '2d',
        mipLevelCount: 1,
        sampleCount: 1,
        usage: 0x11,
      });
      const outputView = output.createView({ dimension: '2d' });
      const encoder = device.createCommandEncoder({});
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: outputView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          },
        ],
      });
      pass.setPipeline(bindings.value.pipeline);
      pass.setBindGroup(0, bindings.value.bindGroup);
      pass.draw(3, 1, 0, 0);
      pass.end();
      device.queue.submit([encoder.finish()]);

      return readbackSingleTextureSlice(device, 'depth-output', output, width, height, {
        bytesPerBlock: 4,
        isCancelled,
      });
    });
    if (!read.ok) return read;
    const count = width * height * 4;
    return ok(read.value.byteLength === count ? read.value : read.value.subarray(0, count));
  } catch (cause) {
    return readbackFailure(`depth readback failed: ${errorMessage(cause)}`);
  } finally {
    output?.destroy();
  }
}
