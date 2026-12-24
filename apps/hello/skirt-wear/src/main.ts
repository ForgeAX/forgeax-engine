import {
  configureRuntimeAssetCatalog,
  createRuntimeAssetImportTransport,
  runtimeBinding,
} from '@forgeax/apps-shared/asset-runtime-config';
import { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { defineSystem, type EntityHandle, FixedTime, FixedUpdate, Update } from '@forgeax/engine/ecs';
import { quat } from '@forgeax/engine/math';
import {
  Camera,
  MeshFilter,
  MeshRenderer,
  perspective,
} from '@forgeax/engine/render';
import { Cloth, Name, PropagateTransformsFixed, Transform } from '@forgeax/engine/scene';
import type { AssetHandle } from '@forgeax/engine/types';
import { type AppHostAdapter, createApp } from '@forgeax/engine-app/browser';
import {
  Collider,
  ColliderShapeValue,
  PhysicsSimulation,
  PhysicsSync,
  type PhysicsWorld,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
  Wind,
} from '@forgeax/engine-physics';
import rapier3dPlugin from '@forgeax/engine-physics-rapier3d';
import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { skirtGuid } from './skirt-ids';
import { type BodyPose, FIT_CAPSULES, type FitCapsule, GROIN_Y, HEAD, LEG_X } from './skirt-wear-body';
import {
  type ControlGear,
  controlGearOf,
  controlResolution,
  fabricGeneratorValues,
  fabricMaterialValues,
  type ResolvedSkirtScene,
  resolveSkirtScene,
  SKIRT_BASE_MASS,
  SKIRT_DT,
  SKIRT_FABRICS,
  SKIRT_SCENES,
  SKIRT_SHAPES,
  SKIRT_TEXTURES,
  type SkirtFabricId,
  type SkirtSceneId,
  type SkirtShapeId,
  type SkirtTextureId,
  sampleSkirtDrive,
  skirtClothKey,
  skirtFabricById,
  skirtMeshKey,
  skirtSceneById,
  skirtShapeById,
  skirtTextureById,
} from './skirt-wear-spec';
import './styles.css';

type TuneKey = 'memory' | 'edgeHz' | 'bendHz' | 'damp' | 'heightKeep';

interface Vec2Scratch {
  x: number;
  z: number;
}
interface Vec3Scratch {
  x: number;
  y: number;
  z: number;
}
interface Quat4 {
  x: number;
  y: number;
  z: number;
  w: number;
}
interface BakedClothView {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly structEdges: Uint32Array;
  readonly pinned: readonly number[];
  readonly numParticles: number;
  readonly influencesPerVertex: number;
}

function yawRotateInto(yaw: number, x: number, z: number, out: Vec2Scratch): void {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  out.x = c * x + s * z;
  out.z = -s * x + c * z;
}

function yawUnrotateInto(yaw: number, x: number, z: number, out: Vec2Scratch): void {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  out.x = c * x - s * z;
  out.z = s * x + c * z;
}

function quatMulInto(a: Quat4, b: Quat4, out: Quat4): void {
  out.x = a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y;
  out.y = a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x;
  out.z = a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w;
  out.w = a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z;
}

const ui = {
  scenes: document.getElementById('skirt-wear-scenes'),
  shape: document.querySelector<HTMLSelectElement>('#skirt-wear-shape'),
  fabric: document.querySelector<HTMLSelectElement>('#skirt-wear-fabric'),
  textures: document.querySelector<HTMLSelectElement>('#skirt-wear-textures'),
  control: document.querySelector<HTMLSelectElement>('#skirt-wear-control'),
  start: document.querySelector<HTMLButtonElement>('#skirt-wear-start'),
  stop: document.querySelector<HTMLButtonElement>('#skirt-wear-stop'),
  step: document.querySelector<HTMLButtonElement>('#skirt-wear-step'),
  restart: document.querySelector<HTMLButtonElement>('#skirt-wear-restart'),
  spawn: document.querySelector<HTMLButtonElement>('#skirt-wear-spawn'),
  wind: document.querySelector<HTMLInputElement>('#skirt-wear-wind'),
  windLabel: document.getElementById('skirt-wear-wind-label'),
  tune: document.getElementById('skirt-wear-tune'),
  hint: document.getElementById('skirt-wear-hint'),
  caption: document.getElementById('skirt-wear-caption'),
  stats: document.getElementById('skirt-wear-stats'),
  canvas: document.querySelector<HTMLCanvasElement>('#canvas-skirt-wear'),
};

const opening = SKIRT_SCENES[0];
if (!opening) throw new Error('SKIRT_SCENES must not be empty');
const openingFabric = skirtFabricById(opening.defaultFabric);

const orbit = {
  yaw: 0,
  pitch: 0,
  dist: 3.5,
  target: [0, 0.94, 0] as [number, number, number],
};

const state = {
  sceneId: opening.id as SkirtSceneId,
  shapeId: opening.defaultShape as SkirtShapeId,
  fabricId: opening.defaultFabric as SkirtFabricId,
  textureId: openingFabric.texture as SkirtTextureId,
  controlGear: 'full' as ControlGear,
  windScale: 1,
  running: true,
  rebuilding: false,
  time: 0,
  autoSpawned: opening.prop === null,
  materialDirty: true,
  tune: {
    memory: Number((openingFabric.memory * 2.2).toFixed(2)),
    edgeHz: openingFabric.edgeHz,
    bendHz: openingFabric.bendHz,
    damp: openingFabric.damp,
    heightKeep: 0.15,
  } as Record<TuneKey, number>,
  pose: sampleSkirtDrive(
    resolveSkirtScene(opening.id, opening.defaultShape, opening.defaultFabric),
    0,
  ),
  props: [] as { entity: EntityHandle; pendingVel?: readonly [number, number, number] | undefined }[],
  fps: 0,
  frameMs: 0,
  frameAt: 0,
  maxStrain: 0,
  paintAt: 0,
  softReady: false,
};

function currentScene(): ResolvedSkirtScene {
  return resolveSkirtScene(state.sceneId, state.shapeId, state.fabricId);
}

let topo: BakedClothView = {
  vertices: new Float32Array(),
  indices: new Uint32Array(),
  structEdges: new Uint32Array(),
  pinned: [],
  numParticles: 0,
  influencesPerVertex: 1,
};
let impulses = new Float32Array(0);
let pinnedMask = new Uint8Array(0);

function adoptBakedCloth(asset: {
  readonly rest: readonly number[];
  readonly triangles: readonly number[];
  readonly edges?: readonly number[];
  readonly pinnedNodes?: readonly number[];
  readonly influencesPerVertex?: number;
}): void {
  const vertices = Float32Array.from(asset.rest);
  topo = {
    vertices,
    indices: Uint32Array.from(asset.triangles),
    structEdges: Uint32Array.from(asset.edges ?? []),
    pinned: Array.from(asset.pinnedNodes ?? []),
    numParticles: vertices.length / 3,
    influencesPerVertex: asset.influencesPerVertex ?? 1,
  };
  impulses = new Float32Array(topo.numParticles * 3);
  pinnedMask = new Uint8Array(topo.numParticles);
  for (const i of topo.pinned) pinnedMask[i] = 1;
}

function fillSelect(
  select: HTMLSelectElement | null,
  rows: readonly { readonly id: string; readonly label?: string; readonly name?: string }[],
  selected: string,
): void {
  if (!select) return;
  select.innerHTML = '';
  for (const row of rows) {
    const option = document.createElement('option');
    option.value = row.id;
    option.textContent = row.label ?? row.name ?? row.id;
    select.appendChild(option);
  }
  select.value = selected;
}

function paintTune(): void {
  const host = ui.tune;
  if (!host) return;
  host.querySelectorAll<HTMLInputElement>('input').forEach((input) => {
    const key = input.dataset.key as TuneKey | undefined;
    if (!key) return;
    const val = state.tune[key];
    input.value = String(val);
    const node = host.querySelector(`b[data-for="${key}"]`);
    if (!node) return;
    const digits = key === 'damp' || key === 'heightKeep' ? 2 : 1;
    node.textContent = val.toFixed(digits);
  });
}

function resetTuneFromFabric(): void {
  const fabric = skirtFabricById(state.fabricId);
  const scene = skirtSceneById(state.sceneId);
  state.tune.memory = Number((fabric.memory * (scene.drive === 'still' ? 2.2 : 1)).toFixed(2));
  state.tune.edgeHz = fabric.edgeHz;
  state.tune.bendHz = fabric.bendHz;
  state.tune.damp = fabric.damp;
  state.tune.heightKeep = 0.15;
  paintTune();
}

function resetWindSlider(): void {
  state.windScale = 1;
  if (ui.wind) ui.wind.value = '100';
  if (ui.windLabel) ui.windLabel.textContent = '1.00×';
}

function paintCopy(): void {
  const scene = skirtSceneById(state.sceneId);
  const shape = skirtShapeById(state.shapeId);
  const fabric = skirtFabricById(state.fabricId);
  if (ui.caption) ui.caption.textContent = `${scene.label} · ${shape.label} · ${fabric.name}`;
  if (ui.hint) ui.hint.textContent = scene.hint;
  if (ui.spawn) ui.spawn.disabled = scene.prop === null;
  ui.start?.classList.toggle('primary', state.running);
  ui.stop?.classList.toggle('primary', !state.running);
}

let rebuild: () => Promise<void> = async () => {};
let resetOrbit: () => void = () => {};

function renderSceneButtons(): void {
  const host = ui.scenes;
  if (!host) return;
  host.innerHTML = '';
  for (const sc of SKIRT_SCENES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `demo-btn${sc.id === state.sceneId ? ' active' : ''}`;
    btn.textContent = sc.label;
    btn.addEventListener('click', () => {
      if (state.sceneId === sc.id) return;
      state.sceneId = sc.id;
      state.shapeId = sc.defaultShape;
      state.fabricId = sc.defaultFabric;
      state.textureId = skirtFabricById(state.fabricId).texture;
      if (ui.shape) ui.shape.value = state.shapeId;
      if (ui.fabric) ui.fabric.value = state.fabricId;
      if (ui.textures) ui.textures.value = state.textureId;
      resetTuneFromFabric();
      resetWindSlider();
      resetOrbit();
      renderSceneButtons();
      void rebuild();
    });
    host.appendChild(btn);
  }
}

fillSelect(ui.shape, SKIRT_SHAPES, state.shapeId);
fillSelect(ui.fabric, SKIRT_FABRICS, state.fabricId);
fillSelect(ui.textures, SKIRT_TEXTURES, state.textureId);
if (ui.control) ui.control.value = state.controlGear;
paintTune();
paintCopy();
renderSceneButtons();

const rotScratch: Vec2Scratch = { x: 0, z: 0 };
const localScratch: Vec2Scratch = { x: 0, z: 0 };
const centerScratch: Vec3Scratch = { x: 0, y: 0, z: 0 };
const quatA: Quat4 = { x: 0, y: 0, z: 0, w: 1 };
const quatB: Quat4 = { x: 0, y: 0, z: 0, w: 1 };
const quatOut: Quat4 = { x: 0, y: 0, z: 0, w: 1 };

const Q_AXIS_X: Quat4 = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };

function poseFitCapsule(pose: BodyPose, cap: FitCapsule, center: Vec3Scratch): void {
  const sy = Math.sin(pose.yaw * 0.5);
  const cy = Math.cos(pose.yaw * 0.5);
  if (cap.limb === 'torso') {
    yawRotateInto(pose.yaw, cap.local[0], cap.local[2], rotScratch);
    center.x = pose.x + rotScratch.x;
    center.y = cap.local[1];
    center.z = pose.z + rotScratch.z;
    if (cap.axis === 'x') {
      quatA.x = 0;
      quatA.y = sy;
      quatA.z = 0;
      quatA.w = cy;
      quatMulInto(quatA, Q_AXIS_X, quatOut);
    } else {
      quatOut.x = 0;
      quatOut.y = sy;
      quatOut.z = 0;
      quatOut.w = cy;
    }
    return;
  }
  const side = cap.limb === 'left' ? -1 : 1;
  const angle = cap.limb === 'left' ? pose.left : pose.right;
  const sa = Math.sin(angle);
  const ca = Math.cos(angle);
  const yLocal = ca * cap.local[1] - sa * cap.local[2];
  const zLocal = sa * cap.local[1] + ca * cap.local[2];
  yawRotateInto(pose.yaw, side * LEG_X + cap.local[0], zLocal, rotScratch);
  center.x = pose.x + rotScratch.x;
  center.y = GROIN_Y + yLocal;
  center.z = pose.z + rotScratch.z;
  quatA.x = 0;
  quatA.y = sy;
  quatA.z = 0;
  quatA.w = cy;
  quatB.x = Math.sin(angle * 0.5);
  quatB.y = 0;
  quatB.z = 0;
  quatB.w = Math.cos(angle * 0.5);
  quatMulInto(quatA, quatB, quatOut);
}

async function boot(): Promise<void> {
  const rawCanvas = ui.canvas;
  if (!rawCanvas) throw new Error('Missing #canvas-skirt-wear element');
  const canvas: HTMLCanvasElement = rawCanvas;

  const app = (
    await createApp(
      canvas,
      {
        plugins: [rapier3dPlugin],
        pointerLockAllowed: () => false,
        time: { maxStepsPerUpdate: 1 },
        ...(runtimeBinding ? { assetRuntimeBinding: runtimeBinding } : {}),
      },
      {
        ...forgeaxBundlerAdapter(),
        ...(import.meta.env.DEV
          ? { importTransport: createRuntimeAssetImportTransport(runtimeBinding) }
          : {}),
      } as AppHostAdapter,
    )
  ).unwrap();

  const { world } = app;
  const rawAssets = world.assets;
  if (!(rawAssets instanceof AssetRegistry)) throw new Error('Missing AssetRegistry on world');
  const assets: AssetRegistry = rawAssets;
  configureRuntimeAssetCatalog(assets, runtimeBinding);

  const catalog = app.assets;
  if (!catalog) throw new Error('Missing app asset loader');

  const loadAsset = async <K extends 'mesh' | 'cloth' | 'material' | 'scene' | 'texture-generator'>(
    key: string,
    kind: K,
  ): Promise<AssetHandle<K>> =>
    (await catalog.load(catalog.parseGuid(skirtGuid(key)), kind)).unwrap();

  const meshHandles = new Map<string, AssetHandle<'mesh'>>();
  const clothHandles = new Map<string, AssetHandle<'cloth'>>();

  async function ensureShapeLoaded(shapeId: SkirtShapeId, gear: ControlGear): Promise<{
    readonly mesh: AssetHandle<'mesh'>;
    readonly cloth: AssetHandle<'cloth'>;
  }> {
    const key = `${shapeId}:${gear}`;
    let mesh = meshHandles.get(key);
    let cloth = clothHandles.get(key);
    if (mesh === undefined) {
      mesh = await loadAsset(skirtMeshKey(shapeId, gear), 'mesh');
      meshHandles.set(key, mesh);
    }
    if (cloth === undefined) {
      cloth = await loadAsset(skirtClothKey(shapeId, gear), 'cloth');
      clothHandles.set(key, cloth);
    }
    return { mesh, cloth };
  }

  const [
    fabricGenerator,
    sheerMaterial,
    opaqueMaterial,
    ballMesh,
    ballMaterial,
    sceneHandle,
  ] = await Promise.all([
    loadAsset('generator/fabric', 'texture-generator'),
    loadAsset('material/skirt-sheer', 'material'),
    loadAsset('material/skirt-opaque', 'material'),
    loadAsset('mesh/ball', 'mesh'),
    loadAsset('material/ball', 'material'),
    loadAsset('scene', 'scene'),
  ]);
  const initialSkirt = await ensureShapeLoaded(state.shapeId, state.controlGear);
  assets.instantiate(sceneHandle, world).unwrap();

  function named(name: string): EntityHandle {
    let found: EntityHandle | undefined;
    world
      .query({ read: [Name] })
      .unwrap()
      .forEach((row) => {
        if (found === undefined && row.get(Name).value === name) found = row.entity;
      });
    if (found === undefined) throw new Error(`Missing scene entity "${name}"`);
    return found;
  }

  const skirt = named('skirt');
  const torso = named('torso');
  const left = named('left');
  const right = named('right');
  const head = named('head');
  const camera = named('camera');

  const bakedCapsules: readonly FitCapsule[] = FIT_CAPSULES;
  const hitEntities: EntityHandle[] = bakedCapsules.map((cap) => named(`hit-${cap.id}`));

  function activeSkirtMaterial(): AssetHandle<'material'> {
    return skirtFabricById(state.fabricId).depthWrite ? opaqueMaterial : sheerMaterial;
  }

  let lastTextureId: SkirtTextureId | null = null;
  let lastMatHandle: AssetHandle<'material'> | null = null;

  function applyFabricAppearance(): void {
    const fabric = skirtFabricById(state.fabricId);
    const texture = skirtTextureById(state.textureId);
    const matHandle = activeSkirtMaterial();
    if (lastTextureId !== texture.id) {
      assets.update(fabricGenerator, { values: fabricGeneratorValues(texture) }).unwrap();
      lastTextureId = texture.id;
    }
    assets.update(matHandle, { values: fabricMaterialValues(fabric) }).unwrap();
    if (lastMatHandle !== matHandle) {
      world.set(skirt, MeshRenderer, { materials: [matHandle], renderLayers: 1 }).unwrap();
      lastMatHandle = matHandle;
    }
    if (!state.running && !state.rebuilding) {
      state.paintAt = 0;
      app.stepFrame(SKIRT_DT).unwrap();
    }
  }

  function place(
    entity: EntityHandle,
    pos: readonly [number, number, number],
    rotation: readonly [number, number, number, number],
  ): void {
    world.set(entity, Transform, { pos, quat: rotation }).unwrap();
  }

  function clearProps(): void {
    for (const item of state.props) world.despawn(item.entity);
    state.props = [];
  }

  function bindCloth(cloth: AssetHandle<'cloth'>): void {
    adoptBakedCloth(assets.read(cloth).unwrap());
    state.materialDirty = true;
  }

  function placeBody(pose: BodyPose): void {
    const sy = Math.sin(pose.yaw * 0.5);
    const cy = Math.cos(pose.yaw * 0.5);
    const qYaw: [number, number, number, number] = [0, sy, 0, cy];
    const rootPos: [number, number, number] = [pose.x, 0, pose.z];
    place(torso, rootPos, qYaw);
    place(skirt, rootPos, qYaw);

    quatA.x = 0;
    quatA.y = sy;
    quatA.z = 0;
    quatA.w = cy;
    for (let s = 0; s < 2; s += 1) {
      const side = s === 0 ? -1 : 1;
      const angle = s === 0 ? pose.left : pose.right;
      yawRotateInto(pose.yaw, side * LEG_X, 0, rotScratch);
      quatB.x = Math.sin(angle * 0.5);
      quatB.y = 0;
      quatB.z = 0;
      quatB.w = Math.cos(angle * 0.5);
      quatMulInto(quatA, quatB, quatOut);
      place(
        s === 0 ? left : right,
        [pose.x + rotScratch.x, GROIN_Y, pose.z + rotScratch.z],
        [quatOut.x, quatOut.y, quatOut.z, quatOut.w],
      );
    }

    for (let i = 0; i < bakedCapsules.length; i += 1) {
      const cap = bakedCapsules[i];
      const hitEntity = hitEntities[i];
      if (!cap || !hitEntity) continue;
      poseFitCapsule(pose, cap, centerScratch);
      place(
        hitEntity,
        [centerScratch.x, centerScratch.y, centerScratch.z],
        [quatOut.x, quatOut.y, quatOut.z, quatOut.w],
      );
    }

    yawRotateInto(pose.yaw, 0, HEAD.z, rotScratch);
    place(head, [pose.x + rotScratch.x, HEAD.y, pose.z + rotScratch.z], qYaw);
  }

  function teleportHitBodies(): void {
    const pw = world.getResource(PhysicsWorldResource);
    if (!pw?.setBodyMotion) return;
    for (const hitEntity of hitEntities) {
      if (!pw.hasBody?.(hitEntity)) continue;
      const t = world.get(hitEntity, Transform);
      if (!t.ok) continue;
      pw.setBodyMotion(hitEntity, {
        position: [t.value.pos[0] ?? 0, t.value.pos[1] ?? 0, t.value.pos[2] ?? 0],
        rotation: [
          t.value.quat[0] ?? 0,
          t.value.quat[1] ?? 0,
          t.value.quat[2] ?? 0,
          t.value.quat[3] ?? 1,
        ],
        linearVelocity: [0, 0, 0],
        angularVelocity: [0, 0, 0],
      });
    }
  }

  function syncWindResource(): void {
    const scene = currentScene();
    const windAccelGain = Math.min(1.6, Math.sqrt(SKIRT_BASE_MASS / scene.fabric.mass));
    const strength = scene.wind * state.windScale * windAccelGain;
    if (strength > 0.05) {
      world.insertResource(Wind, {
        velocity: [0.45 * strength, -0.05 * strength, 3.6 * strength],
        turbulence: 0.25,
      });
    } else if (world.hasResource(Wind)) {
      world.removeResource(Wind);
    }
  }

  function swapSkirtAsset(
    mesh: AssetHandle<'mesh'>,
    cloth: AssetHandle<'cloth'>,
    pose: BodyPose,
  ): void {
    const sy = Math.sin(pose.yaw * 0.5);
    const cy = Math.cos(pose.yaw * 0.5);
    place(skirt, [pose.x, 0, pose.z], [0, sy, 0, cy]);
    world.set(skirt, MeshFilter, { assetHandle: mesh }).unwrap();
    world.set(skirt, Cloth, { asset: cloth }).unwrap();
    world.getResource(PhysicsWorldResource)?.teleportDeformable?.(skirt, 'reset');
    applyFabricAppearance();
    bindCloth(cloth);
    syncWindResource();
  }

  function lookAtQuat(
    pos: readonly [number, number, number],
    target: readonly [number, number, number],
  ): [number, number, number, number] {
    const q = quat.fromLookAt(quat.create(), pos, target, [0, 1, 0]);
    return [q[0] ?? 0, q[1] ?? 0, q[2] ?? 0, q[3] ?? 1];
  }

  function syncCameraAspect(): void {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w <= 0 || h <= 0) return;
    const existing = world.get(camera, Camera);
    if (!existing.ok) return;
    world
      .set(camera, Camera, {
        ...existing.value,
        ...perspective({ fov: (38 * Math.PI) / 180, aspect: w / h, near: 0.05, far: 40 }),
      })
      .unwrap();
  }

  function applyCamera(): void {
    const cp = Math.cos(orbit.pitch);
    const pos: [number, number, number] = [
      orbit.target[0] + Math.sin(orbit.yaw) * cp * orbit.dist,
      orbit.target[1] + Math.sin(orbit.pitch) * orbit.dist,
      orbit.target[2] + Math.cos(orbit.yaw) * cp * orbit.dist,
    ];
    place(camera, pos, lookAtQuat(pos, orbit.target));
    syncCameraAspect();
  }

  resetOrbit = () => {
    const cam = skirtSceneById(state.sceneId).camera;
    const dx = cam.pos[0] - cam.target[0];
    const dy = cam.pos[1] - cam.target[1];
    const dz = cam.pos[2] - cam.target[2];
    orbit.dist = Math.max(0.4, Math.hypot(dx, dy, dz));
    orbit.yaw = Math.atan2(dx, dz);
    orbit.pitch = Math.asin(Math.max(-1, Math.min(1, dy / orbit.dist)));
    orbit.target = [cam.target[0], cam.target[1], cam.target[2]];
  };
  resetOrbit();

  let orbitDrag: { id: number; x: number; y: number } | null = null;
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    orbitDrag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!orbitDrag || orbitDrag.id !== event.pointerId) return;
    const dx = event.clientX - orbitDrag.x;
    const dy = event.clientY - orbitDrag.y;
    orbitDrag.x = event.clientX;
    orbitDrag.y = event.clientY;
    orbit.yaw -= dx * 0.005;
    orbit.pitch = Math.max(-0.4, Math.min(1.2, orbit.pitch + dy * 0.005));
    applyCamera();
  });
  const endOrbitDrag = (event: PointerEvent) => {
    if (!orbitDrag || orbitDrag.id !== event.pointerId) return;
    orbitDrag = null;
  };
  canvas.addEventListener('pointerup', endOrbitDrag);
  canvas.addEventListener('pointercancel', endOrbitDrag);
  canvas.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault();
      orbit.dist = Math.max(0.7, Math.min(8, orbit.dist * Math.exp(event.deltaY * 0.001)));
      applyCamera();
    },
    { passive: false },
  );

  const resizeObserver = new ResizeObserver(() => syncCameraAspect());
  resizeObserver.observe(canvas);

  let rebuildSeq = 0;
  async function rebuildScene(): Promise<void> {
    const seq = ++rebuildSeq;
    const targetShape = state.shapeId;
    const targetGear = state.controlGear;
    state.rebuilding = true;
    try {
      const { mesh, cloth } = await ensureShapeLoaded(targetShape, targetGear);
      if (seq !== rebuildSeq) return;
      clearProps();
      state.time = 0;
      const scene = currentScene();
      state.autoSpawned = scene.prop === null;
      state.pose = sampleSkirtDrive(scene, 0);
      swapSkirtAsset(mesh, cloth, state.pose);
      placeBody(state.pose);
      teleportHitBodies();
      applyCamera();
      paintCopy();
      state.rebuilding = false;
      state.paintAt = 0;
      if (!state.running) app.stepFrame(SKIRT_DT).unwrap();
    } finally {
      if (seq === rebuildSeq) state.rebuilding = false;
    }
  }

  function spawnProp(): void {
    const spec = currentScene().prop;
    if (!spec) return;
    const entity = world
      .spawn(
        {
          component: Transform,
          data: { pos: [...spec.pos], scale: [spec.radius, spec.radius, spec.radius] },
        },
        { component: MeshFilter, data: { assetHandle: ballMesh } },
        { component: MeshRenderer, data: { materials: [ballMaterial] } },
        {
          component: RigidBody,
          data: {
            type: RigidBodyTypeValue.dynamic,
            mass: spec.mass,
            linearDamping: 0.05,
            angularDamping: 0.12,
            ccdEnabled: false,
            canSleep: true,
          },
        },
        {
          component: Collider,
          data: {
            shape: ColliderShapeValue.sphere,
            radius: spec.radius,
            friction: 0.45,
            restitution: 0.2,
            density: 0,
          },
        },
      )
      .unwrap();
    state.props.push({ entity, pendingVel: spec.vel });
    if (state.props.length > 4) {
      const old = state.props.shift();
      if (old) world.despawn(old.entity);
    }
  }

  world
    .addSystem(
      FixedUpdate,
      defineSystem({
        name: 'skirt-wear-pose',
        before: [PropagateTransformsFixed],
        queries: [],
        fn: () => {
          if (state.rebuilding) return;
          const dt = world.getResource(FixedTime).delta;
          const scene = currentScene();
          if (!state.autoSpawned && scene.prop && state.time + dt > 1.15) {
            state.autoSpawned = true;
            spawnProp();
          }
          const pose = sampleSkirtDrive(scene, state.time + dt);
          state.pose = pose;
          placeBody(pose);
          state.time += dt;
        },
      }),
    )
    .unwrap();

  function applySkirtShapeMemory(pw: PhysicsWorld): void {
    const memory = state.tune.memory;
    if (!(memory > 0)) return;
    const read = pw?.getDeformableParticles?.(skirt);
    if (!read?.ok) return;
    const pos = read.value.positions;
    const verts = topo.vertices;
    const pose = state.pose;
    impulses.fill(0);
    const n = topo.numParticles;
    const scene = currentScene();
    const baseParticleMass = SKIRT_BASE_MASS / n;
    const waistY = scene.skirt.waistY;
    const hemSpan = Math.max(0.2, waistY - scene.skirt.hemY);
    const holdShape = pose.kind === 'still';
    const dt = world.getResource(FixedTime).delta;
    let peak = 0;

    for (let i = 0; i < n; i += 1) {
      if (pinnedMask[i] === 1) continue;
      const k = i * 3;
      const px = pos[k] ?? 0;
      const py = pos[k + 1] ?? 0;
      const pz = pos[k + 2] ?? 0;
      const drop = Math.max(0, Math.min(1, (waistY - py) / hemSpan));
      const keep = memory * (0.72 + 0.28 * (1 - drop));
      const vx = verts[k] ?? 0;
      const vy = verts[k + 1] ?? 0;
      const vz = verts[k + 2] ?? 0;
      yawRotateInto(pose.yaw, vx, vz, rotScratch);
      let fx = keep * (pose.x + rotScratch.x - px);
      let fz = keep * (pose.z + rotScratch.z - pz);
      if (holdShape) {
        yawUnrotateInto(pose.yaw, px - pose.x, pz - pose.z, localScratch);
        const restR = Math.hypot(vx, vz);
        const curR = Math.hypot(localScratch.x, localScratch.z);
        if (restR > 0.05 && curR > 1e-4 && curR < restR * 0.82) {
          const push = (memory * 2.4 * (restR * 0.82 - curR)) / curR;
          yawRotateInto(pose.yaw, localScratch.x, localScratch.z, rotScratch);
          fx += (rotScratch.x / curR) * push;
          fz += (rotScratch.z / curR) * push;
        }
      }
      const ay = keep * state.tune.heightKeep * (vy - py);
      const ix = baseParticleMass * fx * dt;
      const iy = baseParticleMass * ay * dt;
      const iz = baseParticleMass * fz * dt;
      impulses[k] = ix;
      impulses[k + 1] = iy;
      impulses[k + 2] = iz;
      const mag = Math.abs(ix) + Math.abs(iy) + Math.abs(iz);
      if (mag > peak) peak = mag;
    }
    if (peak > 1e-6) pw?.applyDeformableParticleImpulses?.(skirt, { impulses });
  }

  function launchPendingProps(pw: PhysicsWorld): void {
    for (const item of state.props) {
      if (!item.pendingVel || !pw?.hasBody?.(item.entity)) continue;
      const motion = pw.getBodyMotion?.(item.entity);
      if (!motion?.ok) continue;
      const wrote = pw.setBodyMotion?.(item.entity, {
        position: motion.value.position,
        rotation: motion.value.rotation,
        linearVelocity: [...item.pendingVel],
        angularVelocity: [0, 0, 0],
      });
      if (wrote?.ok) item.pendingVel = undefined;
    }
  }

  function measurePeakStrain(positions: ArrayLike<number> | undefined): number {
    if (!positions || positions.length < topo.numParticles * 3) return 0;
    const edges = topo.structEdges;
    let maxStrain = 0;
    for (let e = 0; e < edges.length; e += 2) {
      const a = edges[e];
      const b = edges[e + 1];
      if (a === undefined || b === undefined) continue;
      const rest = Math.hypot(
        (topo.vertices[a * 3] ?? 0) - (topo.vertices[b * 3] ?? 0),
        (topo.vertices[a * 3 + 1] ?? 0) - (topo.vertices[b * 3 + 1] ?? 0),
        (topo.vertices[a * 3 + 2] ?? 0) - (topo.vertices[b * 3 + 2] ?? 0),
      );
      if (rest <= 1e-6) continue;
      const cur = Math.hypot(
        (positions[a * 3] ?? 0) - (positions[b * 3] ?? 0),
        (positions[a * 3 + 1] ?? 0) - (positions[b * 3 + 1] ?? 0),
        (positions[a * 3 + 2] ?? 0) - (positions[b * 3 + 2] ?? 0),
      );
      const strain = Math.max(0, cur / rest - 1);
      if (strain > maxStrain) maxStrain = strain;
    }
    return maxStrain;
  }

  world
    .addSystem(
      FixedUpdate,
      defineSystem({
        name: 'skirt-wear-forces',
        after: [PhysicsSync],
        before: [PhysicsSimulation],
        queries: [],
        fn: () => {
          if (state.rebuilding) return;
          const pw = world.getResource(PhysicsWorldResource);
          if (!pw?.hasDeformable?.(skirt)) {
            state.softReady = false;
            return;
          }
          state.softReady = true;
          if (state.materialDirty && pw.setDeformableMaterial) {
            const damp = state.tune.damp;
            const wrote = pw.setDeformableMaterial(skirt, {
              edgeSoftness: { naturalFrequency: Math.max(0.2, state.tune.edgeHz), dampingRatio: damp },
              bendSoftness: { naturalFrequency: Math.max(0.05, state.tune.bendHz), dampingRatio: damp },
            });
            if (wrote.ok) state.materialDirty = false;
          }
          applySkirtShapeMemory(pw);
          launchPendingProps(pw);
        },
      }),
    )
    .unwrap();

  world
    .addSystem(
      Update,
      defineSystem({
        name: 'skirt-wear-stats',
        queries: [],
        fn: () => {
          const now = performance.now();
          if (!state.rebuilding && state.frameAt > 0) {
            const dt = now - state.frameAt;
            state.frameMs = dt;
            const instant = dt > 0.5 ? 1000 / dt : state.fps;
            state.fps = state.fps === 0 ? instant : state.fps * 0.85 + instant * 0.15;
          }
          state.frameAt = now;
          if (!ui.stats || now - state.paintAt < 200) return;
          state.paintAt = now;
          const row = world.get(skirt, Cloth);
          state.maxStrain = measurePeakStrain(row.ok ? row.value.positions : undefined);
          const shapeSpec = skirtShapeById(state.shapeId);
          const control = controlResolution(shapeSpec, state.controlGear);
          ui.stats.innerHTML = `
            <tr><td>Frame</td><td>${state.fps.toFixed(0)} fps · ${state.frameMs.toFixed(1)} ms</td></tr>
            <tr><td>Shape</td><td>${shapeSpec.label}${shapeSpec.pleats > 0 ? ` · ${shapeSpec.pleats} pleats` : ''}</td></tr>
            <tr><td>Control Mesh</td><td>${state.controlGear} · ${control.controlNu}×${control.controlNv} (${topo.numParticles} pts${topo.influencesPerVertex > 1 ? ` · ${topo.influencesPerVertex}-tri` : ''})</td></tr>
            <tr><td>Body Collider</td><td>${bakedCapsules.length} fitted capsules</td></tr>
            <tr><td>Peak Strain</td><td>${(state.maxStrain * 100).toFixed(1)}% · ${state.softReady ? 'live' : 'pending'}</td></tr>
            <tr><td>Fabric / Weave</td><td>${skirtFabricById(state.fabricId).name} · ${skirtTextureById(state.textureId).label}</td></tr>
          `;
        },
      }),
    )
    .unwrap();

  ui.start?.addEventListener('click', () => {
    if (state.running) return;
    app.resume().unwrap();
    state.running = true;
    paintCopy();
  });
  ui.stop?.addEventListener('click', () => {
    if (!state.running) return;
    app.pause().unwrap();
    state.running = false;
    paintCopy();
  });
  ui.restart?.addEventListener('click', () => {
    void rebuild();
  });
  ui.step?.addEventListener('click', () => {
    if (state.running) {
      app.pause().unwrap();
      state.running = false;
      paintCopy();
    }
    app.stepFrame(SKIRT_DT).unwrap();
  });
  ui.spawn?.addEventListener('click', () => spawnProp());
  ui.shape?.addEventListener('change', () => {
    if (!ui.shape) return;
    state.shapeId = ui.shape.value as SkirtShapeId;
    void rebuild();
  });
  ui.control?.addEventListener('change', () => {
    if (!ui.control) return;
    state.controlGear = controlGearOf(ui.control.value);
    void rebuild();
  });
  ui.fabric?.addEventListener('change', () => {
    if (!ui.fabric) return;
    state.fabricId = ui.fabric.value as SkirtFabricId;
    state.textureId = skirtFabricById(state.fabricId).texture;
    if (ui.textures) ui.textures.value = state.textureId;
    resetTuneFromFabric();
    applyFabricAppearance();
    syncWindResource();
    state.materialDirty = true;
    paintCopy();
  });
  ui.textures?.addEventListener('change', () => {
    if (!ui.textures) return;
    state.textureId = ui.textures.value as SkirtTextureId;
    applyFabricAppearance();
  });
  ui.tune?.querySelectorAll<HTMLInputElement>('input').forEach((input) => {
    input.addEventListener('input', () => {
      const key = input.dataset.key as TuneKey | undefined;
      if (!key) return;
      state.tune[key] = Number(input.value);
      const node = ui.tune?.querySelector(`b[data-for="${key}"]`);
      if (node) {
        const digits = key === 'damp' || key === 'heightKeep' ? 2 : 1;
        node.textContent = state.tune[key].toFixed(digits);
      }
      state.materialDirty = true;
    });
  });
  ui.wind?.addEventListener('input', () => {
    if (!ui.wind) return;
    state.windScale = Number(ui.wind.value) / 100;
    if (ui.windLabel) ui.windLabel.textContent = `${state.windScale.toFixed(2)}×`;
    syncWindResource();
  });
  window.addEventListener('keydown', (event) => {
    if (event.code === 'Space') {
      event.preventDefault();
      spawnProp();
    } else if (event.code === 'KeyR') {
      void rebuild();
    }
  });

  rebuild = rebuildScene;
  applyCamera();
  applyFabricAppearance();
  bindCloth(initialSkirt.cloth);
  syncWindResource();
  paintCopy();
  app.start().unwrap();
}

void boot().catch((error: unknown) => {
  const msg = error instanceof Error ? error.message : String(error);
  if (ui.hint) ui.hint.textContent = `Boot failed: ${msg}`;
  console.error('[skirt-wear]', error);
});
