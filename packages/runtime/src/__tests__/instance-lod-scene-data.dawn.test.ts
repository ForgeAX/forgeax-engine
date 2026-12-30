import { createMaterialLoader } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createMeshBuilder, createPlaneGeometry } from '@forgeax/engine-geometry';
import { validateCookedMaterialRecord } from '@forgeax/engine-pack';
import { AssetGuid, definePackageId } from '@forgeax/engine-pack/source';
import {
  ANTIALIAS_TEMPORAL_UPSCALER,
  Camera,
  DirectionalLight,
  Instances,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import { buildFrameModel, decodeTape, type WorkEntry } from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { type MaterialAsset, standardSurfaceParameters } from '@forgeax/engine-types';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { publishRuntimeAssets } from '../../../assets-runtime/src/__tests__/fixtures/runtime-publication';
import { createMaterialPackCooker } from '../../../shader-compiler/src/material/pack-cooker';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { testAssets } from './helpers/runtime-assets';
import { value } from './lod-transition.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());
const SIZE = 128;

/** A Pack-cooked Standard is content-addressed: its program has no recognisable name. */
async function cookedForwardOnlyStandard(
  host: Awaited<ReturnType<typeof constructRuntimeRendererHost>> extends { value: infer H }
    ? H
    : never,
) {
  const packageId = definePackageId('019fca53-7400-7000-8000-0000000000a7');
  const guid = AssetGuid.format(AssetGuid.derive(packageId, 'material/forward-only'));
  // Only a Forward pass: the material shades in the forward lane of the Deferred
  // path, so Deferred + TemporalUpscaler writes its scene data in `standard-scene-data`.
  const source: MaterialAsset = {
    kind: 'material',
    colorSpace: 'linear',
    parameters: standardSurfaceParameters([]),
    values: { baseColor: [0.6, 0.7, 0.5, 1], metallic: 0, roughness: 0.8 },
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
  };
  const cooker = createMaterialPackCooker([], { profile: 'webgpu-storage' });
  const cooked = await cooker.cook({ guid, source, table: { [guid]: source } });
  const record = validateCookedMaterialRecord(
    (cooked.payload as { cooked: unknown }).cooked,
  ).unwrap();
  const ready = await createMaterialLoader({
    loadPublication: async () => ({ guid, record, artifacts: cooked.artifacts }),
    loadReference: async () => true,
  }).load({ guid, specializationKey: record.specializationKey ?? '' });
  if (ready.status !== 'Ready') throw new Error(JSON.stringify(ready));
  publishRuntimeAssets(host.assets, [{ guid, asset: cooked.payload as MaterialAsset }]);
  return (await host.assets.load(guid, 'material')).unwrap();
}

function plane(segments: number) {
  const base = createPlaneGeometry(2, 2, segments, segments).unwrap();
  if (base.indices === undefined) throw new Error('Missing indexed LOD fixture plane');
  return createMeshBuilder({ attributes: base.attributes, indices: base.indices }).build().unwrap();
}

function fragmentEntry(work: WorkEntry): string | null {
  return work.pipeline.shaders.find((shader) => shader.stage === 'fragment')?.entryPoint ?? null;
}

function drawAddress(work: WorkEntry): string {
  const call = work.drawCall as Record<string, unknown>;
  return work.kind === 'drawIndexedIndirect'
    ? `${String(call.indirectBufferHandleId)}@${String(call.indirectOffset)}`
    : `${work.kind}:${String(call.indexCount)}x${String(call.instanceCount)}`;
}

// HISM draws every mesh pass of an instanced LOD chain from one per-instance
// LOD selection. The Deferred + TemporalUpscaler scene-data producer drew a cooked forward-only
// chain as one direct draw at LOD0 for every instance, under the colour pass's
// GPU-selected levels: 111 ms against 2.7 ms for the same forest split by distance.
it('draws the scene-data pass of a cooked instanced LOD chain from the GPU LOD selection', {
  timeout: 180_000,
}, async () => {
  const target = offscreenCanvas(SIZE);
  const recorder = attachRecorder(webgpu).unwrap();
  const host = value(
    await constructRuntimeRendererHost(
      target.canvas,
      { rhi: recorder.backend.rhi },
      { shaderManifestUrl: manifestUrl },
    ),
  );
  const { renderer, assets } = host;
  const profile = renderer.inspect().profile;
  const errors: unknown[] = [];
  const off = renderer.subscribe((event) => {
    if (event.kind === 'error') errors.push(event.error);
  });
  try {
    value(
      renderer.setProfile({
        ...profile,
        renderPath: 'deferred',
        ambientOcclusion: { enabled: false },
      }),
    );
    const material = await cookedForwardOnlyStandard(host);
    const world = new World({ assets });
    const lease = value(renderer.attach(world));
    const lower = assets.create(plane(1)).unwrap();
    const lod0 = plane(8);
    const chain = testAssets(world)
      .create({ ...lod0, lods: [{ mesh: lower, screenSize: 0.5 }], lodHysteresis: 0 })
      .unwrap();
    // A near instance (LOD0) and a far, larger instance (LOD1) in one entity.
    world
      .spawn(
        { component: Transform, data: {} },
        { component: MeshFilter, data: { assetHandle: chain } },
        { component: MeshRenderer, data: { materials: [material] } },
        {
          component: Instances,
          data: {
            transforms: Float32Array.of(
              ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1.2, 0, 1, 1],
              ...[2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 11.55, 0, -35, 1],
            ),
          },
        },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 5] } },
        {
          component: Camera,
          data: {
            fov: Math.PI / 3,
            aspect: 1,
            near: 0.1,
            far: 100,
            antialias: ANTIALIAS_TEMPORAL_UPSCALER,
            tonemap: 1,
            bloom: 0,
            clearColor: [0, 0, 0, 1],
          },
        },
      )
      .unwrap();
    world
      .spawn({ component: DirectionalLight, data: { direction: [0, 0, -1], intensity: 3 } })
      .unwrap();
    const draw = () => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      return drawReadyFrame(renderer, { source: lease });
    };
    for (let frame = 0; frame < 4; frame++) await draw();
    const pending = recorder.captureFrame();
    (await recorder.frameBoundary()).unwrap();
    await draw();
    (await recorder.frameBoundary()).unwrap();
    const passes = renderer.inspect().perFramePassNames;
    expect(passes).toContain('standard-scene-data');
    const works = buildFrameModel(decodeTape((await pending).unwrap().bytes).unwrap()).works;
    const color = works.filter((work) => fragmentEntry(work) === 'fs_opaque').map(drawAddress);
    const sceneData = works
      .filter((work) => fragmentEntry(work) === 'fs_temporal')
      .map(drawAddress);
    const facts = JSON.stringify({ color, sceneData, passes });
    // The colour pass draws one indirect command per LOD level of the batch.
    expect(color.length, facts).toBe(2);
    expect(
      color.every((address) => address.includes('@')),
      facts,
    ).toBe(true);
    // Scene data consumes exactly those per-level compacted commands: no LOD0
    // direct draw of both instances.
    expect([...sceneData].sort(), facts).toEqual([...color].sort());
    expect(errors).toEqual([]);
    lease.dispose();
  } finally {
    off();
    value(renderer.setProfile(profile));
    value(await renderer.dispose());
  }
});
