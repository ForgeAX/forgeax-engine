import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry } from '@forgeax/engine-geometry';
import {
  ANTIALIAS_TAA,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  MeshFilter,
  MeshRenderer,
} from '@forgeax/engine-render';
import {
  bindingReadRequest,
  buildFrameModel,
  decodeTape,
  openReplayOnGpu,
  summarizePasses,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { shaderPublicationUrl } from './shader-manifest-url.fixture';

function value<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw result.error;
  return result.value;
}

it('keeps a tilted opaque surface covered across deferred TAA jitter phases without light shafts', async () => {
  const size = 64;
  const target = offscreenCanvas(size);
  const recorder = webgpu.attachRecorder(webgpu).unwrap();
  const host = value(
    await constructRuntimeRendererHost(
      target.canvas,
      {
        rhi: recorder.backend.rhi,
        standardProfile: {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'deferred',
          gbufferFormat: 'default',
          ambientOcclusion: { enabled: false },
        },
      },
      {
        shaderManifestUrl: shaderPublicationUrl(
          await buildEngineShaderTemplateManifest({ screenSsao: false }),
        ),
      },
    ),
  );
  const { renderer, assets } = host;
  try {
    value(await host.initialization);
    const world = new World({ assets });
    world
      .spawn({ component: DirectionalLight, data: { direction: [0, 0, -1], castShadow: false } })
      .unwrap();
    world
      .spawn(
        { component: Transform, data: { pos: [0, 0, 10] } },
        {
          component: Camera,
          data: {
            projection: 1,
            left: -1,
            right: 1,
            bottom: -1,
            top: 1,
            near: 0.1,
            far: 20,
            antialias: ANTIALIAS_TAA,
            bloom: 0,
          },
        },
      )
      .unwrap();
    // This plane projects beyond all four edges, including subpixel jitter. Its
    // oblique depth exposes any rounding mismatch across deferred TAA passes.
    const plane = world
      .spawn(
        {
          component: Transform,
          data: { quat: [0, Math.sin(0.6), 0, Math.cos(0.6)], scale: [1.95, 1.95, 1.95] },
        },
        {
          component: MeshFilter,
          data: { assetHandle: assets.create(createPlaneGeometry(4, 4, 16, 4).unwrap()).unwrap() },
        },
        {
          component: MeshRenderer,
          data: {
            materials: [
              assets
                .create(Materials.standard({ emissive: [0, 1, 0], emissiveIntensity: 1 }))
                .unwrap(),
            ],
          },
        },
      )
      .unwrap();
    // A one-sided back face cannot occlude the plane. A two-sided one must
    // still draw in front. Both exercise the same prepass at the same depth.
    const cardMesh = assets.create(createPlaneGeometry(0.5, 0.5).unwrap()).unwrap();
    const addCard = (x: number, cullMode: 'back' | 'none') => {
      const material = assets
        .create(
          Materials.standard({
            emissive: [1, 0, 0],
            emissiveIntensity: 1,
            renderState: { cullMode },
          }),
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [x, 0, 5], quat: [0, 1, 0, 0] } },
          { component: MeshFilter, data: { assetHandle: cardMesh } },
          { component: MeshRenderer, data: { materials: [material] } },
        )
        .unwrap();
    };
    const source = value(renderer.attach(world));
    const draw = () => {
      world.update(1 / 60).unwrap();
      propagateTransforms(world).unwrap();
      return drawReadyFrame(renderer, { source, geometryLane: 'direct' });
    };
    for (let i = 0; i < 8; i++) await draw();
    const phases = new Set<string>();
    const holes: number[] = [];
    const posesMatch: boolean[] = [];
    for (let f = 0; f <= 9; f++) {
      if (f === 8) {
        world
          .set(plane, Transform, {
            pos: [0.01, 0, 0],
            quat: [0, Math.sin(0.6), 0, Math.cos(0.6)],
            scale: [1.95, 1.95, 1.95],
          })
          .unwrap();
      }
      if (f === 9) {
        addCard(-0.5, 'back');
        addCard(0.5, 'none');
      }
      const pending = recorder.captureFrame();
      (await recorder.frameBoundary()).unwrap();
      await draw();
      (await recorder.frameBoundary()).unwrap();
      const tape = decodeTape((await pending).unwrap().bytes).unwrap();
      const model = buildFrameModel(tape);
      const passes = summarizePasses(model);
      expect(passes.some((p) => p.label?.startsWith('light-shaft-'))).toBe(false);
      // Clean Deferred 1x omits the redundant full depth prepass and runs
      // read-only AfterBasePass velocity (`standard-depth-velocity`) after GBuffer.
      expect(passes.some((p) => p.label === 'standard-depth-prepass')).toBe(false);
      const gbufferPassIdx = passes.findIndex((p) => p.label === 'standard-gbuffer');
      const velocityPassIdx = passes.findIndex((p) => p.label === 'standard-depth-velocity');
      expect(velocityPassIdx).toBeGreaterThan(gbufferPassIdx);
      const work = (name: string) => {
        const index = passes.find((p) => p.label === name)?.workRange?.[1];
        const w = index === undefined ? undefined : model.works[index];
        if (!w) throw Error(`Missing draw in ${name} ${passes.map((p) => p.label).join(',')}`);
        return w;
      };
      const gbuffer = work('standard-gbuffer');
      const taa = work('taa-resolve');
      const targetId = gbuffer.attachments?.colorViewHandleIds[0];
      if (!targetId) throw Error('Missing opaque color target');
      expect(renderer.inspect().temporal).toMatchObject({ mode: 'taa', historyValid: true });
      const readRequests = [
        { resourceId: targetId, workIndex: gbuffer.workIndex },
        bindingReadRequest(taa, 0, 8).unwrap(),
      ];
      if (f === 8) {
        const velocity = work('standard-depth-velocity');
        readRequests.push(
          bindingReadRequest(velocity, 0, 0).unwrap(),
          bindingReadRequest(gbuffer, 2, 0).unwrap(),
        );
      } else if (f < 8) {
        expect(passes[velocityPassIdx]?.workRange).toBeNull();
      }
      const replay = (await openReplayOnGpu(tape, navigator.gpu)).unwrap();
      try {
        const results = (await replay.replay.readAtWorks(readRequests)).unwrap();
        const read = (i: number) => {
          const item = results[i];
          if (!item) throw Error('Missing attachment');
          return item.unwrap();
        };
        const color = read(0);
        expect(color.format).toBe('rgba16float');
        const alpha = new DataView(
          color.bytes.buffer,
          color.bytes.byteOffset,
          color.bytes.byteLength,
        );
        expect(alpha.byteLength).toBe(size * size * 8);
        let missing = 0;
        for (let o = 6; o < alpha.byteLength; o += 8) if (alpha.getUint16(o, true) === 0) missing++;
        if (f === 9) {
          expect(missing).toBe(0);
          // The first GBuffer attachment holds emissive RGB and opacity.
          const rg = (x: number) => {
            const off = (32 * size + x) * 8;
            return [alpha.getUint16(off, true), alpha.getUint16(off + 2, true)];
          };
          expect(rg(16)).toEqual([0, 0x3c00]);
          expect(rg(48)).toEqual([0x3c00, 0]);
          continue;
        }
        const asFloats = (i: number) => {
          const { bytes: b } = read(i);
          return new Float32Array(b.buffer, b.byteOffset, b.length / 4);
        };
        if (f === 8) {
          expect(missing).toBe(0);
          // A single moving draw and one object row. The current model starts after
          // the three view-projection matrices in the AfterBasePass velocity uniform.
          const velModel = asFloats(2).subarray(48, 64);
          const object = asFloats(3).subarray(0, 16);
          posesMatch.push(velModel.length === 16 && velModel.every((v, i) => v === object[i]));
          continue;
        }
        holes.push(missing);
        phases.add(asFloats(1).slice(0, 2).join(','));
      } finally {
        (await replay.dispose()).unwrap();
      }
    }
    expect(phases.size).toBe(8);
    expect(holes).toEqual(Array(8).fill(0));
    expect(posesMatch).toEqual([true]);
  } finally {
    await renderer.dispose();
    target.destroy();
  }
}, 120_000);
