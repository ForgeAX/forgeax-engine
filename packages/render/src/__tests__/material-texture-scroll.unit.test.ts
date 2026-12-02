import { describe, expect, it } from 'vitest';
import { writeMaterialTextureCoordinateRecord } from '../material-texture-coordinates';
import { MaterialAuthoringContractError, Materials } from '../materials';

const texture = 'texture/water';

describe('texture slot scroll', () => {
  it('writes the scroll velocity into the rotation row tail of the coordinate record', () => {
    const record = new Float32Array(12);
    writeMaterialTextureCoordinateRecord(record, 0, {
      transform: { offset: [0.25, 0], scale: [4, 2], rotation: 0, scroll: [0.5, -0.125] },
    });
    expect(Array.from(record)).toEqual([0.25, 0, 4, 2, 0, 0, 1, 1, 1, 0, 0.5, -0.125]);
    writeMaterialTextureCoordinateRecord(record, 0, undefined);
    expect(Array.from(record.subarray(10))).toEqual([0, 0]);
  });

  it('keeps an authored scroll on Standard and Unlit values', () => {
    const coordinates = { transform: { scale: [4, 4], scroll: [0, -0.4] } } as const;
    expect(
      Materials.standard({ baseColor: [1, 1, 1, 1], baseColorTexture: { texture, coordinates } })
        .values?.baseColorTexture,
    ).toEqual({ texture, coordinates });
    expect(
      Materials.unlit([1, 1, 1, 1], { baseColorTexture: { texture, coordinates } }).values
        ?.baseColorTexture,
    ).toEqual({ texture, coordinates });
  });

  it.each([
    [[0.1] as unknown as [number, number], 'shape'],
    [[0.1, Number.NaN], 'non-finite'],
    [[Number.POSITIVE_INFINITY, 0], 'non-finite'],
  ] as const)('rejects scroll %j with a structured error', (scroll, reason) => {
    const author = () =>
      Materials.standard({
        baseColor: [1, 1, 1, 1],
        normalTexture: { texture, coordinates: { transform: { scroll } } },
      });
    expect(author).toThrow(MaterialAuthoringContractError);
    try {
      author();
    } catch (error) {
      expect(error).toMatchObject({
        code: 'material-authoring-contract-invalid',
        hint: expect.stringContaining('scroll'),
        detail: {
          material: 'Standard',
          parameter: 'textureScroll',
          reason,
          actual: { slot: 'normalTexture', scroll },
        },
      });
    }
  });

  it('refuses a scrolling vertex displacement and names Unlit failures', () => {
    expect(() =>
      Materials.standard({
        baseColor: [1, 1, 1, 1],
        displacementTexture: { texture, coordinates: { transform: { scroll: [0, 1] } } },
      }),
    ).toThrow(expect.objectContaining({ detail: expect.objectContaining({ reason: 'conflict' }) }));
    expect(() =>
      Materials.unlit([1, 1, 1, 1], {
        alphaTexture: { texture, coordinates: { transform: { scroll: [Number.NaN, 0] } } },
      }),
    ).toThrow(
      expect.objectContaining({
        message: expect.stringContaining('Materials.unlit'),
        detail: expect.objectContaining({ material: 'Unlit', reason: 'non-finite' }),
      }),
    );
  });
});
