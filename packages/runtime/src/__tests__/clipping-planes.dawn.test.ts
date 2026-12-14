import { mkdirSync, writeFileSync } from 'node:fs';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { createDevImportTransport } from '../dev-import-transport';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { verifyClippingPlanes } from './clipping-planes.fixture';
import { startClippingPlanesServer } from './clipping-planes.server';
import { shaderManifestUrl } from './shader-manifest-url.fixture';
import { gbufferReplayIdentity, renderValue } from './standard-gbuffer-replay.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());
async function fixture(mode: 'local' | 'view') {
  let target: GPUTexture | undefined;
  const canvas = {
    width: 64,
    height: 64,
    getContext: () => ({
      configure(options: GPUCanvasConfiguration) {
        target?.destroy();
        target = options.device.createTexture({
          size: [64, 64],
          format: options.format,
          usage: 0x11,
          viewFormats: [options.format === 'bgra8unorm' ? 'bgra8unorm-srgb' : 'rgba8unorm-srgb'],
        });
      },
      unconfigure() {},
      getCurrentTexture: () => target,
    }),
  };
  const server = await startClippingPlanesServer(mode);
  const recorder = attachRecorder(webgpu).unwrap();
  const host = renderValue(
    await constructRuntimeRendererHost(
      canvas,
      { rhi: recorder.backend.rhi, ssrIdentity: gbufferReplayIdentity },
      { shaderManifestUrl: manifestUrl, importTransport: createDevImportTransport(server.binding) },
    ),
  );
  const directory = 'artifacts/clipping-planes/rhi-debug/dawn';
  host.assets.configureRuntimeBinding(server.binding);
  return {
    server,
    recorder,
    host,
    save(group: string, name: string, bytes: Uint8Array) {
      mkdirSync(`${directory}/${group}`, { recursive: true });
      writeFileSync(`${directory}/${group}/${name}`, bytes);
    },
    async dispose() {
      await server.close();
      renderValue(await host.renderer.dispose());
      target?.destroy();
      (await recorder.dispose()).unwrap();
    },
  };
}

it('verifies clipping color, depth, shadows and replay on fresh Dawn devices', {
  timeout: 120_000,
}, async () => {
  const f = await fixture('local');
  try {
    await verifyClippingPlanes(f.host.renderer, f.recorder, (name, bytes) =>
      f.save('view', name, bytes),
    );
    const handles = await Promise.all(
      f.server.guids.map(async (guid) => (await f.host.assets.load(guid, 'material')).unwrap()),
    );
    const materials = handles.map((handle) => f.host.assets.read(handle).unwrap());
    for (const material of materials) expect(material.values?.clippingControl).toBeDefined();
    f.save('', 'materials.json', new TextEncoder().encode(JSON.stringify(materials)));
    await verifyClippingPlanes(
      f.host.renderer,
      f.recorder,
      (name, bytes) => f.save('material', name, bytes),
      { assets: f.host.assets, handles },
    );
  } finally {
    await f.dispose();
  }
});

it('selects view clipping per camera for one cooked opaque material through color, depth, shadows and replay', {
  timeout: 120_000,
}, async () => {
  const started = performance.now();
  const f = await fixture('view');
  try {
    const material = (await f.host.assets.load(f.server.viewMaterialGuid, 'material')).unwrap();
    expect(f.host.assets.read(material).unwrap().values?.clippingControl).toBeUndefined();
    const projection = f.host.assets.getMaterialProjection(material).unwrap();
    const programs =
      projection?.passes
        .flatMap((pass) => pass.programs)
        .filter(
          (program) =>
            program.context.pipeline !== 'ray' &&
            program.context.viewClipping !== true &&
            program.context.lodCoverage !== true &&
            program.context.inlineReflection !== true,
        ) ?? [];
    expect(programs.length).toBeGreaterThan(0);
    const families = programs.map((program) => ({
      key: program.specializationKey,
      context: program.context,
      address: program.address,
      variants: f.host.assets.shaderRegistry
        .materialShaderManifestEntry(program.specializationKey)
        ?.variants.map((variant) => variant.defines),
    }));
    f.save('cooked-view', 'programs.json', new TextEncoder().encode(JSON.stringify(families)));
    for (const family of families) {
      const lod =
        family.context.pipeline !== 'ray' &&
        family.context.capability !== 'uniform-fallback' &&
        (family.context.geometry === 'mesh' || family.context.pass === 'shadow');
      // A forward colour family also carries the inline-reflection sibling of
      // each coverage form; shadow and depth families never do.
      const reflects = family.variants?.some((variant) => 'FORWARD_INLINE_SSR' in variant) === true;
      if (reflects) expect(family.context.pass).not.toBe('shadow');
      const masks = Array.from({ length: (lod ? 4 : 2) * (reflects ? 2 : 1) }, (_, index) => index);
      const expected = masks.map((index) => {
        const mask = lod ? index : ((index & 1) << 1) | ((index & 2) << 1);
        return {
          CLIPPING_PLANES: (mask & 2) !== 0,
          ...(lod ? { LOD_DITHER: (mask & 1) !== 0 } : {}),
          ...(reflects ? { FORWARD_INLINE_SSR: (mask & 4) !== 0 } : {}),
        };
      });
      expect(family.variants).toHaveLength(expected.length);
      expect(family.variants).toEqual(expect.arrayContaining(expected));
    }
    const readyMs = Math.round(performance.now() - started);
    await verifyClippingPlanes(
      f.host.renderer,
      f.recorder,
      (name, bytes) => f.save('cooked-view', name, bytes),
      {
        assets: f.host.assets,
        handles: Array.from({ length: 5 }, () => material),
        viewClipping: true,
      },
    );
    f.save(
      'cooked-view',
      'timings.json',
      new TextEncoder().encode(
        JSON.stringify({ readyMs, verifiedMs: Math.round(performance.now() - started) }),
      ),
    );
  } finally {
    await f.dispose();
  }
});
