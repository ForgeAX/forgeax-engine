import * as OriginalCore from 'three/src/Three.Core.js';
import OriginalRenderer from 'three/src/renderers/webgpu/WebGPURenderer.js';
import * as Native from '@forgeax/engine-three';
import { CAPTURE_POSE, readCoverage } from './coverage.mjs';

// Build the workload into `scene`: one row per object plus the variety-selected lights.
function buildWorkload(THREE, scene, objects, side, materialKind, variety) {
  const { geometries = 1, materials = 1, pointLights = 0, shadows = false, churn = 0 } = variety;
  // Every class keeps green above red so the coverage mask below still isolates foreground.
  const materialList = Array.from({ length: materials }, (_, m) => {
    const red = (0x49 + ((m * 7) % 48)) << 16;
    return materialKind === 'physical'
      ? new THREE.MeshPhysicalMaterial({
          color: red | 0xbf70,
          roughness: 0.5 + 0.4 * ((m * 13) % 17) / 17,
          clearcoat: 0.4,
        })
      : new THREE.MeshBasicMaterial({ color: red | 0xc983 });
  });
  const geometryList = Array.from({ length: geometries }, () => new THREE.BoxGeometry(0.6, 0.6, 0.6));
  if (materialKind === 'physical') {
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(1, 2, 5);
    if (shadows) {
      sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024);
      const extent = side * 0.6;
      Object.assign(sun.shadow.camera, { left: -extent, right: extent, top: extent, bottom: -extent, near: 0.1, far: side * 4 });
      sun.position.set(side * 0.2, side * 0.4, side);
    }
    scene.add(sun, new THREE.AmbientLight(0xffffff, 0.4));
    for (let l = 0; l < pointLights; l++) {
      const point = new THREE.PointLight(0xffffff, 0.5, side * 0.35);
      point.position.set(
        (((l * 37) % 101) / 100 - 0.5) * side,
        (((l * 53) % 103) / 102 - 0.5) * side,
        1.5,
      );
      scene.add(point);
    }
  }
  const rows = [];
  for (let i = 0; i < objects; i++) {
    const mesh = new THREE.Mesh(
      geometryList[(i * 7) % geometries],
      materialList[(i * 11) % materials],
    );
    mesh.castShadow = mesh.receiveShadow = shadows;
    mesh.position.set((i % side) - (side - 1) / 2, Math.floor(i / side) - (side - 1) / 2, 0);
    scene.add(mesh);
    rows.push(mesh);
  }
  return {
    rows,
    geometryList,
    materialList,
    variety: { geometries, materials, pointLights, shadows, churn },
  };
}

// Churn: each frame adds the previously removed window of objects back and removes the next.
function createChurn(scene, rows, count) {
  const gone = [];
  const restore = () => {
    for (const mesh of gone) scene.add(mesh);
    gone.length = 0;
  };
  const step = (frame) => {
    if (count === 0) return;
    restore();
    for (let j = 0; j < count; j++) {
      const mesh = rows[(frame * 29 + j) % rows.length];
      scene.remove(mesh);
      gone.push(mesh);
    }
  };
  return { step, restore };
}

// Three reports `drawCalls`; the ForgeaX facade reports `calls`.
function readDrawCalls(renderer) {
  const render = renderer.info?.render;
  return render?.drawCalls ?? render?.calls;
}

// `variety` widens the workload beyond one shared mesh and material: distinct geometry and
// material instances defeat automatic instancing, and punctual lights and a shadowed sun add
// per-view work. `churn` removes a rotating window of objects from the scene each frame and adds
// the previous window back. Its defaults reproduce the original homogeneous workload exactly.
export async function runComparison(
  lane,
  changed,
  objects,
  frames,
  materialKind = 'basic',
  variety = {},
) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 384;
  document.body.replaceChildren(canvas);
  const options = { canvas, antialias: false, alpha: true };
  const coldStart = performance.now();
  const renderer =
    lane === 'forgeax' ? new Native.WebGPURenderer(options) : new OriginalRenderer(options);
  const THREE = lane === 'three' ? OriginalCore : Native;
  const scene = new THREE.Scene();
  const side = Math.ceil(Math.sqrt(objects));
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, side * 10);
  camera.position.z = (0.55 * side) / Math.tan((25 * Math.PI) / 180);
  scene.background = new THREE.Color(0x202020);
  const workload = buildWorkload(THREE, scene, objects, side, materialKind, variety);
  const { rows, geometryList, materialList } = workload;
  await renderer.init();
  const initMs = performance.now() - coldStart;
  let maxColdSubmitMs = 0;
  if (lane === 'three' && !renderer.backend.isWebGPUBackend)
    throw Error('Reference requires native WebGPU');
  renderer.setPixelRatio(1);
  renderer.setSize(384, 384, false);
  renderer.shadowMap.enabled = workload.variety.shadows;
  const submit = [],
    complete = [],
    intervals = [];
  let previousReady;
  let completed = 0,
    attempts = 0,
    firstReadyMs;
  const warmup = 24;
  const churn = createChurn(scene, rows, workload.variety.churn);
  const deadline = performance.now() + 120000;
  try {
    while (completed < warmup + frames) {
      if (performance.now() > deadline)
        throw Error('Renderer failed to complete requested workload');
      churn.step(completed);
      for (let j = 0; j < changed; j++)
        rows[(completed * 17 + j) % objects].rotation.y = 0.03 * (1 + completed);
      const start = performance.now();
      renderer.render(scene, camera);
      const submitted = performance.now();
      if (completed === 0) maxColdSubmitMs = Math.max(maxColdSubmitMs, submitted - start);
      await (lane === 'three'
        ? renderer.backend.device.queue.onSubmittedWorkDone()
        : renderer.waitForGPU());
      const end = performance.now();
      attempts++;
      if (lane === 'forgeax') {
        const receipt = Native.readThreeFrame(renderer)?.receipt;
        if (!receipt) throw Error('Missing submission receipt');
        const settled = await receipt.completed;
        if (!settled.ok) throw settled.error;
        if (receipt.presentation !== 'ready') {
          await receipt.preparationCompleted;
          continue;
        }
      }
      const ready = performance.now();
      if (firstReadyMs === undefined) firstReadyMs = ready - coldStart;
      if (completed >= warmup) {
        submit.push(submitted - start);
        complete.push(end - start);
        intervals.push(ready - previousReady);
      }
      previousReady = ready;
      completed++;
      if (completed === warmup && globalThis.beginRendererProfile) {
        await globalThis.beginRendererProfile();
        performance.mark('renderer-benchmark-start');
        previousReady = performance.now();
      }
    }
    if (globalThis.endRendererProfile) {
      performance.mark('renderer-benchmark-end');
      await globalThis.endRendererProfile();
    }
    // Capture every lane in the same pose, in the same animation task as its draw.
    churn.restore();
    for (const row of rows) row.rotation.y = CAPTURE_POSE;
    renderer.render(scene, camera);
    const coverage = readCoverage(canvas, objects);
    // Requested by the driver for a tape run; the reference lane has no recorder.
    const tape =
      lane === 'forgeax' && globalThis.forgeaxRenderTape
        ? (await renderer.captureFrame(scene, camera)).tape.bytes.toBase64()
        : undefined;
    return {
      lane,
      changed,
      objects,
      warmup,
      completed,
      attempts,
      firstReadyMs,
      ...coverage,
      tape,
      materialKind,
      variety: workload.variety,
      drawCalls: readDrawCalls(renderer),
      initMs,
      maxColdSubmitMs,
      threeRevision: OriginalCore.REVISION,
      submit,
      complete,
      intervals,
    };
  } finally {
    for (const geometry of geometryList) geometry.dispose();
    for (const material of materialList) material.dispose();
    await renderer.dispose();
  }
}
