import * as geometryPublic from '@forgeax/engine-geometry';
import { describe, expect, it } from 'vitest';
import { createTeapotGeometry } from './teapot.fixture';

const THREE_COMMIT = 'ad005397bbd15b0a9fcd5159c782eba56e1cba2a';
const THREE_SOURCE = 'examples/jsm/geometries/TeapotGeometry.js';

describe('reference Utah teapot fixture (test-only)', () => {
  it('is retired from the public @forgeax/engine-geometry entry', () => {
    expect('createTeapotGeometry' in geometryPublic).toBe(false);
    expect('create2dGeometry' in geometryPublic).toBe(false);
    expect('compute2dBounds' in geometryPublic).toBe(false);
    expect('create2dRingGeometry' in geometryPublic).toBe(false);
    expect('tilesetContribution' in geometryPublic).toBe(false);
    expect('encodeTileBits' in geometryPublic).toBe(false);
    expect('decodeTileBits' in geometryPublic).toBe(false);
  });

  it('emits the pinned topology, unit normals, material slot, and expected bounds', () => {
    const result = createTeapotGeometry(0.8, 18);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const mesh = result.value;
    expect(mesh.kind).toBe('mesh');
    expect(mesh.indices).toBeDefined();
    if (mesh.indices === undefined) return;
    expect(mesh.indices.length).toBe(61776);
    expect(mesh.submeshes[0]?.indexCount).toBe(mesh.indices.length);
    expect(mesh.submeshes[0]?.materialSlot).toBe(0);
    expect(mesh.materialSlots).toEqual([{ slotName: 'Default' }]);
    expect(mesh.attributes.position).toBeDefined();
    expect(mesh.attributes.normal).toBeDefined();
    expect(mesh.attributes.uv).toBeDefined();
    const normals = mesh.attributes.normal as Float32Array;
    for (let i = 0; i < normals.length; i += 3) {
      const len = Math.hypot(
        normals[i] as number,
        normals[i + 1] as number,
        normals[i + 2] as number,
      );
      expect(len).toBeCloseTo(1, 3);
    }
    expect(mesh.aabb?.[0]).toBeCloseTo(-1.5238096, 3);
    expect(mesh.aabb?.[3]).toBeCloseTo(1.7441221, 3);
    expect(mesh.aabb?.[1]).toBeCloseTo(-0.8, 3);
    expect(mesh.aabb?.[4]).toBeCloseTo(0.8, 3);
  });

  it('publishes upstream provenance and license facts', () => {
    const result = createTeapotGeometry();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.provenance).toEqual({
      source: 'three.js',
      commit: THREE_COMMIT,
      path: THREE_SOURCE,
      license: 'MIT',
    });
  });

  it('rejects malformed parameters instead of silently approximating', () => {
    expect(createTeapotGeometry(0, 18).ok).toBe(false);
    expect(createTeapotGeometry(0.8, 1).ok).toBe(false);
    const result = createTeapotGeometry(0.8, 4);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.vertices.length).toBeGreaterThan(4 * 4 * 3);
    expect(result.value.submeshes[0]?.topology).toBe('triangle-list');
  });
});
