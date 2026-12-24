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
  for (const key of ['gpuTraversalMode', 'cpuSelectionMode', 'motionHistoryMode']) {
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
  expect(check({ twoPassOcclusion: 1 })).toContain('twoPassOcclusion');
  expect(check({ gpuTraversalMode: 'flat' })).toContain('hierarchy-frustum');
});
