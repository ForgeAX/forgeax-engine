# Saved Catmull-Rom Paths & Distance Following

## Overview

`@forgeax/engine/scene/path` provides saved Catmull-Rom spline paths (`Path`, `PathFollower`, `DesiredPathPose`) for deterministic world-distance motion such as camera rails, patrol routes, and moving platforms, synchronized cleanly before transform propagation on `FixedUpdate`.

## Minimal Usage

```ts
import { preparePath, createPathSample } from '@forgeax/engine/scene/path';

const prepared = preparePath({
  points: [
    [0, 1, 0],
    [4, 1, 0],
    [8, 2, 4],
    [12, 1, 4],
  ],
  closed: false,
  subdivisions: 32,
});

if (prepared.ok) {
  const sample = createPathSample();
  prepared.value.sampleAtDistance(sample, 2.5);
}
```

## Parameters & Defaults

| Export | Role | Constraints / Defaults |
|:--|:--|:--|
| `preparePath(spec)` | Compiles control points into an arc-length-parameterized `PreparedPath` | Returns `Result<PreparedPath, PathError>`; enforces `PATH_MAX_POINTS` and `PATH_MAX_SUBDIVISIONS` |
| `advancePathDistance` | Advances signed distance along open or closed paths | Handles wrap/clamp/ping-pong distance semantics deterministically |
| `Path` / `PathFollower` | ECS components for authored keyed `SceneAsset` paths | Advances on `FixedUpdate` before `propagateTransforms` when `pathPlugin()` is installed |
| `DesiredPathPose` | Target pose output for physics-driven followers | Feed into kinematic character controllers or physics motors instead of writing dynamic body transforms directly |

## Limits & Diagnostics

- Install `pathPlugin()` in the World realm to drive `PathFollower` components automatically.
- Invalid control points (fewer than 2 distinct points, non-finite coordinates, or exceeding `PATH_MAX_POINTS` / `PATH_MAX_SUBDIVISIONS`) return structured `PathError` (`PathErrorCode`).
- For spline-driven skeletal joint chains, pair `Path` with `@forgeax/engine/animation/spline-ik` (`packages/animation/README.md`).
- See `packages/scene/README.md` for axis orientation, scale rules, and reimport behavior.
