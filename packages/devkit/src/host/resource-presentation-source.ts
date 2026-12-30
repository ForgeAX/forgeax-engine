import { type DevKitHostBinding, isWorkspacePreview } from '../host-binding.js';
import type { DevKitAppOptions } from '../plugin-build.js';

const vfxCameraReadSource = `function readPreviewVfxCamera(world, Camera, Transform, mat4) {
  const entity = previewCameraEntities.get(world);
  if (entity === undefined) return undefined;
  const transform = world.get(entity, Transform);
  const camera = world.get(entity, Camera);
  if (!transform.ok || !camera.ok) return undefined;
  const position = new Float32Array(transform.value.pos);
  const target = previewCameraTargets.get(world) ?? [0, 0, 0];
  return {
    position, right: new Float32Array([1, 0, 0]), up: new Float32Array([0, 1, 0]),
    viewProjection: mat4.multiply(mat4.create(), mat4.perspectiveReverseZ(mat4.create(), camera.value.fov, camera.value.aspect, camera.value.near, camera.value.far), mat4.lookAt(mat4.create(), position, target, [0, 1, 0])),
  };
}`;

const previewVfxBoundsSource = `function previewVfxBounds(payload) {
  if (payload?.kind !== 'particle-effect' || payload.program?.emitters?.length === 0) return undefined;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const { bounds } of payload.program.emitters) {
    if (bounds?.kind === 'sphere' && Array.isArray(bounds.center) && typeof bounds.radius === 'number') {
      const r = bounds.radius, c = bounds.center;
      if (r < 0 || ![c[0], c[1], c[2], r].every((v) => typeof v === 'number' && Number.isFinite(v))) return undefined;
      for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], c[i] - r); hi[i] = Math.max(hi[i], c[i] + r); }
      continue;
    }
    if (bounds?.kind === 'aabb' && Array.isArray(bounds.min) && Array.isArray(bounds.max)) {
      if (![...bounds.min.slice(0, 3), ...bounds.max.slice(0, 3)].every((v) => typeof v === 'number' && Number.isFinite(v))) return undefined;
      for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], bounds.min[i]); hi[i] = Math.max(hi[i], bounds.max[i]); }
      continue;
    }
    return undefined;
  }
  if (![...lo, ...hi].every(Number.isFinite)) return undefined;
  const center = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  return { aabb: [...lo, ...hi], center, radius: Math.max(1, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2])) };
}
`;

export const previewKeyLight = {
  direction: [-0.5, -1, -0.3],
  intensity: 2,
  color: [1, 1, 1],
} as const;

export const resourcePresentationSource = `async function isSingleLayerWaterPreviewAsset(assets, guid) {
  const handles = [];
  try {
    await prepareAssetRegistry(assets);
    let currentRef = guid;
    for (let depth = 0; depth < 16 && currentRef !== undefined; depth += 1) {
      let handle = currentRef;
      if (typeof handle !== 'number') {
        const loaded = await assets.load(handle, 'material');
        if (!loaded.ok) return false;
        handle = loaded.value;
        handles.push(handle);
      }
      const read = assets.read(handle);
      if (!read.ok) return false;
      const payload = read.value;
      if (
        payload?.surface?.model === 'single-layer-water' ||
        (Array.isArray(payload?.passes) &&
          payload.passes.some((p) => p?.program?.module === 'forgeax::single-layer-water'))
      ) {
        return true;
      }
      currentRef = payload?.parent;
    }
    return false;
  } catch {
    return false;
  } finally {
    for (let i = handles.length - 1; i >= 0; i -= 1) {
      try { assets.release(handles[i]); } catch {}
    }
  }
}
async function prepareResourcePreview(app, resource, previewCanvas = canvas, presentation = {}) {
const [appPreview, workspace, ecs, geometry, assetsRuntime, render, scene, vfx, textureView] = await Promise.all([import('@forgeax/engine/app'), import('@forgeax/engine/app/workspace'), import('@forgeax/engine/ecs'), import('@forgeax/engine/geometry'), import('@forgeax/engine/assets-runtime'), import('@forgeax/engine/render'), import('@forgeax/engine/scene'), import('@forgeax/engine/vfx'), import('@forgeax/engine/app/texture-view')]);
const { createTextureWorkspacePreview, fitToolPreviewCameraToAabb } = appPreview;
const { captureEngineWorkspaceAssetBinding, createWorkspaceMeshDisplay, createWorkspaceMaterialPreview, loadEngineWorkspaceMaterialSlots } = workspace;
const { Update, defineSystem } = ecs, { createBoxGeometry, createPlaneGeometry, createPrimitiveMesh } = geometry, { VIDEO_SOURCE_PROVIDER_KEY, installDomVideoSourceProvider } = assetsRuntime, { Camera, DirectionalLight, LIGHT_FUNCTION_UV_MODE_VALUE, LightFunction, Materials, MeshFilter, MeshRenderer, Skylight, SkyboxBackground, TONEMAP_REINHARD_EXTENDED, materialSampledTextureBudget, setLightFunctionAtlasSettings } = render, { Transform } = scene, { ParticleEffectPlayer } = vfx, { textureViewSource } = textureView;
const resourceVfx = previewVfxHosts.get(app) ?? (resource?.kind === 'vfx' ? await ensureVfxRuntimeHost() : undefined);
let preparedResourceBinding, meshDisplay, materialPreview, videoSourceProvider, twoPassSyncSystem, canonicalEnvironment, cleanupPromise, resourceVfxAttached = false;
await prepareAssetRegistry(app.assets);
const assets = app.assets, ownedEntities = [], ownedHandles = [];
const createOwned = (payload) => { const h = assets.create(payload).unwrap(); ownedHandles.push(h); return h; };
const TYPED_ARRAYS = { Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array };
const decodeRuntimeValue = (value, handleMap, textureParamNames, isValuesObject = false) => {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (typeof value.__fxTypedArray === 'string' && typeof value.base64 === 'string') {
    const Ctor = TYPED_ARRAYS[value.__fxTypedArray] ?? Uint8Array;
    const binary = atob(value.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Ctor(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / Ctor.BYTES_PER_ELEMENT));
  }
  if (Array.isArray(value)) return value.map((entry) => decodeRuntimeValue(entry, handleMap, textureParamNames));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isValuesObject && typeof v === 'number' && handleMap.has(v) && (textureParamNames.has(k) || /(?:Map|Texture|Tex|Cube|Volume)$/i.test(k))) {
      out[k] = handleMap.get(v);
    } else {
      out[k] = decodeRuntimeValue(v, handleMap, textureParamNames, false);
    }
  }
  return out;
};
const adoptRuntimeSnapshot = (snapshot) => {
  const handleMap = new Map();
  for (const entry of snapshot.entries ?? []) {
    const raw = entry.payload;
    const textureParamNames = new Set();
    if (entry.kind === 'material' && Array.isArray(raw?.parameters)) {
      for (const p of raw.parameters) if (typeof p?.name === 'string' && typeof p?.type === 'string' && p.type.startsWith('texture')) textureParamNames.add(p.name);
    }
    const decoded = decodeRuntimeValue(raw, handleMap, textureParamNames);
    if (entry.kind === 'mesh' && Array.isArray(decoded?.materialSlots)) {
      decoded.materialSlots = decoded.materialSlots.map((slot) =>
        typeof slot?.defaultMaterial === 'number' && handleMap.has(slot.defaultMaterial)
          ? { ...slot, defaultMaterial: handleMap.get(slot.defaultMaterial) }
          : slot
      );
    } else if (entry.kind === 'material') {
      if (typeof decoded?.parent === 'number' && handleMap.has(decoded.parent)) decoded.parent = handleMap.get(decoded.parent);
      if (decoded?.values && typeof decoded.values === 'object' && !Array.isArray(decoded.values)) {
        decoded.values = decodeRuntimeValue(raw.values, handleMap, textureParamNames, true);
      }
    }
    const adopted = createOwned(decoded);
    handleMap.set(entry.handle, adopted);
  }
  const root = handleMap.get(snapshot.rootHandle);
  if (root === undefined) throw new Error('Runtime asset snapshot missing root handle');
  return root;
};
const loadOwned = async (guid, kind) => { const h = (await assets.load(guid, kind)).unwrap(); ownedHandles.push(h); return h; };
const resolveResourceHandle = async (res, targetKind) => res.runtimeSnapshot ? adoptRuntimeSnapshot(res.runtimeSnapshot) : loadOwned(res.guid, targetKind);
const spawnOwned = (...components) => { const s = app.world.spawn(...components); if (!s.ok) throw s.error; ownedEntities.push(s.value); return s.value; };
const cleanup = async () => {
  if (cleanupPromise !== undefined) return cleanupPromise;
  return (cleanupPromise = (async () => {
    let failure;
    if (twoPassSyncSystem !== undefined) { try { app.world.removeSystem?.(Update, twoPassSyncSystem); } catch (c) { failure = c; } twoPassSyncSystem = undefined; }
    try { await meshDisplay?.close(); meshDisplay = undefined; } catch (c) { failure ??= c; }
    try { await materialPreview?.close(); materialPreview = undefined; } catch (c) { failure ??= c; }
    try { videoSourceProvider?.dispose(); videoSourceProvider = undefined; } catch (c) { failure ??= c; }
    previewCameraEntities.delete(app.world); previewCameraTargets.delete(app.world);
    for (let i = ownedEntities.length - 1; i >= 0; i -= 1) { const d = app.world.despawn(ownedEntities[i]); if (d.ok || d.error?.code === 'stale-entity') ownedEntities.splice(i, 1); else failure ??= d.error; }
    if (resourceVfxAttached) { const d = await resourceVfx.detachWorld({ world: app.world }); if (d.ok) resourceVfxAttached = false; else failure ??= d.error; }
    for (let i = ownedHandles.length - 1; i >= 0; i -= 1) { const r = assets.release(ownedHandles[i]); if (r.ok || r.error?.code === 'asset-owner-closed') ownedHandles.splice(i, 1); else failure ??= r.error; }
    preparedResourceBinding = undefined;
    if (failure !== undefined) throw failure;
  })().catch((c) => { cleanupPromise = undefined; throw c; }));
};
try {
if (resource !== undefined) {
  if (resource.kind === 'texture' || resource.kind === 'equirect' || resource.kind === 'gpu-texture' || resource.kind === 'texture-generator') {
    const resourceHandle = await resolveResourceHandle(resource, resource.kind), payload = assets.read(resourceHandle).unwrap();
    if (!['texture', 'equirect', 'texture-generator', 'gpu-texture'].includes(payload.kind)) throw new Error('Texture preview requires TextureAsset or EquirectAsset');
    const firstOutput = payload.kind === 'texture-generator' ? Object.keys(payload.outputs)[0] : undefined;
    const source = payload.kind === 'texture-generator' ? { kind: 'gpu-texture', ...payload.outputs[firstOutput], source: { kind: 'generated', generator: resource.guid, output: firstOutput } } : textureViewSource(payload);
    const ownerFacts = presentation.evidence === false ? undefined : await previewOwnerFacts(assets, { ...resource, kind: 'texture' }, source), assetBinding = captureEngineWorkspaceAssetBinding(assets, resourceHandle);
    const owner = createTextureWorkspacePreview(app.world, assets, resourceHandle, presentation.background === 'transparent' ? { background: presentation.background, ...(presentation.textureChannels === undefined ? {} : { channels: presentation.textureChannels }), projection: source.shape.viewDimension === '3d' ? 'volume' : 'flat' } : {}, () => app.renderer.inspect().textureGeneration?.groups.find((g) => g.guid === (payload.kind === 'texture-generator' ? resource.guid : payload.source?.generator) && g.world === String(app.world.identity)));
    previewCameraEntities.set(app.world, owner.camera); previewCameraTargets.set(app.world, [0, 0, 0]);
    return { app, texture: owner.texture, refreshContent: owner.refreshContent, get binding() { return owner.binding; }, assetBinding, facts: { kind: resource.kind, guid: resource.guid, asset: payload, ...(ownerFacts === undefined ? {} : { ownerFacts }) }, close: async () => { try { owner.close(); } finally { await cleanup(); } } };
  }
  if (presentation.lighting !== 'neutral') {
    if (canonicalEnvironmentGuid === null) throw new Error('canonical preview environment is unavailable');
    canonicalEnvironment = await loadOwned(canonicalEnvironmentGuid, 'equirect');
    const env = assets.read(canonicalEnvironment).unwrap();
    if (env.width <= 0 || env.height <= 0 || env.data.byteLength === 0) throw new Error('canonical preview environment must provide decoded equirect pixels');
  }
  if (resource.kind === 'vfx') { const attached = await resourceVfx.attachWorld({ world: app.world, assets }); if (!attached.ok) throw attached.error; resourceVfxAttached = attached.value.state === 'attached'; }
  if ((resource.kind === 'material' || resource.kind === 'mesh') && !app.world.hasResource?.(VIDEO_SOURCE_PROVIDER_KEY)) {
    const installed = installDomVideoSourceProvider?.(app.world);
    if (installed?.ok) videoSourceProvider = installed.value;
  }
  const resourceHandle = await resolveResourceHandle(resource, resource.kind === 'vfx' ? 'particle-effect' : resource.kind), payload = assets.read(resourceHandle).unwrap();
  if (resource.kind === 'vfx' && payload.kind !== 'particle-effect') throw new Error(\`VFX preview expected ParticleEffectAsset, received \${payload.kind}\`);
  const vfxBounds = resource.kind === 'vfx' ? previewVfxBounds(payload) : undefined;
  if (resource.kind === 'vfx' && vfxBounds === undefined) throw new Error('VFX preview owner did not publish finite emitter bounds');
  const resolveMaterialPreviewMeta = async (materialPayload) => {
    let current = materialPayload;
    let domain;
    let rootPayload = materialPayload;
    const chainHandles = [resourceHandle];
    const chainPayloads = [];
    for (let depth = 0; depth < 16 && current && typeof current === 'object'; depth += 1) {
      rootPayload = current;
      chainPayloads.push(current);
      if (domain === undefined) {
        if (typeof current.domain === 'string') domain = current.domain;
        else if (current.lightFunction !== undefined) domain = 'light-function';
        else if (typeof current.cooked?.resolved?.domain === 'string') domain = current.cooked.resolved.domain;
      }
      if (current.parent === undefined) break;
      const parentHandle = typeof current.parent === 'number' ? current.parent : await loadOwned(current.parent, 'material');
      chainHandles.push(parentHandle);
      current = assets.read(parentHandle).unwrap();
    }
    const resolvedDomain = domain ?? 'surface';
    const isLightFunction = resolvedDomain === 'light-function';
    const params = Array.isArray(rootPayload?.parameters) ? rootPayload.parameters : [];
    const hasCubeParam = params.some((p) => p && typeof p === 'object' && p.type === 'texture_cube');
    const has3dParam = params.some((p) => p && typeof p === 'object' && p.type === 'texture_3d');
    const lightFunctionMesh = hasCubeParam ? 'cube' : has3dParam ? 'sphere' : 'plane';
    const lightFunctionSampling = hasCubeParam || has3dParam ? 'spherical' : 'uv';
    const mergeMaterialChain = () => {
      const livePayloads = [];
      for (const h of chainHandles) { const r = assets.read(h); if (!r.ok) return undefined; livePayloads.push(r.value); }
      const root = livePayloads[livePayloads.length - 1];
      if (!root || typeof root !== 'object' || !Array.isArray(root.passes) || root.passes.length === 0) return undefined;
      const mergedValues = {};
      for (let i = livePayloads.length - 1; i >= 0; i -= 1) {
        const vals = livePayloads[i]?.values;
        if (vals && typeof vals === 'object') Object.assign(mergedValues, vals);
      }
      return { ...root, values: mergedValues };
    };
    const pass0 = Array.isArray(rootPayload?.passes) ? rootPayload.passes[0] : undefined;
    const rs = pass0?.renderState;
    const passQueue = typeof pass0?.queue === 'number' ? pass0.queue : typeof rs?.queue === 'number' ? rs.queue : 2000;
    let transmissionValue = 0;
    for (let i = chainPayloads.length - 1; i >= 0; i -= 1) {
      if (typeof chainPayloads[i]?.values?.transmission === 'number') transmissionValue = chainPayloads[i].values.transmission;
    }
    const isDoubleSidedTransparent =
      !isLightFunction &&
      pass0 !== undefined &&
      rs?.cullMode === 'none' &&
      rs?.depthWriteEnabled === false &&
      (rs?.blend != null || passQueue >= 3000 || transmissionValue > 0);
    return { domain: resolvedDomain, isLightFunction, lightFunctionMesh, lightFunctionSampling, isDoubleSidedTransparent, mergeMaterialChain };
  };
  const cloneMaterialWithCullMode = (resolvedMaterial, cullMode) => {
    const pass0 = resolvedMaterial.passes[0];
    return {
      ...resolvedMaterial,
      passes: [
        { ...pass0, renderState: { ...(pass0.renderState ?? {}), cullMode } },
        ...resolvedMaterial.passes.slice(1),
      ],
    };
  };
  const materialMeta = resource.kind === 'material' && payload.kind === 'material' ? await resolveMaterialPreviewMeta(payload) : undefined;
  const isLightFunction = materialMeta?.isLightFunction === true;
  const assetBinding = captureEngineWorkspaceAssetBinding(assets, resourceHandle, materialMeta === undefined ? undefined : { materialDomain: materialMeta.domain });
  const meshMaterialHandles = resource.kind === 'mesh' && payload.kind === 'mesh' ? await loadEngineWorkspaceMaterialSlots(assets, payload.materialSlots) : undefined;
  if (meshMaterialHandles) for (const h of meshMaterialHandles) if (h !== 0) ownedHandles.push(h);
  const initialLfMesh = isLightFunction ? (materialMeta?.lightFunctionMesh ?? 'plane') : 'sphere';
  const createLfInitialMesh = () => initialLfMesh === 'cube' ? createBoxGeometry(2 / Math.sqrt(3), 2 / Math.sqrt(3), 2 / Math.sqrt(3)).unwrap() : initialLfMesh === 'plane' ? createPlaneGeometry(Math.SQRT2, Math.SQRT2).unwrap() : createPrimitiveMesh('sphere').unwrap();
  const meshHandle = resource.kind === 'mesh' && payload.kind === 'mesh' ? resourceHandle : isLightFunction ? createOwned(createLfInitialMesh()) : createOwned(createPrimitiveMesh('sphere').unwrap());
  const materialHandle = resource.kind === 'material' && payload.kind === 'material' ? resourceHandle : undefined;
  let backPassMaterialHandle, frontPassMaterialHandle, syncTwoPassMaterials;
  if (isLightFunction) {
    const mode = materialMeta?.lightFunctionSampling ?? 'uv';
    backPassMaterialHandle = createOwned(Materials.lightFunctionPreview({ mode, cullMode: 'front' }));
    frontPassMaterialHandle = createOwned(Materials.lightFunctionPreview({ mode, cullMode: 'back' }));
  } else if (materialMeta?.isDoubleSidedTransparent && materialHandle !== undefined) {
    const resolved = materialMeta.mergeMaterialChain();
    if (resolved !== undefined) {
      const backRes = assets.create(cloneMaterialWithCullMode(resolved, 'front'));
      const frontRes = backRes.ok ? assets.create(cloneMaterialWithCullMode(resolved, 'back')) : undefined;
      if (backRes.ok && frontRes?.ok) {
        backPassMaterialHandle = backRes.value;
        frontPassMaterialHandle = frontRes.value;
        ownedHandles.push(backPassMaterialHandle, frontPassMaterialHandle);
        let lastRevision = assets.revision?.(materialHandle)?.ok ? assets.revision(materialHandle).value : undefined;
        syncTwoPassMaterials = () => {
          const rev = assets.revision?.(materialHandle);
          if (rev?.ok && rev.value === lastRevision) return;
          const next = materialMeta.mergeMaterialChain();
          if (next === undefined) return;
          assets.replace?.(backPassMaterialHandle, cloneMaterialWithCullMode(next, 'front'));
          assets.replace?.(frontPassMaterialHandle, cloneMaterialWithCullMode(next, 'back'));
          if (rev?.ok) lastRevision = rev.value;
        };
        if (typeof defineSystem === 'function' && Update !== undefined && typeof app.world.addSystem === 'function') {
          twoPassSyncSystem = defineSystem({ name: 'forgeax:material-preview-two-pass-sync', queries: [], commands: 'none', fn: () => syncTwoPassMaterials() });
          const added = app.world.addSystem(Update, twoPassSyncSystem);
          if (added && added.ok === false) twoPassSyncSystem = undefined;
        }
      } else if (backRes.ok) {
        assets.release(backRes.value);
      }
    }
  }
  const materialBindings = resource.kind === 'mesh' ? meshMaterialHandles : frontPassMaterialHandle !== undefined ? [frontPassMaterialHandle] : materialHandle === undefined ? undefined : [materialHandle];
  const neutralMeshBackdrop = meshMaterialHandles !== undefined && meshMaterialHandles.every((h) => h === 0), rawAabb = payload.kind === 'mesh' ? payload.aabb : undefined;
  const aabb = rawAabb !== undefined && (Array.isArray(rawAabb) || ArrayBuffer.isView(rawAabb)) && rawAabb.length === 6 ? Array.from(rawAabb) : resource.kind === 'mesh' && payload.kind === 'mesh' ? (() => { throw new Error('mesh owner did not publish a finite AABB'); })() : [-1, -1, -1, 1, 1, 1];
  const meshFrame = resource.kind === 'mesh' || resource.kind === 'material' ? fitToolPreviewCameraToAabb(aabb, { aspect: 1, fov: Math.PI / 4 }) : undefined;
  const center = meshFrame?.center ?? vfxBounds?.center ?? [(aabb[0] + aabb[3]) / 2, (aabb[1] + aabb[4]) / 2, (aabb[2] + aabb[5]) / 2];
  const radius = meshFrame?.radius ?? vfxBounds?.radius ?? Math.max(1, Math.hypot(aabb[3] - aabb[0], aabb[4] - aabb[1], aabb[5] - aabb[2]));
  if (resource.kind === 'vfx') spawnOwned({ component: Transform, data: { pos: center } }, { component: ParticleEffectPlayer, data: { effect: resourceHandle, playing: true, seed: 0, timeScale: 1 } });
  else {
    const companionPreviewEntities = [];
    if (backPassMaterialHandle !== undefined) {
      companionPreviewEntities.push(spawnOwned({ component: Transform, data: { pos: center } }, { component: MeshFilter, data: { assetHandle: meshHandle } }, { component: MeshRenderer, data: { materials: [backPassMaterialHandle] } }));
    }
    const previewMeshEntity = spawnOwned({ component: Transform, data: { pos: center } }, { component: MeshFilter, data: { assetHandle: meshHandle } }, { component: MeshRenderer, data: materialBindings === undefined ? {} : { materials: materialBindings } });
    preparedResourceBinding = { entityKey: previewMeshEntity, worldIdentity: app.world.identity, materialHandle };
    if (resource.kind === 'mesh' && payload.kind === 'mesh') meshDisplay = await createWorkspaceMeshDisplay(app, payload, previewMeshEntity);
    if (resource.kind === 'material' && presentation.background !== 'transparent') materialPreview = await createWorkspaceMaterialPreview(app, previewMeshEntity, initialLfMesh, companionPreviewEntities);
  }
  const cameraEntity = spawnOwned({ component: Camera, data: { fov: Math.PI / 4, aspect: 1, near: meshFrame?.near ?? 0.01, far: meshFrame?.far ?? radius * 8, tonemap: TONEMAP_REINHARD_EXTENDED, ...(presentation.background === 'transparent' ? { clearColor: [0, 0, 0, 0] } : neutralMeshBackdrop ? { clearColor: [0.02, 0.02, 0.02, 1] } : {}), ...(presentation.antialias === undefined ? {} : { antialias: presentation.antialias }), ...(presentation.bloom === undefined ? {} : { bloom: presentation.bloom }) } }, { component: Transform, data: { pos: [center[0], center[1], center[2] + (meshFrame?.distance ?? radius * 2.5)] } });
  previewCameraEntities.set(app.world, cameraEntity); previewCameraTargets.set(app.world, center);
  if (isLightFunction && materialHandle !== undefined) {
    setLightFunctionAtlasSettings?.(app.world, { edgeSize: 2, slotResolution: 256 });
    spawnOwned(
      { component: DirectionalLight, data: { direction: [0, 0, -1], intensity: Math.PI, color: [1, 1, 1] } },
      { component: LightFunction, data: { material: materialHandle, scale: [2, 2, 2], anchor: center, uvMode: LIGHT_FUNCTION_UV_MODE_VALUE.clamp, fadeDistance: 0, disabledBrightness: 0 } },
    );
    if (presentation.lighting !== 'neutral') {
      if (canonicalEnvironment === undefined) throw new Error('canonical preview environment was not loaded');
      if (presentation.background !== 'transparent') spawnOwned({ component: SkyboxBackground, data: { equirect: canonicalEnvironment } });
    }
  } else {
    spawnOwned({ component: DirectionalLight, data: ${JSON.stringify(previewKeyLight)} });
    if (presentation.lighting === 'neutral') spawnOwned({ component: Skylight, data: { color: [1, 1, 1], intensity: 1 } });
    else {
      if (canonicalEnvironment === undefined) throw new Error('canonical preview environment was not loaded');
      spawnOwned({ component: Skylight, data: { equirect: canonicalEnvironment } });
      if (presentation.background !== 'transparent' && !neutralMeshBackdrop) spawnOwned({ component: SkyboxBackground, data: { equirect: canonicalEnvironment } });
    }
  }
  const textureBudget = resource.kind === 'material' && materialHandle !== undefined && !isLightFunction ? materialSampledTextureBudget(app.world, assets, materialHandle) : undefined;
  const ownerFacts = presentation.evidence === false ? undefined : await previewOwnerFacts(assets, resource, payload, textureBudget);
  const publishedAsset = resource.kind === 'mesh' && payload.kind === 'mesh' && payload.aabb !== undefined ? { ...payload, aabb: Array.from(payload.aabb) } : payload;
  return { facts: { kind: resource.kind, guid: resource.guid, asset: publishedAsset, ...(ownerFacts === undefined ? {} : { ownerFacts }) }, app, binding: preparedResourceBinding, assetBinding, display: meshDisplay?.display, material: materialPreview?.material, ...(syncTwoPassMaterials === undefined ? {} : { refreshContent: syncTwoPassMaterials }), close: cleanup };
}
} catch (cause) { await cleanup(); throw cause; }
}
`;

/** One retained App/Renderer serves successive ordinary asset preview leases. */
export function previewBatchEntrySource(): string {
  return `import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { runtimeBinding, createRuntimeAssetImportTransport } from 'virtual:forgeax/pack-runtime';
import { createApp } from '@forgeax/engine/app/browser';
import { createEngineWorkspaceAppPreview } from '@forgeax/engine/app/workspace';
import { createCatalogSource, createCatalogHotSubscription } from '@forgeax/engine/assets-runtime';
import { THUMBNAIL_PREVIEW, previewThumbnailInput } from '@forgeax/engine/devkit/preview';
import { mat4 } from '@forgeax/engine/math';
import { physicsComponentsPlugin } from '@forgeax/engine/physics';
import { Camera, SkyboxBackground } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import { skinningPlugin } from '@forgeax/engine/geometry/skinning';
import { createVfxRuntimeHost } from '@forgeax/engine/vfx/render';

const canvas = document.querySelector('canvas'), size = THUMBNAIL_PREVIEW.size;
canvas.width = canvas.height = size;
const canonicalEnvironmentGuid = null, previewCameraEntities = new WeakMap(), previewCameraTargets = new WeakMap(), previewVfxHosts = new WeakMap();
${vfxCameraReadSource}
const vfx = createVfxRuntimeHost({ camera: { read: (w) => readPreviewVfxCamera(w, Camera, Transform, mat4) } });
const ensureVfxRuntimeHost = () => vfx;
${previewVfxBoundsSource}
async function prepareAssetRegistry(assets) { (await assets.enumerateCatalog()).unwrap(); }
${resourcePresentationSource}
const value = (r) => { if (!r.ok) throw r.error; return r.value; };
const failure = (c) => ({ code: c?.code ?? 'preview-image-failed', expected: c?.expected ?? 'A completed asset preview', hint: typeof c?.hint === 'string' ? c.hint : c?.message ?? JSON.stringify(c) });
const state = { ready: false };
globalThis.__forgeaxPreviewBatch = state;
try {
  if (!runtimeBinding) throw new Error('Preview Catalog binding unavailable');
  const adapter = forgeaxBundlerAdapter();
  const app = value(await createApp(canvas, {
    assetCatalog: createCatalogSource({ url: runtimeBinding.catalogUrl, expectedScope: runtimeBinding, subscribe: createCatalogHotSubscription(import.meta.hot) }),
    assetRuntimeBinding: runtimeBinding, plugins: [physicsComponentsPlugin(), skinningPlugin()], features: [vfx.feature], pointerLockAllowed: () => false,
  }, { ...adapter, shaderManifestUrl: new URL(adapter.shaderManifestUrl, location.href).href, importTransport: createRuntimeAssetImportTransport(runtimeBinding) }));
  value(app.start()); value(app.pause());
  let active = false, receipt, renderError;
  const remove = app.renderer.subscribe((e) => { if (e.kind === 'frame-submitted') receipt = e.receipt; });
  const removeError = app.onError((e) => { renderError = e; });
  state.capture = async ({ asset, input }) => {
    if (active) throw new Error('A preview lease is already active');
    active = true; const start = performance.now(); let preview;
    try {
      const checkInput = async (msg) => { const rows = value(await app.assets.enumerateCatalog()); if (previewThumbnailInput(new Map(rows.map((r) => [r.guid, r])), asset.guid) !== input) throw new Error(msg); };
      await checkInput('Preview input changed before binding'); renderError = undefined;
      preview = await createEngineWorkspaceAppPreview({ app, assets: app.assets, asset, target: { targetId: 'batch', sessionId: 'batch', worldId: app.world.identity, width: size, height: size, headed: false }, applyInput: () => {}, openResourcePreview: ({ asset }) => prepareResourcePreview(app, asset, canvas, { ...THUMBNAIL_PREVIEW, evidence: false }) });
      if (asset.kind === 'scene') {
        for (const { entity } of app.world.query({ with: [Camera] }).unwrap()) app.world.set(entity, Camera, { clearColor: [0, 0, 0, 0], antialias: 0, bloom: 0 }).unwrap();
        for (const { entity } of app.world.query({ with: [SkyboxBackground] }).unwrap()) app.world.removeComponent(entity, SkyboxBackground).unwrap();
      }
      const preparedMs = performance.now() - start, frames = asset.kind === 'vfx' ? THUMBNAIL_PREVIEW.vfxFrames : 1, deadline = performance.now() + 30_000;
      let ready = 0, submitted = 0;
      while (ready < frames) {
        if (performance.now() > deadline) throw new Error('Preview frame readiness deadline exceeded');
        receipt = undefined; if (ready === frames - 1) value(app.renderer.requestObservation(['final-display']));
        const stepped = app.stepFrame(ready > 0 && asset.kind === 'vfx' ? 1 / 60 : 0);
        if (!stepped.ok && stepped.error.code === 'app-frame-step-invalid' && stepped.error.detail?.reason === 'credit') { await new Promise((done) => setTimeout(done, 0)); continue; }
        value(stepped);
        while (!receipt && !renderError && performance.now() < deadline) await new Promise((done) => setTimeout(done, 0));
        if (renderError) throw renderError;
        if (!receipt) throw new Error('Preview submitted no frame');
        submitted++;
        if (receipt.presentation !== 'ready' && receipt.preparationCompleted) value(await receipt.preparationCompleted);
        value(await receipt.completed);
        if (receipt.presentation === 'ready') ready++;
        else if (receipt.observationDomains?.length) value(await app.renderer.observe(receipt, { include: receipt.observationDomains }));
      }
      const image = value(await app.renderer.observe(receipt, { include: ['final-display'] })).observations?.find((i) => i.domain === 'final-display');
      if (!image || image.metadata.width !== size || image.metadata.height !== size) throw new Error('Preview readback extent mismatch');
      const rgba = new Uint8ClampedArray(size * size * 4), bgra = image.metadata.format.startsWith('bgra');
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { const s = y * image.metadata.bytesPerRow + x * 4, d = (y * size + x) * 4; rgba[d] = image.bytes[s + (bgra ? 2 : 0)]; rgba[d + 1] = image.bytes[s + 1]; rgba[d + 2] = image.bytes[s + (bgra ? 0 : 2)]; rgba[d + 3] = image.bytes[s + 3]; }
      const output = new OffscreenCanvas(size, size); output.getContext('2d').putImageData(new ImageData(rgba, size, size), 0, 0);
      const bytes = new Uint8Array(await (await output.convertToBlob({ type: 'image/png' })).arrayBuffer());
      let binary = ''; for (const b of bytes) binary += String.fromCharCode(b);
      await checkInput('Preview input changed during capture');
      return { dataUrl: 'data:image/png;base64,' + btoa(binary), preparedMs, totalMs: performance.now() - start, submitted, ready };
    } catch (cause) {
      if (app.rhiCapture) { const captured = await app.rhiCapture.captureFrame({ seed: { maxResourceBytes: 1048576 } }); console.error('Preview failure capture', captured.ok ? await app.rhiCapture.upload(captured.value) : captured.error); }
      throw cause;
    } finally { try { await preview?.close(); } finally { active = false; } }
  };
  state.dispose = async () => { remove(); removeError(); value(await app.dispose()); };
  state.ready = true;
} catch (cause) { state.error = failure(cause); state.ready = true; }
`;
}

const [keyX, keyY, keyZ] = previewKeyLight.direction;
const toDegrees = 180 / Math.PI;
const scenePreviewLightingImports = `
import { Disabled } from '@forgeax/engine/ecs';
import { box3, quat } from '@forgeax/engine/math';
import { collectSubtree, Name, Transform, propagateTransforms, readPresentationWorldMatrix, worldGetSceneInstanceState } from '@forgeax/engine/scene';
import { ANTIALIAS_SMAA, Atmosphere, Camera, DirectionalLight, Fog, MeshFilter, MeshRenderer, PointLight, RectAreaLight, resolveVisibility, Skylight, SkyboxBackground, SpotLight, VolumetricCloudLayer } from '@forgeax/engine/render';
`;
const scenePreviewLightingSource = `
const scenePreviewLightingDefaults = { environment: 'builtin', intensity: 1, color: [1, 1, 1], rotation: [0, 0, 0], keyIntensity: ${previewKeyLight.intensity}, keyColor: ${JSON.stringify(previewKeyLight.color)}, keyAzimuth: ${Math.atan2(-keyX, -keyZ) * toDegrees}, keyElevation: ${Math.atan2(-keyY, Math.hypot(keyX, keyZ)) * toDegrees} };
const authoredLightingComponents = [DirectionalLight, PointLight, SpotLight, RectAreaLight, Skylight, SkyboxBackground, Atmosphere];
const envOverrideChannel = 'forgeax:env-override:v1';
const envOverrideComponents = [
  ['DirectionalLight', DirectionalLight],
  ['Skylight', Skylight],
  ['Atmosphere', Atmosphere],
  ['Fog', Fog],
  ['VolumetricCloudLayer', VolumetricCloudLayer],
  ['Camera', Camera],
];
const envOverrideComponentMap = new Map(envOverrideComponents);
function envCloneValue(value) {
  if (ArrayBuffer.isView(value)) return Array.from(value);
  if (Array.isArray(value)) return value.map((item) => envCloneValue(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = envCloneValue(v);
    return out;
  }
  return value;
}
function envValuesEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => Math.abs(Number(v) - Number(b[i])) <= 1e-6);
  if (typeof a === 'number' && typeof b === 'number') return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-6;
  return JSON.stringify(a) === JSON.stringify(b);
}
function envFieldEditable(schema, value) {
  if (!schema || schema.simulationTransient === true) return false;
  const type = typeof schema.type === 'string' ? schema.type : '';
  if (/^(?:shared|unique|asset)<|^array<asset<|^string$/.test(type)) return false;
  if (type === 'bool' || type === 'enum') return typeof value === 'boolean' || typeof value === 'number';
  if (/^(?:f32|f64|u32|i32)$/.test(type)) return typeof value === 'number' && Number.isFinite(value);
  if (/^array<(?:f32|f64),\\s*[234]>$|^vec[234]$|^quat$/.test(type)) {
    const arr = ArrayBuffer.isView(value) ? Array.from(value) : Array.isArray(value) ? value : null;
    return Boolean(arr && arr.length >= 2 && arr.length <= 4 && arr.every((v) => typeof v === 'number' && Number.isFinite(v)));
  }
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}
function envColorKey(key) {
  return /(?:color|albedo|luminance|tint)$/i.test(key);
}
function envDescribeField(key, schema, value, baseline) {
  const type = typeof schema.type === 'string' ? schema.type : typeof value;
  const normalized = envCloneValue(value);
  const baseNormalized = envCloneValue(baseline);
  const isVec = Array.isArray(normalized);
  const isColor = isVec && normalized.length === 3 && envColorKey(key);
  const labels = schema.labels && typeof schema.labels === 'object' ? { ...schema.labels } : undefined;
  return {
    key,
    type,
    value: normalized,
    baseline: baseNormalized,
    overridden: !envValuesEqual(normalized, baseNormalized),
    ...(isColor ? { isColor: true } : {}),
    ...(labels ? { enumLabels: labels } : {}),
  };
}
function envValidateValue(schema, rawValue) {
  const type = typeof schema.type === 'string' ? schema.type : '';
  if (type === 'bool') return typeof rawValue === 'boolean' ? { ok: true, value: rawValue } : { ok: false };
  if (type === 'enum' || /^(?:f32|f64|u32|i32)$/.test(type)) {
    return typeof rawValue === 'number' && Number.isFinite(rawValue) ? { ok: true, value: rawValue } : { ok: false };
  }
  const vecMatch = /^array<(?:f32|f64),\\s*([234])>$|^vec([234])$|^quat$/.exec(type);
  if (vecMatch) {
    const size = Number(vecMatch[1] ?? vecMatch[2] ?? 4);
    if (!Array.isArray(rawValue) || rawValue.length !== size || !rawValue.every((v) => typeof v === 'number' && Number.isFinite(v))) return { ok: false };
    return { ok: true, value: type.startsWith('array<') ? new Float32Array(rawValue) : rawValue.slice() };
  }
  if (typeof rawValue === 'boolean' || (typeof rawValue === 'number' && Number.isFinite(rawValue))) return { ok: true, value: rawValue };
  return { ok: false };
}
function envCollectEntities(world, root, fallbackCamera) {
  const seen = new Set();
  const list = [];
  const pushEntity = (entity) => {
    if (entity === undefined || seen.has(entity)) return;
    seen.add(entity);
    if (envOverrideComponents.some(([, Comp]) => world.hasComponent(entity, Comp))) list.push(entity);
  };
  for (const entity of collectSubtree(world, root)) pushEntity(entity);
  pushEntity(fallbackCamera);
  return list;
}
function attachSceneEnvironmentOverride({ world, assets, asset, sceneRoot, fallbackCamera }) {
  const baselines = new Map();
  const overrides = new Map();
  const entryKey = (entity, compName) => String(entity) + ':' + compName;
  const entityLabel = (entity) => {
    const nameRes = world.get(entity, Name);
    const label = nameRes.ok && typeof nameRes.value?.value === 'string' && nameRes.value.value.trim() ? nameRes.value.value.trim() : '';
    return label || ('Entity ' + String(entity));
  };
  const ensureBaseline = (entity, compName, Comp) => {
    const key = entryKey(entity, compName);
    let stored = baselines.get(key);
    if (stored) return stored;
    const read = world.get(entity, Comp);
    if (!read.ok || !read.value) return undefined;
    stored = {};
    for (const fieldKey of Object.keys(Comp.fields ?? {})) {
      const value = read.value[fieldKey];
      if (envFieldEditable(Comp.fields[fieldKey], value)) stored[fieldKey] = envCloneValue(value);
    }
    baselines.set(key, stored);
    return stored;
  };
  const buildSnapshot = () => {
    const root = sceneRoot();
    const entities = [];
    const diff = {};
    let overrideCount = 0;
    for (const entity of envCollectEntities(world, root, fallbackCamera)) {
      const label = entityLabel(entity);
      const components = [];
      for (const [compName, Comp] of envOverrideComponents) {
        if (!world.hasComponent(entity, Comp)) continue;
        const read = world.get(entity, Comp);
        if (!read.ok || !read.value) continue;
        const base = ensureBaseline(entity, compName, Comp);
        if (!base) continue;
        const fields = [];
        for (const [fieldKey, schema] of Object.entries(Comp.fields ?? {})) {
          if (!(fieldKey in base)) continue;
          const desc = envDescribeField(fieldKey, schema, read.value[fieldKey], base[fieldKey]);
          fields.push(desc);
          if (desc.overridden) {
            overrideCount += 1;
            const eKey = label + ' (#' + String(entity) + ')';
            diff[eKey] = diff[eKey] ?? {};
            diff[eKey][compName] = diff[eKey][compName] ?? {};
            diff[eKey][compName][fieldKey] = desc.value;
          }
        }
        if (fields.length > 0) components.push({ name: compName, fields });
      }
      if (components.length > 0) entities.push({ entity: Number(entity), label, components });
    }
    const catalog = assets.catalogEntry(asset.guid);
    return {
      channel: envOverrideChannel,
      kind: 'snapshot',
      sceneGuid: asset.guid,
      sceneName: catalog?.name ?? catalog?.sourceKey ?? asset.guid,
      entities,
      overrides: diff,
      overrideCount,
    };
  };
  const postSnapshot = (target) => {
    const destination = target ?? (typeof window !== 'undefined' && window.parent !== window ? window.parent : null);
    if (!destination || typeof destination.postMessage !== 'function') return;
    const origin = typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '*';
    destination.postMessage(buildSnapshot(), origin);
  };
  const applyPatch = (msg) => {
    const Comp = envOverrideComponentMap.get(msg.component);
    if (!Comp || !world.hasComponent(msg.entity, Comp)) return;
    const schema = Comp.fields?.[msg.field];
    if (!schema) return;
    const checked = envValidateValue(schema, msg.value);
    if (!checked.ok) return;
    const base = ensureBaseline(msg.entity, msg.component, Comp);
    if (!base || !(msg.field in base)) return;
    world.set(msg.entity, Comp, { [msg.field]: checked.value }).unwrap();
    const key = entryKey(msg.entity, msg.component);
    let compOverrides = overrides.get(key);
    if (envValuesEqual(envCloneValue(checked.value), base[msg.field])) {
      compOverrides?.delete(msg.field);
      if (compOverrides && compOverrides.size === 0) overrides.delete(key);
    } else {
      if (!compOverrides) { compOverrides = new Set(); overrides.set(key, compOverrides); }
      compOverrides.add(msg.field);
    }
  };
  const applyReset = (msg) => {
    for (const [key, fieldSet] of [...overrides.entries()]) {
      const sep = key.indexOf(':');
      const entity = Number(key.slice(0, sep));
      const compName = key.slice(sep + 1);
      if (msg.entity !== undefined && entity !== msg.entity) continue;
      if (msg.component !== undefined && compName !== msg.component) continue;
      const Comp = envOverrideComponentMap.get(compName);
      const base = baselines.get(key);
      if (!Comp || !base || !world.hasComponent(entity, Comp)) { overrides.delete(key); continue; }
      const patch = {};
      for (const fieldKey of [...fieldSet]) {
        if (msg.field !== undefined && fieldKey !== msg.field) continue;
        const val = base[fieldKey];
        const schema = Comp.fields?.[fieldKey];
        patch[fieldKey] = schema?.type?.startsWith?.('array<') && Array.isArray(val) ? new Float32Array(val) : envCloneValue(val);
        fieldSet.delete(fieldKey);
      }
      if (Object.keys(patch).length > 0) world.set(entity, Comp, patch).unwrap();
      if (fieldSet.size === 0) overrides.delete(key);
    }
  };
  const onMessage = (event) => {
    if (typeof window === 'undefined') return;
    if (window.location?.origin && window.location.origin !== 'null' && event.origin !== window.location.origin) return;
    if (event.source && window.parent && event.source !== window.parent && event.source !== window) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.channel !== envOverrideChannel) return;
    if (msg.sceneGuid && msg.sceneGuid !== asset.guid) return;
    if (msg.kind === 'snapshot') postSnapshot(event.source);
    else if (msg.kind === 'patch') { applyPatch(msg); postSnapshot(event.source); }
    else if (msg.kind === 'reset') { applyReset(msg); postSnapshot(event.source); }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('message', onMessage);
    setTimeout(() => postSnapshot(), 0);
  }
  return {
    refresh() { postSnapshot(); },
    close() {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('message', onMessage);
      baselines.clear();
      overrides.clear();
    },
  };
}
function sceneDeclaresLighting(world, root) {
  const instance = worldGetSceneInstanceState(world, root).unwrap();
  for (const entity of instance.entityToLocalId.keys()) if (authoredLightingComponents.some((c) => world.hasComponent(entity, c))) return true;
  return instance.mountRoots.some((child) => sceneDeclaresLighting(world, child));
}
function isPackScene(assets, guid) {
  const scene = assets.catalogEntry(guid);
  if (!scene) return false;
  if (scene.subject === 'imported-output') return true;
  if (scene.publication) return scene.publication.outputs.some((o) => o.guid !== scene.guid);
  return scene.packageId !== undefined && assets.catalogSnapshot()?.entries.some((e) => e.packageId === scene.packageId && e.guid !== scene.guid);
}
function frameScenePreview(world, assets, root, cameraEntity) {
  if (!propagateTransforms(world).ok) return;
  const visibility = resolveVisibility(world), bounds = box3.create(), transformed = box3.create();
  for (const entity of collectSubtree(world, root)) {
    if (!world.hasComponent(entity, MeshRenderer) || world.hasComponent(entity, Disabled) || visibility.effective(entity) === 'hidden') continue;
    const mesh = world.get(entity, MeshFilter); if (!mesh.ok || !mesh.value.assetHandle) continue;
    const asset = assets.read(mesh.value.assetHandle, ['aabb']), aabb = asset.ok ? asset.value.aabb : undefined, matrix = readPresentationWorldMatrix(world, entity);
    if (!aabb || !matrix) continue;
    box3.transformBox3(transformed, aabb, matrix); if (!transformed.every(Number.isFinite)) continue;
    box3.expandByPoint(bounds, transformed.subarray(0, 3)); box3.expandByPoint(bounds, transformed.subarray(3));
  }
  if (!bounds.every(Number.isFinite)) return;
  const { aspect, fov, near, far } = world.get(cameraEntity, Camera).unwrap(), { clientWidth, clientHeight } = engineWorkspaceSurface;
  const viewportAspect = clientWidth > 0 && clientHeight > 0 ? clientWidth / clientHeight : aspect, [minX, minY, minZ, maxX, maxY, maxZ] = bounds;
  const halfWidth = (maxX - minX) / 2, halfHeight = (maxY - minY) / 2, [x, y, z] = [minX + halfWidth, minY + halfHeight, (minZ + maxZ) / 2];
  const verticalSlope = Math.tan(fov / 2) * 0.8, frontDistance = Math.max(0.002, halfWidth / (verticalSlope * viewportAspect), halfHeight / verticalSlope), eyeZ = maxZ + frontDistance;
  world.set(cameraEntity, Transform, { pos: [x, y, eyeZ] }).unwrap();
  world.set(cameraEntity, Camera, { antialias: ANTIALIAS_SMAA, near: Math.min(near, frontDistance / 2), far: Math.max(far, eyeZ - minZ + near) }).unwrap();
  return [x, y, z];
}
function openScenePreviewLighting({ app, assets, asset, sceneRoot, fallbackCamera }) {
  if (!isPackScene(assets, asset.guid)) return;
  const world = app.world, root = sceneRoot(), initialCameraPivot = fallbackCamera === undefined ? undefined : frameScenePreview(world, assets, root, fallbackCamera), rotation = quat.create();
  let settings = scenePreviewLightingDefaults, available = !sceneDeclaresLighting(world, root), enabled = true, skylight, keyLight, environmentHandle, error, pending;
  const get = () => ({ available, enabled: available && enabled, builtInEnvironmentGuid: canonicalEnvironmentGuid, settings, ...(error === undefined ? {} : { error }) });
  const removeLights = () => { if (skylight !== undefined) world.despawn(skylight).unwrap(); if (keyLight !== undefined) world.despawn(keyLight).unwrap(); if (environmentHandle !== undefined) assets.release(environmentHandle); skylight = keyLight = environmentHandle = undefined; };
  const upsertLight = (entity, label, Component, data) => entity !== undefined ? (world.set(entity, Component, data).unwrap(), entity) : world.spawn({ component: Name, data: { value: label } }, { component: Component, data }).unwrap();
  const set = async (update, signal) => {
    const nextEnabled = update.enabled ?? enabled, { enabled: _enabled, reset, ...changes } = update, next = { ...(reset ? scenePreviewLightingDefaults : settings), ...changes };
    if (next.environment !== null && next.environment === canonicalEnvironmentGuid) next.environment = 'builtin';
    const request = {}; pending = request; error = undefined;
    if (!available || !nextEnabled) { removeLights(); enabled = nextEnabled; settings = next; return get(); }
    let loaded;
    try {
      const keepEnvironment = skylight !== undefined && settings.environment === next.environment;
      if (!keepEnvironment && next.environment !== null) {
        const guid = next.environment === 'builtin' ? canonicalEnvironmentGuid : next.environment;
        if (guid === null) throw new Error('Built-in preview environment is unavailable');
        loaded = (await assets.load(guid, 'equirect')).unwrap();
        const env = assets.read(loaded).unwrap();
        if (!env.width || !env.height || !env.data.byteLength) throw new Error('Preview environment has no decoded pixels');
      }
      if (pending !== request || signal?.aborted) return get();
      const handle = keepEnvironment ? environmentHandle : loaded, [rx, ry, rz] = next.rotation.map((a) => (a % 360) * Math.PI / 180);
      quat.fromEuler(rotation, rx, ry, rz, 'YXZ');
      const az = (next.keyAzimuth % 360) * Math.PI / 180, el = next.keyElevation * Math.PI / 180, h = Math.cos(el);
      skylight = upsertLight(skylight, 'Preview Skylight', Skylight, { equirect: handle ?? 0, color: next.color, intensity: next.intensity, sourceCubemapAngle: next.rotation[1] });
      keyLight = upsertLight(keyLight, 'Preview Key Light', DirectionalLight, { direction: [-Math.sin(az) * h, -Math.sin(el), -Math.cos(az) * h], intensity: next.keyIntensity, color: next.keyColor });
      if (!keepEnvironment) { if (environmentHandle !== undefined) assets.release(environmentHandle); environmentHandle = loaded; loaded = undefined; }
      enabled = nextEnabled; settings = next;
    } catch (cause) { if (pending === request && !signal?.aborted) error = cause instanceof Error ? cause.message : String(cause); }
    finally { if (loaded !== undefined) assets.release(loaded); }
    return get();
  };
  let opening = available ? set({}) : undefined;
  const envOverride = attachSceneEnvironmentOverride({ world, assets, asset, sceneRoot, fallbackCamera });
  return { initialCameraPivot, lighting: { async get() { await opening; return get(); }, set }, refreshContent() { const next = !sceneDeclaresLighting(world, sceneRoot()); if (available !== next) { available = next; opening = set({}); } envOverride.refresh(); }, close() { pending = undefined; envOverride.close(); removeLights(); } };
}
`;

function canvasPixelRatioSource(policy: NonNullable<DevKitAppOptions['canvasPixelRatio']>): string {
  return policy === 'device'
    ? 'window.devicePixelRatio'
    : typeof policy === 'object'
      ? `Math.min(window.devicePixelRatio || 1, ${policy.max})`
      : String(policy);
}

export function workspacePreviewSource(
  binding: DevKitHostBinding | undefined,
  canvasPixelRatio: DevKitAppOptions['canvasPixelRatio'],
) {
  const preview = isWorkspacePreview(binding);
  const workspaceGame = binding?.workspace?.execution === 'game';
  const lighting = preview && binding?.scenePreviewLighting;
  const previewPixelRatio =
    preview || workspaceGame ? canvasPixelRatioSource({ mode: 'device', max: 2 }) : undefined;
  const pixelRatio =
    canvasPixelRatio === undefined ? previewPixelRatio : canvasPixelRatioSource(canvasPixelRatio);
  return {
    imports: lighting ? scenePreviewLightingImports : '',
    lighting: lighting ? scenePreviewLightingSource : '',
    presentation:
      pixelRatio === undefined ? '' : `presentation: { canvasPixelRatio: ${pixelRatio} },`,
    childAppOptions:
      previewPixelRatio === undefined ? '' : `canvasPixelRatio: ${previewPixelRatio},`,
    sceneOption: lighting ? 'openScenePreview: openScenePreviewLighting,' : '',
  };
}

export function previewRhiWindowFragments(enabled: boolean): {
  readonly imports: string;
  readonly helper: string;
  readonly create: string;
  readonly options: string;
  readonly arm: string;
} {
  if (!enabled) return { imports: '', helper: '', create: '', options: '', arm: '' };
  return {
    imports: `import { attachGpuDeviceRecorder, createKernelJournalRecorder } from '@forgeax/engine/rhi-debug';
import { uploadTape } from '@forgeax/engine/rhi-debug/browser';
import { subscribeBrowserFrameSubmitted } from '@forgeax/engine/app';`,
    helper: `async function previewRhiDiagnostic(context, canvas, targetId) {
  // The App's kernel reports the WebGPU device it draws with (its own, or its twin's on WebGL2)
  // and the recorder attaches there. On a host without WebGPU the window is the kernel's call
  // journal, which forgeax rhi re-executes into the tape of its last frame.
  const controller = new AbortController();
  let attachment, disposed = false, worldIdentity;
  const observation = { targetId, seed: 'omitted', evidence: 'commands-and-bindings', status: 'attached', mapping: 'partial', frames: [] };
  const publish = () => { if (!disposed) { try { canvas.dataset.forgeaxPreviewRhiWindow = JSON.stringify(observation); } catch {} } };
  const remove = subscribeBrowserFrameSubmitted(canvas, (submitted) => {
    if (observation.frames.length >= 4) return;
    const receipt = submitted.receipt, previous = observation.frames.at(-1);
    const valid = receipt !== undefined && worldIdentity !== undefined && submitted.worldIdentity === worldIdentity && receipt.frameId === submitted.frameId && receipt.deviceGeneration === submitted.deviceGeneration && (previous === undefined ? submitted.frameId === 1 : (submitted.frameId === previous.frameId + 1 && submitted.deviceGeneration === previous.deviceGeneration));
    const row = { tapeFrameIndex: observation.frames.length, frameId: submitted.frameId, deviceGeneration: submitted.deviceGeneration, worldIdentity: submitted.worldIdentity, presentation: receipt?.presentation, identityValid: valid, completion: receipt === undefined ? 'unavailable' : 'pending' };
    observation.frames.push(row); observation.mapping = observation.frames.length === 4 && observation.frames.every((f) => f.identityValid) ? 'complete' : 'partial'; publish();
    if (receipt !== undefined) void receipt.completed.then((r) => { row.completion = r.ok ? 'fulfilled' : 'error'; publish(); }, () => { row.completion = 'rejected'; publish(); });
  });
  context.effect(() => async () => { disposed = true; controller.abort(); remove(); const r = await attachment?.dispose(); if (r !== undefined && !r.ok) throw r.error; }, 'devkit/preview-rhi-window'); publish();
  return {
    options: { gpuDeviceObserver: {
      async deviceCreated(device) {
        const previous = attachment;
        if (previous !== undefined) { observation.mapping = 'partial'; previous.deviceLost(); void previous.dispose(); publish(); }
        const surface = canvas.getContext('webgpu') ?? undefined, attached = await attachGpuDeviceRecorder(device, surface === undefined ? {} : { surface });
        if (!attached.ok) throw attached.error;
        attachment = attached.value;
      },
      frameSubmitted() { void attachment?.frameBoundary(); },
      journalBudgetBytes: 64 * 1024 * 1024,
      journalCreated(read) { attachment = createKernelJournalRecorder(read); },
    } },
    async arm(world) {
      if (attachment === undefined) throw new Error('The preview kernel reported neither a WebGPU device nor a call journal');
      worldIdentity = world; observation.worldIdentity = world; observation.status = 'seeding'; publish();
      void attachment.captureFrames(4, { seed: { maxResourceBytes: 0 }, signal: controller.signal }).then(async (result) => {
        if (!result.ok) { observation.status = 'capture-error'; observation.error = result.error; publish(); return; }
        observation.status = 'uploading'; publish();
        const uploaded = await uploadTape(result.value, { signal: controller.signal });
        observation.status = uploaded.ok ? 'uploaded' : 'upload-error'; if (uploaded.ok) observation.artifact = uploaded.value; else observation.error = uploaded.error; publish();
      }).catch((cause) => { observation.status = 'capture-error'; observation.error = String(cause); publish(); });
      const seeded = await attachment.frameBoundary(); if (!seeded.ok) throw seeded.error;
      if (observation.status === 'seeding' && !controller.signal.aborted) observation.status = 'recording'; publish();
    },
  };
}
`,
    create:
      "const diagnostic = ['mesh', 'texture', 'equirect'].includes(asset.kind) ? await previewRhiDiagnostic(context, previewCanvas, targetId) : undefined;",
    options: '...diagnostic?.options,',
    arm: 'if (diagnostic !== undefined) await diagnostic.arm(created.value.world.identity);',
  };
}

export function previewOwnerFactsSource(rhiWindowHelper: string): string {
  return `const previewCameraEntities = new WeakMap(), previewCameraTargets = new WeakMap();
${vfxCameraReadSource}
let vfxRuntimeHost;
const ensureVfxRuntimeHost = () => (vfxRuntimeHost ??= makeVfxRuntimeHost());
async function makeVfxRuntimeHost() {
  const [{ createVfxRuntimeHost }, { Camera }, { Transform }, { mat4 }] = await Promise.all([import('@forgeax/engine/vfx/render'), import('@forgeax/engine/render'), import('@forgeax/engine/scene'), import('@forgeax/engine/math')]);
  return createVfxRuntimeHost({ instanceArenas: vfxInstanceArenas, nativePlanning: vfxNativePlanning, retainedResources: vfxRetainedResources, ...(isolateVfxViewGraph ? { isolateViewGraph: true } : {}), camera: { read: (world) => readPreviewVfxCamera(world, Camera, Transform, mat4) } });
}
${rhiWindowHelper}
const previewVfxHosts = new WeakMap();
if (resource?.kind === 'vfx') await ensureVfxRuntimeHost();
${previewVfxBoundsSource}
let latestFrameSubmission, latestTextureObservation;
canvas.addEventListener('forgeax:frame-submitted', (event) => {
  const d = event instanceof CustomEvent ? event.detail : undefined;
  if (d !== null && typeof d === 'object' && Number.isSafeInteger(d.frameId) && Number.isSafeInteger(d.deviceGeneration)) {
    const frame = { frameId: d.frameId, deviceGeneration: d.deviceGeneration };
    latestFrameSubmission = { ...frame, ...(d.receipt?.completed === undefined ? {} : { completed: d.receipt.completed }) };
    const currentApp = preparedResourceOwner?.app ?? appState.current;
    latestTextureObservation = typeof currentApp?.renderer?.inspect !== 'function' ? undefined : textureRendererObservation(preparedResourceOwner?.binding === undefined ? undefined : currentApp.renderer.inspect({ fields: ['frame', 'meshMaterialBindings'] }), preparedResourceOwner?.binding, frame);
  }
});
function previewStable(value) {
  if (value instanceof ArrayBuffer) return 'ArrayBuffer:[' + new Uint8Array(value).join(',') + ']';
  if (ArrayBuffer.isView(value)) return value.constructor.name + ':[' + new Uint8Array(value.buffer, value.byteOffset, value.byteLength).join(',') + ']';
  if (Array.isArray(value)) return '[' + value.map(previewStable).join(',') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + previewStable(value[k])).join(',') + '}';
  return JSON.stringify(value) ?? 'null';
}
async function previewDigest(value) { return 'sha256:' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(previewStable(value)))), (b) => b.toString(16).padStart(2, '0')).join(''); }
function textureDimensions(payload) { const { width, height } = payload?.shape?.extent ?? {}; if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) throw new Error('TextureAsset shape.extent must provide positive width and height'); return [width, height]; }
function textureMipCount(payload) {
  const mips = payload?.mips;
  if (mips?.kind === 'packed') { if (!Number.isSafeInteger(mips.levelCount) || mips.levelCount <= 0) throw new Error('TextureAsset packed mips must provide a positive levelCount'); return mips.levelCount; }
  if (mips?.kind !== 'generate') return 1;
  const [width, height] = textureDimensions(payload), depth = payload?.shape?.viewDimension === '3d' ? payload.shape.extent.depth : 1;
  return numMipLevels({ width, height }, Number.isSafeInteger(depth) && depth > 0 ? depth : 1);
}
function texturePayloadClass(payload) {
  const bytes = payload?.data;
  if (!(bytes instanceof Uint8Array || bytes instanceof Uint8ClampedArray || (Array.isArray(bytes) && bytes.every((v) => typeof v === 'number'))) || bytes.length === 0) return undefined;
  if (bytes.every((v) => v === 0)) return 'black';
  const format = String(payload?.format ?? '').toLowerCase();
  if (format.startsWith('r') && !format.startsWith('rg')) return 'single-channel';
  if (format.startsWith('rgba') || format.startsWith('bgra')) {
    let hasAlpha = false;
    for (let i = 3; i < bytes.length; i += 4) { if (!(i in bytes)) continue; if (bytes[i] !== 0) return 'color'; hasAlpha = true; }
    if (hasAlpha) return 'transparent';
  }
  return 'color';
}
function selectedMaterialPass(payload) {
  const passes = Array.isArray(payload?.passes) ? payload.passes : [];
  return passes.find((p) => !/shadow|depth/i.test(String(p?.renderState?.tags?.LightMode ?? p?.name))) ?? passes[0];
}
function textureRendererObservation(inspection, expected, frame) {
  const f = inspection?.frame;
  if (frame === undefined || f?.frameId !== frame.frameId || f?.deviceGeneration !== frame.deviceGeneration) return { rendererTextureResident: false, textureHandleCount: 0 };
  const bindings = Array.isArray(inspection?.meshMaterialBindings) ? inspection.meshMaterialBindings : [];
  const selected = expected === undefined ? undefined : bindings.find((b) => b.entityKey === expected.entityKey && (expected.worldIdentity === undefined || b.worldIdentity === expected.worldIdentity));
  const idx = selected === undefined || expected?.materialHandle === undefined ? -1 : selected.bindings.findIndex((b) => b.handle === expected.materialHandle);
  const res = idx >= 0 ? selected?.residency[idx] : undefined;
  const resident = res !== undefined && (res.readiness === 'ready' || res.readiness === 'last-known-good') && expected?.textureHandle !== undefined && res.textures.some((t) => t.handle === expected.textureHandle);
  return { rendererTextureResident: resident, textureHandleCount: res?.textures.length ?? 0 };
}
async function previewOwnerFacts(assets, resource, payload, textureBudget) {
  if (resource.kind === 'material') {
    const primaryPass = selectedMaterialPass(payload);
    const program = primaryPass?.program?.module, pass = primaryPass?.name;
    return { ...(textureBudget === undefined ? {} : { sampledTextureLimit: textureBudget.limit, sampledTextureRequired: textureBudget.required, sampledTextureTransmission: textureBudget.transmission, sampledTextureConflicts: textureBudget.conflicts.join(','), sampledTextureParallax: textureBudget.parallax }), subjectDigest: await previewDigest(payload), bindingsDigest: await previewDigest(payload.passes), closureDigest: await previewDigest(payload.values ?? payload.passes), ...(typeof program === 'string' ? { program } : {}), ...(typeof pass === 'string' ? { pass } : {}) };
  }
  if (resource.kind === 'mesh') return { subjectDigest: await previewDigest(payload), vertexDigest: await previewDigest(payload.vertices), indexDigest: await previewDigest(payload.indices ?? []), submeshDigest: await previewDigest(payload.submeshes), aabbDigest: await previewDigest(payload.aabb) };
  if (resource.kind === 'texture') {
    const [width, height] = textureDimensions(payload), mipCount = textureMipCount(payload), filter = 'linear', payloadClass = texturePayloadClass(payload);
    return { subjectDigest: await previewDigest(payload), boundDigest: await previewDigest({ width, height, format: payload.format }), uvDigest: await previewDigest({ offset: [0, 0], scale: [1, 1], rotation: 0 }), bindingDigest: await previewDigest({ format: payload.format, colorSpace: payload.colorSpace, filter, mipCount }), format: payload.format, colorSpace: payload.colorSpace, filter, mipCount, dimensions: [width, height], ...(payloadClass === undefined ? {} : { payloadClass }) };
  }
  return undefined;
}`;
}

export function toolPreviewHostSource(pluginsExpr: string): string {
  return `  if (query.has('forgeax-tool-replay')) {
    globalThis.__forgeaxToolReplayHost = { ready: true, async run(capture) { const { replayToolPreviewCapture } = await import('@forgeax/engine/app'); const r = await replayToolPreviewCapture(capture); return r.ok ? { ok: true, result: r.value } : { ok: false, error: r.error }; } };
  } else if (recipeValue !== null) {
    const { createToolPreviewRecipe, createToolPreviewHost } = await import('@forgeax/engine/app');
    const previewBundler = bundler.attachGpuDeviceRecorder !== undefined ? bundler : { ...bundler, attachGpuDeviceRecorder: async (device, surface) => (await import('@forgeax/engine/app/host-adapter')).attachBrowserGpuDeviceRecorder(device, surface) };
    const previewRecipe = createToolPreviewRecipe(JSON.parse(recipeValue)), previewVfx = await vfxRuntimeHost;
    const previewWater = resource?.kind === 'material' ? (await import('@forgeax/engine/water/app')).appWater : undefined;
    const host = await createToolPreviewHost({
      ...(runIdValue === null ? {} : { runId: runIdValue }), recipe: previewRecipe, snapshot: JSON.parse(snapshotValue ?? 'null'), ...(resource === undefined ? {} : { resource }), canvas, bundler: previewBundler, prepare: prepareProject,
      app: { plugins: [${pluginsExpr}], ...(previewWater === undefined ? {} : { water: previewWater }), ...(import.meta.env.DEV ? { assetRuntimeBinding: runtimeScopeBinding } : {}), ...(previewVfx === undefined ? {} : { features: [previewVfx.feature] }) },
      async collectResourceFacts(app, current) {
        if (current === undefined) return current;
        if (resource?.kind === 'mesh') { const { aabb, submeshes, materialSlots } = current.asset ?? {}; return !Array.isArray(aabb) || aabb.length !== 6 || !Array.isArray(submeshes) || !Array.isArray(materialSlots) ? current : { ...current, observation: { ...current.ownerFacts, aabb, submeshCount: submeshes.length, materialSlotCount: materialSlots.length } }; }
        if (resource?.kind === 'texture' || resource?.kind === 'texture-generator' || resource?.kind === 'gpu-texture') {
          const empty = { rendererTextureResident: false, textureHandleCount: 0 }, completion = latestFrameSubmission?.completed;
          let obs = latestTextureObservation ?? empty;
          if (completion === undefined) obs = empty; else { try { if ((await completion)?.ok !== true) obs = empty; } catch { obs = empty; } }
          return { ...current, observation: { ...current.ownerFacts, ...obs } };
        }
        if (resource?.kind === 'material') return { ...current, observation: current.ownerFacts };
        if (resource?.kind !== 'vfx' || previewVfx === undefined) return current;
        const player = previewVfx.inspect(app.world)?.players.find((c) => c.assetGuid.toLowerCase() === resource.guid.toLowerCase()), obs = previewVfx.feature.inspect(), bounds = previewVfxBounds(current.asset);
        if (player === undefined || obs.frameNumber < 0 || bounds === undefined) return current;
        return { ...current, observation: { subjectDigest: current.asset.programFingerprint, programFingerprint: player.programFingerprint, emitterDigest: JSON.stringify(player.emitters.map(({ id, module, capacity }) => ({ id, module, capacity }))), sampleDigest: JSON.stringify(player.emitters.map(({ id, schedule }) => ({ id, schedule }))), boundsDigest: JSON.stringify(player.emitters.map(({ id, bounds: b }) => ({ id, bounds: b }))), computeDigest: player.programFingerprint, indirectDigest: JSON.stringify(player.emitters.map(({ id, renderers }) => ({ id, renderers: renderers.map(({ kind, enabled }) => ({ kind, enabled })) }))), authoredBounds: bounds.aabb, seed: player.seed, delta: player.delta, timelineFrames: previewRecipe.frames, dispatches: obs.dispatches, indirectDraws: obs.indirectDraws, subjectOutputs: obs.subjectOutputs } };
      },
      onDispose: async () => { const owner = preparedResourceOwner; preparedResourceOwner = undefined; await owner?.close?.(); },
      executeAction: (action) => !globalThis.dispatchEvent(new CustomEvent('forgeax-tool-action', { detail: action, cancelable: true })),
    });
    if (!host.ok) { globalThis.__forgeaxStartup?.fail?.(host.error); globalThis.__forgeaxToolHost = { ready: true, capture: async () => ({ ok: false, error: host.error }), run: async () => ({ ok: false, error: host.error }), dispose: async () => undefined }; }
    else { const unwrapTool = (r) => (r.ok ? { ok: true, result: r.value } : { ok: false, error: r.error }); globalThis.__forgeaxToolHost = { ready: true, capture: async () => unwrapTool(await host.value.capture()), run: async () => unwrapTool(await host.value.run()), dispose: () => host.value.dispose() }; window.addEventListener('pagehide', () => void host.value.dispose(), { once: true }); }
  } else `;
}
