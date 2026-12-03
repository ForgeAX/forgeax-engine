import { bakeClothSurface, bakeFlesh, createMeshBuilder } from '@forgeax/engine/geometry';
import { defineFeature } from '../../lab/feature';

export default defineFeature({
  title: 'Mesh deformation bindings',
  catalog: 'Cloth and flesh mesh deformation',
  kind: 'headless',
  summary: 'Bake one display triangle against a surface cage and a tetrahedral volume.',
  expect:
    'Both assets reference the same display mesh. A point outside a volume fails the volume bake.',
  run(checks) {
    const face = [0, 0, 0, 1, 0, 0, 0, 1, 0];
    const mesh = createMeshBuilder({
      attributes: {
        position: Float32Array.from(face),
        normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
        tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
        uv: Float32Array.of(0, 0, 1, 0, 0, 1),
      },
      indices: Uint16Array.of(0, 1, 2),
    })
      .build()
      .unwrap();
    const guid = '019fb265-1819-7000-8000-00000000c107';
    const cloth = bakeClothSurface(guid, mesh, face, [0, 1, 2], {
      pinnedNodes: [0, 1],
      anchors: { edge: [0, 1] },
      physics: { stretch: { naturalFrequency: 8, dampingRatio: 0.4 }, tensionOnly: true },
    }).unwrap();
    const rest = [...face, 0, 0, 1],
      tet = [0, 1, 2, 3];
    const volume = bakeFlesh(guid, mesh, rest, tet, {
      physics: { solver: 'constraints', cellModel: 'neohookean', youngModulus: 180 },
    }).unwrap();
    checks.equal('shared display signature', volume.meshSignature, cloth.meshSignature);
    checks.equal('one tetrahedron', volume.tetrahedra, tet);
    checks.equal('cloth pins', cloth.pinnedNodes, [0, 1]);
    checks.equal('flesh modulus', volume.physics?.youngModulus, 180);
    checks.equal(
      'outside containment',
      bakeFlesh(
        guid,
        mesh,
        rest.map((v) => v + 1),
        tet,
      ).ok,
      false,
    );
  },
});
