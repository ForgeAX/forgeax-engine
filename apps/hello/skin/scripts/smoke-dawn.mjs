#!/usr/bin/env node
import { useBuiltAssetSource } from '../../../shared/scripts/source-publication.mjs';
// hello-skin headless smoke (tweak-20260611-skin-fox-3clip-and-kb-sample-assets M4 / m4-1).
//
// End-to-end proof: dawn-node drives the same Khronos Fox.glb 3-instance
// scene the browser src/main.ts exercises (charter P4 consistent abstraction).
// 60 frames + pixel readback: non-black + non-NaN shape sanity gate.
//
// M4 scope: the smoke runs the new Fox.glb pipeline (parseGlb + bridge +
// 3 AnimationPlayer instances) end-to-end and verifies the structural
// 5-criteria gate (a) backend (b) frames (c) per-pixel non-black (d) no NaN
// (e) Renderer.onError count == 0. M5 adds baseline.png regeneration + the
// FALSIFY=clip-fixed / FALSIFY=no-skin counter-proofs.
//
// Output literals (grep-friendly):
//   - `[hello-skin] backend=webgpu`
//   - `[smoke] frames observed=<N>`
//   - `[smoke] pixelSamples=<json>`

import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { readShaderManifestText } from '../../../../scripts/lib/shader-manifest.mjs';
const { standard3dBrowserPlugin } = await import(
  new URL('../../../../packages/render-kernel/dist/plugins/standard-3d-browser.mjs', import.meta.url).href
);

const SMOKE_DURATION_MS = Number.parseInt(process.env.SMOKE_DURATION_MS ?? '5000', 10);
const SMOKE_MIN_FRAMES = Number.parseInt(process.env.SMOKE_MIN_FRAMES ?? '60', 10);
const SMOKE_PIXEL_THRESHOLD = Number.parseFloat(process.env.SMOKE_PIXEL_THRESHOLD ?? '0.05');

// tweak-20260611 M7 / AC-06: FALSIFY counter-proofs (must turn smoke red).
//   FALSIFY=clip-fixed -> all 3 instances share the Survey clip handle; the
//     three foxes animate in lockstep. Smoke asserts each spawn carries a
//     distinct AnimationPlayer.clip handle; with the falsify mutation that
//     assertion trips and exit !=0. (Without falsify the smoke verifies the
//     three handles really ARE different, catching a regression where the
//     demo accidentally collapses the lineup to one clip.)
//   FALSIFY=no-skin -> bridge ctx omits skeletonGuidBySkinIndex so no Skin
//     component is emitted on any Fox instance. Smoke asserts at least one
//     resolved Skin entity exists in each spawn subtree; with the falsify
//     mutation findSkinnedMember returns undefined and exit !=0.
//   FALSIFY=identity-parent -> parent rig uses identity Transform (pos y=0)
//     instead of pos y=1. With the shader fix (M1), the rendered frame must
//     differ from the parented baseline; if it does NOT differ, either the
//     parent is not being applied or the camera framing washes out the
//     difference, and the smoke is suspect. Counter-proof for AC-02.
const FALSIFY = process.env.FALSIFY ?? '';
const M22_RECOVERY = process.argv.includes('--m22-recovery') || process.env.M22_RECOVERY === '1';
if (FALSIFY !== '' && FALSIFY !== 'clip-fixed' && FALSIFY !== 'no-skin' && FALSIFY !== 'identity-parent') {
  console.error(`[smoke] FAIL - unknown FALSIFY mode '${FALSIFY}' (expected '' / 'clip-fixed' / 'no-skin' / 'identity-parent')`);
  process.exit(1);
}

// feat-20260615-ci-smoke-time-budget: 800x600 → 200x150 (lavapipe fragment-bound)
const WIDTH = 200;
// feat-20260615-ci-smoke-time-budget: 800x600 → 200x150 (lavapipe fragment-bound)
const HEIGHT = 150;

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..', '..');
const FOX_GLB_PATH = resolve(repoRoot, 'forgeax-engine-assets/khronos-gltf-samples/Fox/Fox.glb');
const FOX_META_PATH = resolve(repoRoot, 'forgeax-engine-assets/khronos-gltf-samples/Fox/Fox.glb.meta.json');

// --- 1. dawn.node binding setup ------------------------------------------------

let create;
let globals;
try {
  ({ create, globals } = await import('upstream-webgpu'));
} catch (err) {
  console.error(
    `[smoke] FAIL - dawn.node import failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  console.error('  rerun: pnpm --filter @forgeax/hello-skin smoke');
  console.error('  hint:  ensure node_modules/.pnpm/webgpu@*/node_modules/webgpu/dist binary present');
  process.exit(1);
}
Object.assign(globalThis, globals);
if (!('navigator' in globalThis) || globalThis.navigator === undefined) {
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
}
let gpu;
try {
  gpu = create([]);
} catch (err) {
  console.error(
    `[smoke] FAIL - dawn-node create([]) failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  console.error('  rerun: pnpm --filter @forgeax/hello-skin smoke');
  console.error('  hint:  on linux ensure libvulkan1 + mesa-vulkan-drivers installed');
  process.exit(1);
}
Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true, writable: true });
// bug-20260612 dawn-only stub: pin getPreferredCanvasFormat to 'rgba8unorm' so this
// smoke harness's hardcoded rgba8unorm-srgb viewFormats stay compatible with the
// dawn-node webgpu module's actual UA preference (which is bgra8unorm). Browser
// path (test:browser project) does not run smoke-dawn.mjs; the real Channel 2
// BGRA path is exercised through the helper unmodified there.
gpu.getPreferredCanvasFormat = () => 'rgba8unorm';

let sharedDevice;
// Shared Skin input probe (AC-01 dawn-equivalent of smoke-browser.mjs).
// Renderers publish each referenced joint's presentation matrix once into the
// shared numeric input buffer (`gpu-scene-shared-inputs`); the GPU-driven view
// resolves transient palettes from it, and CPU-recorded draws write per-draw
// task scratch (`skin-task-data`). Intercept device.queue.writeBuffer for both
// labels and hash the payload bytes: animated joints must produce >=3 writes
// with >=2 distinct payloads. The post-loop stability probe pauses all three
// players and counts only shared-input writes; per-draw task scratch is
// reported separately because the CPU record path writes it for every
// demanded draw. FALSIFY
// anchor: freeze the published joint matrices -> distinctness collapses and
// the resumed frame uploads nothing -> probe red.
const SKIN_INPUT_LABELS = new Set([
  'gpu-scene-shared-inputs',
  'skin-task-data',
  'kernel.4bgl.skin-joints',
]);
const skinPaletteWritesDawn = [];
const fnv1a32Dawn = (bytes, start, end) => {
  let h = 0x811c9dc5;
  for (let i = start; i < end; i++) {
    h ^= bytes[i] ?? 0;
    h = (h * 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
};
const originalAmbientRequestAdapter = globalThis.navigator.gpu.requestAdapter.bind(
  globalThis.navigator.gpu,
); globalThis.navigator.gpu.requestAdapter = async (opts) => {
  const rawAdapter = await originalAmbientRequestAdapter(opts);
  if (rawAdapter === null) return rawAdapter;
  const originalRequestDevice = rawAdapter.requestDevice.bind(rawAdapter);
  rawAdapter.requestDevice = async (desc) => {
    const dev = await originalRequestDevice(desc);
    if (!sharedDevice) sharedDevice = dev;
    // M4 / m4-4: install palette buffer + writeBuffer hooks on first
    // device acquisition. Same shape as smoke-browser's addInitScript
    // hook chain but inlined here (dawn-node has no page context).
    try {
      const origCB = dev.createBuffer.bind(dev);
      const paletteIndex = new WeakMap();
      const paletteLabel = new WeakMap();
      let paletteBufferCount = 0;
      dev.createBuffer = (cdesc) => {
        const buf = origCB(cdesc);
        try {
          if (SKIN_INPUT_LABELS.has(cdesc.label ?? '')) {
            paletteIndex.set(buf, paletteBufferCount++);
            paletteLabel.set(buf, cdesc.label ?? '');
          }
        } catch (_e) {}
        return buf;
      };
      const origQueue = dev.queue;
      const origWriteBuffer = origQueue.writeBuffer.bind(origQueue);
      origQueue.writeBuffer = (buffer, offset, data, dataOffset, size) => {
        try {
          if (paletteIndex.has(buffer)) {
            const u8 =
              data instanceof Uint8Array
                ? data
                : data?.buffer != null
                  ? new Uint8Array(data.buffer, data.byteOffset ?? 0, data.byteLength)
                  : data instanceof ArrayBuffer
                    ? new Uint8Array(data)
                    : null;
            if (u8 !== null) {
              const totalLen = u8.byteLength;
              const fullHash = fnv1a32Dawn(u8, 0, totalLen);
              const headEnd = Math.min(64, totalLen);
              const firstMat4Hash = fnv1a32Dawn(u8, 0, headEnd);
              skinPaletteWritesDawn.push({
                bufferLabel: paletteLabel.get(buffer),
                offset, byteLength: totalLen, fullHash, firstMat4Hash,
              });
            }
          }
        } catch (_e) {}
        return origWriteBuffer(buffer, offset, data, dataOffset, size);
      };
    } catch (_e) {}
    return dev;
  };
  return rawAdapter;
};

// --- 2. Mock canvas with offscreen render target -------------------------------

let renderTarget;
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
  width: WIDTH,
  height: HEIGHT,
  getContext(kind) {
    if (kind !== 'webgpu') return null;
    return {
      configure(desc) {
        ensureRenderTarget(desc.device, desc.format ?? 'rgba8unorm');
      },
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

// --- 3. Engine + Fox.glb pipeline -----------------------------------------------

const { createWorldContext, ENTITY_NULL_RAW, World } = await import('@forgeax/engine-ecs');
const { createKernelCompatRenderer } = await import('@forgeax/engine-runtime');
const { SceneInstance } = await import('@forgeax/engine-render');
const {
  AnimationPlayer,
  AnimationTargetId,
  animationPlugin,
  bindAnimationTargets,
  registerAdvanceAnimationPlayer,
  subscribeAnimationDiagnostics,
} = await import('@forgeax/engine-animation');
const { Camera, DirectionalLight, renderComponentsPlugin } = await import('@forgeax/engine-render');
const { ChildOf, scenePlugin, Transform } = await import('@forgeax/engine-scene');
const { Skin, skinningPlugin } = await import('@forgeax/engine-geometry/skinning');
const { AssetGuid } = await import('@forgeax/engine-pack/guid');
const { gltfDocToSceneAsset, meshIrToMeshAsset, parseGlb, toMaterialAsset } = await import(
  '@forgeax/engine-gltf'
);

const MANIFEST_PATH = resolve(here, '..', 'dist', 'shaders', 'manifest.json');
const MANIFEST_URL = URL.createObjectURL(
  new Blob([readShaderManifestText(MANIFEST_PATH)], { type: 'application/json' }),
);
process.once('exit', () => URL.revokeObjectURL(MANIFEST_URL));

let renderer;
try {
  const constructed = await createKernelCompatRenderer(mockCanvas, { renderPlugins: [standard3dBrowserPlugin()],
    width: WIDTH,
    height: HEIGHT,
    bundler: { shaderManifestUrl: MANIFEST_URL },
  });
  if (!constructed.ok) throw constructed.error;
  renderer = constructed.value.renderer;
  var hostAssets = constructed.value.assets;
} catch (err) {
  console.error(
    `[smoke] FAIL - createRenderer threw: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
} finally {
  globalThis.navigator.gpu.requestAdapter = originalAmbientRequestAdapter;
}

const backend = renderer.inspect().capabilities.backendKind;
console.log(`[hello-skin] backend=${backend}`);

// --- Fox.glb parse + POD register (mirrors src/main.ts) ------------------------

const meta = JSON.parse(readFileSync(FOX_META_PATH, 'utf8'));
const subs = meta.subAssets;

function subGuid(kind, sourceIndex) {
  const e = subs.find((s) => s.kind === kind && s.sourceIndex === sourceIndex);
  if (!e) throw new Error(`Fox.glb.meta.json missing ${kind}/${sourceIndex}`);
  const r = AssetGuid.parse(e.guid);
  if (!r.ok) throw new Error(`AssetGuid.parse(${e.guid}) failed`);
  return r.value;
}

const meshGuid = subGuid('mesh', 0);
const materialGuid = subGuid('material', 0);
const sceneGuid = subGuid('scene', 0);
const skeletonGuid = subGuid('skeleton', 0);
const skinGuid = subGuid('skin', 0);
const surveyGuid = subGuid('animation-clip', 0);
const walkGuid = subGuid('animation-clip', 1);
const runGuid = subGuid('animation-clip', 2);

const assets = hostAssets;
const world = new World({ assets });
const worldContext = await createWorldContext(world, [renderComponentsPlugin(), scenePlugin(), animationPlugin(), skinningPlugin()]);
const lease = renderer.attach(world).unwrap();
const drawFrame = () => renderer.draw({ source: lease });
useBuiltAssetSource(assets, resolve(here, '..', 'dist'));
const surveyHandle = (await assets.load(surveyGuid, 'animation-clip')).unwrap();
const walkHandle = (await assets.load(walkGuid, 'animation-clip')).unwrap();
const runHandle = (await assets.load(runGuid, 'animation-clip')).unwrap();
const sceneHandle = (await assets.load(sceneGuid, 'scene')).unwrap();
if (FALSIFY === 'no-skin') {
  const scene = assets.read(sceneHandle).unwrap();
  for (const entity of Object.values(scene.entities)) delete entity.components.Skin;
  assets.update(sceneHandle, { entities: scene.entities }).unwrap();
}

// FALSIFY=clip-fixed: collapse the lineup to a single clip handle so the
// AC-03 distinct-poses assertion below trips. The smoke checks all three
// AnimationPlayer.clip handles are pairwise distinct -> exit !=0 with the
// clip-fixed mutation, exit 0 normally.
const clipLineup =
  FALSIFY === 'clip-fixed'
    ? [
        { x: -2.4, clip: surveyHandle, label: 'Survey' },
        { x: 0, clip: surveyHandle, label: 'Walk-as-Survey' },
        { x: 2.4, clip: surveyHandle, label: 'Run-as-Survey' },
      ]
    : [
        { x: -2.4, clip: surveyHandle, label: 'Survey' },
        { x: 0, clip: walkHandle, label: 'Walk' },
        { x: 2.4, clip: runHandle, label: 'Run' },
      ];
const lineup = clipLineup;
const perInstance = [];

// bug-20260615-skin-mesh-node-double-transform: parent all 3 Fox instances
// under a single non-identity rig. With the shader fix (M1), the skinned
// meshes rigid-follow the parent; without it, the parent transform doubles.
// pos y=1 lifts the Fox 1 unit upward, producing a visible pixel difference
// between parented and identity-parent modes at 200x150 resolution.
// FALSIFY=identity-parent: rig uses identity Transform -- the rendered
// full-frame hash must differ from the parented-baseline reference.
const parentRigTr =
  FALSIFY === 'identity-parent'
    ? { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1]}
    : { pos: [0, 1, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1]};
const parentRigRes = world.spawn({ component: Transform, data: parentRigTr });
if (!parentRigRes.ok) {
  console.error(`[smoke] FAIL - parent rig spawn failed: ${parentRigRes.error.code}`);
  process.exit(1);
}
const parentRig = parentRigRes.value;

for (const { x, clip, label } of lineup) {
  const instRes = assets.instantiate(sceneHandle, world);
  if (!instRes.ok) {
    console.error(`[smoke] FAIL - instantiate ${label}:`, instRes.error.code);
    process.exit(1);
  }
  const root = instRes.value;
  const tr = world.get(root, Transform);
  if (tr.ok) world.set(root, Transform, { ...tr.value, pos: [x, 0, 0]});
  else {
    console.error(`[smoke] FAIL - ${label} root has no Transform`);
    process.exit(1);
  }
  // bug-20260615-skin-mesh-node-double-transform: parent the Fox under the
  // non-identity rig so the skin path exercises the parented code path.
  world.addComponent(root, { component: ChildOf, data: { parent: parentRig } });
  const inst = world.get(root, SceneInstance);
  if (!inst.ok) {
    console.error(`[smoke] FAIL - get SceneInstance for ${label}:`, inst.error);
    process.exit(1);
  }
  let skinned;
  const animationTargets = [];
  for (let i = 0; i < inst.value.mapping.length; i++) {
    const e = inst.value.mapping[i];
    if (e === ENTITY_NULL_RAW) continue;
    if (world.get(e, AnimationTargetId).ok) animationTargets.push(e);
    const skinRes = world.get(e, Skin);
    if (skinRes.ok && skinned === undefined) {
      skinned = e;
    }
  }
  if (skinned === undefined) {
    console.error(`[smoke] FAIL - no Skin-bearing member in ${label} instance`);
    process.exit(1);
  }
  // feat-20260713 M1 / w8: variable N-slot SoA. Single active slot -- all four
  // parallel columns written length-synced at length 1 (D-5, no tail pad;
  // speeds no longer defaults to [1,1,1,1] per D-6). The AC-03 distinct-clips
  // assertion below still holds because each instance writes a different handle
  // into clips[0].
  world.addComponent(root, {
    component: AnimationPlayer,
    data: {
    clips: [clip],
    times: new Float64Array([0]),
    weights: new Float32Array([1]),
    speeds: new Float32Array([1]),
    paused: false,
    looping: true,
    },
  });
  const bound = bindAnimationTargets(world, root, animationTargets);
  if (!bound.ok) {
    console.error(`[smoke] FAIL - bindAnimationTargets ${label}:`, bound.error.code);
    process.exit(1);
  }
  // tweak-20260611 M7: capture per-instance Skin entity + clip handle so the
  // post-loop AC-03 + AC-09 assertions can verify multi-instance isolation.
  perInstance.push({ label, root, skinned, clip, animationTargets });
}

// --- 4b. AC-03 distinct clips + AC-09 distinct skinned entities ----------------
//
// AC-09 (M5 subtree-scope): each spawn's skinned member must be a distinct
// entity. Without subtree-scope, all 3 instances would share instance-0's
// skinned mesh and the resolver would wire all Skin.joints[] to the same
// joint set; spawn ECS guarantees the entity ids differ post-instantiate so
// this is a fast structural check (the joint isolation itself is unit-tested
// in packages/runtime/src/scene-instances/__tests__/post-spawn-resolve-joints.unit.test.ts).
const skinnedEntityIds = perInstance.map((p) => p.skinned);
if (
  skinnedEntityIds[0] === skinnedEntityIds[1] ||
  skinnedEntityIds[1] === skinnedEntityIds[2] ||
  skinnedEntityIds[0] === skinnedEntityIds[2]
) {
  console.error(
    `[smoke] FAIL - AC-09: instances share skinned entity ids ${JSON.stringify(skinnedEntityIds)} (subtree-scope regression)`,
  );
  process.exit(1);
}
// AC-03 distinct clips: the three AnimationPlayer.clip handles must be
// pairwise distinct -> three foxes animate independently. FALSIFY=clip-fixed
// collapses the lineup to one clip and trips this assertion.
const clipHandleNumbers = perInstance.map((p) => Number(p.clip));
const allClipsDistinct =
  clipHandleNumbers[0] !== clipHandleNumbers[1] &&
  clipHandleNumbers[1] !== clipHandleNumbers[2] &&
  clipHandleNumbers[0] !== clipHandleNumbers[2];
if (!allClipsDistinct) {
  console.error(
    `[smoke] FAIL - AC-03: AnimationPlayer.clip handles not pairwise distinct ${JSON.stringify(clipHandleNumbers)} (collapsed lineup)`,
  );
  process.exit(1);
}

world.spawn(
  {
    component: Transform,
    data: { pos: [0, 1.2, 6], quat: [0, 0, 0, 1], scale: [1, 1, 1]},
  },
  { component: Camera, data: { fov: Math.PI / 4, aspect: 16 / 9, near: 0.1, far: 100 } },
);
world.spawn({
  component: DirectionalLight,
  data: { castShadow: true, direction: [-0.5, -1, -0.3], color: [1, 1, 1], intensity: 1 },
});

// --- 5. Render loop + pixel readback -------------------------------------------

const errors = [];
renderer.subscribe((event) => {
  if (event.kind === 'error') {
    if (errors.length === 0)
      console.error(`[smoke] first renderer error ${event.error.message} ${JSON.stringify(event.error.detail ?? null)}`);
    errors.push({ code: event.error.code, hint: event.error.hint });
  }
});


const TARGET_FRAMES = SMOKE_MIN_FRAMES;
const frameStart = Date.now();
let framesObserved = 0;
const m22RecoveryFailures = [];
let m22RecoveryEvidence;

async function readFrameHash(device) {
  if (!renderTarget) throw new Error('M22 readFrameHash requires an allocated render target');
  const bytesPerRow = Math.ceil((WIDTH * 4) / 256) * 256;
  const readback = device.createBuffer({ size: bytesPerRow * HEIGHT, usage: 0x01 | 0x08 });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer(
    { texture: renderTarget },
    { buffer: readback, bytesPerRow, rowsPerImage: HEIGHT },
    { width: WIDTH, height: HEIGHT, depthOrArrayLayers: 1 },
  );
  device.queue.submit([encoder.finish()]);
  await readback.mapAsync(0x01);
  const bytes = new Uint8Array(readback.getMappedRange().slice(0));
  readback.unmap();
  readback.destroy();
  return fnv1a32Dawn(bytes, 0, bytes.length);
}

function poseHash(entity) {
  const transform = world.get(entity, Transform);
  if (!transform.ok) return 'missing';
  const local = new Float32Array(10);
  local.set(transform.value.pos, 0);
  local.set(transform.value.quat, 3);
  local.set(transform.value.scale, 7);
  const bytes = new Uint8Array(local.buffer);
  return fnv1a32Dawn(bytes, 0, bytes.length);
}

function poseValues(entity) {
  const transform = world.get(entity, Transform);
  if (!transform.ok) return null;
  return {
    pos: [...transform.value.pos],
    quat: [...transform.value.quat],
    scale: [...transform.value.scale],
  };
}

async function renderM22Frame() {
  world.update(1 / 60).unwrap();
  const draw = drawFrame();
  if (!draw.ok) throw new Error(`M22 draw failed: ${draw.error.code}`);
  await sharedDevice.queue.onSubmittedWorkDone();
  return readFrameHash(sharedDevice);
}

async function renderM22Frames(count) {
  let hash = '';
  for (let i = 0; i < count; i++) hash = await renderM22Frame();
  return hash;
}

if (M22_RECOVERY) {
  const first = perInstance[0];
  const healthy = perInstance[1];
  const clipResult = first && assets.read(first.clip);
  const diagnostics = [];
  const unsubscribe = subscribeAnimationDiagnostics((source, diagnostic) => {
    if (source === world) diagnostics.push(diagnostic);
  });
  let channelTargetId;
  let brokenTarget;
  let healthyTarget;
  if (first !== undefined && healthy !== undefined) {
    const firstHistory = new Map();
    const healthyHistory = new Map();
    for (const entity of first.animationTargets) {
      const id = world.get(entity, AnimationTargetId);
      if (id.ok) firstHistory.set(id.value.value, new Set([poseHash(entity)]));
    }
    for (const entity of healthy.animationTargets) {
      const id = world.get(entity, AnimationTargetId);
      if (id.ok) healthyHistory.set(id.value.value, new Set([poseHash(entity)]));
    }
    for (let i = 0; i < 12; i++) {
      await renderM22Frame();
      for (const entity of first.animationTargets) {
        const id = world.get(entity, AnimationTargetId);
        if (id.ok) firstHistory.get(id.value.value)?.add(poseHash(entity));
      }
      for (const entity of healthy.animationTargets) {
        const id = world.get(entity, AnimationTargetId);
        if (id.ok) healthyHistory.get(id.value.value)?.add(poseHash(entity));
      }
    }
    for (const [targetId, firstPoses] of firstHistory) {
      const firstEntity = first.animationTargets.find((entity) => {
        const id = world.get(entity, AnimationTargetId);
        return id.ok && id.value.value === targetId;
      });
      const healthyEntity = healthy.animationTargets.find((entity) => {
        const id = world.get(entity, AnimationTargetId);
        return id.ok && id.value.value === targetId;
      });
      if (
        firstEntity !== undefined &&
        healthyEntity !== undefined &&
        firstPoses.size > 1 &&
        (healthyHistory.get(targetId)?.size ?? 0) > 1
      ) {
        channelTargetId = targetId;
        brokenTarget = firstEntity;
        healthyTarget = healthyEntity;
        break;
      }
    }
    if (channelTargetId === undefined && clipResult?.ok) {
      channelTargetId = clipResult.value.channels[0]?.targetId;
      brokenTarget = first.animationTargets.find((entity) => {
        const id = world.get(entity, AnimationTargetId);
        return id.ok && id.value.value === channelTargetId;
      });
      healthyTarget = healthy.animationTargets.find((entity) => {
        const id = world.get(entity, AnimationTargetId);
        return id.ok && id.value.value === channelTargetId;
      });
    }
  }
  if (first === undefined || healthy === undefined || channelTargetId === undefined || brokenTarget === undefined || healthyTarget === undefined) {
    m22RecoveryFailures.push('could not locate matching animated target in two real Fox instances');
  } else {
    const originalId = world.get(brokenTarget, AnimationTargetId).unwrap().value;
    const baselinePixels = await renderM22Frame();
    const baselineBrokenPose = poseHash(brokenTarget);
    const baselineHealthyPose = poseHash(healthyTarget);
    const baselineBrokenValues = poseValues(brokenTarget);
    world.set(brokenTarget, AnimationTargetId, { value: 'f'.repeat(32) }).unwrap();
    const faultPixels = await renderM22Frames(3);
    const faultBrokenPose = poseHash(brokenTarget);
    const faultHealthyPose = poseHash(healthyTarget);
    const faultBrokenValues = poseValues(brokenTarget);
    const faultDiagnostic = diagnostics.find(
      (diagnostic) =>
        diagnostic.code === 'animation-target-missing' &&
        diagnostic.detail.player === (first.root ?? 0) &&
        diagnostic.detail.targetId === channelTargetId,
    );
    const diagnosticsBeforeRepair = diagnostics.length;
    world.set(brokenTarget, AnimationTargetId, { value: originalId }).unwrap();
    const repairedPixels = await renderM22Frames(3);
    const repairedBrokenPose = poseHash(brokenTarget);
    const repairedBrokenValues = poseValues(brokenTarget);
    const diagnosticsAtRepair = diagnostics.length;
    unsubscribe();
    unsubscribe();
    if (faultDiagnostic === undefined) {
      m22RecoveryFailures.push('missing-target diagnostic did not expose structured code/detail');
    }
    if (faultHealthyPose === baselineHealthyPose) {
      m22RecoveryFailures.push('healthy sibling pose did not advance while the broken target was skipped');
    }
    if (faultBrokenPose !== baselineBrokenPose) {
      m22RecoveryFailures.push('broken target pose changed while its authored binding was invalid');
    }
    if (repairedBrokenPose === faultBrokenPose) {
      m22RecoveryFailures.push('same-world repair did not resume the broken target pose');
    }
    if (diagnosticsAtRepair === 0 || diagnosticsAtRepair !== diagnosticsBeforeRepair) {
      m22RecoveryFailures.push(
        `diagnostic uniqueness/settling failed: beforeRepair=${diagnosticsBeforeRepair} afterRepair=${diagnosticsAtRepair}`,
      );
    }
    if (baselinePixels === repairedPixels) {
      m22RecoveryFailures.push(
        `pixel recovery hashes did not show three states: ${baselinePixels}/${faultPixels}/${repairedPixels}`,
      );
    }
    m22RecoveryEvidence = {
      channelTargetId,
      brokenTarget: Number(brokenTarget),
      healthyTarget: Number(healthyTarget),
      diagnostic: faultDiagnostic ?? null,
      baselinePixels,
      faultPixels,
      repairedPixels,
      baselineBrokenPose,
      faultBrokenPose,
      repairedBrokenPose,
      baselineBrokenValues,
      faultBrokenValues,
      repairedBrokenValues,
      baselineHealthyPose,
      faultHealthyPose,
      diagnosticsBeforeRepair,
      diagnosticsAtRepair,
    };
    console.log(`[m22-recovery] evidence=${JSON.stringify(m22RecoveryEvidence)}`);
  }
  if (first !== undefined && healthy !== undefined && brokenTarget === undefined) unsubscribe();
  if (m22RecoveryFailures.length > 0) {
    console.error(`[m22-recovery] FAIL - ${m22RecoveryFailures.join('; ')}`);
  } else {
    console.log('[m22-recovery] PASS - invalid binding, healthy sibling, same-world repair, diagnostics, and pixels recovered');
  }
}

for (let i = 0; i < TARGET_FRAMES; i++) {
  world.update().unwrap();
  const r = drawFrame();
  if (!r.ok) console.error(`[smoke] draw frame ${i} error: ${r.error.code}`);
  framesObserved++;
}
const device = sharedDevice;
if (!device) {
  console.error('[smoke] FAIL - no shared device captured for readback');
  process.exit(1);
}
await device.queue.onSubmittedWorkDone();
const frameWall = Date.now() - frameStart;
console.log(`[smoke] frames observed=${framesObserved} (wall=${frameWall}ms, target=${TARGET_FRAMES})`);

// AC-08 change-driven upload proof: unchanged joints publish nothing. Settle
// one paused frame, then require two stable frames with no shared Skin input
// writeBuffer call before resuming animation and requiring one dirty write.
for (const instance of perInstance) {
  const paused = world.set(instance.root, AnimationPlayer, { paused: true });
  if (!paused.ok) throw paused.error;
}
await renderM22Frame();
const stablePaletteStart = skinPaletteWritesDawn.length;
await renderM22Frames(2);
const stableWrites = skinPaletteWritesDawn.slice(stablePaletteStart);
const stablePaletteWrites = stableWrites.filter(
  (write) =>
    write.bufferLabel === 'gpu-scene-shared-inputs' ||
    write.bufferLabel === 'kernel.4bgl.skin-joints',
).length;
const stableTaskScratchWrites = stableWrites.filter(
  (write) => write.bufferLabel === 'skin-task-data',
).length;
for (const instance of perInstance) {
  const resumed = world.set(instance.root, AnimationPlayer, { paused: false });
  if (!resumed.ok) throw resumed.error;
}
// Each completed animated frame must upload its changed joints. The unpaced
// warm-up loop above may still be preparing pipelines and submits nothing.
const dirtyPaletteStart = skinPaletteWritesDawn.length;
const dirtyFrameWrites = [];
for (let i = 0; i < 3; i++) {
  const before = skinPaletteWritesDawn.length;
  await renderM22Frame();
  dirtyFrameWrites.push(skinPaletteWritesDawn.length - before);
}
const dirtyPaletteWrites = Math.min(...dirtyFrameWrites);
const dirtyHashes = new Set(skinPaletteWritesDawn.slice(dirtyPaletteStart).map((w) => w.fullHash));
console.log(
  `[smoke] skin-input-stability stableWriteBufferDelta=${stablePaletteWrites} taskScratchWriteBufferDelta=${stableTaskScratchWrites} dirtyFrameWrites=${JSON.stringify(dirtyFrameWrites)} dirtyDistinctHashes=${dirtyHashes.size}`,
);

if (!renderTarget) {
  console.error('[smoke] FAIL - renderTarget never allocated');
  process.exit(1);
}

const bytesPerPixel = 4;
const unpaddedBytesPerRow = WIDTH * bytesPerPixel;
const bytesPerRow = Math.ceil(unpaddedBytesPerRow / 256) * 256;
const readbackBuffer = device.createBuffer({ size: bytesPerRow * HEIGHT, usage: 0x01 | 0x08 });
{
  const enc = device.createCommandEncoder();
  enc.copyTextureToBuffer(
    { texture: renderTarget },
    { buffer: readbackBuffer, bytesPerRow, rowsPerImage: HEIGHT },
    { width: WIDTH, height: HEIGHT, depthOrArrayLayers: 1 },
  );
  device.queue.submit([enc.finish()]);
}
try {
  await readbackBuffer.mapAsync(0x01);
} catch (err) {
  console.error(`[smoke] FAIL - mapAsync rejected: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const mapped = readbackBuffer.getMappedRange();
const bytes = new Uint8Array(mapped.slice(0));
readbackBuffer.unmap();
readbackBuffer.destroy();

const readRgba = (px, py) => {
  const off = py * bytesPerRow + px * bytesPerPixel;
  return {
    r: (bytes[off + 2] ?? 0) / 255,
    g: (bytes[off + 1] ?? 0) / 255,
    b: (bytes[off + 0] ?? 0) / 255,
  };
};

const sites = [
  { name: 'center', x: Math.floor(WIDTH / 2), y: Math.floor(HEIGHT / 2) },
  { name: 'leftFox', x: Math.floor(WIDTH * 0.25), y: Math.floor(HEIGHT / 2) },
  { name: 'rightFox', x: Math.floor(WIDTH * 0.75), y: Math.floor(HEIGHT / 2) },
  { name: 'upperLeft', x: Math.floor(WIDTH * 0.3), y: Math.floor(HEIGHT * 0.3) },
  { name: 'upperRight', x: Math.floor(WIDTH * 0.7), y: Math.floor(HEIGHT * 0.3) },
  { name: 'cornerTL', x: Math.floor(WIDTH * 0.05), y: Math.floor(HEIGHT * 0.05) },
  { name: 'cornerBR', x: Math.floor(WIDTH * 0.95), y: Math.floor(HEIGHT * 0.95) },
];

const pixelSamples = {};
for (const s of sites) pixelSamples[s.name] = readRgba(s.x, s.y);
console.log(`[smoke] pixelSamples=${JSON.stringify(pixelSamples)}`);

// --- 6. Verdict (6 criteria + M4 AC-02 counter-proof) ---------------------------

const distance = (a, b) =>
  Math.sqrt((a.r - b[0]) ** 2 + (a.g - b[1]) ** 2 + (a.b - b[2]) ** 2);

const meshSites = ['center', 'leftFox', 'rightFox'];
let meshedRenderCount = 0;
const perSiteDistance = {};
for (const name of meshSites) {
  const site = pixelSamples[name];
  const dist = distance(site, [0.05, 0.05, 0.08]);
  perSiteDistance[name] = dist.toFixed(4);
  if (dist > SMOKE_PIXEL_THRESHOLD) meshedRenderCount++;
}
console.log(`[smoke] perSiteDistance=${JSON.stringify(perSiteDistance)}`);

let nanFound = false;
for (const s of sites) {
  const c = pixelSamples[s.name];
  if (Number.isNaN(c.r) || Number.isNaN(c.g) || Number.isNaN(c.b)) {
    nanFound = true;
    break;
  }
}

const failures = [];
if (M22_RECOVERY) failures.push(...m22RecoveryFailures.map((failure) => `(m22) ${failure}`));
if (backend !== 'webgpu') failures.push(`(a) backend=${backend} (expected webgpu)`);
if (framesObserved < SMOKE_MIN_FRAMES)
  failures.push(`(b) frames=${framesObserved} < ${SMOKE_MIN_FRAMES}`);
if (meshedRenderCount < 1)
  failures.push(
    `(c) zero meshed sites above threshold=${SMOKE_PIXEL_THRESHOLD} from clear color; perSiteDistance=${JSON.stringify(perSiteDistance)}`,
  );
if (nanFound)
  failures.push('(d) NaN pixel value detected in readback samples');
if (errors.length > 0) {
  const codes = errors.map((e) => e.code).join(', ');
  failures.push(`(e) Renderer.onError fired ${errors.length} times: [${codes}]`);
}

// feat-20260612-skin-palette-per-frame-upload M4 / m4-4: AC-01 dawn-node
// equivalent fallback. The browser smoke (smoke-browser.mjs) is the
// primary AC-01 gate; this probe catches a dawn-only regression in the
// shared Skin input upload chain.
const skinPaletteHitsDawn = skinPaletteWritesDawn.length;
const skinPaletteFullHashSetDawn = new Set(skinPaletteWritesDawn.map((w) => w.fullHash));
console.log(
  `[smoke] m4-4 skin-input writes=${skinPaletteHitsDawn} distinctFullHash=${skinPaletteFullHashSetDawn.size} sample=[${[...skinPaletteFullHashSetDawn].slice(0, 4).join(',')}]`,
);
if (skinPaletteHitsDawn < 3) {
  failures.push(
    `(f) m4-4 skin-input writeBuffer hit count=${skinPaletteHitsDawn} (need >=3); shared Skin input buffer never written or write hook never engaged`,
  );
}
if (skinPaletteFullHashSetDawn.size < 2 || dirtyHashes.size < 2) {
  failures.push(
    `(f) m4-4 skin-input payload distinctness=${skinPaletteFullHashSetDawn.size} (need >=2, completed animated frames ${dirtyHashes.size}); joint inputs frozen across frames -- joint publication or upstream GlobalTransform.world propagation failure`,
  );
}
if (stablePaletteWrites !== 0) {
  failures.push(
    `(f) AC-08 stable Skin input writeBuffer delta=${stablePaletteWrites} (expected 0); unchanged paused joints are re-uploading`,
  );
}
if (dirtyPaletteWrites < 1) {
  failures.push(
    `(f) AC-08 dirty Skin input writeBuffer per frame=${JSON.stringify(dirtyFrameWrites)} (need >=1 each); resumed joints did not publish a dirty range`,
  );
}

// bug-20260615 M4 AC-02 counter-proof (Skin input hash structural assertion).
// The parented-rig (pos y=1) joint input hashes must differ from the
// identity-parent hashes. This gate asserts: identity-parent mode hashes MUST
// NOT match the parented-mode reference. A match means the parent transform
// is NOT load-bearing (parent change has no effect on joints) -- AC-02 failed.
const PARENTED_PALETTE_REF = new Set(['c72b7794', 'bfe6ce5c', '7d92e658']);
if (FALSIFY === 'identity-parent') {
  const identitySet = skinPaletteFullHashSetDawn;
  const matchesParented = identitySet.size === PARENTED_PALETTE_REF.size &&
    [...identitySet].every((h) => PARENTED_PALETTE_REF.has(h));
  if (matchesParented) {
    failures.push(
      `(g) M4 AC-02 counter-proof FAILED: identity-parent palette hash set ${JSON.stringify([...identitySet].sort())} matches parented reference ${JSON.stringify([...PARENTED_PALETTE_REF].sort())}; parent transform is NOT load-bearing`,
    );
  } else {
    console.log(
      `[smoke] M4 AC-02 counter-proof GREEN: identity-parent palette set=${JSON.stringify([...identitySet].sort())} != parented ref=${JSON.stringify([...PARENTED_PALETTE_REF].sort())}`,
    );
  }
}

if (failures.length > 0) {
  console.error(`[smoke] FAIL - ${failures.length} criteria failed:`);
  for (const f of failures) console.error(`  ${f}`);
  console.error(
    `  rerun: SMOKE_DURATION_MS=${SMOKE_DURATION_MS * 2} pnpm --filter @forgeax/hello-skin smoke`,
  );
  await delay(0);
  device.destroy?.();
  process.exit(1);
}

console.log(
  `[smoke] PASS - 6 criteria GREEN: backend=webgpu, frames=${framesObserved}, meshed sites above threshold=${meshedRenderCount}/${meshSites.length}, NaN=0, RhiError count=0, Skin input writes=${skinPaletteHitsDawn} (${skinPaletteFullHashSetDawn.size} distinct), stableDelta=${stablePaletteWrites}, dirtyDelta=${dirtyPaletteWrites}`,
);

device.destroy?.();
delete globalThis.navigator.gpu;
process.exit(0);
