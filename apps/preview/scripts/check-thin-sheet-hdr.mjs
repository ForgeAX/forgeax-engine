import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Exercise the production thin-sheet functions used on the cabinet with known linear light
// and destination values. The fixture replaces engine inputs, not the sheet math.
export async function checkThinSheetHdr(browser, endpoint) {
  const shader = await readFile(
    new URL('../../../packages/shader/src/thin-translucent.wgsl', import.meta.url),
    'utf8',
  );
  const cases = [
    { name: 'two interfaces', tint: [0.25, 0.5, 1], coverage: 1, opacity: 0, nv: 1 },
    { name: 'half coverage', tint: [0.25, 0.5, 1], coverage: 0.5, opacity: 0, nv: 1 },
    { name: 'uncovered', tint: [0, 0, 0], coverage: 0, opacity: 0, nv: 0.2 },
    { name: 'opaque coating', tint: [0.1, 0.5, 1], coverage: 1, opacity: 1, nv: 1 },
    {
      name: 'black and clear channels at grazing',
      tint: [0, 0.65, 1],
      coverage: 1,
      opacity: 0,
      nv: 0,
    },
    { name: 'angled half coating', tint: [0.1, 0.6, 0.9], coverage: 0.75, opacity: 0.5, nv: 0.5 },
  ];
  const foggy = { ...cases[0], name: 'fog at half coverage', coverage: 0.5, fogT: 0.6, fogLight: 0.12 };
  const groups = [...cases.map((sample) => [sample]), [foggy], [cases[0], cases[5]], [cases[5], cases[0]]];
  const page = await browser.newPage();
  try {
    await page.goto(new URL('/@vite/client', endpoint).href);
    const actual = await page.evaluate(
      async ({ shader, groups }) => {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) throw Error('WebGPU adapter unavailable');
        const device = await adapter.requestDevice();
        try {
          device.pushErrorScope('validation');
          const source = `
struct Params { paneTint: vec3f, paneCoverage: f32, coatingOpacity: f32, addReflection: f32, ior: f32, nv: f32, fogT: f32, fogLight: f32 }
@group(0) @binding(0) var<uniform> material: Params;
${shader
  .split('\n')
  .filter((line) => !line.startsWith('#'))
  .join('\n')}
@vertex fn vs(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
  let xy = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(xy * 2.0 - 1.0, 0, 1);
}
@fragment fn fs() -> @location(0) vec4f {
  if material.addReflection > 0.5 {
    return vec4f(thinSheetRadianceBlend(thinSheetRadiance(vec3f(0.3), vec3f(0.625), material.coatingOpacity), material.paneCoverage, vec3f(material.fogT), vec3f(material.fogLight)), 1.0);
  }
  let transmission = thinSheetTransmission(material.paneTint, material.coatingOpacity, material.nv, material.ior);
  return vec4f(thinSheetFilterBlend(transmission, material.paneCoverage, vec3f(material.fogT)), 1.0);
}`;
          const module = device.createShaderModule({ code: source });
          const stages = await Promise.all(
            [false, true].map((add) =>
              device.createRenderPipelineAsync({
                layout: 'auto',
                vertex: { module, entryPoint: 'vs' },
                fragment: {
                  module,
                  entryPoint: 'fs',
                  targets: [
                    {
                      format: 'rgba16float',
                      blend: {
                        color: { srcFactor: add ? 'one' : 'zero', dstFactor: add ? 'one' : 'src' },
                        alpha: { srcFactor: 'zero', dstFactor: 'one' },
                      },
                    },
                  ],
                },
                primitive: { topology: 'triangle-list' },
              }),
            ),
          );
          const output = [];
          for (const group of groups) {
            const target = device.createTexture({
              size: [1, 1],
              format: 'rgba16float',
              usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
            });
            const read = device.createBuffer({
              size: 256,
              usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
            });
            const encoder = device.createCommandEncoder();
            const pass = encoder.beginRenderPass({
              colorAttachments: [
                {
                  view: target.createView(),
                  loadOp: 'clear',
                  storeOp: 'store',
                  clearValue: [1.5, 0.75, 0.25, 0.625],
                },
              ],
            });
            const uniforms = [];
            for (const sample of group) {
            for (const [i, pipeline] of stages.entries()) {
              const u = device.createBuffer({
                size: 48,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
              });
              uniforms.push(u);
              device.queue.writeBuffer(
                u,
                0,
                new Float32Array([
                  ...sample.tint,
                  sample.coverage,
                  sample.opacity,
                  i,
                  1.5,
                  sample.nv,
                  sample.fogT ?? 1,
                  sample.fogLight ?? 0,
                ]),
              );
              pass.setPipeline(pipeline);
              pass.setBindGroup(
                0,
                device.createBindGroup({
                  layout: pipeline.getBindGroupLayout(0),
                  entries: [{ binding: 0, resource: { buffer: u } }],
                }),
              );
              pass.draw(3);
            }
            }
            pass.end();
            encoder.copyTextureToBuffer(
              { texture: target },
              { buffer: read, bytesPerRow: 256 },
              [1, 1],
            );
            device.queue.submit([encoder.finish()]);
            await read.mapAsync(GPUMapMode.READ);
            output.push(Array.from(new Float16Array(read.getMappedRange(), 0, 4)));
            read.unmap();
            read.destroy();
            target.destroy();
            for (const u of uniforms) u.destroy();
          }
          const error = await device.popErrorScope();
          if (error) throw Error(error.message);
          return output;
        } finally {
          device.destroy();
        }
      },
      { shader, groups },
    );
    for (const [i, group] of groups.entries()) {
      let expected = [1.5, 0.75, 0.25];
      for (const s of group) {
        const v = Math.min(1, Math.abs(s.nv) + 1e-5);
        const f = 0.04 + 0.96 * (1 - v) ** 5;
        const fog = s.fogT ?? 1;
        expected = s.tint.map((t, channel) => {
          const filter = (1 - s.opacity) * (1 - f) ** 2 * t ** (1 / v);
          const radiance = (0.3 + s.opacity * 0.625) * fog + (s.fogLight ?? 0);
          return s.coverage * radiance + expected[channel] * (1 - s.coverage + s.coverage * fog * filter);
        });
      }
      expected.push(0.625);
      assert.ok(
        expected.every((value, c) => Math.abs(actual[i][c] - value) < 0.002),
        JSON.stringify({ case: group.map((s) => s.name), expected, actual: actual[i] }),
      );
    }
    console.log(groups.length, 'RGBA16F thin-sheet readbacks passed', actual);
  } finally {
    await page.close();
  }
}
