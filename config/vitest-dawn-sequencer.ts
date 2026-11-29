import { relative } from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { coreValidationFiles } from '../scripts/ci/core-validation.mjs';
import {
  DAWN_GATE_GROUPS,
  DAWN_GATE_SHARDS,
  DAWN_ORDINARY_EXCLUSIVE_FILES,
  DAWN_ORDINARY_FILE_FAMILIES,
  dawnAuthoringCapturesOutsideCi,
  dawnGateShards,
  dawnMatrixOwnsGroup,
  dawnNativeConcurrency,
  dawnNativeLaneReserve,
  dawnProfileGroup,
  nightlyDawnSmokeFiles,
} from '../scripts/ci/dawn-gate-roster.mjs';
import coreCoverageTimings from '../scripts/ci/modeling-core-coverage-file-seconds.json' with {
  type: 'json',
};
import coverageTimings from '../scripts/ci/modeling-coverage-file-seconds.json' with {
  type: 'json',
};

import {
  dawnPlanningFileCosts,
  dawnPlanningOwnerCosts,
  dawnSplitSmokeOwnerCosts,
} from './dawn-timings.ts';

// Timings from the full instrumented Modeling roster qualify only that profile.
const modelingCoverageCosts = new Map(
  Object.entries({
    ...coverageTimings.files,
    ...(process.env.FORGEAX_CI_CORE_VALIDATION === '1' ? {} : coverageTimings.fullProfile.files),
  }),
);

const fileSeconds = dawnPlanningFileCosts();
// A completed full run can identify a long ordinary file before its first
// daily receipt. Use that cost only for ordering within the assigned shard.
const fullFileSeconds = dawnPlanningFileCosts({
  FORGEAX_CI_CORE_VALIDATION: '0',
  FORGEAX_DAWN_LIGHTWEIGHT: '0',
});
const tailSeconds = dawnPlanningOwnerCosts();
const splitSmokeOwnerSeconds = dawnSplitSmokeOwnerCosts();
const unmeasuredFileSeconds = Math.max(...fileSeconds.values());
// New complete owners use the existing conservative file forecast until a
// completed run supplies an owner measurement. This does not change deadlines.
const localAuthoringOnly = new Set([
  ...dawnAuthoringCapturesOutsideCi(),
  ...nightlyDawnSmokeFiles(),
]);
for (const group of DAWN_GATE_GROUPS) {
  if (group.files.length > 0) {
    tailSeconds.set(
      group.id,
      tailSeconds.get(group.id) ??
        coreValidationFiles(group.files)
          .filter((file) => !localAuthoringOnly.has(file))
          .reduce((sum, file) => sum + (fileSeconds.get(file) ?? unmeasuredFileSeconds), 0),
    );
  }
  // The split nightly has measured its remaining native work after smoke moves.
  // Other profiles retain their existing owner forecasts and placement reserves.
  const observedSplitCost = splitSmokeOwnerSeconds.get(group.id);
  if (observedSplitCost !== undefined) {
    tailSeconds.set(group.id, observedSplitCost);
  } else if (
    'placementReserveSeconds' in group &&
    typeof group.placementReserveSeconds === 'number'
  ) {
    tailSeconds.set(
      group.id,
      Math.max(tailSeconds.get(group.id) ?? 0, group.placementReserveSeconds),
    );
  }
  if (
    !dawnMatrixOwnsGroup(group.id) ||
    (group.files.length > 0 &&
      coreValidationFiles(group.files).every((file) => localAuthoringOnly.has(file)))
  ) {
    tailSeconds.set(group.id, 0);
  }
}

type DawnOrdinaryWorkers = 1 | 2;

/** Balance current complete owners; archived layouts are observations, not constraints. */
// Keep split files in the anchor's original logical owner and physical lane.
// Old receipts charge the complete family to that anchor exactly once.
export function planDawnShards(
  files: TestSpecification[],
  root: string,
  ordinaryWorkers: DawnOrdinaryWorkers = 1,
): TestSpecification[][] {
  const byPath = new Map(
    files.map((file) => [relative(root, file.moduleId).replaceAll('\\', '/'), file]),
  );
  const children = new Set<TestSpecification>();
  const families = new Map<TestSpecification, TestSpecification[]>();
  for (const family of DAWN_ORDINARY_FILE_FAMILIES) {
    const anchor = byPath.get(family.anchor);
    const members = family.children.flatMap((path) => byPath.get(path) ?? []);
    if (members.length === 0) continue;
    if (!anchor || members.length !== family.children.length)
      throw new Error('Dawn file family requires its complete population');
    families.set(anchor, members);
    for (const member of members) children.add(member);
  }
  return planDawnFileOwners(
    files.filter((file) => !children.has(file)),
    root,
    ordinaryWorkers,
  ).map((lane) => lane.flatMap((file) => [file, ...(families.get(file) ?? [])]));
}

function planDawnFileOwners(
  files: TestSpecification[],
  root: string,
  ordinaryWorkers: DawnOrdinaryWorkers = 1,
): TestSpecification[][] {
  if (ordinaryWorkers !== 1 && ordinaryWorkers !== 2)
    throw new Error('Dawn planning requires exactly one or two ordinary workers');
  const bins = dawnGateShards().map((owners) => ({
    acceptsExclusive: DAWN_GATE_GROUPS.some(
      (group) => owners.includes(group.id) && group.fullMemoryPhases === true,
    ),
    files: [] as TestSpecification[],
    seconds: dawnNativeLaneReserve(
      DAWN_GATE_GROUPS.filter(
        ({ id, files, vitestShard }) =>
          owners.includes(id) &&
          (vitestShard || files.some((file) => !localAuthoringOnly.has(file))),
      ).map((group) => dawnProfileGroup(group, process.env)),
      tailSeconds,
      dawnNativeConcurrency(process.env, ordinaryWorkers),
    ),
  }));
  return partitionFiles(files, root, bins, fileSeconds, true, ordinaryWorkers);
}

function partitionFiles(
  files: TestSpecification[],
  root: string,
  bins: { files: TestSpecification[]; seconds: number; acceptsExclusive?: boolean }[],
  weights: ReadonlyMap<string, number>,
  spreadFirstWave = false,
  workers: DawnOrdinaryWorkers = 1,
): TestSpecification[][] {
  const fallback = Math.max(...weights.values());
  const ranked = files
    .map((specification) => {
      const path = relative(root, specification.moduleId).replaceAll('\\', '/');
      return {
        specification,
        path,
        exclusive: workers === 2 && DAWN_ORDINARY_EXCLUSIVE_FILES.has(path),
        seconds: weights.get(path) ?? fallback,
      };
    })
    .sort(
      (a, b) =>
        b.seconds - a.seconds ||
        Number(b.exclusive) - Number(a.exclusive) ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    );
  // Preserve qualified placement when discovery adds unmeasured files. New
  // owners retain the full fallback cost and backfill the established loads.
  const cohorts = spreadFirstWave
    ? [
        ranked.filter((file) => weights.has(file.path)),
        ranked.filter((file) => !weights.has(file.path)),
      ]
    : [ranked];
  for (const [index, cohort] of cohorts.entries()) {
    // Native reserves must not admit several largest owners before peers.
    const occupied = new Set(
      index === 1
        ? ranked
            .slice(0, bins.length)
            .flatMap((file) => bins.filter((bin) => bin.files.includes(file.specification)))
        : [],
    );
    const firstWave = new Set(spreadFirstWave ? bins.filter((bin) => !occupied.has(bin)) : []);
    for (const file of cohort) {
      const candidates = file.exclusive ? bins.filter((bin) => bin.acceptsExclusive) : bins;
      const unoccupied = candidates.filter((bin) => firstWave.has(bin));
      const eligible = unoccupied.length > 0 ? unoccupied : candidates;
      const target = eligible.reduce((best, bin) => (bin.seconds < best.seconds ? bin : best));
      firstWave.delete(target);
      target.files.push(file.specification);
      target.seconds += file.exclusive ? file.seconds : file.seconds / workers;
    }
  }
  return bins.map((bin) => bin.files);
}

function modelingCoveragePartition(
  files: TestSpecification[],
  root: string,
  shard: { index: number; count: number },
): TestSpecification[] {
  const bins = Array.from({ length: shard.count }, () => ({ files: [], seconds: 0 }));
  const timings =
    process.env.FORGEAX_CI_CORE_VALIDATION === '1'
      ? new Map(Object.entries(coreCoverageTimings.files))
      : modelingCoverageCosts;
  const selected = partitionFiles(files, root, bins, timings)[shard.index - 1];
  if (!selected) throw new Error(`Modeling shard index is outside ${shard.count} partitions`);
  return selected;
}

export class DawnSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const ordered = await super.sort(files);
    if (
      this.ctx.config.shard &&
      this.ctx.config.coverage?.enabled &&
      process.env.FORGEAX_CI_CORE_VALIDATION !== '1' &&
      files.every((file) => file.project.name === '@forgeax/engine-modeling')
    ) {
      const cost = ({ moduleId }: TestSpecification) =>
        modelingCoverageCosts.get(relative(this.ctx.config.root, moduleId).replaceAll('\\', '/')) ??
        0;
      return ordered.sort((left, right) => cost(right) - cost(left));
    }
    if (
      !this.ctx.config.shard ||
      !['0', '1'].includes(process.env.FORGEAX_CI_CORE_VALIDATION ?? '') ||
      process.env.FORGEAX_DAWN_LIGHTWEIGHT !== process.env.FORGEAX_CI_CORE_VALIDATION ||
      files.some((file) => file.project.name !== 'dawn')
    ) {
      return ordered;
    }
    // Both native profiles have their own timings. Start unmeasured full
    // journeys early so a long first observation can overlap ordinary files.
    const fallback = process.env.FORGEAX_CI_CORE_VALIDATION === '0' ? unmeasuredFileSeconds : 0;
    const cost = ({ moduleId }: TestSpecification) => {
      const file = relative(this.ctx.config.root, moduleId).replaceAll('\\', '/');
      return fileSeconds.get(file) ?? fullFileSeconds.get(file) ?? fallback;
    };
    return ordered.sort((left, right) => cost(right) - cost(left));
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (
      shard &&
      this.ctx.config.coverage?.enabled &&
      files.length > 0 &&
      files.every((specification) => specification.project.name === '@forgeax/engine-modeling')
    ) {
      return modelingCoveragePartition(files, this.ctx.config.root, shard);
    }
    if (files.some((specification) => specification.project.name !== 'dawn')) {
      return super.shard(files);
    }
    if (!shard) return files;
    if (shard.count !== DAWN_GATE_SHARDS.length) {
      throw new Error(`Dawn requires ${DAWN_GATE_SHARDS.length} complete ordinary partitions`);
    }
    const owner = `ordinary-${shard.index}`;
    const lane = dawnGateShards().findIndex((owners) => owners.includes(owner));
    if (lane < 0) throw new Error(`Dawn ordinary owner has no native lane: ${owner}`);
    // An OOM-affected lane can execute serially while every lane still uses
    // the same admitted partition. The remaining lanes use their project pool.
    const phase = process.env.FORGEAX_DAWN_ORDINARY_MEMORY_PHASE;
    if (
      phase !== undefined &&
      (!DAWN_GATE_GROUPS.find((group) => group.id === owner)?.serialOrdinary ||
        (phase !== 'exclusive' && phase !== 'bounded'))
    )
      throw new Error(`Invalid Dawn memory phase ${phase} for ${owner}`);
    const plannedWorkers = process.env.FORGEAX_DAWN_SERIAL_ORDINARY;
    // Both memory phases are admitted by the same two-worker parent.
    const workers =
      phase !== undefined
        ? 2
        : plannedWorkers === undefined
          ? files[0]?.project.config.maxWorkers
          : Number(plannedWorkers);
    if (workers !== 1 && workers !== 2)
      throw new Error('Dawn project must resolve exactly one or two ordinary workers');
    const selected = planDawnShards(files, this.ctx.config.root, workers)[lane];
    if (!selected) throw new Error(`Dawn shard index is outside ${shard.count} partitions`);
    if (phase === undefined) return selected;
    return selected.filter(({ moduleId }) => {
      const file = relative(this.ctx.config.root, moduleId).replaceAll('\\', '/');
      return DAWN_ORDINARY_EXCLUSIVE_FILES.has(file) === (phase === 'exclusive');
    });
  }
}
