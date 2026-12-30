import {
  SCENE_VELOCITY_MASKED_WGSL,
  SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
  SCENE_VELOCITY_SKINNED_WGSL,
  SCENE_VELOCITY_WRITER_WGSL,
} from '@forgeax/engine-shader/feature-scene-velocity';
import {
  assembleVelocityDrawItem,
  resolveMaterialVelocityCullMode,
} from '@forgeax/engine-shader/kernel-frame';
import type { MaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import '../index.js';
import type { BufferId } from '../handles.js';
import {
  buildVelocityDrawsFromGlobalSlabs,
  isNonOpaqueVelocityMaterial,
  resolveOpaqueVelocitySubmeshRanges,
  resolveVelocityCullMode,
} from '../host-bridge/skin-palette-manager.js';

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const MIRRORED_X = new Float32Array([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function evalSkinBranch(
  blended: Float32Array,
  model: Float32Array,
  point: Float32Array,
  skinInLocalSpace: boolean,
): [number, number, number] {
  const m = new Float32Array(16);
  if (skinInLocalSpace) {
    // model * affine(blended)
    const aff = new Float32Array(blended);
    aff[3] = 0;
    aff[7] = 0;
    aff[11] = 0;
    aff[15] = 1;
    for (let col = 0; col < 4; col++) {
      for (let row = 0; row < 4; row++) {
        m[col * 4 + row] =
          (model[row] as number) * (aff[col * 4] as number) +
          (model[4 + row] as number) * (aff[col * 4 + 1] as number) +
          (model[8 + row] as number) * (aff[col * 4 + 2] as number) +
          (model[12 + row] as number) * (aff[col * 4 + 3] as number);
      }
    }
  } else {
    const tx = model[12] as number;
    const ty = model[13] as number;
    const tz = model[14] as number;
    for (let col = 0; col < 3; col++) {
      const bw = blended[col * 4 + 3] as number;
      m[col * 4] = (blended[col * 4] as number) - tx * bw;
      m[col * 4 + 1] = (blended[col * 4 + 1] as number) - ty * bw;
      m[col * 4 + 2] = (blended[col * 4 + 2] as number) - tz * bw;
      m[col * 4 + 3] = 0;
    }
    const bw3 = blended[15] as number;
    m[12] = (blended[12] as number) + tx * (1 - bw3);
    m[13] = (blended[13] as number) + ty * (1 - bw3);
    m[14] = (blended[14] as number) + tz * (1 - bw3);
    m[15] = 1;
  }
  const px = point[0] as number;
  const py = point[1] as number;
  const pz = point[2] as number;
  return [
    (m[0] as number) * px + (m[4] as number) * py + (m[8] as number) * pz + (m[12] as number),
    (m[1] as number) * px + (m[5] as number) * py + (m[9] as number) * pz + (m[13] as number),
    (m[2] as number) * px + (m[6] as number) * py + (m[10] as number) * pz + (m[14] as number),
  ];
}

describe('Scene-velocity prepass cullMode and skinned LBS parity', () => {
  it('resolves material side=1, side=2, doubleSided, default back, and renderState.cullMode precedence', () => {
    expect(resolveMaterialVelocityCullMode(undefined)).toBeUndefined();
    expect(resolveMaterialVelocityCullMode({ values: {} } as unknown as MaterialAsset)).toBe(
      'back',
    );
    expect(
      resolveMaterialVelocityCullMode({ values: { side: 1 } } as unknown as MaterialAsset),
    ).toBe('front');
    expect(
      resolveMaterialVelocityCullMode({ values: { side: 2 } } as unknown as MaterialAsset),
    ).toBe('none');
    expect(
      resolveMaterialVelocityCullMode({
        values: { doubleSided: true },
      } as unknown as MaterialAsset),
    ).toBe('none');
    expect(
      resolveMaterialVelocityCullMode({
        values: { side: 2, doubleSided: true },
        passes: [{ renderState: { cullMode: 'front' } }],
      } as unknown as MaterialAsset),
    ).toBe('front');
  });

  it('preserves explicit back culling and flips mirrored negative-determinant rigid draws', () => {
    expect(resolveVelocityCullMode(undefined, IDENTITY, false)).toBe('back');
    expect(resolveVelocityCullMode('back', IDENTITY, false)).toBe('back');
    expect(resolveVelocityCullMode('front', IDENTITY, false)).toBe('front');
    expect(resolveVelocityCullMode('none', IDENTITY, false)).toBe('none');

    expect(resolveVelocityCullMode('back', MIRRORED_X, false)).toBe('front');
    expect(resolveVelocityCullMode('front', MIRRORED_X, false)).toBe('back');
    expect(resolveVelocityCullMode('none', MIRRORED_X, false)).toBe('none');
    expect(resolveVelocityCullMode('back', MIRRORED_X, true)).toBe('back');
  });

  it('emits explicit cullMode on SceneVelocityDrawItem without double-flipping admitted rows', () => {
    const entries: [number, { readonly meshHandle: number }][] = [
      [1, { meshHandle: 10 }],
      [2, { meshHandle: 11 }],
      [3, { meshHandle: 12 }],
    ];
    const mats = new Map<number, Float32Array>([
      [1, IDENTITY],
      [2, MIRRORED_X],
      [3, MIRRORED_X],
    ]);
    const draws = buildVelocityDrawsFromGlobalSlabs(
      entries,
      () => true,
      (e) => mats.get(e),
      () => undefined,
      (k) => k,
      () => ({ meshId: 1, vertexCount: 3, indexCount: 3, isUint32Index: false }),
      new Map(),
      undefined,
      undefined,
      undefined,
      undefined,
      {
        getCullMode: () => 'back',
        admittedCull: (entity) => (entity === 3 ? 'front' : undefined),
      },
    );
    expect(draws).toHaveLength(3);
    expect(draws[0]?.cullMode).toBe('back');
    expect(draws[1]?.cullMode).toBe('front');
    // The admitted material has already accounted for the negative determinant.
    expect(draws[2]?.cullMode).toBe('front');
  });

  it('resolves independent per-submesh cullMode when admittedCull(submesh) is undefined', () => {
    const mats = new Map<number, MaterialAsset>([
      [1, { values: { side: 0 } } as unknown as MaterialAsset],
      [2, { values: { side: 2 } } as unknown as MaterialAsset],
      [3, { values: { side: 1 } } as unknown as MaterialAsset],
    ]);
    const subs = [
      {
        firstIndex: 0,
        firstElement: 0,
        indexCount: 3,
        elementCount: 3,
        indexed: true,
        materialSlot: 0,
        materialSlotIndex: 0,
      },
      {
        firstIndex: 3,
        firstElement: 3,
        indexCount: 3,
        elementCount: 3,
        indexed: true,
        materialSlot: 1,
        materialSlotIndex: 1,
      },
      {
        firstIndex: 6,
        firstElement: 6,
        indexCount: 3,
        elementCount: 3,
        indexed: true,
        materialSlot: 2,
        materialSlotIndex: 2,
      },
    ];
    const ranges = resolveOpaqueVelocitySubmeshRanges(
      subs,
      undefined,
      [1, 2, 3],
      (h) => mats.get(h),
      () => false,
      undefined,
      (submesh) => (submesh === 0 ? 'front' : undefined),
      MIRRORED_X,
      false,
    );
    expect(ranges).toHaveLength(3);
    expect(ranges?.[0]?.cullMode).toBe('front');
    // Unadmitted submesh 1 keeps double-sided `'none'` instead of inheriting submesh 0's `'front'`.
    expect(ranges?.[1]?.cullMode).toBe('none');
    // Unadmitted submesh 2 has side=1 (`'front'`) flipped to `'back'` by mirrored rigid matrix.
    expect(ranges?.[2]?.cullMode).toBe('back');
  });

  it('matches PBR skin-matrix.wgsl two-branch contract and masks matClass bits cleanly', () => {
    for (const code of [SCENE_VELOCITY_SKINNED_WGSL, SCENE_VELOCITY_SKINNED_UNIFORM_WGSL]) {
      expect(code).toContain('u32(max(raw, 0.0) + 0.5)');
      expect(code).toContain('& 32u) != 0u');
      expect(code).toContain('>> 2u) & 7u');
      expect(code).toContain('u_vel.maskFlags.w > 0.5');
      for (const frame of ['curr', 'prev']) {
        const offset = frame === 'curr' ? 'u32(u_vel.skinBase.x) + ' : '';
        expect(code).toContain(`u_${frame}_joints[${offset}j0] * w.x`);
        expect(code).toContain(`${frame}Skin = u_vel.${frame}Model * affine;`);
        expect(code).toContain(
          `${frame}Blended[3].xyz + translation * (1.0 - ${frame}Blended[3].w)`,
        );
        expect(code).toContain(`let ${frame}World = ${frame}Skin * localPos;`);
      }
    }
    expect(SCENE_VELOCITY_WRITER_WGSL).toContain('(u32(u_vel.maskFlags.z + 0.5) >> 2u) & 7u');
    expect(SCENE_VELOCITY_MASKED_WGSL).toContain('(u32(u_vel.maskFlags.z + 0.5) >> 2u) & 7u');

    // Verify bit 32 (skinInLocalSpace) never corrupts alphaChannel (0..1) or materialClass (2..4).
    const packed = (3 & 3) | ((5 & 7) << 2) | 32;
    expect(packed & 3).toBe(3);
    expect((packed >> 2) & 7).toBe(5);
    expect((packed & 32) !== 0).toBe(true);
  });

  it('matches skin-matrix.wgsl bit-for-bit on Skin.affinePoint=true with 90-deg Y rotation and translation', () => {
    // Entity rotated 90 deg about Y and translated to x=10; blended world-space joint palette
    // already includes the entity world transform, with weight sum 0.5.
    const rotatedWorld = new Float32Array([0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 10, 0, 0, 1]);
    const blended = new Float32Array([0, 0, -0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0, 0, 5, 0, 0, 0.5]);
    const localPoint = new Float32Array([2, 0, 0]);
    const draw = assembleVelocityDrawItem(
      { meshId: 1, vertexCount: 3, indexCount: 3, isUint32Index: false },
      rotatedWorld,
      rotatedWorld,
      false,
      true,
      { currJointsBuf: 1 as BufferId, prevJointsBuf: 2 as BufferId, jointCount: 1, moved: false },
      undefined,
      undefined,
      undefined,
      'back',
      false,
      undefined,
      false,
    );
    expect(draw.currModel).toEqual(rotatedWorld);
    expect(draw.skinInLocalSpace).toBeUndefined();
    const colorPos = evalSkinBranch(blended, rotatedWorld, localPoint, false);
    const velPos = evalSkinBranch(
      blended,
      draw.currModel,
      localPoint,
      draw.skinInLocalSpace === true,
    );
    const wrongDoubleRotated = evalSkinBranch(blended, draw.currModel, localPoint, true);
    expect(velPos).toEqual(colorPos);
    expect(velPos).toEqual([10, 0, -1]);
    expect(wrongDoubleRotated).not.toEqual(colorPos);
  });

  it('excludes cutouts from unmasked depth and retains temporal alpha-hash coverage', () => {
    expect(isNonOpaqueVelocityMaterial({ alphaMode: 'opaque' })).toBe(false);
    expect(isNonOpaqueVelocityMaterial({ alphaMode: 'mask' })).toBe(true);
    expect(isNonOpaqueVelocityMaterial({ values: { alphaCutoff: 0.37 } })).toBe(true);
    expect(isNonOpaqueVelocityMaterial({ values: { alphaCutoff: 0 } })).toBe(false);
    expect(isNonOpaqueVelocityMaterial({ values: { alphaHash: true } })).toBe(false);
    expect(isNonOpaqueVelocityMaterial({ alphaMode: 'mask', values: { alphaHash: true } })).toBe(
      true,
    );
  });
});
