# `@forgeax/engine-animation`

Skeletal animation playback (`AnimationPlayer`), blend spaces, layered animation masks, GPU skinning palettes, inverse kinematics (`createIKSolver`), spline IK, secondary spring bone motion, and morph targets.

## Feature Documentation

- [Skeletal Skinning, Clips & Animation Graphs](features/skeletal-animation.md) (`simulation.animation`)
- Consumer guide: [Assets Skill](../pack/features/pack-pipeline.md)

## Quick start

```ts
import {
  AnimationPlayer,
  animationClipContribution,
  AnimationTargetId,
  animationPlugin,
  bindAnimationTargets,
  deriveAnimationTargetId,
} from '@forgeax/engine-animation';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { ChildOf, Name, Transform } from '@forgeax/engine-scene';
import type { AnimationClip } from '@forgeax/engine-types';

const assets = new AssetRegistry();
assets.installDecoder(animationClipContribution.kind, animationClipContribution.decoder);
const world = new World({ assets });
const context = await createWorldContext(world, [animationPlugin()]);

const targetId = deriveAnimationTargetId(['Root', 'Planet']);
const clip = {
  kind: 'animation-clip',
  duration: 1,
  channels: [{
    targetId,
    property: 'translation',
    sampler: {
      input: new Float32Array([0, 1]),
      output: new Float32Array([0, 0, 0, 4, 0, 0]),
      interpolation: 'LINEAR',
    },
  }],
} satisfies AnimationClip;
const clipHandle = assets.create(clip).unwrap();
const slots = {
  clips: [clipHandle],
  times: [0],
  weights: [1],
  speeds: [1],
};
const player = world.spawn(
  { component: Transform, data: {} },
  { component: Name, data: { value: 'Root' } },
  { component: AnimationPlayer, data: slots },
).unwrap();
const target = world.spawn(
  { component: Transform, data: {} },
  { component: Name, data: { value: 'Planet' } },
  { component: ChildOf, data: { parent: player } },
  { component: AnimationTargetId, data: { value: targetId } },
).unwrap();

const bound = bindAnimationTargets(world, player, [target]);
if (!bound.ok) throw bound.error;
world.update(1 / 60);
await context.fiber.restart();
```

## Identity and ownership

- `AnimationTargetId` is the stable authored identity. Its wire value is exactly **32 lowercase hexadecimal** characters derived by hashing UTF-8 path segments with BLAKE3 and formatting as UUID v8.
- When `bindAnimationTargets(world, player, targets)` creates a missing ID, it derives it from the complete `Name` lineage from the player through the target.
- Importers persist IDs derived from the source asset root through each target; a synthetic runtime controller above that asset root is not part of the authored path.
- Animation channels carry one `targetId` (replacing the retired `targetPath` wire without dual reads).
- TypeScript is the primary animation-control language; ForgeAX does not require a mandatory native animation FSM asset.

## Error recovery

Never parse `message`. Branch on `error.code`, inspect `error.detail`, and follow `error.hint`.

| Code | Repair |
|:--|:--|
| `animation-target-player-invalid` | Keep a live player entity with `AnimationPlayer`. |
| `animation-target-invalid` | Keep a live target with `Transform`. |
| `animation-target-outside-player-root` | Parent the target below the selected player. |
| `animation-target-name-missing` | Add `Name` to every lineage entity before deriving an ID. |
| `animation-target-id-invalid` | Replace the value with a valid derived or imported wire. |
| `animation-target-id-duplicate` | Give distinct targets distinct authored IDs. |
| `animation-target-player-conflict` | Unbind the live owner or bind through that owner. |
| `animation-target-capacity-reserve-failed` | Reduce the batch or free managed-buffer capacity before retrying. |
| `animation-target-bind-failed` | Inspect the ECS failure detail and retry with live entities. |

## Example and boundaries

Inspect `apps/bevy/animated-transform` for direct and graph playback across isolated instances sharing clips and target IDs. Animation of arbitrary component properties uses explicit compiled bindings, and editor UI stays outside this package.

## Imported animation bounds

- Skinned meshes compute conservative animated bounding volumes from imported clip joint ranges so frustum culling and shadow bounds remain accurate during large motions.

## Spline IK

- `createIKSolver` supports two-bone and spline/chain IK solves executed after base clip sampling so tails, spines, limbs, and feet track world targets smoothly.

## Managed spring and physical bone motion

- Optional secondary spring and physical bone motion (`@forgeax/engine/animation/skeletal-motion`) runs on fixed cadence with bounded joint chains while keeping Physics optional for standard playback.

## Verification

- `pnpm --filter @forgeax/engine-animation test`
