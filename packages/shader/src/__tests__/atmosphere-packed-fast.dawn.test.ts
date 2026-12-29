import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { evaluateF32 } from './evaluate-f32.js';

it.each([
  4, 16,
])('matches RGB trilinear transport at slab edges with %i packed fast layers', async (depth) => {
  const source = readFileSync(new URL('../atmosphere-sampling.wgsl', import.meta.url), 'utf8');
  const helpers = source.slice(
    source.indexOf('fn atmosphere_packed_aerial_load('),
    source.indexOf('fn atmosphere_fast_packed_aerial_sample('),
  );
  expect(helpers).toContain('fn atmosphere_fast_packed_sample(');
  const compose = readFileSync(new URL('../atmosphere-compose.wgsl', import.meta.url), 'utf8');
  const sample = compose.slice(
    compose.indexOf('fn atmosphere_fast_atlas_sample('),
    compose.indexOf('fn atmosphere_packed_fast_air('),
  );
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('Packed aerial sampling requires a Dawn adapter');
  const device = await adapter.requestDevice();
  try {
    device.pushErrorScope('validation');
    // The volume occupies the final depth rows, after unrelated cluster records.
    const width = 1024,
      height = 7 + depth;
    const lut = device.createTexture({
      size: [width, height],
      format: 'rgba32uint',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const data = new Uint32Array(width * height * 4);
    for (let i = 0; i < data.length; i++) {
      const value = (i * 431 + (i % 7) * 59) % 2048;
      data[i] = (0x3000 + value) | ((0x3700 + ((value * 17) % 1024)) << 16);
    }
    device.queue.writeTexture({ texture: lut }, data, { bytesPerRow: width * 16 }, [width, height]);
    // Use the identical binary16 samples, without the unrelated cluster rows.
    const atlas = device.createTexture({
      size: [32, 32 * depth],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const planes = new Uint32Array(32 * 32 * depth * 2);
    for (let i = 0; i < planes.length / 2; i++) {
      const texel = (7 * width + i) * 4;
      planes.set(data.subarray(texel, texel + 2), i * 2);
    }
    device.queue.writeTexture({ texture: atlas }, planes, { bytesPerRow: 32 * 8 }, [
      32,
      32 * depth,
    ]);
    const axis = [-0.07, 0, 0.5 / 32, 0.214, 0.5, 0.918, 31.5 / 32, 1, 1.06];
    const uvw = axis.flatMap((x) =>
      axis.flatMap((y) =>
        [
          0,
          0.092,
          0.37,
          0.75,
          1,
          ...Array.from({ length: depth }, (_, i) => (i + 0.5) / depth),
        ].map((z) => [x, y, z, 0]),
      ),
    );
    const points = device.createBuffer({
      size: uvw.length * 16,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(points, 0, new Float32Array(uvw.flat()));
    const output = device.createBuffer({
      size: points.size * 2,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    });
    const readback = device.createBuffer({
      size: output.size,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    const module = device.createShaderModule({
      code: `
     struct AtmosphereTransport { luminance:vec3<f32>, transmittance:vec3<f32> }
     ${helpers}
     ${sample}
     @group(0) @binding(3) var atlas:texture_2d<f32>;
     @group(0) @binding(4) var filtering:sampler;
     @group(0) @binding(0) var table:texture_2d<u32>;
     @group(0) @binding(1) var<storage,read> points:array<vec4<f32>>;
     @group(0) @binding(2) var<storage,read_write> delta:array<vec4<f32>>;
     @compute @workgroup_size(64) fn check(@builtin(global_invocation_id) id:vec3<u32>) {
       if id.x>=arrayLength(&points) {return;}
       let p=points[id.x].xyz;
       let rgb=atmosphere_packed_aerial_sample(table,p,${depth}u);
       let reference=vec4<f32>(rgb.luminance,rgb.transmittance.r);
       delta[id.x]=abs(atmosphere_fast_packed_sample(table,p,${depth}u)-reference);
       delta[id.x+arrayLength(&points)]=abs(atmosphere_fast_atlas_sample(atlas,filtering,p,${depth}.0)-reference);
     }
   `,
    });
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'check' },
    });
    const group = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: lut.createView() },
        { binding: 1, resource: { buffer: points } },
        { binding: 2, resource: { buffer: output } },
        { binding: 3, resource: atlas.createView() },
        {
          binding: 4,
          resource: device.createSampler({ minFilter: 'linear', magFilter: 'linear' }),
        },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(uvw.length / 64));
    pass.end();
    encoder.copyBufferToBuffer(output, 0, readback, 0, output.size);
    device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);
    expect(await device.popErrorScope()).toBeNull();
    const errors = new Float32Array(readback.getMappedRange());
    expect(Math.max(...errors.subarray(0, uvw.length * 4))).toBeLessThanOrEqual(1e-6);
    // The filtered path permits sub-texel weight quantization, but no slab bleeding.
    expect(Math.max(...errors.subarray(uvw.length * 4))).toBeLessThanOrEqual(1 / 1024);
    readback.unmap();
  } finally {
    device.destroy();
  }
});

it('skips the identity prefix at the physical start on perspective and orthographic rays', async () => {
  const sampling = readFileSync(new URL('../atmosphere-sampling.wgsl', import.meta.url), 'utf8');
  const coordinates = readFileSync(
    new URL('../atmosphere-coordinates.wgsl', import.meta.url),
    'utf8',
  );
  const optics = readFileSync(new URL('../atmosphere-optics.wgsl', import.meta.url), 'utf8');
  // Both the 3D and packed receivers must test the same distance before using
  // any coordinates, including after future changes to their LUT layout.
  expect(
    sampling.match(
      /let point=atmosphere_aerial_coordinate\([^\n]+\n\s*if point.distance<=v.atmosphere.geometry.z \{return AtmosphereTransport\(vec3<f32>\(0.0\),vec3<f32>\(1.0\)\);/g,
    ),
  ).toHaveLength(2);
  const data = await evaluateF32(
    6,
    `
struct AtmosphereMedium { originRadius:vec4f, geometry:vec4f };
struct View {
  worldViewProj:mat4x4f, inverseViewProj:mat4x4f, cameraPos:vec3f,
  temporalProjection:vec4f, atmosphere:AtmosphereMedium, atmosphereControl:vec4f
};
${optics.slice(optics.indexOf('fn atmosphere_position('), optics.indexOf('fn atmosphere_height('))}
${coordinates.slice(coordinates.indexOf('struct AtmosphereRay'), coordinates.indexOf('fn atmosphere_sky_basis('))}
${sampling.slice(sampling.indexOf('struct AtmosphereAerialCoordinate'), sampling.indexOf('fn atmosphere_aerial_finish('))}
@group(0) @binding(0) var<storage,read_write> result:array<f32>;
@compute @workgroup_size(1) fn check(@builtin(global_invocation_id) id:vec3u) {
  var v:View;
  v.worldViewProj=mat4x4f(vec4f(1,0,0,0),vec4f(0,1,0,0),vec4f(0,0,1,0),vec4f(0,0,0,1));
  v.inverseViewProj=v.worldViewProj;
  v.cameraPos=vec3f(0,0,10);
  v.temporalProjection=vec4f(1,0,select(0.0,1.0,id.x>=3u),0);
  v.atmosphere.originRadius.w=6360.0;
  v.atmosphere.geometry=vec4f(60.0,0.0,100.0*0.001,1.0);
  v.atmosphereControl.z=96.0;
  let z=select(10.0,2.0,id.x>=3u)-(99.0+f32(id.x%3u));
  let p=atmosphere_aerial_coordinate(v,vec3f(0,0,z),vec3f(32));
  result[id.x]=p.distance+select(0.0,1.0,p.origin.y>0.0);
}`,
  );
  for (const [i, value] of data.entries()) {
    expect(value).toBeCloseTo((99 + (i % 3)) * 0.001 + (i % 3 === 2 ? 1 : 0), 6);
  }
});

it('keeps the sky LUT and cube on the same fixed axis when capturing from an orthographic view', async () => {
  const source = (name: string) =>
    readFileSync(new URL(`../atmosphere-${name}.wgsl`, import.meta.url), 'utf8');
  const coordinates = source('coordinates');
  const forward = (name: string) => {
    const expression = /let forward\s*=\s*([^;]+);/.exec(source(name))?.[1];
    if (!expression) throw new Error(`Missing sky forward in ${name}`);
    return expression;
  };
  // The capture retains the camera's orthographic matrix but does not use
  // orthographic screen rays. Its capture bit lives in sampling.z.
  const result = await evaluateF32(
    9,
    `
${coordinates.slice(coordinates.indexOf('fn atmosphere_sky_forward('), coordinates.indexOf('fn atmosphere_sky_basis('))}
struct View { worldViewProj: mat4x4f, inverseViewProj: mat4x4f, temporalProjection: vec4f }
struct Scene { sampling: vec4f }
@group(0) @binding(0) var<storage,read_write> result: array<f32>;
@compute @workgroup_size(1) fn check(@builtin(global_invocation_id) id: vec3u) {
  var v: View;
  v.worldViewProj = mat4x4f(vec4f(1,0,0,0), vec4f(0,1,0,0), vec4f(0,0,1,0), vec4f(0,0,0,1));
  v.inverseViewProj = v.worldViewProj;
  let capture = id.x < 6u;
  v.temporalProjection.z = select(1.0, 0.0, capture);
  let view = v;
  var scene: Scene;
  scene.sampling.z = select(0.0, 1.0, capture);
  let lut = ${forward('table-kernels')};
  let cube = ${forward('cubemap')};
  result[id.x] = select(lut, cube, id.x < 3u)[id.x % 3u];
}`,
  );
  // Normalize IEEE-754 -0.0 emitted by Lavapipe's select path while keeping exact 0/1 checks.
  expect(result.slice(0, 6).map((value) => value + 0)).toEqual([1, 0, 0, 1, 0, 0]);
  expect(result[6]).toBeCloseTo(0);
  expect(result[7]).toBeCloseTo(0);
  expect(result[8]).toBe(-1);
});
