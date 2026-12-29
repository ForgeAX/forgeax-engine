/// <reference types="@webgpu/types" />
import { expect, it } from 'vitest';
import { compileShader } from '../../../../../shader-compiler/src/compile';
import { volumeSettings } from '../material';
import { cloudMediumModule, encodeCloudRendererParameters } from '../renderer-program';

it('executes the cooked volume contract on a 3D texture with fractional LOD', async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Dawn WebGPU adapter required');
  const device = await adapter.requestDevice();
  const parameters = {
    gain: { kind: 'scalar', default: 2, unit: 'unitless' },
    sourceField: {
      kind: 'texture',
      default: '019a50a5-0000-7000-8000-000000000003',
      dimension: '3d',
    },
  } as const;
  const module = cloudMediumModule(
    `
    fn evaluateConservativeDensity(c:VolumeContext,p:VolumeParameters)->vec4f {
      return vec4f(1.0,0.0,0.0,p.gain);
    }
    fn evaluateVolume(c:VolumeContext,p:VolumeParameters,d:vec4f)->VolumeSample {
      let t=textureSampleLevel(sourceField,volumeSampler,vec3f(0.25),0.5);
      return VolumeSample(t.rgb*d.w,vec3f(2.0),vec3f(-1.0),-0.5);
    }`,
    parameters,
    volumeSettings({ conservative: true }),
    {},
  );
  const compiled = await compileShader(module);
  if (!compiled.ok) throw compiled.error;
  const texture = device.createTexture({
    size: [2, 2, 2],
    dimension: '3d',
    format: 'rgba8unorm',
    mipLevelCount: 2,
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const uniform = device.createBuffer({
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const output = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const read = device.createBuffer({
    size: 32,
    usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
  });
  try {
    device.queue.writeTexture(
      { texture },
      new Uint8Array(32),
      { bytesPerRow: 8, rowsPerImage: 2 },
      [2, 2, 2],
    );
    device.queue.writeTexture(
      { texture, mipLevel: 1 },
      new Uint8Array([255, 128, 64, 255]),
      {},
      [1, 1, 1],
    );
    device.queue.writeBuffer(
      uniform,
      0,
      new Uint8Array(encodeCloudRendererParameters(parameters, { gain: 2 })),
    );
    const code =
      compiled.value.wgsl +
      `
      @group(0) @binding(0) var<storage,read_write> output:array<vec4f,2>;
      @compute @workgroup_size(1) fn main() {
        let ctx=VolumeContext();
        let sample=volumeSample(ctx, volumeConservativeDensity(ctx));
        output[0]=vec4f(sample.extinctionPerMeter,sample.materialAO);
        output[1]=vec4f(sample.albedo,sample.emissivePerMeter.x);
      }`;
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: {
        module: device.createShaderModule({ code }),
        entryPoint: 'main',
      },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: output } },
        { binding: 32, resource: { buffer: uniform } },
        { binding: 33, resource: texture.createView() },
        {
          binding: 34,
          resource: device.createSampler({
            minFilter: 'linear',
            magFilter: 'linear',
            mipmapFilter: 'linear',
          }),
        },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(1);
    pass.end();
    encoder.copyBufferToBuffer(output, 0, read, 0, 32);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const values = new Float32Array(read.getMappedRange().slice(0));
    read.unmap();
    expect(values[0]).toBeCloseTo(1, 2);
    expect(values[1]).toBeCloseTo(128 / 255, 2);
    expect(values[2]).toBeCloseTo(64 / 255, 2);
    expect([...values.slice(3)]).toEqual([0, 1, 1, 1, 0]);
  } finally {
    texture.destroy();
    uniform.destroy();
    output.destroy();
    read.destroy();
    device.destroy();
  }
});
