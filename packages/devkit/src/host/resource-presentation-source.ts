import { type DevKitHostBinding, isWorkspacePreview } from '../host-binding.js';
import type { DevKitAppOptions } from '../plugin-build.js';

export const vfxCameraReadSource = `function readPreviewVfxCamera(world, Camera, Transform, mat4) {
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

export const previewVfxBoundsSource = `function previewVfxBounds(payload) {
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

export const resourcePresentationSource = `async function prepareResourcePreview(app, resource, previewCanvas = canvas, presentation = {}) {
const [appPreview, geometry, render, scene, vfx, preview] = await Promise.all([import('@forgeax/engine/app'), import('@forgeax/engine/geometry'), import('@forgeax/engine/render'), import('@forgeax/engine/scene'), import('@forgeax/engine/vfx'), import('@forgeax/engine/preview')]);
const { captureEngineWorkspaceAssetBinding, createTextureWorkspacePreview, createWorkspaceMeshDisplay, createWorkspaceMaterialPreview, fitToolPreviewCameraToAabb, loadEngineWorkspaceMaterialSlots } = appPreview;
const { createPrimitiveMesh } = geometry, { Camera, DirectionalLight, MeshFilter, MeshRenderer, Skylight, SkyboxBackground, TONEMAP_REINHARD_EXTENDED, materialSampledTextureBudget } = render, { Transform } = scene, { ParticleEffectPlayer } = vfx, { textureViewSource } = preview;
const resourceVfx = previewVfxHosts.get(app) ?? (resource?.kind === 'vfx' ? await ensureVfxRuntimeHost() : undefined);
let preparedResourceBinding, meshDisplay, materialPreview, canonicalEnvironment, cleanupPromise, resourceVfxAttached = false;
await prepareAssetRegistry(app.assets);
const assets = app.assets, ownedEntities = [], ownedHandles = [];
const createOwned = (payload) => { const h = assets.create(payload).unwrap(); ownedHandles.push(h); return h; };
const loadOwned = async (guid, kind) => { const h = (await assets.load(guid, kind)).unwrap(); ownedHandles.push(h); return h; };
const spawnOwned = (...components) => { const s = app.world.spawn(...components); if (!s.ok) throw s.error; ownedEntities.push(s.value); return s.value; };
const cleanup = async () => {
  if (cleanupPromise !== undefined) return cleanupPromise;
  return (cleanupPromise = (async () => {
    let failure;
    try { await meshDisplay?.close(); meshDisplay = undefined; } catch (c) { failure = c; }
    try { await materialPreview?.close(); materialPreview = undefined; } catch (c) { failure ??= c; }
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
    const resourceHandle = await loadOwned(resource.guid, resource.kind), payload = assets.read(resourceHandle).unwrap();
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
  const resourceHandle = await loadOwned(resource.guid, resource.kind === 'vfx' ? 'particle-effect' : resource.kind), payload = assets.read(resourceHandle).unwrap(), assetBinding = captureEngineWorkspaceAssetBinding(assets, resourceHandle);
  if (resource.kind === 'vfx' && payload.kind !== 'particle-effect') throw new Error(\`VFX preview expected ParticleEffectAsset, received \${payload.kind}\`);
  const vfxBounds = resource.kind === 'vfx' ? previewVfxBounds(payload) : undefined;
  if (resource.kind === 'vfx' && vfxBounds === undefined) throw new Error('VFX preview owner did not publish finite emitter bounds');
  const meshMaterialHandles = resource.kind === 'mesh' && payload.kind === 'mesh' ? await loadEngineWorkspaceMaterialSlots(assets, payload.materialSlots) : undefined;
  if (meshMaterialHandles) for (const h of meshMaterialHandles) if (h !== 0) ownedHandles.push(h);
  const meshHandle = resource.kind === 'mesh' && payload.kind === 'mesh' ? resourceHandle : createOwned(createPrimitiveMesh('sphere').unwrap());
  const materialHandle = resource.kind === 'material' && payload.kind === 'material' ? resourceHandle : undefined;
  const materialBindings = resource.kind === 'mesh' ? meshMaterialHandles : materialHandle === undefined ? undefined : [materialHandle];
  const neutralMeshBackdrop = meshMaterialHandles !== undefined && meshMaterialHandles.every((h) => h === 0), rawAabb = payload.kind === 'mesh' ? payload.aabb : undefined;
  const aabb = rawAabb !== undefined && (Array.isArray(rawAabb) || ArrayBuffer.isView(rawAabb)) && rawAabb.length === 6 ? Array.from(rawAabb) : resource.kind === 'mesh' && payload.kind === 'mesh' ? (() => { throw new Error('mesh owner did not publish a finite AABB'); })() : [-1, -1, -1, 1, 1, 1];
  const meshFrame = resource.kind === 'mesh' || resource.kind === 'material' ? fitToolPreviewCameraToAabb(aabb, { aspect: 1, fov: Math.PI / 4 }) : undefined;
  const center = meshFrame?.center ?? vfxBounds?.center ?? [(aabb[0] + aabb[3]) / 2, (aabb[1] + aabb[4]) / 2, (aabb[2] + aabb[5]) / 2];
  const radius = meshFrame?.radius ?? vfxBounds?.radius ?? Math.max(1, Math.hypot(aabb[3] - aabb[0], aabb[4] - aabb[1], aabb[5] - aabb[2]));
  if (resource.kind === 'vfx') spawnOwned({ component: Transform, data: { pos: center } }, { component: ParticleEffectPlayer, data: { effect: resourceHandle, playing: true, seed: 0, timeScale: 1 } });
  else {
    const previewMeshEntity = spawnOwned({ component: Transform, data: { pos: center } }, { component: MeshFilter, data: { assetHandle: meshHandle } }, { component: MeshRenderer, data: materialBindings === undefined ? {} : { materials: materialBindings } });
    preparedResourceBinding = { entityKey: previewMeshEntity, worldIdentity: app.world.identity, materialHandle };
    if (resource.kind === 'mesh' && payload.kind === 'mesh') meshDisplay = await createWorkspaceMeshDisplay(app, payload, previewMeshEntity);
    if (resource.kind === 'material' && presentation.background !== 'transparent') materialPreview = await createWorkspaceMaterialPreview(app, previewMeshEntity);
  }
  const cameraEntity = spawnOwned({ component: Camera, data: { fov: Math.PI / 4, aspect: 1, near: meshFrame?.near ?? 0.01, far: meshFrame?.far ?? radius * 8, tonemap: TONEMAP_REINHARD_EXTENDED, ...(presentation.background === 'transparent' ? { clearColor: [0, 0, 0, 0] } : neutralMeshBackdrop ? { clearColor: [0.02, 0.02, 0.02, 1] } : {}), ...(presentation.antialias === undefined ? {} : { antialias: presentation.antialias }), ...(presentation.bloom === undefined ? {} : { bloom: presentation.bloom }) } }, { component: Transform, data: { pos: [center[0], center[1], center[2] + (meshFrame?.distance ?? radius * 2.5)] } });
  previewCameraEntities.set(app.world, cameraEntity); previewCameraTargets.set(app.world, center);
  spawnOwned({ component: DirectionalLight, data: ${JSON.stringify(previewKeyLight)} });
  if (presentation.lighting === 'neutral') spawnOwned({ component: Skylight, data: { color: [1, 1, 1], intensity: 1 } });
  else {
    if (canonicalEnvironment === undefined) throw new Error('canonical preview environment was not loaded');
    spawnOwned({ component: Skylight, data: { equirect: canonicalEnvironment } });
    if (presentation.background !== 'transparent' && !neutralMeshBackdrop) spawnOwned({ component: SkyboxBackground, data: { equirect: canonicalEnvironment } });
  }
  const textureBudget = resource.kind === 'material' && materialHandle !== undefined ? materialSampledTextureBudget(app.world, assets, materialHandle) : undefined;
  const ownerFacts = presentation.evidence === false ? undefined : await previewOwnerFacts(assets, resource, payload, textureBudget);
  const publishedAsset = resource.kind === 'mesh' && payload.kind === 'mesh' && payload.aabb !== undefined ? { ...payload, aabb: Array.from(payload.aabb) } : payload;
  return { facts: { kind: resource.kind, guid: resource.guid, asset: publishedAsset, ...(ownerFacts === undefined ? {} : { ownerFacts }) }, app, binding: preparedResourceBinding, assetBinding, display: meshDisplay?.display, material: materialPreview?.material, close: cleanup };
}
} catch (cause) { await cleanup(); throw cause; }
}
`;

/** One retained App/Renderer serves successive ordinary asset preview leases. */
export function previewBatchEntrySource(): string {
  return `import { forgeaxBundlerAdapter } from 'virtual:forgeax/bundler';
import { runtimeBinding, createRuntimeAssetImportTransport } from 'virtual:forgeax/pack-runtime';
import { createApp } from '@forgeax/engine/app/browser';
import { createEngineWorkspaceAppPreview } from '@forgeax/engine/app';
import { createCatalogSource, createCatalogHotSubscription } from '@forgeax/engine/assets-runtime';
import { THUMBNAIL_PREVIEW, previewThumbnailInput } from '@forgeax/engine/preview';
import { mat4 } from '@forgeax/engine/math';
import { physicsComponentsPlugin } from '@forgeax/engine/physics';
import { Camera, SkyboxBackground } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';
import { skinningPlugin } from '@forgeax/engine/skinning';
import { createVfxRuntimeHost } from '@forgeax/engine/vfx-render';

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
import { ANTIALIAS_SMAA, Atmosphere, Camera, DirectionalLight, LightProbe, MeshFilter, MeshRenderer, PointLight, RectAreaLight, resolveVisibility, Skylight, SkyboxBackground, SpotLight } from '@forgeax/engine/render';
`;
const scenePreviewLightingSource = `
const scenePreviewLightingDefaults = { environment: 'builtin', intensity: 1, color: [1, 1, 1], rotation: [0, 0, 0], groundColor: [0, 0, 0], ambientIrradiance: [0, 0, 0], keyIntensity: ${previewKeyLight.intensity}, keyColor: ${JSON.stringify(previewKeyLight.color)}, keyAzimuth: ${Math.atan2(-keyX, -keyZ) * toDegrees}, keyElevation: ${Math.atan2(-keyY, Math.hypot(keyX, keyZ)) * toDegrees} };
const authoredLightingComponents = [DirectionalLight, PointLight, SpotLight, RectAreaLight, Skylight, SkyboxBackground, Atmosphere, LightProbe];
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
      skylight = upsertLight(skylight, 'Preview Skylight', Skylight, { equirect: handle ?? 0, color: next.color, groundColor: next.groundColor, ambientIrradiance: next.ambientIrradiance, intensity: next.intensity, rotation });
      keyLight = upsertLight(keyLight, 'Preview Key Light', DirectionalLight, { direction: [-Math.sin(az) * h, -Math.sin(el), -Math.cos(az) * h], intensity: next.keyIntensity, color: next.keyColor });
      if (!keepEnvironment) { if (environmentHandle !== undefined) assets.release(environmentHandle); environmentHandle = loaded; loaded = undefined; }
      enabled = nextEnabled; settings = next;
    } catch (cause) { if (pending === request && !signal?.aborted) error = cause instanceof Error ? cause.message : String(cause); }
    finally { if (loaded !== undefined) assets.release(loaded); }
    return get();
  };
  let opening = available ? set({}) : undefined;
  return { initialCameraPivot, lighting: { async get() { await opening; return get(); }, set }, refreshContent() { const next = !sceneDeclaresLighting(world, sceneRoot()); if (available !== next) { available = next; opening = set({}); } }, close() { pending = undefined; removeLights(); } };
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
  const lighting = preview && binding?.scenePreviewLighting;
  const previewPixelRatio = preview
    ? canvasPixelRatioSource({ mode: 'device', max: 2 })
    : undefined;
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
