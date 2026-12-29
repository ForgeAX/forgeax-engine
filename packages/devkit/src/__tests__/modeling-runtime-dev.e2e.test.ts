// @perf-budget-skip: intentional real Chromium + Vite consumer runtime WebGPU composable modeling gate (Gate C).
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { BrowserFrameCompleted } from '@forgeax/engine-app';
import { parseImage } from '@forgeax/engine-image/parse-image';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import type { Browser, Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { describe, expect, it } from 'vitest';
import { launchChromiumBrowser } from '../chromium-sandbox.js';
import { createViteConfig } from '../host.js';
import { materializeViteDevPort } from '../loopback.js';
import { readProjectFacts } from '../project.js';

const namespace = '01900000-0000-7000-8000-000000000149';
const parsedNamespace = PackageId.parse(namespace);
if (!parsedNamespace.ok) throw parsedNamespace.error;
const rootGuid = AssetGuid.format(AssetGuid.derive(parsedNamespace.value, 'plugin/scene'));

interface ModelingProbeState {
  done: boolean;
  phase: 'init' | 'frame1' | 'frame2' | 'error';
  error?: string;
  version: number;
  holeCount: number;
  triangles: number;
  watertight: boolean;
  grounded: boolean;
  minY: number;
  liveCoreAfterScope: number;
  fullTierHintCode?: string;
  fullTierHintText?: string;
  oldAssetReleased: boolean;
}

interface InspectionGlobal {
  __forgeaxGameInspection?: {
    read(id: string): unknown;
    renderer?(): { execution?: unknown };
  };
}

function browserExecutable(): string | undefined {
  const candidates = [
    process.env.FORGEAX_BROWSER_EXECUTABLE,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return candidates.find(
    (candidate): candidate is string => candidate !== undefined && existsSync(candidate),
  );
}

function decodePng(bytes: Uint8Array): { width: number; height: number; bytes: Uint8Array } {
  const decoded = parseImage(bytes, 'image/png');
  if (!decoded.ok) throw new Error(`PNG decode failed: ${decoded.error.message}`);
  return decoded.value;
}

function countNonBackgroundPixels(
  img: { width: number; height: number; bytes: Uint8Array },
  bg: readonly [number, number, number],
  threshold = 24,
): number {
  let count = 0;
  for (let i = 0; i < img.bytes.length; i += 4) {
    const dr = Math.abs((img.bytes[i] ?? 0) - bg[0]);
    const dg = Math.abs((img.bytes[i + 1] ?? 0) - bg[1]);
    const db = Math.abs((img.bytes[i + 2] ?? 0) - bg[2]);
    if (dr + dg + db > threshold) count += 1;
  }
  return count;
}

function countDiffPixels(
  a: { width: number; height: number; bytes: Uint8Array },
  b: { width: number; height: number; bytes: Uint8Array },
  threshold = 24,
): number {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`PNG dimension mismatch: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  }
  let diff = 0;
  for (let i = 0; i < a.bytes.length; i += 4) {
    const dr = Math.abs((a.bytes[i] ?? 0) - (b.bytes[i] ?? 0));
    const dg = Math.abs((a.bytes[i + 1] ?? 0) - (b.bytes[i + 1] ?? 0));
    const db = Math.abs((a.bytes[i + 2] ?? 0) - (b.bytes[i + 2] ?? 0));
    if (dr + dg + db > threshold) diff += 1;
  }
  return diff;
}

function chromiumLaunchArgs(): string[] {
  if (process.platform === 'darwin') {
    return ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'];
  }
  return [
    '--enable-unsafe-webgpu',
    '--enable-features=Vulkan,UseSkiaRenderer,SharedArrayBuffer',
    '--use-vulkan=swiftshader',
    '--use-angle=swiftshader',
    '--ignore-gpu-blocklist',
    '--disable-gpu-driver-bug-workarounds',
    '--disable-dawn-features=disallow_unsafe_apis,tiered_adapter_limits',
  ];
}

const SCENE_PLUGIN_SOURCE = `import type {} from '@forgeax/engine/app';
import type {} from '@forgeax/engine/assets-runtime';
import { Update, defineSystem } from '@forgeax/engine/ecs';
import { quat } from '@forgeax/engine/math';
import { INPUT_SNAPSHOT_RESOURCE_KEY } from '@forgeax/engine/input';
import { loadModeling, modelingScope } from '@forgeax/engine/modeling';
import { model } from '@forgeax/engine/modeling/edit';
import { Camera, DirectionalLight, Materials, MeshFilter, MeshRenderer, Skylight } from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

const WASM_STATE_KEY = Symbol.for('@forgeax/modeling-kernel.wasmState');

function liveSolidHandles() {
  const state = globalThis[WASM_STATE_KEY];
  if (!state) return 0;
  let live = 0;
  if (state.solidCachedExports && typeof state.solidCachedExports.mk_solid_live_count === 'function') {
    live += state.solidCachedExports.mk_solid_live_count();
  }
  const c = state.cachedExports;
  if (c && typeof c.mk_live_meshes === 'function') {
    live += c.mk_live_meshes() + c.mk_live_builders() + c.mk_live_images() + c.mk_live_surfaces();
    if (typeof c.mk_live_correspondences === 'function') live += c.mk_live_correspondences();
  }
  return live;
}

function buildBracket(params) {
  return modelingScope((m) => {
    const thickness = params.thickness;
    const base = m.extrude(m.rect(params.width, params.depth), thickness, {
      rot: [-90, 0, 0],
      at: [0, 0, 0],
    });
    const rib = m.box([params.width, params.ribHeight, thickness], {
      at: [0, thickness + params.ribHeight * 0.5, -params.depth * 0.5 + thickness * 0.5],
    });
    const holes = [];
    const cols = params.holeCount / 2;
    for (let i = 0; i < params.holeCount; i += 1) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const x = -params.width * 0.36 + (params.width * 0.72 * col) / Math.max(1, cols - 1);
      const z = row === 0 ? -params.depth * 0.12 : params.depth * 0.28;
      holes.push([x, thickness * 0.5, z]);
    }
    const cutters = m.cylinder(0.05, 0.5, { segments: 16, at: holes });
    const solid = base
      .add(rib)
      .bevel('top', { width: params.bevelWidth, segments: 2 })
      .cut(cutters)
      .unwrapUvs({ mode: 'auto', resolution: 512, paddingPx: 2 });
    const inspected = m.inspect(solid);
    if (!inspected.ok) throw inspected.error;
    const grounded = m.grounded(solid, 0, 0.005);
    if (!grounded.ok) throw grounded.error;
    const meshRes = solid.toMeshAsset({ key: 'bracket', normals: 'weighted', sharpAngleDeg: 35 });
    if (!meshRes.ok) throw meshRes.error;
    return {
      mesh: meshRes.value,
      triangles: inspected.value.triangles,
      watertight: inspected.value.watertight,
      grounded: grounded.value.grounded,
      minY: grounded.value.minY,
    };
  });
}

export default {
  name: 'modeling-runtime-composable-gate-c',
  inject: ['assets', 'world', 'gameHost'],
  async apply(ctx) {
    const state = {
      done: false,
      phase: 'init',
      version: 0,
      holeCount: 0,
      triangles: 0,
      watertight: false,
      grounded: false,
      minY: 0,
      liveCoreAfterScope: -1,
      oldAssetReleased: false,
    };
    const unregister = ctx.gameHost?.gameProjection?.registerRead({
      id: 'modeling.probe',
      title: 'Modeling Gate C Probe',
      read: () => ({
        done: state.done,
        phase: state.phase,
        ...(state.error === undefined ? {} : { error: state.error }),
        version: state.version,
        holeCount: state.holeCount,
        triangles: state.triangles,
        watertight: state.watertight,
        grounded: state.grounded,
        minY: state.minY,
        liveCoreAfterScope: state.liveCoreAfterScope,
        ...(state.fullTierHintCode === undefined ? {} : { fullTierHintCode: state.fullTierHintCode }),
        ...(state.fullTierHintText === undefined ? {} : { fullTierHintText: state.fullTierHintText }),
        oldAssetReleased: state.oldAssetReleased,
      }),
    });
    const spawned = [];
    let currentMeshHandle;
    let currentEntity;
    let materialHandle;
    let swapRequested = false;

    const mountBracket = (params) => {
      const built = buildBracket(params);
      const nextMeshHandle = ctx.assets.create(built.mesh).unwrap();
      const prevEntity = currentEntity;
      const prevMeshHandle = currentMeshHandle;
      currentEntity = ctx.world.spawn(
        {
          component: Transform,
          data: { pos: [0, -0.22, 0], quat: quat.fromEuler(quat.create(), 0.25, 0.55, 0, 'XYZ') },
        },
        { component: MeshFilter, data: { assetHandle: nextMeshHandle } },
        { component: MeshRenderer, data: { materials: [materialHandle] } },
      ).unwrap();
      currentMeshHandle = nextMeshHandle;
      if (prevEntity !== undefined) {
        ctx.world.despawn(prevEntity).unwrap();
      }
      if (prevMeshHandle !== undefined) {
        ctx.assets.release(prevMeshHandle).unwrap();
        state.oldAssetReleased = true;
      }
      state.version += 1;
      state.holeCount = params.holeCount;
      state.triangles = built.triangles;
      state.watertight = built.watertight;
      state.grounded = built.grounded;
      state.minY = built.minY;
      state.liveCoreAfterScope = liveSolidHandles();
    };

    try {
      await loadModeling();

      // Verify legacy full-tier op under core-only surfaces truthful loader hint (no "TypeScript baseline")
      const legacy = model();
      legacy.box({ size: [1, 1, 1] });
      const legacyRes = legacy.toMesh();
      if (!legacyRes.ok) {
        state.fullTierHintCode = legacyRes.error.code;
        state.fullTierHintText = legacyRes.error.hint ?? legacyRes.error.message;
      }
      legacy.dispose();

      materialHandle = ctx.assets.create(
        Materials.standard({ baseColor: '#c79a4b', roughness: 0.32, metalness: 0.88 }),
      ).unwrap();
      const cam = ctx.world.spawn(
        { component: Transform, data: { pos: [0, 0.55, 2.35], quat: quat.fromLookAt(quat.create(), [0, 0.55, 2.35], [0, 0.05, 0], [0, 1, 0]) } },
        { component: Camera, data: { fov: Math.PI / 4, aspect: 4 / 3, near: 0.05, far: 50, clearColor: [0.07, 0.086, 0.114, 1] } },
      ).unwrap();
      const sky = ctx.world.spawn({ component: Skylight, data: { intensity: 0.9, color: [0.85, 0.92, 1.0] } }).unwrap();
      const key = ctx.world.spawn({ component: DirectionalLight, data: { direction: [-0.4, -0.8, -0.7], color: [1.0, 0.98, 0.94], intensity: 3.4 } }).unwrap();
      spawned.push(cam, sky, key);

      mountBracket({ width: 1.2, depth: 0.8, thickness: 0.1, ribHeight: 0.42, bevelWidth: 0.015, holeCount: 4 });
      state.phase = 'frame1';
      state.done = true;

      const swapSystem = defineSystem({
        name: 'modeling-runtime-composable-gate-c/swap',
        queries: [],
        fn() {
          const input = ctx.world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
          if (swapRequested || !input.keyboard.justPressedCode('KeyS')) return;
          swapRequested = true;
          try {
            mountBracket({ width: 1.55, depth: 1.0, thickness: 0.14, ribHeight: 0.82, bevelWidth: 0.032, holeCount: 8 });
            state.phase = 'frame2';
          } catch (cause) {
            state.phase = 'error';
            state.error = cause instanceof Error ? cause.message : String(cause);
          }
        },
      });
      ctx.world.addSystem(Update, swapSystem).unwrap();
      ctx.effect(() => () => {
        ctx.world.removeSystem(Update, swapSystem).unwrap();
        if (currentEntity !== undefined) ctx.world.despawn(currentEntity).unwrap();
        for (const entity of spawned) ctx.world.despawn(entity).unwrap();
        if (currentMeshHandle !== undefined) ctx.assets.release(currentMeshHandle).unwrap();
        if (materialHandle !== undefined) ctx.assets.release(materialHandle).unwrap();
        unregister?.();
      });
    } catch (cause) {
      state.phase = 'error';
      state.error = cause instanceof Error ? cause.message : String(cause);
      state.liveCoreAfterScope = liveSolidHandles();
      state.done = true;
    }
  },
};
`;

async function readProbe(page: Page): Promise<ModelingProbeState | null> {
  return page.evaluate(async () => {
    const inspection = (globalThis as InspectionGlobal).__forgeaxGameInspection;
    if (!inspection) return null;
    const raw = await inspection.read('modeling.probe');
    return (raw as ModelingProbeState | undefined) ?? null;
  });
}

async function pollProbe(
  page: Page,
  predicate: (probe: ModelingProbeState) => boolean,
  timeoutMs: number,
  label: string,
  diagContext: () => Record<string, unknown>,
): Promise<ModelingProbeState> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: unknown = null;
  let lastError: string | undefined;
  while (Date.now() < deadline) {
    try {
      const value = await readProbe(page);
      lastValue = value;
      lastError = undefined;
      if (value !== null && predicate(value)) return value;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const extra = await page
    .evaluate(async () => ({
      hasInspection: Boolean((globalThis as InspectionGlobal).__forgeaxGameInspection),
      exec: (globalThis as InspectionGlobal).__forgeaxGameInspection?.renderer?.()?.execution,
      body: document.body?.innerText?.slice(0, 400),
    }))
    .catch((e) => ({ evalError: String(e) }));
  throw new Error(
    `Gate C ${label} timed out after ${timeoutMs}ms: lastValue=${JSON.stringify(lastValue)} lastError=${JSON.stringify(lastError)} ctx=${JSON.stringify(diagContext())} extra=${JSON.stringify(extra)}`,
  );
}

// A split Render Worker can still be preparing its first picture while the
// Engine Worker completes simulation ticks. Count fresh ready pictures after
// each model change, with the loading cover gone and the game accepting keys.
async function waitForReadyFrames(page: Page, count: number): Promise<void> {
  await page.evaluate(
    (target) =>
      new Promise<void>((done, reject) => {
        const controller = new AbortController();
        let ready = 0;
        const timer = window.setTimeout(() => {
          controller.abort();
          reject(
            new Error(
              `Gate C observed ${ready}/${target} ready frames, input=${document.documentElement.dataset.forgeaxInput}`,
            ),
          );
        }, 120_000);
        window.addEventListener(
          'forgeax:frame-completed',
          (event) => {
            const frame = (event as CustomEvent<BrowserFrameCompleted>).detail;
            if (
              event.target !== document.getElementById('app') ||
              frame.presentation !== 'ready' ||
              document.documentElement.dataset.forgeaxInput !== 'open' ||
              document.getElementById('forgeax-loading')?.checkVisibility()
            )
              return;
            if (++ready < target) return;
            window.clearTimeout(timer);
            controller.abort();
            done();
          },
          { capture: true, signal: controller.signal },
        );
      }),
    count,
  );
}

describe('Gate C: consumer dev server runtime composable @forgeax/engine/modeling WebGPU E2E', () => {
  it('loads lean core WASM only, renders parametric bracket, swaps MeshAsset live, and leaks 0 handles', async () => {
    const parent = await mkdtemp(resolve(tmpdir(), 'forgeax-devkit-modeling-gate-c-'));
    const root = resolve(parent, 'game');
    let server: ViteDevServer | undefined;
    let browser: Browser | undefined;
    let page: Page | undefined;
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const httpErrors: string[] = [];
    const wasmRequests: { url: string; status: number }[] = [];

    try {
      await mkdir(resolve(root, 'assets'), { recursive: true });
      await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
      await symlink(
        resolve(import.meta.dirname, '../../../engine'),
        resolve(root, 'node_modules/@forgeax/engine'),
        'dir',
      );
      await Promise.all([
        writeFile(
          resolve(root, 'forge.json'),
          `${JSON.stringify({
            id: 'modeling-runtime-gate-c',
            name: 'Modeling Runtime Gate C',
            schemaVersion: '3.0.0',
            roots: { engine: rootGuid },
          })}\n`,
        ),
        writeFile(
          resolve(root, 'package.json'),
          '{"name":"modeling-runtime-gate-c","type":"module"}\n',
        ),
        writeFile(resolve(root, 'main.ts'), 'export default () => undefined;\n'),
        writeFile(
          resolve(root, 'assets/plugins.pack.json'),
          JSON.stringify({
            schemaVersion: '3.0.0',
            packageId: namespace,
            assets: {
              'plugin/scene': {
                kind: 'plugin',
                payload: { module: { specifier: '../scene-root.ts' } },
              },
            },
          }),
        ),
        writeFile(resolve(root, 'scene-root.ts'), SCENE_PLUGIN_SOURCE),
      ]);

      const facts = await readProjectFacts(root);
      expect(facts.ok).toBe(true);
      if (!facts.ok) return;
      const config = await createViteConfig(facts.value, 'serve', '/', {
        bootstrapRoot: 'project-bootstrap',
      });
      const port = await materializeViteDevPort();
      server = await createServer({
        ...config,
        logLevel: 'silent',
        server: {
          ...(config.server ?? {}),
          host: '127.0.0.1',
          port,
          strictPort: true,
        },
      });
      await server.listen();
      const address = server.httpServer?.address();
      if (address === null || address === undefined || typeof address === 'string') {
        throw new Error('modeling Gate C dev server did not expose a TCP address');
      }

      const executablePath = browserExecutable();
      // DevKit owns chromiumSandbox: true default and the single confirmed-sandbox-failure retry.
      browser = await launchChromiumBrowser({
        headless: true,
        ...(executablePath === undefined ? {} : { executablePath }),
        args: chromiumLaunchArgs(),
      });
      page = await browser.newPage({ viewport: { width: 320, height: 240 } });
      page.on('pageerror', (error) => pageErrors.push(error.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('response', (response) => {
        const url = response.url();
        if (response.status() >= 400) httpErrors.push(`${response.status()}: ${url}`);
        if (/modeling_kernel.*\.wasm/i.test(url)) {
          wasmRequests.push({ url, status: response.status() });
        }
      });

      await page.goto(`http://127.0.0.1:${address.port}/`, {
        waitUntil: 'domcontentloaded',
        timeout: 120_000,
      });
      const frame1Probe = await pollProbe(
        page,
        (probe) => probe.done === true,
        90_000,
        'frame1',
        () => ({ pageErrors, consoleErrors, httpErrors, wasmRequests }),
      );
      expect(frame1Probe.error).toBeUndefined();
      expect(frame1Probe.phase).toBe('frame1');
      expect(frame1Probe.watertight).toBe(true);
      expect(frame1Probe.grounded).toBe(true);
      expect(frame1Probe.holeCount).toBe(4);
      expect(frame1Probe.triangles).toBeGreaterThan(20);
      expect(frame1Probe.liveCoreAfterScope).toBe(0);
      if (frame1Probe.fullTierHintText !== undefined) {
        expect(frame1Probe.fullTierHintText).not.toContain('TypeScript baseline');
        expect(frame1Probe.fullTierHintText).toMatch(/loadModelingKernel|loadModeling/);
      }

      // Assert lean core WASM only: 0 requests for full/poly/offline modeling WASM.
      expect(
        wasmRequests.some((r) => /modeling_kernel_core\.wasm/i.test(r.url) && r.status === 200),
      ).toBe(true);
      expect(
        wasmRequests.filter((r) =>
          /modeling_kernel(?:_(?:poly|offline|full))?\.wasm(?:\?|$)/i.test(r.url),
        ),
      ).toEqual([]);

      // Wait for real WebGPU frames and capture frame 1 pixels.
      await waitForReadyFrames(page, 6);
      const png1 = decodePng(await page.screenshot({ type: 'png' }));
      // Clear color [0.07, 0.086, 0.114] linear ≈ sRGB ~[75, 83, 95] post-tonemap; check dynamic non-blank foreground against corner pixel.
      const cornerBg1: [number, number, number] = [
        png1.bytes[0] ?? 0,
        png1.bytes[1] ?? 0,
        png1.bytes[2] ?? 0,
      ];
      const fgPixels1 = countNonBackgroundPixels(png1, cornerBg1, 30);
      expect(fgPixels1).toBeGreaterThan(150);

      // Trigger live parametric rebuild + MeshAsset swap via keyboard input (works in Worker & non-Worker modes).
      await page.keyboard.press('KeyS');
      const frame2Probe = await pollProbe(
        page,
        (probe) => probe.phase === 'frame2' || probe.phase === 'error',
        60_000,
        'frame2',
        () => ({ pageErrors, consoleErrors, httpErrors, wasmRequests }),
      );
      expect(frame2Probe.error).toBeUndefined();
      expect(frame2Probe.phase).toBe('frame2');
      expect(frame2Probe.holeCount).toBe(8);
      expect(frame2Probe.triangles).toBeGreaterThan(frame1Probe.triangles);
      expect(frame2Probe.watertight).toBe(true);
      expect(frame2Probe.grounded).toBe(true);
      expect(frame2Probe.oldAssetReleased).toBe(true);
      expect(frame2Probe.liveCoreAfterScope).toBe(0);

      await waitForReadyFrames(page, 6);
      const png2 = decodePng(await page.screenshot({ type: 'png' }));
      const diffPixels = countDiffPixels(png1, png2, 24);
      expect(diffPixels).toBeGreaterThan(200);

      // Zero runtime/console/HTTP errors.
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(httpErrors).toEqual([]);

      // Unconditional Vite deps-cache non-prebundle check against active cacheDir.
      const cacheDir = server.config.cacheDir;
      expect(cacheDir).toBeTruthy();
      const depsDir = resolve(cacheDir, 'deps');
      expect(existsSync(depsDir)).toBe(true);
      const depFiles = await readdir(depsDir);
      expect(depFiles.filter((file) => file.includes('modeling-kernel'))).toEqual([]);
    } finally {
      await page?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
      await server?.close().catch(() => undefined);
      await rm(parent, { recursive: true, force: true });
    }
  }, 240_000);
});
