export function surfaceDyadic(raw: number): bigint {
  const exponent = (raw >>> 23) & 255;
  if (exponent === 255) throw new Error('Nonfinite oracle input');
  const mantissa = BigInt(raw & 0x7fffff);
  const magnitude = exponent === 0 ? mantissa : (0x800000n | mantissa) << BigInt(exponent - 1);
  return raw >>> 31 === 0 ? magnitude : -magnitude;
}

export async function runSurfaceBufferWork(
  device: GPUDevice,
  code: string,
  bytes: Uint8Array<ArrayBuffer>,
  entryPoint: string,
  count: number,
  recordBytes: number,
) {
  const input = device.createBuffer({ size: bytes.byteLength, usage: 128 | 8 });
  const output = device.createBuffer({ size: count * recordBytes, usage: 128 | 4 });
  const staging = device.createBuffer({ size: output.size, usage: 1 | 8 });
  try {
    device.queue.writeBuffer(input, 0, bytes);
    const module = device.createShaderModule({ code });
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(count);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, staging, 0, output.size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(1);
    const result = new Uint32Array(staging.getMappedRange().slice(0));
    staging.unmap();
    return result;
  } finally {
    input.destroy();
    output.destroy();
    staging.destroy();
  }
}
