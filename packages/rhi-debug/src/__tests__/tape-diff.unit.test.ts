import { ok, type Result } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { debugFailure, type RhiDebugError } from '../errors';
import {
  buildResourceLifecycle,
  type CommandEntry,
  type FrameModel,
  type FramePass,
  type ResourceEntry,
  type WorkEntry,
} from '../frame-model';
import type { ReplayReadbackResult } from '../replay/readback';
import type { ReplaySession } from '../replay/session';
import { compareTapes, formatTapeDiffTable, type TapeDiffSource } from '../tape-diff';

interface SyntheticPassSpec {
  readonly label: string | null;
  readonly kind: 'render' | 'compute';
  readonly outputResourceId?: string;
  readonly outputKind?: 'color0' | 'storage-texture' | 'storage-buffer' | 'none';
  readonly noWork?: boolean;
}

function rgba32FloatBytes(
  pixels: readonly (readonly [number, number, number, number])[],
): Uint8Array {
  const floats = new Float32Array(pixels.length * 4);
  for (let i = 0; i < pixels.length; i++) {
    const pixel = pixels[i] as readonly [number, number, number, number];
    floats[i * 4] = pixel[0];
    floats[i * 4 + 1] = pixel[1];
    floats[i * 4 + 2] = pixel[2];
    floats[i * 4 + 3] = pixel[3];
  }
  return new Uint8Array(floats.buffer, floats.byteOffset, floats.byteLength);
}

function makeReadback(
  resourceId: string,
  width: number,
  height: number,
  pixels: readonly (readonly [number, number, number, number])[],
  workIndex: number,
): ReplayReadbackResult {
  return {
    resourceId,
    kind: 'texture',
    format: 'rgba32float',
    width,
    height,
    bytes: rgba32FloatBytes(pixels),
    provenance: {
      generation: 1,
      resourceId,
      subresource: null,
      selectedWorkIndex: workIndex,
    },
  };
}

function buildPassBindings(spec: SyntheticPassSpec, passIndex: number): WorkEntry['bindings'] {
  if (spec.outputKind === 'storage-texture') {
    return [
      {
        groupIndex: 0,
        binding: 0,
        bindGroupId: `bg:${passIndex}`,
        resourceId: spec.outputResourceId ?? `view:storage:${passIndex}`,
        resourceKind: 'texture-view',
        bufferOffset: null,
        bufferSize: null,
        dynamicOffset: null,
        access: 'write',
      },
    ];
  }
  if (spec.outputKind === 'storage-buffer') {
    return [
      {
        groupIndex: 0,
        binding: 0,
        bindGroupId: `bg:${passIndex}`,
        resourceId: spec.outputResourceId ?? `buf:${passIndex}`,
        resourceKind: 'buffer',
        bufferOffset: 0,
        bufferSize: 64,
        dynamicOffset: null,
        access: 'read-write',
      },
    ];
  }
  return [];
}

function buildPassWorkEntry(
  spec: SyntheticPassSpec,
  passIndex: number,
  workIndex: number,
  workCommandIndex: number,
  colorViewId: string | null,
): WorkEntry {
  const colorViews = colorViewId === null ? [] : [colorViewId];
  const colorNulls = colorViewId === null ? [] : [null];
  return {
    workIndex,
    eventIndex: workCommandIndex,
    commandIndex: workCommandIndex,
    passIndex,
    kind: spec.kind === 'render' ? 'draw' : 'dispatchWorkgroups',
    drawCall: {},
    pipeline: {
      status: 'available',
      pipelineHandleId: `pipe:${passIndex}`,
      kind: spec.kind,
      descriptor: { desc: { label: spec.label ?? `pipe:${passIndex}` } },
      shaders: [],
    },
    bindings: buildPassBindings(spec, passIndex),
    vertexBuffers: [],
    indexBuffer: null,
    attachments:
      spec.kind === 'render'
        ? {
            colorViewHandleIds: colorViews,
            colorResolveViewHandleIds: colorNulls,
            colorDepthSlices: colorNulls,
            depthStencilViewHandleId: null,
          }
        : null,
  };
}

function buildSyntheticModel(specs: readonly SyntheticPassSpec[]): FrameModel {
  const commands: CommandEntry[] = [];
  const passes: FramePass[] = [];
  const works: WorkEntry[] = [];
  const resources: ResourceEntry[] = [];

  for (let passIndex = 0; passIndex < specs.length; passIndex++) {
    const spec = specs[passIndex] as SyntheticPassSpec;
    const beginCommandIndex = commands.length;
    commands.push({
      eventIndex: beginCommandIndex,
      passIndex,
      kind: spec.kind === 'render' ? 'beginRenderPass' : 'beginComputePass',
      category: 'pass',
      isWork: false,
      params: { desc: spec.label === null ? {} : { label: spec.label } },
      group: [],
    });

    const colorViewId =
      spec.kind === 'render' && spec.outputKind === 'color0'
        ? (spec.outputResourceId ?? `view:color:${passIndex}`)
        : null;
    const colorViews = colorViewId === null ? [] : [colorViewId];
    const colorNulls = colorViewId === null ? [] : [null];

    passes.push({
      passIndex,
      kind: spec.kind,
      beginEventIndex: beginCommandIndex,
      endEventIndex: beginCommandIndex + 1,
      workIndices: spec.noWork === true ? [] : [works.length],
      commandIndices: [beginCommandIndex],
      colorAttachmentViewHandleIds: colorViews,
      colorAttachmentResolveViewHandleIds: colorNulls,
      colorAttachmentDepthSlices: colorNulls,
      depthStencilViewHandleId: null,
    });

    if (spec.noWork === true) continue;

    const workIndex = works.length;
    const workCommandIndex = commands.length;
    commands.push({
      eventIndex: workCommandIndex,
      passIndex,
      kind: spec.kind === 'render' ? 'draw' : 'dispatchWorkgroups',
      category: 'work',
      isWork: true,
      params: {},
      group: [],
    });
    works.push(buildPassWorkEntry(spec, passIndex, workIndex, workCommandIndex, colorViewId));
  }

  return {
    commands,
    passes,
    works,
    resources,
    resourceLifecycle: buildResourceLifecycle({ bootstrap: [], events: [] }),
    unseededResources: [],
  };
}

function makeFakeSession(
  readbacks: ReadonlyMap<string, Result<ReplayReadbackResult, RhiDebugError>>,
): Pick<ReplaySession, 'readResourceAtWork'> {
  return {
    async readResourceAtWork(resourceId, workIndex) {
      const key = `${resourceId}@${workIndex}`;
      return (
        readbacks.get(key) ??
        debugFailure('readback-failed', { stage: 'readback', cause: `missing fixture ${key}` })
      );
    },
  };
}

function makeSource(
  specs: readonly SyntheticPassSpec[],
  images: ReadonlyArray<{
    readonly resourceId: string;
    readonly workIndex: number;
    readonly width: number;
    readonly height: number;
    readonly pixels: readonly (readonly [number, number, number, number])[];
  }>,
): TapeDiffSource {
  const map = new Map<string, Result<ReplayReadbackResult, RhiDebugError>>();
  for (const image of images) {
    map.set(
      `${image.resourceId}@${image.workIndex}`,
      ok(makeReadback(image.resourceId, image.width, image.height, image.pixels, image.workIndex)),
    );
  }
  return {
    model: buildSyntheticModel(specs),
    session: makeFakeSession(map),
  };
}

describe('compareTapes', () => {
  it('reports identical passes with zero MAE and unit brightness ratio', async () => {
    const specs: SyntheticPassSpec[] = [
      { label: 'GBuffer', kind: 'render', outputResourceId: 'view:gbuf', outputKind: 'color0' },
      {
        label: 'Lighting',
        kind: 'compute',
        outputResourceId: 'view:light',
        outputKind: 'storage-texture',
      },
    ];
    const pixels = [
      [0.2, 0.4, 0.6, 1],
      [0.8, 0.5, 0.2, 1],
    ] as const;
    const baseline = makeSource(specs, [
      { resourceId: 'view:gbuf', workIndex: 0, width: 2, height: 1, pixels },
      { resourceId: 'view:light', workIndex: 1, width: 2, height: 1, pixels },
    ]);
    const candidate = makeSource(specs, [
      { resourceId: 'view:gbuf', workIndex: 0, width: 2, height: 1, pixels },
      { resourceId: 'view:light', workIndex: 1, width: 2, height: 1, pixels },
    ]);

    const result = await compareTapes(baseline, candidate);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.summary.matchedPassCount).toBe(2);
    expect(result.value.summary.comparedPassCount).toBe(2);
    expect(result.value.summary.divergedPassCount).toBe(0);
    expect(result.value.summary.firstDivergingPass).toBeNull();
    expect(result.value.passes[0]?.metrics?.mae).toBe(0);
    expect(result.value.passes[0]?.metrics?.brightnessRatio).toBeCloseTo(1, 5);
    expect(result.value.passes[1]?.outputName).toBe('@group(0)@binding(0)');
  });

  it('localizes the first diverging pass and computes MAE, percentiles, max, luma ratio, and heatmap', async () => {
    const specs: SyntheticPassSpec[] = [
      { label: 'GBuffer', kind: 'render', outputResourceId: 'view:0', outputKind: 'color0' },
      { label: 'IndirectGI', kind: 'render', outputResourceId: 'view:1', outputKind: 'color0' },
      { label: 'Tonemap', kind: 'render', outputResourceId: 'view:2', outputKind: 'color0' },
    ];
    const basePixels = [
      [0.5, 0.5, 0.5, 1],
      [0.5, 0.5, 0.5, 1],
      [0.5, 0.5, 0.5, 1],
      [0.5, 0.5, 0.5, 1],
    ] as const;
    const divergedPixels = [
      [0.5, 0.5, 0.5, 1],
      [0.6, 0.6, 0.6, 1],
      [0.7, 0.7, 0.7, 1],
      [1.0, 1.0, 1.0, 1],
    ] as const;

    const baseline = makeSource(specs, [
      { resourceId: 'view:0', workIndex: 0, width: 2, height: 2, pixels: basePixels },
      { resourceId: 'view:1', workIndex: 1, width: 2, height: 2, pixels: basePixels },
      { resourceId: 'view:2', workIndex: 2, width: 2, height: 2, pixels: basePixels },
    ]);
    const candidate = makeSource(specs, [
      { resourceId: 'view:0', workIndex: 0, width: 2, height: 2, pixels: basePixels },
      { resourceId: 'view:1', workIndex: 1, width: 2, height: 2, pixels: divergedPixels },
      { resourceId: 'view:2', workIndex: 2, width: 2, height: 2, pixels: divergedPixels },
    ]);

    const result = await compareTapes(baseline, candidate, {
      maeThreshold: 0.05,
      includeHeatmap: true,
      heatmapScale: 2,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.summary.divergedPassCount).toBe(2);
    expect(result.value.summary.firstDivergingPass?.key).toBe('IndirectGI#0');

    const gi = result.value.passes[1];
    expect(gi?.diverged).toBe(true);
    // Pixel diffs are [0, 0.1, 0.2, 0.5] -> mae = 0.2, max = 0.5.
    expect(gi?.metrics?.mae).toBeCloseTo(0.2, 5);
    expect(gi?.metrics?.maxAbsDiff).toBeCloseTo(0.5, 5);
    expect(gi?.metrics?.p95AbsDiff).toBeGreaterThanOrEqual(0.2 - 1e-5);
    expect(gi?.metrics?.p99AbsDiff).toBeGreaterThanOrEqual(gi?.metrics?.p95AbsDiff ?? 0);
    // Baseline mean luma = 0.5, candidate mean luma = 0.7 -> ratio = 1.4.
    expect(gi?.metrics?.brightnessRatio).toBeCloseTo(1.4, 5);
    expect(gi?.heatmapRgba8).toBeInstanceOf(Uint8ClampedArray);
    expect(gi?.heatmapRgba8?.length).toBe(16);
    // First pixel identical -> black [0, 0, 0, 255]; last pixel 0.5 * 2 = 1.0 -> red [255, 32, 0, 255].
    expect(Array.from(gi?.heatmapRgba8?.slice(0, 4) ?? [])).toEqual([0, 0, 0, 255]);
    expect(Array.from(gi?.heatmapRgba8?.slice(12, 16) ?? [])).toEqual([255, 32, 0, 255]);
  });

  it('flags NaN introduction as diverged even when finite pixels match', async () => {
    const specs: SyntheticPassSpec[] = [
      { label: 'Radiance', kind: 'render', outputResourceId: 'view:rad', outputKind: 'color0' },
    ];
    const baseline = makeSource(specs, [
      {
        resourceId: 'view:rad',
        workIndex: 0,
        width: 2,
        height: 1,
        pixels: [
          [0.25, 0.25, 0.25, 1],
          [0.5, 0.5, 0.5, 1],
        ],
      },
    ]);
    const candidate = makeSource(specs, [
      {
        resourceId: 'view:rad',
        workIndex: 0,
        width: 2,
        height: 1,
        pixels: [
          [0.25, 0.25, 0.25, 1],
          [Number.NaN, 0.5, 0.5, 1],
        ],
      },
    ]);

    const result = await compareTapes(baseline, candidate, { includeHeatmap: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const entry = result.value.passes[0];
    expect(entry?.status).toBe('compared');
    expect(entry?.metrics?.mae).toBe(0);
    expect(entry?.metrics?.baselineNonFinite).toBe(0);
    expect(entry?.metrics?.candidateNonFinite).toBe(1);
    expect(entry?.diverged).toBe(true);
    expect(result.value.summary.firstDivergingPass?.key).toBe('Radiance#0');
    // Non-finite pixel marked bright magenta.
    expect(Array.from(entry?.heatmapRgba8?.slice(4, 8) ?? [])).toEqual([255, 0, 255, 255]);
  });

  it('detects dimension mismatch and reports both extents', async () => {
    const specs: SyntheticPassSpec[] = [
      { label: 'Bloom', kind: 'render', outputResourceId: 'view:bloom', outputKind: 'color0' },
    ];
    const baseline = makeSource(specs, [
      {
        resourceId: 'view:bloom',
        workIndex: 0,
        width: 2,
        height: 1,
        pixels: [
          [0.1, 0.2, 0.3, 1],
          [0.1, 0.2, 0.3, 1],
        ],
      },
    ]);
    const candidate = makeSource(specs, [
      {
        resourceId: 'view:bloom',
        workIndex: 0,
        width: 1,
        height: 1,
        pixels: [[0.1, 0.2, 0.3, 1]],
      },
    ]);

    const result = await compareTapes(baseline, candidate);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.summary.comparedPassCount).toBe(0);
    expect(result.value.summary.divergedPassCount).toBe(1);
    expect(result.value.passes[0]).toMatchObject({
      key: 'Bloom#0',
      status: 'dimension-mismatch',
      diverged: true,
      baselineExtent: [2, 1],
      candidateExtent: [1, 1],
    });
  });

  it('handles unmatched passes, duplicate labels, unnamed passes, regex filtering, and non-image passes', async () => {
    const baseSpecs: SyntheticPassSpec[] = [
      { label: 'Blur', kind: 'render', outputResourceId: 'view:b0', outputKind: 'color0' },
      { label: 'Blur', kind: 'render', outputResourceId: 'view:b1', outputKind: 'color0' },
      { label: 'BaseOnly', kind: 'render', outputResourceId: 'view:bo', outputKind: 'color0' },
      { label: null, kind: 'compute', outputResourceId: 'buf:0', outputKind: 'storage-buffer' },
      { label: 'EmptyPass', kind: 'render', noWork: true },
    ];
    const candSpecs: SyntheticPassSpec[] = [
      { label: 'Blur', kind: 'render', outputResourceId: 'view:b0', outputKind: 'color0' },
      { label: 'Blur', kind: 'render', outputResourceId: 'view:b1', outputKind: 'color0' },
      { label: 'CandOnly', kind: 'render', outputResourceId: 'view:co', outputKind: 'color0' },
      { label: null, kind: 'compute', outputResourceId: 'buf:0', outputKind: 'storage-buffer' },
      { label: 'EmptyPass', kind: 'render', noWork: true },
    ];
    const pixel = [[0.4, 0.4, 0.4, 1]] as const;
    const baseline = makeSource(baseSpecs, [
      { resourceId: 'view:b0', workIndex: 0, width: 1, height: 1, pixels: pixel },
      { resourceId: 'view:b1', workIndex: 1, width: 1, height: 1, pixels: pixel },
      { resourceId: 'view:bo', workIndex: 2, width: 1, height: 1, pixels: pixel },
    ]);
    const candidate = makeSource(candSpecs, [
      { resourceId: 'view:b0', workIndex: 0, width: 1, height: 1, pixels: pixel },
      { resourceId: 'view:b1', workIndex: 1, width: 1, height: 1, pixels: [[0.9, 0.9, 0.9, 1]] },
      { resourceId: 'view:co', workIndex: 2, width: 1, height: 1, pixels: pixel },
    ]);

    const full = await compareTapes(baseline, candidate);
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect(full.value.summary.baselineOnlyPasses).toEqual(['BaseOnly#0']);
    expect(full.value.summary.candidateOnlyPasses).toEqual(['CandOnly#0']);
    expect(full.value.passes.map((p) => [p.key, p.status])).toEqual([
      ['Blur#0', 'compared'],
      ['Blur#1', 'compared'],
      ['<unnamed>#0', 'no-readable-output'],
      ['EmptyPass#0', 'no-work'],
    ]);
    expect(full.value.summary.firstDivergingPass?.key).toBe('Blur#1');

    const filtered = await compareTapes(baseline, candidate, { label: '^Blur$' });
    expect(filtered.ok).toBe(true);
    if (!filtered.ok) return;
    expect(filtered.value.passes.map((p) => p.key)).toEqual(['Blur#0', 'Blur#1']);
    expect(filtered.value.summary.baselineOnlyPasses).toEqual([]);
    expect(filtered.value.summary.candidateOnlyPasses).toEqual([]);

    const table = formatTapeDiffTable(full.value);
    expect(table).toContain('matched 4 passes, compared 2, diverged 1');
    expect(table).toContain('first diverging pass: Blur#1');
    expect(table).toContain('DIVERGED');
    expect(table).toContain('only in baseline: BaseOnly#0');
    expect(table).toContain('only in candidate: CandOnly#0');
  });

  it('respects maxPasses cap and rejects invalid regexes', async () => {
    const specs: SyntheticPassSpec[] = [
      { label: 'PassA', kind: 'render', outputResourceId: 'view:a', outputKind: 'color0' },
      { label: 'PassB', kind: 'render', outputResourceId: 'view:b', outputKind: 'color0' },
    ];
    const pixel = [[0.5, 0.5, 0.5, 1]] as const;
    const source = makeSource(specs, [
      { resourceId: 'view:a', workIndex: 0, width: 1, height: 1, pixels: pixel },
      { resourceId: 'view:b', workIndex: 1, width: 1, height: 1, pixels: pixel },
    ]);

    const capped = await compareTapes(source, source, { maxPasses: 1 });
    expect(capped.ok).toBe(true);
    if (capped.ok) {
      expect(capped.value.summary.matchedPassCount).toBe(2);
      expect(capped.value.passes).toHaveLength(1);
    }

    const badRegex = await compareTapes(source, source, { label: '(' });
    expect(badRegex.ok).toBe(false);
  });
});
