import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { mat3, mat4, quat, vec3 } from '@forgeax/engine-math';
import { expect, it } from 'vitest';

// Mirrors `struct Mesh` in `packages/shader/src/common.wgsl`:
//   storage=true  (STORAGE_BUFFER_AVAILABLE == true):  208 bytes per row
//   storage=false (STORAGE_BUFFER_AVAILABLE == false): 128 bytes per row
const MESH_STORAGE_ROW_BYTES = 208;
const MESH_UNIFORM_ROW_BYTES = 128;
const MESH_ARRAY_COUNT = 128;

function packMeshRow(
  storage: boolean,
  row: {
    readonly world: Float32Array;
    readonly previous: Float32Array;
    readonly lightingChannels: number;
    readonly reactive: boolean;
    readonly motionValid: boolean;
    readonly parameters: readonly number[];
  },
): Uint8Array {
  const bytes = new Uint8Array(storage ? MESH_STORAGE_ROW_BYTES : MESH_UNIFORM_ROW_BYTES);
  const f32 = new Float32Array(bytes.buffer);
  const u32 = new Uint32Array(bytes.buffer);
  f32.set(row.world, 0);
  if (storage) {
    f32.set(row.previous, 16);
    f32[32] = row.reactive ? 1 : 0;
    f32[33] = row.motionValid ? 1 : 0;
    f32[34] = 0;
    f32[35] = 0;
    u32[38] = row.lightingChannels >>> 0;
    for (let i = 0; i < 4; i++) f32[44 + i] = row.parameters[i] ?? 0;
    for (let i = 0; i < 4; i++) f32[48 + i] = row.parameters[4 + i] ?? 0;
  } else {
    u32[18] = row.lightingChannels >>> 0;
    for (let i = 0; i < 4; i++) f32[24 + i] = row.parameters[i] ?? 0;
    for (let i = 0; i < 4; i++) f32[28 + i] = row.parameters[4 + i] ?? 0;
  }
  return bytes;
}

it.each([
  true,
  false,
])('reads the migrated Mesh layout and derives normals on GPU (storage=%s)', async (storage) => {
  const compiler = await import(
    /* @vite-ignore */ new URL('../../../../shader-compiler/dist/index.mjs', import.meta.url).href
  );
  const compiled = await compiler.compileShader(
    `#define_import_path test::mesh-normal
#import forgeax_view::common::{Mesh, transformNormal}
@group(0) @binding(0) var<${storage ? 'storage, read' : 'uniform'}> rows: array<Mesh, 128>;
@group(0) @binding(1) var<storage, read_write> result: array<vec4<f32>>;
@compute @workgroup_size(1) fn probe() {
  let row = rows[0];
  result[0] = vec4<f32>(normalize(transformNormal(row.worldFromLocal, vec3<f32>(0.3, 0.7, -0.2))), 1.0);
  ${storage ? 'result[1] = row.previousWorldFromLocal[3]; result[2] = row.temporal;' : 'result[1] = row.worldFromLocal[3];'}
  result[3] = vec4<f32>(0.0, 0.0, 0.0, bitcast<f32>(row.surface.z));
  result[4] = row.drawParameters;
  result[5] = row.drawParametersExtra;
}`,
    {
      id: 'test::mesh-normal',
      defines: { STORAGE_BUFFER_AVAILABLE: storage },
      imports: {
        'forgeax_view::common': readFileSync(resolve('packages/shader/src/common.wgsl'), 'utf8'),
      },
    },
  );
  if (!compiled.ok) throw compiled.error;
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('GPU adapter unavailable');
  const device = await adapter.requestDevice();
  device.pushErrorScope('validation');
  const bytes = (storage ? MESH_STORAGE_ROW_BYTES : MESH_UNIFORM_ROW_BYTES) * MESH_ARRAY_COUNT;
  const input = device.createBuffer({
    size: bytes,
    usage: GPUBufferUsage.COPY_DST | (storage ? GPUBufferUsage.STORAGE : GPUBufferUsage.UNIFORM),
  });
  const output = device.createBuffer({
    size: 96,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
  });
  const readback = device.createBuffer({
    size: 96,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const module = device.createShaderModule({ code: compiled.value.wgsl });
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'probe' },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: input, size: bytes } },
        { binding: 1, resource: { buffer: output } },
      ],
    });
    const rotated = mat4.compose(
      mat4.create(),
      vec3.create(3, 4, 5),
      quat.fromEuler(quat.create(), 0.2, 0.6, -0.3, 'XYZ'),
      vec3.create(1.5, 0.5, 2),
    );
    const shear = Float32Array.from([1, 0, 0, 0, 0.4, 2, 0, 0, -0.2, 0.3, -3, 0, 3, 4, 5, 1]);
    const singular = Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 3, 4, 5, 1]);
    const small = Float32Array.from([0.004, 0, 0, 0, 0, 0.005, 0, 0, 0, 0, 0.006, 0, 3, 4, 5, 1]);
    const parameters = [1, 0.25, 0, 0.5, 7, 0.75, 0, 0];
    for (const world of [mat4.create(), rotated, shear, singular, small]) {
      const previous = mat4.create();
      previous[12] = 17;
      previous[13] = -9;
      const packed = packMeshRow(storage, {
        world,
        previous,
        lightingChannels: 0x80000001,
        reactive: true,
        motionValid: false,
        parameters,
      });
      device.queue.writeBuffer(input, 0, packed as Uint8Array<ArrayBuffer>, 0, packed.byteLength);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(1);
      pass.end();
      encoder.copyBufferToBuffer(output, 0, readback, 0, 96);
      device.queue.submit([encoder.finish()]);
      await readback.mapAsync(GPUMapMode.READ);
      const actual = new Float32Array(readback.getMappedRange().slice(0));
      readback.unmap();
      expect(new Uint32Array(actual.buffer)[15]).toBe(0x80000001);
      expect(Array.from(actual.subarray(16))).toEqual(parameters);
      const n = mat3.normalMatrix(mat3.create(), world);
      const expected = [0, 1, 2].map(
        (i) => (n[i] as number) * 0.3 + (n[i + 3] as number) * 0.7 - (n[i + 6] as number) * 0.2,
      );
      const length = Math.hypot(...expected);
      for (let i = 0; i < 3; i++)
        expect(actual[i]).toBeCloseTo((expected[i] as number) / length, 5);
      expect(Array.from(actual.slice(4, 8))).toEqual(
        Array.from((storage ? previous : world).slice(12, 16)),
      );
      if (storage) expect(Array.from(actual.slice(8, 12))).toEqual([1, 0, 0, 0]);
    }
    expect(await device.popErrorScope()).toBeNull();
  } finally {
    input.destroy();
    output.destroy();
    readback.destroy();
    device.destroy();
  }
}, 60_000);
