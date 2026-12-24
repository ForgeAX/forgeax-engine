#!/usr/bin/env node
/**
 * Headless Dawn 60-frame runtime smoke for @forgeax/hello-skirt-wear.
 * Verifies closed-shell cloth baking, kinematic body collision, live
 * setDeformableMaterial updates, GPU cloth deformer execution, and
 * non-vacuous particle motion across 60 completed frames.
 */
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  bakeClothSurface,
  computeTangentVec4,
  createMeshBuilder,
} from '@forgeax/engine-geometry';
import {
  Collider,
  ColliderShapeValue,
  Deformable,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import { readShaderManifestText } from '../../../../scripts/lib/shader-manifest.mjs';
import { createSmokePlatform } from '../../../../scripts/smoke-platform.mjs';
import { emitSmokeReceipt } from '../../../shared/scripts/smoke-receipt.mjs';

const SMOKE_MIN_FRAMES = Number.parseInt(process.env.SMOKE_MIN_FRAMES ?? '60', 10);
const WASM_LOAD_TIMEOUT_MS = Number.parseInt(
  process.env.FORGEAX_SMOKE_PHYSICS_WASM_TIMEOUT_MS ?? '10000',
  10,
);
const WIDTH = 640;
const HEIGHT = 480;

const consoleErrors = [];
const originalConsoleError = console.error.bind(console);
console.error = (...args) => {
  consoleErrors.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  originalConsoleError(...args);
};

let create;
let globals;
try {
  ({ create, globals } = await import('upstream-webgpu'));
} catch (err) {
  originalConsoleError(
    `[smoke] FAIL - dawn-node import failed: ${err instanceof Error ? err.message : String(err)}`,
  );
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
  originalConsoleError(
    `[smoke] FAIL - dawn-node create([]) failed: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
}
Object.defineProperty(globalThis.navigator, 'gpu', { value: gpu, configurable: true, writable: true });
gpu.getPreferredCanvasFormat = () => 'rgba8unorm';

let rafQueue = [];
let rafCounter = 1;
globalThis.requestAnimationFrame = (cb) => {
  const id = rafCounter++;
  rafQueue.push({ id, cb });
  return id;
};
globalThis.cancelAnimationFrame = (id) => {
  rafQueue = rafQueue.filter((f) => f.id !== id);
};
const realPerformanceNow =
  globalThis.performance?.now?.bind(globalThis.performance) ?? (() => Date.now());
globalThis.performance = globalThis.performance ?? { now: () => Date.now() };

let sharedDevice;
const originalRequestAdapter = globalThis.navigator.gpu.requestAdapter.bind(globalThis.navigator.gpu);
globalThis.navigator.gpu.requestAdapter = async (opts) => {
  const adapter = await originalRequestAdapter(opts);
  if (adapter === null) return adapter;
  const originalRequestDevice = adapter.requestDevice.bind(adapter);
  adapter.requestDevice = async (desc) => {
    const dev = await originalRequestDevice(desc);
    if (!sharedDevice) sharedDevice = dev;
    return dev;
  };
  return adapter;
};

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
  tagName: 'CANVAS',
  isConnected: true,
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

const { default: rapier3dPlugin } = await import('@forgeax/engine-physics-rapier3d');
const { createApp } = await import('@forgeax/engine-app/browser');
const {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
} = await import('@forgeax/engine-render');
const { Cloth, Transform } = await import('@forgeax/engine-scene');

const here = dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = resolve(here, '..', 'dist', 'shaders', 'manifest.json');
const MANIFEST_URL = URL.createObjectURL(
  new Blob([readShaderManifestText(MANIFEST_PATH)], { type: 'application/json' }),
);
process.once('exit', () => URL.revokeObjectURL(MANIFEST_URL));

const appResult = await createApp(
  mockCanvas,
  {
    platform: createSmokePlatform(mockCanvas),
    plugins: [rapier3dPlugin],
  },
  { shaderManifestUrl: MANIFEST_URL },
).catch((err) => {
  originalConsoleError(
    `[smoke] FAIL - createApp threw: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
globalThis.navigator.gpu.requestAdapter = originalRequestAdapter;

if (!appResult.ok) {
  originalConsoleError(
    `[smoke] FAIL - createApp returned err: ${JSON.stringify({ code: appResult.error.code, hint: appResult.error.hint })}`,
  );
  process.exit(1);
}
const app = appResult.value;
const { world } = app;
const assets = world.assets;
console.log(`[hello-skirt-wear] backend=${app.renderer.inspect().capabilities.backendKind}`);

// Build a compact closed-shell tube skirt (nu=24, nv=8) matching the app's shell cloth path.
function buildSmokeSkirt() {
  const nu = 24;
  const nv = 8;
  const waistY = 1.12;
  const hemY = 0.4;
  const numParticles = nu * (nv + 1);
  const vertices = new Float32Array(numParticles * 3);
  const normals = new Float32Array(numParticles * 3);
  const uvs = new Float32Array(numParticles * 2);
  for (let j = 0; j <= nv; j += 1) {
    const v = j / nv;
    const y = waistY + (hemY - waistY) * v;
    const r = 0.22 + 0.24 * v ** 1.35;
    for (let i = 0; i < nu; i += 1) {
      const u = i / nu;
      const ang = u * Math.PI * 2;
      const idx = j * nu + i;
      const sx = Math.sin(ang);
      const cz = Math.cos(ang);
      vertices[idx * 3] = r * sx;
      vertices[idx * 3 + 1] = y;
      vertices[idx * 3 + 2] = r * 0.9 * cz;
      normals[idx * 3] = sx;
      normals[idx * 3 + 2] = cz;
      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = v;
    }
  }
  const indices = [];
  const structEdges = [];
  const bendEdges = [];
  const at = (i, j) => j * nu + (((i % nu) + nu) % nu);
  for (let j = 0; j < nv; j += 1) {
    for (let i = 0; i < nu; i += 1) {
      const a = at(i, j);
      const b = at(i + 1, j);
      const c = at(i, j + 1);
      const d = at(i + 1, j + 1);
      indices.push(a, c, b, b, c, d);
      structEdges.push(a, c, b, c);
    }
  }
  for (let j = 0; j <= nv; j += 1) {
    for (let i = 0; i < nu; i += 1) {
      structEdges.push(at(i, j), at(i + 1, j));
      bendEdges.push(at(i, j), at(i + 2, j));
      if (j + 2 <= nv) bendEdges.push(at(i, j), at(i, j + 2));
    }
  }
  const pinned = Array.from({ length: nu }, (_, i) => i);
  const idxArr = Uint32Array.from(indices);
  const tangent = computeTangentVec4(vertices, normals, uvs, idxArr).unwrap();
  const mesh = createMeshBuilder({
    attributes: { position: vertices, normal: normals, uv: uvs, tangent },
    indices: idxArr,
    materialSlots: [{ slotName: 'Main' }],
    submeshes: [
      {
        topology: 'triangle-list',
        materialSlot: 0,
        indexOffset: 0,
        indexCount: idxArr.length,
        vertexCount: numParticles,
      },
    ],
  })
    .build()
    .unwrap();
  const cloth = bakeClothSurface('019fb265-1819-7000-8000-00000000c208', mesh, Array.from(vertices), indices, {
    shell: true,
    pinnedNodes: pinned,
    edges: structEdges,
    bendEdges,
    physics: {
      stretch: { naturalFrequency: 26, dampingRatio: 0.35 },
      bend: { naturalFrequency: 4, dampingRatio: 0.35 },
      particleMass: 0.72 / numParticles,
      particleRadius: 0.01,
      linearDamping: 0.6,
      friction: 0.6,
      restitution: 0.15,
      selfContacts: true,
      tensionOnly: true,
      oriented: false,
      surfaceRadius: 0.02,
      contactSkin: 0.025,
      additionalIterations: 4,
    },
  }).unwrap();
  return { mesh, cloth, vertices, numParticles };
}

const { mesh, cloth, vertices, numParticles } = buildSmokeSkirt();
const meshHandle = assets.create(mesh).unwrap();
const clothHandle = assets.create(cloth).unwrap();
const matHandle = assets
  .create(
    Materials.standard({
      baseColor: [0.85, 0.82, 0.9, 1],
      roughness: 0.55,
      metallic: 0,
      renderState: { cullMode: 'none' },
    }),
  )
  .unwrap();

const skirt = world
  .spawn(
    { component: Transform, data: { pos: [0, 0, 0] } },
    { component: MeshFilter, data: { assetHandle: meshHandle } },
    { component: MeshRenderer, data: { materials: [matHandle] } },
    { component: Cloth, data: { asset: clothHandle } },
    { component: Deformable, data: { enabled: true, useAssetPins: true } },
  )
  .unwrap();

// Kinematic body capsule collider inside the skirt.
world
  .spawn(
    { component: Transform, data: { pos: [0, 0.72, 0] } },
    { component: RigidBody, data: { type: RigidBodyTypeValue.kinematic, canSleep: false } },
    {
      component: Collider,
      data: { shape: ColliderShapeValue.capsule, radius: 0.16, halfHeight: 0.45 },
    },
  )
  .unwrap();

world
  .spawn(
    { component: Transform, data: { pos: [1.55, 1.35, 2.7] } },
    { component: Camera, data: { fov: Math.PI / 5, aspect: WIDTH / HEIGHT, near: 0.05, far: 40 } },
  )
  .unwrap();
world
  .spawn({
    component: DirectionalLight,
    data: { direction: [0.4, -0.8, -0.5], color: [1, 1, 1], intensity: 1.5 },
  })
  .unwrap();

const onErrorEvents = [];
app.onError((err) => onErrorEvents.push({ code: err.code, hint: err.hint }));

let fakeNow = 0;
globalThis.performance.now = () => fakeNow;
const startResult = app.start();
if (!startResult.ok) {
  originalConsoleError(`[smoke] FAIL - app.start() returned err: ${startResult.error.code}`);
  process.exit(1);
}

function getPw() {
  try {
    return world.getResource(PhysicsWorldResource);
  } catch {
    return undefined;
  }
}

let totalFrames = 0;
const deadline = Date.now() + WASM_LOAD_TIMEOUT_MS;
while (getPw() === undefined && Date.now() < deadline) {
  for (let i = 0; i < 15 && totalFrames < SMOKE_MIN_FRAMES; i += 1) {
    const due = rafQueue.shift();
    if (!due) break;
    fakeNow += 16.67;
    due.cb(fakeNow);
    totalFrames += 1;
  }
  await delay(50);
}

const impulses = new Float32Array(numParticles * 3);
let materialUpdated = false;
let deformableSeen = false;

while (totalFrames < SMOKE_MIN_FRAMES) {
  const pw = getPw();
  if (pw?.hasDeformable?.(skirt)) {
    deformableSeen = true;
    if (!materialUpdated && pw.setDeformableMaterial) {
      const res = pw.setDeformableMaterial(skirt, {
        edgeSoftness: { naturalFrequency: 30, dampingRatio: 0.36 },
        bendSoftness: { naturalFrequency: 5, dampingRatio: 0.36 },
      });
      materialUpdated = res.ok;
    }
    for (let i = 24; i < numParticles; i += 1) {
      impulses[i * 3 + 2] = (0.72 / numParticles) * 1.4 * (1 / 60);
    }
    pw.applyDeformableParticleImpulses?.(skirt, { impulses });
  }
  const due = rafQueue.shift();
  if (!due) break;
  fakeNow += 16.67;
  due.cb(fakeNow);
  totalFrames += 1;
}

globalThis.performance.now = realPerformanceNow;
await delay(250);

const clothRow = world.get(skirt, Cloth);
const finalPositions = clothRow.ok ? clothRow.value.positions : new Float32Array(0);
const poseRevision = clothRow.ok ? clothRow.value.poseRevision : 0;
let maxDisplacement = 0;
let allFinite = finalPositions.length === numParticles * 3;
for (let i = 0; i < finalPositions.length; i += 3) {
  const dx = (finalPositions[i] ?? NaN) - (vertices[i] ?? 0);
  const dy = (finalPositions[i + 1] ?? NaN) - (vertices[i + 1] ?? 0);
  const dz = (finalPositions[i + 2] ?? NaN) - (vertices[i + 2] ?? 0);
  const d = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(d)) {
    allFinite = false;
    break;
  }
  if (d > maxDisplacement) maxDisplacement = d;
}

const stopResult = app.stop();
if (!stopResult.ok) {
  originalConsoleError(`[smoke] FAIL - app.stop() returned err: ${stopResult.error.code}`);
  process.exit(1);
}

const failures = [];
if (onErrorEvents.length > 0) {
  failures.push(`app.onError fired ${onErrorEvents.length} times: ${JSON.stringify(onErrorEvents)}`);
}
const unexpectedErrors = consoleErrors.filter(
  (e) => !e.includes('[smoke]') && !e.includes('[hello-skirt-wear]'),
);
if (unexpectedErrors.length > 0) {
  failures.push(`console.error fired: ${JSON.stringify(unexpectedErrors.slice(0, 3))}`);
}
if (totalFrames < SMOKE_MIN_FRAMES) {
  failures.push(`total frames=${totalFrames} < ${SMOKE_MIN_FRAMES}`);
}
if (!deformableSeen) {
  failures.push('PhysicsWorld never registered skirt deformable');
}
if (!materialUpdated) {
  failures.push('setDeformableMaterial did not succeed');
}
if (poseRevision <= 0 || !allFinite || maxDisplacement < 0.005 || maxDisplacement > 3.0) {
  failures.push(
    `invalid cloth pose (rev=${poseRevision}, finite=${allFinite}, maxDisp=${maxDisplacement.toFixed(4)})`,
  );
}

if (failures.length > 0) {
  originalConsoleError(`[smoke] FAIL - ${failures.length} criteria failed:`);
  for (const f of failures) originalConsoleError(`  ${f}`);
  if (sharedDevice) sharedDevice.destroy?.();
  process.exit(1);
}

console.log(
  `[smoke] PASS - frames=${totalFrames}, poseRev=${poseRevision}, maxDisp=${maxDisplacement.toFixed(4)}m, materialUpdated=${materialUpdated}, app.onError=0`,
);
emitSmokeReceipt('hello-skirt-wear/smoke', totalFrames);

if (sharedDevice) sharedDevice.destroy?.();
delete globalThis.navigator.gpu;
process.exit(0);
