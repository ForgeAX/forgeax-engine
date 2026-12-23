import { createBoxGeometry } from '@forgeax/engine-geometry';
import { expect, it } from 'vitest';
import { createDynamicGeometryLifecycle } from '../publication/dynamic-geometry';

const mesh = createBoxGeometry(1, 1, 1).unwrap();
const world = {};
const ordering = { world, fixedStep: 1 };
const input = (entity: number) => ({ world, entity, mesh, revision: 1 });

it('counts a complete 64-member preparation once without allowing partial admission', () => {
  const lifecycle = createDynamicGeometryLifecycle(1);
  const group = lifecycle
    .prepareCandidates(
      Array.from({ length: 64 }, (_, i) => input(i)),
      1,
    )
    .unwrap();
  expect(lifecycle.acceptCandidates(group.slice(1), ordering).ok).toBe(false);
  const blocked = lifecycle.prepare(input(64), 1);
  expect(blocked).toMatchObject({
    ok: false,
    error: { detail: { reason: 'retained-count', actual: 1 } },
  });
  expect(lifecycle.acceptCandidates(group, ordering).unwrap()).toHaveLength(64);
  lifecycle.dispose();
});

it('enforces the member limit on independently prepared candidates', () => {
  const lifecycle = createDynamicGeometryLifecycle(1, undefined, { maxRetainedCandidates: 2 });
  const individual = [input(0), input(1)].map((item) => lifecycle.prepare(item, 1).unwrap());
  expect(lifecycle.acceptCandidates(individual, ordering)).toMatchObject({
    ok: false,
    error: { detail: { reason: 'batch-count', limit: 1 } },
  });
  expect(lifecycle.acceptCandidates(individual.slice(0, 1), ordering).ok).toBe(true);
  lifecycle.dispose();
});

it('reports whether the requested mesh alone fits the byte budget', () => {
  const lifecycle = createDynamicGeometryLifecycle(32, 1);
  const result = lifecycle.prepare(input(1), 1);
  if (result.ok) throw new Error('Mesh unexpectedly fit in a single byte');
  expect(result.error.detail).toMatchObject({
    reason: 'mesh-bytes',
    actual: { candidateBytes: result.error.detail.requested, maxMeshBytes: 1, meshBytes: 0 },
  });
  lifecycle.dispose();
});
