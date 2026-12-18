import type {
  KernelStandardCameraInput,
  KernelStandardLightInput,
} from '@forgeax/engine-shader/kernel-srp';
import { describe, expect, it } from 'vitest';
import {
  KERNEL_CLUSTER_HEADER_WORDS,
  KERNEL_CLUSTER_TEXTURE_WIDTH,
  KernelClusterLightingBuilder,
  resolveClusterCameraNearFar,
} from '../pipeline/cluster-lighting.js';
import { OP_SET_CLUSTER_DATA, SceneDeltaWriter } from '../scene-delta.js';

function makePerspectiveReverseZ(
  fovY: number,
  aspect: number,
  near: number,
  far: number,
): Float32Array {
  const f = 1 / Math.tan(fovY * 0.5);
  const invRange = 1 / (far - near);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = near * invRange;
  m[11] = -1;
  m[14] = near * far * invRange;
  return m;
}

function makeOrthoReverseZ(
  left: number,
  right: number,
  bottom: number,
  top: number,
  near: number,
  far: number,
): Float32Array {
  const m = new Float32Array(16);
  m[0] = 2 / (right - left);
  m[5] = 2 / (top - bottom);
  m[10] = 1 / (far - near);
  m[12] = -(right + left) / (right - left);
  m[13] = -(top + bottom) / (top - bottom);
  m[14] = far / (far - near);
  m[15] = 1;
  return m;
}

function makeIdentityView(camZ = 0): Float32Array {
  const m = new Float32Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[14] = -camZ;
  m[15] = 1;
  return m;
}

describe('KernelClusterLightingBuilder', () => {
  it('extracts near/far accurately for Reverse-Z perspective and orthographic cameras', () => {
    const persp = makePerspectiveReverseZ(Math.PI / 3, 16 / 9, 0.25, 250);
    const [pNear, pFar] = resolveClusterCameraNearFar({ proj: persp });
    expect(pNear).toBeCloseTo(0.25, 3);
    expect(pFar).toBeCloseTo(250, 1);

    const ortho = makeOrthoReverseZ(-2, 2, -2, 2, 0.1, 20);
    const [oNear, oFar] = resolveClusterCameraNearFar({ proj: ortho });
    expect(oNear).toBeCloseTo(0.1, 3);
    expect(oFar).toBeCloseTo(20, 2);
  });

  it('bins 256 local lights on an orthographic 16x16 grid with zero dropped lights and packs both storage and WebGL2 texture tables', () => {
    const builder = new KernelClusterLightingBuilder();
    const view = makeIdentityView(4);
    const proj = makeOrthoReverseZ(-1, 1, -1, 1, 0.1, 10);
    const camera: KernelStandardCameraInput = {
      position: [0, 0, 4],
      target: [0, 0, 0],
      view,
      proj,
      near: 0.1,
      far: 10,
      projection: 'orthographic',
    };

    const lights: KernelStandardLightInput[] = [
      {
        kind: 'directional',
        direction: [0, -1, 0],
        color: [1, 1, 1],
        intensity: 1,
      },
    ];
    const cols = 16;
    const pitch = 2 / cols;
    for (let i = 0; i < 256; i++) {
      const x = -1 + pitch * ((i % cols) + 0.5);
      const y = 1 - pitch * (Math.floor(i / cols) + 0.5);
      lights.push({
        kind: 'point',
        position: [x, y, pitch * 0.3],
        color: [1, 0.9, 0.8],
        intensity: 4 * pitch * pitch,
        range: pitch * 0.7,
      });
    }

    const stats = builder.build(lights, camera, 256, 256, 1024);
    expect(stats.active).toBe(true);
    expect(stats.requestedLocalLights).toBe(256);
    expect(stats.admittedLocalLights).toBe(256);
    expect(stats.droppedLocalLights).toBe(0);
    expect(stats.directionalCount).toBe(1);
    expect(stats.occupied).toBeGreaterThan(0);
    expect(stats.indexCount).toBeGreaterThanOrEqual(256);
    expect(stats.clusterEntryCapK).toBeNull();
    expect(stats.droppedClusterEntries).toBe(0);

    const storage = builder.getStorageWords();
    expect(storage.length).toBeGreaterThan(KERNEL_CLUSTER_HEADER_WORDS);
    expect(storage[0]).toBe(16);
    expect(storage[1]).toBe(9);
    expect(storage[2]).toBe(24);
    expect(storage[10]).toBe(1); // directional count
    const dirOffset = storage[9] ?? 0;
    expect(storage[dirOffset]).toBe(0); // directional light is at index 0 in s_lights

    const fbMeta = builder.packFallbackTexture(lights);
    expect(fbMeta.active).toBe(true);
    expect(fbMeta.width).toBe(KERNEL_CLUSTER_TEXTURE_WIDTH);
    expect(fbMeta.height).toBeGreaterThanOrEqual(1);
    expect(fbMeta.dirCount).toBe(1);
    const bytes = builder.getFallbackTextureBytes(fbMeta.height);
    expect(bytes.byteLength).toBe(KERNEL_CLUSTER_TEXTURE_WIDTH * fbMeta.height * 16);
  });

  it('culls zero-radiance and channel-0 lights to zero occupied clusters', () => {
    const builder = new KernelClusterLightingBuilder();
    const view = makeIdentityView(4);
    const proj = makePerspectiveReverseZ(Math.PI / 3, 1, 0.1, 100);
    const camera: KernelStandardCameraInput = {
      position: [0, 0, 4],
      target: [0, 0, 0],
      view,
      proj,
      near: 0.1,
      far: 100,
    };
    const lights: KernelStandardLightInput[] = [
      { kind: 'point', position: [0, 0, 0], color: [1, 1, 1], intensity: 0, range: 5 },
      { kind: 'point', position: [0, 0, 0], color: [0, 0, 0], intensity: 5, range: 5 },
      {
        kind: 'point',
        position: [0, 0, 0],
        color: [1, 1, 1],
        intensity: 5,
        range: 5,
        lightingChannels: 0,
      },
    ];
    const stats = builder.build(lights, camera, 128, 128, 1024);
    expect(stats.active).toBe(true);
    expect(stats.requestedLocalLights).toBe(3);
    expect(stats.admittedLocalLights).toBe(3);
    expect(stats.occupied).toBe(0);
    expect(stats.indexCount).toBe(0);
  });

  it('encodes OP_SET_CLUSTER_DATA in SceneDeltaWriter', () => {
    const writer = new SceneDeltaWriter(1024);
    writer.reset(1, 1, 0, 0, 0, 0, 0, 0);
    const payload = new Uint32Array([16, 9, 24, 3456, 0, 0, 0, 16, 6928, 6928, 0, 0, 0, 0, 0, 0]);
    writer.setClusterData(payload);
    const bytes = writer.finish();
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(dv.getUint32(24, true)).toBe(1); // op_count
    expect(dv.getUint32(64, true) & 0xffff).toBe(OP_SET_CLUSTER_DATA);
    expect(dv.getUint32(68, true)).toBe(payload.length);
    expect(dv.getUint32(72, true)).toBe(16);
    expect(dv.getUint32(76, true)).toBe(9);
    expect(dv.getUint32(80, true)).toBe(24);
  });
});
