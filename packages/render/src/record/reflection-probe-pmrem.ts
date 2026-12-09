import type {
  BindGroup,
  RenderPassDescriptor,
  RenderPipeline,
  RhiCommandEncoder,
  RhiError,
  RhiRenderPassEncoder,
  Texture,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import { PMREM_FACES_PER_STEP, pmremViewport } from '../ibl/pmrem';
import {
  copyPmremLayers,
  type PmremArrayMigration,
  type PmremCommandGraph,
  type PmremGraphFrame,
  type PmremGraphPass,
  pmremMigrationName,
} from '../reflection/pmrem-array';

export const REFLECTION_PROBE_FILTER_PHASES = {
  migrate: { kind: 'copy', name: 'reflection-pmrem-migrate' },
  filter: { kind: 'raster', name: 'reflection-probe-filter' },
  copy: { kind: 'copy', name: 'reflection-probe-filter-copy' },
} as const;

export interface ReflectionProbeFilterGraphWork {
  readonly probeIndex: number;
  readonly faceIndex: number;
  readonly mipLevel: number;
}

export interface ReflectionProbeGraphWork {
  readonly probeIndex: number;
  readonly rawTexture: Texture;
  readonly filteredTexture: Texture;
  readonly filteredView: TextureView;
  readonly filteredLayer?: number;
  readonly filteredSize: number;
  readonly filterScratchTexture: Texture;
  readonly filterScratchView: TextureView;
  readonly outputFormat: TextureFormat;
  readonly filterPipeline: RenderPipeline;
  readonly filterGroup0: readonly BindGroup[] | undefined;
  readonly filterGroup1: BindGroup;
  readonly step: ReflectionProbeFilterGraphWork | undefined;
}

export interface ReflectionProbeGraphState {
  readonly work: readonly ReflectionProbeGraphWork[];
  readonly migrations?: readonly PmremArrayMigration[];
}

export interface ReflectionProbeFilterFrame extends PmremGraphFrame {
  readonly probeFilterWork?: ReflectionProbeGraphState;
}

function filterName(index: number, step: ReflectionProbeFilterGraphWork, copy: boolean): string {
  return `reflection-probe.${index}.${copy ? 'pmrem-copy' : 'pmrem'}.${step.mipLevel}.${step.faceIndex}`;
}

export function drawProbeTiles(
  pass: RhiRenderPassEncoder,
  work: ReflectionProbeGraphWork,
  step: ReflectionProbeFilterGraphWork,
): void {
  if (work.filterGroup0 === undefined) return;
  pass.setPipeline(work.filterPipeline);
  pass.setBindGroup(1, work.filterGroup1);
  for (let offset = 0; offset < PMREM_FACES_PER_STEP; offset++) {
    const group = work.filterGroup0[offset];
    if (group === undefined) continue;
    const viewport = pmremViewport(work.filteredSize, step.mipLevel, step.faceIndex + offset);
    pass.setBindGroup(0, group);
    pass.setViewport(viewport.x, viewport.y, viewport.width, viewport.height, 0, 1);
    pass.setScissorRect(viewport.x, viewport.y, viewport.width, viewport.height);
    pass.draw(3);
  }
}

export function copyProbeTiles(
  encoder: RhiCommandEncoder,
  source: Texture,
  scratch: Texture,
  work: ReflectionProbeGraphWork,
  step: ReflectionProbeFilterGraphWork,
): void {
  for (let offset = 0; offset < PMREM_FACES_PER_STEP; offset++) {
    const tile = pmremViewport(work.filteredSize, step.mipLevel, step.faceIndex + offset);
    encoder.copyTextureToTexture(
      { texture: source, origin: [tile.x, tile.y, work.filteredLayer ?? 0] },
      { texture: scratch, origin: [tile.x, tile.y, 0] },
      { width: tile.width, height: tile.height, depthOrArrayLayers: 1 },
    );
  }
}

/** Capture faces have already recorded. Filtering writes the reflection owner's candidate
 * layer and private scratch. Receivers keep their submitted layer until the owning fence. */
export function encodeReflectionProbeFilterState(
  encoder: RhiCommandEncoder,
  state: ReflectionProbeGraphState | undefined,
  issue: (encoder: RhiCommandEncoder, pass: PmremGraphPass) => void,
): void {
  if (state === undefined) return;
  let migration: PmremArrayMigration | undefined;
  let work: ReflectionProbeGraphWork | undefined;
  let step: ReflectionProbeFilterGraphWork | undefined;
  let name = '';
  function current<T>(value: T | undefined): T {
    if (value === undefined) throw new Error('Probe filter work requires its current recording');
    return value;
  }
  const migrate: PmremGraphPass = {
    kind: 'copy',
    get name() {
      return name;
    },
    profileName: REFLECTION_PROBE_FILTER_PHASES.migrate.name,
    encode(enc) {
      const move = current(migration);
      copyPmremLayers(enc, move, move.source.texture, move.target.texture);
    },
  };
  function filterAttachment(loadOp: 'clear' | 'load'): RenderPassDescriptor {
    return {
      get label() {
        return name;
      },
      colorAttachments: [
        {
          get view() {
            return current(work).filteredView;
          },
          loadOp,
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    };
  }
  const startAtlas = filterAttachment('clear');
  const continueAtlas = filterAttachment('load');
  const filter: PmremGraphPass = {
    kind: 'raster',
    get name() {
      return name;
    },
    profileName: REFLECTION_PROBE_FILTER_PHASES.filter.name,
    get descriptor() {
      const tile = current(step);
      return tile.mipLevel === 0 && tile.faceIndex === 0 ? startAtlas : continueAtlas;
    },
    encode(pass) {
      drawProbeTiles(pass, current(work), current(step));
    },
  };
  const copy: PmremGraphPass = {
    kind: 'copy',
    get name() {
      return name;
    },
    profileName: REFLECTION_PROBE_FILTER_PHASES.copy.name,
    encode(enc) {
      const source = current(work);
      copyProbeTiles(
        enc,
        source.filteredTexture,
        source.filterScratchTexture,
        source,
        current(step),
      );
    },
  };
  try {
    if (state.migrations !== undefined) {
      for (const move of state.migrations) {
        if (move.source.texture === move.target.texture) {
          throw new Error('PMREM migration requires distinct array generations');
        }
        migration = move;
        name = pmremMigrationName(move);
        issue(encoder, migrate);
      }
    }
    for (const job of state.work) {
      if (job.step === undefined) continue;
      if (
        job.filteredTexture === job.rawTexture ||
        job.filteredTexture === job.filterScratchTexture
      ) {
        throw new Error(
          'PMREM filtering requires separate source, destination and scratch textures',
        );
      }
      work = job;
      step = job.step;
      name = filterName(job.probeIndex, step, false);
      issue(encoder, filter);
      name = filterName(job.probeIndex, step, true);
      issue(encoder, copy);
    }
  } finally {
    work = step = migration = undefined;
    name = '';
  }
}

export function appendReflectionProbeFilterNames(
  state: ReflectionProbeGraphState | undefined,
  out: string[],
): void {
  if (state === undefined) return;
  for (const migration of state.migrations ?? []) out.push(pmremMigrationName(migration));
  for (const work of state.work) {
    if (work.step !== undefined) {
      out.push(
        filterName(work.probeIndex, work.step, false),
        filterName(work.probeIndex, work.step, true),
      );
    }
  }
}

/** The native stage owns its candidate atlas ports and issues migrations + tile steps on the frame encoder. */
export function addCurrentReflectionProbeFilters<Frame extends ReflectionProbeFilterFrame>(
  builder: PmremCommandGraph<Frame>,
): Result<void, RhiError> {
  return builder.addSubgraphPass('reflection-probe-filters', {
    executeIf(frame) {
      const state = frame.probeFilterWork;
      return state !== undefined && (state.work.length > 0 || (state.migrations?.length ?? 0) > 0);
    },
    commandsDirect(frame, issue) {
      encodeReflectionProbeFilterState(frame.encoder, frame.probeFilterWork, issue);
    },
  });
}

/** One scheduled probe filter step writes its atlas tiles, then seeds the next step. */
export function addReflectionProbePmremPasses<Frame extends PmremGraphFrame>(
  builder: PmremCommandGraph<Frame>,
  work: ReflectionProbeGraphWork,
): Result<void, RhiError> {
  const step = work.step;
  if (step === undefined) return ok(undefined);
  const added = builder.addRasterPass(filterName(work.probeIndex, step, false), {
    descriptor: {
      label: filterName(work.probeIndex, step, false),
      colorAttachments: [
        {
          view: work.filteredView,
          loadOp: step.mipLevel === 0 && step.faceIndex === 0 ? 'clear' : 'load',
          storeOp: 'store',
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        },
      ],
    },
    encodeDirect: (pass) => drawProbeTiles(pass, work, step),
  });
  if (!added.ok) return added;
  const copied = builder.addCopyPass(filterName(work.probeIndex, step, true), {
    encodeDirect: (encoder) =>
      copyProbeTiles(encoder, work.filteredTexture, work.filterScratchTexture, work, step),
  });
  if (!copied.ok) return copied;
  return ok(undefined);
}
