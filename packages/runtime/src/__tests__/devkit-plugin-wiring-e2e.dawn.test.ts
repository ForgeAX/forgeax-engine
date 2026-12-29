import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { readPluginDescriptor } from '@forgeax/engine-plugin/core';
import {
  Atmosphere,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
  perspective,
  TRANSPARENCY_WEIGHTED_BLENDED,
  VolumetricCloudLayer,
} from '@forgeax/engine-render';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import type { MaterialRenderState } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { afterAll, expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import {
  type RenderPluginSelection,
  selectDemandedRenderPlugins,
} from '../../../devkit/src/build/render-plugin-selection';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';
import { constantVolume } from './helpers/volume-material';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());
const tempRoots: string[] = [];

afterAll(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
  tempRoots.length = 0;
});

const STRAIGHT_OVER: NonNullable<MaterialRenderState['blend']> = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

function makeTempProject(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'forgeax-devkit-wiring-'));
  tempRoots.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return root;
}

function mapWorkspaceSpecifier(specifier: string): string {
  if (specifier.startsWith('@forgeax/engine/render-kernel/plugins/')) {
    return specifier.replace(
      '@forgeax/engine/render-kernel/plugins/',
      '@forgeax/engine-render-kernel/plugins/',
    );
  }
  if (specifier.startsWith('@forgeax/engine/render/')) {
    return specifier.replace('@forgeax/engine/render/', '@forgeax/engine-render/');
  }
  throw new Error(`Unexpected plugin specifier in selection: ${specifier}`);
}

async function loadSelectedPlugins(
  selection: RenderPluginSelection,
  excludeIds: ReadonlySet<string> = new Set(),
): Promise<unknown[]> {
  const plugins: unknown[] = [];
  const importRegex = /import\s*\{\s*(\w+)\s*\}\s*from\s*'([^']+)'/g;
  for (const match of selection.importBlock.matchAll(importRegex)) {
    const exportName = match[1];
    const rawSpecifier = match[2];
    if (exportName === undefined || rawSpecifier === undefined) continue;
    const mod = (await import(mapWorkspaceSpecifier(rawSpecifier))) as Record<string, unknown>;
    const exported = mod[exportName];
    if (exported === undefined) {
      throw new Error(`Missing export '${exportName}' from '${rawSpecifier}'`);
    }
    const instance = typeof exported === 'function' ? exported() : exported;
    const id = readPluginDescriptor(instance)?.id;
    if (id !== undefined && excludeIds.has(id)) continue;
    plugins.push(instance);
  }
  return plugins;
}

function readSrgbPixel(
  bytes: Uint8Array,
  metadata: { readonly bytesPerRow: number; readonly format: string },
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const idx = y * metadata.bytesPerRow + x * 4;
  const c0 = bytes[idx] ?? 0;
  const c1 = bytes[idx + 1] ?? 0;
  const c2 = bytes[idx + 2] ?? 0;
  const c3 = bytes[idx + 3] ?? 255;
  return metadata.format.startsWith('bgra') ? [c2, c1, c0, c3] : [c0, c1, c2, c3];
}

function meanRgbDelta(
  a: Uint8Array,
  b: Uint8Array,
  size: number,
  bytesPerRowA: number,
  bytesPerRowB: number,
): number {
  let sum = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const ia = y * bytesPerRowA + x * 4;
      const ib = y * bytesPerRowB + x * 4;
      sum +=
        Math.abs((a[ia] ?? 0) - (b[ib] ?? 0)) +
        Math.abs((a[ia + 1] ?? 0) - (b[ib + 1] ?? 0)) +
        Math.abs((a[ia + 2] ?? 0) - (b[ib + 2] ?? 0));
    }
  }
  return sum / (size * size * 3);
}

async function createBeaconRenderer(renderPlugins: readonly unknown[], size: number) {
  const target = offscreenCanvas(size);
  const built = await createKernelCompatRenderer(target.canvas, {
    renderPlugins: renderPlugins as never,
    bundler: { shaderManifestUrl: manifestUrl },
  });
  if (!built.ok) {
    target.destroy();
    throw new Error(JSON.stringify(built.error));
  }
  return { target, ...built.value };
}

function buildBeaconWorld() {
  const world = new World();
  const assets = testAssets(world);
  const quad = assets.create(createPlaneGeometry(2, 2).unwrap()).unwrap();
  const mat = assets
    .create(
      Materials.unlit([0, 1, 1, 0.7], {
        queue: 3000,
        renderState: {
          cullMode: 'none',
          depthWriteEnabled: false,
          blend: STRAIGHT_OVER,
        },
      }),
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 0] } },
      { component: MeshFilter, data: { assetHandle: quad } },
      { component: MeshRenderer, data: { materials: [mat] } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 5] } },
      {
        component: Camera,
        data: {
          projection: 1,
          left: -1,
          right: 1,
          bottom: -1,
          top: 1,
          near: 0.1,
          far: 10,
          aspect: 1,
          tonemap: 1,
          bloom: 0,
          clearColor: [0, 0, 0, 1],
          transparency: TRANSPARENCY_WEIGHTED_BLENDED,
        },
      },
    )
    .unwrap();
  return world;
}

async function renderBeaconFrame(
  renderPlugins: readonly unknown[],
  size = 96,
): Promise<{
  readonly centerPixel: readonly [number, number, number, number];
  readonly format: string;
  readonly oitActive: boolean;
  readonly errors: readonly unknown[];
  readonly inspection: ReturnType<
    Awaited<ReturnType<typeof createBeaconRenderer>>['renderer']['inspect']
  >;
}> {
  const { target, renderer, host } = await createBeaconRenderer(renderPlugins, size);
  const errors: unknown[] = [];
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  try {
    const world = buildBeaconWorld();
    const attached = renderer.attach(world);
    if (!attached.ok) throw new Error(JSON.stringify(attached.error));
    const lease = attached.value;
    try {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      await drawReadyFrame(renderer, { source: lease }, ['final-display']);
      const frame = await drawReadyFrame(renderer, { source: lease }, ['final-display']);
      const observed = await renderer.observe(frame, { include: ['final-display'] });
      if (!observed.ok) throw new Error(JSON.stringify(observed.error));
      const image = observed.value.observations?.find((o) => o.domain === 'final-display');
      if (image === undefined) throw new Error('Missing final-display observation');
      return {
        centerPixel: readSrgbPixel(image.bytes, image.metadata, size >> 1, size >> 1),
        format: image.metadata.format,
        oitActive: host.getSubsystemsStatus().oitActive,
        errors,
        inspection: renderer.inspect(),
      };
    } finally {
      lease.dispose();
    }
  } finally {
    unsubscribe();
    await renderer.dispose();
    target.destroy();
  }
}

const BEACON_SOURCE = {
  'assets/beacon.ts': [
    "import { Camera, TRANSPARENCY_WEIGHTED_BLENDED } from '@forgeax/engine/render';",
    'export const cam = { component: Camera, data: { transparency: TRANSPARENCY_WEIGHTED_BLENDED } };',
  ].join('\n'),
};

it('activates volumetric clouds and renders non-zero cloud pixels through DevKit-selected plugins', {
  timeout: 180_000,
}, async () => {
  const projectRoot = makeTempProject({
    'assets/sky.ts': [
      "import { Atmosphere, Camera, DirectionalLight, VolumetricCloudLayer } from '@forgeax/engine/render';",
      'export const sky = [Atmosphere, Camera, DirectionalLight, VolumetricCloudLayer];',
    ].join('\n'),
  });
  const selection = selectDemandedRenderPlugins(projectRoot, { target: 'browser' });
  expect(selection.plugins).toContain('clouds');
  expect(selection.plugins).toContain('cloud-sync');

  const plugins = await loadSelectedPlugins(selection);
  const size = 64;
  const target = offscreenCanvas(size);
  const built = await createKernelCompatRenderer(target.canvas, {
    renderPlugins: plugins as never,
    standardProfile: { ...DEFAULT_STANDARD_PROFILE },
    bundler: { shaderManifestUrl: manifestUrl },
  });
  if (!built.ok) {
    target.destroy();
    throw new Error(JSON.stringify(built.error));
  }
  const { renderer } = built.value;
  const { assets, material } = await constantVolume(0.003, [0.002, 0, 0]);
  try {
    const world = new World({ assets });
    world
      .spawn({
        component: DirectionalLight,
        data: { direction: [-0.3, -0.75, -0.5], color: [1, 1, 1], intensity: 2 },
      })
      .unwrap();
    world.spawn({ component: Atmosphere, data: {} }).unwrap();
    const eye: [number, number, number] = [0, 100, 0];
    world
      .spawn(
        {
          component: Transform,
          data: {
            pos: eye,
            quat: quat.fromLookAt(quat.create(), eye, [0, 1200, -4000], [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 30000 }),
        },
      )
      .unwrap();
    const attached = renderer.attach(world);
    if (!attached.ok) throw new Error(JSON.stringify(attached.error));
    const lease = attached.value;
    try {
      const renderFinal = async (frames: number) => {
        for (let i = 0; i < frames; i++) {
          world.update(1 / 60).unwrap();
          propagateTransforms(world).unwrap();
          const last = i === frames - 1;
          const frame = await drawReadyFrame(
            renderer,
            { source: lease },
            last ? ['final-display'] : undefined,
          );
          if (!last) continue;
          const obs = await renderer.observe(frame, { include: ['final-display'] });
          if (!obs.ok) throw new Error(JSON.stringify(obs.error));
          const img = obs.value.observations?.find((o) => o.domain === 'final-display');
          if (img === undefined) throw new Error('Missing final-display observation');
          return img;
        }
        throw new Error('unreachable');
      };

      const offImg = await renderFinal(2);
      const offEntry = renderer
        .inspect()
        .featureDiagnostics.find((row) => row.identity === 'kernel.cloud-layer') as
        | { status: string; inspection: { active: boolean } }
        | undefined;
      expect(offEntry).toMatchObject({ status: 'disabled', inspection: { active: false } });

      world
        .spawn({
          component: VolumetricCloudLayer,
          data: {
            enabled: true,
            material,
            bottomMeters: 800,
            thicknessMeters: 2500,
          },
        })
        .unwrap();
      const onImg = await renderFinal(6);
      const onEntry = renderer
        .inspect()
        .featureDiagnostics.find((row) => row.identity === 'kernel.cloud-layer') as
        | {
            status: string;
            inspection: {
              active: boolean;
              issue?: { kind: string };
              feature?: {
                active: boolean;
                programCount: number;
                views: Readonly<Record<string, unknown>>;
                lastError?: unknown;
              };
            };
          }
        | undefined;
      expect(onEntry?.status).toBe('active');
      expect(onEntry?.inspection.active).toBe(true);
      expect(onEntry?.inspection.issue).toBeUndefined();
      expect(onEntry?.inspection.feature?.active).toBe(true);
      expect(onEntry?.inspection.feature?.programCount).toBeGreaterThan(0);
      expect(Object.keys(onEntry?.inspection.feature?.views ?? {}).length).toBeGreaterThan(0);
      expect(onEntry?.inspection.feature?.lastError).toBeUndefined();

      const delta = meanRgbDelta(
        offImg.bytes,
        onImg.bytes,
        size,
        offImg.metadata.bytesPerRow,
        onImg.metadata.bytesPerRow,
      );
      expect(delta, JSON.stringify({ delta, cloud: onEntry })).toBeGreaterThan(0.5);
    } finally {
      lease.dispose();
    }
  } finally {
    await renderer.dispose();
    assets.dispose();
    target.destroy();
  }
});

it('auto-selects oitPlugin for TRANSPARENCY_WEIGHTED_BLENDED and renders queue 3000 cyan geometry', {
  timeout: 180_000,
}, async () => {
  const projectRoot = makeTempProject(BEACON_SOURCE);
  const selection = selectDemandedRenderPlugins(projectRoot, { target: 'browser' });
  expect(selection.plugins).toContain('oit');

  const plugins = await loadSelectedPlugins(selection);
  const result = await renderBeaconFrame(plugins);
  expect(result.errors).toEqual([]);
  expect(result.oitActive).toBe(true);
  expect(result.inspection.transparency).toMatchObject({
    requested: 'weighted-blended',
    resolved: 'weighted-blended',
    accumulatedDrawCount: 1,
  });
  expect(result.inspection.perFramePassNames).toEqual(
    expect.arrayContaining(['oit-accumulate', 'oit-composite']),
  );
  const [r, g, b] = result.centerPixel;
  expect(g, JSON.stringify(result.centerPixel)).toBeGreaterThan(40);
  expect(b, JSON.stringify(result.centerPixel)).toBeGreaterThan(40);
  expect(r, JSON.stringify(result.centerPixel)).toBeLessThan(g);
});

it('falls back to sorted transparent queue without dropping queue 3000 geometry when oitPlugin is omitted', {
  timeout: 180_000,
}, async () => {
  const projectRoot = makeTempProject(BEACON_SOURCE);
  const selection = selectDemandedRenderPlugins(projectRoot, { target: 'browser' });
  expect(selection.plugins).toContain('oit');

  const pluginsWithoutOit = await loadSelectedPlugins(selection, new Set(['forgeax.render.oit']));
  const result = await renderBeaconFrame(pluginsWithoutOit);
  expect(result.errors).toEqual([]);
  expect(result.oitActive).toBe(false);
  expect(result.inspection.transparency).toMatchObject({
    requested: 'weighted-blended',
    accumulatedDrawCount: 0,
    sortedDrawCount: 1,
  });
  expect(result.inspection.perFramePassNames).not.toContain('oit-accumulate');
  expect(
    result.inspection.perFramePassNames.some(
      (name) => name === 'transparent' || name === 'standard-forward-transparent',
    ),
    JSON.stringify(result.inspection.perFramePassNames),
  ).toBe(true);
  const [r, g, b] = result.centerPixel;
  expect(g, JSON.stringify(result.centerPixel)).toBeGreaterThan(40);
  expect(b, JSON.stringify(result.centerPixel)).toBeGreaterThan(40);
  expect(r, JSON.stringify(result.centerPixel)).toBeLessThan(g);
});
