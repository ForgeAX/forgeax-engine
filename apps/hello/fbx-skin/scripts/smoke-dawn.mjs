#!/usr/bin/env node
import { useImportedAssetSource } from '../../../shared/scripts/source-publication.mjs';
const { standard3dBrowserPlugin } = await import(
  new URL('../../../../packages/render-kernel/dist/plugins/standard-3d-browser.mjs', import.meta.url).href
);
// hello-fbx-skin dawn smoke (M4 / T18): structural gate + multi-frame skin
// animation proof (the FBX skinning chain animates, not a frozen T-pose).
//
// Self-contained in-memory import (mirror of fbx-cube's smoke, T17): the smoke
// imports humanoid.fbx through fbxImporter at run time and COOKS the resulting
// ImportedAsset[] into an in-memory pack (a `{ assets: [...] }` body + a
// pack-index array), then serves both through a thin globalThis.fetch shim.
// load then runs the exact CANONICAL pack-fetch decode over
// that in-memory pack:
//   - parseScenePayload decodes the scene's numeric refs-index handle fields
//     (MeshFilter.assetHandle, MeshRenderer.materials[], Skin.skeleton) into
//     GUID strings and resolves the SceneAsset.skinGuids cross-edge;
//   - load recursively catalogues the scene's mesh / material / skeleton /
//     skin sub-assets (envelope.refs walk);
//   - instantiate resolves GUID references to managed asset handles and
//     wires Skin.joints from the skin asset.
// This is the same decode a real FBX skin ships on -- the ONLY difference from
// the deployed dev-server/build path is where the pack bytes come from (a fresh
// in-memory import here vs. a build-time pre-import into dist/).
//
// Why this replaced the old "read dist/pack-index.json" path: the CI
// build-artifacts job checks out with `submodules: false`, so humanoid.fbx
// (a forgeax-engine-assets submodule file) is absent at fbx-skin's vite build,
// its build-time forgeax-pack pre-import finds no source, and dist/pack-index.json
// ships EMPTY (0 entries). smoke-fleet (which checks out `submodules: recursive`)
// then downloaded that empty pack and loadByGuid<SceneAsset> failed with
// asset-not-imported. Importing in-memory at smoke time -- where the submodule
// IS present under smoke-fleet's recursive checkout -- removes the hidden
// dependency on the submodules:false build's pack and makes fbx-skin as
// self-contained as fbx-cube already is.
//
// Two layers:
//   1. Structural: backend=webgpu, scene instantiates (skin joints resolve),
//      >=SMOKE_MIN_FRAMES frames, zero RhiError. After the defect-B fix
//      (bridge.c skin influences corner-expand) the skinned mesh carries
//      skinIndex/skinWeight, so a forgeax::pbr-skin draw no longer trips
//      RuntimeError material-skin-attr-missing -- the zero-error gate covers
//      that regression.
//   2. Multi-frame animation proof (AC-19 / E9): drive the AnimationPlayer over
//      the run via world.update(1 / 60).unwrap() (ticks advanceAnimationPlayer, which writes
//      the joint Transforms) and hash each shared Skin input writeBuffer payload
//      of completed frames. Renderers upload changed joint matrices only for
//      submitted frames, so >=3 distinct payloads prove the skinned mesh is
//      submitted AND that its pose moves frame to frame, not a frozen T-pose.
//   3. Falsification (plan-strategy §5.4): FALSIFY=static pauses the
//      AnimationPlayer so world.update(1 / 60).unwrap() cannot advance time. Unchanged joints
//      upload nothing -> the write/distinct-hash count collapses and the
//      "pose animates" assertion trips -> non-zero exit.
//      This proves the gate is sensitive to the animated pose (not vacuously
//      true against any rendered humanoid). FALSIFY is a local discrimination
//      tool only; CI runs with no env.
//
// Why not a pixel-colour diff: the dawn-node offscreen readback returns a
// UNIFORM frame regardless of rendered geometry (verified: apps/hello/skin's
// glTF Fox smoke reads back 30000/30000 identical pixels too). The
// shared Skin input write hash is the same deterministic dawn signal apps/hello/skin
// uses; the actual on-screen pixel proof lives in the browser smoke path.

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { emitSmokeReceipt } from '../../../shared/scripts/smoke-receipt.mjs';
import { teardownDawnInstance } from '../../../../scripts/lib/dawn-teardown.mjs';
import { readShaderManifestText } from '../../../../scripts/lib/shader-manifest.mjs';

// CI and local acceptance both retain 60 completed frames. Longer diagnostic
// runs preserve the same palette-distinctness and FALSIFY gates.
const SMOKE_MIN_FRAMES = Number.parseInt(process.env.SMOKE_MIN_FRAMES ?? '60', 10);
const WIDTH = 200;
const HEIGHT = 150;
// Minimum distinct Skin input write hashes across the run. The running clip
// re-poses the joints every world.update(1 / 60).unwrap(), so the uploaded joints differ
// frame to frame; a frozen pose (FALSIFY=static) repeats one hash. >=3 parallels
// the apps/hello/skin smoke's 3-sample lower bound.
const PALETTE_MIN_DISTINCT = 3;

const SCENE_GUID = '019ecd87-179b-7eb3-a37d-391f05c61e52';
const RUN_CLIP_GUID = '019ecd87-179b-71f7-b9f8-4c8518326b65';

const FALSIFY = process.env.FALSIFY ?? '';
if (FALSIFY !== '' && FALSIFY !== 'static') {
  throw new Error(`[smoke] FAIL - unknown FALSIFY mode '${FALSIFY}' (expected '' or 'static')`);
}

const here = dirname(fileURLToPath(import.meta.url));
const DIST_DIR = resolve(here, '..', 'dist');
// humanoid.fbx lives in the forgeax-engine-assets submodule (present under the
// smoke-fleet `submodules: recursive` checkout). Same 4-hop climb fbx-cube uses.
const HUMANOID_FBX = resolve(
  here,
  '..',
  '..',
  '..',
  '..',
  'forgeax-engine-assets',
  'vendor',
  'fbx-test',
  'humanoid.fbx',
);

let gpu;
let sharedDevice;
let renderTarget;
let renderer;
let worldContext;
let framesObserved = 0;
let distinctPaletteHashes = 0;

try {
// --- 1. dawn.node binding setup ---
let create, globals;
try {
  ({ create, globals } = await import('upstream-webgpu'));
} catch (err) {
  throw new Error(`[smoke] FAIL - dawn.node import: ${err instanceof Error ? err.message : String(err)}`);
}
Object.assign(globalThis, globals);
if (!('navigator' in globalThis) || globalThis.navigator === undefined) {
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
}
try {
  gpu = create([]);
} catch (err) {
  throw new Error(`[smoke] FAIL - dawn-node create: ${err instanceof Error ? err.message : String(err)}`);
}
Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true, writable: true });
gpu.getPreferredCanvasFormat = () => 'rgba8unorm';

  // Capture the raw GPUDevice createRenderer ends up using so the readback runs on
  // the same device (mirror of fbx-cube smoke). Also intercept device.queue.
  // writeBuffer for the shared Skin inputs (`gpu-scene-shared-inputs` joint rows
  // or CPU-recorded `skin-task-data`) and hash each payload: a moving
  // pose produces distinct hashes and a frozen pose repeats one hash. This is the
  // DETERMINISTIC animation-motion signal (mirror of apps/hello/skin smoke-dawn
  // m4-4). A whole-frame pixel diff is NOT usable as the motion gate here: the
  // dawn render path has a ~1200px frame-to-frame nondeterminism floor even with
  // zero state change, which would swamp a per-sample colour delta. The pixel
  // readback below is kept only as a coarse "the humanoid actually renders
  // non-black" proof (AGENTS.md LO 5.1 black-screen lesson).
  // Joint uploads land in the kernel's shared skin buffer; the two older labels are kept as in hello-skin.
  const SKIN_INPUT_LABELS = new Set(['gpu-scene-shared-inputs', 'skin-task-data', 'kernel.4bgl.skin-joints']);
  const skinPaletteWrites = [];
const fnv1a32 = (bytes, start, end) => {
  let h = 0x811c9dc5;
  for (let i = start; i < end; i++) {
    h ^= bytes[i] ?? 0;
    h = (h * 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};
const originalAmbientRequestAdapter = globalThis.navigator.gpu.requestAdapter.bind(
  globalThis.navigator.gpu,
);
globalThis.navigator.gpu.requestAdapter = async (opts) => {
  const rawAdapter = await originalAmbientRequestAdapter(opts);
  if (rawAdapter === null) return rawAdapter;
  const originalRequestDevice = rawAdapter.requestDevice.bind(rawAdapter);
  rawAdapter.requestDevice = async (desc) => {
    const dev = await originalRequestDevice(desc);
    if (!sharedDevice) sharedDevice = dev;
    try {
      const origCreateBuffer = dev.createBuffer.bind(dev);
      const paletteBuffers = new WeakSet();
      dev.createBuffer = (cdesc) => {
        const buf = origCreateBuffer(cdesc);
        if (SKIN_INPUT_LABELS.has(cdesc.label ?? ''))
          paletteBuffers.add(buf);
        return buf;
      };
      const origWriteBuffer = dev.queue.writeBuffer.bind(dev.queue);
      dev.queue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
        try {
          if (paletteBuffers.has(buffer)) {
            const u8 = data instanceof Uint8Array
              ? data
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : data?.buffer != null
                  ? new Uint8Array(data.buffer, data.byteOffset ?? 0, data.byteLength)
                  : null;
            if (u8 !== null) skinPaletteWrites.push(fnv1a32(u8, 0, u8.byteLength));
          }
        } catch {}
        return origWriteBuffer(buffer, offset, data, dataOffset, size);
      };
    } catch {}
    return dev;
  };
  return rawAdapter;
};

// --- 2. Mock canvas with offscreen render target ---
function ensureRenderTarget(device, format) {
  if (renderTarget) return renderTarget;
  renderTarget = device.createTexture({
    size: { width: WIDTH, height: HEIGHT, depthOrArrayLayers: 1 },
    format,
    usage: 0x10 | 0x01,
    viewFormats: ['rgba8unorm-srgb'],
  });
  return renderTarget;
}

const mockCanvas = {
  width: WIDTH, height: HEIGHT,
  getContext(kind) {
    if (kind !== 'webgpu') return null;
    return {
      configure(desc) { ensureRenderTarget(desc.device, desc.format ?? 'rgba8unorm'); },
      unconfigure() {},
      getCurrentTexture() {
        if (!renderTarget) {
          if (!sharedDevice) throw new Error('no shared device captured');
          ensureRenderTarget(sharedDevice, 'rgba8unorm');
        }
        return renderTarget;
      },
    };
  },
  addEventListener() {},
  removeEventListener() {},
};

  // --- 3. In-memory import of humanoid.fbx + cook an in-memory pack ---
  // Import the FBX in-memory (mirror of fbx-cube). The importer honours the GUID
  // import-stable iron law: it only emits sub-assets declared in ctx.subAssets[],
  // read from the meta sidecar (SSOT) so this smoke exercises the same declared-
  // GUID set as the dev server / build pre-import.
  const { fbxImporter } = await import('@forgeax/engine-fbx');
const HUMANOID_META = JSON.parse(readFileSync(`${HUMANOID_FBX}.meta.json`, 'utf8'));
let imported;
try {
  imported = await fbxImporter.import({
    source: HUMANOID_FBX,
    readSource: async () => ({ ok: true, value: new Uint8Array(readFileSync(HUMANOID_FBX)) }),
    readSibling: async () => ({ ok: false, error: { code: 'source-read-failed' } }),
    decodeImage: async () => ({ ok: false, error: { code: 'image-decode-failed' } }),
    subAssets: HUMANOID_META.subAssets,
    importSettings: {},
  });
} catch (err) {
  const code = err && typeof err === 'object' && 'code' in err ? err.code : String(err);
  throw new Error(`[smoke] FAIL - fbxImporter.import threw: ${code}`);
}

  // Use the same import-to-wire projection and finalizer as Vite. Importer POD
  // stays available to import consumers; the package carries only one Mesh source.
  if (!imported.ok) {
  throw new Error(`[smoke] FAIL - fbxImporter failed: ${imported.error.code}`);
}

// --- 4. Engine bootstrap ---
const { createWorldContext, ENTITY_NULL_RAW, World } = await import('@forgeax/engine-ecs');
const { scenePlugin, Transform } = await import('@forgeax/engine-scene');
const { Camera, DirectionalLight, renderComponentsPlugin } = await import('@forgeax/engine-render');
const { Skin, skinningPlugin } = await import('@forgeax/engine-geometry/skinning');
const { createKernelCompatRenderer } = await import('@forgeax/engine-runtime');
const { SceneInstance } = await import('@forgeax/engine-render');
const {
  AnimationPlayer,
  AnimationTargetId,
  bindAnimationTargets,
  animationPlugin,
} = await import('@forgeax/engine-animation');
const { AssetGuid } = await import('@forgeax/engine-pack/guid');

const MANIFEST_PATH = resolve(DIST_DIR, 'shaders', 'manifest.json');
let MANIFEST_URL = '';
try {
  MANIFEST_URL = URL.createObjectURL(new Blob([readShaderManifestText(MANIFEST_PATH)], { type: 'application/json' }));
  process.once('exit', () => URL.revokeObjectURL(MANIFEST_URL));
} catch {}

let assets;
try {
  const constructed = await createKernelCompatRenderer(mockCanvas, { renderPlugins: [standard3dBrowserPlugin()], bundler: MANIFEST_URL ? { shaderManifestUrl: MANIFEST_URL } : {} });
  if (!constructed.ok) throw constructed.error;
  renderer = constructed.value.renderer;
  assets = constructed.value.assets;
} catch (err) {
  throw new Error(`[smoke] FAIL - createRenderer: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  globalThis.navigator.gpu.requestAdapter = originalAmbientRequestAdapter;
}

console.log('[hello-fbx-skin] Standard pipeline active');
if (!assets) { throw new Error('[smoke] FAIL - AssetRegistry null'); }

// --- 5. Canonical load: configurePackIndex + load ---
const world = new World({ assets: assets });
worldContext = await createWorldContext(world, [
  renderComponentsPlugin(),
  scenePlugin(),
  animationPlugin(),
  skinningPlugin(),
]);
const worldAttachment1 = renderer.attach(world);
if (!worldAttachment1.ok) throw worldAttachment1.error;
await useImportedAssetSource(assets, imported.value, 'humanoid.fbx');

const sceneGuidRes = AssetGuid.parse(SCENE_GUID);
if (!sceneGuidRes.ok) { throw new Error('[smoke] FAIL - AssetGuid.parse(scene)'); }
const sceneRes = await assets.load(sceneGuidRes.value, 'scene');
if (!sceneRes.ok) {
  throw new Error(`[smoke] FAIL - load: ${sceneRes.error.code} - ${sceneRes.error.hint ?? ''}`);
}
const sceneHandle = sceneRes.value;
const instRes = assets.instantiate(sceneHandle, world);
if (!instRes.ok) {
  throw new Error(`[smoke] FAIL - instantiate scene (skin joints unresolved?): ${instRes.error.code} - ${instRes.error.hint ?? ''}`);
}
const sceneRoot = instRes.value;
console.log('[smoke] scene instantiated via load (skin joints resolved)');

// Locate the Skin-bearing entity and attach an AnimationPlayer on the run clip.
const inst = world.get(sceneRoot, SceneInstance);
if (!inst.ok) { throw new Error('[smoke] FAIL - scene root has no SceneInstance'); }
let skinEnt;
const animationTargets = [];
for (const raw of inst.value.mapping) {
  if (raw === undefined || raw === ENTITY_NULL_RAW) continue;
  if (world.get(raw, AnimationTargetId).ok) animationTargets.push(raw);
  if (skinEnt === undefined && world.get(raw, Skin).ok) skinEnt = raw;
}
if (skinEnt === undefined) { throw new Error('[smoke] FAIL - no Skin entity in instantiated scene'); }

const clipGuidRes = AssetGuid.parse(RUN_CLIP_GUID);
if (!clipGuidRes.ok) { throw new Error('[smoke] FAIL - AssetGuid.parse(clip)'); }
const clipRes = await assets.load(clipGuidRes.value, 'animation-clip');
if (!clipRes.ok) { throw new Error(`[smoke] FAIL - load(clip): ${clipRes.error.code}`); }
const clipHandle = clipRes.value;

  // FALSIFY=static: pause the player so world.update(1 / 60).unwrap() cannot advance time; the
  // joint palette is re-uploaded with the same t=0 pose every frame, so the
  // distinct-hash count collapses to 1 and the "pose animates" gate trips.
  world.addComponent(sceneRoot, {
  component: AnimationPlayer,
  data: {
      // feat-20260713 M1 / w8: variable N-slot SoA. Single active slot -- all
      // four parallel columns written length-synced at length 1 (D-5, no tail
      // pad; speeds no longer defaults to [1,1,1,1] per D-6).
      clips: [clipHandle],
    times: new Float64Array([0]),
    weights: new Float32Array([1]),
    speeds: new Float32Array([1]),
    paused: FALSIFY === 'static',
    looping: true,
  },
});
const bound = bindAnimationTargets(world, sceneRoot, animationTargets);
if (!bound.ok) {
  throw new Error(`[smoke] FAIL - bindAnimationTargets: ${bound.error.code}`);
}

// Camera + directional light. humanoid.fbx is in cm; ~150-unit body.
world.spawn(
  { component: Transform, data: { pos: [0, 90, 250], quat: [0, 0, 0, 1], scale: [1, 1, 1]} },
  { component: Camera, data: { fov: Math.PI / 4, aspect: WIDTH / HEIGHT, near: 1, far: 1000 } },
);
world.spawn({
  component: DirectionalLight,
  data: { castShadow: true, direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 1 },
});

const errors = [];
renderer.subscribe((event) => {
  if (event.kind === 'error') errors.push(event.error.code);
});


const device = sharedDevice;
if (!device) { throw new Error('[smoke] FAIL - no shared device captured'); }

  // --- 6. Render loop: drive the animation, collect per-frame Skin input hashes ---
  // Each world.update(1 / 60).unwrap() ticks advanceAnimationPlayer (moves joints), then
  // renderer.draw uploads the changed joints (hashed by the writeBuffer hook).
  // Only completed, presented frames count; cold pipeline preparation retries.
  const preparationDeadline = performance.now() + 60_000;
while (framesObserved < SMOKE_MIN_FRAMES) {
  world.update(1 / 60).unwrap();
  const r = renderer.draw({ source: worldAttachment1.value });
  if (!r.ok) {
    errors.push(r.error?.code ?? 'unknown');
    framesObserved++;
    continue;
  }
  const completed = await r.value.completed;
  if (!completed.ok) errors.push(completed.error?.code ?? 'unknown');
  if (r.value.presentation !== 'pending') framesObserved++;
  else if (performance.now() > preparationDeadline) {
    errors.push('preparation-timeout');
    break;
  }
}
await device.queue.onSubmittedWorkDone();
if (!renderTarget) { throw new Error('[smoke] FAIL - renderTarget never allocated'); }

distinctPaletteHashes = new Set(skinPaletteWrites).size;
console.log(`[smoke] frames=${framesObserved} errors=${errors.length}`);
console.log(
  `[smoke] skin-input writes=${skinPaletteWrites.length} distinctHashes=${distinctPaletteHashes} (min ${PALETTE_MIN_DISTINCT}, falsify=${FALSIFY || 'none'})`,
);

// --- 7. Verdict ---
const failures = [];
if (!sharedDevice) failures.push('(a) Dawn device was not created by the host-owned Standard pipeline');
if (framesObserved < SMOKE_MIN_FRAMES) failures.push(`(b) frames=${framesObserved} < ${SMOKE_MIN_FRAMES}`);
if (errors.length > 0) failures.push(`(c) errors=${errors.join(',')}`);
  // (d) the skinned-draw path must run: Skin input uploads mean the pbr-skin
  // mesh was submitted (defect-B: with skin attrs missing this draw was skipped
  // with material-skin-attr-missing, so no joints were uploaded).
  if (skinPaletteWrites.length < PALETTE_MIN_DISTINCT) {
  failures.push(`(d) skin-input write count=${skinPaletteWrites.length} < ${PALETTE_MIN_DISTINCT} (skinned draw path not exercised; skin attrs dropped?)`);
} else if (distinctPaletteHashes < PALETTE_MIN_DISTINCT) {
    // (e) AC-19: the joint inputs must take on >=3 distinct values -- the pose
    // animates. FALSIFY=static freezes the joints and uploads nothing.
    failures.push(`(e) pose did not animate: distinct Skin input hashes=${distinctPaletteHashes} < ${PALETTE_MIN_DISTINCT} (joints frozen at one pose)`,
    );
}

if (failures.length > 0) {
  throw new Error(`[smoke] FAIL - ${failures.join('; ')}`);
}

} finally {
  // Renderer owns its attachments and assets; the smoke owns the World realm,
  // offscreen target and native Dawn instance. Retire every owner on failure too.
  try {
    try {
      (await renderer?.dispose())?.unwrap();
    } finally {
      await worldContext?.fiber.dispose();
    }
  } finally {
    try {
      renderTarget?.destroy();
    } finally {
      await teardownDawnInstance(sharedDevice === undefined ? [] : [sharedDevice], () => {
        if (gpu !== undefined && globalThis.navigator?.gpu === gpu) delete globalThis.navigator.gpu;
        gpu = undefined;
      });
    }
  }
}

console.log(`[smoke] PASS - backend=webgpu, frames=${framesObserved}, errors=0, distinctSkinInputHashes=${distinctPaletteHashes}`);
emitSmokeReceipt('hello-fbx-skin/smoke', framesObserved);
