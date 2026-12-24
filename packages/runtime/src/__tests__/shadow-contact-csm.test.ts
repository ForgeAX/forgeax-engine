import { mat4, type Vec3, vec3 } from '@forgeax/engine-math';
import {
  computeTexelSnappedCascades,
  createCsmRetainedState,
  createTexelSnappedCsmScratch,
  type KernelStandardCameraInput,
  type KernelStandardLightInput,
  kernelMat4Invert,
  kernelMat4Multiply,
  kernelMat4OrthoReverseZ,
  kernelMat4Perspective,
} from '@forgeax/engine-render-kernel';
import { assert, describe, expect, it } from 'vitest';

interface CsmCameraData {
  readonly world: Float32Array;
  readonly fov: number;
  readonly aspect: number;
  readonly near: number;
  readonly far: number;
  readonly projection: 'perspective' | 'orthographic';
  readonly orthoLeft: number;
  readonly orthoRight: number;
  readonly orthoBottom: number;
  readonly orthoTop: number;
}

function computeDirectionalCsm(
  direction: Vec3,
  cfg: {
    readonly cascadeCount: number;
    readonly splitLambda: number;
    readonly cascadeBlend: number;
    readonly mapSize: number;
    readonly shadowDistance: number;
  },
  cam: CsmCameraData,
) {
  const view = kernelMat4Invert(cam.world, new Float32Array(16));
  const proj =
    cam.projection === 'orthographic'
      ? kernelMat4OrthoReverseZ(
          cam.orthoLeft,
          cam.orthoRight,
          cam.orthoBottom,
          cam.orthoTop,
          cam.near,
          cam.far,
          new Float32Array(16),
        )
      : kernelMat4Perspective(cam.fov, cam.aspect, cam.near, cam.far, new Float32Array(16));
  const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
  const cameraInput: KernelStandardCameraInput = {
    view,
    proj,
    viewProj,
    near: cam.near,
    far: cam.far,
    fov: cam.fov,
    aspect: cam.aspect,
    projection: cam.projection,
    position: [cam.world[12] ?? 0, cam.world[13] ?? 0, cam.world[14] ?? 0],
    clearColor: [0, 0, 0, 1],
    exposure: 1,
    tonemap: 'aces',
  };
  const dl = Math.hypot(direction[0] ?? 0, direction[1] ?? 0, direction[2] ?? 0) || 1;
  const [dx, dy, dz] = [
    (direction[0] ?? 0) / dl,
    (direction[1] ?? -1) / dl,
    (direction[2] ?? 0) / dl,
  ];
  const lightInput: KernelStandardLightInput = {
    id: 1,
    kind: 'directional',
    direction: [dx, dy, dz],
    color: [1, 1, 1],
    intensity: 1,
    castShadow: true,
    cascadeCount: cfg.cascadeCount,
    splitLambda: cfg.splitLambda,
    cascadeBlend: cfg.cascadeBlend,
    shadowDistance: cfg.shadowDistance,
    shadowMapSize: cfg.mapSize,
  };
  const count = cfg.cascadeCount;
  const lightViewProj = Array.from({ length: count }, () => new Float32Array(16));
  const cullVps = Array.from({ length: count }, () => new Float32Array(16));
  const camPos = Array.from({ length: count }, (): [number, number, number] => [0, 0, 0]);
  const masks = new Uint32Array(count);
  const ubos = Array.from({ length: count }, () => new Float32Array(40));
  const retained = createCsmRetainedState();
  const scratch = createTexelSnappedCsmScratch();
  const ok = computeTexelSnappedCascades(
    cameraInput,
    lightInput,
    dx,
    dy,
    dz,
    cfg.mapSize,
    count,
    lightViewProj,
    cullVps,
    camPos,
    masks,
    ubos,
    retained,
    scratch,
  );
  if (!ok) return undefined;
  const splitPlanes = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    splitPlanes[i * 4] = scratch.splits[i] ?? 0;
    splitPlanes[i * 4 + 1] = retained.worldUnitsPerTexel[i] ?? 0;
    splitPlanes[i * 4 + 2] = retained.lightDepthSpan[i] ?? 0;
  }
  return { lightViewProj, splitPlanes };
}

const camera: CsmCameraData = {
  world: mat4.create(),
  fov: Math.PI / 4,
  aspect: 16 / 9,
  near: 0.1,
  far: 100,
  projection: 'perspective',
  orthoLeft: -1,
  orthoRight: 1,
  orthoBottom: -1,
  orthoTop: 1,
};
const config = {
  cascadeCount: 4,
  splitLambda: 0.75,
  cascadeBlend: 0.2,
  mapSize: 2048,
  shadowDistance: 200,
};

describe('directional cascade receiver coverage', () => {
  it('includes an upstream caster behind a camera looking down into its shadow', () => {
    const world = mat4.create();
    mat4.invert(
      world,
      mat4.lookAt(mat4.create(), vec3.create(0, 1, 1), vec3.create(0, 0, 2), vec3.create(0, 1, 0)),
    );
    const result = computeDirectionalCsm(
      vec3.create(0, -1, 1),
      { ...config, shadowDistance: 35 },
      {
        ...camera,
        world,
        fov: Math.PI / 3,
        aspect: 1,
        near: 0.05,
      },
    );
    assert(result);
    const matrix = result.lightViewProj[0];
    assert(matrix);
    const receiver = mat4.transformVec3(vec3.create(), matrix, vec3.create(0, 0, 2));
    const caster = mat4.transformVec3(vec3.create(), matrix, vec3.create(0, 2, 0));
    expect(Math.abs(receiver[0] ?? Number.NaN)).toBeLessThan(1);
    expect(Math.abs(receiver[1] ?? Number.NaN)).toBeLessThan(1);
    expect(receiver[2] ?? Number.NaN).toBeGreaterThan(0);
    expect(receiver[2] ?? Number.NaN).toBeLessThan(1);
    expect(caster[0] ?? Number.NaN).toBeCloseTo(receiver[0] ?? Number.NaN);
    expect(caster[1] ?? Number.NaN).toBeCloseTo(receiver[1] ?? Number.NaN);
    expect(
      caster[2] ?? Number.NaN,
      'caster on the receiver-to-light ray must survive near clipping',
    ).toBeGreaterThanOrEqual(0);
  });
  it('reports the depth span actually used by each projection', () => {
    const result = computeDirectionalCsm(vec3.create(0.18, -0.18, 1), config, camera);
    assert(result);
    for (let index = 0; index < 4; index++) {
      const m = result.lightViewProj[index];
      assert(m);
      const span = 1 / Math.hypot(m[2] ?? Number.NaN, m[6] ?? Number.NaN, m[10] ?? Number.NaN);
      expect(result.splitPlanes[index * 4 + 2]).toBeCloseTo(span, 3);
    }
  });
  it('fits the next cascade over the entire receiver fade band', () => {
    const result = computeDirectionalCsm(vec3.create(1, -1, 0), config, camera);
    assert(result);
    for (let next = 1; next < 4; next++) {
      const fadeStart =
        (result.splitPlanes[(next - 1) * 4] ?? Number.NaN) * (1 - config.cascadeBlend);
      const corners = [fadeStart, result.splitPlanes[next * 4] ?? Number.NaN].flatMap((depth) =>
        [-1, 1].flatMap((x) =>
          [-1, 1].map((y) =>
            vec3.create(
              x * depth * Math.tan(camera.fov / 2) * camera.aspect,
              y * depth * Math.tan(camera.fov / 2),
              -depth,
            ),
          ),
        ),
      );
      const projection = result.lightViewProj[next];
      assert(projection);
      for (const corner of corners) {
        const clip = mat4.transformVec3(vec3.create(), projection, corner);
        expect(Math.abs(clip[0] ?? Number.NaN)).toBeLessThanOrEqual(1.0001);
        expect(Math.abs(clip[1] ?? Number.NaN)).toBeLessThanOrEqual(1.0001);
        expect(clip[2] ?? Number.NaN).toBeGreaterThanOrEqual(-0.0001);
        expect(clip[2] ?? Number.NaN).toBeLessThanOrEqual(1.0001);
      }
    }
  });
});
