// Standalone finite-volume ProbeBlend projection for KernelCompatRenderer inspection.

export interface ProbeBlendRecordInspection {
  readonly objectKey: number;
  readonly generation: number;
  readonly localBlendFraction: number;
  readonly shPreblend: readonly number[];
  readonly byteLength: number;
  readonly candidate: boolean;
  readonly accepted: boolean;
  readonly lastKnownGood: boolean;
  readonly sentinel: string | undefined;
  readonly probeBlendIndex: number;
  readonly contributors: readonly {
    readonly identity: string;
    readonly distance: number;
    readonly radius: number;
    readonly coverage: number;
    readonly q: number;
    readonly qHat: number;
    readonly alpha: number;
  }[];
  readonly qHatSum: number;
  readonly rStar: number;
  readonly fallbackReason: string | undefined;
}

export interface ProbeBlendInspection {
  readonly activeContributorCount: number;
  readonly admittedProbeCount: number;
  readonly coverage: number;
  readonly skyResidualFraction: number;
  readonly finite: boolean;
  readonly errorCode: 'capacity-exceeded' | 'invalid-admitted-prefix' | undefined;
  readonly records: readonly ProbeBlendRecordInspection[];
  readonly sky: {
    readonly available: boolean;
    readonly identity: string | undefined;
    readonly sourceKey: string | undefined;
    readonly irradiance: readonly [number, number, number];
    readonly fallbackReason: string | undefined;
  };
  readonly dirtyVisitCount: number;
  readonly dirtyReasons: readonly string[];
  readonly receipt: {
    readonly activeIdentities: readonly string[];
    readonly admittedIdentities: readonly string[];
    readonly rejectedIdentities: readonly string[];
    readonly stableOrder: readonly string[];
    readonly capacity: number;
    readonly scaleRadius: number;
    readonly finite: boolean;
    readonly overflowReason: 'active-count-exceeds-capacity' | undefined;
  };
}

const PROBE_BLEND_RECORD_CAPACITY = 64;

import { R_MIN } from '@forgeax/engine-types';

const PROBE_BLEND_RECORD_BYTE_SIZE = 160;

export interface CompatProbeInput {
  readonly identity: string;
  readonly position: readonly [number, number, number];
  readonly radius: number;
  readonly irradiance: ArrayLike<number>;
  readonly admitted: boolean;
}

export interface CompatProbeObjectInput {
  readonly objectKey: number;
  readonly generation: number;
  readonly position: readonly [number, number, number];
}

export interface CompatProbeSkyInput {
  readonly available: boolean;
  readonly identity?: string | undefined;
  readonly sourceKey?: string | undefined;
  readonly irradiance: readonly [number, number, number];
  readonly fallbackReason?: string | undefined;
}

function finiteVec(values: ArrayLike<number>, length: number): boolean {
  if (values.length < length) return false;
  for (let i = 0; i < length; i++) {
    if (!Number.isFinite(values[i])) return false;
  }
  return true;
}

function kahanError(sum: number, next: number, value: number): number {
  return Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
}

interface ProbeCandidate {
  readonly probe: CompatProbeInput;
  readonly distance: number;
}

interface RawProbeTerm {
  readonly identity: string;
  readonly distance: number;
  readonly radius: number;
  readonly coverage: number;
  readonly q: number;
  readonly qHat: number;
  alpha: number;
}

function isValidProbeInput(p: CompatProbeInput): boolean {
  return (
    p.admitted && Number.isFinite(p.radius) && p.radius >= R_MIN && finiteVec(p.irradiance, 27)
  );
}

function collectProbeCandidates(
  obj: CompatProbeObjectInput,
  probes: readonly CompatProbeInput[],
): ProbeCandidate[] {
  const candidates: ProbeCandidate[] = [];
  const ox = obj.position[0] ?? 0;
  const oy = obj.position[1] ?? 0;
  const oz = obj.position[2] ?? 0;
  for (const p of probes) {
    if (!isValidProbeInput(p)) continue;
    const distance = Math.hypot(
      ox - (p.position[0] ?? 0),
      oy - (p.position[1] ?? 0),
      oz - (p.position[2] ?? 0),
    );
    if (Number.isFinite(distance) && distance >= 0 && distance < p.radius) {
      candidates.push({ probe: p, distance });
    }
  }
  candidates.sort((a, b) => a.probe.identity.localeCompare(b.probe.identity));
  return candidates;
}

function computeBlendedSh(
  admitted: readonly ProbeCandidate[],
  rawTerms: readonly RawProbeTerm[],
  blendFraction: number,
): readonly number[] {
  const shPreblend = new Array<number>(27);
  for (let ch = 0; ch < 27; ch++) {
    let chSum = 0;
    let chCorr = 0;
    for (let i = 0; i < rawTerms.length; i++) {
      const val = ((admitted[i]?.probe.irradiance[ch] ?? 0) as number) * (rawTerms[i]?.alpha ?? 0);
      const next = chSum + val;
      chCorr += kahanError(chSum, next, val);
      chSum = next;
    }
    shPreblend[ch] = Math.fround((chSum + chCorr) * blendFraction);
  }
  return Object.freeze(shPreblend);
}

function evaluateAdmittedProbes(admitted: readonly ProbeCandidate[]): {
  readonly rStar: number;
  readonly qHatSum: number;
  readonly blendFraction: number;
  readonly rawTerms: readonly RawProbeTerm[];
} {
  let rStar = admitted[0]?.probe.radius ?? R_MIN;
  for (const c of admitted) {
    if (c.probe.radius < rStar) rStar = c.probe.radius;
  }
  let sum = 0;
  let corr = 0;
  let product = 1;
  const rawTerms: RawProbeTerm[] = [];
  for (const c of admitted) {
    const ratio = c.distance / c.probe.radius;
    const coverage = 1 - ratio * ratio;
    const rRatio = rStar / c.probe.radius;
    const qHat = coverage * rRatio * rRatio;
    const next = sum + qHat;
    corr += kahanError(sum, next, qHat);
    sum = next;
    product *= 1 - coverage;
    rawTerms.push({
      identity: c.probe.identity,
      distance: c.distance,
      radius: c.probe.radius,
      coverage,
      q: coverage / (c.probe.radius * c.probe.radius),
      qHat,
      alpha: 0,
    });
  }
  const qHatSum = sum + corr;
  const blendFraction = Math.fround(1 - product);
  for (const t of rawTerms) {
    t.alpha = qHatSum > 0 ? t.qHat / qHatSum : 0;
  }
  return { rStar, qHatSum, blendFraction, rawTerms };
}

function evaluateObjectRecord(
  obj: CompatProbeObjectInput,
  index: number,
  probes: readonly CompatProbeInput[],
): {
  readonly record: ProbeBlendRecordInspection;
  readonly activeIdentities: readonly string[];
  readonly admittedIdentities: readonly string[];
  readonly rejectedIdentities: readonly string[];
  readonly overflowed: boolean;
} {
  const candidates = collectProbeCandidates(obj, probes);
  const activeIdentities = candidates.map((c) => c.probe.identity);
  const overflowed = candidates.length > PROBE_BLEND_RECORD_CAPACITY;
  const admitted = overflowed ? candidates.slice(0, PROBE_BLEND_RECORD_CAPACITY) : candidates;
  const admittedIdentities = admitted.map((c) => c.probe.identity);
  const rejectedIdentities = overflowed ? activeIdentities.slice(PROBE_BLEND_RECORD_CAPACITY) : [];

  if (admitted.length === 0) {
    return {
      record: Object.freeze({
        objectKey: obj.objectKey,
        generation: obj.generation,
        localBlendFraction: 0,
        shPreblend: Object.freeze(new Array<number>(27).fill(0)),
        byteLength: PROBE_BLEND_RECORD_BYTE_SIZE,
        candidate: false,
        accepted: true,
        lastKnownGood: false,
        sentinel: probes.length > 0 ? 'outside-radius' : 'no-active',
        probeBlendIndex: index + 1,
        contributors: Object.freeze([]),
        qHatSum: 0,
        rStar: R_MIN,
        fallbackReason: undefined,
      }),
      activeIdentities,
      admittedIdentities,
      rejectedIdentities,
      overflowed,
    };
  }

  const { rStar, qHatSum, blendFraction, rawTerms } = evaluateAdmittedProbes(admitted);
  const shPreblend = computeBlendedSh(admitted, rawTerms, blendFraction);
  return {
    record: Object.freeze({
      objectKey: obj.objectKey,
      generation: obj.generation,
      localBlendFraction: blendFraction,
      shPreblend,
      byteLength: PROBE_BLEND_RECORD_BYTE_SIZE,
      candidate: false,
      accepted: true,
      lastKnownGood: true,
      sentinel: overflowed ? 'capacity-exceeded' : undefined,
      probeBlendIndex: index + 1,
      contributors: Object.freeze(rawTerms.map((t) => Object.freeze({ ...t }))),
      qHatSum,
      rStar,
      fallbackReason: undefined,
    }),
    activeIdentities,
    admittedIdentities,
    rejectedIdentities,
    overflowed,
  };
}

export class CompatProbeBlendSceneProjection {
  private hadProbes = false;
  private lastInspection: ProbeBlendInspection | undefined;

  hasLocalInputs(): boolean {
    return this.hadProbes;
  }

  reset(): void {
    this.hadProbes = false;
    this.lastInspection = undefined;
  }

  apply(input: {
    readonly objects: readonly CompatProbeObjectInput[];
    readonly probes: readonly CompatProbeInput[];
    readonly sky: CompatProbeSkyInput;
  }): void {
    this.hadProbes = input.probes.length > 0;
    const records: ProbeBlendRecordInspection[] = [];
    const activeSet = new Set<string>();
    const admittedSet = new Set<string>();
    const rejectedSet = new Set<string>();
    let anyOverflow = false;
    let minRadius = R_MIN;
    let hasRadius = false;

    for (const p of input.probes) {
      if (p.admitted && Number.isFinite(p.radius) && p.radius >= R_MIN) {
        if (!hasRadius || p.radius < minRadius) {
          minRadius = p.radius;
          hasRadius = true;
        }
      }
    }

    for (let i = 0; i < input.objects.length; i++) {
      const obj = input.objects[i];
      if (obj === undefined) continue;
      const evaluated = evaluateObjectRecord(obj, i, input.probes);
      records.push(evaluated.record);
      for (const id of evaluated.activeIdentities) activeSet.add(id);
      for (const id of evaluated.admittedIdentities) admittedSet.add(id);
      for (const id of evaluated.rejectedIdentities) rejectedSet.add(id);
      if (evaluated.overflowed) anyOverflow = true;
    }

    const first = records[0];
    const coverage = first?.localBlendFraction ?? 0;
    const skyResidualFraction = Math.max(0, Math.min(1, 1 - coverage));
    const activeIdentities = Object.freeze([...activeSet].sort());
    const admittedIdentities = Object.freeze([...admittedSet].sort());
    const rejectedIdentities = Object.freeze([...rejectedSet].sort());
    const finite = records.every(
      (r) =>
        Number.isFinite(r.localBlendFraction) &&
        r.shPreblend.every((v: number) => Number.isFinite(v)),
    );

    this.lastInspection = Object.freeze({
      activeContributorCount: activeIdentities.length,
      admittedProbeCount: admittedIdentities.length,
      coverage,
      skyResidualFraction,
      finite,
      errorCode: anyOverflow ? ('capacity-exceeded' as const) : undefined,
      records: Object.freeze(records),
      sky: Object.freeze({
        available: input.sky.available,
        identity: input.sky.identity,
        sourceKey: input.sky.sourceKey,
        irradiance: Object.freeze([
          input.sky.irradiance[0],
          input.sky.irradiance[1],
          input.sky.irradiance[2],
        ] as const),
        fallbackReason: input.sky.fallbackReason,
      }),
      dirtyVisitCount: records.length,
      dirtyReasons: Object.freeze(records.length > 0 ? ['probe-apply'] : []),
      receipt: Object.freeze({
        activeIdentities,
        admittedIdentities,
        rejectedIdentities,
        stableOrder: admittedIdentities,
        capacity: PROBE_BLEND_RECORD_CAPACITY,
        scaleRadius: minRadius,
        finite,
        overflowReason: anyOverflow ? ('active-count-exceeds-capacity' as const) : undefined,
      }),
    });
  }

  inspect(): ProbeBlendInspection | undefined {
    return this.lastInspection;
  }
}
