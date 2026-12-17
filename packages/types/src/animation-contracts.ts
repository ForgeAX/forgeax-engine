// Animation clip and graph contracts.
import type { AssetHandle } from './asset-handle';

declare const animationTargetIdBrand: unique symbol;

export type AnimationTargetIdValue = string & {
  readonly [animationTargetIdBrand]: true;
};

/** Stable target identity linking a sampler to a scene entity. */
export interface AnimationTransformChannel {
  /** Stable animation target identity. */
  readonly targetId: AnimationTargetIdValue;
  readonly property: 'translation' | 'rotation' | 'scale' | 'weights';
  /** Sampler driving this channel. */
  readonly sampler: AnimationSampler;
}

/** An explicitly bound object/component property, using the same player clock. */
export interface AnimationPropertyChannel {
  readonly targetId: AnimationTargetIdValue;
  readonly property: 'property';
  /** Binding name supplied to bindObjectProperty or bindComponentProperty. */
  readonly binding: string;
  readonly sampler:
    | AnimationSampler
    | {
        readonly input: Float32Array;
        readonly output: readonly string[] | readonly boolean[];
        readonly interpolation: 'STEP';
      };
}

export type AnimationChannel = AnimationTransformChannel | AnimationPropertyChannel;

/** Animation sampler — keyframe curve for a single animation-target-property pair. */
export interface AnimationSampler {
  readonly input: Float32Array;
  readonly output: Float32Array;
  readonly interpolation: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
}

/** Animation clip asset POD shape. */
export interface AnimationClip {
  readonly kind: 'animation-clip';
  readonly duration: number;
  readonly channels: readonly AnimationChannel[];
  /** Sorted discrete keys; effects are consumed after pose evaluation. */
  readonly events?: readonly AnimationTimelineKey[];
}

/** Reusable per-target influence. It is ordinary program data, not a new asset kind. */
export interface AnimationMask {
  readonly defaultWeight: number;
  readonly targets: readonly {
    readonly targetId: AnimationTargetIdValue;
    readonly weight: number;
  }[];
}

/** Clip leaf node — samples a single `asset<animation-clip>` at the node's runtime seek-time. */
export interface AnimationGraphClipNode {
  readonly type: 'clip';
  readonly clip: string | AssetHandle<'animation-clip'>;
  readonly weight: number;
}

/** Blend node — normalizing lerp over its children. */
export interface AnimationGraphBlendNode {
  readonly type: 'blend';
  readonly children: readonly number[];
  readonly weight: number;
}

/** Add node — non-normalizing additive stack. */
export interface AnimationGraphAddNode {
  readonly type: 'add';
  readonly base: number;
  readonly additive: readonly number[];
  readonly weight: number;
}

/** Closed node union — exactly three variants (clip / blend / add). */
export type AnimationGraphNode =
  | AnimationGraphClipNode
  | AnimationGraphBlendNode
  | AnimationGraphAddNode;

/** AnimationGraph asset POD — a Clip/Blend/Add DAG with per-node static weights. */
export interface AnimationGraph {
  readonly kind: 'animation-graph';
  readonly nodes: readonly AnimationGraphNode[];
  readonly root: number;
}

/** Realm-neutral timeline commands. GUIDs resolve at the consuming owner. */
export type AnimationTimelineAction =
  | {
      readonly kind: 'method';
      readonly name: string;
      readonly args: readonly (number | string | boolean | null)[];
    }
  | { readonly kind: 'audio'; readonly clip: string | null; readonly fromPosition: number }
  | { readonly kind: 'animation'; readonly clip: string | null; readonly fromPosition: number };

export interface AnimationTimelineKey {
  readonly time: number;
  readonly targetId: AnimationTargetIdValue;
  readonly action: AnimationTimelineAction;
}
