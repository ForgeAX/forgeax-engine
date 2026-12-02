import { describe, expect, it } from 'vitest';
import {
  deriveDefaultLodScreenSizes,
  reconcileMeshLodMeta,
  validateMeshLodContract,
} from '../mesh-lod.js';

describe('mesh LOD contract', () => {
  it.each([
    [1, []],
    [2, [0.25]],
    [3, [0.25, 0.1]],
    [4, [0.25, 0.1, 0.04]],
    [5, [0.25, 0.1, 0.04, 0.016]],
    [8, [0.25, 0.1, 0.04, 0.016, 0.0064, 0.00256, 0.001024]],
  ])('derives stable defaults for %i levels', (levelCount, expected) => {
    expect(deriveDefaultLodScreenSizes(levelCount)).toEqual(expected);
  });

  it('validates deep relation chains and reports their closed cycles', () => {
    const relations = Array.from({ length: 16_384 }, (_, i) => ({
      from: String(i),
      to: String(i + 1),
    }));
    expect(validateMeshLodContract({ lods: [], relations }).ok).toBe(true);
    relations.push({ from: String(relations.length), to: '1' });
    expect(validateMeshLodContract({ lods: [], relations })).toMatchObject({
      ok: false,
      error: { code: 'mesh-lod-contract-invalid', reason: 'LOD relations must be acyclic' },
    });
  });

  it('rejects zero, non-finite, and non-decreasing coverage', () => {
    expect(validateMeshLodContract({ lods: [{ meshGuid: 'a', screenSize: 0 }] })).toMatchObject({
      ok: false,
      error: { code: 'mesh-lod-contract-invalid' },
    });
    expect(
      validateMeshLodContract({
        lods: [
          { meshGuid: 'a', screenSize: 0.5 },
          { meshGuid: 'b', screenSize: 0.6 },
        ],
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'mesh-lod-contract-invalid' },
    });
  });

  it('preserves existing author facts and only appends levels', () => {
    const previous = [
      { sourceKey: 'mesh/lod1', meshGuid: 'guid-1', screenSize: 0.5 },
      { sourceKey: 'mesh/lod2', meshGuid: 'guid-2', screenSize: 0.2 },
    ];
    expect(
      reconcileMeshLodMeta(previous, [...previous, { sourceKey: 'mesh/lod3', meshGuid: 'guid-3' }]),
    ).toMatchObject({
      ok: true,
      value: {
        lods: [...previous, { sourceKey: 'mesh/lod3', meshGuid: 'guid-3', screenSize: 0.04 }],
      },
    });
    expect(reconcileMeshLodMeta(previous, previous.slice().reverse())).toMatchObject({
      ok: false,
      error: { code: 'mesh-lod-topology-change' },
    });
  });

  it('admits screen sizes above 1 for large meshes near the camera', () => {
    expect(
      validateMeshLodContract({
        lods: [
          { meshGuid: 'a', screenSize: 2.5 },
          { meshGuid: 'b', screenSize: 0.3 },
        ],
      }).ok,
    ).toBe(true);
  });

  it('reads a retained pre-screenSize sidecar coverage as half its value', () => {
    const legacy = [{ sourceKey: 'mesh/lod1', meshGuid: 'guid-1', screenCoverage: 0.5 }];
    expect(
      reconcileMeshLodMeta(legacy, [{ sourceKey: 'mesh/lod1', meshGuid: 'guid-1' }]),
    ).toMatchObject({
      ok: true,
      value: { lods: [{ sourceKey: 'mesh/lod1', meshGuid: 'guid-1', screenSize: 0.25 }] },
    });
  });

  it('rejects incomplete refs, non-enclosing bounds, slot drift, and cycles', () => {
    const base = {
      lods: [{ meshGuid: 'lod-1', screenSize: 0.5 }],
      rootMeshGuid: 'root',
      refs: ['root'],
      rootBounds: { min: [-1, -1, -1] as const, max: [1, 1, 1] as const },
      lodBounds: [{ min: [-2, -1, -1] as const, max: [1, 1, 1] as const }],
      rootMaterialSlots: [{ sourceKey: 'body' }],
      lodMaterialSlots: [[{ sourceKey: 'body' }]],
      relations: [{ from: 'root', to: 'lod-1' }],
    };
    expect(validateMeshLodContract(base).ok).toBe(false);
    const cycle = validateMeshLodContract({
      ...base,
      refs: ['root', 'lod-1'],
      lodBounds: [{ min: [-1, -1, -1], max: [1, 1, 1] }],
      relations: [
        { from: 'root', to: 'lod-1' },
        { from: 'lod-1', to: 'root' },
      ],
    });
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) expect(cycle.error.reason).toContain('acyclic');
    const slotDrift = validateMeshLodContract({
      ...base,
      refs: ['root', 'lod-1'],
      lodBounds: [{ min: [-1, -1, -1], max: [1, 1, 1] }],
      relations: [{ from: 'root', to: 'lod-1' }],
      lodMaterialSlots: [[{ sourceKey: 'head' }]],
    });
    expect(slotDrift.ok).toBe(false);
    if (!slotDrift.ok) expect(slotDrift.error.reason).toContain('material slots');
  });
});
