import type { EntityHandle, World } from '@forgeax/engine-ecs';
import { type Quat, quat, type Vec3, vec3 } from '@forgeax/engine-math';
import { ChildOf } from '@forgeax/engine-scene';
import { AnimationBindingError } from './errors';
import { SkeletonPose } from './skeleton-pose';

/** A source and a target joint run, each listed from its root end to its tip. */
export interface RetargetChain {
  readonly source: readonly EntityHandle[];
  readonly target: readonly EntityHandle[];
}

/** A mapped target foot pinned to its source foot; its parent and grandparent form the leg. */
export interface RetargetFoot {
  readonly source: EntityHandle;
  readonly target: EntityHandle;
}

export interface SkeletonRetargetOptions {
  readonly pairs: readonly { readonly source: EntityHandle; readonly target: EntityHandle }[];
  /**
   * Transfer the source root's translation delta, scaled by this factor or by the ratio of
   * the two roots' reference heights (+Y) with `'hip-height'`. Absent keeps the target's.
   */
  readonly rootTranslationScale?: number | 'hip-height';
  /** Turn each target bone of the reference pose to its source bone's model direction. */
  readonly alignReference?: boolean;
  /** Runs of different joint counts; rotation is shared out by normalized length. */
  readonly chains?: readonly RetargetChain[];
  /** Pin each target foot to the source foot scaled by the hip-height ratio. */
  readonly feet?: readonly RetargetFoot[];
}

/** Source sample for one target joint: between two source joints at `alpha`. */
interface SourceSample {
  readonly a: number;
  readonly b: number;
  readonly alpha: number;
}

interface CompiledFoot {
  readonly source: number;
  readonly upper: number;
  readonly lower: number;
  readonly end: number;
}

function invalid(reason: string): never {
  throw new AnimationBindingError('animation-skeleton-invalid', { reason });
}

function modelPosition(pose: SkeletonPose, index: number, out: Vec3): Vec3 {
  const m = pose.matrices[index] as Float32Array;
  return vec3.set(out, m[12] as number, m[13] as number, m[14] as number);
}

/** Cumulative reference length along a run, normalized to [0, 1]. */
function runParameters(pose: SkeletonPose, run: readonly number[]): number[] {
  const at = vec3.create();
  const previous = vec3.create();
  const lengths = [0];
  modelPosition(pose, run[0] as number, previous);
  for (let i = 1; i < run.length; i++) {
    modelPosition(pose, run[i] as number, at);
    lengths.push((lengths[i - 1] as number) + vec3.distance(at, previous));
    vec3.copy(previous, at);
  }
  const total = lengths[lengths.length - 1] as number;
  return lengths.map((length, i) =>
    total > 0 ? length / total : run.length > 1 ? i / (run.length - 1) : 0,
  );
}

function isLine(pose: SkeletonPose, run: readonly number[]): boolean {
  for (let i = 1; i < run.length; i++)
    if (pose.parents[run[i] as number] !== run[i - 1]) return false;
  return run.length > 0;
}

function chainSamples(
  source: SkeletonPose,
  target: SkeletonPose,
  chain: { readonly source: number[]; readonly target: number[] },
  samples: Map<number, SourceSample>,
): void {
  const s = runParameters(source, chain.source);
  const t = runParameters(target, chain.target);
  for (let i = 0; i < chain.target.length; i++) {
    const at = t[i] as number;
    let j = 0;
    while (j < s.length - 2 && (s[j + 1] as number) < at) j++;
    const a = chain.source[j] as number;
    const b = chain.source[Math.min(j + 1, s.length - 1)] as number;
    const span = (s[Math.min(j + 1, s.length - 1)] as number) - (s[j] as number);
    const alpha = span > 0 ? Math.min(1, Math.max(0, (at - (s[j] as number)) / span)) : 0;
    samples.set(chain.target[i] as number, { a, b, alpha });
  }
}

function samplePosition(pose: SkeletonPose, sample: SourceSample, out: Vec3): Vec3 {
  const a = modelPosition(pose, sample.a, vec3.create());
  modelPosition(pose, sample.b, out);
  return vec3.lerp(out, a, out, sample.alpha);
}

/**
 * Reference rotations of the target, each bone turned onto its source bone's direction. A
 * joint with no single mapped child (an end, or a fork such as the hips) takes its parent's
 * turn, so a hand stays as its forearm left it.
 */
function alignedReference(
  source: SkeletonPose,
  target: SkeletonPose,
  samples: ReadonlyMap<number, SourceSample>,
): Quat[] {
  const children = new Map<number, number[]>();
  for (const index of samples.keys()) {
    const parent = target.parents[index] as number;
    if (parent >= 0 && samples.has(parent))
      children.set(parent, [...(children.get(parent) ?? []), index]);
  }
  const turns = target.entities.map(() => quat.identity(quat.create()));
  const from = vec3.create();
  const to = vec3.create();
  const scratch = vec3.create();
  // Pose indices list parents first.
  for (let index = 0; index < target.entities.length; index++) {
    const parent = target.parents[index] as number;
    const turn = turns[index] as (typeof turns)[number];
    if (parent >= 0) turn.set(turns[parent] as (typeof turns)[number]);
    const list = children.get(index);
    const joint = samples.get(index);
    if (list?.length !== 1 || joint === undefined) continue;
    const child = list[0] as number;
    vec3.sub(from, modelPosition(target, child, scratch), modelPosition(target, index, from));
    vec3.sub(
      to,
      samplePosition(source, samples.get(child) as SourceSample, scratch),
      samplePosition(source, joint, to),
    );
    if (vec3.length(from) === 0 || vec3.length(to) === 0) continue;
    quat.fromUnitVectors(turn, vec3.normalize(from, from), vec3.normalize(to, to));
  }
  return target.globalRotations.map((rotation, index) =>
    quat.multiply(quat.create(), turns[index] as (typeof turns)[number], rotation),
  );
}

/** Rotate joint `index` by the model-space rotation `turn`, keeping its parent. */
function turnJoint(pose: SkeletonPose, index: number, turn: Quat): void {
  const desired = quat.multiply(
    quat.create(),
    turn,
    pose.globalRotations[index] as (typeof pose.globalRotations)[number],
  );
  const parent = pose.parents[index] as number;
  if (parent >= 0)
    quat.multiply(
      desired,
      quat.invert(
        quat.create(),
        pose.globalRotations[parent] as (typeof pose.globalRotations)[number],
      ),
      desired,
    );
  quat.normalize(pose.rotations[index] as (typeof pose.rotations)[number], desired);
  pose.update(index);
}

/**
 * Shortest rotation from unit `v` to unit `w`. Unlike `quat.fromUnitVectors`, it keeps
 * sub-milliradian turns, which a pinned foot needs near full reach.
 */
function turnBetween(out: Quat, v: Vec3, w: Vec3): Quat {
  const d = vec3.dot(v, w);
  if (d < -0.999) return quat.fromUnitVectors(out, v, w);
  const c = vec3.cross(vec3.create(), v, w);
  out.set([c[0] as number, c[1] as number, c[2] as number, 1 + d]);
  return quat.normalize(out, out);
}

/** Two-bone solve in model space: bend the middle joint for the reach, then aim the upper. */
function pinFoot(pose: SkeletonPose, foot: CompiledFoot, goal: Vec3, weight: number): void {
  const u = modelPosition(pose, foot.upper, vec3.create());
  const l = modelPosition(pose, foot.lower, vec3.create());
  const e = modelPosition(pose, foot.end, vec3.create());
  const p = vec3.sub(vec3.create(), u, l);
  const q = vec3.sub(vec3.create(), e, l);
  const a = vec3.length(p);
  const b = vec3.length(q);
  const axis = vec3.cross(vec3.create(), p, q);
  if (a === 0 || b === 0 || vec3.length(axis) < 1e-9 * a * b) return;
  const reach = Math.min(a + b, Math.max(Math.abs(a - b), vec3.distance(goal, u)));
  // atan2 forms stay accurate near a straight limb, where acos loses half its digits.
  const current = Math.atan2(vec3.length(axis), vec3.dot(p, q));
  const heron = (a + b + reach) * (b + reach - a) * (a + reach - b) * Math.max(0, a + b - reach);
  const desired = Math.atan2(Math.sqrt(Math.max(0, heron)), a * a + b * b - reach * reach);
  const turn = quat.fromAxisAngle(
    quat.create(),
    vec3.normalize(axis, axis),
    weight * (desired - current),
  );
  turnJoint(pose, foot.lower, turn);
  modelPosition(pose, foot.end, e);
  const reachNow = vec3.normalize(vec3.create(), vec3.sub(e, e, u));
  const wanted = vec3.sub(vec3.create(), goal, u);
  if (vec3.length(wanted) === 0) return;
  turnBetween(turn, reachNow, vec3.normalize(wanted, wanted));
  turnJoint(pose, foot.upper, quat.slerp(turn, quat.identity(quat.create()), turn, weight));
}

function poseIndex(pose: SkeletonPose, entity: EntityHandle): number {
  return pose.indices.get(entity) ?? invalid('chain or foot joint outside the compiled skeleton');
}

function rootHeight(pose: SkeletonPose): number {
  const height = (pose.matrices[0] as Float32Array)[13] as number;
  return height > 0 ? height : invalid('hip-height needs a root above its parent origin (+Y)');
}

function checkOptions(options: SkeletonRetargetOptions): void {
  const rootScale = options.rootTranslationScale;
  if (
    rootScale !== undefined &&
    rootScale !== 'hip-height' &&
    (!Number.isFinite(rootScale) || rootScale < 0)
  )
    throw new AnimationBindingError('animation-solver-options-invalid', { rootScale });
}

/** Both reference poses, and the source sample of every written target joint. */
function compileMapping(world: World, options: SkeletonRetargetOptions) {
  const pairs = [...options.pairs];
  const chains = options.chains ?? [];
  const feet = options.feet ?? [];
  const targets = [...pairs.map((pair) => pair.target), ...chains.flatMap((chain) => chain.target)];
  const sources = [
    ...pairs.map((pair) => pair.source),
    ...chains.flatMap((chain) => chain.source),
    ...feet.map((foot) => foot.source),
  ];
  if (
    pairs.length === 0 ||
    targets.length > 256 ||
    new Set(targets).size !== targets.length ||
    targets.some((entity) => sources.includes(entity))
  )
    invalid('requires 1..256 unique target joints disjoint from source');
  const parentOf = (entity: EntityHandle) => {
    const parent = world.get(entity, ChildOf);
    return parent.ok ? parent.value.parent : null;
  };
  const source = new SkeletonPose(world, sources, parentOf(pairs[0]?.source as EntityHandle));
  const target = new SkeletonPose(world, targets, parentOf(pairs[0]?.target as EntityHandle));
  if (
    source.parents.filter((parent) => parent === -1).length !== 1 ||
    target.parents.filter((parent) => parent === -1).length !== 1 ||
    source.entities[0] !== pairs[0]?.source ||
    target.entities[0] !== pairs[0]?.target
  )
    invalid('first pair must name both skeleton roots');
  if (target.entities.some((entity) => source.indices.has(entity)))
    invalid('source and target poses overlap through their hierarchy');
  const samples = new Map<number, SourceSample>();
  for (const pair of pairs) {
    const index = poseIndex(source, pair.source);
    samples.set(poseIndex(target, pair.target), { a: index, b: index, alpha: 0 });
  }
  for (const chain of chains) {
    const run = {
      source: chain.source.map((entity) => poseIndex(source, entity)),
      target: chain.target.map((entity) => poseIndex(target, entity)),
    };
    if (!isLine(source, run.source) || !isLine(target, run.target))
      invalid('a chain lists a parent-to-child line of joints on each side');
    chainSamples(source, target, run, samples);
  }
  const compiledFeet: CompiledFoot[] = feet.map((foot) => {
    const end = poseIndex(target, foot.target);
    const lower = target.parents[end] as number;
    const upper = lower >= 0 ? (target.parents[lower] as number) : -1;
    if (upper < 0 || !samples.has(lower) || !samples.has(upper))
      invalid('a pinned foot needs mapped parent and grandparent joints');
    return { source: poseIndex(source, foot.source), upper, lower, end };
  });
  return { source, target, samples, compiledFeet };
}

/** The same model-space transfer kernel serves live World poses and offline samples. */
export function compileRetarget(world: World, options: SkeletonRetargetOptions) {
  checkOptions(options);
  const rootScale = options.rootTranslationScale;
  const { source, target, samples, compiledFeet } = compileMapping(world, options);
  const targetIndices = [...samples.keys()].sort((a, b) => a - b);
  const hipRatio =
    rootScale === 'hip-height' || compiledFeet.length > 0
      ? rootHeight(target) / rootHeight(source)
      : 1;
  const translationScale = rootScale === 'hip-height' ? hipRatio : rootScale;
  const sourceRestInverse = source.globalRotations.map((rotation) =>
    quat.invert(quat.create(), rotation),
  );
  const targetRest = options.alignReference
    ? alignedReference(source, target, samples)
    : target.globalRotations.map((rotation) => quat.clone(rotation));
  const targetRestPosition = target.positions.map((position) => vec3.clone(position));
  const sourceRootRest = vec3.clone(source.positions[0] as (typeof source.positions)[number]);
  const delta = quat.create();
  const deltaB = quat.create();
  const desired = quat.create();
  const inverse = quat.create();
  const goal = vec3.create();
  const sourceRoot = vec3.create();
  const targetRoot = vec3.create();
  const sourceDelta = (sample: SourceSample) => {
    quat.multiply(
      delta,
      source.globalRotations[sample.a] as (typeof source.globalRotations)[number],
      sourceRestInverse[sample.a] as (typeof sourceRestInverse)[number],
    );
    if (sample.alpha === 0) return delta;
    quat.multiply(
      deltaB,
      source.globalRotations[sample.b] as (typeof source.globalRotations)[number],
      sourceRestInverse[sample.b] as (typeof sourceRestInverse)[number],
    );
    return quat.slerp(delta, delta, deltaB, sample.alpha);
  };
  return {
    source,
    target,
    targetIndices,
    /** Whether the transfer writes the root translation. */
    translates: translationScale !== undefined,
    transfer(weight: number) {
      for (let i = 0; i < target.entities.length; i++) {
        const sample = samples.get(i);
        if (sample !== undefined) {
          quat.multiply(desired, sourceDelta(sample), targetRest[i] as (typeof targetRest)[number]);
          const parent = target.parents[i] as number;
          if (parent >= 0) {
            quat.invert(
              inverse,
              target.globalRotations[parent] as (typeof target.globalRotations)[number],
            );
            quat.multiply(desired, inverse, desired);
          }
          const rotation = target.rotations[i] as (typeof target.rotations)[number];
          if (weight === 1) quat.normalize(rotation, desired);
          else quat.slerp(rotation, rotation, desired, weight);
        }
        target.update(i, i + 1);
      }
      if (translationScale !== undefined) {
        const position = target.positions[0] as (typeof target.positions)[number];
        const current = source.positions[0] as (typeof source.positions)[number];
        const rest = targetRestPosition[0] as (typeof targetRestPosition)[number];
        for (let i = 0; i < 3; i++)
          position[i] =
            (position[i] as number) +
            weight *
              ((rest[i] as number) +
                translationScale * ((current[i] as number) - (sourceRootRest[i] as number)) -
                (position[i] as number));
        target.update(0);
      }
      if (compiledFeet.length === 0 || weight === 0) return;
      modelPosition(source, 0, sourceRoot);
      modelPosition(target, 0, targetRoot);
      for (const foot of compiledFeet) {
        modelPosition(source, foot.source, goal);
        vec3.add(goal, targetRoot, vec3.scale(goal, vec3.sub(goal, goal, sourceRoot), hipRatio));
        pinFoot(target, foot, goal, weight);
      }
    },
  };
}
