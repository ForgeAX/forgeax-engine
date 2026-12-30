import { defineSystem, type EntityHandle, Update, type World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createCylinderGeometry,
  createPlaneGeometry,
  createSphereGeometry,
  packInterleavedVertexAttributes,
} from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Camera, Materials, MeshFilter, MeshRenderer } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { AssetHandle, MaterialAsset, MeshAsset, TextureAsset } from '@forgeax/engine-types';
import type { App } from './types';
import { requireWorkspaceCapability } from './workspace';

export type MaterialPreviewMesh = 'sphere' | 'cylinder' | 'plane' | 'cube' | 'shaderball';
export type MaterialPreviewBackdrop = 'grey' | 'dark' | 'checker';
export interface MaterialPreviewUpdate {
  readonly mesh?: MaterialPreviewMesh;
  readonly backdrop?: MaterialPreviewBackdrop;
}
export interface MaterialPreviewState {
  readonly mesh: MaterialPreviewMesh;
  readonly backdrop: MaterialPreviewBackdrop;
  readonly rotation: readonly number[];
  readonly center: readonly number[];
  readonly radius: number;
}
export interface MaterialPreviewControl {
  get(): MaterialPreviewState | Promise<MaterialPreviewState>;
  set(
    next: MaterialPreviewMesh | MaterialPreviewUpdate,
  ): MaterialPreviewState | Promise<MaterialPreviewState>;
  rotate(input: {
    readonly yaw: number;
    readonly pitch: number;
  }): MaterialPreviewState | Promise<MaterialPreviewState>;
  reset(): MaterialPreviewState | Promise<MaterialPreviewState>;
}

const VALID_MESHES = new Set<MaterialPreviewMesh>([
  'sphere',
  'cylinder',
  'plane',
  'cube',
  'shaderball',
]);
const VALID_BACKDROPS = new Set<MaterialPreviewBackdrop>(['grey', 'dark', 'checker']);
const STUDIO_DOME_RADIUS = 12;

interface LathePoint {
  readonly r: number;
  readonly y: number;
}

function buildLatheMesh(
  profile: readonly LathePoint[],
  radialSegments: number,
): {
  positions: number[];
  normals: number[];
  uvs: number[];
  tangents: number[];
  indices: number[];
} {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const tangents: number[] = [];
  const indices: number[] = [];
  const rings = profile.length;
  const cols = radialSegments + 1;
  for (let i = 0; i < rings; i++) {
    const prev = profile[Math.max(0, i - 1)];
    const curr = profile[i];
    const next = profile[Math.min(rings - 1, i + 1)];
    if (!prev || !curr || !next) continue;
    const dr = next.r - prev.r;
    const dy = next.y - prev.y;
    const len = Math.hypot(dr, dy) || 1;
    const nr = dy / len;
    const ny = -dr / len;
    const v = i / (rings - 1);
    for (let j = 0; j <= radialSegments; j++) {
      const u = j / radialSegments;
      const theta = u * Math.PI * 2;
      const cos = Math.cos(theta);
      const sin = Math.sin(theta);
      positions.push(curr.r * cos, curr.y, curr.r * sin);
      normals.push(nr * cos, ny, nr * sin);
      uvs.push(u, v);
      tangents.push(-sin, 0, cos, 1);
    }
  }
  for (let i = 0; i < rings - 1; i++) {
    for (let j = 0; j < radialSegments; j++) {
      const a = i * cols + j;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  return { positions, normals, uvs, tangents, indices };
}

function appendSphereCore(
  target: ReturnType<typeof buildLatheMesh>,
  radius: number,
  offsetY: number,
): void {
  const core = createSphereGeometry(radius, 24, 16).unwrap();
  const baseVertex = target.positions.length / 3;
  const pos = core.attributes.position as Float32Array;
  const nor = core.attributes.normal as Float32Array;
  const uv = core.attributes.uv as Float32Array;
  const tan = core.attributes.tangent as Float32Array;
  for (let i = 0; i < pos.length; i += 3) {
    target.positions.push(pos[i] ?? 0, (pos[i + 1] ?? 0) + offsetY, pos[i + 2] ?? 0);
    target.normals.push(nor[i] ?? 0, nor[i + 1] ?? 0, nor[i + 2] ?? 0);
  }
  for (let i = 0; i < uv.length; i++) target.uvs.push(uv[i] ?? 0);
  for (let i = 0; i < tan.length; i++) target.tangents.push(tan[i] ?? 0);
  const srcIndices = core.indices ?? [];
  for (let i = 0; i < srcIndices.length; i++)
    target.indices.push(baseVertex + (srcIndices[i] ?? 0));
}

/** Studio shaderball: flared plinth, beveled waist groove, crown dome, and inner core sphere. */
export function createShaderballGeometry(): MeshAsset {
  const profile: LathePoint[] = [];
  // Plinth foot with crisp chamfer
  profile.push(
    { r: 0.002, y: -0.78 },
    { r: 0.68, y: -0.78 },
    { r: 0.72, y: -0.74 },
    { r: 0.7, y: -0.64 },
  );
  // Flared collar tapering into recessed waist groove (AO / self-reflection pocket)
  profile.push({ r: 0.56, y: -0.58 }, { r: 0.48, y: -0.5 }, { r: 0.52, y: -0.42 });
  // Sculpted outer orb with equatorial recessed band
  const orbSteps = 22;
  for (let i = 0; i <= orbSteps; i++) {
    const t = i / orbSteps;
    const phi = -0.34 * Math.PI + t * 0.84 * Math.PI;
    const groove = Math.exp(-(((phi - 0.06) / 0.11) ** 2)) * 0.095;
    const radius = Math.max(0.002, (0.74 - groove) * Math.cos(phi));
    const y = 0.08 + (0.74 - groove * 0.25) * Math.sin(phi);
    profile.push({ r: radius, y });
  }
  profile.push({ r: 0.002, y: 0.82 });
  const parts = buildLatheMesh(profile, 48);
  // Inner core sphere stays occluded on opaque materials and reveals double-wall refraction on glass.
  appendSphereCore(parts, 0.36, 0.08);
  const attributes = {
    position: new Float32Array(parts.positions),
    normal: new Float32Array(parts.normals),
    uv: new Float32Array(parts.uvs),
    tangent: new Float32Array(parts.tangents),
  };
  const vertexCount = parts.positions.length / 3;
  const packed = packInterleavedVertexAttributes(attributes, vertexCount).unwrap();
  const indices = new Uint32Array(parts.indices);
  return {
    kind: 'mesh',
    vertices: packed.vertices,
    attributes,
    indices,
    aabb: new Float32Array([-0.74, -0.78, -0.74, 0.74, 0.82, 0.74]),
    submeshes: [
      {
        indexOffset: 0,
        indexCount: indices.length,
        vertexCount,
        topology: 'triangle-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'Shaderball' }],
  };
}

function createStudioCheckerTexture(): TextureAsset {
  const width = 256;
  const height = 128;
  const cols = 16;
  const rows = 8;
  const cellW = width / cols;
  const cellH = height / rows;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const isBand = Math.abs(v - 0.5) < 0.032;
    const row = Math.floor(y / cellH);
    const yBorder = y % cellH === 0;
    for (let x = 0; x < width; x++) {
      const col = Math.floor(x / cellW);
      const xBorder = x % cellW === 0;
      const idx = (y * width + x) * 4;
      if (xBorder || yBorder) {
        data[idx] = 24;
        data[idx + 1] = 28;
        data[idx + 2] = 36;
      } else if (isBand) {
        const cyan = (col & 1) === 0;
        data[idx] = cyan ? 52 : 224;
        data[idx + 1] = cyan ? 176 : 144;
        data[idx + 2] = cyan ? 204 : 58;
      } else {
        const light = ((row + col) & 1) === 0;
        data[idx] = light ? 222 : 42;
        data[idx + 1] = light ? 226 : 48;
        data[idx + 2] = light ? 234 : 58;
      }
      data[idx + 3] = 255;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format: 'rgba8unorm',
    colorSpace: 'srgb',
    mips: { kind: 'none' },
    data,
  };
}

function geometry(mesh: MaterialPreviewMesh) {
  switch (mesh) {
    case 'sphere':
      return createSphereGeometry(1, 32, 24).unwrap();
    case 'cylinder':
      return createCylinderGeometry(Math.SQRT1_2, Math.SQRT1_2, Math.SQRT2, 32, 1).unwrap();
    case 'plane':
      return createPlaneGeometry(Math.SQRT2, Math.SQRT2).unwrap();
    case 'cube':
      return createBoxGeometry(2 / Math.sqrt(3), 2 / Math.sqrt(3), 2 / Math.sqrt(3)).unwrap();
    case 'shaderball':
      return createShaderballGeometry();
    default:
      throw new TypeError(
        'Material preview mesh must be sphere, cylinder, plane, cube or shaderball',
      );
  }
}

function isRefractivePreviewMaterial(
  assets: NonNullable<App['assets']>,
  world: World,
  entity: EntityHandle,
): boolean {
  const renderer = world.get(entity, MeshRenderer);
  const startHandle = renderer.ok ? renderer.value.materials[0] : undefined;
  if (!startHandle) return false;
  let current: number | string | undefined = startHandle;
  for (let depth = 0; depth < 16 && current !== undefined; depth++) {
    if (typeof current !== 'number') return false;
    const read = assets.read(current as AssetHandle<'material'>);
    if (!read.ok || read.value.kind !== 'material') return false;
    const payload = read.value as MaterialAsset & {
      readonly surface?: { readonly model?: string };
      readonly values?: { readonly transmission?: unknown };
      readonly passes?: readonly { readonly program?: { readonly module?: string } }[];
      readonly parent?: number | string;
    };
    if (typeof payload.values?.transmission === 'number' && payload.values.transmission > 0)
      return true;
    if (
      payload.surface?.model === 'single-layer-water' ||
      payload.passes?.some((p) => p?.program?.module === 'forgeax::single-layer-water')
    )
      return true;
    current = payload.parent;
  }
  return false;
}

function buildDomeMaterial(
  backdrop: Exclude<MaterialPreviewBackdrop, 'grey'>,
  checkerTexture: AssetHandle<'texture'>,
): MaterialAsset {
  const base =
    backdrop === 'checker'
      ? Materials.unlit([1, 1, 1, 1], {
          baseColorTexture: checkerTexture,
          renderState: { cullMode: 'front' },
        })
      : Materials.unlit([0.035, 0.04, 0.052, 1], { renderState: { cullMode: 'front' } });
  // Keep the studio dome out of shadow maps so it never darkens the preview subject.
  if (!base.passes) return base;
  const forwardPasses = base.passes.filter((pass) => pass.name !== 'shadow-caster');
  const first = forwardPasses[0];
  if (!first) return base;
  return { ...base, passes: [first, ...forwardPasses.slice(1)] };
}

function normalizeSetInput(
  input: MaterialPreviewMesh | MaterialPreviewUpdate,
): MaterialPreviewUpdate {
  if (typeof input === 'string') return { mesh: input };
  if (input && typeof input === 'object') return input;
  throw new TypeError('Material preview update must be a mesh name or update object');
}

function captureCameraFarRestore(world: World): {
  ensureFar(minFar: number): void;
  restore(): void;
  count(): number;
} {
  const saved = new Map<EntityHandle, number>();
  return {
    count: () => saved.size,
    ensureFar(minFar: number) {
      const query = world.query({ with: [Camera] });
      if (!query.ok) return;
      const spans = query.value.spans();
      if (!spans.ok) return;
      for (const span of spans.value) {
        for (let i = 0; i < span.length; i++) {
          const entity = span.entities[i] as EntityHandle;
          const cam = world.get(entity, Camera);
          if (!cam.ok) continue;
          if (!saved.has(entity)) saved.set(entity, cam.value.far);
          if (cam.value.far < minFar) world.set(entity, Camera, { far: minFar });
        }
      }
    },
    restore() {
      for (const [entity, far] of saved) {
        if (world.get(entity, Camera).ok) world.set(entity, Camera, { far });
      }
      saved.clear();
    },
  };
}

export async function createWorkspaceMaterialPreview(
  app: Pick<App, 'world' | 'assets'>,
  entity: EntityHandle,
  initialMesh: MaterialPreviewMesh = 'sphere',
  companionEntities: readonly EntityHandle[] = [],
  initialBackdrop?: MaterialPreviewBackdrop,
) {
  const { world, assets } = app;
  if (!assets) throw new TypeError('Material preview requires the runtime asset owner');
  const companions = companionEntities.filter((other) => other !== entity);
  const originalFilter = { ...world.get(entity, MeshFilter).unwrap() };
  const originalCompanionFilters = companions.map((other) => ({
    entity: other,
    filter: { ...world.get(other, MeshFilter).unwrap() },
  }));
  const original = Array.from(world.get(entity, Transform).unwrap().quat);
  const center = Array.from(world.get(entity, Transform).unwrap().pos);
  const handle = assets.create(geometry(initialMesh)).unwrap();
  assets.retain(originalFilter.assetHandle, 'mesh').unwrap();
  for (const entry of originalCompanionFilters)
    assets.retain(entry.filter.assetHandle, 'mesh').unwrap();

  let available = true;
  let mesh: MaterialPreviewMesh = initialMesh;
  let backdrop: MaterialPreviewBackdrop =
    initialBackdrop ?? (isRefractivePreviewMaterial(assets, world, entity) ? 'checker' : 'grey');
  let domeEntity: EntityHandle | undefined;
  let domeMeshHandle: AssetHandle<'mesh'> | undefined;
  let domeMaterialHandle: AssetHandle<'material'> | undefined;
  let checkerTextureHandle: AssetHandle<'texture'> | undefined;
  const cameraFar = captureCameraFarRestore(world);
  let removeDomeFarSystem: (() => void) | undefined;
  const ensureDomeCameraFar = () => {
    if (backdrop === 'grey') return;
    cameraFar.ensureFar(STUDIO_DOME_RADIUS * 2.5);
  };
  if (typeof world.addSystem === 'function' && Update !== undefined) {
    const syncSystem = defineSystem({
      name: 'forgeax:material-preview-dome-far',
      queries: [],
      commands: 'none',
      fn: () => {
        if (available && backdrop !== 'grey' && cameraFar.count() === 0) ensureDomeCameraFar();
      },
    });
    const added = world.addSystem(Update, syncSystem);
    if (!added || added.ok !== false) {
      removeDomeFarSystem = () => {
        if (typeof world.removeSystem === 'function') world.removeSystem(Update, syncSystem);
      };
    }
  }

  const releaseDome = () => {
    if (domeEntity !== undefined) {
      if (world.get(domeEntity, MeshFilter).ok) world.despawn(domeEntity);
      domeEntity = undefined;
    }
    if (domeMaterialHandle !== undefined) {
      assets.release(domeMaterialHandle);
      domeMaterialHandle = undefined;
    }
    if (domeMeshHandle !== undefined) {
      assets.release(domeMeshHandle);
      domeMeshHandle = undefined;
    }
    if (checkerTextureHandle !== undefined) {
      assets.release(checkerTextureHandle);
      checkerTextureHandle = undefined;
    }
    cameraFar.restore();
  };

  const applyBackdrop = (next: MaterialPreviewBackdrop) => {
    if (next === 'grey') {
      releaseDome();
      return;
    }
    checkerTextureHandle ??= assets.create(createStudioCheckerTexture()).unwrap();
    domeMeshHandle ??= assets
      .create(createSphereGeometry(STUDIO_DOME_RADIUS, 32, 16).unwrap())
      .unwrap();
    const nextMat = buildDomeMaterial(next, checkerTextureHandle);
    if (domeMaterialHandle === undefined) {
      domeMaterialHandle = assets.create(nextMat).unwrap();
    } else {
      assets.replace(domeMaterialHandle, nextMat).unwrap();
    }
    domeEntity ??= world
      .spawn(
        { component: Transform, data: { pos: [...center] } },
        { component: MeshFilter, data: { assetHandle: domeMeshHandle } },
        { component: MeshRenderer, data: { materials: [domeMaterialHandle] } },
      )
      .unwrap();
    cameraFar.ensureFar(STUDIO_DOME_RADIUS * 2.5);
  };

  world.set(entity, MeshFilter, { assetHandle: handle }).unwrap();
  for (const other of companions) world.set(other, MeshFilter, { assetHandle: handle }).unwrap();
  if (backdrop !== 'grey') applyBackdrop(backdrop);

  const get = (): MaterialPreviewState => {
    requireWorkspaceCapability(available, 'A live material preview');
    if (backdrop !== 'grey' && cameraFar.count() === 0) ensureDomeCameraFar();
    return {
      mesh,
      backdrop,
      rotation: Array.from(world.get(entity, Transform).unwrap().quat),
      center: [...center],
      radius: 1,
    };
  };
  const setRotation = (nextQuat: readonly number[]) => {
    world.set(entity, Transform, { quat: nextQuat }).unwrap();
    for (const other of companions) {
      if (world.get(other, Transform).ok) world.set(other, Transform, { quat: nextQuat }).unwrap();
    }
  };
  const material: MaterialPreviewControl = {
    get,
    set(input) {
      get();
      const update = normalizeSetInput(input);
      if (update.mesh !== undefined && !VALID_MESHES.has(update.mesh))
        throw new TypeError(
          'Material preview mesh must be sphere, cylinder, plane, cube or shaderball',
        );
      if (update.backdrop !== undefined && !VALID_BACKDROPS.has(update.backdrop))
        throw new TypeError('Material preview backdrop must be grey, dark or checker');
      if (update.mesh !== undefined && update.mesh !== mesh) {
        assets.replace(handle, geometry(update.mesh)).unwrap();
        mesh = update.mesh;
      }
      if (update.backdrop !== undefined && update.backdrop !== backdrop) {
        applyBackdrop(update.backdrop);
        backdrop = update.backdrop;
      }
      return get();
    },
    rotate({ yaw, pitch }) {
      const current = get();
      if (![yaw, pitch].every((value) => typeof value === 'number' && Number.isFinite(value)))
        throw new TypeError('Material rotation requires finite yaw and pitch in radians');
      const rotation = quat.rotateAxis(quat.create(), current.rotation, [0, 1, 0], yaw);
      quat.rotateAxis(rotation, rotation, [1, 0, 0], pitch);
      setRotation(Array.from(rotation));
      return get();
    },
    reset() {
      get();
      setRotation(original);
      return get();
    },
  };
  return {
    material,
    async close() {
      if (!available) return;
      available = false;
      removeDomeFarSystem?.();
      removeDomeFarSystem = undefined;
      releaseDome();
      if (world.get(entity, MeshFilter).ok) world.set(entity, MeshFilter, originalFilter).unwrap();
      if (world.get(entity, Transform).ok)
        world.set(entity, Transform, { quat: original }).unwrap();
      for (const entry of originalCompanionFilters) {
        if (world.get(entry.entity, MeshFilter).ok)
          world.set(entry.entity, MeshFilter, entry.filter).unwrap();
        if (world.get(entry.entity, Transform).ok)
          world.set(entry.entity, Transform, { quat: original }).unwrap();
      }
      assets.release(handle).unwrap();
      assets.release(originalFilter.assetHandle).unwrap();
      for (const entry of originalCompanionFilters)
        assets.release(entry.filter.assetHandle).unwrap();
    },
  };
}
