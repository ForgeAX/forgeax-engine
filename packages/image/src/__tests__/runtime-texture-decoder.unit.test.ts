import type { AssetDecoderInput, TextureAsset, TextureShape } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { textureContribution } from '../runtime/asset-decoders';

it.each<TextureShape>([
  { viewDimension: '2d-array', extent: { width: 2, height: 2, layers: 3 } },
  { viewDimension: '3d', extent: { width: 2, height: 2, depth: 3 } },
])('decodes complete $viewDimension images and rejects truncated storage', async (shape) => {
  const pixels = new Uint8Array(2 * 2 * 3 * 4);
  pixels.set([16, 32, 48, 255], pixels.length - 4);
  const payload: TextureAsset = {
    kind: 'texture',
    shape,
    format: 'rgba8unorm',
    colorSpace: 'linear',
    mips: { kind: 'none' },
    data: pixels,
  };
  const input: AssetDecoderInput<TextureAsset> = {
    envelope: {
      guid: '11111111-1111-4111-8111-111111111111',
      kind: 'texture',
      payload,
      refs: [],
      artifacts: {},
    },
    artifacts: {
      read: async () => {
        throw new Error('inline pixels do not need artifact I/O');
      },
    },
    signal: new AbortController().signal,
  };
  const accepted = (await textureContribution.decoder.decode(input)).unwrap();
  expect(accepted.shape).toEqual(shape);
  expect(accepted.shape).not.toBe(shape);
  expect(Object.isFrozen(accepted.shape.extent)).toBe(true);
  expect(Object.isFrozen(accepted.mips)).toBe(true);
  expect(Object.isFrozen(shape.extent)).toBe(false);
  expect(accepted.data).toEqual(pixels);
  expect(
    await textureContribution.decoder.decode({
      ...input,
      envelope: { ...input.envelope, payload: { ...payload, data: pixels.slice(0, -1) } },
    }),
  ).toMatchObject({ ok: false, error: { code: 'asset-package-invalid' } });
  for (const patch of [
    { shape: null },
    { shape: {} },
    { shape: { viewDimension: '3d', extent: { width: 2, height: 2 } } },
    { shape: { viewDimension: 'unknown', extent: { width: 2, height: 2 } } },
    { mips: null },
    { mips: { kind: 'unknown' } },
  ]) {
    expect(
      await textureContribution.decoder.decode({
        ...input,
        envelope: { ...input.envelope, payload: { ...payload, ...patch } as TextureAsset },
      }),
    ).toMatchObject({ ok: false, error: { code: 'asset-package-invalid' } });
  }
});

it('preserves valid alphaCoverageThreshold on generate mips and rejects invalid thresholds', async () => {
  const shape: TextureShape = { viewDimension: '2d', extent: { width: 8, height: 8 } };
  const pixels = new Uint8Array(8 * 8 * 4);
  const basePayload: TextureAsset = {
    kind: 'texture',
    shape,
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'generate', alphaCoverageThreshold: 0.42 },
    data: pixels,
  };
  const makeInput = (payload: TextureAsset): AssetDecoderInput<TextureAsset> => ({
    envelope: {
      guid: '22222222-2222-4222-8222-222222222222',
      kind: 'texture',
      payload,
      refs: [],
      artifacts: {},
    },
    artifacts: {
      read: async () => {
        throw new Error('inline pixels do not need artifact I/O');
      },
    },
    signal: new AbortController().signal,
  });

  const accepted = (await textureContribution.decoder.decode(makeInput(basePayload))).unwrap();
  expect(accepted.mips).toEqual({ kind: 'generate', alphaCoverageThreshold: 0.42 });

  for (const badThreshold of [0, 1, -0.1, Number.NaN, '0.5' as unknown as number]) {
    expect(
      await textureContribution.decoder.decode(
        makeInput({
          ...basePayload,
          mips: { kind: 'generate', alphaCoverageThreshold: badThreshold },
        }),
      ),
    ).toMatchObject({ ok: false, error: { code: 'asset-package-invalid' } });
  }
});
