import { createApp } from '@forgeax/engine-app/browser';
import { createCatalogSource } from '@forgeax/engine-assets-runtime';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  Camera,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { MeshAsset } from '@forgeax/engine-types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import type {} from '../../../runtime/src/__tests__/material-publication.commands';
import { observeReadyPictures } from '../../__tests__/ready-picture-count';

interface PackServerInfo {
  readonly packIndexUrl: string;
  readonly webgpuOnlyGuid: string;
  readonly portableGuid: string;
}

interface RegionPixelStats {
  readonly leftOrangeCount: number;
  readonly leftNonBlackCount: number;
  readonly rightGreenCount: number;
  readonly rightNonBlackCount: number;
  readonly centerLuma: number;
  readonly topRightLuma: number;
}

function createCanvas(width = 240, height = 135): HTMLCanvasElement {
  document.body.style.margin = '0';
  document.body.style.background = '#000';
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.style.display = 'block';
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  canvas.setAttribute('data-forgeax-render-width-limit', String(width));
  canvas.setAttribute('data-forgeax-render-height-limit', String(height));
  document.body.append(canvas);
  return canvas;
}

async function decodeCanvasScreenshot(
  canvas: HTMLCanvasElement,
): Promise<{ readonly width: number; readonly height: number; readonly data: Uint8ClampedArray }> {
  const shot = await page.elementLocator(canvas).screenshot({ base64: true });
  const binary = atob(typeof shot === 'string' ? shot : shot.base64);
  const bitmap = await createImageBitmap(
    new Blob([Uint8Array.from(binary, (value) => value.charCodeAt(0))], { type: 'image/png' }),
  );
  const offscreen = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = offscreen.getContext('2d');
  if (ctx === null) throw new Error('Missing OffscreenCanvas 2D context');
  ctx.drawImage(bitmap, 0, 0);
  const { width, height } = bitmap;
  const { data } = ctx.getImageData(0, 0, width, height);
  bitmap.close();
  return { width, height, data };
}

function classifyRgbSample(r: number, g: number, b: number) {
  return {
    isNonBlack: r > 14 || g > 14 || b > 14,
    isOrange: r > 140 && g > 20 && b < 90 && r > g * 1.4,
    isGreen: g > 90 && g > r * 1.6 && g > b * 1.6,
  };
}

function readNormalizedLuma(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  nx: number,
  ny: number,
): number {
  const px = Math.min(width - 1, Math.max(0, Math.floor(nx * width)));
  const py = Math.min(height - 1, Math.max(0, Math.floor(ny * height)));
  const idx = (py * width + px) * 4;
  return 0.2126 * (data[idx] ?? 0) + 0.7152 * (data[idx + 1] ?? 0) + 0.0722 * (data[idx + 2] ?? 0);
}

async function sampleCanvasRegions(canvas: HTMLCanvasElement): Promise<RegionPixelStats> {
  const { width, height, data } = await decodeCanvasScreenshot(canvas);
  const midX = Math.floor(width / 2);
  let leftOrangeCount = 0;
  let leftNonBlackCount = 0;
  let rightGreenCount = 0;
  let rightNonBlackCount = 0;

  for (let y = 4; y < height - 4; y++) {
    for (let x = 4; x < width - 4; x++) {
      const idx = (y * width + x) * 4;
      const cls = classifyRgbSample(data[idx] ?? 0, data[idx + 1] ?? 0, data[idx + 2] ?? 0);
      if (x < midX - 6) {
        leftNonBlackCount += Number(cls.isNonBlack);
        leftOrangeCount += Number(cls.isOrange);
      } else if (x > midX + 6) {
        rightNonBlackCount += Number(cls.isNonBlack);
        rightGreenCount += Number(cls.isGreen);
      }
    }
  }

  return {
    leftOrangeCount,
    leftNonBlackCount,
    rightGreenCount,
    rightNonBlackCount,
    centerLuma: readNormalizedLuma(data, width, height, 0.5, 0.5),
    topRightLuma: readNormalizedLuma(data, width, height, 0.82, 0.2),
  };
}

function createSplitTwoSubmeshMesh(): MeshAsset {
  const box = createBoxGeometry(1, 1, 0.16).unwrap();
  const baseVerts = box.vertices;
  const basePos = box.attributes?.position;
  const baseNorm = box.attributes?.normal;
  const baseUv = box.attributes?.uv;
  const baseTan = box.attributes?.tangent;
  const baseIdx = box.indices;
  if (
    !(baseVerts instanceof Float32Array) ||
    !(basePos instanceof Float32Array) ||
    !(baseNorm instanceof Float32Array) ||
    !(baseUv instanceof Float32Array) ||
    !(baseTan instanceof Float32Array) ||
    !(baseIdx instanceof Uint32Array)
  ) {
    throw new Error('Unexpected box geometry layout');
  }
  const vCount = basePos.length / 3;
  const stride = baseVerts.length / vCount;

  const vertices = new Float32Array(baseVerts.length * 2);
  vertices.set(baseVerts, 0);
  vertices.set(baseVerts, baseVerts.length);
  for (let i = 0; i < vCount; i++) {
    vertices[i * stride] = (vertices[i * stride] ?? 0) - 0.95;
    vertices[(vCount + i) * stride] = (vertices[(vCount + i) * stride] ?? 0) + 0.95;
  }

  const position = new Float32Array(basePos.length * 2);
  position.set(basePos, 0);
  position.set(basePos, basePos.length);
  for (let i = 0; i < vCount; i++) {
    position[i * 3] = (position[i * 3] ?? 0) - 0.95;
    position[(vCount + i) * 3] = (position[(vCount + i) * 3] ?? 0) + 0.95;
  }

  const normal = new Float32Array(baseNorm.length * 2);
  normal.set(baseNorm, 0);
  normal.set(baseNorm, baseNorm.length);

  const uv = new Float32Array(baseUv.length * 2);
  uv.set(baseUv, 0);
  uv.set(baseUv, baseUv.length);

  const tangent = new Float32Array(baseTan.length * 2);
  tangent.set(baseTan, 0);
  tangent.set(baseTan, baseTan.length);

  const indices = new Uint32Array(baseIdx.length * 2);
  indices.set(baseIdx, 0);
  for (let i = 0; i < baseIdx.length; i++) {
    indices[baseIdx.length + i] = (baseIdx[i] ?? 0) + vCount;
  }

  return {
    kind: 'mesh',
    vertices,
    indices,
    attributes: { position, normal, uv, tangent },
    submeshes: [
      {
        indexOffset: 0,
        indexCount: baseIdx.length,
        vertexCount: vCount,
        topology: 'triangle-list',
        materialSlot: 0,
      },
      {
        indexOffset: baseIdx.length,
        indexCount: baseIdx.length,
        vertexCount: vCount,
        topology: 'triangle-list',
        materialSlot: 1,
      },
    ],
    materialSlots: [{ slotName: 'LeftSlot0' }, { slotName: 'RightSlot1' }],
    aabb: new Float32Array([-1.45, -0.5, -0.08, 1.45, 0.5, 0.08]),
  };
}

function extractMaterialError(err: unknown): {
  readonly code?: string;
  readonly message?: string;
  readonly stack?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
} {
  const obj = err as {
    readonly code?: string;
    readonly message?: string;
    readonly stack?: string;
    readonly detail?: Readonly<Record<string, unknown>>;
    readonly cause?: unknown;
  };
  if (obj?.code === 'material-specialization-not-cooked') return obj;
  for (const candidate of [obj?.cause, obj?.detail?.cause]) {
    if (candidate && typeof candidate === 'object') {
      const inner = candidate as {
        readonly code?: string;
        readonly message?: string;
        readonly stack?: string;
        readonly detail?: Readonly<Record<string, unknown>>;
      };
      if (inner.code === 'material-specialization-not-cooked') return inner;
    }
  }
  return obj ?? {};
}

let packServer!: PackServerInfo;

beforeAll(async () => {
  packServer = await (
    commands as unknown as {
      startWebgl2MaterialIsolationPacks(): Promise<PackServerInfo>;
    }
  ).startWebgl2MaterialIsolationPacks();
}, 90_000);

afterAll(async () => {
  if (packServer !== undefined) {
    await (
      commands as unknown as {
        stopWebgl2MaterialIsolationPacks(url: string): Promise<void>;
      }
    ).stopWebgl2MaterialIsolationPacks(packServer.packIndexUrl);
  }
});

describe('WebGL2 cooked material per-slot failure isolation & portable custom surface (Browser GPU)', () => {
  it('isolates cold-start webgpu-only without grey fallback, supports live rebind, hot-swap, and Visibility transitions on real wgpu-webgl2', {
    timeout: 120_000,
  }, async () => {
    const canvas = createCanvas();
    const readyPictures = observeReadyPictures(canvas);
    const app = (
      await createApp(
        canvas,
        { renderBackend: 'webgl2' },
        { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href },
      )
    ).unwrap();

    const appErrors: unknown[] = [];
    const rendererErrors: unknown[] = [];
    const stopAppErrors = app.onError((err) => appErrors.push(err));
    const stopRendererSub = app.renderer.subscribe((ev) => {
      if (ev.kind === 'error') rendererErrors.push(ev.error);
    });

    try {
      expect(app.renderer.inspect().capabilities).toMatchObject({
        backendKind: 'wgpu-webgl2',
        compute: false,
        storageBuffer: false,
      });

      const assets = app.assets;
      if (assets === undefined) throw new Error('Expected local AssetRegistry');
      assets.setCatalogSource(createCatalogSource({ url: packServer.packIndexUrl }));

      const mesh = assets.create(createBoxGeometry(1, 1, 0.16).unwrap()).unwrap();
      const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();
      const standardGreen = assets
        .create(
          Materials.standard({
            baseColor: [0.03, 0.82, 0.05, 1],
            emissive: [0.02, 0.55, 0.04],
            roughness: 0.7,
          }),
        )
        .unwrap();
      const webgpuOnly = (await assets.load(packServer.webgpuOnlyGuid, 'material')).unwrap();
      const portable = (await assets.load(packServer.portableGuid, 'material')).unwrap();

      // Bright directional light so any silent grey Standard PBR fallback on rightEntity would be visible!
      app.world
        .spawn({
          component: DirectionalLight,
          data: {
            castShadow: false,
            direction: [0, -0.3, -1],
            color: [1, 1, 1],
            intensity: 3,
          },
        })
        .unwrap();
      app.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 240 / 135, near: 0.1, far: 20 }),
              tonemap: 0,
              antialias: 0,
              clearColor: [0, 0, 0, 1],
            },
          },
        )
        .unwrap();

      app.world
        .spawn(
          { component: Transform, data: { pos: [-0.95, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [healthyOrange] } },
        )
        .unwrap();
      const rightEntity = app.world
        .spawn(
          { component: Transform, data: { pos: [0.95, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [webgpuOnly] } },
          { component: Visibility, data: { state: VisibilityStateValue.visible } },
        )
        .unwrap();
      const hiddenEntity = app.world
        .spawn(
          { component: Transform, data: { pos: [0.95, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [webgpuOnly] } },
          { component: Visibility, data: { state: VisibilityStateValue.hidden } },
        )
        .unwrap();

      app.start().unwrap();
      await expect.poll(() => readyPictures.count, { timeout: 60_000 }).toBeGreaterThanOrEqual(20);

      // Scenario 1: Healthy left orange renders; right webgpu-only has 0 green AND 0 grey default fallback!
      const coldStats = await sampleCanvasRegions(canvas);
      expect(coldStats.leftOrangeCount).toBeGreaterThan(200);
      expect(coldStats.rightGreenCount).toBe(0);
      expect(coldStats.rightNonBlackCount).toBe(0);

      // Zero GPU validation / queue-submit-failed / VERTEX_STORAGE errors:
      const hasSubmitError = [...appErrors, ...rendererErrors].some((e) => {
        const msg = JSON.stringify(e);
        return msg.includes('queue-submit-failed') || msg.includes('VERTEX_STORAGE');
      });
      expect(hasSubmitError).toBe(false);

      // Deduplicated structured diagnostic delivered to BOTH app.onError and renderer.subscribe:
      const parsedAppDiag = appErrors.map(extractMaterialError);
      const parsedRenDiag = rendererErrors.map(extractMaterialError);
      const rightDiags = parsedRenDiag.filter(
        (d) =>
          d.code === 'material-specialization-not-cooked' &&
          d.detail?.entity === Number(rightEntity),
      );
      expect(rightDiags).toHaveLength(1);
      expect(rightDiags[0]?.detail).toMatchObject({
        entity: Number(rightEntity),
        slot: 0,
        materialHandle: Number(webgpuOnly),
        materialGuid: packServer.webgpuOnlyGuid,
        pass: 'forward',
        context: expect.objectContaining({
          backend: 'webgl2',
          capability: 'uniform-fallback',
        }),
      });
      expect(
        parsedAppDiag.some(
          (d) =>
            d.code === 'material-specialization-not-cooked' &&
            d.detail?.entity === Number(rightEntity),
        ),
      ).toBe(true);
      // Hidden entity emitted 0 diagnostics while Visibility.hidden:
      expect(parsedRenDiag.some((d) => d.detail?.entity === Number(hiddenEntity))).toBe(false);

      // Live recovery 1a: rebind rightEntity to built-in Standard green WITHOUT touching left orange sibling!
      app.world.set(rightEntity, MeshRenderer, { materials: [standardGreen] }).unwrap();
      await expect
        .poll(async () => (await sampleCanvasRegions(canvas)).rightGreenCount, {
          timeout: 20_000,
        })
        .toBeGreaterThan(200);
      const stdStats = await sampleCanvasRegions(canvas);
      expect(stdStats.leftOrangeCount).toBeGreaterThan(200);
      expect(stdStats.rightGreenCount).toBeGreaterThan(200);

      // Scenario 2 (Hot-swap Standard -> webgpu-only -> portable custom surface):
      app.world.set(rightEntity, MeshRenderer, { materials: [webgpuOnly] }).unwrap();
      await expect
        .poll(async () => (await sampleCanvasRegions(canvas)).rightNonBlackCount, {
          timeout: 20_000,
        })
        .toBe(0);
      expect((await sampleCanvasRegions(canvas)).leftOrangeCount).toBeGreaterThan(200);

      // Live recovery 1b & Hot-swap to portable cooked custom-surface pack on wgpu-webgl2:
      app.world.set(rightEntity, MeshRenderer, { materials: [portable] }).unwrap();
      await expect
        .poll(async () => (await sampleCanvasRegions(canvas)).rightGreenCount, {
          timeout: 20_000,
        })
        .toBeGreaterThan(200);
      const portableStats = await sampleCanvasRegions(canvas);
      expect(portableStats.leftOrangeCount).toBeGreaterThan(200);
      expect(portableStats.rightGreenCount).toBeGreaterThan(200);

      // Scenario 5 (Visibility.hidden -> Visibility.visible transition + live rebind):
      app.world.set(rightEntity, Visibility, { state: VisibilityStateValue.hidden }).unwrap();
      app.world.set(hiddenEntity, Visibility, { state: VisibilityStateValue.visible }).unwrap();
      await expect
        .poll(
          () =>
            rendererErrors
              .map(extractMaterialError)
              .some((d) => d.detail?.entity === Number(hiddenEntity)),
          { timeout: 20_000 },
        )
        .toBe(true);
      expect((await sampleCanvasRegions(canvas)).rightNonBlackCount).toBe(0);

      app.world.set(hiddenEntity, MeshRenderer, { materials: [portable] }).unwrap();
      await expect
        .poll(async () => (await sampleCanvasRegions(canvas)).rightGreenCount, {
          timeout: 20_000,
        })
        .toBeGreaterThan(200);
    } finally {
      stopAppErrors();
      stopRendererSub();
      readyPictures.dispose();
      await app.dispose();
      canvas.remove();
    }
  });

  it('isolates missing-projection (drop-projection) without grey default fallback and recovers live on wgpu-webgl2', {
    timeout: 90_000,
  }, async () => {
    const canvas = createCanvas();
    const readyPictures = observeReadyPictures(canvas);
    const app = (
      await createApp(
        canvas,
        { renderBackend: 'webgl2' },
        { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href },
      )
    ).unwrap();

    const rendererErrors: unknown[] = [];
    const stopSub = app.renderer.subscribe((ev) => {
      if (ev.kind === 'error') rendererErrors.push(ev.error);
    });

    try {
      const assets = app.assets;
      if (assets === undefined) throw new Error('Expected local AssetRegistry');
      assets.setCatalogSource(createCatalogSource({ url: packServer.packIndexUrl }));
      const mesh = assets.create(createBoxGeometry(1, 1, 0.16).unwrap()).unwrap();
      const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();
      const grass = (await assets.load(packServer.portableGuid, 'material')).unwrap();

      let dropActive = true;
      const originalGetProj = assets.getMaterialProjectionForPayload.bind(assets);
      assets.getMaterialProjectionForPayload = (material) => {
        const projection = originalGetProj(material);
        if (dropActive && projection?.materialGuid === packServer.portableGuid) {
          return undefined;
        }
        return projection;
      };

      app.world
        .spawn({
          component: DirectionalLight,
          data: { castShadow: false, direction: [0, -0.3, -1], color: [1, 1, 1], intensity: 3 },
        })
        .unwrap();
      app.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 240 / 135, near: 0.1, far: 20 }),
              tonemap: 0,
              antialias: 0,
              clearColor: [0, 0, 0, 1],
            },
          },
        )
        .unwrap();
      app.world
        .spawn(
          { component: Transform, data: { pos: [-0.95, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [healthyOrange] } },
        )
        .unwrap();
      const rightEntity = app.world
        .spawn(
          { component: Transform, data: { pos: [0.95, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [grass] } },
        )
        .unwrap();

      app.start().unwrap();
      await expect.poll(() => readyPictures.count, { timeout: 60_000 }).toBeGreaterThanOrEqual(20);

      const stats = await sampleCanvasRegions(canvas);
      expect(stats.leftOrangeCount).toBeGreaterThan(200);
      expect(stats.rightNonBlackCount).toBe(0);

      const diags = rendererErrors.map(extractMaterialError);
      expect(
        diags.some(
          (d) =>
            d.code === 'material-specialization-not-cooked' &&
            d.detail?.entity === Number(rightEntity) &&
            d.detail?.slot === 0 &&
            /assertMaterialStaticSelection/.test(d.stack ?? ''),
        ),
      ).toBe(true);

      // Restore projection and bump asset / rebind to verify live recovery:
      dropActive = false;
      const standardGreen = assets
        .create(
          Materials.standard({
            baseColor: [0.03, 0.82, 0.05, 1],
            emissive: [0.02, 0.55, 0.04],
          }),
        )
        .unwrap();
      app.world.set(rightEntity, MeshRenderer, { materials: [standardGreen] }).unwrap();
      await expect
        .poll(async () => (await sampleCanvasRegions(canvas)).rightGreenCount, {
          timeout: 20_000,
        })
        .toBeGreaterThan(200);
    } finally {
      stopSub();
      readyPictures.dispose();
      await app.dispose();
      canvas.remove();
    }
  });

  it('isolates mixed submeshes strictly per slot ([healthySlot0, brokenSlot1]) and recovers slot 1 live on wgpu-webgl2', {
    timeout: 90_000,
  }, async () => {
    const canvas = createCanvas();
    const readyPictures = observeReadyPictures(canvas);
    const app = (
      await createApp(
        canvas,
        { renderBackend: 'webgl2' },
        { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href },
      )
    ).unwrap();

    const rendererErrors: unknown[] = [];
    const stopSub = app.renderer.subscribe((ev) => {
      if (ev.kind === 'error') rendererErrors.push(ev.error);
    });

    try {
      const assets = app.assets;
      if (assets === undefined) throw new Error('Expected local AssetRegistry');
      assets.setCatalogSource(createCatalogSource({ url: packServer.packIndexUrl }));
      const splitMesh = assets.create(createSplitTwoSubmeshMesh()).unwrap();
      const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();
      const webgpuOnly = (await assets.load(packServer.webgpuOnlyGuid, 'material')).unwrap();
      const portable = (await assets.load(packServer.portableGuid, 'material')).unwrap();

      app.world
        .spawn({
          component: DirectionalLight,
          data: { castShadow: false, direction: [0, -0.3, -1], color: [1, 1, 1], intensity: 3 },
        })
        .unwrap();
      app.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 240 / 135, near: 0.1, far: 20 }),
              tonemap: 0,
              antialias: 0,
              clearColor: [0, 0, 0, 1],
            },
          },
        )
        .unwrap();
      const mixedEntity = app.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: splitMesh } },
          { component: MeshRenderer, data: { materials: [healthyOrange, webgpuOnly] } },
        )
        .unwrap();

      app.start().unwrap();
      await expect.poll(() => readyPictures.count, { timeout: 60_000 }).toBeGreaterThanOrEqual(20);

      // Submesh 0 (left) renders orange; submesh 1 (right) of the SAME entity draws 0 pixels!
      const initialStats = await sampleCanvasRegions(canvas);
      expect(initialStats.leftOrangeCount).toBeGreaterThan(200);
      expect(initialStats.rightNonBlackCount).toBe(0);

      const diags = rendererErrors.map(extractMaterialError);
      expect(
        diags.some(
          (d) =>
            d.code === 'material-specialization-not-cooked' &&
            d.detail?.entity === Number(mixedEntity) &&
            d.detail?.slot === 1 &&
            d.detail?.materialGuid === packServer.webgpuOnlyGuid,
        ),
      ).toBe(true);

      // Rebind slot 1 to portable custom surface -> both submeshes of mixedEntity now render!
      app.world.set(mixedEntity, MeshRenderer, { materials: [healthyOrange, portable] }).unwrap();
      await expect
        .poll(async () => (await sampleCanvasRegions(canvas)).rightGreenCount, {
          timeout: 20_000,
        })
        .toBeGreaterThan(200);
      const recovered = await sampleCanvasRegions(canvas);
      expect(recovered.leftOrangeCount).toBeGreaterThan(200);
      expect(recovered.rightGreenCount).toBeGreaterThan(200);
    } finally {
      stopSub();
      readyPictures.dispose();
      await app.dispose();
      canvas.remove();
    }
  });

  it('renders portable custom surface with shadow-casting DirectionalLight on wgpu-webgl2 with zero VERTEX_STORAGE errors', {
    timeout: 90_000,
  }, async () => {
    const canvas = createCanvas();
    const readyPictures = observeReadyPictures(canvas);
    const app = (
      await createApp(
        canvas,
        { renderBackend: 'webgl2' },
        { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href },
      )
    ).unwrap();

    const allErrors: unknown[] = [];
    const stopApp = app.onError((err) => allErrors.push(err));
    const stopRen = app.renderer.subscribe((ev) => {
      if (ev.kind === 'error') allErrors.push(ev.error);
    });

    try {
      const assets = app.assets;
      if (assets === undefined) throw new Error('Expected local AssetRegistry');
      assets.setCatalogSource(createCatalogSource({ url: packServer.packIndexUrl }));
      const casterBox = assets.create(createBoxGeometry(1.1, 1.1, 0.25).unwrap()).unwrap();
      const backdropBox = assets.create(createBoxGeometry(6, 4, 0.1).unwrap()).unwrap();
      const whiteReceiver = assets
        .create(Materials.standard({ baseColor: [0.95, 0.95, 0.95, 1], roughness: 0.9 }))
        .unwrap();
      const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();
      const portable = (await assets.load(packServer.portableGuid, 'material')).unwrap();

      app.world
        .spawn({
          component: DirectionalLight,
          data: {
            castShadow: true,
            direction: [-0.35, -0.25, -1],
            color: [1, 1, 1],
            intensity: 3.2,
            mapSize: 256,
            cascadeCount: 1,
          },
        })
        .unwrap();
      app.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4.2] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 240 / 135, near: 0.1, far: 20 }),
              tonemap: 0,
              antialias: 0,
              clearColor: [0, 0, 0, 1],
            },
          },
        )
        .unwrap();
      // Lit white backdrop behind both boxes to receive shadow from portable custom-surface caster
      app.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, -1.2] } },
          { component: MeshFilter, data: { assetHandle: backdropBox } },
          {
            component: MeshRenderer,
            data: { materials: [whiteReceiver] },
          },
        )
        .unwrap();
      app.world
        .spawn(
          { component: Transform, data: { pos: [-1.0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: casterBox } },
          { component: MeshRenderer, data: { materials: [healthyOrange] } },
        )
        .unwrap();
      app.world
        .spawn(
          { component: Transform, data: { pos: [1.0, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: casterBox } },
          {
            component: MeshRenderer,
            data: { materials: [portable] },
          },
        )
        .unwrap();

      app.start().unwrap();
      await expect.poll(() => readyPictures.count, { timeout: 60_000 }).toBeGreaterThanOrEqual(25);

      const stats = await sampleCanvasRegions(canvas);
      expect(stats.leftOrangeCount).toBeGreaterThan(150);
      expect(stats.rightGreenCount).toBeGreaterThan(150);
      expect(allErrors, JSON.stringify(allErrors)).toHaveLength(0);
      expect(app.lastError).toBeUndefined();
    } finally {
      stopApp();
      stopRen();
      readyPictures.dispose();
      await app.dispose();
      canvas.remove();
    }
  });

  it('renders both healthy sibling and webgpu-only custom surface cleanly on renderBackend: webgpu control', {
    timeout: 90_000,
  }, async () => {
    const canvas = createCanvas();
    const readyPictures = observeReadyPictures(canvas);
    const app = (
      await createApp(
        canvas,
        { renderBackend: 'webgpu' },
        { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href },
      )
    ).unwrap();

    const allErrors: unknown[] = [];
    const stopApp = app.onError((err) => allErrors.push(err));

    try {
      expect(app.renderer.inspect().capabilities).toMatchObject({
        backendKind: 'webgpu',
        storageBuffer: true,
      });
      const assets = app.assets;
      if (assets === undefined) throw new Error('Expected local AssetRegistry');
      assets.setCatalogSource(createCatalogSource({ url: packServer.packIndexUrl }));
      const mesh = assets.create(createBoxGeometry(1, 1, 0.16).unwrap()).unwrap();
      const healthyOrange = assets.create(Materials.unlit([1, 0.22, 0.02, 1])).unwrap();
      const webgpuOnly = (await assets.load(packServer.webgpuOnlyGuid, 'material')).unwrap();

      app.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 240 / 135, near: 0.1, far: 20 }),
              tonemap: 0,
              antialias: 0,
              clearColor: [0, 0, 0, 1],
            },
          },
        )
        .unwrap();
      app.world
        .spawn(
          { component: Transform, data: { pos: [-0.95, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [healthyOrange] } },
        )
        .unwrap();
      app.world
        .spawn(
          { component: Transform, data: { pos: [0.95, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: mesh } },
          { component: MeshRenderer, data: { materials: [webgpuOnly] } },
        )
        .unwrap();

      app.start().unwrap();
      await expect.poll(() => readyPictures.count, { timeout: 60_000 }).toBeGreaterThanOrEqual(20);

      const stats = await sampleCanvasRegions(canvas);
      expect(stats.leftOrangeCount).toBeGreaterThan(200);
      expect(stats.rightGreenCount).toBeGreaterThan(200);
      expect(allErrors, JSON.stringify(allErrors)).toHaveLength(0);
    } finally {
      stopApp();
      readyPictures.dispose();
      await app.dispose();
      canvas.remove();
    }
  });

  it('isolates webgpu-only slot and live-recovers portable custom surface through split Engine + Render Workers on wgpu-webgl2', {
    timeout: 120_000,
  }, async () => {
    const canvas = createCanvas();
    const readyPictures = observeReadyPictures(canvas);
    const channel = new MessageChannel();
    const workerMessages: Array<Record<string, unknown>> = [];
    channel.port1.onmessage = (ev) => workerMessages.push(ev.data as Record<string, unknown>);

    const app = (
      await createApp(
        canvas,
        {
          renderBackend: 'webgl2',
          execution: {
            workers: { engine: true, render: true, kernels: false },
            bootstrap: new URL('./webgl2-material-slot-isolation.bootstrap.ts', import.meta.url),
            bootstrapData: JSON.stringify({
              packIndexUrl: packServer.packIndexUrl,
              webgpuOnlyGuid: packServer.webgpuOnlyGuid,
              portableGuid: packServer.portableGuid,
            }),
            bootstrapPort: channel.port2,
            assetCatalog: { url: 'data:application/json,[]' },
            startupTimeoutMs: 90_000,
          },
        },
        { shaderManifestUrl: new URL('/shaders/manifest.json', location.href).href },
      )
    ).unwrap();

    const appErrors: unknown[] = [];
    const stopApp = app.onError((err) => appErrors.push(err));

    try {
      app.start().unwrap();
      await expect.poll(() => readyPictures.count, { timeout: 60_000 }).toBeGreaterThanOrEqual(25);

      if (app.remoteEval === undefined) throw new Error('Expected remoteEval in worker mode');
      const capInspect = (await app.remoteEval(
        'return await execution.inspectRenderer({ fields: ["capabilities"] });',
      )) as {
        readonly ok: boolean;
        readonly value?: { readonly capabilities?: Readonly<Record<string, unknown>> };
        readonly error?: unknown;
      };
      expect(capInspect.ok, JSON.stringify(capInspect.error)).toBe(true);
      expect(capInspect.value?.capabilities).toMatchObject({
        backendKind: 'wgpu-webgl2',
        compute: false,
        storageBuffer: false,
      });

      const initMsg = workerMessages.find((m) => m.ready === true);
      expect(initMsg).toBeDefined();

      // Cold-start on Render Worker wgpu-webgl2: left orange renders, right webgpu-only isolated (0 green, 0 grey)!
      const coldStats = await sampleCanvasRegions(canvas);
      expect(coldStats.leftOrangeCount).toBeGreaterThan(200);
      expect(coldStats.rightGreenCount).toBe(0);
      expect(coldStats.rightNonBlackCount).toBe(0);
      expect(app.execution.report().fault).toBeNull();

      // Structured diagnostic routed from Render Worker back to host app.onError:
      await expect
        .poll(
          () =>
            appErrors
              .map(extractMaterialError)
              .some(
                (d) =>
                  d.code === 'material-specialization-not-cooked' &&
                  d.detail?.entity === initMsg?.rightEntity &&
                  d.detail?.slot === 0 &&
                  d.detail?.materialHandle === initMsg?.webgpuOnlyHandle &&
                  d.detail?.materialGuid === packServer.webgpuOnlyGuid,
              ),
          { timeout: 20_000 },
        )
        .toBe(true);

      // Live rebind rightEntity inside Engine Worker to portable custom surface WITHOUT touching leftEntity!
      channel.port1.postMessage({ cmd: 'rebind-portable' });
      await expect
        .poll(() => workerMessages.some((m) => m.rebound === 'portable'), { timeout: 15_000 })
        .toBe(true);

      await expect
        .poll(async () => (await sampleCanvasRegions(canvas)).rightGreenCount, {
          timeout: 30_000,
        })
        .toBeGreaterThan(200);
      const recoveredStats = await sampleCanvasRegions(canvas);
      expect(recoveredStats.leftOrangeCount).toBeGreaterThan(200);
      expect(recoveredStats.rightGreenCount).toBeGreaterThan(200);
      expect(app.execution.report().fault).toBeNull();
    } finally {
      stopApp();
      readyPictures.dispose();
      (await app.dispose()).unwrap();
      channel.port1.close();
      canvas.remove();
    }
  });
});
