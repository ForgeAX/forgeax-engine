import { describe, expect, it } from 'vitest';
import { validateTextureGenerator } from '../generator';

const shape = { viewDimension: '2d', extent: { width: 16, height: 16 } } as const;
const output = {
  shape,
  format: 'rgba8unorm',
  colorSpace: 'linear',
  mips: { kind: 'generate' },
} as const;
const recipe = () => ({
  kind: 'texture-generator' as const,
  values: { seed: 42 },
  inputs: {},
  outputs: { color: output },
  transient: { height: { shape, format: 'r16float' as const } },
  passes: [
    {
      kind: 'raster' as const,
      program: { module: 'test::paint', fragmentEntry: 'paint' },
      reads: {},
      writes: ['height'],
    },
    {
      kind: 'raster' as const,
      program: { module: 'test::color', fragmentEntry: 'color' },
      reads: { height: { kind: 'local' as const, name: 'height' } },
      writes: ['color'],
    },
  ],
});

describe('runtime GPU texture generator admission', () => {
  it('accepts a finite two-stage graph without any CPU pixels', () => {
    const source = recipe();
    expect(validateTextureGenerator(source).ok).toBe(true);
    expect(JSON.stringify(source)).not.toContain('"data"');
  });
  it('rejects unwritten resources and same-pass feedback', () => {
    const source = recipe();
    source.passes.reverse();
    expect(validateTextureGenerator(source).ok).toBe(false);
    const feedback = recipe();
    const second = feedback.passes[1];
    if (!second) throw new Error('Fixture pass missing');
    second.writes = ['height', 'color'];
    expect(validateTextureGenerator(feedback).ok).toBe(false);
  });
  it('rejects output aliases, incomplete outputs, unsupported shapes and invalid values', () => {
    expect(validateTextureGenerator({ ...recipe(), outputs: { height: output } }).ok).toBe(false);
    expect(validateTextureGenerator({ ...recipe(), passes: recipe().passes.slice(0, 1) }).ok).toBe(
      false,
    );
    expect(validateTextureGenerator({ ...recipe(), values: { seed: Number.NaN } }).ok).toBe(false);
    expect(validateTextureGenerator({ ...recipe(), values: { seed: Array(3) } }).ok).toBe(false);
    expect(validateTextureGenerator({ ...recipe(), values: { _textureLayer: 2 } }).ok).toBe(false);
    expect(validateTextureGenerator({ ...recipe(), data: new Uint8Array(4) }).ok).toBe(false);
    expect(
      validateTextureGenerator({
        ...recipe(),
        outputs: { color: { ...output, colorSpace: 'srgb' } },
      }).ok,
    ).toBe(false);
  });
});

it('admits normal-roughness mip filtering only for generated linear RGBA8 output', () => {
  const withFilter = (patch: object) => ({
    ...recipe(),
    outputs: { color: { ...output, mipFilter: 'normal-roughness', ...patch } },
  });
  expect(validateTextureGenerator(withFilter({})).ok).toBe(true);
  for (const patch of [
    { mipFilter: 'unknown' },
    { format: 'rgba16float' },
    { mips: { kind: 'none' } },
    { format: 'rgba8unorm-srgb', colorSpace: 'srgb' },
  ])
    expect(validateTextureGenerator(withFilter(patch)).ok).toBe(false);
});

it('admits compute volume generation only for a single published 3D R8 or RGBA8 target', () => {
  const volume = {
    shape: { viewDimension: '3d', extent: { width: 7, height: 5, depth: 3 } },
    format: 'r8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
  };
  const pass = {
    kind: 'compute-volume',
    program: { module: 'test::volume' },
    reads: {},
    writes: ['color'],
  };
  const source = { ...recipe(), outputs: { color: volume }, transient: {}, passes: [pass] };
  expect(validateTextureGenerator(source).ok).toBe(true);
  expect(
    validateTextureGenerator({ ...source, outputs: { color: { ...volume, format: 'rgba8unorm' } } })
      .ok,
  ).toBe(true);
  for (const color of [
    output,
    { ...volume, format: 'rgba16float' },
    { ...volume, format: 'rgba8unorm-srgb', colorSpace: 'srgb' },
  ]) {
    expect(validateTextureGenerator({ ...source, outputs: { color } }).ok).toBe(false);
  }
  expect(
    validateTextureGenerator({
      ...source,
      passes: [{ ...pass, reads: { texture: { kind: 'local', name: 'color' } } }],
    }).ok,
  ).toBe(false);
});

it('tracks custom mip writes and reads individually inside one texture', () => {
  const custom = { ...output, mips: { kind: 'custom', levelCount: 2 } };
  const base = {
    kind: 'raster',
    program: { module: 'paint', fragmentEntry: 'paint' },
    reads: {},
    writes: ['color'],
  };
  const next = {
    ...base,
    mipLevel: 1,
    reads: { previous: { kind: 'local', name: 'color', mipLevel: 0 } },
  };
  const source = { ...recipe(), transient: {}, outputs: { color: custom }, passes: [base, next] };
  expect(validateTextureGenerator(source).ok).toBe(true);
  expect(validateTextureGenerator({ ...source, passes: [base] }).ok).toBe(false);
  expect(validateTextureGenerator({ ...source, passes: [next, base] }).ok).toBe(false);
  expect(validateTextureGenerator({ ...source, passes: [base, { ...next, mipLevel: 2 }] }).ok).toBe(
    false,
  );
  expect(validateTextureGenerator({ ...source, passes: [base, { ...next, mipLevel: 0 }] }).ok).toBe(
    false,
  );
});

it('admits Gaussian and bounded sharpening only on generated textures', () => {
  const withFilter = (mipFilter: unknown) => ({
    ...recipe(),
    outputs: { color: { ...output, mipFilter } },
  });
  expect(validateTextureGenerator(withFilter('gaussian')).ok).toBe(true);
  expect(validateTextureGenerator(withFilter({ kind: 'sharpen', strength: 4 })).ok).toBe(true);
  expect(validateTextureGenerator(withFilter({ kind: 'sharpen', strength: 11 })).ok).toBe(false);
  expect(validateTextureGenerator(withFilter({ kind: 'sharpen', strength: 2.5 })).ok).toBe(false);
});

it('admits alphaCoverageThreshold on generated 2D RGBA outputs and rejects invalid thresholds/formats', () => {
  const withMips = (patch: object) => ({
    ...recipe(),
    outputs: { color: { ...output, ...patch } },
  });
  expect(
    validateTextureGenerator(withMips({ mips: { kind: 'generate', alphaCoverageThreshold: 0.42 } }))
      .ok,
  ).toBe(true);
  expect(
    validateTextureGenerator(
      withMips({
        format: 'rgba8unorm-srgb',
        colorSpace: 'srgb',
        mips: { kind: 'generate', alphaCoverageThreshold: 0.5 },
      }),
    ).ok,
  ).toBe(true);
  for (const bad of [0, 1, -0.2, 1.5, Number.NaN]) {
    expect(
      validateTextureGenerator(
        withMips({ mips: { kind: 'generate', alphaCoverageThreshold: bad } }),
      ).ok,
    ).toBe(false);
  }
  expect(
    validateTextureGenerator(
      withMips({ format: 'r8unorm', mips: { kind: 'generate', alphaCoverageThreshold: 0.42 } }),
    ).ok,
  ).toBe(false);
});
