import type { RenderGraphBuilder } from '@forgeax/engine-render-graph';
import type { RenderPipelineFrame } from '../render-pipeline';
import { GLOBAL_SDF_SETTINGS_BYTES, type GlobalSdfCompositionInputs } from './global-sdf';
import { addProbeCardPasses, probeCardGraphShape } from './probe-card-graph';
import { PROBE_ORIGIN_SUPPORT_STRIDE } from './probe-origin-support';
import type { ProbePlacementGraphBuffers } from './probe-placement-graph';
import type { PreparedProbePlacement } from './renderer-probe-placement';

const regionNames = ['instances', 'fields', 'bounds', 'settings', 'voxels'] as const;

/** A composition shape change rebuilds topology; replacing equal-sized buffers
 * only changes this frame's imported allocations. A composed region has no writer. */
export function probeGlobalGraphShape(frame: PreparedProbePlacement) {
  const global = frame.global;
  return global === undefined
    ? undefined
    : [
        global.rayCount,
        global.resolution,
        global.composeRequired,
        global.region.voxelCount,
        probeCardGraphShape(global),
        ...regionNames.map((name) => global.region.input[name].size),
      ];
}

/** Uses the exact candidate/probes GraphBuffers returned by placement. */
export function addProbeGlobalPasses(
  graph: RenderGraphBuilder<RenderPipelineFrame>,
  shape: PreparedProbePlacement,
  placement: ProbePlacementGraphBuffers,
) {
  const expected = shape.global;
  if (expected === undefined) throw new Error('Global probe graph requires a prepared query');
  const { count } = shape;
  const { rayCount, resolution, composeRequired } = expected;
  const { voxelCount } = expected.region;
  const inputSizes = regionNames.map((name) => expected.region.input[name].size);
  const voxelBytes = expected.region.input.voxels.size;
  const cardShape = JSON.stringify(probeCardGraphShape(expected));
  const current = (frame: RenderPipelineFrame) => {
    const value = frame.probePlacement;
    if (
      value === undefined ||
      value.global === undefined ||
      value.count !== count ||
      value.fence.currentGeneration() !== value.generation ||
      value.global.rayCount !== rayCount ||
      value.global.resolution !== resolution ||
      value.global.composeRequired !== composeRequired ||
      value.global.region.voxelCount !== voxelCount ||
      (value.global.cards === undefined
        ? cardShape !== undefined
        : JSON.stringify(probeCardGraphShape(value.global)) !== cardShape)
    )
      throw new Error('stale Global probe graph: prepare the current complete chain');
    for (let i = 0; i < regionNames.length; i++)
      if (
        value.global.region.input[regionNames[i] as (typeof regionNames)[number]].size !==
        inputSizes[i]
      )
        throw new Error('stale Global probe graph: region input extent changed');
    return value.global;
  };
  const region = Object.fromEntries(
    regionNames.map((name) => [
      name,
      graph
        .importBuffer(
          `probe-global.${name}`,
          { size: expected.region.input[name].size, usage: (name === 'settings' ? 64 : 128) | 12 },
          (frame) => current(frame).region.input[name].buffer,
        )
        .unwrap(),
    ]),
  ) as Record<(typeof regionNames)[number], typeof placement.candidate>;
  const output = (
    name: 'rays' | 'hits' | 'emission' | 'diagnostics' | 'raySettings' | 'querySettings',
    size: number,
    uniform = false,
  ) =>
    graph
      .importBuffer(
        `probe-global.${name}`,
        { size, usage: (uniform ? 64 : 128) | 12 },
        (frame) => current(frame)[name],
      )
      .unwrap();
  const rays = output('rays', rayCount * 48),
    hits = output('hits', rayCount * 64);
  const emission = output('emission', count * 16),
    diagnostics = output('diagnostics', count * PROBE_ORIGIN_SUPPORT_STRIDE);
  const raySettings = output('raySettings', 16, true),
    querySettings = output('querySettings', 16, true);
  const buf = (
    resources: {
      buffer(handle: typeof placement.candidate): {
        unwrap(): import('@forgeax/engine-rhi').Buffer;
      };
    },
    handle: typeof placement.candidate,
    size: number,
  ) => ({ buffer: resources.buffer(handle).unwrap(), size });
  const accessesOf = (
    reads: readonly (typeof placement.candidate)[],
    uniforms: readonly (typeof placement.candidate)[],
    writes: readonly (typeof placement.candidate)[],
  ) => [
    ...reads.map((resource) => ({ resource, usage: 'storage-read' as const })),
    ...uniforms.map((resource) => ({ resource, usage: 'uniform-read' as const })),
    ...writes.map((resource) => ({ resource, usage: 'storage-write' as const })),
  ];
  if (composeRequired) {
    const composed = graph.addComputePass('probe-global.compose', {
      accesses: accessesOf(
        [region.instances, region.fields, region.bounds],
        [region.settings],
        [region.voxels],
      ),
      encodeDirect: (pass, frame, resources) => {
        const value = current(frame);
        const input = Object.fromEntries(
          regionNames.map((name) => [
            name,
            buf(resources, region[name], value.region.input[name].size),
          ]),
        ) as unknown as GlobalSdfCompositionInputs;
        value.compose(pass, input, value.region.voxelCount).unwrap();
      },
    });
    if (!composed.ok) return composed;
  }
  const emitted = graph.addComputePass('probe-global.emit-rays', {
    accesses: accessesOf([placement.probes, placement.candidate], [raySettings], [rays, emission]),
    encodeDirect: (pass, frame, resources) =>
      current(frame)
        .emit(
          pass,
          {
            probes: buf(resources, placement.probes, count * 32),
            candidate: buf(resources, placement.candidate, count * 32),
            settings: buf(resources, raySettings, 16),
            rays: buf(resources, rays, rayCount * 48),
            diagnostics: buf(resources, emission, count * 16),
          },
          count,
          resolution,
        )
        .unwrap(),
  });
  if (!emitted.ok) return emitted;
  const queried = graph.addComputePass('probe-global.query', {
    accesses: accessesOf([region.voxels, rays], [region.settings, querySettings], [hits]),
    encodeDirect: (pass, frame, resources) =>
      current(frame)
        .query(
          pass,
          {
            voxels: buf(resources, region.voxels, voxelBytes),
            grid: buf(resources, region.settings, GLOBAL_SDF_SETTINGS_BYTES),
            rays: buf(resources, rays, rayCount * 48),
            hits: buf(resources, hits, rayCount * 64),
            settings: buf(resources, querySettings, 16),
          },
          rayCount,
        )
        .unwrap(),
  });
  if (!queried.ok) return queried;
  const supported = graph.addComputePass('probe-global.origin-support', {
    accesses: accessesOf(
      [placement.probes, placement.candidate, emission, hits, region.voxels],
      [region.settings],
      [diagnostics],
    ),
    encodeDirect: (pass, frame, resources) =>
      current(frame)
        .support(
          pass,
          {
            probes: buf(resources, placement.probes, count * 32),
            candidate: buf(resources, placement.candidate, count * 32),
            emission: buf(resources, emission, count * 16),
            hits: buf(resources, hits, rayCount * 64),
            voxels: buf(resources, region.voxels, voxelBytes),
            grid: buf(resources, region.settings, GLOBAL_SDF_SETTINGS_BYTES),
            diagnostics: buf(resources, diagnostics, count * PROBE_ORIGIN_SUPPORT_STRIDE),
          },
          count,
          rayCount,
        )
        .unwrap(),
  });
  if (!supported.ok) return supported;
  return addProbeCardPasses(graph, expected, { rays, hits, region }, current);
}
