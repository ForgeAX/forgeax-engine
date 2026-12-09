import {
  buildFrameModel,
  decodeTape,
  type EncodedTape,
  encodeTape,
  openReplay,
  type ReplayBackend,
  summarizeFrame,
  type V7Tape,
} from '@forgeax/engine-rhi-debug';
import { assert, expect } from 'vitest';
import { oitAccumulation } from '../../../render/src/__tests__/oit-reference.fixture';
import { observeReplaySubmissions } from './native-replay-work.fixture';
import {
  OIT_PROBES,
  OIT_SIZE,
  type OitProbe,
  type ProbeValues,
  probeFragments,
  probeReference,
  readPixel,
} from './oit.fixture';
import { describeReplayWork } from './replay-inspections.fixture';

/** Kernel OIT accumulation targets: RT0 = additive (rgb*a*w, a*w), RT1 = multiplicative reveal prod(1-a). */
const KERNEL_ACCUM_BLEND = {
  color: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
  alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one' },
};
const KERNEL_REVEAL_BLEND = {
  color: { operation: 'add', srcFactor: 'zero', dstFactor: 'one-minus-src' },
  alpha: { operation: 'add', srcFactor: 'zero', dstFactor: 'one-minus-src' },
};

const CYCLIC = OIT_PROBES.filter((probe) => probe.name === 'left' || probe.name === 'right');

type Json = Record<string, unknown>;

function fragmentEntry(work: {
  pipeline: { shaders: readonly { stage: string; entryPoint: string }[] };
}) {
  return work.pipeline.shaders.find((shader) => shader.stage === 'fragment')?.entryPoint;
}

/** view id -> texture id over bootstrap and frame events. */
function viewTextures(tape: V7Tape) {
  const map = new Map<string, string>();
  const visit = (event: unknown) => {
    const e = event as { kind?: string; resultHandleId?: string; sourceHandleId?: string };
    if (e.kind === 'createTextureView' && e.resultHandleId && e.sourceHandleId)
      map.set(e.resultHandleId, e.sourceHandleId);
  };
  for (const entry of tape.bootstrap) visit(entry.create);
  for (const event of tape.events) visit(event);
  return map;
}

function pixel(result: { bytes: Uint8Array; format?: string; width?: number }, probe: OitProbe) {
  const format = result.format ?? 'rgba16float';
  const bytesPerPixel = format === 'r16float' ? 2 : format === 'rgba16float' ? 8 : 4;
  const width = result.width ?? OIT_SIZE;
  if (format === 'r16float') {
    const data = new DataView(
      result.bytes.buffer,
      result.bytes.byteOffset,
      result.bytes.byteLength,
    );
    const bits = data.getUint16((probe.y * width + probe.x) * 2, true);
    return readPixel(
      new Uint8Array([bits & 255, bits >> 8, 0, 0, 0, 0, 0, 0]),
      {
        bytesPerRow: 8,
        format: 'rgba16float',
      },
      0,
      0,
    );
  }
  return readPixel(result.bytes, { bytesPerRow: width * bytesPerPixel, format }, probe.x, probe.y);
}

function inspectCompositeTarget(
  tape: V7Tape,
  work: ReturnType<typeof buildFrameModel>['works'][number],
  msaa: boolean,
) {
  const descriptor = (work.pipeline.descriptor as Json).desc as Json;
  const sampleCount = (descriptor.multisample as Json | undefined)?.count ?? 1;
  expect(sampleCount).toBe(1);
  expect(work.attachments?.colorResolveViewHandleIds).toEqual([null]);
  const sceneId = work.attachments?.colorViewHandleIds[0];
  if (typeof sceneId !== 'string') throw new Error('Missing composite scene color');
  const bgBinding = work.bindings.find((b) => b.groupIndex === 0 && b.binding === 0)?.resourceId;
  if (msaa) {
    const resolves = tape.events
      .filter((event) => event.kind === 'beginRenderPass')
      .filter(
        (event) =>
          event.colorAttachmentResolveTargetHandleIds.includes(sceneId) ||
          (typeof bgBinding === 'string' &&
            event.colorAttachmentResolveTargetHandleIds.includes(bgBinding)),
      );
    expect(resolves.length).toBeGreaterThanOrEqual(1);
  }
  return { sceneId, bgId: typeof bgBinding === 'string' ? bgBinding : sceneId, sampleCount };
}

/**
 * AC-4: replay one captured OIT frame on a fresh device and prove the
 * accumulation, the composite and the final color from the tape alone.
 */
export async function inspectOitTape(input: {
  readonly encoded: EncodedTape;
  readonly live: ProbeValues;
  readonly msaa: boolean;
  readonly backend: ReplayBackend;
}) {
  const tape = decodeTape(input.encoded.bytes).unwrap();
  const model = buildFrameModel(tape);
  const summary = summarizeFrame(model);
  const accumulateWorks = model.works.filter(
    (work) =>
      fragmentEntry(work)?.startsWith('fs_oit') && fragmentEntry(work) !== 'fs_oit_composite',
  );
  const composite = model.works.filter((work) => fragmentEntry(work) === 'fs_oit_composite');
  // render-kernel batches the 3 OIT layers into one vertex buffer draw in `kernel.oit.accum`
  // (or 3 draws in legacy TS).
  expect(accumulateWorks.length).toBeGreaterThanOrEqual(1);
  expect(accumulateWorks.every((work) => fragmentEntry(work) === 'fs_oit')).toBe(true);
  expect(composite).toHaveLength(1);
  const summaryEntries = summary.works.map(
    (work) => work.entryPoints.find((entry) => entry.stage === 'fragment')?.entryPoint,
  );
  expect(summaryEntries).toEqual(expect.arrayContaining(['fs_oit', 'fs_oit_composite']));
  const lastAccumulate = accumulateWorks.at(-1);
  const compositeWork = composite[0];
  if (lastAccumulate === undefined || compositeWork === undefined)
    throw new Error('Missing OIT works');
  expect(compositeWork.workIndex).toBeGreaterThan(lastAccumulate.workIndex);

  const attachments = lastAccumulate.attachments;
  expect(attachments?.colorViewHandleIds).toHaveLength(2);
  const resolves = attachments?.colorResolveViewHandleIds ?? [];
  const [accumId, revealId] = resolves.every((id) => typeof id === 'string')
    ? (resolves as string[])
    : (attachments?.colorViewHandleIds ?? []);
  if (accumId === undefined || revealId === undefined) throw new Error('Missing OIT target ids');

  const descriptor = (lastAccumulate.pipeline.descriptor as Json).desc as Json;
  const targets = (descriptor.fragment as Json).targets as Json[];
  const isKernelLayout = targets[1]?.format === 'rgba8unorm';
  if (isKernelLayout) {
    expect(targets.map((target) => target.format)).toEqual(['rgba16float', 'rgba8unorm']);
    expect(targets[0]?.blend).toEqual(KERNEL_ACCUM_BLEND);
    expect(targets[1]?.blend).toEqual(KERNEL_REVEAL_BLEND);
  } else {
    expect(targets.map((target) => target.format)).toEqual(['rgba16float', 'r16float']);
  }

  const views = viewTextures(tape);
  const compositeBindingTextures = compositeWork.bindings.map(
    (binding) => views.get(binding.resourceId) ?? binding.resourceId,
  );
  expect(compositeBindingTextures).toEqual(
    expect.arrayContaining([views.get(accumId) ?? accumId, views.get(revealId) ?? revealId]),
  );
  const { sceneId, bgId, sampleCount } = inspectCompositeTarget(tape, compositeWork, input.msaa);

  const unseeded = new Set(model.unseededResources.map((resource) => resource.resourceId));
  for (const id of [accumId, revealId, sceneId])
    expect(unseeded.has(views.get(id) ?? id)).toBe(false);

  const replayWork = observeReplaySubmissions(input.backend.device.nativeDevice().unwrap());
  const replay = (await openReplay(tape, input.backend)).unwrap();
  try {
    const inspectedAccumulate = describeReplayWork(lastAccumulate);
    const inspectedComposite = describeReplayWork(compositeWork);
    expect(inspectedAccumulate.pipeline?.pipelineHandleId).toBe(
      lastAccumulate.pipeline.pipelineHandleId,
    );
    expect(
      inspectedComposite.bindings?.map(
        (binding) => views.get(binding.resourceId) ?? binding.resourceId,
      ),
    ).toEqual(
      expect.arrayContaining([views.get(accumId) ?? accumId, views.get(revealId) ?? revealId]),
    );
    const reads = (
      await replay.readAtWorks(
        [
          { resourceId: accumId, workIndex: lastAccumulate.workIndex },
          { resourceId: revealId, workIndex: lastAccumulate.workIndex },
          { resourceId: sceneId, workIndex: compositeWork.workIndex },
          { resourceId: bgId, workIndex: lastAccumulate.workIndex },
        ].map((request) => ({ ...request, subresource: { mipLevel: 0, arrayLayer: 0 } })),
      )
    ).unwrap();
    replayWork.assertMaximum(12);
    const [accum, weight, sceneAfter, sceneBeforeDirect] = reads.map((result) => result.unwrap());
    assert(accum);
    assert(weight);
    assert(sceneAfter);
    assert(sceneBeforeDirect);
    expect(accum.format).toBe('rgba16float');
    expect(weight.format).toBe(isKernelLayout ? 'rgba8unorm' : 'r16float');

    // Remove only the composite draw to observe its unchanged background.
    const compositeEvent = tape.events[compositeWork.eventIndex];
    assert(compositeEvent?.kind === 'draw');
    const withoutComposite = encodeTape({
      ...tape,
      events: tape.events.map((event, index) =>
        index === compositeWork.eventIndex && event.kind === 'draw'
          ? { ...event, vertexCount: 0 }
          : event,
      ),
    }).unwrap();
    const control = (
      await openReplay(decodeTape(withoutComposite).unwrap(), input.backend)
    ).unwrap();
    let sceneBefore: typeof sceneAfter;
    try {
      const reads = (
        await control.readAtWorks([
          { resourceId: isKernelLayout ? bgId : sceneId, workIndex: compositeWork.workIndex },
        ])
      ).unwrap();
      const read = reads[0];
      assert(read);
      sceneBefore = read.unwrap();
    } finally {
      (await control.dispose()).unwrap();
    }
    replayWork.assertMaximum(12);

    const probes = Object.fromEntries(
      OIT_PROBES.map((probe) => {
        const expected = oitAccumulation(probeFragments(probe));
        const accumPixel = pixel(accum, probe);
        const weightPixel = pixel(weight, probe);
        const before = pixel(sceneBefore, probe).slice(0, 3);
        const after = pixel(sceneAfter, probe).slice(0, 3);
        return [
          probe.name,
          {
            expected,
            accum: isKernelLayout
              ? [accumPixel[0] ?? 0, accumPixel[1] ?? 0, accumPixel[2] ?? 0, weightPixel[0] ?? 0]
              : accumPixel,
            weight: isKernelLayout ? (accumPixel[3] ?? 0) : (weightPixel[0] ?? 0),
            before,
            after,
            live: input.live[probe.name],
          },
        ];
      }),
    );
    for (const probe of OIT_PROBES) {
      const entry = probes[probe.name];
      if (entry === undefined) throw new Error(`Missing probe ${probe.name}`);
      const relative = (value: number, reference: number) =>
        Math.abs(value - reference) / Math.max(1, Math.abs(reference));
      if (probe.name !== 'occluded') {
        for (let c = 0; c < 3; c++)
          expect(
            relative(entry.accum[c] ?? 0, entry.expected.color[c] ?? 0),
            `${probe.name} accum[${c}]`,
          ).toBeLessThanOrEqual(0.01);
        expect(
          Math.abs((entry.accum[3] ?? 0) - entry.expected.revealage),
          `${probe.name} revealage`,
        ).toBeLessThanOrEqual(0.01);
        expect(
          relative(entry.weight ?? 0, entry.expected.weight),
          `${probe.name} weight`,
        ).toBeLessThanOrEqual(0.01);
      }
      const reference = probeReference(probe).weighted;
      for (let c = 0; c < 3; c++) {
        expect(
          Math.abs((entry.after[c] ?? 0) - (reference[c] ?? 0)),
          `${probe.name} after[${c}]`,
        ).toBeLessThanOrEqual(0.05);
        expect(
          Math.abs((entry.after[c] ?? 0) - (entry.live[c] ?? 0)),
          `${probe.name} replay vs live`,
        ).toBeLessThanOrEqual(0.01);
      }
    }
    // Falsifier: scene color before the composite fails AC-1 at the cyclic
    // probes, so the live probes observe the OIT composite.
    const beforeGap = Math.max(
      ...CYCLIC.flatMap((probe) => {
        const reference = probeReference(probe).weighted;
        const before = probes[probe.name]?.before ?? [];
        return reference.map((value, c) => Math.abs(value - (before[c] ?? 0)));
      }),
    );
    expect(beforeGap, 'pre-composite scene color must fail the AC-1 reference').toBeGreaterThan(
      0.05,
    );
    return {
      digest: input.encoded.digest,
      msaa: input.msaa,
      summary,
      works: {
        accumulate: accumulateWorks.map((work) => work.workIndex),
        composite: compositeWork.workIndex,
      },
      resources: { accum: accumId, weight: revealId, scene: sceneId },
      accumulatePipeline: inspectedAccumulate.pipeline?.descriptor,
      compositeSampleCount: sampleCount,
      compositeBindings: inspectedComposite.bindings,
      probes,
      preCompositeReferenceGap: beforeGap,
      raw: {
        accum: accum.bytes,
        weight: weight.bytes,
        sceneBefore: sceneBefore.bytes,
        sceneAfter: sceneAfter.bytes,
      },
    };
  } finally {
    (await replay.dispose()).unwrap();
    replayWork.restore();
  }
}
