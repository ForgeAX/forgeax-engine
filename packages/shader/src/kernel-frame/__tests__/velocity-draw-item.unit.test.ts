import { describe, expect, it } from 'vitest';
import { assembleVelocityDrawItem } from '../features/temporal-upscaler-host-bridge-helpers.js';
import type { BufferId, SamplerId, TextureId } from '../kernel-primitives.js';

describe('velocity draw recording', () => {
  const mesh = {
    meshId: 2,
    vertexCount: 4,
    indexCount: 6,
    isUint32Index: false,
    vertexStrideBytes: 40,
  };
  const curr = new Float32Array(16);
  const prev = new Float32Array(16);
  it('retains zero-valued overrides and records the complete material and deformation inputs', () => {
    const spec = { key: 'test', code: '', extraParams: new Float32Array(4) };
    const draw = assembleVelocityDrawItem(
      mesh,
      curr,
      prev,
      false,
      true,
      {
        sceneJointOffset: 0,
        currJointsBuf: 4 as BufferId,
        prevJointsBuf: 5 as BufferId,
        jointCount: 12,
        moved: false,
      },
      { spec, materialReplaced: true, hasAnimatedMotion: false },
      0,
      0,
      'none',
      false,
      {
        reactive: 0.5,
        hasPixelAnimation: true,
        materialClass: 0,
        forwardOnlyInDeferred: false,
        alphaCutoff: 0,
        baseColorAlpha: 0,
        alphaMaskTextureId: 6 as TextureId,
        alphaMaskSamplerId: 7 as SamplerId,
        alphaTextureChannel: 0,
      },
    );
    expect(draw).toStrictEqual({
      meshId: 2,
      vertexCount: 4,
      vertexStrideBytes: 40,
      indexCount: 6,
      indexBuf: undefined,
      isUint32: false,
      currModel: curr,
      prevModel: prev,
      renderLayers: 0,
      objectId: 0,
      cullMode: 'none',
      sceneJointOffset: 0,
      currJointsBuf: 4,
      prevJointsBuf: 5,
      jointCount: 12,
      writeVelocity: true,
      motionValid: false,
      reactive: 0.5,
      customSurfaceVelocity: spec,
      hasPixelAnimation: true,
      materialClass: 0,
      forwardOnlyInDeferred: false,
      alphaCutoff: 0,
      baseColorAlpha: 0,
      alphaMaskTextureId: 6,
      alphaSamplerId: 7,
      alphaTextureChannel: 0,
    });
    expect(draw.currModel).toBe(curr);
    expect(draw.prevModel).toBe(prev);
  });
  it('omits optional keys on a rigid position stream', () => {
    const draw = assembleVelocityDrawItem(
      { ...mesh, hasSplitStreams: true },
      curr,
      prev,
      false,
      false,
      undefined,
      undefined,
      undefined,
    );
    expect(draw).toStrictEqual({
      meshId: 2,
      vertexCount: 4,
      indexCount: 6,
      indexBuf: undefined,
      isUint32: false,
      currModel: curr,
      prevModel: prev,
      writeVelocity: false,
      motionValid: true,
      reactive: 0,
    });
  });
});
