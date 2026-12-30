import { ShaderRegistry } from '@forgeax/engine-shader';
import { expect, it } from 'vitest';
import { prepareShaderProgramCompiler } from '../../../shader-compiler/src/program-template';
import { buildEngineShaderTemplateManifest } from '../../../vite-plugin-shader/src/index';
import { WGSL_KERNEL_PRESENT_BLIT } from '../kernel/core-pipeline-wgsl.js';
import { bakeFilmicLut, FILMIC_LUT_SIZE } from '../kernel-frame/filmic-lut';
import { STANDARD_OUTPUT_V2_PARAMS_LAYOUT } from '../standard-output';
import { standardOutputProgramWgsl } from '../standard-output-source';
import { TONEMAP_SHADER_MODE } from '../tonemap';

let preparedSource: Promise<string> | undefined;
const compiled = () =>
  (preparedSource ??= (async () => {
    const wire = await buildEngineShaderTemplateManifest();
    const entry = wire.entries.find((row) => row.identifier === 'forgeax::standard-output-v2');
    if (entry === undefined) throw Error('Missing published native output recipe');
    const registry = new ShaderRegistry({
      manifestUrl: undefined,
      programCompiler: (await prepareShaderProgramCompiler()).unwrap(),
    });
    registry.installProgramTemplates(wire.library).unwrap();
    return registry.resolveProgramTemplate(entry.program, entry.selection).unwrap().manifestEntry
      .wgsl;
  })());
function at<T>(values: ArrayLike<T>, index: number): T {
  const value = values[index];
  if (value === undefined) throw Error(`Reference pixel index out of bounds: ${index}`);
  return value;
}
const width = 16;
const height = 8;
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const encode = (value: number) =>
  value <= 0.0031308 ? value * 12.92 : 1.055 * Math.max(0, value) ** (1 / 2.4) - 0.055;
const decode = (value: number) =>
  value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
const byte = (value: number) => Math.round(clamp(value) * 255);
const light = (color: readonly number[]) =>
  at(color, 0) * 0.299 + at(color, 1) * 0.587 + at(color, 2) * 0.114;
const smooth = (low: number, high: number, value: number) => {
  const t = clamp((value - low) / (high - low));
  return t * t * (3 - 2 * t);
};
function params() {
  const values = new Float32Array(STANDARD_OUTPUT_V2_PARAMS_LAYOUT.byteSize / 4);
  values.set([1, 1, 1, TONEMAP_SHADER_MODE.linear]);
  values[4] = 1;
  values[9] = 1;
  values[14] = 1;
  values[25] = 0.5;
  values[26] = 0.5;
  values[33] = 1;
  return values;
}
function image(pixel: (x: number, y: number) => readonly number[]) {
  const bytes = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) bytes.set(pixel(x, y), (y * width + x) * 4);
  return bytes;
}
// Independent normalized clamp-to-edge bilinear sampling, including off-center FXAA taps.
function sample(bytes: Uint8Array, u: number, v: number): number[] {
  const x = u * width - 0.5,
    y = v * height - 0.5,
    ix = Math.floor(x),
    iy = Math.floor(y);
  return [0, 1, 2, 3].map((channel) => {
    let result = 0;
    for (const dy of [0, 1])
      for (const dx of [0, 1]) {
        const sx = Math.max(0, Math.min(width - 1, ix + dx)),
          sy = Math.max(0, Math.min(height - 1, iy + dy));
        result +=
          (at(bytes, (sy * width + sx) * 4 + channel) / 255) *
          (dx ? x - ix : 1 - x + ix) *
          (dy ? y - iy : 1 - y + iy);
      }
    return result;
  });
}
async function fixture() {
  const adapter = await navigator.gpu.requestAdapter();
  if (adapter === null) throw Error('Native output acceptance requires a GPU adapter');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (event) => errors.push(event.error.message));
  const code = await compiled();
  const module = device.createShaderModule({ code });
  expect((await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')).toEqual(
    [],
  );
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
  const owned: (GPUTexture | GPUBuffer)[] = [];
  const texture = (bytes: Uint8Array | Uint16Array, depth = 1, packed = false, divisor = 1) => {
    const size = {
      width: depth === 1 ? width / divisor : depth,
      height: depth === 1 ? height / divisor : depth,
      depthOrArrayLayers: depth,
    };
    const value = device.createTexture({
      size,
      format: packed ? 'rgb10a2unorm' : bytes instanceof Uint16Array ? 'rgba16float' : 'rgba8unorm',
      dimension: depth === 1 ? '2d' : '3d',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    owned.push(value);
    device.queue.writeTexture(
      { texture: value },
      bytes,
      {
        bytesPerRow: size.width * (bytes instanceof Uint16Array ? 8 : 4),
        rowsPerImage: size.height,
      },
      size,
    );
    return value;
  };
  const draw = async (
    entry: string,
    values: Float32Array,
    input: Uint8Array | Uint16Array | GPUTexture,
    options: {
      gradeMode?: (typeof TONEMAP_SHADER_MODE)[keyof typeof TONEMAP_SHADER_MODE];
      format?: 'rgba8unorm' | 'rgba16float';
      exposure?: number;
      bloom?: Uint8Array | Uint16Array;
      lut?: readonly number[];
      filmicLut?: Uint8Array;
      divisor?: 1 | 2;
    } = {},
  ) => {
    const hasBloom = entry.includes('bloom'),
      hasLut = entry.includes('lut'),
      grade = entry.startsWith('fs_grade');
    const inputTexture =
      input instanceof Uint8Array || input instanceof Uint16Array
        ? texture(input, 1, false, options.divisor)
        : input;
    const format = options.format ?? 'rgba8unorm';
    const uniform = device.createBuffer({
      size: 160,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    owned.push(uniform);
    device.queue.writeBuffer(uniform, 0, values);
    const candidate = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    owned.push(candidate);
    device.queue.writeBuffer(candidate, 0, new Float32Array([options.exposure ?? 1, 0, 0, 0]));
    const entries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ];
    const bindings: GPUBindGroupEntry[] = [
      { binding: 0, resource: inputTexture.createView() },
      { binding: 1, resource: sampler },
    ];
    if (entry !== 'fragment') {
      entries.push({
        binding: 2,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform', minBindingSize: 160 },
      });
      bindings.push({ binding: 2, resource: { buffer: uniform } });
    }
    if (grade) {
      entries.push({
        binding: 3,
        visibility: GPUShaderStage.FRAGMENT,
        buffer: { type: 'uniform', minBindingSize: 16 },
      });
      bindings.push({ binding: 3, resource: { buffer: candidate } });
    }
    if (hasBloom) {
      entries.push({
        binding: 4,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float' },
      });
      bindings.push({
        binding: 4,
        resource: texture(options.bloom ?? image(() => [0, 0, 0, 255])).createView(),
      });
    }
    const inputLayout = device.createBindGroupLayout({ entries });
    const lutLayout = hasLut
      ? device.createBindGroupLayout({
          entries: [
            {
              binding: 0,
              visibility: GPUShaderStage.FRAGMENT,
              texture: { sampleType: 'float', viewDimension: '3d' },
            },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
          ],
        })
      : undefined;
    const selected =
      entry === 'fragment'
        ? device.createShaderModule({ code: WGSL_KERNEL_PRESENT_BLIT })
        : options.gradeMode === undefined
          ? module
          : device.createShaderModule({ code: standardOutputProgramWgsl(options.gradeMode) });
    const pipeline = await device.createRenderPipelineAsync({
      layout: device.createPipelineLayout({
        bindGroupLayouts: lutLayout === undefined ? [inputLayout] : [inputLayout, lutLayout],
      }),
      vertex: { module: selected, entryPoint: 'vs_main' },
      fragment: { module: selected, entryPoint: entry, targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
    const target = device.createTexture({
      size: [width, height],
      format,
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_SRC,
    });
    owned.push(target);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        { view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({ layout: inputLayout, entries: bindings }));
    if (lutLayout !== undefined) {
      const lutBytes = options.filmicLut ?? new Uint8Array(32);
      if (!options.filmicLut) {
        for (let texel = 0; texel < 8; texel++)
          lutBytes.set(options.lut ?? [0, 0, 0, 255], texel * 4);
      }
      const edge = options.filmicLut ? FILMIC_LUT_SIZE : 2;
      pass.setBindGroup(
        1,
        device.createBindGroup({
          layout: lutLayout,
          entries: [
            {
              binding: 0,
              resource: texture(
                lutBytes,
                edge,
                Boolean(options.filmicLut) && values[31] === Math.fround(2.2),
              ).createView({ dimension: '3d' }),
            },
            { binding: 1, resource: sampler },
          ],
        }),
      );
    }
    pass.draw(3);
    pass.end();
    device.queue.submit([encoder.finish()]);
    return target;
  };
  const readback = async (target: GPUTexture) => {
    expect(target.format).toBe('rgba8unorm');
    const output = device.createBuffer({
      size: 256 * height,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    owned.push(output);
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: target }, { buffer: output, bytesPerRow: 256 }, [
      width,
      height,
    ]);
    device.queue.submit([encoder.finish()]);
    await output.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(output.getMappedRange()),
      result = new Uint8Array(width * height * 4);
    for (let row = 0; row < height; row++)
      result.set(mapped.subarray(row * 256, row * 256 + width * 4), row * width * 4);
    output.unmap();
    return result;
  };
  return {
    draw,
    readback,
    render: async (...args: Parameters<typeof draw>) => readback(await draw(...args)),
    dispose: async () => {
      await device.queue.onSubmittedWorkDone();
      expect(errors).toEqual([]);
      for (const value of owned) value.destroy();
      device.destroy();
    },
  };
}
function close(actual: Uint8Array, expected: Uint8Array, tolerance = 1) {
  expect(actual.length).toBe(expected.length);
  let maximum = 0;
  for (let i = 0; i < actual.length; i++)
    maximum = Math.max(maximum, Math.abs(at(actual, i) - at(expected, i)));
  expect(maximum).toBeLessThanOrEqual(tolerance);
}
it('matches all fixed Grade curves to the published dynamic recipe, including mode zero', async () => {
  const gpu = await fixture();
  try {
    const input = image((x, y) => [x * 16, y * 32, (x + 2 * y) * 8, 184]);
    const values = params();
    values[1] = 1.75;
    values[2] = 2.25;
    for (const gradeMode of Object.values(TONEMAP_SHADER_MODE)) {
      values[3] = gradeMode;
      const dynamic = await gpu.render('fs_grade', values, input);
      // Poison the old selector so that falling back to the dynamic module fails the comparison.
      values[3] =
        gradeMode === TONEMAP_SHADER_MODE.none
          ? TONEMAP_SHADER_MODE.acesFilmic
          : TONEMAP_SHADER_MODE.none;
      close(await gpu.render('fs_grade', values, input, { gradeMode }), dynamic);
    }
  } finally {
    await gpu.dispose();
  }
});

it('matches compact and direct sRGB stores to Grade with varying exposure and alpha', async () => {
  const gpu = await fixture();
  try {
    const input = image((x, y) => [x * 16, y * 32, (x + 2 * y) * 8, x * y * 2]);
    for (const gradeMode of Object.values(TONEMAP_SHADER_MODE)) {
      const values = params();
      const policy = new Uint32Array(values.buffer);
      values.set([0.375, 1.375, 3.25, gradeMode]);
      policy[38] = 2;
      const options = { gradeMode, exposure: 2.75 };
      close(
        await gpu.render('fs_grade_srgb', values, input, options),
        await gpu.render('fs_grade', values, input, options),
        0,
      );
      if (gradeMode === TONEMAP_SHADER_MODE.filmic) {
        values[22] = 1 / 255;
        policy.set([1, 1], 38);
        close(
          await gpu.render('fs_grade_srgb_filmic', values, input, options),
          await gpu.render('fs_grade', values, input, options),
          0,
        );
      }
    }
  } finally {
    await gpu.dispose();
  }
});

it('Grade fuses same-frame exposure, white balance, tone, optional Bloom and LUT with one encoding', async () => {
  const gpu = await fixture();
  try {
    const input = image(() => [46, 10, 102, 128]);
    for (const entry of ['fs_grade', 'fs_grade_lut', 'fs_grade_bloom', 'fs_grade_lut_bloom']) {
      const values = params();
      values[1] = 0.5;
      values[4] = 0.5;
      values[9] = 1.25;
      values[14] = 1.5;
      values[19] = 0.25;
      values[20] = 0.3;
      values[21] = 0.8;
      const actual = await gpu.render(entry, values, input, {
        exposure: 2,
        bloom: image(() => [10, 20, 30, 255]),
        lut: [77, 128, 179, 255],
      });
      const expected = [46, 10, 102].map((v, channel) => {
        const bloom = entry.includes('bloom') ? (at([10, 20, 30], channel) / 255) * 0.3 : 0;
        const toned = clamp((v / 255 + bloom) * at([0.5, 1.25, 1.5], channel));
        return byte(
          encode(
            entry.includes('lut')
              ? toned * 0.75 + decode(at([77, 128, 179], channel) / 255) * 0.25
              : toned,
          ),
        );
      });
      close(
        actual,
        image(() => [...expected, 128]),
      );
    }
  } finally {
    await gpu.dispose();
  }
});
it('attenuates scene and bloom before the display curve using a circular cosine-fourth mask', async () => {
  const gpu = await fixture();
  try {
    const values = params();
    values[20] = 1;
    values[24] = 0.4;
    values[27] = 1;
    const actual = await gpu.render(
      'fs_grade_bloom',
      values,
      image(() => [225, 100, 50, 255]),
      {
        bloom: image(() => [65, 65, 65, 255]),
      },
    );
    const expected = image((x, y) => {
      const nx = 2 * x + 1 - width;
      const ny = 2 * y + 1 - height;
      const tanSquared = (2 * 0.4 ** 2 * (nx ** 2 + ny ** 2)) / (width ** 2 + height ** 2);
      const attenuation = (1 + tanSquared) ** -2;
      return [
        ...[225, 100, 50].map((v) => byte(encode(clamp(((v + 65) / 255) * attenuation)))),
        255,
      ];
    });
    close(actual, expected);
  } finally {
    await gpu.dispose();
  }
});

it('Grade keeps CA on the scene before adding unshifted Bloom and applies vignette before encoding', async () => {
  const gpu = await fixture();
  try {
    const input = image((x, y) => [10 + x * 10, 10 + y * 20, 100 + x * 4, 128]);
    const values = params();
    values.set([0.2, 0.1, 0.2, 0], 16);
    values.set([0.5, 0.4, 0.5, 0], 24);
    values.set([0.1, 0.2, 0.3, 0], 28);
    values[20] = 0.3;
    const actual = await gpu.render('fs_grade_bloom', values, input, {
      bloom: image(() => [20, 20, 20, 255]),
    });
    const expected = image((x, y) => {
      const uv = [(x + 0.5) / width, (y + 0.5) / height],
        lens = uv.map((v) => v * 2 - 1);
      const pull = lens.map((v) => Math.sign(v) * clamp(Math.abs(v) - 0.2));
      const r = at(
        sample(
          input,
          (at(lens, 0) - at(pull, 0) * 0.2) * 0.5 + 0.5,
          (at(lens, 1) - at(pull, 1) * 0.2) * 0.5 + 0.5,
        ),
        0,
      );
      const g = at(
        sample(
          input,
          (at(lens, 0) - at(pull, 0) * 0.1) * 0.5 + 0.5,
          (at(lens, 1) - at(pull, 1) * 0.1) * 0.5 + 0.5,
        ),
        1,
      );
      const b = at(input, (y * width + x) * 4 + 2) / 255;
      const vignette = 0.5 * smooth(0.4, 0.9, Math.hypot(...lens));
      return [
        ...[r, g, b].map((v, i) =>
          byte(
            encode(
              clamp(v + (20 / 255) * 0.3) * (1 - vignette) + at([0.1, 0.2, 0.3], i) * vignette,
            ),
          ),
        ),
        128,
      ];
    });
    close(actual, expected);
  } finally {
    await gpu.dispose();
  }
});
it('Final uses encoded FXAA and edge-suppressed sharpening, preserving center alpha', async () => {
  const gpu = await fixture();
  try {
    const input = image((x, y) => {
      const v = x + y * 2 > 12 ? 220 : 25;
      return [v, v - 10, v + 10, 64 + x * 8];
    });
    const values = params();
    values[34] = 0.3;
    for (const aa of [false, true]) {
      const actual = await gpu.render(aa ? 'fs_final_fxaa' : 'fs_final', values, input);
      const expected = image((x, y) => {
        const u = (x + 0.5) / width,
          v = (y + 0.5) / height,
          center = sample(input, u, v);
        const corners = [
          [-1, -1],
          [1, -1],
          [-1, 1],
          [1, 1],
        ].map((offset) => sample(input, u + at(offset, 0) / width, v + at(offset, 1) / height));
        const lights = corners.map(light),
          minimum = Math.min(light(center), ...lights),
          maximum = Math.max(light(center), ...lights),
          contrast = maximum - minimum;
        let color = center.slice(0, 3);
        if (aa && contrast > Math.max(0.0312, maximum * 0.1)) {
          let dx = -(at(lights, 0) + at(lights, 1) - at(lights, 2) - at(lights, 3)),
            dy = at(lights, 0) + at(lights, 2) - at(lights, 1) - at(lights, 3);
          const reduce = Math.max(lights.reduce((a, b) => a + b, 0) * 0.03125, 0.0078125),
            scale = 1 / (Math.min(Math.abs(dx), Math.abs(dy)) + reduce);
          dx = Math.max(-8, Math.min(8, dx * scale)) / width;
          dy = Math.max(-8, Math.min(8, dy * scale)) / height;
          const inner = [-1 / 6, 1 / 6].map((t) => sample(input, u + dx * t, v + dy * t)),
            outer = [-0.5, 0.5].map((t) => sample(input, u + dx * t, v + dy * t));
          const a = [0, 1, 2].map((i) => (at(at(inner, 0), i) + at(at(inner, 1), i)) * 0.5),
            b = a.map(
              (value, i) => value * 0.5 + (at(at(outer, 0), i) + at(at(outer, 1), i)) * 0.25,
            );
          color = light(b) < minimum || light(b) > maximum ? a : b;
        }
        return [
          ...color.map((value, i) =>
            byte(
              value +
                (at(center, i) - corners.reduce((sum, c) => sum + at(c, i), 0) * 0.25) *
                  0.3 *
                  (1 - smooth(0.04, 0.22, contrast)),
            ),
          ),
          byte(at(center, 3)),
        ];
      });
      close(actual, expected, 2);
      if (aa) expect(actual).not.toEqual(await gpu.render('fs_final', values, input));
    }
  } finally {
    await gpu.dispose();
  }
});
it('Grade reads scene HDR16F before exposure and stores display UNORM8 only after grading', async () => {
  const gpu = await fixture();
  try {
    // Exact binary16 values: 2, 1.5, 0.125, 0.5. A premature [0,1] store loses HDR.
    const input = new Uint16Array(width * height * 4);
    for (let i = 0; i < width * height; i++) input.set([0x4000, 0x3e00, 0x3000, 0x3800], i * 4);
    const values = params();
    values[1] = 0.25;
    const actual = await gpu.render('fs_grade', values, input, { exposure: 2 });
    close(
      actual,
      image(() => [byte(encode(1)), byte(encode(0.75)), byte(encode(0.0625)), 128]),
    );
  } finally {
    await gpu.dispose();
  }
});

it('pointwise-only output can omit Final while retaining Grade UNORM8 and deterministic grain/dither', async () => {
  const gpu = await fixture();
  try {
    const input = image(() => [46, 77, 18, 128]),
      values = params();
    values[32] = 0.025;
    values[35] = 1.25;
    new Uint32Array(values.buffer)[38] = 1;
    const grade = await gpu.render('fs_grade', values, input);
    const split = await gpu.render('fs_final', values, grade);
    new Uint32Array(values.buffer)[39] = 1;
    const fused = await gpu.render('fs_grade', values, input);
    close(fused, split, 0);
    close(await gpu.render('fs_grade', values, input), fused, 0);
    values[35] = 2.5;
    expect(await gpu.render('fs_grade', values, input)).not.toEqual(fused);
  } finally {
    await gpu.dispose();
  }
});

it('preserves negative Rec.709 components of representable Display-P3 colors through Grade', async () => {
  const gpu = await fixture();
  try {
    // Binary16: [-0.125, 0.5, -0.03125] is inside P3 but outside Rec.709.
    const input = new Uint16Array(width * height * 4);
    for (let i = 0; i < width * height; i++) input.set([0xb000, 0x3800, 0xa800, 0x3c00], i * 4);
    const values = params();
    new Uint32Array(values.buffer)[36] = 1;
    const rgb = [-0.125, 0.5, -0.03125];
    const p3 = [
      0.822461963 * at(rgb, 0) + 0.177538037 * at(rgb, 1),
      0.0331941992 * at(rgb, 0) + 0.966805816 * at(rgb, 1),
      0.0170826316 * at(rgb, 0) + 0.0723974407 * at(rgb, 1) + 0.910519958 * at(rgb, 2),
    ];
    close(
      await gpu.render('fs_grade', values, input),
      image(() => [...p3.map((v) => byte(encode(clamp(v)))), 255]),
    );
  } finally {
    await gpu.dispose();
  }
});

/** Positive binary16 inputs with normal exponents, plus the clear endpoint. */
function linearHalf(value: number): number {
  if (value === 0) return 0;
  const exponent = Math.floor(Math.log2(value));
  return ((exponent + 14) << 10) + Math.round((value / 2 ** exponent) * 1024);
}

it('preserves dark ramps, low-contrast FXAA and alpha through the dithered UNORM8 seam', async () => {
  const gpu = await fixture();
  try {
    const rampCodes = (x: number) => (x === 0 ? 0 : 1.375 + (x - 1) * 0.27);
    const pattern = (codes: (x: number, y: number) => number) => {
      const input = new Uint16Array(width * height * 4);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) {
          const shade = linearHalf(decode(codes(x, y) / 255));
          const alpha = linearHalf(x / (width - 1));
          input.set([shade, shade, shade, alpha], (y * width + x) * 4);
        }
      return input;
    };
    const policy = (dither: 0 | 1 | 2) => {
      const values = params();
      new Uint32Array(values.buffer)[38] = dither;
      return values;
    };
    const encodeAndFilter = async (input: Uint16Array, compact: boolean, dither: 0 | 1 | 2) => {
      const values = policy(dither);
      const grade = await gpu.draw('fs_grade', values, input, {
        format: compact ? 'rgba8unorm' : 'rgba16float',
      });
      return gpu.render('fs_final_fxaa', values, grade);
    };
    const ramp = pattern(rampCodes);
    const compact = await encodeAndFilter(ramp, true, 2);
    const float = await encodeAndFilter(ramp, false, 1);
    const undithered = await encodeAndFilter(ramp, true, 0);
    close(compact, float, 1);
    const firstDarkColumn = Array.from({ length: height }, (_, y) =>
      at(compact, (y * width + 1) * 4),
    );
    expect(new Set(firstDarkColumn)).toEqual(new Set([1, 2]));
    expect(
      new Set(Array.from({ length: height }, (_, y) => at(undithered, (y * width + 1) * 4))),
    ).toEqual(new Set([1]));
    expect(await encodeAndFilter(ramp, true, 2)).toEqual(compact);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const offset = (y * width + x) * 4;
        expect(Math.abs(at(compact, offset) - rampCodes(x))).toBeLessThanOrEqual(1);
        expect(Math.abs(at(compact, offset + 3) - byte(x / (width - 1)))).toBeLessThanOrEqual(1);
      }

    // A shallow diagonal with 9/255 of contrast exercises FXAA close to its
    // 0.0312 absolute threshold, with room for one input quantization step.
    const edge = pattern((x, y) => (x * 2 + y > 16 ? 19.45 : 10.45));
    const grade = await gpu.draw('fs_grade', policy(2), edge);
    const preAA = await gpu.readback(grade);
    const afterAA = await gpu.render('fs_final_fxaa', policy(2), grade);
    const floatEdge = await encodeAndFilter(edge, false, 1);
    close(afterAA, floatEdge, 2);
    expect(afterAA.some((value, i) => i % 4 !== 3 && Math.abs(value - at(preAA, i)) >= 2)).toBe(
      true,
    );
    expect(afterAA.filter((_value, i) => i % 4 === 3)).toEqual(
      preAA.filter((_value, i) => i % 4 === 3),
    );
  } finally {
    await gpu.dispose();
  }
});

it('dithers Filmic fractional gray codes before the fused UNORM8 store without chroma noise', async () => {
  const gpu = await fixture();
  try {
    const values = params();
    values[3] = TONEMAP_SHADER_MODE.filmic;
    values[22] = 1 / 255;
    const policy = new Uint32Array(values.buffer);
    policy[39] = 1;
    const gray = (intensity: number) => {
      const source = new Uint16Array(width * height * 4);
      const linear = linearHalf(intensity);
      for (let i = 0; i < source.length; i += 4) {
        source.set([linear, linear, linear, linearHalf(0.5)], i);
      }
      return source;
    };
    const low = gray(0.005);
    const high = gray(0.006);
    const flat = image(() => [2, 2, 2, 128]);
    for (const input of [low, high]) {
      expect(await gpu.render('fs_grade', values, input)).toEqual(flat);
    }
    policy[38] = 1;
    const a = await gpu.render('fs_grade', values, low);
    const b = await gpu.render('fs_grade', values, high);
    expect(a).not.toEqual(b);
    expect(await gpu.render('fs_grade', values, low)).toEqual(a);
    const black = await gpu.render('fs_grade', values, gray(0));
    const white = await gpu.render('fs_grade', values, gray(16));
    const redCodes = (pixels: Uint8Array) => new Set(pixels.filter((_, i) => i % 4 === 0));
    expect(redCodes(black)).toEqual(new Set([0, 1]));
    expect(redCodes(white)).toEqual(new Set([254, 255]));
    for (const pixels of [a, b, black, white]) {
      for (let i = 0; i < pixels.length; i += 4) {
        expect(at(pixels, i)).toBe(at(pixels, i + 1));
        expect(at(pixels, i)).toBe(at(pixels, i + 2));
        expect(at(pixels, i + 3)).toBe(128);
      }
    }
    // Zero-alpha black pixels must never receive nonzero RGB dither noise (prevents
    // premultiplied WebGPU canvas readback from emitting (255, 255, 255, 0) speckles).
    const transparentBlack = new Uint16Array(width * height * 4);
    for (const entry of ['fs_grade', 'fs_grade_srgb_filmic'] as const) {
      const out = await gpu.render(entry, values, transparentBlack);
      for (let i = 0; i < out.length; i += 4) {
        expect(at(out, i)).toBe(0);
        expect(at(out, i + 1)).toBe(0);
        expect(at(out, i + 2)).toBe(0);
        expect(at(out, i + 3)).toBe(0);
      }
    }
  } finally {
    await gpu.dispose();
  }
});

it('samples an explicit gamma Filmic LUT from exposed HDR scene and bloom', async () => {
  const gpu = await fixture();
  try {
    const values = params();
    values[3] = TONEMAP_SHADER_MODE.filmic;
    values[20] = 1;
    values[31] = 2.2;
    const constant = (rgb: number[]) => {
      const texels = new Uint16Array(width * height * 4);
      const pixel = [...rgb, 1].map(linearHalf);
      for (let i = 0; i < texels.length; i += 4) texels.set(pixel, i);
      return texels;
    };
    // The no-bloom program must sample the same exposure lattice as black bloom.
    const input = constant([0.171875, 0.3125, 0.484375]);
    const filmicLut = bakeFilmicLut('gamma22');
    const noBloom = await gpu.render('fs_grade_filmic_lut_gamma', values, input, { filmicLut });
    const blackBloom = await gpu.render('fs_grade_filmic_lut_bloom', values, input, {
      filmicLut,
      bloom: constant([0, 0, 0]),
    });
    close(noBloom, blackBloom, 0);
    // An independent 10-bit display sample at the center of a metered outdoor view.
    const actual = await gpu.render(
      'fs_grade_filmic_lut_bloom',
      values,
      constant([0.171875, 0.3125, 0.484375]),
      {
        bloom: constant([0.009521484375, 0.014741897583007812, 0.02117919921875]),
        filmicLut: bakeFilmicLut('gamma22'),
        exposure: 6.0573453083634377e-5 / 6.0593472881e-5,
      },
    );
    close(
      actual,
      image(() => [byte(496 / 1023), byte(651 / 1023), byte(758 / 1023), 255]),
      1,
    );
  } finally {
    await gpu.dispose();
  }
});

it('rounds Filmic alpha consistently across the fused sRGB grade paths', async () => {
  const gpu = await fixture();
  try {
    const values = params();
    values[3] = TONEMAP_SHADER_MODE.filmic;
    values[22] = 1 / 255;
    const policy = new Uint32Array(values.buffer);
    policy[39] = 1;
    const input = new Uint16Array(width * height * 4);
    // Adjacent binary16 values below, at and above the 127.5-code midpoint.
    for (let i = 0; i < width * height; ++i) {
      input[4 * i + 3] = linearHalf(0.5) + (i % 3) - 1;
    }
    const alpha = (pixels: Uint8Array) => pixels.filter((_, i) => i % 4 === 3);
    const expected = alpha(await gpu.render('fs_grade', values, input));
    expect(expected).toEqual(Uint8Array.from(expected, (_, i) => (i % 3 === 0 ? 127 : 128)));
    policy[38] = 1;
    for (const entry of ['fs_grade', 'fs_grade_srgb_filmic']) {
      const pixels = await gpu.render(entry, values, input, {
        gradeMode: TONEMAP_SHADER_MODE.filmic,
      });
      expect(alpha(pixels)).toEqual(expected);
    }
  } finally {
    await gpu.dispose();
  }
});

it('filters the Filmic lattice against analytic grading across exposure, dither and alpha', async () => {
  const gpu = await fixture();
  try {
    const options = { filmicLut: bakeFilmicLut() };
    const values = params();
    values[3] = TONEMAP_SHADER_MODE.filmic;
    const policy = new Uint32Array(values.buffer);
    const samples = [
      image((x, y) => {
        const gray = (y * width + x) * 2;
        return [gray, gray, gray, 255 - gray];
      }),
      image((x, y) => [x * 17, y * 36, (x * 83 + y * 43) % 256, (x * 37 + y * 13) % 256]),
    ];
    policy.set([2, 0], 38);
    for (const exposure of [1, 0.25]) {
      values[1] = exposure;
      for (const input of samples) {
        const actual = await gpu.render('fs_grade_filmic_lut', values, input, options);
        const expected = await gpu.render('fs_grade', values, input);
        let sum = 0,
          high = 0;
        for (let i = 0; i < actual.length; i++) {
          const delta = Math.abs(at(actual, i) - at(expected, i));
          if (i % 4 === 3) expect(delta).toBe(0);
          else {
            sum += delta;
            high = Math.max(high, delta);
          }
        }
        // Saturated colors can straddle the gamut boundary between grid points.
        expect(high).toBeLessThanOrEqual(input === samples[0] ? 2 : 12);
        expect(sum / (width * height * 3)).toBeLessThan(0.5);
      }
    }
  } finally {
    await gpu.dispose();
  }
});

it('upsamples opaque and translucent edges with the same bytes as the neutral spatial finish', async () => {
  const gpu = await fixture();
  try {
    const pixels = image((x, y) => [x % 2 ? 255 : 0, y * 31, (x * 73) & 255, x * 17]);
    const values = params();
    for (const divisor of [1, 2] as const) {
      const input = pixels.slice(0, pixels.length / (divisor * divisor));
      const blit = await gpu.render('fragment', values, input, { divisor });
      expect(Math.max(...blit)).toBeGreaterThan(150);
      for (const dither of [0, 2]) {
        new Uint32Array(values.buffer)[38] = dither;
        close(blit, await gpu.render('fs_spatial_finish', values, input, { divisor }), 0);
      }
    }
  } finally {
    await gpu.dispose();
  }
});
