import {
  interleavedMesh,
  meshAttributeLayout,
  packVertexAttributes,
  validateMeshPayload,
} from '@forgeax/engine-geometry';
import type { MeshAsset, Result } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { assetStats } from '../asset-budget';
import type { ModelingError } from '../errors';
import { type ModelBoundSelection, model } from '../model';
import { sel } from '../selectors';

describe('R3-01: rolled-back branch version isolation and re-entrant editSnapshot guard', () => {
  it('never reuses a rolled-back branch version for subsequent writes, rejecting stale tokens and snapshots while accepting fresh selections', () => {
    const m = model();
    try {
      m.box({ size: [1, 1, 1], tag: 'base', label: 'chassis', material: 'steel' });
      const baseVersion = m.version;
      expect(baseVersion).toBe(1);

      let staleToken: Result<ModelBoundSelection<'face'>, ModelingError> | undefined;
      let staleSnap: ReturnType<typeof m.readSnapshot> | undefined;
      const rolled = m.try((x) => {
        x.box({
          size: [0.4, 0.6, 0.5],
          center: [-2, 0, 0],
          tag: 'left',
          label: 'left',
          material: 'steel',
        });
        staleSnap = x.readSnapshot();
        staleToken = x.select(sel.tag('left'));
        // Trigger rollback via empty selection
        x.attributes(sel.tag('missing'), { tag: 'failure' });
      });
      expect(rolled.ok).toBe(false);
      expect(m.version).toBe(baseVersion);
      expect(staleToken?.ok).toBe(true);
      if (!staleToken?.ok || staleSnap === undefined) throw new Error('expected branch captures');
      const capturedToken = staleToken.value;
      expect(capturedToken.version).toBe(2);
      expect(staleSnap.version).toBe(2);

      // Immediately after rollback, old token is rejected as stale.
      const beforeAdd = m.try((x) => {
        x.attributes(capturedToken, { material: 'orange' });
      });
      expect(beforeAdd.ok).toBe(false);
      if (!beforeAdd.ok) expect(beforeAdd.error.detail?.reason).toBe('stale-selection');

      // Add a new part on the live branch: version must advance strictly past rolled-back version 2.
      m.box({
        size: [0.4, 0.6, 0.5],
        center: [2, 0, 0],
        tag: 'right',
        label: 'right',
        material: 'steel',
      });
      expect(m.version).toBeGreaterThan(2);

      // Stale token from the rolled-back left branch MUST still be rejected and must NOT paint right!
      const staleAttr = m.try((x) => {
        x.attributes(capturedToken, { material: 'orange' });
      });
      expect(staleAttr.ok).toBe(false);
      if (!staleAttr.ok) expect(staleAttr.error.detail?.reason).toBe('stale-selection');

      // Stale snapshot from the rolled-back left branch MUST be rejected without invoking mutate!
      let mutated = false;
      const staleEdit = m.editSnapshot(
        staleSnap,
        (draft) => {
          mutated = true;
          draft.setPosition(
            draft.faceVertices(capturedToken.ids[0] as number)[0] as number,
            9,
            9,
            9,
          );
        },
        { selection: capturedToken },
      );
      expect(staleEdit.ok).toBe(false);
      expect(mutated).toBe(false);

      // Confirm right part stayed steel (0 orange faces)
      const afterStale = m.readSnapshot();
      const rightFaces = sel.tag('right').evaluate(afterStale);
      expect(rightFaces.length).toBe(6);
      expect(
        rightFaces.filter(
          (f) => afterStale.materialNames[afterStale.fMaterial[f] as number] === 'orange',
        ),
      ).toHaveLength(0);

      // Positive control: a fresh selection at the live version paints right orange.
      const freshToken = m.select(sel.tag('right'));
      expect(freshToken.ok).toBe(true);
      if (!freshToken.ok) throw freshToken.error;
      const freshAttr = m.attributes(freshToken.value, { material: 'orange' });
      expect(freshAttr.status).toBe('ok');
      const afterFresh = m.readSnapshot();
      expect(
        sel
          .tag('right')
          .evaluate(afterFresh)
          .filter((f) => afterFresh.materialNames[afterFresh.fMaterial[f] as number] === 'orange'),
      ).toHaveLength(6);

      // Cross-model selection is rejected too.
      const other = model();
      try {
        other.box({ size: [1, 1, 1], tag: 'other' });
        const otherTok = other.select(sel.tag('other'));
        expect(otherTok.ok).toBe(true);
        if (otherTok.ok) {
          const cross = m.try((x) => {
            x.attributes(otherTok.value, { material: 'blue' });
          });
          expect(cross.ok).toBe(false);
        }
      } finally {
        other.dispose();
      }
    } finally {
      m.dispose();
    }
  });

  it('rejects outer editSnapshot when mutate re-entrantly mutates the live Model, preserving the inner committed state', () => {
    const m = model();
    try {
      m.box({ size: [1, 1, 1], tag: 'base', label: 'chassis', material: 'steel' });
      expect(m.inspect().faces).toBe(6);

      let innerVersion = -1;
      const outer = m.editSnapshot(m.readSnapshot(), () => {
        m.box({
          size: [0.4, 0.6, 0.5],
          center: [2, 0, 0],
          tag: 'new',
          label: 'new',
          material: 'steel',
        });
        innerVersion = m.version;
      });
      expect(outer.ok).toBe(false);
      if (!outer.ok) {
        expect(outer.error.code).toBe('model-precondition');
        expect(outer.error.detail?.reason).toBe('concurrent-mutation');
      }
      expect(m.version).toBe(innerVersion);
      expect(m.inspect().faces).toBe(12);
      expect(m.inspect().tags).toContain('new');
    } finally {
      m.dispose();
    }
  });
});

describe('R3-03: assetStats reads all geometry storage layouts consistently via meshAttributeWindow', () => {
  it('measures plain, interleaved, static-streams, and ArrayBuffer position meshes identically', () => {
    const m = model();
    try {
      m.box({ size: [1, 1, 1], tag: 'box', material: 'steel' });
      m.uv.project({ mode: 'box', scale: 1 });
      const plain = m.toMesh().unwrap().mesh;
      const interleaved = interleavedMesh(plain);
      const posArr = plain.attributes.position as Float32Array;
      const packed = packVertexAttributes(plain.attributes, posArr.length / 3, 'static-streams');
      if (!packed.ok) throw packed.error;
      const staticStreams: MeshAsset = {
        ...plain,
        attributeStorage: 'static-streams',
        vertices: packed.value.vertices,
        attributes: meshAttributeLayout(plain.attributes),
      };
      const posBuf = posArr.slice().buffer;
      const arrayBufPos: MeshAsset = {
        ...plain,
        attributes: { ...plain.attributes, position: posBuf },
      };

      const expectedVertices = posArr.length / 3;
      expect(expectedVertices).toBeGreaterThan(0);

      for (const [id, mesh] of [
        ['plain', plain],
        ['interleaved', interleaved],
        ['static-streams', staticStreams],
        ['array-buffer', arrayBufPos],
      ] as const) {
        expect(validateMeshPayload(mesh)).toBeNull();
        const light = assetStats([{ id, mesh }]);
        expect(light.ok, id).toBe(true);
        if (!light.ok) throw light.error;
        expect(light.value.vertices, id).toBe(expectedVertices);
        expect(light.value.triangles, id).toBe(12);
        expect(light.value.rawBytes, id).toBe(
          plain.vertices.byteLength + (plain.indices?.byteLength ?? 0),
        );

        const withUv = assetStats([{ id, mesh }], { uvGridSize: 64 });
        expect(withUv.ok, `${id} uv`).toBe(true);
        if (!withUv.ok) throw withUv.error;
        expect(withUv.value.vertices, `${id} uv`).toBe(expectedVertices);
        expect(withUv.value.degenerateTriangles, `${id} uv`).toBe(0);
        expect(withUv.value.uvDegenerateTriangles, `${id} uv`).toBe(0);
      }
    } finally {
      m.dispose();
    }
  });
});
