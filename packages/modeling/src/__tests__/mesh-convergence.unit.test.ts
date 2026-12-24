import { copyMeshAttribute, createMeshBuilder } from '@forgeax/engine-geometry';
import { describe, expect, it } from 'vitest';
import { exportMesh } from '../finish';
import { model } from '../model';
import { scaleMatrix } from '../recipes/index';
import { sel } from '../selectors';

describe('MeshAsset convergence: direct array builder and editable modeling export', () => {
  it('converges on interleaved MeshAsset storage with two UVs, color, multiple material slots, and nonuniform transform', () => {
    // 1. Editable modeling path: three boxes covering reserved Default slot + Metal + Trim, nonuniform scale, uv0 + uv1.
    const m = model();
    m.box({ size: [0.5, 0.5, 0.5], center: [0, 2, 0], label: 'base' });
    m.box({ size: [1, 1, 1], center: [-1, 0, 0], label: 'left', material: 'Metal' });
    m.box({ size: [1, 1, 1], center: [1, 0, 0], label: 'right', material: 'Trim' });
    m.transform(sel.all(), scaleMatrix([2, 0.5, 1.5], [0, 0, 0]), { pivot: [0, 0, 0] });
    m.uv.project({ mode: 'box', scale: 1, channel: 'uv0' });
    m.uv.project({ mode: 'box', scale: 0.5, channel: 'uv1' });

    // Also attach vertex color on a cloned EditMesh to exercise full position+normal+uv+tangent+uv1+color convergence.
    const edit = m.editMesh.clone();
    for (const f of edit.faces()) {
      for (const h of edit.faceHalves(f)) {
        edit.setCorner('color', h, [0.25, 0.5, 0.75, 1]);
      }
    }

    const exported = exportMesh(edit, {
      normals: { mode: 'flat' },
      attributeStorage: 'interleaved',
    });
    expect(exported.ok).toBe(true);
    if (!exported.ok) return;
    const modelMesh = exported.value.mesh;

    // Interleaved storage keeps zero-byte schema declarations in `attributes` with no duplicate channel buffers.
    expect(modelMesh.attributeStorage).toBe('interleaved');
    expect(modelMesh.vertices.byteLength).toBeGreaterThan(0);
    const attrKeys = Object.keys(modelMesh.attributes);
    expect(attrKeys).toEqual(['position', 'normal', 'uv', 'tangent', 'uv1', 'color']);
    for (const view of Object.values(modelMesh.attributes)) {
      expect(view?.byteLength).toBe(0);
    }

    // Reserved Default slot + Metal + Trim material slots, and separate submesh ranges.
    expect(modelMesh.materialSlots.map((s) => s.slotName)).toEqual(['Default', 'Metal', 'Trim']);
    expect(modelMesh.submeshes.length).toBe(3);

    // Normals remain unit-length after nonuniform scale.
    const normals = copyMeshAttribute(modelMesh, 'normal');
    expect(normals).toBeDefined();
    if (normals !== undefined) {
      for (let i = 0; i < normals.length; i += 3) {
        const len = Math.hypot(
          normals[i] as number,
          normals[i + 1] as number,
          normals[i + 2] as number,
        );
        expect(len).toBeCloseTo(1, 5);
      }
    }

    // 2. Direct array path (`createMeshBuilder`) fed the exact same channels and submeshes.
    const pos = copyMeshAttribute(modelMesh, 'position') as Float32Array;
    const norm = copyMeshAttribute(modelMesh, 'normal') as Float32Array;
    const uv = copyMeshAttribute(modelMesh, 'uv') as Float32Array;
    const tangent = copyMeshAttribute(modelMesh, 'tangent') as Float32Array;
    const uv1 = copyMeshAttribute(modelMesh, 'uv1') as Float32Array;
    const color = copyMeshAttribute(modelMesh, 'color') as Float32Array;
    const builder = createMeshBuilder({
      attributes: { position: pos, normal: norm, uv, tangent, uv1, color },
      indices: modelMesh.indices as Uint32Array,
      materialSlots: modelMesh.materialSlots,
      submeshes: modelMesh.submeshes,
      attributeStorage: 'interleaved',
    });
    const builderMesh = builder.build();
    expect(builderMesh.ok).toBe(true);
    if (!builderMesh.ok) return;
    const directMesh = builderMesh.value;

    // Both paths converge on identical interleaved vertex bytes, zero-byte schema declarations, indices, slots, and submeshes.
    expect(directMesh.attributeStorage).toBe('interleaved');
    expect(Object.keys(directMesh.attributes)).toEqual(attrKeys);
    for (const view of Object.values(directMesh.attributes)) {
      expect(view?.byteLength).toBe(0);
    }
    expect(directMesh.vertices).toEqual(modelMesh.vertices);
    expect(directMesh.indices).toEqual(modelMesh.indices);
    expect(directMesh.materialSlots).toEqual(modelMesh.materialSlots);
    expect(directMesh.submeshes).toEqual(modelMesh.submeshes);

    // 3. `Model.toMesh({ attributeStorage: 'interleaved' })` survives editor mutation and disposal without aliasing.
    const sessionExport = m.toMesh({ normals: { mode: 'flat' }, attributeStorage: 'interleaved' });
    expect(sessionExport.ok).toBe(true);
    if (!sessionExport.ok) return;
    const sessionMesh = sessionExport.value.mesh;
    expect(sessionMesh.attributeStorage).toBe('interleaved');
    for (const view of Object.values(sessionMesh.attributes)) {
      expect(view?.byteLength).toBe(0);
    }
    const vertexSnapshot = Float32Array.from(sessionMesh.vertices);
    const indexSnapshot = sessionMesh.indices?.slice();
    m.transform(sel.all(), [1, 0, 0, 10, 0, 1, 0, 20, 0, 0, 1, 30]);
    m.dispose();
    expect(sessionMesh.vertices).toEqual(vertexSnapshot);
    expect(sessionMesh.indices).toEqual(indexSnapshot);
  });
});
