import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  type FrameModel,
  type GpuReplayBackend,
  requestReplayBackend,
} from '@forgeax/engine/rhi-debug';

export type Tape = Extract<ReturnType<typeof decodeTape>, { ok: true }>['value'];

export const TAPE_COLOR = [255, 51, 0, 255] as const;

export interface RecordedFrame {
  readonly tape: Tape;
  readonly bytes: Uint8Array;
  readonly model: FrameModel;
}

const SHADER = `
@group(0) @binding(0) var<uniform> tint: vec4f;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  return vec4f(p[i], 0, 1);
}
@fragment fn fs() -> @location(0) vec4f { return tint; }`;

async function requestDevice(): Promise<GPUDevice> {
  const adapter = await navigator.gpu.requestAdapter();
  if (adapter === null) throw new Error('no WebGPU adapter');
  return adapter.requestDevice();
}

/** Draws one solid frame with plain WebGPU calls on a recorded device and returns its tape. */
export async function recordSolidFrame(): Promise<RecordedFrame> {
  const device = await requestDevice();
  const recorder = (await attachGpuDeviceRecorder(device)).unwrap();
  const tint = device.createBuffer({ size: 16, usage: 0x48 });
  device.queue.writeBuffer(tint, 0, new Float32Array(TAPE_COLOR.map((c) => c / 255)));
  const layout = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: 2, buffer: { type: 'uniform' } }],
  });
  const group = device.createBindGroup({
    layout,
    entries: [{ binding: 0, resource: { buffer: tint, size: 16 } }],
  });
  const shader = device.createShaderModule({ code: SHADER });
  const texture = device.createTexture({
    size: { width: 4, height: 4 },
    format: 'rgba8unorm',
    usage: 0x11,
  });
  const view = texture.createView();
  const pipeline = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: { module: shader, entryPoint: 'vs', buffers: [] },
    fragment: { module: shader, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
  });
  try {
    await device.queue.onSubmittedWorkDone();
    const captured = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        { view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
    await device.queue.onSubmittedWorkDone();
    (await recorder.frameBoundary()).unwrap();
    const bytes = (await captured).unwrap().bytes;
    const tape = decodeTape(bytes).unwrap();
    return { tape, bytes, model: buildFrameModel(tape) };
  } finally {
    tint.destroy();
    texture.destroy();
    (await recorder.dispose()).unwrap();
    device.destroy();
  }
}

/** A fresh device able to replay `tape`; the caller disposes it. */
export async function freshReplayBackend(tape: Tape): Promise<GpuReplayBackend> {
  return (await requestReplayBackend(tape, navigator.gpu)).unwrap();
}

export function firstPixel(bytes: Uint8Array): readonly number[] {
  return [...bytes.subarray(0, 4)];
}
