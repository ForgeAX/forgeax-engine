import { CheckList, defineFeature } from '../../lab/feature';
import { readBack, shader, webgpuDevice } from './support/gpu';

const CODE = `
@group(0) @binding(0) var<storage, read_write> values: array<u32>;
@compute @workgroup_size(4)
fn cs_main(@builtin(global_invocation_id) id: vec3<u32>) {
  values[id.x] = id.x * id.x + 1u;
}`;

export default defineFeature({
  title: 'Compute pass',
  catalog: 'Compute pass',
  kind: 'probe',
  summary:
    'A compute pipeline with a storage-buffer bind group is dispatched on WebGPU and its output is read back from the GPU.',
  expect:
    'All checks pass: caps.compute is true on the lab renderer, and dispatching 2 workgroups of 4 writes i*i+1 for i in 0..7, confirmed by GPU readback.',
  setup({ app }) {
    return {
      async checks() {
        const checks = new CheckList();
        checks.equal(
          'lab renderer caps.compute',
          app.renderer.inspect().capabilities.compute,
          true,
        );
        const gpu = await webgpuDevice(checks);
        if (gpu === undefined) return checks.items;
        const { device } = gpu;
        try {
          const module = await shader(checks, device, CODE);
          if (module === undefined) return checks.items;
          const layout = device.createBindGroupLayout({
            entries: [
              { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
            ],
          });
          const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
          const pipeline = device.createComputePipeline({
            layout: pipelineLayout,
            compute: { module, entryPoint: 'cs_main' },
          });
          const values = device.createBuffer({
            size: 32,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
          });
          const readback = device.createBuffer({
            size: 32,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          const bindings = device.createBindGroup({
            layout,
            entries: [{ binding: 0, resource: { buffer: values } }],
          });
          const encoder = device.createCommandEncoder({ label: 'lab-compute' });
          const pass = encoder.beginComputePass({ label: 'lab-compute-pass' });
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, bindings);
          pass.dispatchWorkgroups(2);
          pass.end();
          encoder.copyBufferToBuffer(values, 0, readback, 0, 32);
          device.queue.submit([encoder.finish()]);
          const bytes = await readBack(device, readback, 32);
          checks.equal(
            'dispatch output',
            typeof bytes === 'string' ? bytes : Array.from(new Uint32Array(bytes)),
            [1, 2, 5, 10, 17, 26, 37, 50],
          );
          values.destroy();
          readback.destroy();
        } finally {
          device.destroy();
        }
        return checks.items;
      },
    };
  },
});
