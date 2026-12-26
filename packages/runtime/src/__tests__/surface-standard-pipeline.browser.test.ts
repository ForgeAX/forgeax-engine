import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createMaterialArtifactDigest } from '@forgeax/engine-pack/material-cook';
import { decodeMaterialProgramWire } from '@forgeax/engine-pack/runtime';
import type { FrameReceipt, FrameReceiptObservation, Renderer } from '@forgeax/engine-render';
import { buildFrameModel, decodeTape, type EncodedTape } from '@forgeax/engine-rhi-debug';
import type { MaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';
import { createSurfaceBrowserFixture } from './surface-standard-browser.fixture';
import {
  assertMaterialPayload,
  assertSurfacePixelFalsification,
  createSurfaceDynamicInput,
  createSurfaceWaterInstanceTransforms,
  loadSurfaceMaterial,
  parseSurfaceGuid,
  populateSurfaceWorld,
  runSurfaceManagedMediumOracle,
  runSurfaceMsaaEdgeOracle,
  runSurfaceOpticalOracle,
  SURFACE_CASES,
  SURFACE_CLOSURE,
  SURFACE_PIXEL_EPSILON,
  SURFACE_WIDTH,
} from './surface-standard-pipeline.runtime-fixture';
import { captureVfxFrame } from './vfx-failure-evidence.fixture';

type SurfaceReadback = {
  pixels: Uint8Array;
  width: number;
  height: number;
  bytesPerRow: number;
  format: string;
};

function armLaneObservation(renderer: Renderer, frame: number): void {
  if ([9, 19, 29, 39, 49].includes(frame)) {
    const armed = renderer.requestObservation?.(['final-display']);
    if (armed === undefined) throw new Error('surface-standard: lane observation unavailable');
    if (!armed.ok) throw armed.error;
  }
}

function completedDisplayReadback(observation: FrameReceiptObservation): SurfaceReadback {
  const captured = observation.observations?.find((value) => value.domain === 'final-display');
  if (captured === undefined)
    throw new Error('surface-standard: completed lane observation unavailable');
  return { ...captured.metadata, pixels: new Uint8Array(captured.bytes) };
}

async function readScreenshotPixels(canvas: HTMLCanvasElement): Promise<{
  pixels: Uint8Array;
  width: number;
  height: number;
  bytesPerRow: number;
  format: string;
}> {
  let latest: Uint8Array | undefined;
  let width = canvas.width;
  let height = canvas.height;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    const shot = await page.elementLocator(canvas).screenshot({ base64: true, save: false });
    const b64 = typeof shot === 'string' ? shot : shot.base64;
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    width = bitmap.width;
    height = bitmap.height;
    const offscreen = new OffscreenCanvas(width, height);
    const context = offscreen.getContext('2d', { willReadFrequently: true });
    if (context === null) {
      bitmap.close();
      throw new Error('surface-standard: OffscreenCanvas 2D context unavailable for screenshot');
    }
    context.drawImage(bitmap, 0, 0);
    const image = context.getImageData(0, 0, width, height);
    bitmap.close();
    latest = new Uint8Array(image.data.buffer, image.data.byteOffset, image.data.byteLength);
    if (latest.some((value, index) => index % 4 !== 3 && value !== 0)) break;
  }
  return {
    pixels: latest ?? new Uint8Array(width * height * 4),
    width,
    height,
    bytesPerRow: width * 4,
    format: 'rgba8unorm',
  };
}

function hasPixelSignal(readback: SurfaceReadback): boolean {
  for (let offset = 0; offset < readback.pixels.length; offset += 4) {
    if (
      (readback.pixels[offset] ?? 0) !== 0 ||
      (readback.pixels[offset + 1] ?? 0) !== 0 ||
      (readback.pixels[offset + 2] ?? 0) !== 0
    ) {
      return true;
    }
  }
  return false;
}

function samplePresentedPixel(
  readback: SurfaceReadback,
  index: number,
): readonly [number, number, number, number] {
  const startX = Math.floor((index * readback.width) / SURFACE_CASES.length);
  const endX = Math.floor(((index + 1) * readback.width) / SURFACE_CASES.length);
  const candidates: Array<readonly [number, number, number, number]> = [];
  for (let y = 0; y < readback.height; y += 8) {
    for (let x = startX; x < endX; x += 8) {
      const offset = y * readback.bytesPerRow + x * 4;
      const raw = [
        readback.pixels[offset] ?? 0,
        readback.pixels[offset + 1] ?? 0,
        readback.pixels[offset + 2] ?? 0,
        readback.pixels[offset + 3] ?? 0,
      ] as const;
      const rgb = readback.format.startsWith('bgra') ? [raw[2], raw[1], raw[0]] : raw;
      const brightness = rgb[0] + rgb[1] + rgb[2];
      // The screenshot fallback is composited over a white page. Sample the
      // median lit/non-white texel in each cell so a center point landing on
      // that compositor background cannot hide a real Surface difference.
      if (brightness > 0 && brightness < 750) {
        candidates.push([rgb[0], rgb[1], rgb[2], raw[3]]);
      }
    }
  }
  candidates.sort((left, right) => left[0] + left[1] + left[2] - (right[0] + right[1] + right[2]));
  const selected = candidates[Math.floor(candidates.length / 2)];
  if (selected !== undefined) return selected;
  const x = Math.min(
    readback.width - 1,
    Math.max(0, Math.floor(((index + 0.5) * readback.width) / SURFACE_CASES.length)),
  );
  const offset = Math.floor(readback.height / 2) * readback.bytesPerRow + x * 4;
  const raw = [
    readback.pixels[offset] ?? 0,
    readback.pixels[offset + 1] ?? 0,
    readback.pixels[offset + 2] ?? 0,
    readback.pixels[offset + 3] ?? 0,
  ] as const;
  return readback.format.startsWith('bgra') ? [raw[2], raw[1], raw[0], raw[3]] : raw;
}

async function loadSurfaceCatalog(
  assets: AssetRegistry,
  expectedGuids: readonly string[],
): Promise<readonly unknown[]> {
  await Promise.all(
    expectedGuids.map(async (guid) => (await assets.load(guid, 'material')).unwrap()),
  );
  return assets.listCatalog();
}

describe('Standard Surface runtime Browser WebGPU provenance', () => {
  it('loads one published tuple per GUID and renders every cell through Runtime Renderer', {
    timeout: 300_000,
  }, async () => {
    const { assets, canvas, evidenceBackend, evidenceSource, renderer } =
      await createSurfaceBrowserFixture();
    const catalog = (await loadSurfaceCatalog(
      assets,
      SURFACE_CASES.map((surfaceCase) => surfaceCase.guid),
    )) as readonly {
      guid: string;
      sourceKey?: string;
      packageUrl?: string;
    }[];
    const seenGuids = new Set<string>();
    const materials: MaterialAsset[] = [];
    const publications = [];
    for (const surfaceCase of SURFACE_CASES) {
      const row = catalog.find((entry) => entry.guid.toLowerCase() === surfaceCase.guid);
      expect(row?.sourceKey).toBe(surfaceCase.sourceKey);
      expect(row?.packageUrl).toBeTruthy();
      const packageResponse = await fetch(row?.packageUrl ?? '');
      expect(packageResponse.ok).toBe(true);
      const decoded = decodeMaterialProgramWire(await packageResponse.json());
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) throw new Error(decoded.error.expected);
      const packageBody = decoded.value;
      const publication = packageBody as {
        generation?: unknown;
        digest?: unknown;
      };
      expect(Number.isSafeInteger(publication.generation)).toBe(true);
      expect(typeof publication.digest).toBe('string');
      const loaded = await loadSurfaceMaterial(assets, parseSurfaceGuid(surfaceCase.guid));
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) throw loaded.error;
      const material = assertMaterialPayload(surfaceCase, loaded.value);
      const projection = assets.getMaterialProjectionForPayload(material);
      if (surfaceCase.id.startsWith('custom-') || surfaceCase.id.startsWith('water-')) {
        expect(projection?.specializationKey).toBeTruthy();
        expect(projection?.sourceTemplate?.publication.guid).toBe(surfaceCase.guid);
        expect(projection?.passes.every((pass) => pass.programs.length === 0)).toBe(true);
      }
      materials.push(material);
      publications.push({ surfaceCase, row, publication, material });
      seenGuids.add(surfaceCase.guid);
    }
    const opticalEvidence = await runSurfaceOpticalOracle(renderer, assets, {
      recorder: evidenceBackend.recorder,
      backend: evidenceBackend.metadata,
      prefix: 'artifacts/surface-optical/browser',
      async write(name, bytes) {
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 8192)
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        await commands.writeFile(name, btoa(binary), 'base64');
      },
    });
    expect(opticalEvidence.observation.format).toBe('rgba16float');
    expect(opticalEvidence.observation.frameId).toBe(opticalEvidence.receipt.frameId);
    expect(opticalEvidence.records.every((record) => record.maxError <= 0.05)).toBe(true);
    // biome-ignore lint/suspicious/noConsole: linear HDR oracle evidence is the test artifact.
    console.log(
      JSON.stringify({
        kind: 'surface-water-linear-hdr-optical-oracle',
        backend: 'browser-webgpu',
        ...opticalEvidence,
        records: opticalEvidence.records.map(({ samples: _samples, ...record }) => record),
      }),
    );
    const msaaEdgeEvidence = await runSurfaceMsaaEdgeOracle(renderer, assets, {
      get width() {
        return canvas.width;
      },
      get height() {
        return canvas.height;
      },
      setBackingSize(width, height) {
        canvas.width = width;
        canvas.height = height;
      },
    });
    expect(msaaEdgeEvidence.witnesses).toHaveLength(5);
    expect(
      msaaEdgeEvidence.witnesses.every(
        (witness) =>
          witness.eligiblePixelCount > 0 &&
          witness.failedPixelCount === 0 &&
          witness.maxError <= 0.05,
      ),
    ).toBe(true);
    expect(
      msaaEdgeEvidence.witnesses.filter(
        (witness) => witness.resolveExpectation === 'nearest-opaque-pair',
      ),
    ).toHaveLength(2);
    expect(msaaEdgeEvidence.movementWitnessCount).toBe(15);
    expect(msaaEdgeEvidence.resizedWitnessCount).toBe(5);
    expect(msaaEdgeEvidence.fourX).toHaveLength(3);
    expect(msaaEdgeEvidence.resized.fourX.observation.width).toBeGreaterThan(SURFACE_WIDTH);
    // biome-ignore lint/suspicious/noConsole: receipt-bound edge evidence is the test artifact.
    console.log(
      JSON.stringify({
        kind: 'surface-water-msaa-edge-oracle',
        backend: 'browser-webgpu',
        ...msaaEdgeEvidence,
      }),
    );
    const managedMedium = await runSurfaceManagedMediumOracle(renderer, assets);
    expect(managedMedium).toHaveLength(4);
    // biome-ignore lint/suspicious/noConsole: browser pixel falsifiers are gate evidence.
    console.log(
      JSON.stringify({ kind: 'managed-medium', backend: 'browser', records: managedMedium }),
    );
    const world = new World({ assets });
    const { mediumMembers } = populateSurfaceWorld(
      world,
      materials,
      createSurfaceWaterInstanceTransforms(),
      { msaa4x: import.meta.env.VITE_FORGEAX_SURFACE_MSAA4X === '1' },
    );
    const surfaceDynamicInput = createSurfaceDynamicInput(
      materials,
      mediumMembers,
      renderer.inspect().frame.deviceGeneration,
    );
    const renderErrors: Array<{ code: string; detail?: unknown; hint?: string }> = [];
    const unsubscribeRenderErrors = renderer.subscribe((event) => {
      if (event.kind === 'error') {
        renderErrors.push({
          code: event.error.code,
          detail: 'detail' in event.error ? event.error.detail : undefined,
          hint: event.error.hint,
        });
      }
    });
    const attached = renderer.attach(world);
    expect(attached.ok).toBe(true);
    if (!attached.ok) throw attached.error;
    // Standard material pipelines are compiled lazily on their first use. Keep
    // submitting frames until the renderer has had a chance to publish the
    // ready PSOs before inspecting the presented surface.
    let completedFrames = 0;
    let finalReceipt: FrameReceipt | undefined;
    const laneRois = new Map<number, readonly (readonly [number, number, number, number])[]>();
    const laneReceipts = new Map<
      number,
      NonNullable<ReturnType<Renderer['inspect']>['renderScene']['submission']>
    >();
    // Retain the first 50 lightweight frames and every later time/revision boundary.
    const frameIndices =
      import.meta.env.FORGEAX_BROWSER_CI_LIGHTWEIGHT === '1'
        ? [
            ...Array.from({ length: 50 }, (_, frame) => frame),
            50,
            74,
            99,
            100,
            124,
            149,
            150,
            249,
            250,
            299,
          ]
        : Array.from({ length: 300 }, (_, frame) => frame);
    for (const frame of frameIndices) {
      const pausedTime = 100 / 60;
      const frameTime =
        frame < 50 ? 0.5 : frame < 100 ? frame / 60 : frame < 150 ? pausedTime : (frame - 50) / 60;
      renderer.setSurfaceDynamicInput({
        ...surfaceDynamicInput,
        ranges:
          frame >= 30 && frame < 250
            ? [...surfaceDynamicInput.ranges].reverse()
            : frame < 250
              ? surfaceDynamicInput.ranges
              : [],
        projectionRevision: frame < 30 ? 1 : frame < 250 ? 2 : 3,
        frameTime,
      });
      world.update(1 / 60).unwrap();
      armLaneObservation(renderer, frame);
      const { value: receipt, tape } = await captureVfxFrame(
        frame === 29 ? evidenceBackend.recorder : undefined,
        () =>
          drawReadyFrame(renderer, {
            source: attached.value,
            ...(frame < 10 || (frame >= 20 && frame < 30)
              ? { geometryLane: 'direct' as const }
              : {}),
          }),
      );
      finalReceipt = receipt;
      completedFrames += 1;
      if (frame === 29) {
        if (tape === undefined) throw new Error('Surface material draw capture unavailable');
        assertRuntimeMaterialArtifacts(assets, materials, tape);
      }
      if ([9, 19, 29, 39, 49].includes(frame)) {
        const laneObservation = await renderer.observe(receipt, {
          include: ['draws', 'final-display'],
        });
        expect(laneObservation.ok).toBe(true);
        if (!laneObservation.ok) throw laneObservation.error;
        const submission = renderer.inspect().renderScene.submission;
        if (submission === undefined) throw new Error('surface-standard: lane receipt unavailable');
        expect(submission.frameId).toBe(receipt.frameId);
        laneReceipts.set(frame, submission);
        const laneReadback = completedDisplayReadback(laneObservation.value);
        laneRois.set(
          frame,
          [SURFACE_CASES.length - 2, SURFACE_CASES.length - 1].map((index) =>
            samplePresentedPixel(laneReadback, index),
          ),
        );
      }
    }
    expect(completedFrames).toBe(frameIndices.length);
    if (finalReceipt === undefined) throw new Error('surface-standard: final receipt unavailable');
    const finalObservation = await renderer.observe(finalReceipt, { include: ['draws'] });
    expect(finalObservation.ok).toBe(true);
    if (!finalObservation.ok) throw finalObservation.error;
    const observed = renderer.inspect();
    expect(observed.renderScene.submission).toMatchObject({
      requestedLane: 'gpu-driven',
      actualLane: 'gpu-driven',
      status: 'completed',
      passes: [
        { pass: 'nearest-layer', memberEvidence: 'indirect-visible-readback' },
        { pass: 'color', memberEvidence: 'indirect-visible-readback' },
      ],
    });
    expect(
      observed.renderScene.submission?.passes.every(
        (pass) =>
          (pass.memberIds?.length ?? 0) === mediumMembers.length &&
          new Set(pass.memberIds).size === mediumMembers.length,
      ),
    ).toBe(true);
    expect(observed.renderScene.submission?.passes[0]?.memberIds).toEqual(
      observed.renderScene.submission?.passes[1]?.memberIds,
    );
    expect(laneReceipts.get(9)).toMatchObject({ actualLane: 'direct', status: 'completed' });
    expect(laneReceipts.get(19)).toMatchObject({
      actualLane: 'gpu-driven',
      status: 'completed',
      passes: [
        { pass: 'nearest-layer', memberEvidence: 'indirect-visible-readback' },
        { pass: 'color', memberEvidence: 'indirect-visible-readback' },
      ],
    });
    expect(laneReceipts.get(29)).toMatchObject({ actualLane: 'direct', status: 'completed' });
    const expectedMemberIds = mediumMembers
      .map((member) =>
        JSON.stringify([
          member.worldIdentity,
          member.entityKey,
          member.drawItemIndex,
          member.instanceOrdinal,
        ]),
      )
      .sort();
    const gpuReceipt = laneReceipts.get(19);
    expect([...(gpuReceipt?.passes[0]?.memberIds ?? [])].sort()).toEqual(expectedMemberIds);
    expect(
      gpuReceipt?.passes.every((pass) =>
        pass.commands.every(
          (command) =>
            (command.kind === 'draw-indirect' || command.kind === 'draw-indexed-indirect') &&
            command.programEvidence === 'producer-receipt' &&
            command.receiptIdentity !== undefined &&
            command.receiptGeneration !== undefined,
        ),
      ),
    ).toBe(true);
    const directMemberIds = [
      ...new Set(
        (laneReceipts.get(29)?.passes ?? []).flatMap((pass) =>
          pass.commands.flatMap((command) =>
            command.kind === 'draw' || command.kind === 'draw-indexed' ? command.memberIds : [],
          ),
        ),
      ),
    ].sort();
    expect(directMemberIds).toEqual(expectedMemberIds);
    expect(directMemberIds).toEqual([...(gpuReceipt?.passes[0]?.memberIds ?? [])].sort());
    const directCommands = laneReceipts
      .get(29)
      ?.passes.flatMap((pass) => pass.commands)
      .filter((command) => command.kind === 'draw' || command.kind === 'draw-indexed');
    expect(
      directCommands?.every(
        (command) =>
          command.programEvidence === 'producer-receipt' &&
          command.receiptIdentity !== undefined &&
          command.receiptGeneration !== undefined,
      ),
    ).toBe(true);
    expect(
      directCommands?.some(
        (command) =>
          (command.kind === 'draw' || command.kind === 'draw-indexed') &&
          command.surfaceFrameBase > 0 &&
          command.firstInstance === 0 &&
          command.memberIds.some((member) => {
            const identity = JSON.parse(member) as readonly unknown[];
            return identity[2] === 1 && identity[3] === 1;
          }),
      ),
    ).toBe(true);
    // Preparation barriers have their own receipt identities. Scene receipts
    // must match their actual draw and retain order, not fixed numeric offsets.
    expect(laneReceipts.get(9)?.frameId).toBeGreaterThan(
      msaaEdgeEvidence.resized.fourX.receipt.frameId,
    );
    expect(laneReceipts.get(19)?.frameId).toBeGreaterThan(
      laneReceipts.get(9)?.frameId ?? Number.NaN,
    );
    expect(laneReceipts.get(29)?.frameId).toBeGreaterThan(
      laneReceipts.get(19)?.frameId ?? Number.NaN,
    );
    const directCold = laneRois.get(9);
    const gpu = laneRois.get(19);
    const directRestored = laneRois.get(29);
    if (directCold === undefined || gpu === undefined || directRestored === undefined) {
      throw new Error('surface-standard: Browser lane ROI unavailable');
    }
    const roiDistance = (
      left: readonly (readonly number[])[],
      right: readonly (readonly number[])[],
    ) =>
      Math.max(
        ...left.flatMap((sample, sampleIndex) =>
          sample
            .slice(0, 3)
            .map((value, channel) => Math.abs(value - (right[sampleIndex]?.[channel] ?? 0)) / 255),
        ),
      );
    expect(roiDistance(directCold, gpu)).toBeLessThanOrEqual(SURFACE_PIXEL_EPSILON);
    expect(roiDistance(gpu, directRestored)).toBeLessThanOrEqual(SURFACE_PIXEL_EPSILON);
    expect(renderErrors).toHaveLength(0);
    expect(observed.perFramePassNames.some((name) => name.toLowerCase().includes('shadow'))).toBe(
      true,
    );
    expect(observed.perFramePassNames).toContain('main');
    const screenshotReadback = await readScreenshotPixels(canvas);
    expect(hasPixelSignal(screenshotReadback)).toBe(true);
    const readback = screenshotReadback;
    const records = publications.map(({ surfaceCase, row, publication, material }, index) => {
      const samples = samplePresentedPixel(readback, index);
      const program = material.passes?.[0]?.program;
      expect(samples[3]).toBeGreaterThan(0);
      expect(samples[0] + samples[1] + samples[2]).toBeGreaterThan(0);
      return {
        id: surfaceCase.id,
        materialGuid: surfaceCase.guid,
        sourceKey: row?.sourceKey,
        publicationGeneration: publication.generation,
        publicationDigest: publication.digest,
        closure: SURFACE_CLOSURE,
        rootPlan: surfaceCase.rootPlan,
        pass: surfaceCase.pass,
        actualPasses: material.passes?.map((entry) => entry.name),
        selectedEntries: material.passes?.map((entry) => ({
          name: entry.name,
          fragmentEntry: entry.program.fragmentEntry,
          lightMode: (entry.renderState?.tags as Record<string, string> | undefined)?.LightMode,
        })),
        cookIdentity: publication.digest,
        programIdentity: program?.module ?? 'unavailable',
        pipelineIdentity: `${surfaceCase.pass}:${surfaceCase.rootPlan}:${program?.module ?? 'unavailable'}`,
        sourceClosure: surfaceCase.sourceClosure,
        samples,
        frameId: observed.observation.frameId,
        backend: observed.capabilities.backendKind,
        artifact: row?.packageUrl,
        provenance: {
          sourceSha: evidenceSource.sourceHead,
          buildId: evidenceSource.buildId,
          frameId: observed.observation.frameId,
          artifact: row?.packageUrl,
          readbackKind: 'compositor-screenshot',
          readbackFormat: readback.format,
          readbackWidth: readback.width,
          readbackHeight: readback.height,
          clearColor: [0, 0, 0, 1],
          closure: SURFACE_CLOSURE,
          rootPlan: surfaceCase.rootPlan,
          pass: surfaceCase.pass,
          actualPasses: material.passes?.map((entry) => entry.name),
          selectedEntries: material.passes?.map((entry) => ({
            name: entry.name,
            fragmentEntry: entry.program.fragmentEntry,
            lightMode: (entry.renderState?.tags as Record<string, string> | undefined)?.LightMode,
          })),
          cookIdentity: publication.digest,
          programIdentity: program?.module ?? 'unavailable',
          pipelineIdentity: `${surfaceCase.pass}:${surfaceCase.rootPlan}:${program?.module ?? 'unavailable'}`,
          sourceClosure: surfaceCase.sourceClosure,
          lane: 'browser-webgpu',
        },
      };
    });
    expect(seenGuids).toHaveLength(6);
    expect(records).toHaveLength(6);
    assertSurfacePixelFalsification(records);
    expect(records.every((record) => record.backend === 'webgpu')).toBe(true);
    attached.value.dispose();
    // biome-ignore lint/suspicious/noConsole: runtime provenance is the test artifact.
    console.log(JSON.stringify({ backend: 'browser-webgpu', lane: 'runtime', records }));
    surfaceDynamicInput.page.release().unwrap();
    expect(surfaceDynamicInput.page.writeRecord(0, {})).toMatchObject({
      ok: false,
      error: { code: 'released' },
    });
    unsubscribeRenderErrors();
  });
});

// Kernel-owned executors splice the scene light-modulation bindings in place of
// this fallback block at shader registration without exposing getShaderProgramCode.
const KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL = `fn kernel_light_in_range(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> bool {
  return true;
}
fn kernel_light_is_deferred_screen_space(light_index: u32) -> bool {
  return false;
}
fn kernel_light_modifiers_only(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(1.0);
}
fn kernel_light_modulation(light_index: u32, light: SceneLightGpu, world_pos: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(1.0);
}
fn kernel_cloud_shadow(to_light: vec3<f32>, world_pos: vec3<f32>) -> f32 {
  return 1.0;
}
fn kernel_light_function_uv(light_index: u32, uv: vec2<f32>) -> vec3<f32> {
  return vec3<f32>(1.0);
}`;

function assertRuntimeMaterialArtifacts(
  assets: AssetRegistry,
  materials: readonly MaterialAsset[],
  tape: EncodedTape,
): void {
  const model = buildFrameModel(decodeTape(tape.bytes).unwrap());
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const fragmentSources = [
    ...new Set(
      model.works.flatMap(({ drawCall, pipeline }) =>
        drawCall === undefined
          ? []
          : (pipeline.shaders ?? []).flatMap(({ stage, source }) =>
              stage === 'fragment' && source !== undefined ? [source] : [],
            ),
      ),
    ),
  ];
  const fragments = new Set(
    fragmentSources.map((source) => createMaterialArtifactDigest(encoder.encode(source))),
  );
  const matchesRecordedFragment = (
    artifact: NonNullable<ReturnType<AssetRegistry['getMaterialArtifact']>>,
  ) => {
    if (artifact.digest !== undefined && fragments.has(artifact.digest)) return true;
    const raw = decoder.decode(artifact.bytes);
    const splitAt = raw.indexOf(KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL);
    if (splitAt < 0) return false;
    const prefix = raw.slice(0, splitAt);
    const suffix = raw.slice(splitAt + KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL.length);
    return fragmentSources.some((source) => source.startsWith(prefix) && source.endsWith(suffix));
  };
  const selected = new Set(
    [...assets.shaderRegistry.materialShaderIdentifiers()].flatMap((key) => {
      const artifact = assets.getMaterialArtifact(key);
      const identity = artifact?.metadata?.templateIdentity;
      return typeof identity === 'string' &&
        artifact !== undefined &&
        matchesRecordedFragment(artifact)
        ? [identity]
        : [];
    }),
  );
  for (const [index, surfaceCase] of SURFACE_CASES.entries()) {
    if (!surfaceCase.id.startsWith('custom-') && !surfaceCase.id.startsWith('water-')) continue;
    const material = materials[index];
    if (material === undefined) throw new Error('Missing Surface material');
    const projection = assets.getMaterialProjectionForPayload(material);
    expect(selected.has(projection?.specializationKey ?? ''), surfaceCase.id).toBe(true);
  }
}
