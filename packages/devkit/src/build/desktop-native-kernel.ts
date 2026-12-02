// Real ForgeAX ECS World + AssetRegistry bridge into @forgeax/engine-render-kernel/native.
// Extracts live Transform/GlobalTransform, Camera, MeshFilter, MeshRenderer, Visibility,
// ShadowParticipation, DirectionalLight, PointLight, and SpotLight entities and drives
// KernelStandardSceneRenderer on the dedicated Rust OS render thread (wgpu 30).

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { QueryRow, World } from '@forgeax/engine-ecs';
import {
  DEFAULT_VERTEX_ATTRIBUTE_MAP,
  decodeTangentFrame32,
  deriveVertexLayoutProjection,
  meshAttributeWindow,
} from '@forgeax/engine-geometry';
import {
  ANTIALIAS_FXAA,
  ANTIALIAS_MSAA_FXAA,
  BLOOM_ENABLED,
  CAMERA_PROJECTION_ORTHOGRAPHIC,
  Camera,
  DirectionalLight,
  Fog,
  FogModeValue,
  getActiveCamera,
  Instances,
  MeshFilter,
  MeshRenderer,
  PointLight,
  ShadowParticipation,
  SkyboxBackground,
  Skylight,
  SpotLight,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import {
  createNativeStandardSceneRenderer,
  type KernelError,
  type KernelStandardBloomInput,
  type KernelStandardFogInput,
  type KernelStandardLightInput,
  type KernelStandardMaterialInput,
  type KernelStandardMeshInput,
  type KernelStandardRenderObjectInput,
  type KernelStandardSceneRenderer,
  type KernelStandardSkyboxInput,
  type KernelStandardSkylightInput,
  type KernelStandardSubmeshInput,
  type KernelStandardWitnessFrameResult,
  kernelMat4Invert,
  kernelMat4Multiply,
  kernelMat4Ortho,
  kernelMat4Perspective,
  type NativeRenderKernel,
  type NativeStandardSceneRendererOptions,
  type NativeThreadStats,
  type NativeWindowEvent,
  packKernelMeshChannels,
  packKernelSkinnedMeshChannels,
} from '@forgeax/engine-render-kernel/native';
import { GlobalTransform } from '@forgeax/engine-scene';
import { Skin } from '@forgeax/engine-skinning';
import {
  type AssetHandle,
  type MaterialAsset,
  type MeshAsset,
  ok,
  type Result,
  type SkeletonAsset,
  type TextureAsset,
  type UiPaintSource,
} from '@forgeax/engine-types';

export interface ForgeaxDesktopNativeRendererOptions extends NativeStandardSceneRendererOptions {
  /** Override scene ambient light RGB (default [0.14, 0.17, 0.22]). */
  readonly ambientColor?: readonly [number, number, number] | undefined;
}

export interface ForgeaxDesktopNativeStats {
  readonly thread: NativeThreadStats;
  readonly trackedObjects: number;
  readonly cachedMeshes: number;
  readonly cachedMaterials: number;
  readonly cachedTextures: number;
  readonly sceneRevision: number;
  readonly framesSubmitted: number;
  readonly lastDirtyTransformCount: number;
  readonly lastUpsertCount: number;
  readonly lastRemoveCount: number;
}

interface MutableObjectSlot {
  entityId: number;
  meshKey: number;
  submeshIndex: number;
  materialKey: string | number;
  skinKey: number | undefined;
  skinAffinePoint: boolean;
  readonly worldMatrix: Float32Array;
  visible: boolean;
  castShadow: boolean;
  receiveShadow: boolean;
  frustumCulled: boolean;
  layerMask: number;
}

const renderableAccess = {
  read: [GlobalTransform, MeshFilter, MeshRenderer],
  optional: [Visibility, ShadowParticipation, Skin, Instances],
} as const;

type RenderableRow = QueryRow<
  typeof renderableAccess.read,
  readonly [],
  typeof renderableAccess.optional
>;

const DEFAULT_MATERIAL_KEY = '__forgeax_default_material__';
const DEG_TO_RAD = Math.PI / 180;
const INSTANCE_ENTITY_BASE = 1_000_000_000;

function instanceObjectId(entityId: number, index: number, submesh: number): number {
  return INSTANCE_ENTITY_BASE + entityId * 65536 + index * 16 + submesh;
}

function readColor3Or4(
  value: unknown,
  fallback: readonly [number, number, number, number],
): readonly [number, number, number, number] {
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    const arr = value as ArrayLike<number>;
    if (arr.length >= 3)
      return [
        Number(arr[0] ?? fallback[0]),
        Number(arr[1] ?? fallback[1]),
        Number(arr[2] ?? fallback[2]),
        arr.length >= 4 ? Number(arr[3] ?? fallback[3]) : fallback[3],
      ];
  }
  return fallback;
}

function readColor3(value: unknown): readonly [number, number, number] | undefined {
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    const arr = value as ArrayLike<number>;
    if (arr.length >= 3) return [Number(arr[0] ?? 0), Number(arr[1] ?? 0), Number(arr[2] ?? 0)];
  }
  return undefined;
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readTextureHandle(value: unknown): AssetHandle<'texture'> | undefined {
  if (typeof value === 'number' && value > 0) return value as AssetHandle<'texture'>;
  if (typeof value === 'object' && value !== null && 'texture' in value) {
    const tex = (value as { readonly texture?: unknown }).texture;
    if (typeof tex === 'number' && tex > 0) return tex as AssetHandle<'texture'>;
  }
  return undefined;
}

type ExtractedPackedMesh = Pick<
  KernelStandardMeshInput,
  'vertices' | 'boundsMin' | 'boundsMax' | 'skinned'
>;

function readMeshAabbBounds(aabb: ArrayLike<number>): {
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
} {
  return {
    boundsMin: [aabb[0] ?? -0.5, aabb[1] ?? -0.5, aabb[2] ?? -0.5],
    boundsMax: [aabb[3] ?? 0.5, aabb[4] ?? 0.5, aabb[5] ?? 0.5],
  };
}

const desktopMeshLayout = deriveVertexLayoutProjection(DEFAULT_VERTEX_ATTRIBUTE_MAP);

function extractUnpackedMeshVertices(mesh: MeshAsset): ExtractedPackedMesh | undefined {
  if (mesh.attributeStorage !== undefined || mesh.attributes.tangentFrame !== undefined)
    return undefined;
  const pos = mesh.attributes.position;
  if (!(pos instanceof Float32Array) || pos.length < 3) return undefined;

  const nrm = mesh.attributes.normal instanceof Float32Array ? mesh.attributes.normal : undefined;
  const uv = mesh.attributes.uv instanceof Float32Array ? mesh.attributes.uv : undefined;
  const tan = mesh.attributes.tangent instanceof Float32Array ? mesh.attributes.tangent : undefined;
  const rawSkinIdx = mesh.attributes.skinIndex as ArrayLike<number> | undefined;
  const rawSkinWgt = mesh.attributes.skinWeight;
  if (
    rawSkinWgt instanceof ArrayBuffer ||
    mesh.attributes.skinIndex instanceof ArrayBuffer ||
    mesh.attributes.normal instanceof ArrayBuffer ||
    mesh.attributes.uv instanceof ArrayBuffer ||
    mesh.attributes.tangent instanceof ArrayBuffer
  )
    return undefined;
  const hasSkin = rawSkinIdx !== undefined && rawSkinWgt !== undefined;
  const packed = hasSkin
    ? packKernelSkinnedMeshChannels(pos, nrm, uv, tan, rawSkinIdx, rawSkinWgt)
    : packKernelMeshChannels(pos, nrm, uv, tan);

  return { ...packed, skinned: hasSkin };
}

function extractPackedMeshVertices(mesh: MeshAsset): ExtractedPackedMesh {
  const unpacked = extractUnpackedMeshVertices(mesh);
  if (unpacked !== undefined) return unpacked;
  const layout = deriveVertexLayoutProjection(mesh.attributes);
  // Older inputs used empty channel declarations with an interleaved payload.
  if (
    mesh.attributeStorage === undefined &&
    mesh.attributes.position instanceof Float32Array &&
    mesh.attributes.position.length === 0 &&
    mesh.vertices.length !== 0
  )
    mesh = { ...mesh, attributeStorage: 'interleaved' };
  if (mesh.attributeStorage === 'interleaved' && layout === desktopMeshLayout) {
    const vertices = mesh.vertices;
    const count = Math.floor(vertices.length / 12) * 12;
    return {
      // The native renderer retains these rows for recovery after this synchronous borrow.
      vertices: vertices.slice(0, count),
      skinned: false,
    };
  }
  const channel = (key: keyof MeshAsset['attributes']) => meshAttributeWindow(mesh, key);
  const positions = channel('position') ?? [];
  const normals = channel('normal');
  const uvs = channel('uv');
  const tangents = channel('tangent');
  const indices = channel('skinIndex');
  const weights = channel('skinWeight');
  const skinned = indices !== undefined && weights !== undefined;
  const packed = skinned
    ? packKernelSkinnedMeshChannels(positions, normals, uvs, tangents, indices, weights)
    : packKernelMeshChannels(positions, normals, uvs, tangents);
  const frames = channel('tangentFrame');
  if (frames !== undefined) {
    const frame = new Float32Array(7);
    const stride = skinned ? 20 : 12;
    for (let i = 0; i < frames.count; i++) {
      decodeTangentFrame32(frames.data[frames.offset + i * frames.stride] as number, frame);
      const base = i * stride;
      packed.vertices[base + 3] = frame[0] as number;
      packed.vertices[base + 4] = frame[1] as number;
      packed.vertices[base + 5] = frame[2] as number;
      packed.vertices[base + 8] = frame[3] as number;
      packed.vertices[base + 9] = frame[4] as number;
      packed.vertices[base + 10] = frame[5] as number;
      packed.vertices[base + 11] = frame[6] as number;
    }
  }
  return { ...packed, skinned };
}

type EcsMaterialAsset = MaterialAsset & {
  readonly queue?: number;
  readonly shaderWgsl?: string;
  readonly customWgsl?: string;
  readonly renderState?: {
    readonly blend?: unknown;
    readonly cullMode?: 'none' | 'front' | 'back';
  };
  readonly values?: Readonly<Record<string, unknown>>;
};

function resolveMaterialCustomWgsl(
  mat: EcsMaterialAsset,
  values: Readonly<Record<string, unknown>>,
): string | undefined {
  if (typeof mat.shaderWgsl === 'string' && mat.shaderWgsl.length > 0) return mat.shaderWgsl;
  if (typeof mat.customWgsl === 'string' && mat.customWgsl.length > 0) return mat.customWgsl;
  if (typeof values.__customWgsl === 'string' && values.__customWgsl.length > 0)
    return values.__customWgsl;
  if (typeof values.shaderWgsl === 'string' && values.shaderWgsl.length > 0)
    return values.shaderWgsl;
  return undefined;
}

function resolveMaterialPbrParams(values: Readonly<Record<string, unknown>>) {
  return {
    baseColor: readColor3Or4(
      values.baseColor ?? values.albedo ?? values.color,
      [0.75, 0.75, 0.75, 1],
    ),
    roughness: readNumber(values.roughness ?? values.roughnessFactor, 0.5),
    metallic: readNumber(values.metallic ?? values.metallicFactor, 0.0),
    normalScale: readNumber(values.normalScale, 1.0),
    occlusionStrength: readNumber(values.occlusionStrength ?? values.aoStrength, 1.0),
    emissive: readColor3(values.emissive ?? values.emissiveColor),
  };
}

function resolveMaterialAlphaAndQueue(
  mat: EcsMaterialAsset,
  values: Readonly<Record<string, unknown>>,
  baseAlpha: number,
): {
  readonly alphaMode: 'opaque' | 'mask' | 'blend';
  readonly alphaCutoff: number | undefined;
  readonly transparent: boolean;
  readonly queue: number;
} {
  const alphaCutoff =
    typeof values.alphaCutoff === 'number' && Number.isFinite(values.alphaCutoff)
      ? values.alphaCutoff
      : undefined;
  const rawAlphaMode = typeof values.alphaMode === 'string' ? values.alphaMode : undefined;
  const transparent =
    rawAlphaMode === 'blend' ||
    mat.renderState?.blend !== undefined ||
    (mat.queue ?? 2000) > 2500 ||
    (rawAlphaMode !== 'mask' && baseAlpha < 0.999);
  const alphaMode: 'opaque' | 'mask' | 'blend' = transparent
    ? 'blend'
    : rawAlphaMode === 'mask' || (alphaCutoff !== undefined && alphaCutoff > 0)
      ? 'mask'
      : 'opaque';
  const queue = mat.queue ?? (transparent ? 3000 : alphaMode === 'mask' ? 2450 : 2000);
  return { alphaMode, alphaCutoff, transparent, queue };
}

/**
 * Drives a real ForgeAX ECS `World` + `AssetRegistry` directly on NativeRenderKernel's
 * dedicated Rust OS render thread (wgpu 30 Metal / DX12 / Vulkan).
 */
export class ForgeaxDesktopNativeRenderer {
  readonly renderer: KernelStandardSceneRenderer;
  readonly kernel: NativeRenderKernel;
  readonly world: World;
  readonly assets: AssetRegistry;

  private readonly ownsKernel: boolean;
  private readonly ambientColor: readonly [number, number, number] | undefined;
  private readonly uploadedMeshes = new Set<number>();
  private readonly meshSubmeshSlots = new Map<number, readonly number[]>();
  private readonly entitySubmeshCounts = new Map<number, number>();
  private readonly uploadedTextures = new Set<number>();
  private readonly materialRevisions = new Map<number, number>();
  private readonly seenMaterialsThisFrame = new Set<number>();
  private readonly objectPool: MutableObjectSlot[] = [];
  private readonly frameObjects: KernelStandardRenderObjectInput[] = [];
  private readonly frameLights: KernelStandardLightInput[] = [];

  private readonly viewMatrixScratch = new Float32Array(16);
  private readonly projMatrixScratch = new Float32Array(16);
  private readonly viewProjScratch = new Float32Array(16);
  private readonly camPosScratch: [number, number, number] = [0, 0, 5];
  private readonly clearColorScratch: [number, number, number, number] = [0.05, 0.08, 0.14, 1];
  private readonly skylightSkyScratch: [number, number, number] = [0.14, 0.17, 0.22];
  private readonly skylightGroundScratch: [number, number, number] = [0.14, 0.17, 0.22];

  private readonly renderableQuery;
  private readonly changedTransformQuery;
  private readonly metadataQueries;
  private readonly changedInstancesQuery;
  private readonly cameraQuery;
  private readonly dirLightQuery;
  private readonly pointLightQuery;
  private readonly spotLightQuery;
  private readonly skylightQuery;
  private readonly fogQuery;
  private readonly skyboxQuery;
  private readonly trackedMaterialHandles = new Map<number, AssetHandle<'material'>>();
  private readonly activeSkinnedEntities = new Map<
    number,
    {
      readonly skeleton: AssetHandle<'skeleton'>;
      readonly joints: ArrayLike<number>;
    }
  >();
  private readonly instancedEntityCounts = new Map<number, number>();
  private skinPaletteScratch = new Float32Array(64 * 16);
  private readonly instanceMatScratch = new Float32Array(16);
  private readonly instanceWorldScratch = new Float32Array(16);
  private dirtyTransformEntityIds = new Uint32Array(256);
  private dirtyTransformMatrices = new Float32Array(256 * 16);
  private lastStructureEpoch = -1;
  private initializedScene = false;
  private elapsedSeconds = 0;

  constructor(
    world: World,
    assets: AssetRegistry,
    renderer: KernelStandardSceneRenderer,
    ambientColor?: readonly [number, number, number],
    kernel?: NativeRenderKernel,
    ownsKernel = false,
  ) {
    this.world = world;
    this.assets = assets;
    this.renderer = renderer;
    this.kernel = kernel ?? (renderer.kernel as NativeRenderKernel);
    this.ownsKernel = ownsKernel;
    this.ambientColor = ambientColor;

    this.renderableQuery = world.query(renderableAccess).unwrap();
    this.changedTransformQuery = world
      .query({
        read: [GlobalTransform],
        optional: [Instances],
        with: [MeshFilter, MeshRenderer],
        changed: [GlobalTransform],
      })
      .unwrap();
    this.metadataQueries = [MeshFilter, MeshRenderer, Visibility, ShadowParticipation].map(
      (component) => world.query({ ...renderableAccess, changed: [component] }).unwrap(),
    );
    this.changedInstancesQuery = world
      .query({
        read: [GlobalTransform, MeshFilter, MeshRenderer, Instances],
        optional: [Visibility, ShadowParticipation],
        changed: [Instances],
      })
      .unwrap();
    this.cameraQuery = world.query({ read: [GlobalTransform, Camera] }).unwrap();
    this.dirLightQuery = world.query({ read: [DirectionalLight] }).unwrap();
    this.pointLightQuery = world.query({ read: [GlobalTransform, PointLight] }).unwrap();
    this.spotLightQuery = world.query({ read: [GlobalTransform, SpotLight] }).unwrap();
    this.skylightQuery = world.query({ read: [Skylight] }).unwrap();
    this.fogQuery = world.query({ read: [Fog] }).unwrap();
    this.skyboxQuery = world.query({ read: [SkyboxBackground] }).unwrap();

    // Register ForgeAX D-Q7 default mid-grey material for MeshRenderer.materials = []
    this.renderer
      .ensureMaterial({
        key: DEFAULT_MATERIAL_KEY,
        baseColor: [0.65, 0.65, 0.65, 1],
        roughness: 0.6,
        metallic: 0.0,
        label: 'forgeax-default-material',
      })
      .unwrap();
  }

  private readAsset<T>(handle: AssetHandle<string, T>): T | undefined {
    const read = this.assets.read(handle);
    return read.ok ? read.value : undefined;
  }

  private ensureEcsMesh(handle: AssetHandle<'mesh'>): boolean {
    const key = handle as unknown as number;
    if (key === 0) return false;
    if (this.uploadedMeshes.has(key)) return true;
    const borrowed = runtimeAssets(this.assets).borrowMeshForPresentation(key);
    if (!borrowed.ok) return false;
    const asset = borrowed.value;
    const extracted = extractPackedMeshVertices(asset);
    const submeshes: KernelStandardSubmeshInput[] | undefined =
      asset.submeshes !== undefined && asset.submeshes.length > 0
        ? asset.submeshes.map((s) => ({
            firstIndex: s.indexOffset ?? 0,
            indexCount: s.indexCount ?? 0,
            vertexCount: s.vertexCount ?? 0,
          }))
        : undefined;
    const slots =
      asset.submeshes !== undefined && asset.submeshes.length > 1
        ? asset.submeshes.map((s) => s.materialSlot ?? 0)
        : undefined;
    const uploaded = this.renderer.ensureMesh({
      key,
      ...extracted,
      indices: asset.indices?.slice(),
      ...(submeshes !== undefined ? { submeshes } : {}),
      ...(asset.aabb !== undefined && asset.aabb.length >= 6 ? readMeshAabbBounds(asset.aabb) : {}),
      label: `ecs-mesh-${key}`,
    });
    if (!uploaded.ok) return false;
    this.uploadedMeshes.add(key);
    if (slots !== undefined) this.meshSubmeshSlots.set(key, slots);
    return true;
  }

  private ensureEcsTexture(handle: AssetHandle<'texture'>): number | undefined {
    const key = handle as unknown as number;
    if (key === 0) return undefined;
    if (this.uploadedTextures.has(key)) return key;
    const tex = this.readAsset<TextureAsset>(handle);
    if (tex === undefined || tex.kind !== 'texture') return undefined;
    if (tex.shape.viewDimension !== '2d') return undefined;
    const { width, height } = tex.shape.extent;
    const expectedBytes = width * height * 4;
    if (tex.data.byteLength < expectedBytes) return undefined;
    const bytes =
      tex.data.byteLength === expectedBytes ? tex.data : tex.data.subarray(0, expectedBytes);
    const uploaded = this.renderer.ensureTexture({
      key,
      width,
      height,
      rgbaBytes: bytes,
      label: `ecs-tex-${key}`,
    });
    if (!uploaded.ok) return undefined;
    this.uploadedTextures.add(key);
    return key;
  }

  private ensureOptionalEcsTexture(value: unknown): number | undefined {
    const handle = readTextureHandle(value);
    return handle !== undefined ? this.ensureEcsTexture(handle) : undefined;
  }

  private registerMaterialCustomShader(
    key: number,
    mat: EcsMaterialAsset,
    values: Readonly<Record<string, unknown>>,
  ): string | undefined {
    const customWgsl = resolveMaterialCustomWgsl(mat, values);
    if (customWgsl === undefined) return undefined;
    const candidateKey = `ecs-mat-shader-${key}`;
    const reg = this.renderer.registerCustomShader(candidateKey, customWgsl, {
      label: candidateKey,
    });
    return reg.ok ? candidateKey : undefined;
  }

  private resolveMaterialTextureKeys(values: Readonly<Record<string, unknown>>): {
    readonly baseColorTextureKey?: number;
    readonly normalTextureKey?: number;
    readonly metallicRoughnessTextureKey?: number;
    readonly emissiveTextureKey?: number;
    readonly occlusionTextureKey?: number;
  } {
    const baseColorTextureKey = this.ensureOptionalEcsTexture(
      values.baseColorMap ?? values.albedoMap ?? values.diffuseMap ?? values.map,
    );
    const normalTextureKey = this.ensureOptionalEcsTexture(values.normalMap);
    const metallicRoughnessTextureKey = this.ensureOptionalEcsTexture(
      values.metallicRoughnessMap ?? values.roughnessMap ?? values.metalnessMap,
    );
    const emissiveTextureKey = this.ensureOptionalEcsTexture(values.emissiveMap);
    const occlusionTextureKey = this.ensureOptionalEcsTexture(values.occlusionMap ?? values.aoMap);
    return {
      ...(baseColorTextureKey !== undefined ? { baseColorTextureKey } : {}),
      ...(normalTextureKey !== undefined ? { normalTextureKey } : {}),
      ...(metallicRoughnessTextureKey !== undefined ? { metallicRoughnessTextureKey } : {}),
      ...(emissiveTextureKey !== undefined ? { emissiveTextureKey } : {}),
      ...(occlusionTextureKey !== undefined ? { occlusionTextureKey } : {}),
    };
  }

  private ensureEcsMaterial(handle: AssetHandle<'material'> | undefined): string | number {
    if (handle === undefined || (handle as unknown as number) === 0) return DEFAULT_MATERIAL_KEY;
    const key = handle as unknown as number;
    if (this.seenMaterialsThisFrame.has(key)) return key;
    this.seenMaterialsThisFrame.add(key);

    const revRes = this.assets.revision(handle);
    if (!revRes.ok) return DEFAULT_MATERIAL_KEY;
    const rev = revRes.value;
    if (this.materialRevisions.get(key) === rev) return key;

    const mat = this.readAsset<EcsMaterialAsset>(handle);
    if (mat === undefined || mat.kind !== 'material') return DEFAULT_MATERIAL_KEY;
    const values = mat.values ?? {};
    const customShaderKey = this.registerMaterialCustomShader(key, mat, values);
    const pbr = resolveMaterialPbrParams(values);
    const textures = this.resolveMaterialTextureKeys(values);
    const alpha = resolveMaterialAlphaAndQueue(mat, values, pbr.baseColor[3]);
    const doubleSided = mat.renderState?.cullMode === 'none';

    const desc: KernelStandardMaterialInput = {
      key,
      baseColor: pbr.baseColor,
      roughness: pbr.roughness,
      metallic: pbr.metallic,
      normalScale: pbr.normalScale,
      occlusionStrength: pbr.occlusionStrength,
      alphaMode: alpha.alphaMode,
      ...(alpha.alphaCutoff !== undefined ? { alphaCutoff: alpha.alphaCutoff } : {}),
      ...(pbr.emissive !== undefined ? { emissive: pbr.emissive } : {}),
      queue: alpha.queue,
      transparent: alpha.transparent,
      doubleSided,
      ...textures,
      ...(customShaderKey !== undefined ? { customShaderKey } : {}),
      label: `ecs-mat-${key}`,
    };
    const ensured = this.renderer.ensureMaterial(desc);
    if (!ensured.ok) return DEFAULT_MATERIAL_KEY;
    this.materialRevisions.set(key, rev);
    this.trackedMaterialHandles.set(key, handle);
    return key;
  }

  private ensureDirtyTransformBuffer(minCount: number): void {
    if (minCount <= this.dirtyTransformEntityIds.length) return;
    let next = this.dirtyTransformEntityIds.length;
    while (next < minCount) next *= 2;
    const nextIds = new Uint32Array(next);
    nextIds.set(this.dirtyTransformEntityIds);
    this.dirtyTransformEntityIds = nextIds;
    const nextMats = new Float32Array(next * 16);
    nextMats.set(this.dirtyTransformMatrices);
    this.dirtyTransformMatrices = nextMats;
  }

  private writeCameraMatrices(
    worldMat: Float32Array,
    cam: {
      readonly projection: number;
      readonly left: number;
      readonly right: number;
      readonly bottom: number;
      readonly top: number;
      readonly near: number;
      readonly far: number;
      readonly autoAspect: boolean | number;
      readonly aspect: number;
      readonly fov: number;
    },
    aspectFallback: number,
  ): void {
    this.camPosScratch[0] = worldMat[12] ?? 0;
    this.camPosScratch[1] = worldMat[13] ?? 0;
    this.camPosScratch[2] = worldMat[14] ?? 0;

    kernelMat4Invert(worldMat, this.viewMatrixScratch);
    if (cam.projection === CAMERA_PROJECTION_ORTHOGRAPHIC) {
      kernelMat4Ortho(
        cam.left,
        cam.right,
        cam.bottom,
        cam.top,
        cam.near,
        cam.far,
        this.projMatrixScratch,
      );
    } else {
      const aspect = cam.autoAspect ? aspectFallback : cam.aspect || aspectFallback;
      kernelMat4Perspective(cam.fov, aspect, cam.near, cam.far, this.projMatrixScratch);
    }
    kernelMat4Multiply(this.projMatrixScratch, this.viewMatrixScratch, this.viewProjScratch);
  }

  private writeCameraClearColor(cc: ArrayLike<number> | undefined): void {
    if (cc !== undefined && cc.length >= 4 && (cc[0] || cc[1] || cc[2] || cc[3])) {
      this.clearColorScratch[0] = cc[0] ?? 0;
      this.clearColorScratch[1] = cc[1] ?? 0;
      this.clearColorScratch[2] = cc[2] ?? 0;
      this.clearColorScratch[3] = cc[3] ?? 1;
      return;
    }
    this.clearColorScratch[0] = 0.05;
    this.clearColorScratch[1] = 0.08;
    this.clearColorScratch[2] = 0.14;
    this.clearColorScratch[3] = 1;
  }

  private extractCameraAndLights(width: number, height: number, dt: number) {
    this.elapsedSeconds += dt;
    this.seenMaterialsThisFrame.clear();
    this.frameLights.length = 0;

    const activeCamId = getActiveCamera(this.world)?.entity;
    let foundCamera = false;
    let camExposure = 1.0;
    let camCullMask = 0xffff_ffff;
    let camBloom: KernelStandardBloomInput | undefined;
    let camFxaa = false;
    const aspectFallback = Math.max(1, width) / Math.max(1, height);

    this.cameraQuery.forEach((row) => {
      const entityId = row.entity as unknown as number;
      if (foundCamera && (activeCamId === undefined || entityId !== activeCamId)) return;
      const gt = row.get(GlobalTransform);
      const cam = row.get(Camera);
      this.writeCameraMatrices(gt.world, cam, aspectFallback);
      this.writeCameraClearColor(cam.clearColor);
      camExposure = cam.exposure || 1.0;
      camCullMask = cam.cullMask >>> 0 || 0xffff_ffff;
      if (cam.bloom === BLOOM_ENABLED)
        camBloom = {
          enabled: true,
          threshold: cam.bloomThreshold,
          intensity: cam.bloomIntensity,
        };
      camFxaa = cam.antialias === ANTIALIAS_FXAA || cam.antialias === ANTIALIAS_MSAA_FXAA;
      foundCamera = true;
    });

    if (!foundCamera) {
      this.camPosScratch[0] = 0;
      this.camPosScratch[1] = 3;
      this.camPosScratch[2] = 8;
      kernelMat4Perspective(Math.PI / 4, aspectFallback, 0.1, 500, this.projMatrixScratch);
      this.viewMatrixScratch.fill(0);
      this.viewMatrixScratch[0] = 1;
      this.viewMatrixScratch[5] = 1;
      this.viewMatrixScratch[10] = 1;
      this.viewMatrixScratch[12] = 0;
      this.viewMatrixScratch[13] = -3;
      this.viewMatrixScratch[14] = -8;
      this.viewMatrixScratch[15] = 1;
      kernelMat4Multiply(this.projMatrixScratch, this.viewMatrixScratch, this.viewProjScratch);
    }

    this.dirLightQuery.forEach((row) => {
      const l = row.get(DirectionalLight);
      const id = row.entity as unknown as number;
      this.frameLights.push({
        id,
        kind: 'directional',
        direction: [l.direction[0] ?? 0, l.direction[1] ?? -1, l.direction[2] ?? 0],
        color: [l.color[0] ?? 1, l.color[1] ?? 1, l.color[2] ?? 1],
        intensity: l.intensity,
        castShadow: Boolean(l.castShadow),
        cascadeCount: l.cascadeCount ?? 1,
        shadowDistance: l.shadowDistance,
      });
    });

    this.pointLightQuery.forEach((row) => {
      const gt = row.get(GlobalTransform);
      const l = row.get(PointLight);
      const id = row.entity as unknown as number;
      this.frameLights.push({
        id,
        kind: 'point',
        position: [gt.world[12] ?? 0, gt.world[13] ?? 0, gt.world[14] ?? 0],
        color: [l.color[0] ?? 1, l.color[1] ?? 1, l.color[2] ?? 1],
        intensity: l.intensity,
        range: l.range,
      });
    });

    this.spotLightQuery.forEach((row) => {
      const gt = row.get(GlobalTransform);
      const l = row.get(SpotLight);
      const id = row.entity as unknown as number;
      this.frameLights.push({
        id,
        kind: 'spot',
        position: [gt.world[12] ?? 0, gt.world[13] ?? 0, gt.world[14] ?? 0],
        direction: [l.direction[0] ?? 0, l.direction[1] ?? -1, l.direction[2] ?? 0],
        color: [l.color[0] ?? 1, l.color[1] ?? 1, l.color[2] ?? 1],
        intensity: l.intensity,
        range: l.range,
        outerConeCos: Math.cos(Math.max(0, Math.min(89, l.outerConeDeg)) * DEG_TO_RAD),
      });
    });

    let skylight: KernelStandardSkylightInput | undefined;
    this.skylightQuery.forEach((row) => {
      if (skylight !== undefined) return;
      const sl = row.get(Skylight);
      const sc = sl.color;
      const gc = sl.groundColor;
      this.skylightSkyScratch[0] = sc[0] ?? 1;
      this.skylightSkyScratch[1] = sc[1] ?? 1;
      this.skylightSkyScratch[2] = sc[2] ?? 1;
      const hasGround =
        gc !== undefined && ((gc[0] ?? 0) > 0 || (gc[1] ?? 0) > 0 || (gc[2] ?? 0) > 0);
      if (hasGround) {
        this.skylightGroundScratch[0] = gc[0] ?? 0;
        this.skylightGroundScratch[1] = gc[1] ?? 0;
        this.skylightGroundScratch[2] = gc[2] ?? 0;
      } else {
        this.skylightGroundScratch[0] = this.skylightSkyScratch[0];
        this.skylightGroundScratch[1] = this.skylightSkyScratch[1];
        this.skylightGroundScratch[2] = this.skylightSkyScratch[2];
      }
      skylight = {
        skyColor: this.skylightSkyScratch,
        groundColor: this.skylightGroundScratch,
        intensity: sl.intensity,
      };
    });

    let fog: KernelStandardFogInput | undefined;
    this.fogQuery.forEach((row) => {
      if (fog !== undefined) return;
      const f = row.get(Fog);
      const mode: KernelStandardFogInput['mode'] =
        f.mode === FogModeValue.linear ? 'linear' : f.mode === FogModeValue.exp2 ? 'exp2' : 'exp';
      fog = {
        mode,
        color: [f.color[0] ?? 0, f.color[1] ?? 0, f.color[2] ?? 0],
        density: f.density,
        heightFalloff: f.heightFalloff,
        near: f.near,
        far: f.far,
        maxOpacity: f.maxOpacity,
      };
    });

    let skybox: KernelStandardSkyboxInput | undefined;
    this.skyboxQuery.forEach(() => {
      if (skybox !== undefined) return;
      const sky = skylight?.skyColor ?? [0.22, 0.45, 0.85];
      const ground = skylight?.groundColor ?? [0.12, 0.11, 0.1];
      skybox = {
        zenithColor: [sky[0] * 0.85, sky[1] * 0.95, sky[2] * 1.15],
        horizonColor: [
          Math.min(1, sky[0] * 1.2 + 0.12),
          Math.min(1, sky[1] * 1.2 + 0.14),
          Math.min(1, sky[2] * 1.2 + 0.16),
        ],
        groundColor: ground,
        intensity: skylight?.intensity ?? 1.0,
      };
    });

    return {
      camera: {
        viewProj: this.viewProjScratch,
        position: this.camPosScratch,
        clearColor: this.clearColorScratch,
        exposure: camExposure,
        cullMask: camCullMask,
        ...(camBloom !== undefined ? { bloom: camBloom } : {}),
        ...(camFxaa ? { fxaa: true } : {}),
      },
      skylight,
      fog,
      skybox,
    };
  }

  private uploadSkinPalette(
    entityId: number,
    skeletonHandle: AssetHandle<'skeleton'>,
    joints: ArrayLike<number>,
  ): boolean {
    const skeleton = this.readAsset<SkeletonAsset>(skeletonHandle);
    if (skeleton === undefined || skeleton.kind !== 'skeleton') return false;
    const jointCount = Math.min(skeleton.jointCount, joints.length);
    if (jointCount <= 0) return false;
    const neededFloats = jointCount * 16;
    if (this.skinPaletteScratch.length < neededFloats) {
      let next = this.skinPaletteScratch.length;
      while (next < neededFloats) next *= 2;
      this.skinPaletteScratch = new Float32Array(next);
    }
    const ibm = skeleton.inverseBindMatrices;
    for (let j = 0; j < jointCount; j++) {
      const jointEntity = joints[j];
      const gtRes =
        jointEntity !== undefined
          ? this.world.get(jointEntity as unknown as Parameters<World['get']>[0], GlobalTransform)
          : undefined;
      const outOff = j * 16;
      const ibmSlice = ibm.subarray(outOff, outOff + 16);
      if (gtRes?.ok) {
        kernelMat4Multiply(gtRes.value.world, ibmSlice, this.instanceWorldScratch);
        this.skinPaletteScratch.set(this.instanceWorldScratch, outOff);
      } else {
        this.skinPaletteScratch.set(ibmSlice, outOff);
      }
    }
    this.renderer.setSkinPalette(entityId, this.skinPaletteScratch, jointCount);
    return true;
  }

  private allocObjectSlot(): MutableObjectSlot {
    let slot = this.objectPool[this.frameObjects.length];
    if (slot === undefined) {
      slot = {
        entityId: 0,
        meshKey: 0,
        submeshIndex: 0,
        materialKey: DEFAULT_MATERIAL_KEY,
        skinKey: undefined,
        skinAffinePoint: false,
        worldMatrix: new Float32Array(16),
        visible: true,
        castShadow: true,
        receiveShadow: true,
        frustumCulled: true,
        layerMask: 1,
      };
      this.objectPool.push(slot);
    }
    this.frameObjects.push(slot);
    return slot;
  }

  private resolveSubmeshMaterialKey(
    materials: readonly number[],
    submeshSlots: readonly number[] | undefined,
    submeshIndex: number,
  ): string | number {
    const matSlot = submeshSlots !== undefined ? (submeshSlots[submeshIndex] ?? 0) : 0;
    const matHandle = (materials[matSlot] ?? materials[0]) as AssetHandle<'material'> | undefined;
    return this.ensureEcsMaterial(matHandle);
  }

  private writeInstanceWorld(
    parent: Float32Array,
    transforms: Float32Array,
    index: number,
    out: Float32Array,
  ) {
    const offset = index * 16;
    for (let k = 0; k < 16; k++) this.instanceMatScratch[k] = transforms[offset + k] as number;
    kernelMat4Multiply(parent, this.instanceMatScratch, out);
  }

  private writeObjectPose(
    slot: MutableObjectSlot,
    entityId: number,
    submesh: number,
    submeshCount: number,
    world: Float32Array,
    transforms: Float32Array | undefined,
    instance: number,
  ): void {
    if (transforms !== undefined && transforms.length >= 16) {
      slot.entityId = instanceObjectId(entityId, instance, submesh);
      this.writeInstanceWorld(world, transforms, instance, slot.worldMatrix);
    } else {
      slot.entityId = submeshCount > 1 ? entityId * 1024 + submesh : entityId;
      slot.worldMatrix.set(world);
    }
  }

  private pushRenderableSlot(
    entityId: number,
    meshHandle: AssetHandle<'mesh'>,
    mr: {
      readonly materials: readonly number[];
      readonly frustumCulled: boolean;
      readonly renderLayers: number;
    },
    gt: { readonly world: Float32Array },
    vis: { readonly state: number } | undefined,
    sp: { readonly cast: boolean; readonly receive: boolean } | undefined,
    skin:
      | {
          readonly skeleton: AssetHandle<'skeleton'>;
          readonly joints: ArrayLike<number>;
          readonly affinePoint?: boolean;
        }
      | undefined = undefined,
    instances: { readonly transforms: Float32Array } | undefined = undefined,
  ): void {
    // ForgeAX contract: Skin + Instances coexistence on one entity is forbidden.
    if (skin !== undefined && instances !== undefined) return;
    if (!this.ensureEcsMesh(meshHandle)) return;
    const meshKey = meshHandle as unknown as number;
    const submeshSlots = this.meshSubmeshSlots.get(meshKey);
    const submeshCount = submeshSlots !== undefined ? submeshSlots.length : 1;
    if (submeshCount > 1) {
      this.entitySubmeshCounts.set(entityId, submeshCount);
    } else {
      this.entitySubmeshCounts.delete(entityId);
    }

    const visible = vis === undefined || vis.state !== VisibilityStateValue.hidden;
    const castShadow = sp === undefined ? true : Boolean(sp.cast);
    const receiveShadow = sp === undefined ? true : Boolean(sp.receive);
    const layerMask = mr.renderLayers >>> 0 || 1;

    // GPU Skinning path
    let skinKey: number | undefined;
    let skinAffinePoint = false;
    if (skin !== undefined && this.uploadSkinPalette(entityId, skin.skeleton, skin.joints)) {
      skinKey = entityId;
      skinAffinePoint = Boolean(skin.affinePoint);
      this.activeSkinnedEntities.set(entityId, {
        skeleton: skin.skeleton,
        joints: skin.joints,
      });
    }
    const frustumCulled = skinKey !== undefined ? false : Boolean(mr.frustumCulled);

    const transforms = instances?.transforms;
    const instanceCount = transforms === undefined ? 0 : Math.floor(transforms.length / 16);
    if (instanceCount > 0) this.instancedEntityCounts.set(entityId, instanceCount);
    const rows = instanceCount || 1;
    for (let submesh = 0; submesh < submeshCount; submesh++) {
      const material = this.resolveSubmeshMaterialKey(mr.materials, submeshSlots, submesh);
      for (let instance = 0; instance < rows; instance++) {
        const slot = this.allocObjectSlot();
        this.writeObjectPose(slot, entityId, submesh, submeshCount, gt.world, transforms, instance);
        slot.meshKey = meshKey;
        slot.submeshIndex = submesh;
        slot.materialKey = material;
        slot.skinKey = skinKey;
        slot.skinAffinePoint = skinAffinePoint;
        slot.visible = visible;
        slot.castShadow = castShadow;
        slot.receiveShadow = receiveShadow;
        slot.frustumCulled = frustumCulled;
        slot.layerMask = layerMask;
      }
    }
  }

  private pushRenderableRow(row: RenderableRow): void {
    this.pushRenderableSlot(
      row.entity as unknown as number,
      row.get(MeshFilter).assetHandle,
      row.get(MeshRenderer),
      row.get(GlobalTransform),
      row.get(Visibility),
      row.get(ShadowParticipation),
      row.get(Skin),
      row.get(Instances),
    );
  }

  private markChangeQueriesObserved(): void {
    this.changedTransformQuery.markObserved();
    for (const query of this.metadataQueries) query.markObserved();
    this.changedInstancesQuery.markObserved();
  }

  private buildFrameBase(width: number, height: number, dt: number) {
    const { camera, skylight, fog, skybox } = this.extractCameraAndLights(width, height, dt);
    return {
      width,
      height,
      camera,
      lights: this.frameLights,
      elapsedSeconds: this.elapsedSeconds,
      deltaSeconds: dt,
      ...(this.ambientColor !== undefined ? { ambientColor: this.ambientColor } : {}),
      ...(skylight !== undefined ? { skylight } : {}),
      ...(fog !== undefined ? { fog } : {}),
      ...(skybox !== undefined ? { skybox } : {}),
    };
  }

  private extractFrame(width: number, height: number, dt: number) {
    const base = this.buildFrameBase(width, height, dt);
    this.frameObjects.length = 0;
    this.entitySubmeshCounts.clear();
    this.activeSkinnedEntities.clear();
    this.instancedEntityCounts.clear();

    this.renderableQuery.forEach((row) => {
      this.pushRenderableRow(row);
    });
    this.lastStructureEpoch = this.world.getStructureEpoch();
    this.initializedScene = true;
    this.markChangeQueriesObserved();

    return { ...base, objects: this.frameObjects };
  }

  /**
   * Extracts live ECS state and submits an async pipelined frame on the OS render thread.
   * When world archetype structure is unchanged, consumes ECS change-detection queries directly
   * so only mutated transforms/renderables are touched on the JS main thread.
   */
  submitFrameAsync(width: number, height: number, dt = 1 / 60): Result<number, KernelError> {
    const structureEpoch = this.world.getStructureEpoch();
    if (!this.initializedScene || structureEpoch !== this.lastStructureEpoch)
      return this.renderer.submitFrameAsync(this.extractFrame(width, height, dt));

    const base = this.buildFrameBase(width, height, dt);

    // Refresh any live material asset edits by O(unique materials) revision check
    for (const handle of this.trackedMaterialHandles.values()) this.ensureEcsMaterial(handle);

    // Refresh live GPU skinning palettes for active skinned characters (O(skinned * joints))
    for (const [skinEntityId, rec] of this.activeSkinnedEntities)
      this.uploadSkinPalette(skinEntityId, rec.skeleton, rec.joints);

    // Collect only metadata-changed renderables via ECS change queries
    this.frameObjects.length = 0;
    const removedEntityIds: number[] = [];
    const collectMetadata = (row: RenderableRow) => this.pushRenderableRow(row);
    for (const query of this.metadataQueries) query.forEach(collectMetadata);
    this.changedInstancesQuery.forEach((row) => {
      const entityId = row.entity as unknown as number;
      const prevCount = this.instancedEntityCounts.get(entityId) ?? 0;
      const inst = row.get(Instances);
      const nextCount = Math.floor(inst.transforms.length / 16);
      if (nextCount < prevCount) {
        const subCount = this.entitySubmeshCounts.get(entityId) ?? 1;
        for (let s = 0; s < subCount; s++)
          for (let i = nextCount; i < prevCount; i++)
            removedEntityIds.push(instanceObjectId(entityId, i, s));
      }
      this.pushRenderableSlot(
        entityId,
        row.get(MeshFilter).assetHandle,
        row.get(MeshRenderer),
        row.get(GlobalTransform),
        row.get(Visibility),
        row.get(ShadowParticipation),
        undefined,
        inst,
      );
    });

    // Collect only moved/rotated GlobalTransform rows via ECS chunked change detection
    let dirtyTransformCount = 0;
    this.changedTransformQuery.forEach((row) => {
      const entityId = row.entity as unknown as number;
      const gt = row.get(GlobalTransform);
      const subCount = this.entitySubmeshCounts.get(entityId) ?? 1;
      const inst = row.get(Instances);
      if (inst !== undefined && inst.transforms.length >= 16) {
        const instanceCount = Math.floor(inst.transforms.length / 16);
        this.ensureDirtyTransformBuffer(dirtyTransformCount + instanceCount * subCount);
        for (let s = 0; s < subCount; s++)
          for (let i = 0; i < instanceCount; i++) {
            this.writeInstanceWorld(gt.world, inst.transforms, i, this.instanceWorldScratch);
            this.dirtyTransformEntityIds[dirtyTransformCount] = instanceObjectId(entityId, i, s);
            this.dirtyTransformMatrices.set(this.instanceWorldScratch, dirtyTransformCount * 16);
            dirtyTransformCount += 1;
          }
      } else if (subCount > 1) {
        this.ensureDirtyTransformBuffer(dirtyTransformCount + subCount);
        for (let s = 0; s < subCount; s++) {
          this.dirtyTransformEntityIds[dirtyTransformCount] = entityId * 1024 + s;
          this.dirtyTransformMatrices.set(gt.world, dirtyTransformCount * 16);
          dirtyTransformCount += 1;
        }
      } else {
        this.ensureDirtyTransformBuffer(dirtyTransformCount + 1);
        this.dirtyTransformEntityIds[dirtyTransformCount] = entityId;
        this.dirtyTransformMatrices.set(gt.world, dirtyTransformCount * 16);
        dirtyTransformCount += 1;
      }
    });

    return this.renderer.submitIncrementalFrameAsync({
      ...base,
      ...(this.frameObjects.length > 0 ? { upserts: this.frameObjects } : {}),
      ...(removedEntityIds.length > 0 ? { removedEntityIds } : {}),
      dirtyTransformEntityIds: this.dirtyTransformEntityIds,
      dirtyTransformMatrices: this.dirtyTransformMatrices,
      dirtyTransformCount,
    });
  }

  /** Extracts live ECS state and executes one deterministic pixel-witness frame with readback. */
  renderWitnessFrame(
    width: number,
    height: number,
  ): Result<KernelStandardWitnessFrameResult, KernelError> {
    return this.renderer.renderWitnessFrame(this.extractFrame(width, height, 1 / 60));
  }

  setDebugLines(vertices: Float32Array | null): Result<void, KernelError> {
    return this.renderer.setDebugLines(vertices);
  }

  clearDebugLines(): void {
    this.renderer.clearDebugLines();
  }

  /**
   * Resets ECS upload caches after a native GPU device-loss recovery so the next frame
   * re-emits a complete baseline SceneDelta onto the recovered device.
   */
  resetForRecovery(): void {
    this.initializedScene = false;
    this.lastStructureEpoch = -1;
    this.uploadedMeshes.clear();
    this.meshSubmeshSlots.clear();
    this.entitySubmeshCounts.clear();
    this.uploadedTextures.clear();
    this.materialRevisions.clear();
    this.trackedMaterialHandles.clear();
    this.activeSkinnedEntities.clear();
    this.instancedEntityCounts.clear();
  }

  recover(): Result<number, KernelError> {
    const recovered = this.renderer.recover();
    if (!recovered.ok) return recovered;
    this.resetForRecovery();
    return recovered;
  }

  trimPoolTextures(): Result<number, KernelError> {
    return this.renderer.trimPoolTextures();
  }

  setUiOverlayRgba(
    width: number,
    height: number,
    rgbaBytes: Uint8Array,
    revision?: number,
  ): Result<boolean, KernelError> {
    return this.renderer.setUiOverlayRgba(width, height, rgbaBytes, revision);
  }

  clearUiOverlay(): void {
    this.renderer.clearUiOverlay();
  }

  /**
   * Evaluates a ForgeAX `UiPaintSource` (`rgba` mode) and uploads changed UI overlay bytes
   * into the retained DynamicTexture composited over the 3D scene.
   */
  paintUiSource(
    source: UiPaintSource | undefined,
    timeMs: number,
    width: number,
    height: number,
  ): Result<boolean, KernelError> {
    if (source === undefined || source.kind !== 'rgba') return ok(false);
    const bytes = source.paint(timeMs, width, height);
    if (bytes === null) return ok(false);
    return this.renderer.setUiOverlayRgba(width, height, bytes);
  }

  /**
   * Exposes a `DesktopWindow` adapter backed by NativeRenderKernel's winit window, directly
   * consumable by `createDesktopPlatform` and `createDesktopInput`.
   */
  asDesktopWindow() {
    const k = this.kernel;
    return {
      facts: () => k.getWindowFacts(),
      pollEvents: () =>
        ok(
          k
            .pollWindowEvents()
            .unwrap()
            .map((ev) => {
              if (ev.kind === 'resized' || ev.kind === 'scale-changed')
                return { kind: 'display' as const };
              return ev;
            }),
        ),
      requestRedraw: () => k.requestRedraw(),
      setPointerLock: (locked: boolean) => k.setPointerLock(locked),
      setImeArea: (area: readonly [number, number, number, number] | null) => k.setImeArea(area),
    };
  }

  pollWindowEvents(): Result<readonly NativeWindowEvent[], KernelError> {
    return this.kernel.pollWindowEvents();
  }

  resizeWindow(width: number, height: number): Result<void, KernelError> {
    return this.kernel.resizeWindow(width, height);
  }

  getWindowPhysicalSize(): Result<readonly [number, number], KernelError> {
    return this.kernel.getWindowPhysicalSize();
  }

  flush(): Result<void, KernelError> {
    return this.renderer.flush();
  }

  getStats(): Result<ForgeaxDesktopNativeStats, KernelError> {
    const thread = this.kernel.getThreadStats();
    if (!thread.ok) return thread;
    const s = this.renderer.stats();
    return ok({
      thread: thread.value,
      trackedObjects: s.objectCount,
      cachedMeshes: s.meshCount,
      cachedMaterials: s.materialCount,
      cachedTextures: s.textureCount,
      sceneRevision: s.sceneRevision,
      framesSubmitted: s.framesSubmitted,
      lastDirtyTransformCount: s.lastDirtyTransformCount,
      lastUpsertCount: s.lastUpsertCount,
      lastRemoveCount: s.lastRemoveCount,
    });
  }

  dispose(): void {
    this.renderer.dispose();
    if (this.ownsKernel) this.kernel.dispose();
  }
}

export function createForgeaxDesktopNativeRenderer(
  world: World,
  assets: AssetRegistry,
  options?: ForgeaxDesktopNativeRendererOptions,
): Result<ForgeaxDesktopNativeRenderer, KernelError> {
  const created = createNativeStandardSceneRenderer(options);
  if (!created.ok) return created;
  return ok(
    new ForgeaxDesktopNativeRenderer(
      world,
      assets,
      created.value.renderer,
      options?.ambientColor,
      created.value.kernel,
      true,
    ),
  );
}
