import { expect, it } from 'vitest';
import { DEFAULT_STANDARD_PROFILE, validateRenderProfile } from '../index.js';

it('admits explicit cluster traversal and requires compatible proxy history', () => {
  const profile = {
    ...DEFAULT_STANDARD_PROFILE,
    clusterLod: {
      enabled: true,
      gpuTraversalMode: 'hierarchy-frustum',
      motionHistoryMode: 'rigid-transform',
      cpuSelectionMode: 'tier-proxy',
    },
  } as const;
  expect(validateRenderProfile(profile)).toBeUndefined();
  expect(
    validateRenderProfile({ ...profile, clusterLod: { gpuTraversalMode: 'flat' } }),
  ).toBeUndefined();
  expect(
    validateRenderProfile({ ...profile, clusterLod: { cpuSelectionMode: 'tier-proxy' } }),
  ).toContain('rigid-transform');
  for (const key of [
    'gpuTraversalMode',
    'cpuSelectionMode',
    'motionHistoryMode',
    'profileSelection',
  ]) {
    expect(
      validateRenderProfile({
        ...profile,
        clusterLod: { ...profile.clusterLod, [key]: 'invalid' },
      }),
    ).toContain(key);
  }
});

it('admits two-pass occlusion only with a hierarchical cut', () => {
  const check = (options: object) =>
    validateRenderProfile({
      ...DEFAULT_STANDARD_PROFILE,
      clusterLod: { gpuTraversalMode: 'hierarchy-frustum', twoPassOcclusion: true, ...options },
    });
  expect(check({})).toBeUndefined();
  expect(check({ compactVisibleReferences: true })).toBeUndefined();
  expect(check({ compactVisibleReferences: 1 })).toContain('compactVisibleReferences');
  expect(check({ compactVisibleReferences: true, twoPassOcclusion: false })).toContain(
    'twoPassOcclusion',
  );
  expect(check({ twoPassOcclusion: 1 })).toContain('twoPassOcclusion');
  expect(check({ gpuTraversalMode: 'flat' })).toContain('hierarchy-frustum');
});

it('allows a cut boundary without profiling and rejects conflicting layouts', () => {
  const check = (clusterLod: object) =>
    validateRenderProfile({ ...DEFAULT_STANDARD_PROFILE, clusterLod });
  expect(check({ splitSelectionCut: true })).toBeUndefined();
  expect(check({ splitSelectionCut: false, profileSelection: true })).toBeUndefined();
  expect(check({ splitSelectionCut: 'true' })).toContain('splitSelectionCut');
  expect(check({ splitSelectionCut: true, profileSelection: true })).toContain('profileSelection');
});

it('bounds the optional shared index budget to compact two-pass selection', () => {
  const check = (pooledIndexBytesPerRow: number, compactVisibleReferences = true) =>
    validateRenderProfile({
      ...DEFAULT_STANDARD_PROFILE,
      clusterLod: {
        gpuTraversalMode: 'hierarchy-frustum',
        twoPassOcclusion: true,
        compactVisibleReferences,
        pooledIndexBytesPerRow,
      },
    });
  expect(check(16 * 1024 * 1024)).toBeUndefined();
  for (const n of [0, 2, 6, -4, Infinity, 67108868])
    expect(check(n)).toContain('pooledIndexBytesPerRow');
  expect(check(4096, false)).toContain('compactVisibleReferences');
});

it('requires an explicit index pool to share tier headroom', () => {
  const check = (shareTierIndexHeadroom: boolean, pooledIndexBytesPerRow?: number) =>
    validateRenderProfile({
      ...DEFAULT_STANDARD_PROFILE,
      clusterLod: {
        gpuTraversalMode: 'hierarchy-frustum',
        twoPassOcclusion: true,
        compactVisibleReferences: true,
        pooledIndexBytesPerRow,
        shareTierIndexHeadroom,
      },
    });
  expect(check(true)).toContain('pooledIndexBytesPerRow');
  expect(check(false)).toBeUndefined();
  expect(check(true, 16777216)).toBeUndefined();
  expect(
    validateRenderProfile({
      ...DEFAULT_STANDARD_PROFILE,
      clusterLod: { shareTierIndexHeadroom: 1 },
    }),
  ).toContain('shareTierIndexHeadroom');
});
