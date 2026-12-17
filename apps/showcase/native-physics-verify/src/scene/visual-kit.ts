import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createMeshBuilder, createPrimitiveMesh } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  Collider,
  ColliderShapeValue,
  PhysicsDebugLines,
  PhysicsWorldResource,
  type PhysicsWorld,
  RigidBody,
  RigidBodyTypeValue,
  registerPhysicsComponents,
} from '@forgeax/engine-physics';
import { registerPhysicsSystems } from '@forgeax/engine-physics-rapier3d';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  PointLight,
  perspective,
} from '@forgeax/engine-render';
import {
  ChildOf,
  Children,
  Cloth,
  debugLines,
  Flesh,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import type { CaseCameraPose } from '../types.ts';

export type RgbaColor = readonly [number, number, number, number];

export const PALETTE = {
  slateFloor: [0.19, 0.23, 0.29, 1.0] as RgbaColor,
  stoneStatic: [0.34, 0.39, 0.46, 1.0] as RgbaColor,
  amberTower: [0.91, 0.62, 0.21, 1.0] as RgbaColor,
  coralImpact: [0.92, 0.31, 0.27, 1.0] as RgbaColor,
  tealDynamic: [0.18, 0.72, 0.68, 1.0] as RgbaColor,
  azureCharacter: [0.24, 0.56, 0.96, 1.0] as RgbaColor,
  emeraldVoxel: [0.22, 0.74, 0.44, 1.0] as RgbaColor,
  violetJoint: [0.64, 0.42, 0.94, 1.0] as RgbaColor,
  crimsonLaser: [0.96, 0.24, 0.38, 1.0] as RgbaColor,
  goldSensor: [0.95, 0.78, 0.22, 1.0] as RgbaColor,
  skyCloth: [0.32, 0.68, 0.95, 1.0] as RgbaColor,
  silverPlate: [0.75, 0.79, 0.85, 1.0] as RgbaColor,
} as const;

export interface PhysicsBoxSpec {
  readonly pos: readonly [number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly color: RgbaColor;
  readonly bodyType?: number;
  readonly rotation?: readonly [number, number, number, number];
  readonly bodyExtra?: Record<string, unknown>;
  readonly colliderExtra?: Record<string, unknown>;
}

export interface PhysicsSphereSpec {
  readonly pos: readonly [number, number, number];
  readonly radius: number;
  readonly color: RgbaColor;
  readonly bodyType?: number;
  readonly bodyExtra?: Record<string, unknown>;
  readonly colliderExtra?: Record<string, unknown>;
}

export interface VisualCaseHarness {
  readonly world: World;
  readonly assets: AssetRegistry;
  readonly physics: PhysicsWorld;
  readonly cubeMesh: number;
  readonly sphereMesh: number;
  readonly cylinderMesh: number;
  readonly cameraEntity: EntityHandle;
  material(color: RgbaColor): number;
  setCamera(pose: CaseCameraPose, aspect?: number): void;
  spawnVisualBox(
    pos: readonly [number, number, number],
    halfExtents: readonly [number, number, number],
    color: RgbaColor,
    rotation?: readonly [number, number, number, number],
  ): EntityHandle;
  spawnVisualSphere(
    pos: readonly [number, number, number],
    radius: number,
    color: RgbaColor,
  ): EntityHandle;
  spawnPhysicsBox(spec: PhysicsBoxSpec): EntityHandle;
  spawnPhysicsSphere(spec: PhysicsSphereSpec): EntityHandle;
  spawnVisualIndexedMesh(
    pos: readonly [number, number, number],
    vertices: Float32Array,
    indices: Uint32Array,
    color: RgbaColor,
  ): EntityHandle;
  readDebugLineFloats(): number;
  composeDebugLines(): Float32Array;
  step(dtSeconds?: number): void;
  dispose(): void;
}

function readVec3At(arr: Float32Array, idx3: number): [number, number, number] {
  return [arr[idx3] ?? 0, arr[idx3 + 1] ?? 0, arr[idx3 + 2] ?? 0];
}

function addVec3At(arr: Float32Array, idx3: number, dx: number, dy: number, dz: number): void {
  arr[idx3] = (arr[idx3] ?? 0) + dx;
  arr[idx3 + 1] = (arr[idx3 + 1] ?? 0) + dy;
  arr[idx3 + 2] = (arr[idx3 + 2] ?? 0) + dz;
}

function normalizeNormalBuffer(normals: Float32Array): Float32Array {
  for (let v = 0; v + 2 < normals.length; v += 3) {
    const [nx, ny, nz] = readVec3At(normals, v);
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-6) {
      normals[v] = nx / len;
      normals[v + 1] = ny / len;
      normals[v + 2] = nz / len;
    } else {
      normals[v + 1] = 1;
    }
  }
  return normals;
}

function computeSmoothNormals(vertices: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(vertices.length);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const ia = (indices[i] ?? 0) * 3;
    const ib = (indices[i + 1] ?? 0) * 3;
    const ic = (indices[i + 2] ?? 0) * 3;
    const [ax, ay, az] = readVec3At(vertices, ia);
    const [bx, by, bz] = readVec3At(vertices, ib);
    const [cx, cy, cz] = readVec3At(vertices, ic);
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    addVec3At(normals, ia, nx, ny, nz);
    addVec3At(normals, ib, nx, ny, nz);
    addVec3At(normals, ic, nx, ny, nz);
  }
  return normalizeNormalBuffer(normals);
}

export function createVisualCaseHarness(
  physics: PhysicsWorld,
  pose: CaseCameraPose,
  existingAssets?: AssetRegistry,
): VisualCaseHarness {
  const assets = existingAssets ?? new AssetRegistry();
  const world = new World({
    assets,
    time: { fixedDeltaSeconds: 1 / 60, maxStepsPerUpdate: 4, maxDeltaSeconds: 0.1 },
  });

  for (const comp of [
    Transform,
    GlobalTransform,
    ChildOf,
    Children,
    Cloth,
    Flesh,
    Camera,
    MeshFilter,
    MeshRenderer,
    PointLight,
    DirectionalLight,
  ]) {
    if (world.components.resolve(comp.name) === undefined) {
      world.components.register(comp).unwrap();
    }
  }
  registerPhysicsComponents(world);
  const teardownTransforms = registerPropagateTransforms(world);
  world.insertResource(PhysicsWorldResource, physics);
  world.insertResource(PhysicsDebugLines, { enabled: true });
  const teardownPhysics = registerPhysicsSystems(world);

  const cubeMesh = assets.create(createPrimitiveMesh('cube').unwrap()).unwrap() as unknown as number;
  const sphereMesh = assets
    .create(createPrimitiveMesh('sphere').unwrap())
    .unwrap() as unknown as number;
  const cylinderMesh = assets
    .create(createPrimitiveMesh('cylinder').unwrap())
    .unwrap() as unknown as number;

  const matCache = new Map<string, number>();
  const material = (color: RgbaColor): number => {
    const key = color.join(',');
    const hit = matCache.get(key);
    if (hit !== undefined) return hit;
    const handle = assets
      .create(Materials.standard({ baseColor: [...color], roughness: 0.55, metallic: 0.08 }))
      .unwrap() as unknown as number;
    matCache.set(key, handle);
    return handle;
  };

  const sunQuat = quat.fromLookAt(quat.create(), [10, 18, 12], [0, 0, 0], [0, 1, 0]);
  world
    .spawn(
      { component: Transform, data: { pos: [10, 18, 12], quat: sunQuat, scale: [1, 1, 1] } },
      { component: DirectionalLight, data: { color: [1.0, 0.98, 0.94], intensity: 2.6 } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [-8, 10, 10], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: PointLight, data: { color: [0.75, 0.86, 1.0], intensity: 320, range: 48 } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [8, 9, -8], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
      { component: PointLight, data: { color: [1.0, 0.9, 0.78], intensity: 240, range: 42 } },
    )
    .unwrap();

  const camQuat = quat.fromLookAt(quat.create(), [...pose.eye], [...pose.target], [0, 1, 0]);
  const cameraEntity = world
    .spawn(
      { component: Transform, data: { pos: [...pose.eye], quat: camQuat, scale: [1, 1, 1] } },
      {
        component: Camera,
        data: perspective({ fov: pose.fovRadians ?? Math.PI / 4, aspect: 16 / 9 }),
      },
    )
    .unwrap();

  return {
    world,
    assets,
    physics,
    cubeMesh,
    sphereMesh,
    cylinderMesh,
    cameraEntity,
    material,
    setCamera(nextPose, aspect = 16 / 9) {
      const q = quat.fromLookAt(quat.create(), [...nextPose.eye], [...nextPose.target], [0, 1, 0]);
      world
        .set(cameraEntity, Transform, {
          pos: [...nextPose.eye],
          quat: q,
          scale: [1, 1, 1],
        })
        .unwrap();
      world
        .set(
          cameraEntity,
          Camera,
          perspective({ fov: nextPose.fovRadians ?? Math.PI / 4, aspect }),
        )
        .unwrap();
    },
    spawnVisualBox(pos, halfExtents, color, rotation = [0, 0, 0, 1]) {
      const mat = material(color);
      return world
        .spawn(
          {
            component: Transform,
            data: {
              pos: [...pos],
              quat: [...rotation],
              scale: [halfExtents[0] * 2, halfExtents[1] * 2, halfExtents[2] * 2],
            },
          },
          { component: MeshFilter, data: { assetHandle: cubeMesh as never } },
          { component: MeshRenderer, data: { materials: [mat as never] } },
        )
        .unwrap();
    },
    spawnVisualSphere(pos, radius, color) {
      const mat = material(color);
      return world
        .spawn(
          {
            component: Transform,
            data: { pos: [...pos], quat: [0, 0, 0, 1], scale: [radius, radius, radius] },
          },
          { component: MeshFilter, data: { assetHandle: sphereMesh as never } },
          { component: MeshRenderer, data: { materials: [mat as never] } },
        )
        .unwrap();
    },
    spawnPhysicsBox(spec) {
      const mat = material(spec.color);
      const hx = spec.halfExtents[0];
      const hy = spec.halfExtents[1];
      const hz = spec.halfExtents[2];
      return world
        .spawn(
          {
            component: Transform,
            data: {
              pos: [...spec.pos],
              quat: [...(spec.rotation ?? [0, 0, 0, 1])],
              scale: [hx * 2, hy * 2, hz * 2],
            },
          },
          { component: MeshFilter, data: { assetHandle: cubeMesh as never } },
          { component: MeshRenderer, data: { materials: [mat as never] } },
          {
            component: RigidBody,
            data: {
              type: spec.bodyType ?? RigidBodyTypeValue.dynamic,
              mass: 1,
              ...(spec.bodyExtra ?? {}),
            },
          },
          {
            component: Collider,
            data: {
              shape: ColliderShapeValue.cuboid,
              halfExtents: [0.5, 0.5, 0.5],
              ...(spec.colliderExtra ?? {}),
            },
          },
        )
        .unwrap();
    },
    spawnPhysicsSphere(spec) {
      const mat = material(spec.color);
      const r = spec.radius;
      return world
        .spawn(
          {
            component: Transform,
            data: { pos: [...spec.pos], quat: [0, 0, 0, 1], scale: [r, r, r] },
          },
          { component: MeshFilter, data: { assetHandle: sphereMesh as never } },
          { component: MeshRenderer, data: { materials: [mat as never] } },
          {
            component: RigidBody,
            data: {
              type: spec.bodyType ?? RigidBodyTypeValue.dynamic,
              mass: 1,
              ...(spec.bodyExtra ?? {}),
            },
          },
          {
            component: Collider,
            data: {
              shape: ColliderShapeValue.sphere,
              radius: 1,
              ...(spec.colliderExtra ?? {}),
            },
          },
        )
        .unwrap();
    },
    spawnVisualIndexedMesh(pos, vertices, indices, color) {
      const vCount = vertices.length / 3;
      const normals = computeSmoothNormals(vertices, indices);
      const tangents = Float32Array.from({ length: vCount * 4 }, (_, i) =>
        i % 4 === 0 || i % 4 === 3 ? 1 : 0,
      );
      const uvs = Float32Array.from({ length: vCount * 2 }, (_, i) =>
        i % 2 === 0 ? (vertices[(i / 2) * 3] ?? 0) * 0.25 : (vertices[(i / 2) * 3 + 2] ?? 0) * 0.25,
      );
      const built = createMeshBuilder({
        attributes: {
          position: Float32Array.from(vertices),
          normal: normals,
          tangent: tangents,
          uv: uvs,
        },
        indices: Uint32Array.from(indices),
      })
        .build()
        .unwrap();
      const meshHandle = assets.create(built).unwrap();
      const mat = material(color);
      return world
        .spawn(
          { component: Transform, data: { pos: [...pos], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [mat as never] } },
        )
        .unwrap();
    },
    readDebugLineFloats() {
      return debugLines(world).floatCount;
    },
    composeDebugLines() {
      const layers = debugLines(world);
      const out = new Float32Array(layers.floatCount);
      layers.compose(out);
      return out;
    },
    step(dtSeconds = 1 / 60) {
      world.update(dtSeconds).unwrap();
    },
    dispose() {
      teardownPhysics();
      teardownTransforms();
    },
  };
}

export function countNonFiniteTransforms(world: World, entities: readonly EntityHandle[]): number {
  let bad = 0;
  for (const e of entities) {
    const res = world.get(e, Transform);
    if (!res.ok) continue;
    const t = res.value;
    for (let i = 0; i < 3; i++) {
      if (!Number.isFinite(t.pos[i]) || !Number.isFinite(t.scale[i])) bad += 1;
    }
    for (let i = 0; i < 4; i++) {
      if (!Number.isFinite(t.quat[i])) bad += 1;
    }
  }
  return bad;
}
