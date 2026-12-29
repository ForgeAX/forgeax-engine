import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { validateMeshPayload } from '@forgeax/engine-geometry';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import type { MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { batchMeshDeliveryParts, model } from '../edit/index';

function buildBoxMesh(material: string, center: [number, number, number] = [0, 0, 0]): MeshAsset {
  const m = model();
  try {
    m.box({ size: [1, 1, 1], center, material });
    m.uv.project({ mode: 'box', scale: 1 });
    return m.toMesh().unwrap().mesh;
  } finally {
    m.dispose();
  }
}

function parseGuid(text: string) {
  const r = AssetGuid.parse(text);
  if (!r.ok) throw r.error;
  return r.value;
}

describe('batchMeshDeliveryParts deterministic static batching and AssetRegistry structural validation', () => {
  it('batches compatible static parts into material-grouped submeshes with exact range remapping and preserves slot bindings', () => {
    const g1 = parseGuid('00000000-0000-4000-8000-000000000001');
    const g2 = parseGuid('00000000-0000-4000-8000-000000000002');
    const boxA = buildBoxMesh('metal', [-1, 0, 0]);
    const boxB = buildBoxMesh('metal', [1, 0, 0]);
    const boxRubber = buildBoxMesh('rubber', [0, 1, 0]);

    const boundA: MeshAsset = {
      ...boxA,
      materialSlots: [{ slotName: 'metal', sourceKey: 'slot-metal', defaultMaterial: g1 }],
    };
    const boundB: MeshAsset = {
      ...boxB,
      materialSlots: [{ slotName: 'metal', sourceKey: 'slot-metal', defaultMaterial: g1 }],
    };
    const boundRubber: MeshAsset = {
      ...boxRubber,
      materialSlots: [{ slotName: 'rubber', sourceKey: 'slot-rubber', defaultMaterial: g2 }],
    };

    const batched = batchMeshDeliveryParts([
      { part: 'left', mesh: boundA },
      { part: 'pad', mesh: boundRubber },
      { part: 'right', mesh: boundB },
    ]);
    expect(batched.ok).toBe(true);
    if (!batched.ok) return;

    const { mesh, partRanges, rangeMap } = batched.value;
    expect(validateMeshPayload(mesh, mesh.vertices)).toBeNull();
    expect(mesh.submeshes).toHaveLength(2);
    expect(mesh.materialSlots.map((s) => s.slotName)).toEqual(['metal', 'rubber']);
    expect(mesh.materialSlots[0]?.sourceKey).toBe('slot-metal');
    expect(AssetGuid.format(mesh.materialSlots[0]?.defaultMaterial as never)).toBe(
      '00000000-0000-4000-8000-000000000001',
    );
    expect(mesh.indices?.length).toBe(36 * 3);
    expect(partRanges).toHaveLength(3);
    expect(rangeMap.map((r) => [r.part, r.material, r.postIndexRange])).toEqual([
      ['left', 'metal', [0, 36]],
      ['pad', 'rubber', [72, 108]],
      ['right', 'metal', [36, 72]],
    ]);
  });

  it('rejects out-of-bounds local indices (including Uint16 wrap), non-triangle-list topology, conflicting slot bindings, and unsupported payloads', () => {
    const boxA = buildBoxMesh('metal', [-1, 0, 0]);
    const boxB = buildBoxMesh('metal', [1, 0, 0]);
    const vCountA = (boxA.attributes.position as Float32Array).length / 3;
    const sub0 = boxA.submeshes[0];
    if (sub0 === undefined) throw new Error('expected submesh 0');

    // Local index out-of-bounds (+vertexCount into neighbor and +65536 Uint16 wrap)
    for (const badOffset of [vCountA, 65536]) {
      const oobSource: MeshAsset = {
        ...boxA,
        indices: Uint32Array.from(boxA.indices ?? [], (i) => i + badOffset),
      };
      expect(
        batchMeshDeliveryParts([
          { part: 'left', mesh: oobSource },
          { part: 'right', mesh: boxB },
        ]).ok,
      ).toBe(false);
    }

    // Non-triangle-list topology
    const lineSource: MeshAsset = {
      ...boxA,
      submeshes: [{ ...sub0, topology: 'line-list' }],
    };
    expect(batchMeshDeliveryParts([{ part: 'left', mesh: lineSource }]).ok).toBe(false);

    // Conflicting defaultMaterial / sourceKey on same slotName rejected in both input orders
    const g1 = parseGuid('00000000-0000-4000-8000-000000000001');
    const g2 = parseGuid('00000000-0000-4000-8000-000000000002');
    const bound1: MeshAsset = {
      ...boxA,
      materialSlots: [{ slotName: 'metal', sourceKey: 'slot-1', defaultMaterial: g1 }],
    };
    const bound2: MeshAsset = {
      ...boxB,
      materialSlots: [{ slotName: 'metal', sourceKey: 'slot-2', defaultMaterial: g2 }],
    };
    expect(
      batchMeshDeliveryParts([
        { part: 'left', mesh: bound1 },
        { part: 'right', mesh: bound2 },
      ]).ok,
    ).toBe(false);
    expect(
      batchMeshDeliveryParts([
        { part: 'right', mesh: bound2 },
        { part: 'left', mesh: bound1 },
      ]).ok,
    ).toBe(false);

    // Unsupported morphTargets rejected rather than silently dropped
    const morphMesh: MeshAsset = {
      ...boxA,
      morphTargets: [
        {
          position: new Float32Array((boxA.attributes.position as Float32Array).length).fill(0.02),
        },
      ],
      morphWeights: new Float32Array([0.5]),
    };
    expect(batchMeshDeliveryParts([{ part: 'left', mesh: morphMesh }]).ok).toBe(false);

    // Mismatched vertex attribute channels rejected rather than silently dropped
    const noUvBox: MeshAsset = {
      ...boxB,
      attributes: {
        ...(boxB.attributes.position === undefined ? {} : { position: boxB.attributes.position }),
        ...(boxB.attributes.normal === undefined ? {} : { normal: boxB.attributes.normal }),
      },
    };
    expect(
      batchMeshDeliveryParts([
        { part: 'left', mesh: boxA },
        { part: 'right', mesh: noUvBox },
      ]).ok,
    ).toBe(false);
  });

  it('promotes indices to Uint32Array when combined vertices exceed 65,535', () => {
    const denseSphere = (() => {
      const m = model();
      try {
        m.sphere({ radius: 0.5, widthSegments: 190, heightSegments: 190, material: 'metal' });
        m.uv.project({ mode: 'box', scale: 1 });
        return m.toMesh().unwrap().mesh;
      } finally {
        m.dispose();
      }
    })();
    const denseVerts = (denseSphere.attributes.position as Float32Array).length / 3;
    expect(denseVerts * 2).toBeGreaterThan(65535);
    const largeBatch = batchMeshDeliveryParts([
      { part: 's0', mesh: denseSphere },
      { part: 's1', mesh: denseSphere },
    ]);
    expect(largeBatch.ok).toBe(true);
    if (largeBatch.ok) {
      expect(largeBatch.value.mesh.indices).toBeInstanceOf(Uint32Array);
      expect(validateMeshPayload(largeBatch.value.mesh, largeBatch.value.mesh.vertices)).toBeNull();
    }
  });

  it('rejects structurally invalid replacements directly at AssetRegistry while preserving the live asset', () => {
    const boxA = buildBoxMesh('metal', [-1, 0, 0]);
    const registry = new AssetRegistry();
    const handle = registry.create(boxA).unwrap();

    const truncated = registry.replace(handle, { ...boxA, vertices: boxA.vertices.slice(1) });
    expect(truncated.ok).toBe(false);

    const emptyVerts = registry.replace(handle, { ...boxA, vertices: new Float32Array(0) });
    expect(emptyVerts.ok).toBe(false);

    const dupSlots = registry.replace(handle, {
      ...boxA,
      materialSlots: [{ slotName: 'metal' }, { slotName: 'metal' }],
    });
    expect(dupSlots.ok).toBe(false);

    expect(registry.read(handle).unwrap().vertices.byteLength).toBe(boxA.vertices.byteLength);
    registry.release(handle);
  });

  it('preserves ArrayBuffer attribute channels losslessly and rejects cardLayout/distanceField attachments explicitly (R3B1-01)', () => {
    const box = buildBoxMesh('metal', [0, 0, 0]);
    for (const key of ['uv', 'normal', 'tangent'] as const) {
      const raw = box.attributes[key];
      if (!(raw instanceof Float32Array)) continue;
      const attrs = { ...box.attributes, [key]: raw.slice().buffer };
      const batched = batchMeshDeliveryParts([
        { part: `buf-${key}`, mesh: { ...box, attributes: attrs } },
      ]);
      expect(batched.ok).toBe(true);
      if (!batched.ok) continue;
      expect(batched.value.mesh.vertices.byteLength).toBe(box.vertices.byteLength);
      expect(batched.value.mesh.attributes[key]).toBeInstanceOf(Float32Array);
      expect(validateMeshPayload(batched.value.mesh, batched.value.mesh.vertices)).toBeNull();
    }

    const withCardLayout = {
      ...box,
      cardLayout: { cards: [], bounds: new Float32Array(6) },
    } as unknown as MeshAsset;
    const cardRes = batchMeshDeliveryParts([
      { part: 'cards', mesh: withCardLayout },
      { part: 'plain', mesh: box },
    ]);
    expect(cardRes.ok).toBe(false);
    if (!cardRes.ok) expect(cardRes.error.detail?.field).toBe('cardLayout');

    const withDistanceField = {
      ...box,
      distanceField: { sectionSidedness: [0] },
    } as unknown as MeshAsset;
    const dfRes = batchMeshDeliveryParts([
      { part: 'sdf', mesh: withDistanceField },
      { part: 'plain', mesh: box },
    ]);
    expect(dfRes.ok).toBe(false);
    if (!dfRes.ok) expect(dfRes.error.detail?.field).toBe('distanceField');
  });

  it('rejects duplicate sourceKey across distinct slot names and empty explicit ranges (R3B1-02)', () => {
    const box = buildBoxMesh('metal', [0, 0, 0]);
    const metalShared: MeshAsset = {
      ...box,
      materialSlots: [{ slotName: 'metal', sourceKey: 'shared' }],
    };
    const paintShared: MeshAsset = {
      ...box,
      materialSlots: [{ slotName: 'paint', sourceKey: 'shared' }],
    };
    for (const order of [
      [
        { part: 'metal', mesh: metalShared },
        { part: 'paint', mesh: paintShared },
      ],
      [
        { part: 'paint', mesh: paintShared },
        { part: 'metal', mesh: metalShared },
      ],
    ]) {
      const clash = batchMeshDeliveryParts(order);
      expect(clash.ok).toBe(false);
      if (!clash.ok) {
        expect(clash.error.detail?.sourceKey).toBe('shared');
      }
    }

    const distinctKeys = batchMeshDeliveryParts([
      { part: 'metal', mesh: { ...box, materialSlots: [{ slotName: 'metal', sourceKey: 'a' }] } },
      { part: 'paint', mesh: { ...box, materialSlots: [{ slotName: 'paint', sourceKey: 'b' }] } },
    ]);
    expect(distinctKeys.ok).toBe(true);
    if (distinctKeys.ok) {
      expect(
        validateMeshPayload(distinctKeys.value.mesh, distinctKeys.value.mesh.vertices),
      ).toBeNull();
    }

    const emptyRanges = batchMeshDeliveryParts([{ part: 'empty', mesh: box, ranges: [] }]);
    expect(emptyRanges.ok).toBe(false);
  });
});
