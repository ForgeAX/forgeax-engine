import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import {
  BLOOM_ENABLED,
  Layer,
  MeshFilter,
  MeshRenderer,
  Camera as NativeCamera,
  DirectionalLight as NativeDirectionalLight,
  Fog as NativeFog,
  PointLightShadow as NativePointLightShadow,
  SpotLight as NativeSpotLight,
  RenderTargetEnvironment,
  SkyboxBackground,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type {
  AssetHandle,
  MaterialAsset,
  MaterialTextureValue,
  MeshAsset,
  SamplerAsset,
  TextureAsset,
} from '@forgeax/engine-types';
import {
  type BufferGeometry,
  type Camera,
  CanvasTexture,
  type Color,
  LinearToneMapping,
  type Material,
  Mesh,
  MeshBasicMaterial,
  NoToneMapping,
  type Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Quaternion,
  Scene,
  type ShaderMaterial,
  type Texture,
  type ToneMapping,
  Vector3,
} from 'three/src/Three.Core.js';
import { cameraData, SourceCameraRows, writeSceneClearColor } from './camera';
import { type ExternalTextures, isExternalTexture } from './external-textures';
import { geometryValues, projectGeometry } from './geometry';
import { isShaderMaterial, shaderMaterialState } from './glsl-material';
import type { ReadyGlslMaterial, ThreeGlslMaterials } from './glsl-materials';
import { hasCompileHook } from './glsl-stock';
import { materialTextures, materialValues, projectMaterial } from './material';
import type { ThreePostProcessing } from './post-processing';
import { isTargetTexture, type RenderTargets } from './render-targets';
import type { SceneProjection } from './scene';
import { SharedAssets } from './shared-assets';
import {
  projectSampler,
  projectTextureUpload,
  samplerValues,
  textureCoordinates,
  textureUploadPending,
  textureValues,
} from './texture';
import { TextureStorage } from './texture-storage';

export interface OverlayCameraSettings {
  readonly toneMapping: number;
  readonly exposure: number;
  readonly antialias: number;
  readonly bloom?: ThreePostProcessing['bloom'];
  readonly clearColor: Color;
  readonly clearAlpha: number;
}

export interface PreparedOverlayDraw {
  readonly entity: EntityHandle;
  readonly restore: () => void;
}

const ALL_LAYER_BITS = 0xffffffff;
const TOP_LAYER_BIT = 0x80000000;

function isEligibleBasicMaterial(material: MeshBasicMaterial): boolean {
  return (
    Object.getPrototypeOf(material) === MeshBasicMaterial.prototype &&
    material.alphaMap === null &&
    material.aoMap === null &&
    material.envMap === null &&
    material.lightMap === null &&
    material.specularMap === null &&
    !material.wireframe &&
    !material.vertexColors &&
    (material.map === null || !(material.map instanceof CanvasTexture)) &&
    !hasCompileHook(material)
  );
}

function isEligibleOverlayRoot(
  scene: Object3D,
  camera: Camera,
): scene is Mesh<BufferGeometry, MeshBasicMaterial | ShaderMaterial> {
  if (
    !(scene instanceof Mesh) ||
    scene.children.length !== 0 ||
    scene.parent !== null ||
    !(camera instanceof OrthographicCamera) ||
    camera.parent !== null ||
    Array.isArray(scene.material)
  )
    return false;
  const material = scene.material;
  return (
    (material instanceof MeshBasicMaterial && isEligibleBasicMaterial(material)) ||
    isShaderMaterial(material)
  );
}

function appendBindingSignature(
  signature: unknown[],
  parameter: string,
  binding: MaterialTextureValue,
): void {
  const texRef = 'source' in binding ? binding.source : binding.texture;
  signature.push(
    parameter,
    texRef,
    binding.sampler,
    binding.coordinates?.set,
    binding.coordinates?.transform?.offset?.[0],
    binding.coordinates?.transform?.offset?.[1],
    binding.coordinates?.transform?.scale?.[0],
    binding.coordinates?.transform?.scale?.[1],
    binding.coordinates?.transform?.rotation,
  );
}

function createOverlayQueries(world: World) {
  return {
    meshRenderers: world.query({ read: [MeshRenderer] }).unwrap(),
    fog: world.query({ read: [NativeFog] }).unwrap(),
    skybox: world.query({ read: [SkyboxBackground] }).unwrap(),
    targetEnv: world.query({ read: [RenderTargetEnvironment] }).unwrap(),
    dirLights: world.query({ read: [NativeDirectionalLight] }).unwrap(),
    spotLights: world.query({ read: [NativeSpotLight] }).unwrap(),
    pointShadows: world.query({ read: [NativePointLightShadow] }).unwrap(),
  };
}

function detachFog(
  world: World,
  query: ReturnType<typeof createOverlayQueries>['fog'],
): () => void {
  const restores: (() => void)[] = [];
  const entities: EntityHandle[] = [];
  query.forEach((row) => {
    const cur = world.get(row.entity, NativeFog);
    if (cur.ok) {
      const entity = row.entity;
      const data = cur.value;
      entities.push(entity);
      restores.push(() => world.addComponent(entity, { component: NativeFog, data }).unwrap());
    }
  });
  for (const entity of entities) world.removeComponent(entity, NativeFog).unwrap();
  return () => {
    for (const restore of restores) restore();
  };
}

function detachSkybox(
  world: World,
  query: ReturnType<typeof createOverlayQueries>['skybox'],
): () => void {
  const restores: (() => void)[] = [];
  const entities: EntityHandle[] = [];
  query.forEach((row) => {
    const cur = world.get(row.entity, SkyboxBackground);
    if (cur.ok) {
      const entity = row.entity;
      const data = cur.value;
      entities.push(entity);
      restores.push(() =>
        world.addComponent(entity, { component: SkyboxBackground, data }).unwrap(),
      );
    }
  });
  for (const entity of entities) world.removeComponent(entity, SkyboxBackground).unwrap();
  return () => {
    for (const restore of restores) restore();
  };
}

function detachStaleTargetEnv(
  world: World,
  query: ReturnType<typeof createOverlayQueries>['targetEnv'],
  targets: RenderTargets,
): () => void {
  const restores: (() => void)[] = [];
  const entities: EntityHandle[] = [];
  query.forEach((row) => {
    const cur = world.get(row.entity, RenderTargetEnvironment);
    if (cur.ok && !targets.isLiveEnvironment(cur.value.source)) {
      const entity = row.entity;
      const data = cur.value;
      entities.push(entity);
      restores.push(() =>
        world.addComponent(entity, { component: RenderTargetEnvironment, data }).unwrap(),
      );
    }
  });
  for (const entity of entities) world.removeComponent(entity, RenderTargetEnvironment).unwrap();
  return () => {
    for (const restore of restores) restore();
  };
}

function detachPointShadows(
  world: World,
  query: ReturnType<typeof createOverlayQueries>['pointShadows'],
): () => void {
  const restores: (() => void)[] = [];
  const entities: EntityHandle[] = [];
  query.forEach((row) => {
    const cur = world.get(row.entity, NativePointLightShadow);
    if (cur.ok) {
      const entity = row.entity;
      const data = cur.value;
      entities.push(entity);
      restores.push(() =>
        world.addComponent(entity, { component: NativePointLightShadow, data }).unwrap(),
      );
    }
  });
  for (const entity of entities) world.removeComponent(entity, NativePointLightShadow).unwrap();
  return () => {
    for (const restore of restores) restore();
  };
}

/**
 * Keeps the primary 3D `Scene` resident in the single attached `World` while serving
 * `clear()`, readback flushes, and standalone fullscreen-quad passes (`FullScreenQuad`,
 * `EffectComposer`, `GTAOPass`) via reserved-layer overlay entities instead of despawning
 * and respawning all scene entities between passes.
 */
export class MultipassProjections {
  private primaryRoot: Object3D | undefined;
  private primaryPendingSweep = false;
  private clearEntity: EntityHandle | undefined;
  private overlayQuadEntity: EntityHandle | undefined;
  private overlayCameraEntity: EntityHandle | undefined;
  private overlayActive = false;

  private readonly clearCamera = new PerspectiveCamera();
  private readonly clearRows = new SourceCameraRows();
  private readonly overlayRows = new SourceCameraRows();
  private readonly posScratch = new Vector3();
  private readonly quatScratch = new Quaternion();
  private readonly scaleScratch = new Vector3();

  private readonly geometries: SharedAssets<BufferGeometry, MeshAsset>;
  private readonly materials: SharedAssets<Material, MaterialAsset>;
  private readonly textures: SharedAssets<Texture, TextureAsset>;
  private readonly samplers: SharedAssets<Texture, SamplerAsset>;
  private readonly overlayStores: readonly Pick<
    SharedAssets<BufferGeometry, MeshAsset>,
    'begin' | 'commit' | 'abort' | 'sweepDeferred' | 'dispose'
  >[];
  private readonly queries: ReturnType<typeof createOverlayQueries>;

  constructor(
    private readonly projection: SceneProjection,
    private readonly assets: AssetRegistry,
    private readonly external: ExternalTextures,
    private readonly targets: RenderTargets,
    private readonly prepareMaterialPrograms: (
      material: MaterialAsset,
      skinned?: boolean,
    ) => MaterialAsset,
    private readonly glslMaterials: ThreeGlslMaterials,
  ) {
    this.geometries = new SharedAssets(assets);
    this.materials = new SharedAssets(assets);
    this.textures = new SharedAssets(assets, new TextureStorage(assets));
    this.samplers = new SharedAssets(assets);
    this.overlayStores = [this.geometries, this.materials, this.textures, this.samplers];
    this.queries = createOverlayQueries(projection.world);
  }

  /** Marks that `primary` is about to sync `root` and hides any active overlay quad. */
  beforePrimaryDraw(root: Object3D, offscreen: boolean): void {
    if (root instanceof Scene) this.primaryRoot = root;
    this.primaryPendingSweep = offscreen;
    this.hideOverlayQuad();
  }

  /** Sweeps deferred primary & overlay resources once a display frame completes via overlay. */
  afterDisplayDraw(usedOverlay: boolean): void {
    if (usedOverlay && this.primaryPendingSweep) {
      this.projection.sweepDeferred();
      this.primaryPendingSweep = false;
    }
    if (usedOverlay) {
      for (const store of this.overlayStores) store.sweepDeferred();
    }
  }

  /**
   * Prepares a persistent zero-layer camera entity inside `projection.world` for `clear()`
   * and readback flushes without touching or despawning primary scene entities.
   */
  prepareClear(
    clearColor: Color,
    clearAlpha: number,
    toneMapping: ToneMapping,
    toneMappingExposure: number,
    antialias: number,
  ): PreparedOverlayDraw {
    const data = cameraData(
      this.clearCamera,
      toneMapping === NoToneMapping ? LinearToneMapping : toneMapping,
      toneMapping === NoToneMapping ? 1 : toneMappingExposure,
      this.clearRows,
    );
    data.cullMask = 0;
    data.antialias = antialias;
    data.bloom = NativeCamera.fields.bloom.default as number;
    writeSceneClearColor(data.clearColor, this.clearCamera, clearColor, clearAlpha);
    const world = this.projection.world;
    if (this.clearEntity === undefined) {
      this.clearEntity = world
        .spawn({ component: Transform, data: {} }, { component: NativeCamera, data })
        .unwrap();
    } else {
      world.set(this.clearEntity, NativeCamera, data).unwrap();
    }
    const restore = this.suppressPrimarySceneState(true, true);
    return { entity: this.clearEntity, restore };
  }

  /** Temporarily suppresses shadow casting for unlit override-material passes (e.g. GTAOPass normal). */
  suppressShadows(): () => void {
    return this.suppressPrimarySceneState(false, false);
  }

  /**
   * Attempts to prepare a standalone fullscreen-quad pass on a reserved render layer inside
   * `projection.world`, preserving all primary `Scene` entities and change tracking.
   * Returns `undefined` when the draw must fall back to full `SceneProjection.sync()`.
   */
  tryPrepareOverlay(
    scene: Object3D,
    camera: Camera,
    settings: OverlayCameraSettings,
    renderHeight: number,
    offscreen: boolean,
  ): PreparedOverlayDraw | undefined {
    if (this.primaryRoot === undefined || scene === this.primaryRoot || scene instanceof Scene)
      return undefined;
    if (!isEligibleOverlayRoot(scene, camera)) return undefined;
    const overlayBit = this.findFreeLayerBit();
    if (overlayBit === undefined) return undefined;
    if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    if (camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();

    const material = scene.material;
    const readyGlsl = isShaderMaterial(material)
      ? this.glslMaterials.program(material, false)
      : undefined;
    if (!this.canBindOverlayTextures(material, readyGlsl)) return undefined;

    const { meshHandle, materialHandle } = this.syncOverlayAssets(
      scene,
      material,
      readyGlsl,
      camera,
      renderHeight,
      offscreen,
    );
    const camEntity = this.writeOverlayEntities(
      scene,
      camera,
      settings,
      overlayBit,
      meshHandle,
      materialHandle,
    );
    const restore = this.suppressPrimarySceneState(true, true);
    return { entity: camEntity, restore };
  }

  private syncOverlayAssets(
    scene: Mesh<BufferGeometry, MeshBasicMaterial | ShaderMaterial>,
    material: MeshBasicMaterial | ShaderMaterial,
    readyGlsl: ReadyGlslMaterial | undefined,
    camera: Camera,
    renderHeight: number,
    offscreen: boolean,
  ): {
    readonly meshHandle: AssetHandle<'mesh'> | undefined;
    readonly materialHandle: AssetHandle<'material'> | undefined;
  } {
    for (const store of this.overlayStores) store.begin();
    let meshHandle: AssetHandle<'mesh'> | undefined;
    let materialHandle: AssetHandle<'material'> | undefined;
    try {
      if (scene.visible) {
        if (isShaderMaterial(material)) {
          if (readyGlsl !== undefined) {
            meshHandle = this.syncOverlayGeometry(scene.geometry);
            if (meshHandle !== undefined) {
              materialHandle = this.syncOverlayShaderMaterial(
                material,
                readyGlsl,
                camera,
                renderHeight,
              );
            }
          }
        } else {
          meshHandle = this.syncOverlayGeometry(scene.geometry);
          if (meshHandle !== undefined) materialHandle = this.syncOverlayBasicMaterial(material);
        }
      }
      for (const store of this.overlayStores) store.commit(!offscreen);
    } catch (error) {
      for (const store of this.overlayStores) store.abort(true);
      throw error;
    }
    return { meshHandle, materialHandle };
  }

  private findFreeLayerBit(): number | undefined {
    let used = 0;
    const overlayEntity = this.overlayQuadEntity;
    this.queries.meshRenderers.forEach((row) => {
      if (row.entity === overlayEntity) return;
      const renderer = row.get(MeshRenderer);
      if (renderer.materials.length > 0) used = (used | renderer.renderLayers) >>> 0;
    });
    if ((used & TOP_LAYER_BIT) === 0) return TOP_LAYER_BIT;
    if (used === ALL_LAYER_BITS) return undefined;
    for (let bit = 30; bit >= 1; bit--) {
      const mask = (1 << bit) >>> 0;
      if ((used & mask) === 0) return mask;
    }
    return undefined;
  }

  private canBindOverlayTextures(
    material: MeshBasicMaterial | ShaderMaterial,
    readyGlsl: ReadyGlslMaterial | undefined,
  ): boolean {
    if (isShaderMaterial(material)) {
      if (readyGlsl === undefined) return true;
      for (const [, texture] of readyGlsl.samplers) {
        if (!this.canBindTexture(texture)) return false;
      }
      return true;
    }
    return material.map === null || this.canBindTexture(material.map);
  }

  private canBindTexture(texture: Texture): boolean {
    if (texture instanceof CanvasTexture) return false;
    if (isTargetTexture(texture)) return true;
    if (isExternalTexture(texture)) return this.external.binding(texture) !== undefined;
    return !textureUploadPending(texture);
  }

  private resolveTextureBinding(texture: Texture, withCoordinates: boolean): MaterialTextureValue {
    const sampler = (
      this.samplers.read(texture, samplerValues(texture)) ??
      this.samplers.write(texture, samplerValues(texture), projectSampler(texture).unwrap())
    ).handle;
    const coordinates = withCoordinates ? textureCoordinates(texture).unwrap() : undefined;
    if (isTargetTexture(texture)) {
      const targetBinding = this.targets.binding(texture);
      if (targetBinding === undefined) throw new Error('overlay target texture has no binding');
      return {
        ...targetBinding,
        sampler,
        ...(coordinates === undefined ? {} : { coordinates }),
      } as MaterialTextureValue;
    }
    if (isExternalTexture(texture)) {
      const externalBinding = this.external.binding(texture);
      if (externalBinding === undefined) throw new Error('overlay external texture has no binding');
      return {
        ...externalBinding,
        sampler,
        ...(coordinates === undefined ? {} : { coordinates }),
      } as MaterialTextureValue;
    }
    const values = textureValues(texture);
    const previous = this.textures.read(texture, undefined)?.payload;
    const uploaded =
      this.textures.read(texture, values) ??
      this.textures.write(texture, values, projectTextureUpload(texture, previous).unwrap());
    return {
      texture: uploaded.handle,
      sampler,
      ...(coordinates === undefined ? {} : { coordinates }),
    };
  }

  private syncOverlayGeometry(geometry: BufferGeometry): AssetHandle<'mesh'> | undefined {
    const values = geometryValues(geometry, false);
    const cached = this.geometries.read(geometry, values);
    if (cached !== undefined) return cached.handle;
    const projected = projectGeometry(geometry, false).unwrap();
    if (projected === undefined) return undefined;
    return this.geometries.write(geometry, values, projected).handle;
  }

  private syncOverlayBasicMaterial(material: MeshBasicMaterial): AssetHandle<'material'> {
    const textures = materialTextures(material);
    const bindings: Record<string, MaterialTextureValue> = {};
    const signature: unknown[] = [];
    for (const [parameter, texture] of textures) {
      const binding = this.resolveTextureBinding(texture, true);
      bindings[parameter] = binding;
      appendBindingSignature(signature, parameter, binding);
    }
    const base = materialValues(material);
    const cached = this.materials.read(material, base, 'overlay-basic', signature);
    if (cached !== undefined) return cached.handle;
    let payload = projectMaterial(material, bindings, false, false).unwrap();
    payload = this.prepareMaterialPrograms(payload, false);
    return this.materials.write(material, [...base, ...signature], payload, 'overlay-basic').handle;
  }

  private syncOverlayShaderMaterial(
    material: ShaderMaterial,
    ready: ReadyGlslMaterial,
    camera: Camera,
    renderHeight: number,
  ): AssetHandle<'material'> {
    const bindings: Record<string, MaterialTextureValue> = {};
    const signature: unknown[] = [];
    for (const [parameter, texture] of ready.samplers) {
      const binding = this.resolveTextureBinding(texture, false);
      bindings[parameter] = binding;
      appendBindingSignature(signature, parameter, binding);
    }
    const base = [material.version, ready.program.key, ...shaderMaterialState(material)];
    let handle = this.materials.read(material, base, 'overlay-glsl', signature)?.handle;
    const written = handle === undefined;
    if (handle === undefined) {
      const payload = ready.asset({
        ...this.glslMaterials.values(
          ready,
          material,
          'overlay-glsl',
          undefined,
          camera,
          renderHeight,
        ),
        ...bindings,
      });
      handle = this.materials.write(
        material,
        [...base, ...signature],
        payload,
        'overlay-glsl',
      ).handle;
    }
    const patch = this.glslMaterials.values(
      ready,
      material,
      'overlay-glsl',
      handle,
      camera,
      renderHeight,
    );
    if (patch !== undefined && !written) {
      this.assets.update<'material', MaterialAsset>(handle, { values: patch }).unwrap();
    }
    return handle;
  }

  private writeTransform(entity: EntityHandle, object: Object3D): void {
    object.matrixWorld.decompose(this.posScratch, this.quatScratch, this.scaleScratch);
    this.projection.world
      .set(entity, Transform, {
        pos: [this.posScratch.x, this.posScratch.y, this.posScratch.z],
        quat: [this.quatScratch.x, this.quatScratch.y, this.quatScratch.z, this.quatScratch.w],
        scale: [this.scaleScratch.x, this.scaleScratch.y, this.scaleScratch.z],
      })
      .unwrap();
  }

  private writeOverlayEntities(
    quad: Mesh,
    camera: Camera,
    settings: OverlayCameraSettings,
    overlayBit: number,
    meshHandle: AssetHandle<'mesh'> | undefined,
    materialHandle: AssetHandle<'material'> | undefined,
  ): EntityHandle {
    const world = this.projection.world;
    if (this.overlayQuadEntity === undefined) {
      this.overlayQuadEntity = world
        .spawn(
          { component: Transform, data: {} },
          { component: MeshFilter, data: {} },
          { component: MeshRenderer, data: { materials: [], renderLayers: 0 } },
          { component: Layer, data: { value: 0 } },
        )
        .unwrap();
    }
    this.writeTransform(this.overlayQuadEntity, quad);
    if (meshHandle !== undefined && materialHandle !== undefined) {
      world.set(this.overlayQuadEntity, MeshFilter, { assetHandle: meshHandle }).unwrap();
      world
        .set(this.overlayQuadEntity, MeshRenderer, {
          materials: [materialHandle],
          renderLayers: overlayBit,
          frustumCulled: false,
        })
        .unwrap();
      this.overlayActive = true;
    } else {
      world.set(this.overlayQuadEntity, MeshRenderer, { materials: [], renderLayers: 0 }).unwrap();
      this.overlayActive = false;
    }

    const camData = cameraData(camera, settings.toneMapping, settings.exposure, this.overlayRows);
    const fields = NativeCamera.fields;
    camData.cullMask = overlayBit;
    camData.bloom = settings.bloom === undefined ? (fields.bloom.default as number) : BLOOM_ENABLED;
    camData.bloomIntensity = settings.bloom?.intensity ?? (fields.bloomIntensity.default as number);
    camData.bloomRadius = settings.bloom?.radius ?? (fields.bloomRadius.default as number);
    camData.bloomThreshold = settings.bloom?.threshold ?? (fields.bloomThreshold.default as number);
    camData.antialias = settings.antialias;
    writeSceneClearColor(camData.clearColor, quad, settings.clearColor, settings.clearAlpha);
    if (this.overlayCameraEntity === undefined) {
      this.overlayCameraEntity = world
        .spawn({ component: Transform, data: {} }, { component: NativeCamera, data: camData })
        .unwrap();
    } else {
      world.set(this.overlayCameraEntity, NativeCamera, camData).unwrap();
    }
    this.writeTransform(this.overlayCameraEntity, camera);
    return this.overlayCameraEntity;
  }

  private suppressPrimarySceneState(suppressFog: boolean, suppressSkybox: boolean): () => void {
    const world = this.projection.world;
    const restoreFog = suppressFog ? detachFog(world, this.queries.fog) : undefined;
    const restoreSkybox = suppressSkybox ? detachSkybox(world, this.queries.skybox) : undefined;
    const restoreTargetEnv = detachStaleTargetEnv(world, this.queries.targetEnv, this.targets);
    const restorePointShadows = detachPointShadows(world, this.queries.pointShadows);
    const savedDirLights: EntityHandle[] = [];
    const savedSpotLights: EntityHandle[] = [];
    this.queries.dirLights.forEach((row) => {
      if (row.get(NativeDirectionalLight).castShadow) savedDirLights.push(row.entity);
    });
    this.queries.spotLights.forEach((row) => {
      if (row.get(NativeSpotLight).castShadow) savedSpotLights.push(row.entity);
    });
    for (const entity of savedDirLights)
      world.set(entity, NativeDirectionalLight, { castShadow: false }).unwrap();
    for (const entity of savedSpotLights)
      world.set(entity, NativeSpotLight, { castShadow: false }).unwrap();

    return () => {
      restoreFog?.();
      restoreSkybox?.();
      restoreTargetEnv();
      restorePointShadows();
      for (const entity of savedDirLights)
        world.set(entity, NativeDirectionalLight, { castShadow: true }).unwrap();
      for (const entity of savedSpotLights)
        world.set(entity, NativeSpotLight, { castShadow: true }).unwrap();
      this.hideOverlayQuad();
    };
  }

  private hideOverlayQuad(): void {
    if (!this.overlayActive || this.overlayQuadEntity === undefined) return;
    this.projection.world
      .set(this.overlayQuadEntity, MeshRenderer, { materials: [], renderLayers: 0 })
      .unwrap();
    this.overlayActive = false;
  }

  dispose(): void {
    for (const store of this.overlayStores) store.dispose();
    this.clearEntity = undefined;
    this.overlayQuadEntity = undefined;
    this.overlayCameraEntity = undefined;
    this.overlayActive = false;
    this.primaryRoot = undefined;
  }
}
