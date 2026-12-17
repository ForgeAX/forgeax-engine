import { mkdirSync, writeFileSync } from 'node:fs';
import {
  buildFrameModel,
  decodeTape,
  type EncodedTape,
  openReplay,
  summarizeFrame,
} from '@forgeax/engine-rhi-debug';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { deviceOptionsForAdapter } from '../../../render/src/assembly/device-feature-admission';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import {
  assertContactShadowEvidence,
  CONTACT_DARKEN_EPSILON,
  CONTACT_SHADOW_SIZE,
  luminanceRgba16f,
  verifyContactShadow,
} from './contact-shadow.fixture';
import { deltaPng, luminancePng, offscreenCanvas } from './hdr-evidence.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const manifestUrl = shaderManifestUrl(
  await buildEngineShaderTemplateManifest({ pointShadows: true }),
);
const directory = 'artifacts/contact-shadow';

function writeLuminancePng(name: string, luminance: Float32Array, size: number) {
  writeFileSync(`${directory}/${name}.png`, luminancePng(luminance, size));
}

function writeDeltaPng(name: string, off: Float32Array, on: Float32Array, size: number) {
  writeFileSync(`${directory}/${name}.png`, deltaPng(off, on, size));
}

it('contact shadows darken only the anti-light contact band and replay from RHI Debug', {
  timeout: 180_000,
}, async () => {
  const size = CONTACT_SHADOW_SIZE;
  const target = offscreenCanvas(size);
  const recorder = attachRecorder(webgpu).unwrap();
  const host = await constructRuntimeRendererHost(
    target.canvas,
    { rhi: recorder.backend.rhi },
    { shaderManifestUrl: manifestUrl },
  );
  if (!host.ok) throw new Error(JSON.stringify(host.error));
  mkdirSync(directory, { recursive: true });
  const tapes = new Map<'off' | 'on', EncodedTape>();
  try {
    const evidence = await verifyContactShadow(host.value.renderer, {
      recorder,
      capture(tape, label) {
        tapes.set(label, tape);
        writeFileSync(`${directory}/deferred-${label}.rhitape`, tape.bytes);
      },
      image(name, observation) {
        writeLuminancePng(
          `live-${name}`,
          luminanceRgba16f(observation.bytes, size, size, observation.metadata.bytesPerRow),
          size,
        );
      },
    });
    writeDeltaPng('live-deferred-delta', evidence.deferredOff, evidence.deferredOn, size);
    assertContactShadowEvidence(evidence);

    // RHI Debug: verify either the inline deferred lighting shader or the
    // kernel conditional contact-shadow mask pass carries directionalContactShadow,
    // and replay the lit HDR output on a fresh device.
    const models = new Map(
      [...tapes].map(([label, tape]) => [label, buildFrameModel(decodeTape(tape.bytes).unwrap())]),
    );
    const topology = (label: 'off' | 'on') => {
      const model = models.get(label);
      if (model === undefined) throw new Error(`missing ${label} capture`);
      return model.works.map((work) => ({
        draw: work.drawCall.kind,
        shaders: work.pipeline.shaders.map((shader) => shader.entryPoint),
      }));
    };
    const onModel = models.get('on');
    const isLegacyInlineDeferred =
      onModel?.works.some((work) =>
        work.pipeline.shaders.some(
          (shader) =>
            shader.entryPoint === 'fs_standard_deferred' &&
            shader.source?.includes('directionalContactShadow'),
        ),
      ) === true;
    if (isLegacyInlineDeferred) {
      expect(topology('on')).toEqual(topology('off'));
    } else {
      // Kernel conditionally allocates the contact-shadow mask pass (reusing GBuffer mainDepth)
      // only when enabled; stripping contact-shadow mask work(s) must match the 'off' topology identically.
      const contactMaskIndices = new Set<number>();
      onModel?.works.forEach((work, index) => {
        if (
          work.pipeline.shaders.some((shader) =>
            shader.source?.includes('directionalContactShadow'),
          )
        ) {
          contactMaskIndices.add(index);
        }
      });
      expect(contactMaskIndices.size).toBeGreaterThan(0);
      const onTopoWithoutContact = topology('on').filter(
        (_, index) => !contactMaskIndices.has(index),
      );
      expect(onTopoWithoutContact).toEqual(topology('off'));
    }
    const replayed: Record<string, Float32Array> = {};
    const adapter = (await webgpu.rhi.requestAdapter()).unwrap();
    const device = (await adapter.requestDevice(deviceOptionsForAdapter(adapter))).unwrap();
    for (const [label, tape] of tapes) {
      const decoded = decodeTape(tape.bytes).unwrap();
      const model = buildFrameModel(decoded);
      writeFileSync(
        `${directory}/deferred-${label}-summary.json`,
        JSON.stringify({ digest: tape.digest, ...summarizeFrame(model) }, null, 2),
      );
      let work = model.works.find((candidate) =>
        candidate.pipeline.shaders.some((shader) => shader.entryPoint === 'fs_standard_deferred'),
      );
      if (work !== undefined && isLegacyInlineDeferred) {
        const source = work.pipeline.shaders.find((shader) => shader.stage === 'fragment')?.source;
        expect(source).toContain('directionalContactShadow');
        writeFileSync(`${directory}/lighting-${label}.wgsl`, source ?? '');
      } else {
        if (label === 'on') {
          const contactMaskWork = model.works.find((candidate) =>
            candidate.pipeline.shaders.some((shader) =>
              shader.source?.includes('directionalContactShadow'),
            ),
          );
          expect(contactMaskWork).toBeDefined();
          const csSource = contactMaskWork?.pipeline.shaders.find(
            (shader) => shader.stage === 'fragment',
          )?.source;
          writeFileSync(`${directory}/lighting-${label}.wgsl`, csSource ?? '');
        }
        if (work === undefined) {
          // Select the final opaque scene draw writing linear HDR (rgba16float) before tonemap.
          const hdrSceneDraws = model.works.filter(
            (candidate) =>
              candidate.drawCall.kind === 'drawIndexed' &&
              (candidate.attachments?.colorViewHandleIds.length ?? 0) === 1 &&
              candidate.pipeline.shaders.some((shader) => shader.stage === 'fragment'),
          );
          work = hdrSceneDraws[hdrSceneDraws.length - 1];
        }
      }
      if (work === undefined) throw new Error('missing deferred lighting work');
      const replay = (
        await openReplay(decoded, { device, createShaderModule: webgpu.createShaderModule })
      ).unwrap();
      try {
        const inspected = (await replay.inspectWork(work.workIndex, ['pixels'])).unwrap();
        const attachment = inspected.attachment;
        expect(attachment?.format).toBe('rgba16float');
        if (attachment === undefined) throw new Error('missing replay lighting output');
        replayed[label] = luminanceRgba16f(attachment.bytes, size, size);
        writeLuminancePng(`replay-deferred-${label}`, replayed[label], size);
      } finally {
        (await replay.dispose()).unwrap();
      }
    }
    const replayOn = replayed.on;
    const replayOff = replayed.off;
    if (replayOn === undefined || replayOff === undefined) throw new Error('missing replay images');
    writeDeltaPng('replay-deferred-delta', replayOff, replayOn, size);
    // The fresh-device replay must reproduce the same contact-shadow mask.
    let liveMask = 0;
    let agreeing = 0;
    for (let i = 0; i < size * size; i++) {
      const live = (evidence.deferredOff[i] ?? 0) - (evidence.deferredOn[i] ?? 0);
      const replay = (replayOff[i] ?? 0) - (replayOn[i] ?? 0);
      if (live <= CONTACT_DARKEN_EPSILON) continue;
      liveMask++;
      if (replay > CONTACT_DARKEN_EPSILON * 0.5) agreeing++;
    }
    expect(agreeing / liveMask).toBeGreaterThan(0.95);
    writeFileSync(
      `${directory}/evidence.json`,
      JSON.stringify(
        {
          backend: 'dawn',
          size,
          darkenedPixels: evidence.darkenedPixels,
          darkenedCentroid: evidence.darkenedCentroid,
          darkenedOnLightSide: evidence.darkenedOnLightSide,
          maxDarken: evidence.maxDarken,
          maxBrighten: evidence.maxBrighten,
          farFieldMaxDelta: evidence.farFieldMaxDelta,
          forwardMaxDelta: evidence.forwardMaxDelta,
          replayMaskAgreement: agreeing / liveMask,
          tapes: Object.fromEntries([...tapes].map(([label, tape]) => [label, tape.digest])),
          worksPerFrame: topology('on').length,
        },
        null,
        2,
      ),
    );
  } finally {
    host.value.renderer.dispose();
    target.destroy();
    (await recorder.dispose()).unwrap();
  }
});
