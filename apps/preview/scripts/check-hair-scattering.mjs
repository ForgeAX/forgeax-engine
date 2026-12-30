import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// CPU reference for the three conventional Marschner hair scattering paths (R, TT, TRT) with legacy absorption.
function reference([v, l, roughness, backlit, pigment]) {
  const cos = Math.cos,
    sin = Math.sin,
    sqrt = Math.sqrt,
    pow = Math.pow;
  const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
  const cd = Math.max(0.0001, cos((Math.asin(v[1]) - Math.asin(l[1])) / 2));
  const phi = (l[0] * v[0] + l[2] * v[2]) / sqrt((1 - v[1] ** 2) * (1 - l[1] ** 2) + 0.0001);
  const ch = sqrt(0.5 + 0.5 * phi),
    vl = dot(v, l),
    theta = v[1] + l[1];
  const width = Math.max(1 / 255, Math.min(1, roughness)) ** 2;
  const gaussian = (w, angle) =>
    Math.exp(-0.5 * (angle / Math.max(1e-7, w)) ** 2) / (sqrt(2 * Math.PI) * Math.max(w, 0.01));
  const fresnel = (x) => {
    const f = (0.55 / 2.55) ** 2;
    return f + (1 - f) * pow(1 - x, 5);
  };
  const shift = 2 * sin(-0.07) * (cos(-0.07) * ch * sqrt(1 - v[1] ** 2) + sin(-0.07) * v[1]);
  const r =
    ((gaussian(width * Math.SQRT2 * ch, theta - shift) * ch) / 4) *
    fresnel(sqrt(0.5 + 0.5 * vl)) *
    (1 + (backlit - 1) * Math.max(0, -vl));
  const invEta = 1 / (1.19 / cd + 0.36 * cd),
    h = ch * (1 + invEta * (0.6 - 0.8 * phi));
  const tt =
    gaussian(width / 2, theta - 0.035) *
    (1 - fresnel(cd * sqrt(Math.max(0, 1 - h * h)))) ** 2 *
    Math.exp(-3.65 * phi - 3.98) *
    backlit;
  const f = fresnel(cd / 2);
  const trt = gaussian(2 * width, theta - 0.14) * (1 - f) ** 2 * f * Math.exp(17 * phi - 16.78);
  return [
    [r, r, r],
    pigment.map((c) => tt * c ** ((0.5 * sqrt(1 - (h * invEta) ** 2)) / cd)),
    pigment.map((c) => trt * c ** (0.8 / cd)),
  ];
}

export async function checkHairScattering(browser, endpoint) {
  const source = await readFile(
    new URL('../../../packages/shader/src/brdf.wgsl', import.meta.url),
    'utf8',
  );
  const kernel = source.slice(
    source.indexOf('struct HairFiber'),
    source.indexOf('fn hairDirectLobes'),
  );
  const unit = (x, y, z) => [x, y, z].map((a) => a / Math.hypot(x, y, z));
  const brown = [0.17, 0.058, 0.023],
    v = unit(0, 0.04, 1),
    back = unit(0.14, -0.02, -1);
  const cases = [
    [v, unit(0.18, -0.18, 1), 0.32, 1, brown],
    [v, back, 0.32, 1, brown],
    [v, back, 0.32, 0, brown],
    [v, unit(0.1, 0.12, 1), 0.3, 1, brown],
    [[0, 1, 0], [0, -1, 0], 0, 1, [0, 0, 0]],
    [[0, 0, 1], [0, 0, -1], 1, 1, [1, 0.9, 0.7]],
  ];
  const page = await browser.newPage();
  try {
    const url = new URL('/__hair_reference', endpoint).href;
    await page.route(url, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>Hair reference</title>',
      }),
    );
    await page.goto(url);
    const rows = await page.evaluate(
      async ({ kernel, cases }) => {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) throw Error('WebGPU adapter unavailable');
        const device = await adapter.requestDevice();
        try {
          device.pushErrorScope('validation');
          const rows = cases.map(
            ([v, l, r, b, c]) => `Input(vec4f(${v},${r}),vec4f(${l},${b}),vec4f(${c},1))`,
          );
          const module = device.createShaderModule({
            code: `${kernel}
struct Input { v:vec4f,l:vec4f,c:vec4f }
@group(0) @binding(0) var outputTexture:texture_storage_2d<rgba16float,write>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u){
 let inputs=array<Input,${rows.length}>(${rows.join(',')}); let p=inputs[id.x];
 let s=hairScattering(HairFiber(vec3f(0,1,0),p.c.rgb,p.v.w,p.l.w),p.v.xyz,p.l.xyz);
 textureStore(outputTexture,vec2u(id.x,0),vec4f(s.reflection,1));textureStore(outputTexture,vec2u(id.x,1),vec4f(s.transmission,1));
 textureStore(outputTexture,vec2u(id.x,2),vec4f(s.internalReflection,1));}`,
          });
          const diagnostics = (await module.getCompilationInfo()).messages.filter(
            (m) => m.type === 'error',
          );
          if (diagnostics.length) throw Error(diagnostics.map((m) => m.message).join('\n'));
          const pipeline = await device.createComputePipelineAsync({
            layout: 'auto',
            compute: { module, entryPoint: 'main' },
          });
          const texture = device.createTexture({
            size: [cases.length, 3],
            format: 'rgba16float',
            usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
          });
          const buffer = device.createBuffer({
            size: 3 * 256,
            usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
          });
          const e = device.createCommandEncoder();
          const p = e.beginComputePass();
          p.setPipeline(pipeline);
          p.setBindGroup(
            0,
            device.createBindGroup({
              layout: pipeline.getBindGroupLayout(0),
              entries: [{ binding: 0, resource: texture.createView() }],
            }),
          );
          p.dispatchWorkgroups(cases.length);
          p.end();
          e.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: 256 }, [cases.length, 3]);
          device.queue.submit([e.finish()]);
          await buffer.mapAsync(GPUMapMode.READ);
          const a = new Float16Array(buffer.getMappedRange());
          const result = cases.map((_, i) =>
            [0, 1, 2].map((j) => Array.from(a.slice(j * 128 + i * 4, j * 128 + i * 4 + 3))),
          );
          buffer.unmap();
          const error = await device.popErrorScope();
          if (error) throw Error(error.message);
          return result;
        } finally {
          device.destroy();
        }
      },
      { kernel, cases },
    );
    for (const [i, test] of cases.entries())
      for (const [j, rgb] of reference(test).entries())
        for (const [k, val] of rgb.entries())
          assert.ok(
            Math.abs(rows[i][j][k] - val) <= Math.max(0.002, 0.01 * Math.abs(val)),
            JSON.stringify({ i, j, k, val, actual: rows[i][j][k] }),
          );
    assert.ok(rows[1][1][0] > 0.1 && rows[2][1][0] === 0 && rows[3][2][0] > rows[3][2][2]);
    return rows;
  } finally {
    await page.close();
  }
}
