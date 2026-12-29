import { defineSystem, type EntityHandle, Update, type World } from '@forgeax/engine-ecs';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import { INPUT_SNAPSHOT_RESOURCE_KEY, InputFrameStartScan } from '@forgeax/engine-input';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import type { CameraExposure } from '@forgeax/engine-render';
import {
  CAMERA_PROJECTION_ORTHOGRAPHIC,
  CAMERA_PROJECTION_PERSPECTIVE,
  Camera,
  cameraExposureColumns,
  cameraExposureFromColumns,
  DynamicResolution,
  getActiveCamera,
  MeshFilter,
  type RenderSceneBounds,
  setActiveCamera,
} from '@forgeax/engine-render';
import { Children, GlobalTransform, Name, Transform } from '@forgeax/engine-scene';
import type { ExecutionHdrObservationResult } from './execution/types';
import { observeLuminance, type PixelAssetNames, pickPixel } from './observation-pixels';

export interface AppObservation {
  readonly worldIdentity: string;
  readonly executionReport: () => unknown;
  readonly camera: { readonly get: () => unknown; readonly set: (value: unknown) => unknown };
  readonly find: (value: { readonly name?: string; readonly limit?: number }) => unknown;
  readonly focus: (value: unknown) => Promise<unknown>;
  /** Re-assert the observation camera after all World systems and before draw. */
  readonly prepareFrame: () => void;
  /** Return control to the game camera and remove the transient observation camera. */
  readonly release: () => void;
  /**
   * Classify the next presented frame's pre-tonemap scene luminance into EV
   * codes and bloom high-pass classes (below / knee / above threshold).
   */
  readonly luminance: () => Promise<unknown>;
  /** Report entity, mesh, material slot and HDR value visible at one display pixel. */
  readonly pick: (value: unknown) => Promise<unknown>;
}

/** Apply the shared Engine pointer-look rotation to an observation transform. */
export function rotateObservationCamera(
  current: ArrayLike<number>,
  movementX: number,
  movementY: number,
): ReturnType<typeof quat.create> {
  const orientation = quat.rotateAxis(quat.create(), current, [0, 1, 0], -movementX * 0.003);
  quat.rotateAxis(orientation, orientation, [1, 0, 0], -movementY * 0.003);
  return orientation;
}

function rotateVec3ByQuat(
  v: readonly [number, number, number],
  q: ArrayLike<number>,
): [number, number, number] {
  const qx = q[0] ?? 0;
  const qy = q[1] ?? 0;
  const qz = q[2] ?? 0;
  const qw = q[3] ?? 1;
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  return [
    v[0] + qw * tx + (qy * tz - qz * ty),
    v[1] + qw * ty + (qz * tx - qx * tz),
    v[2] + qw * tz + (qx * ty - qy * tx),
  ];
}

function resolveFocusBackDirection(
  pos: ArrayLike<number>,
  q: ArrayLike<number>,
): [number, number, number] {
  const qx = q[0] ?? 0;
  const qy = q[1] ?? 0;
  const qz = q[2] ?? 0;
  const posLen = Math.hypot(pos[0] ?? 0, pos[1] ?? 0, pos[2] ?? 0);
  const rotLen = Math.hypot(qx, qy, qz);
  // Preserve default +Z pull-back when the camera is still at the untouched identity pose.
  if (posLen < 1e-6 && rotLen < 1e-6) return [0, 0, 1];
  const raw = rotateVec3ByQuat([0, 0, 1], q);
  const rawLen = Math.hypot(raw[0], raw[1], raw[2]);
  if (!(rawLen > 1e-6)) return [0, 0, 1];
  const bx = raw[0] / rawLen;
  const by = raw[1] / rawLen;
  const bz = raw[2] / rawLen;
  const fallbackElevationRad = (18 * Math.PI) / 180;
  const levelThreshold = Math.sin((5 * Math.PI) / 180);
  const horiz = Math.hypot(bx, bz);
  if (horiz < 0.05) {
    const upWorld = rotateVec3ByQuat([0, 1, 0], q);
    const upHoriz = Math.hypot(upWorld[0], upWorld[2]);
    const hx = upHoriz > 1e-4 ? upWorld[0] / upHoriz : 0;
    const hz = upHoriz > 1e-4 ? upWorld[2] / upHoriz : 1;
    const cosE = Math.cos(fallbackElevationRad);
    return [hx * cosE, Math.sin(fallbackElevationRad), hz * cosE];
  }
  if (Math.abs(by) < levelThreshold) {
    const hx = bx / horiz;
    const hz = bz / horiz;
    const cosE = Math.cos(fallbackElevationRad);
    return [hx * cosE, Math.sin(fallbackElevationRad), hz * cosE];
  }
  return [bx, by, bz];
}

function finiteVector(value: unknown, length: number): number[] | undefined {
  if (!Array.isArray(value) || value.length < length) return undefined;
  const vector = value.slice(0, length).map(Number);
  return vector.every(Number.isFinite) ? vector : undefined;
}

function jsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object')
    return typeof value === 'bigint' ? String(value) : value;
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>);
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => jsonValue(entry, seen));
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, entry]) => {
      const next = jsonValue(entry, seen);
      return next === undefined || typeof next === 'function' ? [] : [[key, next]];
    }),
  );
}

const CAMERA_LENS_FIELDS = [
  'fov',
  'aspect',
  'near',
  'far',
  'left',
  'right',
  'bottom',
  'top',
] as const;
const POSITIVE_LENS_FIELDS = ['aspect', 'near', 'far'] as const;

function parseCameraLensProjection(projectionValue: unknown): number | undefined {
  if (projectionValue === undefined) return undefined;
  if (projectionValue === 'perspective' || projectionValue === CAMERA_PROJECTION_PERSPECTIVE) {
    return CAMERA_PROJECTION_PERSPECTIVE;
  }
  if (projectionValue === 'orthographic' || projectionValue === CAMERA_PROJECTION_ORTHOGRAPHIC) {
    return CAMERA_PROJECTION_ORTHOGRAPHIC;
  }
  throw new TypeError("camera.set lens.projection expects 'perspective' or 'orthographic'");
}

function validateCameraLensNumericPatch(patch: Record<string, unknown>): void {
  if (patch.fov !== undefined && ((patch.fov as number) <= 0 || (patch.fov as number) >= Math.PI))
    throw new TypeError(
      'camera.set lens.fov expects vertical FOV in radians within (0, Math.PI); convert degrees with deg * Math.PI / 180',
    );
  for (const field of POSITIVE_LENS_FIELDS) {
    if (patch[field] !== undefined && (patch[field] as number) <= 0)
      throw new TypeError(`camera.set lens.${field} expects a positive number`);
  }
  if (
    patch.near !== undefined &&
    patch.far !== undefined &&
    (patch.far as number) <= (patch.near as number)
  )
    throw new TypeError('camera.set lens.far must be greater than lens.near');
}

function parseCameraLensPatch(
  lensInput: unknown,
  exposure: unknown,
): { projection: number | undefined; patch: Record<string, unknown> } {
  if (
    lensInput !== undefined &&
    (lensInput === null || typeof lensInput !== 'object' || Array.isArray(lensInput))
  )
    throw new TypeError('camera.set lens expects an object');
  const lens = lensInput as Record<string, unknown> | undefined;
  const projection = parseCameraLensProjection(lens?.projection);
  const patch: Record<string, unknown> = {};
  for (const field of CAMERA_LENS_FIELDS) {
    const entry = lens?.[field];
    if (entry === undefined) continue;
    if (typeof entry !== 'number' || !Number.isFinite(entry))
      throw new TypeError(`camera.set lens.${field} expects a finite number`);
    patch[field] = entry;
  }
  validateCameraLensNumericPatch(patch);
  if (exposure !== undefined)
    Object.assign(patch, cameraExposureColumns(exposure as CameraExposure));
  return { projection, patch };
}

function findFocusEntity(
  world: World,
  candidate: { readonly name?: string; readonly entity?: unknown },
): EntityHandle {
  let entity = candidate.entity as EntityHandle | undefined;
  if (candidate.name !== undefined) {
    if (entity !== undefined) throw new TypeError('focus expects either name or entity');
    for (const row of world.query({ read: [Name], with: [Transform] }).unwrap()) {
      if (world.get(row.entity, Name).unwrap().value !== candidate.name) continue;
      if (entity !== undefined)
        throw new Error(
          'live-target-ambiguous: multiple entities have this name; use find and an exact reference',
        );
      entity = row.entity;
    }
    if (entity === undefined)
      throw new Error('live-target-not-found: no entity has this exact name; use find');
  }
  if (!Number.isSafeInteger(entity)) throw new TypeError('focus expects an exact name or entity');
  return entity as EntityHandle;
}

async function collectSubtreeBounds(
  world: World,
  renderer: {
    bounds(
      world: World,
      entity: number,
    ): RenderSceneBounds | undefined | Promise<RenderSceneBounds | undefined>;
  },
  root: EntityHandle,
): Promise<{ hasBounds: boolean; min: number[]; max: number[] }> {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const pending = [root];
  const visited = new Set<EntityHandle>();
  let hasBounds = false;
  while (pending.length > 0) {
    const child = pending.pop();
    if (child === undefined || visited.has(child)) continue;
    visited.add(child);
    const bounds = await renderer.bounds(world, child);
    if (bounds !== undefined) {
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis] as number, bounds.min[axis as 0 | 1 | 2]);
        max[axis] = Math.max(max[axis] as number, bounds.max[axis as 0 | 1 | 2]);
      }
      hasBounds = true;
    } else if (world.get(child, MeshFilter).ok)
      throw new Error(
        'live-focus-bounds-unavailable: wait for the selected mesh to be extracted by the renderer',
      );
    const children = world.get(child, Children);
    if (children.ok) for (const next of children.value.entities) pending.push(next as EntityHandle);
  }
  return { hasBounds, min, max };
}

function fittedFocusDistance(
  camera: {
    readonly projection: number;
    readonly aspect: number;
    readonly fov: number;
    readonly near: number;
  },
  radius: number,
): number {
  const orthographic = camera.projection === CAMERA_PROJECTION_ORTHOGRAPHIC;
  if (
    !(camera.aspect > 0) ||
    !Number.isFinite(camera.aspect) ||
    (!orthographic && !(camera.fov > 0 && camera.fov < Math.PI))
  )
    throw new Error(
      'live-camera-invalid-projection: bounds framing requires a valid aspect and projection',
    );
  const halfFov = Math.min(camera.fov / 2, Math.atan(Math.tan(camera.fov / 2) * camera.aspect));
  return orthographic
    ? radius * 2 + Math.max(0.01, camera.near)
    : Math.max(0.01, (radius * 1.1) / Math.sin(halfFov), radius + camera.near);
}

function resolveObservationHistoryVersion(
  candidateCamera: unknown,
  prevVersion: number | undefined,
): number {
  if (
    candidateCamera !== null &&
    typeof candidateCamera === 'object' &&
    !Array.isArray(candidateCamera)
  ) {
    const raw = (candidateCamera as Record<string, unknown>).historyVersion;
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
      return raw >>> 0;
    }
  }
  return ((prevVersion ?? 0) + 1) >>> 0;
}

export function createAppObservation(
  world: World,
  renderer: {
    bounds(
      world: World,
      entity: number,
    ): RenderSceneBounds | undefined | Promise<RenderSceneBounds | undefined>;
  },
  execution: {
    readonly report: () => unknown;
    readonly observeNextHdrFrame?: (options?: {
      readonly signal?: AbortSignal;
    }) => Promise<ExecutionHdrObservationResult>;
  },
  assets?: PixelAssetNames,
): AppObservation {
  let observationSystem: import('@forgeax/engine-ecs').System<readonly []> | undefined;
  const firstCameraEntity = (): EntityHandle | undefined => {
    const cameras = world.query({ with: [Camera, Transform] }).unwrap();
    for (const span of cameras.spans().unwrap()) {
      if (span.length > 0) return span.entities[0] as EntityHandle;
    }
    return undefined;
  };
  const resolveGameCameraEntity = (): EntityHandle | undefined => {
    const active = getActiveCamera(world)?.entity as EntityHandle | undefined;
    if (active !== undefined && world.get(active, Camera).ok && world.get(active, Transform).ok)
      return active;
    // Rendering already falls back to the first camera when ActiveCamera is
    // absent. Observation must use the same rule so authored scene cameras
    // remain inspectable without a separate runtime selection resource.
    return firstCameraEntity();
  };
  let observationEntity: EntityHandle | undefined;
  let gameCameraEntity: EntityHandle | undefined;
  let ownershipInstalled = false;
  const rememberGameCamera = () => {
    const active = getActiveCamera(world)?.entity as EntityHandle | undefined;
    if (
      active !== undefined &&
      active !== observationEntity &&
      world.get(active, Camera).ok &&
      world.get(active, Transform).ok
    )
      gameCameraEntity = active;
  };

  const cameraValue = (entity: EntityHandle): Record<string, unknown> => {
    const value = world.get(entity, Camera);
    if (!value.ok) throw new Error('live-camera-invalid-entity: entity has no Camera');
    const json = jsonValue(value.value);
    if (json === null || typeof json !== 'object' || Array.isArray(json))
      throw new Error('live-camera-invalid-entity: Camera data is not serializable');
    return json as Record<string, unknown>;
  };

  const decomposeUsableWorldMatrix = (
    worldMatrix: Parameters<typeof mat4.decompose>[3],
    localTransform: { readonly pos: ArrayLike<number>; readonly quat: ArrayLike<number> },
  ): Record<string, unknown> | undefined => {
    if (worldMatrix.length < 16) return undefined;
    let nonZero = false;
    let isIdentity = true;
    for (let i = 0; i < 16; i += 1) {
      const m = worldMatrix[i] ?? 0;
      if (m !== 0) nonZero = true;
      const expected = i % 5 === 0 ? 1 : 0;
      if (Math.abs(m - expected) > 1e-6) isIdentity = false;
    }
    const localMoved =
      Math.hypot(
        localTransform.pos[0] ?? 0,
        localTransform.pos[1] ?? 0,
        localTransform.pos[2] ?? 0,
      ) > 1e-6 ||
      Math.hypot(
        localTransform.quat[0] ?? 0,
        localTransform.quat[1] ?? 0,
        localTransform.quat[2] ?? 0,
      ) > 1e-6;
    if (!nonZero || (isIdentity && localMoved)) return undefined;
    const pos = vec3.create();
    const rot = quat.create();
    const scale = vec3.create();
    mat4.decompose(pos, rot, scale, worldMatrix);
    const values = [
      pos[0],
      pos[1],
      pos[2],
      rot[0],
      rot[1],
      rot[2],
      rot[3],
      scale[0],
      scale[1],
      scale[2],
    ];
    if (!values.every(Number.isFinite)) return undefined;
    return {
      pos: [pos[0], pos[1], pos[2]],
      quat: [rot[0], rot[1], rot[2], rot[3]],
      scale: [scale[0], scale[1], scale[2]],
    };
  };

  const transformValue = (entity: EntityHandle): Record<string, unknown> => {
    const value = world.get(entity, Transform);
    if (!value.ok) throw new Error('live-camera-invalid-entity: entity has no Transform');
    const gt = world.get(entity, GlobalTransform);
    const decomposed = gt.ok ? decomposeUsableWorldMatrix(gt.value.world, value.value) : undefined;
    if (decomposed !== undefined) return decomposed;
    return {
      pos: Array.from(value.value.pos),
      quat: Array.from(value.value.quat),
      scale: Array.from(value.value.scale),
    };
  };

  const syncDynamicResolution = (source: EntityHandle, target: EntityHandle) => {
    const drs = world.get(source, DynamicResolution);
    if (!drs.ok) return;
    const data = jsonValue(drs.value);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (world.get(target, DynamicResolution).ok) {
        world.set(target, DynamicResolution, data as never).unwrap();
      } else {
        world.addComponent(target, { component: DynamicResolution, data: data as never }).unwrap();
      }
    }
  };

  /**
   * Observation owns a runtime-only camera entity. Game camera entities are
   * never written by CLI or pointer controls; the last active game camera is
   * restored when the observation lease is released.
   */
  const acquire = (source: EntityHandle): EntityHandle => {
    if (!world.get(source, Camera).ok || !world.get(source, Transform).ok)
      throw new Error('live-camera-invalid-entity: entity does not carry Camera and Transform');
    installOwnershipSystem();
    if (observationEntity === undefined) gameCameraEntity = source;
    if (observationEntity !== undefined) {
      if (observationEntity !== source) {
        gameCameraEntity = source;
        world.set(observationEntity, Camera, cameraValue(source) as never).unwrap();
        world.set(observationEntity, Transform, transformValue(source) as never).unwrap();
        syncDynamicResolution(source, observationEntity);
      }
      setActiveCamera(world, observationEntity, gameCameraEntity);
      return observationEntity;
    }
    observationEntity = world
      .spawn(
        { component: Camera, data: cameraValue(source) as never },
        { component: Transform, data: transformValue(source) as never },
      )
      .unwrap();
    syncDynamicResolution(source, observationEntity);
    setActiveCamera(world, observationEntity, gameCameraEntity);
    return observationEntity;
  };

  const release = (): void => {
    if (observationEntity === undefined) return;
    rememberGameCamera();
    const current = observationEntity;
    observationEntity = undefined;
    if (current !== undefined) world.despawn(current).unwrap();
    const next =
      gameCameraEntity !== undefined && world.get(gameCameraEntity, Camera).ok
        ? gameCameraEntity
        : firstCameraEntity();
    if (next !== undefined) setActiveCamera(world, next);
    gameCameraEntity = undefined;
    if (ownershipInstalled) {
      if (observationSystem !== undefined) world.removeSystem(Update, observationSystem);
      ownershipInstalled = false;
    }
  };

  // A game camera system may select its own camera every frame. Re-assert the
  // explicit observation handoff after the frozen input snapshot is produced,
  // and remove this lease-owned system when control returns to the game.
  function installOwnershipSystem(): void {
    if (ownershipInstalled) return;
    observationSystem = defineSystem({
      name: 'app-observation-camera-ownership',
      queries: [],
      after: [InputFrameStartScan],
      fn: () => {
        const active = observationEntity;
        if (active === undefined) return;
        rememberGameCamera();
        const snapshot = world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)
          ? world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)
          : undefined;
        if (snapshot?.mouse.pointerLocked) {
          const transform = world.get(active, Transform);
          if (transform.ok) {
            const { x, y } = snapshot.mouse.movementDelta;
            const orientation = rotateObservationCamera(transform.value.quat, x, y);
            world.set(active, Transform, { quat: orientation }).unwrap();
          }
        }
        setActiveCamera(world, active, gameCameraEntity);
      },
    });
    world.addSystem(Update, observationSystem).unwrap();
    ownershipInstalled = true;
  }

  const cameraState = (): {
    readonly entity: number;
    readonly control: 'game' | 'observer';
    readonly transform: unknown;
    readonly camera: unknown;
    readonly lens: unknown;
    readonly exposure: CameraExposure;
  } => {
    const active = resolveGameCameraEntity();
    if (active === undefined)
      throw new Error('live-camera-unavailable: no active camera is selected');
    const entity = active as EntityHandle;
    const camera = world.get(entity, Camera);
    const transform = world.get(entity, Transform);
    if (!camera.ok || !transform.ok)
      throw new Error('live-camera-unavailable: active entity is not a camera');
    const lens = {
      projection:
        camera.value.projection === CAMERA_PROJECTION_ORTHOGRAPHIC ? 'orthographic' : 'perspective',
      fov: camera.value.fov,
      aspect: camera.value.aspect,
      near: camera.value.near,
      far: camera.value.far,
      left: camera.value.left,
      right: camera.value.right,
      bottom: camera.value.bottom,
      top: camera.value.top,
    } as const;
    return {
      entity: active,
      control: active === observationEntity ? 'observer' : 'game',
      camera: jsonValue(camera.value),
      lens,
      exposure: cameraExposureFromColumns(camera.value),
      transform: {
        pos: Array.from(transform.value.pos),
        quat: Array.from(transform.value.quat),
        scale: Array.from(transform.value.scale),
      },
    };
  };
  const hasCameraPoseOrLensEdit = (
    candidate: Record<string, unknown>,
    transform: Record<string, unknown> | undefined,
    projection: unknown,
    patch: Record<string, unknown>,
  ): boolean =>
    projection !== undefined ||
    Object.keys(patch).length > 0 ||
    candidate.camera !== undefined ||
    candidate.position !== undefined ||
    candidate.target !== undefined ||
    candidate.rotation !== undefined ||
    candidate.quat !== undefined ||
    transform !== undefined;

  const resolveCameraOrientation = (
    candidate: Record<string, unknown>,
    transform: Record<string, unknown> | undefined,
    position: number[],
  ) => {
    const explicit =
      finiteVector(transform?.quat, 4) ??
      finiteVector(candidate.rotation, 4) ??
      finiteVector(candidate.quat, 4);
    if (explicit !== undefined) return explicit;
    const target = finiteVector(candidate.target, 3);
    if (target === undefined) return undefined;
    const up = finiteVector(candidate.up, 3) ?? [0, 1, 0];
    return quat.fromLookAt(
      quat.create(),
      position as [number, number, number],
      target as [number, number, number],
      up as [number, number, number],
    );
  };

  const setCamera = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object')
      throw new TypeError('camera.set expects an object');
    const candidate = value as Record<string, unknown>;
    const entity =
      candidate.entity === undefined
        ? (observationEntity ?? resolveGameCameraEntity())
        : (candidate.entity as EntityHandle);
    if (entity === undefined)
      throw new Error('live-camera-unavailable: no active camera is selected');
    if (!Number.isSafeInteger(entity)) throw new TypeError('camera.set expects an integer entity');
    if (!world.get(entity, Camera).ok || !world.get(entity, Transform).ok)
      throw new Error('live-camera-invalid-entity: entity does not carry Camera and Transform');
    const transform =
      candidate.transform !== null && typeof candidate.transform === 'object'
        ? (candidate.transform as Record<string, unknown>)
        : undefined;
    const { projection, patch } = parseCameraLensPatch(candidate.lens, candidate.exposure);
    const observed = acquire(entity);
    const prevCamera = world.get(observed, Camera).unwrap();
    if (hasCameraPoseOrLensEdit(candidate, transform, projection, patch)) {
      const nextHistoryVersion = resolveObservationHistoryVersion(
        candidate.camera,
        prevCamera.historyVersion,
      );
      world
        .set(observed, Camera, {
          ...(projection === undefined ? {} : { projection }),
          ...patch,
          historyVersion: nextHistoryVersion,
        } as never)
        .unwrap();
    }
    const position =
      finiteVector(candidate.position, 3) ??
      finiteVector(transform?.pos, 3) ??
      Array.from(world.get(observed, Transform).unwrap().pos);
    const orientation = resolveCameraOrientation(candidate, transform, position);
    const scale = finiteVector(transform?.scale, 3);
    world
      .set(observed, Transform, {
        pos: position as [number, number, number],
        ...(orientation === undefined ? {} : { quat: orientation }),
        ...(scale === undefined ? {} : { scale: scale as [number, number, number] }),
      })
      .unwrap();
    return cameraState();
  };
  const pixels = {
    world,
    ...(execution.observeNextHdrFrame === undefined
      ? {}
      : { observeNextHdrFrame: execution.observeNextHdrFrame }),
    ...(assets === undefined ? {} : { assets }),
    camera: () => {
      const active = resolveGameCameraEntity();
      return active === undefined ? undefined : cameraValue(active);
    },
  };
  return {
    worldIdentity: world.identity,
    executionReport: () => execution.report(),
    luminance: () => observeLuminance(pixels),
    pick: (value) => pickPixel(pixels, value),
    camera: { get: cameraState, set: setCamera },
    find({ name, limit = 20 }) {
      const matches: { entity: number; name: string; position: number[] }[] = [];
      const bound = Math.max(1, Math.min(100, limit));
      const query = world.query({ read: [Name, GlobalTransform] }).unwrap();
      for (const row of query) {
        const entity = row.entity;
        const value = world.get(row.entity, Name).unwrap().value;
        if (name !== undefined && !value.toLowerCase().includes(name.toLowerCase())) continue;
        if (matches.length === bound) return { matches, truncated: true };
        matches.push({
          entity: row.entity,
          name: value,
          position: [
            world[worldRead].getArrayElement(entity, GlobalTransform, 'world', 12) as number,
            world[worldRead].getArrayElement(entity, GlobalTransform, 'world', 13) as number,
            world[worldRead].getArrayElement(entity, GlobalTransform, 'world', 14) as number,
          ],
        });
      }
      return { matches, truncated: false };
    },
    prepareFrame() {
      if (observationEntity !== undefined) {
        rememberGameCamera();
        setActiveCamera(world, observationEntity, gameCameraEntity);
      }
    },
    async focus(value) {
      if (value === null || typeof value !== 'object')
        throw new TypeError('focus expects an object');
      const candidate = value as Record<string, unknown>;
      const entity = findFocusEntity(world, candidate as { name?: string; entity?: unknown });
      const target = world.get(entity, GlobalTransform);
      if (!target.ok) throw new Error('live-focus-invalid-entity: target has no Transform');
      const cameraEntity = Number.isSafeInteger(candidate.camera)
        ? (candidate.camera as EntityHandle)
        : resolveGameCameraEntity();
      if (cameraEntity === undefined)
        throw new Error('live-camera-unavailable: no active camera is selected');
      if (!world.get(cameraEntity, Camera).ok || !world.get(cameraEntity, Transform).ok)
        throw new Error('live-camera-invalid-entity: selected entity has no Camera');
      const { hasBounds, min, max } = await collectSubtreeBounds(world, renderer, entity);
      const center = hasBounds
        ? min.map((lo, axis) => (lo + (max[axis] as number)) / 2)
        : Array.from(target.value.world).slice(12, 15);
      const targetPosition = finiteVector(candidate.target, 3) ?? center;
      const radius = hasBounds
        ? Math.hypot(...min.map((lo, axis) => ((max[axis] as number) - lo) / 2)) +
          Math.hypot(...center.map((v, axis) => v - (targetPosition[axis] ?? 0)))
        : 0;
      const camera = world.get(cameraEntity, Camera).unwrap();
      const orthographic = camera.projection === CAMERA_PROJECTION_ORTHOGRAPHIC;
      const fittedDistance = hasBounds ? fittedFocusDistance(camera, radius) : 5;
      const distance =
        typeof candidate.distance === 'number' && Number.isFinite(candidate.distance)
          ? Math.max(0.01, candidate.distance)
          : fittedDistance;
      const observed = acquire(cameraEntity);
      if (hasBounds) {
        const halfHeight = Math.max(0.01, (radius * 1.1) / Math.min(1, camera.aspect));
        world
          .set(observed, Camera, {
            near: Math.min(camera.near, Math.max(0.001, distance - radius)),
            far: Math.max(camera.far, distance + radius * 1.1 + 0.01),
            ...(orthographic
              ? {
                  left: -halfHeight * camera.aspect,
                  right: halfHeight * camera.aspect,
                  bottom: -halfHeight,
                  top: halfHeight,
                }
              : {}),
          })
          .unwrap();
      }
      const currentTransform = world.get(observed, Transform).unwrap();
      const backDir = resolveFocusBackDirection(currentTransform.pos, currentTransform.quat);
      const position = (finiteVector(candidate.position, 3) ?? [
        (targetPosition[0] ?? 0) + backDir[0] * distance,
        (targetPosition[1] ?? 0) + backDir[1] * distance,
        (targetPosition[2] ?? 0) + backDir[2] * distance,
      ]) as [number, number, number];
      const up = (finiteVector(candidate.up, 3) ?? [0, 1, 0]) as [number, number, number];
      const orientation = quat.fromLookAt(
        quat.create(),
        position,
        targetPosition as [number, number, number],
        up,
      );
      world.set(observed, Transform, { pos: position, quat: orientation }).unwrap();
      return { ...cameraState(), pivot: [...targetPosition] };
    },
    release,
  };
}
