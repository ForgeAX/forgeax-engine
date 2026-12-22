# Skeletal Skinning, Clips & Animation Graphs

## Overview

`@forgeax/engine/animation` provides keyframe `AnimationClip` playback (`AnimationPlayer`), blend spaces, layered animation masks, GPU skinning palettes, inverse kinematics (`createIKSolver`), curve-driven `spline-ik`, secondary spring-bone `skeletal-motion`, and morph targets.

## Minimal Usage

```ts
import {
  AnimationPlayer,
  animationClipContribution,
  animationPlugin,
  bindAnimationTargets,
  deriveAnimationTargetId,
} from '@forgeax/engine/animation';

// Register decoder (`animationClipContribution`), install `animationPlugin()`
// (or App option `animation: { cadence: 'fixed' }`), derive stable target IDs,
// bind targets, and attach `AnimationPlayer` to the root entity.
void [
  AnimationPlayer,
  animationClipContribution,
  animationPlugin,
  bindAnimationTargets,
  deriveAnimationTargetId,
];
```

## Parameters & Defaults

| Capability / Subpath | Entry Point | Notes |
|:--|:--|:--|
| Clips & playback | `animationPlugin()`, `AnimationPlayer`, `animationClipContribution`, `bindAnimationTargets` | Choose `animation: { cadence: 'fixed' }` in App assembly when combining animation with physics or skeletal motion |
| Blend spaces & graphs | Layered masks, clip cross-fades, and animation state graphs | Single App-installed animation owner shared across Main and Worker realms |
| Curve-driven joint chains | `@forgeax/engine/animation/spline-ik` (`splineIKPlugin()`, `SplineIK`) | Drives explicit root-to-tip chains from an ordinary saved `Path`; author base-pose systems between `SplineIKRestore` and `SplineIKSolve` |
| Spring hair / tail & physical skeleton blend | `@forgeax/engine/animation/skeletal-motion` (`skeletalMotionPlugin()`, `bindSkeletalMotion`) | Binds saved plain-JSON `SkeletalMotionDefinition`; requires fixed animation cadence and disjoint bone/physics writeback targets |

## Limits & Diagnostics

- Consume the App-installed animation plugin rather than installing a second playback plugin with a conflicting cadence.
- Keep bone `Transform` and Physics dynamic writeback targets strictly disjoint; reset discontinuous inputs before the next fixed tick.
- Inspect target ID mismatches, joint length/scale/twist errors, and stale bindings via structured animation diagnostics and `packages/animation/README.md`.
