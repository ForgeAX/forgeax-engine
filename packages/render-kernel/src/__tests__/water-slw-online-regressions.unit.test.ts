import { describe, expect, it } from 'vitest';
import type { KernelStandardPipelineFrame } from '../pipeline/standard-renderer-types.js';
import { packWaterSlwCompositeParams } from '../render-paths/stages/common-passes.js';

function makeMinimalFrame(volumetricFogMaxDist = 240): KernelStandardPipelineFrame {
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  return {
    width: 1280,
    height: 720,
    camera: {
      position: [0, -1.5, 0],
      near: 0.1,
      far: 1000,
      viewProj: identity,
    },
    lights: [],
    volumetricFogMaxDist,
  } as unknown as KernelStandardPipelineFrame;
}

describe('SLW composite params online regressions', () => {
  it('keeps u32[56] (cameraIsUnderWater) = 0 when waterUnderwater=true while suppressing volFogMaxDist', () => {
    const buf = new ArrayBuffer(64 * 4);
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);
    const invVpScratch = new Float32Array(16);

    packWaterSlwCompositeParams(
      f32,
      u32,
      invVpScratch,
      makeMinimalFrame(240),
      1280,
      720,
      true,
      true,
      false,
      true,
    );

    // Keep cameraIsUnderWater disabled so Snell-window sky transmittance is not tinted dark blue.
    expect(u32[56]).toBe(0);
    // Volumetric fog must still be suppressed when the camera is underwater.
    expect(f32[55]).toBe(0);
    expect(u32[59]).toBe(0);
    expect(u32[57]).toBe(1);
  });

  it('keeps u32[56] = 0 and preserves volFogMaxDist when above water', () => {
    const buf = new ArrayBuffer(64 * 4);
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);
    const invVpScratch = new Float32Array(16);

    packWaterSlwCompositeParams(
      f32,
      u32,
      invVpScratch,
      makeMinimalFrame(240),
      1280,
      720,
      false,
      false,
      false,
      true,
    );

    expect(u32[56]).toBe(0);
    expect(f32[55]).toBe(240);
    expect(u32[59]).toBe(1);
    expect(u32[57]).toBe(0);
  });
});
