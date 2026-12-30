import type {
  KernelStandardCameraInput,
  KernelStandardLightInput,
  KernelViewUniform,
} from '@forgeax/engine-shader/kernel-frame';
import {
  FALLBACK_SCENE_UBO_FLOATS,
  kernelMat4Multiply,
  packFallbackSceneUniform,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import { err, KernelError, ok } from '../errors.js';
import type { DynamicTextureId } from '../handles.js';
import {
  KERNEL_CLUSTER_HEADER_WORDS,
  KERNEL_CLUSTER_TEXTURE_WIDTH,
  KernelClusterLightingBuilder,
  resolveClusterCameraNearFar,
} from '../pipeline/cluster-lighting.js';
import { StandardClusterLightingController } from '../pipeline/standard-renderer-cluster.js';
import type { StandardRendererPassHost } from '../pipeline/standard-renderer-pass-host.js';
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
  it('keeps the primary directional first, preserves source slots and separates locals with or without grid culling', () => {
    const builder = new KernelClusterLightingBuilder();
    const view = makeIdentityView(4);
    const proj = makeOrthoReverseZ(-1, 1, -1, 1, 0.1, 10);
    const camera: KernelStandardCameraInput = {
      position: [0, 0, 4],
      viewProj: kernelMat4Multiply(proj, view, new Float32Array(16)),
      view,
      proj,
      near: 0.1,
      far: 10,
      projection: 'orthographic',
    };
    const lamp = {
      id: 1,
      kind: 'point',
      position: [0, 0, 0],
      range: 100,
      color: [1, 1, 1],
      intensity: 1,
    } as const;
    const fill = { ...lamp, id: 2, kind: 'directional', direction: [0, -1, 0] } as const;
    const sun = { ...fill, id: 4, castShadow: true };
    const lights: KernelStandardLightInput[] = [
      lamp,
      fill,
      { ...lamp, id: 3, kind: 'spot' },
      sun,
      { ...fill, id: 5 },
    ];
    const grid = { x: 1, y: 1, z: 1 };
    for (const flat of [false, true, false]) {
      const stats = builder.build(lights, camera, 64, 64, 32, grid, flat);
      const data = builder.getStorageWords();
      expect(stats.active).toBe(!flat);
      expect(Array.from(data.slice(data[9], (data[9] ?? 0) + (data[10] ?? 0)))).toEqual([3, 1, 4]);
      expect(Array.from(data.slice(data[8], (data[8] ?? 0) + (data[3] ?? 0)))).toEqual([0, 2]);
      if (!flat) {
        const plan = builder.packFallbackTexture(lights);
        const words = builder.getFallbackTextureBytes(plan.height);
        const indices = new Uint32Array(words.buffer, words.byteOffset + 4 * plan.dirWordOffset, 3);
        expect(Array.from(indices)).toEqual([3, 1, 4]);
      }
    }
    builder.build(lights, camera, 64, 64, 0, grid);
    const capped = builder.getStorageWords();
    expect(capped[3]).toBe(0);
    expect(Array.from(capped.slice(16))).toEqual([3, 1, 4]);
    builder.build([fill], camera, 64, 64);
    expect(Array.from(builder.getStorageWords().slice(16))).toEqual([0]);
    builder.build([], camera, 64, 64);
    expect(builder.getStorageWords()[10]).toBe(0);
    expect(builder.getStorageWords()).toHaveLength(KERNEL_CLUSTER_HEADER_WORDS);
  });

  it('reserves a direct uniform row for a primary beyond the 32-light limit', () => {
    const view = makeIdentityView(4);
    const point = { kind: 'point', intensity: 1, color: [0, 0, 1] } as const;
    const lights: KernelStandardLightInput[] = Array.from({ length: 35 }, (_, id) => ({
      ...point,
      id,
    }));
    lights.push({ id: 35, kind: 'directional', castShadow: true, intensity: 8, color: [1, 0, 0] });
    const ubo = new Float32Array(FALLBACK_SCENE_UBO_FLOATS);
    packFallbackSceneUniform(
      ubo,
      { width: 32, height: 32, camera: { viewProj: view, position: [0, 0, 4] }, lights },
      undefined,
    );
    expect(ubo[27]).toBe(32);
    expect(ubo[136 + 12]).toBe(0);
    expect(ubo[136 + 7]).toBe(8);
    expect(ubo[136 + 16 + 12]).toBe(1);
  });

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

  it('derives proj from viewProj * inv(view) when camera.proj is omitted and stays inactive on missing or singular view', () => {
    const view = makeIdentityView(30);
    const proj = makePerspectiveReverseZ((40 * Math.PI) / 180, 1, 0.1, 100);
    const viewProj = new Float32Array(16);
    for (let col = 0; col < 4; col++) {
      for (let row = 0; row < 4; row++) {
        viewProj[col * 4 + row] =
          (proj[row] ?? 0) * (view[col * 4] ?? 0) +
          (proj[4 + row] ?? 0) * (view[col * 4 + 1] ?? 0) +
          (proj[8 + row] ?? 0) * (view[col * 4 + 2] ?? 0) +
          (proj[12 + row] ?? 0) * (view[col * 4 + 3] ?? 0);
      }
    }
    const lights: KernelStandardLightInput[] = [
      { kind: 'point', position: [0, 0, 0.35], color: [1, 1, 1], intensity: 3, range: 0.6 },
      { kind: 'point', position: [2.5, -2.5, 0.35], color: [0, 1, 1], intensity: 3, range: 0.6 },
    ];

    const explicitBuilder = new KernelClusterLightingBuilder();
    const explicitStats = explicitBuilder.build(
      lights,
      { viewProj, view, proj, position: [0, 0, 30] },
      512,
      512,
      1024,
    );
    const derivedBuilder = new KernelClusterLightingBuilder();
    const derivedStats = derivedBuilder.build(
      lights,
      { viewProj, view, position: [0, 0, 30] },
      512,
      512,
      1024,
    );

    expect(derivedStats.active).toBe(true);
    expect(derivedStats.occupied).toBe(explicitStats.occupied);
    expect(derivedStats.indexCount).toBe(explicitStats.indexCount);
    const explicitFb = explicitBuilder.packFallbackTexture(lights);
    const derivedFb = derivedBuilder.packFallbackTexture(lights);
    expect(derivedFb.near).toBeCloseTo(explicitFb.near, 3);
    expect(derivedFb.far).toBeCloseTo(explicitFb.far, 1);

    const noViewStats = derivedBuilder.build(lights, { viewProj, position: [0, 0, 30] }, 512, 512);
    expect(noViewStats.active).toBe(false);

    const singularView = new Float32Array(16);
    const singularStats = derivedBuilder.build(
      lights,
      { viewProj, view: singularView, position: [0, 0, 30] },
      512,
      512,
    );
    expect(singularStats.active).toBe(false);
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

  it('bins bounded RectAreaLights into overlapping clusters while keeping unbounded RectAreaLights global', () => {
    const view = makeIdentityView(10);
    const proj = makePerspectiveReverseZ(Math.PI / 3, 16 / 9, 0.1, 100);
    const camera: KernelStandardCameraInput = {
      position: [0, 0, 10],
      target: [0, 0, 0],
      view,
      proj,
      near: 0.1,
      far: 100,
    };
    const boundedBuilder = new KernelClusterLightingBuilder();
    const boundedStats = boundedBuilder.build(
      [
        {
          kind: 'rect',
          position: [0, 0, 5],
          direction: [0, 0, -1],
          color: [1, 0.9, 0.8],
          intensity: 4,
          rectWidth: 1,
          rectHeight: 1,
          rectRange: 2.0,
        },
      ],
      camera,
      1280,
      720,
      1024,
    );
    expect(boundedStats.active).toBe(true);
    expect(boundedStats.occupied).toBeGreaterThan(0);
    expect(boundedStats.occupied).toBeLessThan(16 * 9 * 24);

    // A bounded RectAreaLight far outside the frustum must cull to zero clusters
    const offscreenBuilder = new KernelClusterLightingBuilder();
    const offscreenStats = offscreenBuilder.build(
      [
        {
          kind: 'rect',
          position: [80, 0, 5],
          direction: [0, 0, -1],
          color: [1, 1, 1],
          intensity: 4,
          rectWidth: 1,
          rectHeight: 1,
          rectRange: 2.0,
        },
      ],
      camera,
      1280,
      720,
      1024,
    );
    expect(offscreenStats.occupied).toBe(0);

    // An unbounded RectAreaLight (no rectRange) stays global across all clusters
    const unboundedBuilder = new KernelClusterLightingBuilder();
    const unboundedStats = unboundedBuilder.build(
      [
        {
          kind: 'rect',
          position: [0, 0, 5],
          direction: [0, 0, -1],
          color: [1, 1, 1],
          intensity: 4,
          rectWidth: 1,
          rectHeight: 1,
        },
      ],
      camera,
      1280,
      720,
      1024,
    );
    expect(unboundedStats.occupied).toBe(16 * 9 * 24);
  });
});

describe('sampled grid for private volume pipelines', () => {
  it.each([
    true,
    false,
  ])('publishes one table per view and retries rejected uploads with scene groups=%s', (supportsScene4Bgl) => {
    let rejected = true;
    let uploads = 0;
    let created = 0;
    let released = 0;
    const stale = new KernelError({
      code: 'kernel-handle-invalid',
      owner: 'test-grid',
      expected: 'a current texture',
      hint: 'rebuild the sampled table',
    });
    const host = {
      supportsScene4Bgl,
      assets: {
        createDynamicTexture: () => {
          created++;
          return ok(11 as DynamicTextureId);
        },
        uploadDynamicTexture: () => {
          uploads++;
          return rejected ? err(stale) : ok(undefined);
        },
        destroyDynamicTexture: () => {
          released++;
          return ok(undefined);
        },
      },
    } as unknown as StandardRendererPassHost;
    const controller = new StandardClusterLightingController(host);
    const projection = makePerspectiveReverseZ(1, 1, 0.1, 1000);
    const camera: KernelStandardCameraInput = {
      position: [0, 0, 0],
      view: makeIdentityView(),
      viewProj: projection,
      proj: projection,
    };
    const point: KernelStandardLightInput = {
      id: 1,
      kind: 'point',
      color: [1, 1, 1],
      intensity: 3,
      range: 1,
      position: [0, 0, -10],
    };
    const step = (requested: boolean, light = point) => {
      const lights = [light];
      controller.updateForFrame({ camera, lights, width: 32, height: 32 }, 32, 32);
      return controller.prepareVolumeGrid(requested, lights, undefined, {} as KernelViewUniform);
    };
    step(false).unwrap();
    expect(created).toBe(0);
    const fail = step(true);
    expect(!fail.ok && fail.error).toBe(stale);
    expect(controller.volumeLightGrid).toBeUndefined();
    rejected = false;
    step(true).unwrap();
    expect(controller.volumeLightGrid?.active).toBe(true);
    expect(controller.volumeLightGrid?.volumeWordOffset).toBeGreaterThan(0);
    step(true).unwrap();
    expect(uploads).toBe(2);
    step(true, { ...point, volumetricScatteringIntensity: 0.5 }).unwrap();
    expect(uploads).toBe(3);
    expect(created).toBe(1);
    step(false).unwrap();
    expect(controller.volumeLightGrid).toBeUndefined();
    expect(released).toBe(supportsScene4Bgl ? 1 : 0);
    controller.dispose();
    expect(released).toBe(1);
  });
});
