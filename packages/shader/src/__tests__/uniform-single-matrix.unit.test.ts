import { expect, it } from 'vitest';
import { buildKernelUniformPbrWgsl } from '../kernel/core-pipeline-wgsl.js';
import { resolveFallbackPbrVariantKind } from '../kernel-frame/standard-fallback-uniforms.js';
import type { KernelUniformFallbackDraw } from '../kernel-frame/types.js';

it('keeps the same vertex layout but omits other palette loads and quaternion blending', () => {
  const code = buildKernelUniformPbrWgsl({ skinned: true, singleMatrix: true });
  expect(code).toContain('joints.x');
  expect(code).not.toMatch(/joints\.[yzw]|skin_dq_|weights\.[xyzw]|__FX_TPL/);
  expect(code).toContain('u_skin.state.y');
  const general = buildKernelUniformPbrWgsl({ skinned: true });
  expect(general).toContain('joints.w');
  expect(general).toContain('skin_dq_');
  expect(general).not.toContain('__FX_TPL');
});
it('checks live ownership on retained draws and never mixes shared depth or changes explicit routes', () => {
  const skinMesh: { singleJointMax?: number | undefined; hasExternalVb?: boolean } = {
    singleJointMax: 7,
  };
  const skinPalette = { linearJointCount: 8 };
  const draw = {
    skinned: true,
    skinMesh,
    skinPalette,
    skinJoints: new Float32Array(8 * 16),
  } as KernelUniformFallbackDraw;
  const pick = () => resolveFallbackPbrVariantKind(draw, false, true);
  expect(pick()).toBe('opaque-single-matrix');
  expect(resolveFallbackPbrVariantKind(draw, false, false)).toBe('opaque-skinned');
  expect(resolveFallbackPbrVariantKind(draw, true, true)).toBe('forward-screen-skinned');
  expect(resolveFallbackPbrVariantKind({ ...draw, transparent: true }, false, true)).toBe(
    'opaque-skinned',
  );
  skinPalette.linearJointCount = 7;
  expect(pick()).toBe('opaque-skinned');
  skinPalette.linearJointCount = 0;
  expect(pick()).toBe('opaque-skinned');
  skinPalette.linearJointCount = 8;
  skinMesh.hasExternalVb = true;
  expect(pick()).toBe('opaque-skinned');
  skinMesh.hasExternalVb = false;
  expect(pick()).toBe('opaque-single-matrix');
  skinMesh.singleJointMax = undefined;
  expect(pick()).toBe('opaque-skinned');
});
