import {
  AmbientLight,
  BoxGeometry,
  Color,
  DirectionalLight,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PointLight,
  Scene,
  WebGPURenderer,
} from '@forgeax/engine/three';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { describe, expect, it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] as number;
}

function summarize(times: readonly number[]): {
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
} {
  const s = [...times].sort((a, b) => a - b);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    meanMs: Number(mean.toFixed(3)),
    p50Ms: Number(percentile(s, 0.5).toFixed(3)),
    p95Ms: Number(percentile(s, 0.95).toFixed(3)),
  };
}

function buildBenchScene(meshCount: number, instanceCount: number) {
  const scene = new Scene();
  scene.background = new Color(0x0b1018);
  const camera = new PerspectiveCamera(55, 16 / 9, 0.2, 250);
  camera.position.set(0, 16, 36);
  camera.lookAt(0, 0, 0);

  const sun = new DirectionalLight(0xfff4e0, 2.4);
  sun.position.set(18, 32, 20);
  sun.castShadow = true;
  scene.add(sun);
  scene.add(sun.target);
  scene.add(new AmbientLight(0x405570, 0.6));
  const pt = new PointLight(0xff8844, 5.0, 25);
  pt.position.set(-8, 5, 6);
  scene.add(pt);

  const geos = [
    new BoxGeometry(0.7, 0.7, 0.7),
    new BoxGeometry(0.5, 1.4, 0.5),
    new BoxGeometry(1.1, 0.4, 0.9),
  ];
  const mats = [
    new MeshStandardMaterial({ color: 0x4488cc, roughness: 0.45, metalness: 0.2 }),
    new MeshStandardMaterial({ color: 0xcc6644, roughness: 0.6, metalness: 0.1 }),
    new MeshStandardMaterial({ color: 0x55bb77, roughness: 0.35, metalness: 0.5 }),
    new MeshStandardMaterial({ color: 0xddbb55, roughness: 0.5, metalness: 0.7 }),
  ];

  const meshes: Mesh[] = [];
  const side = Math.ceil(Math.sqrt(meshCount));
  for (let i = 0; i < meshCount; i++) {
    const m = new Mesh(geos[i % geos.length], mats[i % mats.length]);
    m.position.set(((i % side) - side / 2) * 1.4, 0, (Math.floor(i / side) - side / 2) * 1.4);
    m.castShadow = i % 4 === 0;
    m.receiveShadow = true;
    scene.add(m);
    meshes.push(m);
  }

  const inst = new InstancedMesh(
    new BoxGeometry(0.35, 0.35, 0.35),
    new MeshStandardMaterial({ color: 0xffffff, roughness: 0.4 }),
    instanceCount,
  );
  const tmpMat = new Matrix4();
  const tmpCol = new Color();
  for (let i = 0; i < instanceCount; i++) {
    tmpMat.makeTranslation(
      ((i % 25) - 12.5) * 1.5,
      2.5 + (i % 5) * 0.4,
      (Math.floor(i / 25) - 10) * 1.5,
    );
    inst.setMatrixAt(i, tmpMat);
    tmpCol.setHSL((i % 32) / 32, 0.75, 0.55);
    inst.setColorAt(i, tmpCol);
  }
  inst.instanceMatrix.needsUpdate = true;
  if (inst.instanceColor !== null) inst.instanceColor.needsUpdate = true;
  scene.add(inst);

  return { scene, camera, meshes, inst, tmpMat };
}

async function runModeBenchmark(
  label: string,
  create: () => Promise<{ readonly renderer: WebGPURenderer; readonly cleanup?: () => void }>,
) {
  const { scene, camera, meshes, inst, tmpMat } = buildBenchScene(600, 400);
  const tInit0 = performance.now();
  const { renderer, cleanup } = await create();
  try {
    await renderer.init();
    renderer.setSize(320, 180, false);
    renderer.shadowMap.enabled = true;
    const initMs = Number((performance.now() - tInit0).toFixed(2));

    const tCold0 = performance.now();
    renderer.render(scene, camera);
    await renderer.waitForGPU();
    const coldMs = Number((performance.now() - tCold0).toFixed(2));

    for (let w = 0; w < 4; w++) {
      camera.position.x = Math.sin(w * 0.1) * 4;
      camera.lookAt(0, 0, 0);
      renderer.render(scene, camera);
      await renderer.waitForGPU();
    }

    const partialCpu: number[] = [];
    const partialDone: number[] = [];
    for (let f = 0; f < 30; f++) {
      const base = (f * 30) % meshes.length;
      for (let k = 0; k < 30; k++) {
        const m = meshes[(base + k) % meshes.length] as Mesh;
        m.position.y = Math.sin(f * 0.15 + k) * 1.5;
        m.rotation.y += 0.04;
      }
      const iBase = (f * 20) % inst.count;
      for (let k = 0; k < 20; k++) {
        const idx = (iBase + k) % inst.count;
        tmpMat.makeTranslation(
          ((idx % 25) - 12.5) * 1.5,
          2.5 + Math.sin(f * 0.2 + k),
          (Math.floor(idx / 25) - 10) * 1.5,
        );
        inst.setMatrixAt(idx, tmpMat);
      }
      inst.instanceMatrix.needsUpdate = true;
      camera.position.x = Math.sin(f * 0.05) * 6;
      camera.lookAt(0, 0, 0);

      const t0 = performance.now();
      renderer.render(scene, camera);
      const tCpu = performance.now() - t0;
      await renderer.waitForGPU();
      partialCpu.push(tCpu);
      partialDone.push(performance.now() - t0);
    }

    const denseCpu: number[] = [];
    const denseDone: number[] = [];
    for (let f = 0; f < 20; f++) {
      for (let k = 0; k < 300; k++) {
        const m = meshes[(f + k) % meshes.length] as Mesh;
        m.position.y = Math.cos(f * 0.12 + k * 0.03) * 1.8;
        m.rotation.x += 0.03;
      }
      for (let i = 0; i < inst.count; i++) {
        tmpMat.makeTranslation(
          ((i % 25) - 12.5) * 1.5,
          2.5 + Math.sin(f * 0.15 + i * 0.1),
          (Math.floor(i / 25) - 10) * 1.5,
        );
        inst.setMatrixAt(i, tmpMat);
      }
      inst.instanceMatrix.needsUpdate = true;

      const t0 = performance.now();
      renderer.render(scene, camera);
      const tCpu = performance.now() - t0;
      await renderer.waitForGPU();
      denseCpu.push(tCpu);
      denseDone.push(performance.now() - t0);
    }

    return {
      label,
      initMs,
      coldMs,
      partial5pct: { cpu: summarize(partialCpu), completed: summarize(partialDone) },
      dense50pct: { cpu: summarize(denseCpu), completed: summarize(denseDone) },
    };
  } finally {
    await renderer.dispose();
    cleanup?.();
  }
}

function sampleRgba(
  bytes: Uint8Array,
  width: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [bytes[idx] ?? 0, bytes[idx + 1] ?? 0, bytes[idx + 2] ?? 0, bytes[idx + 3] ?? 0];
}

describe('Three.js Direct-to-RenderKernel mode (Dawn WebGPU)', () => {
  it('renders PBR + Unlit + InstancedMesh directly on Dawn WebGPU via WasmRenderKernel with zero ECS', {
    timeout: 60000,
  }, async () => {
    const renderer = new WebGPURenderer({
      forgeax: {
        mode: 'direct-kernel',
        headless: true,
        shadowMapSize: 512,
      },
    });
    try {
      await renderer.init();
      renderer.setSize(96, 96, false);
      renderer.shadowMap.enabled = true;
      renderer.setClearColor(0x080a10, 1);

      const scene = new Scene();
      const camera = new PerspectiveCamera(50, 1, 0.1, 100);
      camera.position.set(0, 1.2, 5.0);
      camera.lookAt(0, 0, 0);

      const sun = new DirectionalLight(0xffffff, 2.5);
      sun.position.set(2.5, 5, 4);
      sun.castShadow = true;
      scene.add(sun);
      scene.add(sun.target);
      scene.add(new AmbientLight(0x404060, 0.5));

      const pbrMesh = new Mesh(
        new BoxGeometry(1.3, 1.3, 1.3),
        new MeshStandardMaterial({ color: 0x33aaff, roughness: 0.35 }),
      );
      pbrMesh.position.set(-1.2, 0, 0);
      pbrMesh.castShadow = true;
      scene.add(pbrMesh);

      const inst = new InstancedMesh(
        new BoxGeometry(0.9, 0.9, 0.9),
        new MeshBasicMaterial({ color: 0xffffff }),
        2,
      );
      const m = new Matrix4();
      m.makeTranslation(1.2, 0.4, 0);
      inst.setMatrixAt(0, m);
      inst.setColorAt(0, new Color(0xff3322));
      m.makeTranslation(1.2, -0.7, 0);
      inst.setMatrixAt(1, m);
      inst.setColorAt(1, new Color(0x22ee44));
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor !== null) inst.instanceColor.needsUpdate = true;
      scene.add(inst);

      const rb = await renderer.renderAndReadbackDirect(scene, camera);
      expect(rb.width).toBe(96);
      expect(rb.height).toBe(96);

      const pbrPx = sampleRgba(rb.pixels, 96, 28, 48);
      const redInstPx = sampleRgba(rb.pixels, 96, 68, 42);
      const bgPx = sampleRgba(rb.pixels, 96, 4, 4);

      expect(pbrPx[2]).toBeGreaterThan(bgPx[2] + 60);
      expect(redInstPx[0]).toBeGreaterThan(redInstPx[1] + 50);

      const info = renderer.inspectDirectKernel();
      expect(info.mode).toBe('direct-kernel');
      expect(info.supportsScene4Bgl).toBe(true);
      expect(info.lastSync?.objectCount).toBe(3);
    } finally {
      await renderer.dispose();
    }
  });

  it('beats ecs-interop CPU frame time on rotating partial edits and dense motion (600 meshes + 400 instances)', {
    timeout: 120000,
  }, async () => {
    const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());
    const ecsResult = await runModeBenchmark('ecs-interop (Dawn WebGPU)', async () => {
      const surface = offscreenCanvas(320, 180);
      const renderer = new WebGPURenderer({
        canvas: surface.canvas as unknown as OffscreenCanvas,
        forgeax: {
          mode: 'ecs-interop',
          bundler: { shaderManifestUrl: manifestUrl },
        },
      });
      return { renderer, cleanup: () => surface.destroy() };
    });

    const directDawnResult = await runModeBenchmark(
      'direct-kernel (Dawn WebGPU / WasmRenderKernel)',
      async () => ({
        renderer: new WebGPURenderer({
          forgeax: { mode: 'direct-kernel', headless: true, shadowMapSize: 512 },
        }),
      }),
    );

    const results = [ecsResult, directDawnResult];
    if (isNativeRenderKernelAvailable()) {
      const directNativeResult = await runModeBenchmark(
        'direct-kernel (Native Metal/DX12 / NativeRenderKernel)',
        async () => {
          const kernel = createNativeRenderKernel().unwrap();
          return {
            renderer: new WebGPURenderer({
              forgeax: { mode: 'direct-kernel', kernel, headless: true, shadowMapSize: 512 },
            }),
            cleanup: () => kernel.dispose(),
          };
        },
      );
      results.push(directNativeResult);
    }

    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(directDawnResult.partial5pct.cpu.p50Ms).toBeLessThan(ecsResult.partial5pct.cpu.p50Ms);
    expect(directDawnResult.dense50pct.cpu.p50Ms).toBeLessThan(ecsResult.dense50pct.cpu.p50Ms);
  });
});
