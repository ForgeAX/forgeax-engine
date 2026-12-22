# Animation and presentation: timing a motion and judging a pose

A mechanism or a character that moves has to be read by a viewer: one thing happens at a
time, each end pose is held long enough to be understood, and a hero pose has a clear
silhouette. This note covers how to turn a joint-space motion into a timed path, how to
measure whether it reads, how to check a still pose, and how a path becomes an exported clip.
It matters whenever a rig is shown rather than only built. Camera, lighting and render
settings are outside the kernel and appear here only as judgement (section 8).

Owners:

| Concern | Reference |
|:--|:--|
| `rig.choreograph`, `rig.motionReport`, `rig.poseReport`, clips, `finish` | [rig](../reference/rig.md) |
| `rig.phaseClaims`, `rig.sweep`, `rig.release` | [sweep-deform](../reference/sweep-deform.md) |
| Clearance and stops that the motion must respect | [mechanism-design](mechanism-design.md) |
| Joint ranges, loops, solving | [mechanism-design](mechanism-design.md), [rig](../reference/rig.md) |
| Character pose planning | [stylized-character](stylized-character.md) |

See the [transforming limb](../examples/transforming-limb/) for a joint path and part bindings.

## 1. Path first, timing second

A motion is data before it is animation: a path `{ keys: [{ u, pose }], interpolation }`
over a normalized parameter `u`, with sparse keys. `interpolation` is `'linear'`, `'smooth'`,
`'step'` or `'hermite'`. Two layers:

1. Joint-space design: what each joint does, in what order, between which values. Check this
   with `scan`, `stopReport` and `phaseClaims` ([mechanism-design](mechanism-design.md)).
2. Timing: when each phase starts and ends in seconds, how it eases, where it rests.
   `rig.choreograph` produces both from one table.

Do not time first. A timing tweak changes the poses sampled between keys, so every clearance
claim has to be re-run after any change to timing, easing, anticipation or overshoot.

## 2. Phases with `rig.choreograph`

```ts
const phases = [
  { id: 'fender-open', from: { 'fender-hinge': 0 }, to: { 'fender-hinge': 105 },
    beat: { span: [0, 1], overshoot: 0.03 } },
  { id: 'wheel-up', from: { 'wheel-swing': 0 }, to: { 'wheel-swing': p.wheelSwing },
    beat: { span: [1.4, 2.3], overshoot: 0.05 } },
  { id: 'hand-out', from: { telescope: 0 }, to: { telescope: p.stroke },
    beat: { span: [6.3, 6.9] } },
];
const result = r.choreograph({ phases, duration: 8.4, interpolation: 'hermite' });
```

Each phase has `from` and `to` joint values (its movers are the joints that differ, or an
explicit `joints` list) and a `beat`:

- `span: [t0, t1]` seconds: the window the phase owns.
- A quintic ease inside the window: slow in, slow out. Use it for anything with mass.
- `anticipate`: a dip against the direction of travel, as a share of the travel, over the first
  30 percent of the window. It reads as preparation.
- `overshoot`: travel past the target and settle back, over the last 30 percent. It reads as
  weight and makes a stop look soft rather than clipped.
- `within`: sub-windows by joint-name prefix, so that one joint leads and another follows.

Other options: `keyStep` (0.05 s) sets key density; shaped beats get twice as many keys,
cosine-spaced. `stagger` shifts the windows of joint groups so a chain (shoulder, elbow, wrist)
follows with delay instead of moving as one block. `interpolation` is applied between keys.
`extra(pose, phase)` adds the values a key must carry that are not driven by the table, such
as loop-closure joints or drive cylinders, once per active phase.

Limits matter. A beat that drives a joint past its limit fails with `model-invalid-argument`
(`detail.beyond` names it) instead of clamping silently; `limits: 'clamp'` holds it at the
limit and lists the farthest request per joint in `clamped`. This is deliberate: an
anticipation dip below a hinge's closed limit is a request to push into the body. Two
outcomes seen in the example: the dip was refused for the fender hinge; and for the shoulder
a dip that stayed inside the limit still drove the arm into the chassis (a scan confirmed
it), so the final design used overshoot only on the big swings.

The result carries:

- `path`: the sampled keys for `sample`, `toMesh`, `scan`, `sweep`.
- `extremes` per joint: the farthest values reached, including anticipation and overshoot,
  for checking against limits and ratings.
- `spans`: each phase's actual `u` window, widened by its stagger, with its joints; pass it
  straight to `phaseClaims`.
- `readPoints`: each phase end with its `hold`, the seconds until the next phase starts (0
  while another phase moves). This is the shot list.

## 3. One thing at a time

`rig.motionReport(path, { groups, main, duration, fps, still, readPoints })`
samples the path and records when each group moves. Name the groups after parts
the viewer can follow, such as a wheel and its cover.

If the wheel moves while its cover opens, inspect their motion intervals.
`concurrency` gives the share of frames with at most one main group moving.
`holds` and the still frames after each read point help distinguish a brief
pause from a sustained pose. Move the cover earlier and compare the two clips at
the same frame rate. Keep the overlap if that is the intended action.

## 4. Space and timing together

Timing can hide or create clashes that a sampled scan misses. `rig.phaseClaims(path, {
voxel, phases, contacts })` sweeps each phase and reports:

- `static` conflicts: a mover's swept cells meet a part that stands still in that phase;
- `concurrent` conflicts: two movers of overlapping phases share cells while a joint between
  them moves, a timing hazard the sampled scan misses when parts pass the same place at
  different moments (parts carried rigidly together are skipped);
- `unclaimed` movers: a part that moves in a window no phase declares (a drive member, a
  loop link). Fix by listing it in the phase `joints` or the `extra` callback.

Feed it `choreography.spans`. If a `concurrent` conflict appears, shift one window until the
overlap disappears; if a `static` conflict appears, the geometry or the order has to change.
Then repeat `scan` over the played path with a `clearance`; anticipation and overshoot are
part of the played path.

`rig.release(part, path, { u, near, warn })` answers a presentation question as well: can
this part move away at this moment (a cover lifting off before the arm swings) without
the neighbours blocking it.

## 5. Actuator and holding checks over the path

At each read point the mechanism rests, so every rest pose must hold itself or be held by a
stop. For each, run `rig.actuation(pose, { density, gravity, ratings })` (holding effort per
joint, `exceeded` against ratings, `atStop` when a stop carries the load) and
`rig.stopReport({ pose })`. A pose that needs a large holding torque on an unstopped joint is
a design question: add a stop or a detent, or move the read point to a pose that is stable.

## 6. Hero pose for a figure

Start from the camera that will show the pose. The [pose report](../reference/rig.md)
measures hip and shoulder tilts, the silhouette, foot gaps and support.
For a planted character check which feet touch the ground and where the centre of
mass falls relative to their support polygon. For a jump, use the same gaps to
measure lift. If an arm disappears against the torso, move the elbow and compare
the visible opening in both renders. The measurements alone cannot choose a pose.

## 7. From path to clip

A choreographed path becomes a runtime clip through `finish({ key, packageId, path?, form,
materials, clips: [{ name, path, duration, frameRate?, loop? }] })`. `rig.exportedClips` lists
what will be exported (name, key, loop, duration, frames), `bindAnimationTargets(world, root,
joints)` binds the clip targets to entities, and `sceneComponents` describes what to spawn
(`Name`, `Transform`, `ChildOf`, `AnimationTargetId`, `AnimationPlayer`). Export rigid when the
parts were checked as rigid, skinned when regions deform.

Weigh: the clip frame rate should be the one used for `motionReport` so holds measured in
frames are real; a looping clip needs its first and last key to match; the exported
`duration` should equal the choreography `duration`.

## 8. Judgement the kernel does not make

Everything below is outside the rig tools. Treat it as a checklist for review renders.

- Camera: pick a focal length that does not distort the form (a moderate telephoto for
  products and mechanisms, wider only for environments), frame the whole silhouette with
  margin, keep the horizon level unless tilted on purpose. Show a transformation from a fixed
  camera so the change is the only thing that moves; a move on top of the motion competes
  for attention.
- Lighting: a key light from about 45 degrees to the side and above, a softer fill, a rim
  light that separates the silhouette from the background. Avoid hard shadows across the
  features that matter. Check that a metallic part has something to reflect, and that the
  flat colours of a stylized figure do not wash out.
- Background: a plain contrasting value helps the silhouette; clutter hides it.
- Review sequence: render the end poses stills first; then the motion; then the transitions
  frame by frame at the tightest clearance. Fix timing last.
- Pacing: a story with six phases at 1 second each and no holds feels like a blur. Cut
  phases or lengthen the total before shortening holds.
