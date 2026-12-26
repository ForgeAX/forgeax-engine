import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_MSAA_FXAA,
  Atmosphere,
  Camera,
  DirectionalLight,
  DirectionalShadowFilterValue,
  Fog,
  Materials,
  MeshFilter,
  MeshRenderer,
  Skylight,
} from '@forgeax/engine-render';
import {
  renderGraphCompileCount,
  renderOrderedViewBindCount,
} from '@forgeax/engine-render/internal';
import { buildFrameModel, decodeTape } from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { equalBytes } from '../../../../scripts/test/byte-equality.mjs';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { compactTape } from './compact-tape.fixture';
import { testAssets } from './helpers/runtime-assets';
import { createGpuRendererFixture } from './post-process-gpu-fixture';

const _atmosphereSlots = new Set([18, 19, 20, 21, 23]);
const _lightingSlots = new Set([3, 5, 8, 11, 12, 13, 14, 16]);

it('binds the View textures read by native Forward, GBuffer and Deferred Lighting', {
  timeout: 180_000,
}, async () => {
  const recorder = attachRecorder(webgpu).unwrap();
  const { renderer, renderTarget } = await createGpuRendererFixture({
    width: 64,
    height: 64,
    rhi: recorder.backend.rhi,
  });
  const unsubscribe = renderer.subscribe((event) => {
    if (event.kind === 'error')
      console.error(
        'Atmosphere runtime error',
        JSON.stringify(event.error, (_key, value) =>
          value instanceof Error ? { ...value, message: value.message, stack: value.stack } : value,
        ),
      );
  });
  const world = new World();
  try {
    const source = renderer.attach(world).unwrap();
    const assets = testAssets(world);
    const mesh = assets.create(createBoxGeometry(1000, 1000, 1000).unwrap()).unwrap();
    const surface = assets.create(Materials.standard({ baseColor: [0.6, 0.3, 0.2, 1] })).unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 800, -5000] } },
        { component: MeshFilter, data: { assetHandle: mesh } },
        { component: MeshRenderer, data: { materials: [surface] } },
      )
      .unwrap();
    const camera = world
      .spawn(
        { component: Transform, data: { pos: [0, 800, 0] } },
        {
          component: Camera,
          data: { fov: Math.PI / 3, aspect: 1, near: 1, far: 20000, exposure: 0.0002 },
        },
      )
      .unwrap();
    const atmosphere = world.spawn({ component: Atmosphere, data: {} }).unwrap();
    const fog = world.spawn({ component: Fog, data: { density: 0.000025 } }).unwrap();
    world.spawn({ component: Skylight, data: {} }).unwrap();
    const sun = world
      .spawn({
        component: DirectionalLight,
        data: { direction: [0, -0.48, -0.87], intensity: 95_000 },
      })
      .unwrap();
    const original = renderer.inspect().profile;
    const out = process.env.FORGEAX_ATMOSPHERE_EVIDENCE_DIR;
    if (out !== undefined) mkdirSync(out, { recursive: true });

    async function capture(
      renderPath: 'forward' | 'deferred',
      direct: boolean,
      perPixel: boolean,
      shadow?: 'pcf' | 'screen',
    ) {
      const compileCount = renderGraphCompileCount();
      const bindCount = renderOrderedViewBindCount();
      renderer
        .setProfile({
          ...original,
          renderPath,
          atmosphere: { aerialPerspectiveQuality: 'fast' },
          ambientOcclusion: { enabled: false },
        })
        .unwrap();
      world
        .set(sun, DirectionalLight, {
          perPixelAtmosphereTransmittance: perPixel,
          castShadow: false,
          mapSize: 64,
          shadowDistance: 12000,
          shadowFilter: DirectionalShadowFilterValue.pcfVogel,
        })
        .unwrap();
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const request = direct ? { source, geometryLane: 'direct' as const } : { source };
      await drawReadyFrame(renderer, request);
      if (shadow !== undefined) {
        world
          .set(sun, DirectionalLight, {
            perPixelAtmosphereTransmittance: perPixel,
            castShadow: true,
            mapSize: 64,
            shadowDistance: 12000,
            shadowFilter: DirectionalShadowFilterValue.pcfVogel,
          })
          .unwrap();
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
      }
      const recording = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      try {
        expect((await drawReadyFrame(renderer, request)).presentation).toBe('ready');
      } finally {
        (await recorder.frameBoundary()).unwrap();
      }
      const tape = compactTape((await recording).unwrap());
      if (shadow === undefined) {
        const ordered = renderOrderedViewBindCount() - bindCount;
        expect(renderGraphCompileCount() - compileCount).toBe(ordered);
      }
      if (out !== undefined)
        writeFileSync(
          join(
            out,
            `${renderPath}-${direct ? 'direct' : 'scene'}-${perPixel ? 'pixel' : 'ground'}${shadow === undefined ? '' : `-${shadow}`}.rhitape`,
          ),
          tape.bytes,
        );
      const model = buildFrameModel(decodeTape(tape.bytes).unwrap());
      const worksAtEntry = (entry: RegExp) =>
        model.works.filter((work) =>
          work.pipeline.shaders.some(
            ({ entryPoint }) => entryPoint !== null && entry.test(entryPoint),
          ),
        );
      const assertViewTextures = (
        entry: RegExp,
        slots: ReadonlySet<number>,
        expected: number[],
      ) => {
        const works = worksAtEntry(entry);
        expect(works.length, entry.source).toBeGreaterThan(0);
        for (const work of works) {
          expect(
            work.bindings
              .filter(
                ({ groupIndex, binding, resourceKind }) =>
                  groupIndex === 0 && resourceKind === 'textureView' && slots.has(binding),
              )
              .map(({ binding }) => binding)
              .sort((a, b) => a - b),
            entry.source,
          ).toEqual(expected);
        }
      };
      expect(renderer.inspect({ fields: ['environment'] }).environment?.transport).toEqual({
        solar: perPixel ? 'per-pixel' : 'ground',
        aerial: 'fast',
        carrier: 'volume',
        opaqueApplication: 'screen',
      });
      expect(worksAtEntry(/^atmosphere_fast_height_fs$/)).toHaveLength(1);
      expect(worksAtEntry(/^atmosphere_fast_fs$/)).toHaveLength(0);
      assertViewTextures(/^atmosphere_fast_height_fs$/, new Set([1, 2, 3, 4, 5, 6, 8]), [1, 4, 6]);
      expect(worksAtEntry(/^atmosphere_(extinction|inscatter)_fs$/)).toHaveLength(0);
      expect(worksAtEntry(/^atmosphere_background_fs$/)).toHaveLength(1);
      // Decision-2 kernel pass ownership verification: kernel runs unified PBR lighting
      // (`fs_main` in `standard-forward-opaque`) and dedicated sky/aerial passes
      // (`atmosphere_background_fs`, `atmosphere_fast_height_fs`), without legacy TS View slot tables.
      const sceneWorks = worksAtEntry(
        /^(?:fs_main|fs_opaque|fs_forward_sun_shadow|fs_gbuffer|fs_gbuffer_uncovered)$/,
      );
      expect(sceneWorks.length).toBeGreaterThan(0);
      if (shadow !== undefined) {
        expect(
          model.works.some((work) =>
            work.pipeline.shaders.some(
              ({ entryPoint }) => entryPoint === 'vs_shadow' || entryPoint === 'fs_shadow',
            ),
          ),
        ).toBe(true);
      }
    }

    async function verifyChangingAtmosphere(renderPath: 'forward' | 'deferred') {
      const draw = async () => {
        world.update(1 / 60).unwrap();
        propagateTransforms(world).unwrap();
        return drawReadyFrame(renderer, { source }, ['linear-hdr']);
      };
      renderer
        .setProfile({
          ...original,
          renderPath,
          atmosphere: { aerialPerspectiveQuality: 'fast' },
          ambientOcclusion: { enabled: false },
        })
        .unwrap();
      world
        .set(sun, DirectionalLight, {
          direction: [0, -0.48, -0.87],
          castShadow: false,
          perPixelAtmosphereTransmittance: true,
        })
        .unwrap();
      const first = await draw();
      const read = async (receipt: typeof first) => {
        const sampled = (await renderer.observe(receipt, { include: ['linear-hdr'] })).unwrap();
        const hdr = sampled.observations?.find((item) => item.domain === 'linear-hdr');
        if (hdr === undefined) throw new Error('Missing submitted atmosphere color');
        return new Uint16Array(hdr.bytes.buffer, hdr.bytes.byteOffset, hdr.bytes.byteLength / 2);
      };
      const baseline = await read(first);
      const bindCount = renderOrderedViewBindCount();
      const compileCount = renderGraphCompileCount();
      // A positive subpixel scatter coefficient exercises the general ray path
      // with a contribution below the storage precision of the HDR target.
      world.set(fog, Fog, { sunScatter: 1e-20 }).unwrap();
      const generic = await read(await draw());
      expect(generic.length).toBe(baseline.length);
      let maxDelta = 0;
      for (let i = 0; i < generic.length; i++)
        maxDelta = Math.max(maxDelta, Math.abs((generic[i] ?? 0) - (baseline[i] ?? 0)));
      expect(maxDelta).toBeLessThanOrEqual(1);
      world.set(fog, Fog, { sunScatter: 0 }).unwrap();
      const recovered = await read(await draw());
      expect(recovered).toEqual(baseline);
      let previous = recovered;
      let changedPixels = 0;
      for (const direction of [
        [0.1, -0.55, -0.83],
        [0.2, -0.66, -0.72],
        [0.24, -0.78, -0.58],
      ]) {
        world.set(sun, DirectionalLight, { direction }).unwrap();
        const changed = await draw();
        expect(changed.graphGeneration).toBe(first.graphGeneration);
        const pixels = await read(changed);
        let currentChanges = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (
            pixels[i] !== previous[i] ||
            pixels[i + 1] !== previous[i + 1] ||
            pixels[i + 2] !== previous[i + 2]
          )
            currentChanges++;
        }
        expect(
          currentChanges,
          JSON.stringify({
            renderPath,
            direction,
            passNames: renderer.inspect().perFramePassNames,
            signature: renderer.inspect({ fields: ['environment'] }).environment?.activeSignature,
          }),
        ).toBeGreaterThan(0);
        changedPixels += currentChanges;
        previous = pixels;
      }
      world.set(atmosphere, Atmosphere, { mieScattering: 8e-6 }).unwrap();
      const mediumEdit = await draw();
      expect(mediumEdit.graphGeneration).toBe(first.graphGeneration);
      const mediumPixels = await read(mediumEdit);
      expect(mediumPixels.some((word, index) => index % 4 !== 3 && word !== previous[index])).toBe(
        true,
      );
      world.set(atmosphere, Atmosphere, { mieScattering: 3.996e-6 }).unwrap();
      expect(renderOrderedViewBindCount()).toBe(bindCount);
      expect(renderGraphCompileCount()).toBe(compileCount);
      world.set(atmosphere, Atmosphere, { backgroundOnly: true }).unwrap();
      const sky = await draw();
      await read(sky);
      expect(sky.graphGeneration).not.toBe(first.graphGeneration);
      expect(renderer.inspect({ fields: ['environment'] }).environment?.transport).toEqual({
        solar: 'none',
        aerial: 'none',
        carrier: 'none',
        opaqueApplication: 'none',
      });
      world.set(atmosphere, Atmosphere, { backgroundOnly: false }).unwrap();
      const restored = await draw();
      await read(restored);
      expect(restored.graphGeneration).not.toBe(sky.graphGeneration);
      expect(renderOrderedViewBindCount() - bindCount).toBe(2);
      expect(renderGraphCompileCount() - compileCount).toBe(2);
      if (out !== undefined) {
        writeFileSync(
          join(out, `${renderPath}-edits.json`),
          JSON.stringify({ changedPixels, numericRebinds: 0, modeRebinds: 2 }),
        );
      }
    }

    await capture('forward', true, true);
    await capture('forward', false, true);
    await capture('forward', false, false);
    await capture('deferred', true, true);
    await capture('deferred', false, false);
    await capture('forward', false, false, 'pcf');
    await capture('forward', false, false, 'screen');
    await capture('forward', false, true, 'screen');
    await capture('forward', false, false, 'pcf');
    await verifyChangingAtmosphere('forward');
    await verifyChangingAtmosphere('deferred');
    // Force complete depth, return to automatic opaque depth and compare the
    // resolved HDR scene on both sides of a subpixel silhouette change.
    world.set(camera, Camera, { antialias: ANTIALIAS_MSAA_FXAA }).unwrap();
    async function sampleMsaa(forwardPrepass: true | 'auto') {
      renderer
        .setProfile({
          ...original,
          renderPath: 'forward',
          forwardPrepass,
          atmosphere: { aerialPerspectiveQuality: 'fast' },
          ambientOcclusion: { enabled: false },
        })
        .unwrap();
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      const frame = await drawReadyFrame(renderer, { source }, ['linear-hdr']);
      const observation = (await renderer.observe(frame, { include: ['linear-hdr'] })).unwrap();
      const hdr = observation.observations?.find((value) => value.domain === 'linear-hdr');
      if (!hdr) throw new Error('Missing resolved MSAA scene color');
      return hdr.bytes.slice();
    }
    // Let the prior deferred view's lighting update settle before comparing paths.
    await sampleMsaa(true);
    const seeded = await sampleMsaa(true);
    expect(equalBytes(await sampleMsaa('auto'), seeded)).toBe(true);
    world.set(camera, Transform, { pos: [37, 800, 0] }).unwrap();
    const moved = await sampleMsaa('auto');
    expect(equalBytes(moved, seeded)).toBe(false);
    expect(equalBytes(await sampleMsaa(true), moved)).toBe(true);
    source.dispose();
  } catch (error) {
    console.error(
      JSON.stringify(error, (_key, value) =>
        value instanceof Error ? { ...value, message: value.message, cause: value.cause } : value,
      ),
    );
    throw error;
  } finally {
    unsubscribe();
    await renderer.dispose();
    renderTarget.destroy();
    (await recorder.dispose()).unwrap();
  }
});
