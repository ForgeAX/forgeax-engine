---
name: forgeax-engine-3a
description: >-
  Reach AAA-level results on ForgeAX: frame rate first, then rendering quality and
  rich procedural content. Use when a game must look and run like a high-end title,
  or when a frame looks flat, empty, stretched, noisy or slow.
---

# forgeax-engine-3a

[Simplified Chinese](SKILL.zh-CN.md)

A high-end frame is the product of four things in this order: a frame rate you have
measured, light that shapes the scene, surfaces that hold up at every distance, and
enough content that no part of the frame is empty. This skill gives the working order,
the evidence each step needs and the traps that cost the most time. It applies to any
genre; the examples name an outdoor scene only because that is where each rule was
first verified.

It routes to the owning skills for API detail: `forgeax-engine-render-pipeline`
(camera, light, post), `forgeax-engine-material` and `forgeax-engine-shader` (surfaces),
`forgeax-engine-modeling` (hero meshes), `forgeax-engine-assets` (Packs),
`forgeax-engine-performance` and `forgeax-engine-rhi-debug` (deep diagnosis).

## Start from a picture

Before any asset, fix what the finished frame looks like. Without a target image each
feature gets tuned on its own, the pieces never add up to a place, and there is no way to
say how far the result is from the goal. The first two slices built with this skill were a
lake, a forest, clouds and an unrelated hall with a template robot in them: each part
rendered correctly and the whole made no sense.

1. **One premise.** One place, one protagonist, one mood, in a paragraph. Every asset must
   have a reason to be in that place.
2. **Concept art for two or three key shots.** Generate it with an image tool if the
   session has one; otherwise write the prompts and ask the user for the images. Keep
   images and brief with the game, not in the Engine.
3. **Match the cameras.** One fixed capture camera per key shot, framed like the concept.
   Derive it instead of nudging it: read off the concept where three landmarks sit (a hero
   object, a vanishing line, the horizon) as fractions of the frame, turn those into
   angles with the field of view, and solve for position, yaw and pitch. If the room does
   not allow that camera, move the room's contents; the picture is the specification.
4. **Compare, then list.** After each iteration open capture and concept side by side and
   write the five largest differences, largest first: silhouette and composition, then
   light and value, then materials, then detail. The top of the list is the next task.
5. **Cut what is not in the picture.** A feature that renders well but is not in the
   concept is removed, not polished.

6. **Have someone else score it.** After each round give only the concept images and the
   new screenshots to an independent reviewer (a fresh sub-agent with no access to code or
   notes) and ask for a 0 to 100 score per shot and a ranked list of concrete differences.
   Self-assessment drifts upward; the first independent scores of a scene its author
   thought presentable were 22 and 21. Keep every review beside the concept.

Two habits decided whether the score moved. **Solve the layout as a whole.** Trading one
element for another (moving piers to reveal machines, turning a machine to show its pipes)
left the score flat for three rounds; working the whole arrangement out from the concept's
own geometry, then building it, moved it by ten. **Take the reviewer's first items in
order, every round.** Six consecutive rounds of that went 37, 47, 47, 52, 56, 60. Check
each new capture against the previous one before submitting, so a round never gives back
what the last one gained.

Tube-and-box models and noise-threshold wear top out low on such a review however they are
lit. Composition, a correct camera and one working reflection moved the picture more than
any amount of added detail on the wrong framing.

## Working order

Do the steps in order. Each one ends with a look and, from step 2 on, a measurement.

1. **Control and budget.** Create an untouched copy of the template beside the game and
   measure both the same way. Write down the target: resolution, frame rate, device.
2. **World scale and one authority.** Decide the size of the play space in metres and
   write the function that defines it (see [One authority](#one-authority)).
3. **Light.** One shadow-casting key light at a deliberate angle, sky, exposure.
   A scene that is not readable in grey materials will not be rescued by textures.
4. **Surfaces.** Ground and large surfaces first: they fill most of the frame.
5. **Population.** Scatter by rules, in bulk, with instancing and LODs.
6. **Depth and lens.** Atmosphere, fog, anti-aliasing, bloom, grading.
7. **Hero content.** Spend modelling effort only on what the camera dwells on.

After every step change one thing, look from the same fixed cameras, and re-measure.
Several changes at once hide which one broke the frame: in the first session a single
edit enabled shadows, TAA and bloom together and the terrain went black; finding the
cause took a bisect that one-at-a-time changes would have made unnecessary.

## Evidence

### Pixels

- Fix three cameras for the whole project and use them on every look: a **hero** view
  (the intended shot), a **close** view (a metre or two from the ground or a prop), and
  a **far** view (the longest sight line). Most defects show in only one of them:
  stretched textures in the close view, aliasing and empty horizons in the far view.

  ```bash
  pnpm exec forgeax dev start --headless true
  pnpm exec forgeax dev look --hide-ui true --viewports 1280x720 --json \
    --cameras '[{"name":"hero","position":[x,y,z],"target":[x,y,z]},{"name":"close",...}]'
  ```

- `--viewports` and `--cameras` need the headless owner. A `look` that starts the owner
  on demand opens a headed one and rejects them with `live-look-viewport-unavailable`:
  run `dev start --headless true` first, and again after any `dev stop`.
- Add a **high** view (looking down from 50 m or more) and a **grazing** view (a metre
  above water or flat ground) far from where the player starts. Level of detail,
  visibility and fog are view-dependent: a scene that is correct through the game camera
  can be wrong 150 m away, and the game camera will not show it until a player walks there.
- When a change should be visible and you cannot see it, measure it. Capture twice with
  the same settings to get the noise floor (TAA and fog give 1 to 2 levels of mean
  absolute difference), then compare on against off. Under the floor means the feature is
  not running, whatever the pass list says.
- Wait after a reload before capturing. Programs that are selected per frame compile on
  first use; a capture a second after start can be missing an effect that is present ten
  seconds later.
- Open every PNG. A successful look only means a frame was captured; a black terrain
  under a correct sky is still a successful look.
- Answer the visual self-review in `forgeax-engine-authoring`, then the
  [quality bar](#quality-bar) below.

### Frame rate

- **Never quote a headless frame rate.** The headless browser paces frames itself: the
  untouched template measured 20 FPS headless and 80 FPS headed on the same machine.
- Measure headed, at a stated resolution, with
  [`scripts/frame-intervals.mjs`](scripts/frame-intervals.mjs): it records completed-frame
  intervals idle and under sustained motion and reports FPS, p50, p95 and max.
- Measure the control project with the same script in the same session. A number
  without its control cannot separate the scene from the machine.
- Completed frames land on display refresh intervals. A median near 17 ms with a p95 near
  33 ms on a 120 Hz display means most frames miss one interval and some miss three: the
  mean ("52 FPS") hides that the work is to bring every frame under one boundary.
- Read p95 and max, not only the mean. A median of 14 ms with a p95 of 86 ms is a
  periodic stall, and averages to 24 FPS.

### Where the time goes

Attribute before optimising. Work down this ladder and stop at the first answer.

When GPU pass timing is unavailable, ablate: remove one content group at a time (trees,
ground cover, water, clouds, the anti-aliasing mode) and measure each against the same
baseline. Then test the suspected cause directly. If switching a mesh to its lower LODs
much earlier changes nothing, its cost is per pixel (overdraw, alpha test, shadow
passes), not per triangle, and more LODs will not help.

| Step | Command | Tells you |
|:--|:--|:--|
| Phases | `dev start --headless true --workers '{"engine":false,"render":false,"kernels":false}'`, then `profile capture --frameLimit 120` and `profile summary --artifact <path>` | CPU per Engine and Render phase. With Workers on, only Engine phases are captured |
| Functions | [`scripts/cpu-profile.mjs`](scripts/cpu-profile.mjs) | Hottest functions and callers inside the slow phase |
| Passes and draws | `dev start --rhi-capture true`, `rhi capture`, `rhi summary --artifact <tape> --passes true` | Draw counts and pipelines per pass |

If CPU per frame is small and the frame is still slow, the cost is on the GPU or in
presentation: check the control, the resolution and the pass list before the scene.
A large `(idle)` share in the function profile says the same thing: the main thread is
waiting, so optimising JavaScript will not raise the frame rate.

`rhi timing --artifact <tape>` gives GPU time per pass, but only on an idle GPU. Stop the
dev owner first and read `valid` and `invalidReasons` before any number. If every pass
reports nearly the same time, another process is sharing the GPU (an animated wallpaper
is enough) and the figures are time slices, not costs. The control comparison still holds
under that load; per-pass timing does not.

### Wrong pixels

Capture the failing frame before editing a shader. `rhi summary --passes` shows which
pass draws the object; `rhi inspect --workIndex <n> --fields '["pipeline"]'` shows its
depth, blend and entry points. Compare the broken draw with a working draw **in the
same pass**: the difference is usually one field.

A pipeline label names the base program even when a variant of it is drawn. To learn
whether a draw really runs a feature, read its fragment source from the inspection and
search for the feature's identifiers, and check that its inputs are bound to real
textures. Use the capture path printed by `rhi capture`; the newest file on disk may be
an older capture.

**Soft white discs, or a whole direction washed white**, that disappear when bloom is
set to zero are non-finite pixels being spread by bloom, not light. Find them with data:

1. `rhi read` each pass's colour output with an `image` descriptor; the reply carries
   `stats.nonFinite`. The first pass where it is above zero owns the defect.
2. Read the same output at sampled work indices inside that pass; the count steps up at the
   offending draws.
3. Match the draw to a mesh by vertex count, then scan that mesh's vertex data in Node for
   zero-length normals or tangents. A parametric surface has them at its poles, where one
   partial derivative vanishes; step off the pole to take the normal.

One zero normal on a rock a hundred metres away is enough to cover the sky in discs.
Hypotheses about fog, clouds or exposure cost five experiments here before the per-pass
count named the pass in one.

"Admitted but invisible" has a usual shape in this engine: a feature gated on a stock
shader name, or a program variant that exists where it was built and not where it is
drawn. Check each handoff in order: is the pass there, is the variant requested, does the
request resolve to a different program, is that program the one in the draw.

## One authority

Write the world as pure functions of position and a seed, in one module, and derive
everything else from it:

```ts
export function heightAt(x: number, z: number): number { /* metres */ }
export function surfaceAt(x: number, z: number): { height; slope; /* layer weights */ }
```

- The terrain Pack samples it for heights and layer weights.
- Scatter reads it to decide what grows where and at what height.
- Gameplay reads it for spawn points and queries.

Props then agree with the ground they stand on, and a change to the landscape moves
everything with it. Keep the functions free of `Math.random`, clocks and I/O: a Pack
build must return the same bytes on every run.

## Procedural content

### Noise

The engine ships tileable value and fractal noise for textures
(`valueNoise`, `fractalNoise` in `@forgeax/engine/modeling`) and 1D Perlin in math.
For world-space fields write gradient, ridged and cellular noise once per project as
pure functions with a `period` argument, so the same code serves seamless textures
(period set) and open terrain (period 0).

Shape matters more than octave count:

- Mask large features by distance or a low-frequency field so the play space stays
  usable and the horizon is never flat.
- Warp the input of ridged noise with a low-frequency offset; unwarped ridges read as
  a regular pattern from above.
- Flatten authored places (spawn, paths, water basins) by blending toward a target
  height. A basin with a shelf gives a believable shoreline.

### Textures

- Build each surface from one tileable **height** field: albedo is a function of the
  height and the texel, the normal map is its gradient (`normalFromHeight`). Detail
  then lines up between colour and shading.
- `textureFrom` takes linear colour and encodes sRGB itself; data maps stay linear.
- Use lattice periods that divide the texture so every octave tiles exactly.
- Author albedo dark and unsaturated. Sunlit grass near 0.05 to 0.15 linear reads as
  grass; 0.4 reads as plastic.

### Meshes

- For organic props, sample a parametric surface `p(u, v)` on a grid and take normals
  from its own partial derivatives. One helper serves boulders, trunks, foliage
  skirts and blades.
- Write vertex colour as cheap occlusion: darker undersides, cores and roots, lighter
  tips. The Standard material multiplies base colour by it.
- For solid props, generate LODs in the Pack build with `generatePackMeshLods` (each request needs
  `maxError` in `[0, 1]` and one to seven `levels` with `triangleRatio` and
  `screenSize`).
- Thin two-sided geometry (blades, fronds) needs
  `renderState: { cullMode: 'none' }` on its material. A back face shades with the flipped normal
  (as in Three.js), so wind every card so its front face agrees with the normal you wrote:
  cards wound the other way light up from behind and a backlit crown reads as a cream
  cut-out.
- Build everything that is made (structure, fittings, machines) with modelling sessions
  (`model()` from `@forgeax/engine/modeling`), background props included. A session gives
  bevelled arrises, weighted normals and named slots for the price of a box call; a hand
  kit that pushes boxes and tubes into buffers gives knife edges and pencil-thin rails.
  Twenty-four hall meshes build in 0.6 s as sessions. Chamfer small parts in their own
  sub-session before appending them: a bevel tests the whole mesh for crossings.

### Population

Place by rule at build time and store the result as `Instances` in the scene:

```ts
Instances: { transforms /* Float32Array, 16 per instance, column-major */ }
```

One entity per mesh variant, identity `Transform`, the placement in the instance
matrices. Rules that generalise:

- **Jittered grid:** one candidate per cell with a hashed offset gives even coverage
  without rows, and a cell hash makes every decision reproducible.
- **Ask the surface:** accept or reject from slope, height and layer weight, the same
  facts that painted the ground.
- **Clusters and clearings:** multiply the acceptance chance by a low-frequency noise.
- **Many small, few large:** raise a uniform random number to a power for scale.
- **Sink and tilt:** push props slightly into the ground and vary yaw and tilt.
- **Density by distance:** dense small cover only around where the player can be.

### Foliage

Crowns made of smooth surfaces (stacked cone skirts, blobs) read as toys at every
distance. Build branches as alpha-masked **cards** carrying a generated branch texture:

- **Texture:** one branch spray in a tall RGBA texture: a woody spine, side twigs
  leaning toward the tip, and a comb of needles or leaflets along each twig, inside a
  tapering outline. Pass `alphaCutoff` to `textureFrom` as well as to the material, so
  each mip keeps the same covered fraction and distant crowns do not thin out.
- **Material:** `Materials.standard({ baseColorTexture, alphaCutoff, alphaMode: 'opaque',
  roughness: 0.9, specular: 0.25, renderState: { cullMode: 'none' } })`. Without
  `alphaMode: 'opaque'` the texture's alpha is kept in the output, the canvas becomes
  partly transparent there, and the page behind shows through: the fronds come out white
  on a white page while `dev look --samples` still reports a correct HDR colour. With default specular, fronds seen at grazing angles mirror the sky
  and the forest turns blue-grey.
- **Cards:** per branch, one strip that rises then droops, two or three segments long,
  plus a second strip rolled about the branch axis so the branch has volume from the
  side. Whorls of branches up a tapered trunk, longest and most drooping at the bottom.
- **Normals:** point every card vertex away from the crown axis, biased upward. The tree
  then shades as one soft volume instead of as hundreds of separately lit planes.
- **LODs: author them.** A simplifier deletes whole cards and leaves a pole. Give the Mesh
  its own chain (`lods: [{ mesh, screenSize }]`) from the same generator with fewer
  whorls and branches and **wider** cards. Where a level keeps one card per branch,
  alternate flat and rolled cards: a lone card seen edge-on disappears. `screenSize` is
  Unreal's ScreenSize (sphere diameter over view height) and may exceed 1 for big meshes;
  author switch distances with `lodScreenSize({ radius, distance, fovY })`. One
  `Instances` entity per variant then selects a level per instance, with no distance split.

Budget overlap, not triangles. Two cards per branch cost 4 to 7 FPS more than one in a
forest of 2,800 trees, and changing LOD distances cost nothing: every overlapping card
runs the alpha test again in the prepass and in each shadow cascade. One card per branch,
alternating flat and rolled, kept the crowns full.

**Shadow stand-ins.** Alpha-tested crowns are the most expensive thing in a shadow map.
Give each tree variant an opaque low-polygon cone (24 triangles) as a second `Instances`
entity with the same transforms, put it on `MeshRenderer.renderLayers: 2`, and set
`Camera.cullMask: 1`. Shadow maps ignore camera layers, so the cone casts and is never
drawn in colour. Give the crowns `ShadowParticipation: { cast: false }`.

Make the cone **narrower than the crown**, a little under half its radius. A cone as wide
as the crown puts the whole crown in its own shadow. A narrow one shades only the inner,
sun-far side and leaves the tips lit, which reads as depth, and the crowns still receive
shade from terrain, clouds and neighbours. This recovered 6 FPS; the ground shadow of each
tree is narrower than its crown.

About 1,000 triangles at full detail, 300 and 100 for the two lower levels, gave full
crowns at every distance. This is a large step from cones, not yet photographic: the
sprays still read as fern fronds up close. Wind, diffuse transmission and a finer
needle texture are untested.

About 37,000 static instances (trees, boulders, grass tufts) held 60 FPS at 1280x720
on an Apple M6 with TAA, bloom and four soft shadow cascades. Static instances cost
no per-instance CPU in the temporal prepass; if `record-schedule` grows with instance
count, profile it before reducing content.

### Dry-run every Pack in Node

A Pack failure inside the dev server arrives wrapped in startup errors. Import the
Pack and call `build` directly first:

```js
const pack = (await import(process.cwd() + '/assets/env/terrain.pack.ts')).default;
const result = await pack.build({ packageId: pack.packageId });
console.log(result.ok ? Object.keys(result.value).length : result.error);
```

Run it with Node 24 from the game root, so TypeScript is stripped and `@forgeax/engine` resolves. It also gives the build time
(the budget is 15 seconds) and output counts before any browser starts.

## Rendering recipe

Add these in order and look after each. Field names are on the components in
`@forgeax/engine/render`.

| Step | Setting | Why |
|:--|:--|:--|
| Key light | `DirectionalLight { direction, color, intensity, castShadow: true }` at 20 to 40 degrees elevation | Low light gives long shadows and shape; `castShadow` defaults to false and `intensity` to 1 |
| Shadows | `cascadeCount: 4`, `shadowDistance` near the far edge of the play space, `shadowFilter: DirectionalShadowFilterValue.pcssMedium`, `contactShadowLength: 0.3` | Distance spreads resolution; contact shadows ground small props |
| Shadow casters | `ShadowParticipation: { cast: false }` on ground cover (grass, pebbles); three cascades unless the fourth is visible | Every cascade redraws every caster. In the lab scene sun shadows cost about 5 ms; dropping 32,000 grass tufts and one cascade recovered 5 to 9 FPS, and contact shadows still ground the grass |
| Sky | `Atmosphere {}` with an asset-less `Skylight {}` | The ambient follows the sun |
| Camera | `tonemap: TONEMAP_ACES_FILMIC`, `antialias: ANTIALIAS_TAA`, `far` beyond the horizon | Thin geometry and specular need temporal AA |
| Bloom | `bloom: BLOOM_ENABLED, bloomThreshold: 1, bloomIntensity: 0.2 to 0.3` | The default threshold blooms the whole frame |
| Ground | Terrain layers with a `period` in metres (5 to 15) | See below |

### Sun and shade

Without diffuse GI nothing bounces sunlight into shadows, so the sky fill is the only
light there and shaded ground reads as black. Measure it instead of judging by eye:

```bash
pnpm exec forgeax dev look --samples '[[<px>,<py>],[<px>,<py>]]' --json   # views[].samples[].hdr.luminance, pre-tonemap
```

Sample the same material in sun and in shade. Daylight photographs sit near 1:6 to 1:8.
A ratio beyond 1:12 crushes the shade; raise `Skylight.intensity` (it stands in for the
missing bounce) until the ratio is in range, then check that shaded foliage has not turned
blue. If raising it changes one material much less than another, compare their albedo
before suspecting the renderer.

### Terrain

- A `TerrainLayer` takes `period`: the texture repeat in metres. Without it a layer
  repeats once per subsection, tens of metres wide, and looks smeared up close.
  Small-featured layers (grass, soil) want 4 to 8 m, rock 10 to 20 m.
- `columns - 1` and `rows - 1` must be multiples of `subsectionVertices - 1`.
- Layer materials are plain Standard with bare GUID textures; coordinates, samplers
  and custom surfaces are rejected.
- Give the entity a static `RigidBody` for collision and a translation-only
  `Transform`.
Two more comparisons need no replay device and settle most cases:

- **Bindings across passes.** `rhi inspect --work-index <n> --fields '["bindings"]'` on the
  broken draw and on a main-pass draw, then `rhi summary --label <regex>` to name the
  resources. A slot that holds a `fallback-*` or `*-neutral-*` texture in one pass and a
  real table in the other means the broken pass was never given that input.
- **The same object across passes.** If a colour pass draws an object with depth writes
  off, an earlier pass must have drawn identical geometry. Compare the two passes' draw
  kinds and counts for that object: direct draws in one and indirect draws in the other
  can mean two different level-of-detail selections.

Before reading shader code, ablate from the scene: switch one component off or set one
material term to zero, and look again. Three looks located a water defect in the fog
term; the capture then showed which input was wrong.

Read the colour of a hole. Sky colour above the horizon and near-black below it, split
by a straight line across unrelated objects, is the sky background showing through
fragments that were rejected or never drawn. It is not a lighting or material fault.

- A terrain admission error carries `detail.reason` naming the failed stage.

### Water

A lake or sea surface is a material with
`surface: { model: 'single-layer-medium', module }` and the pass
`forgeax::single-layer-medium`. The module returns a normal, roughness and per-metre
absorption and scattering; the renderer does the optics. There is no one-line factory
for it yet.

Absorption and scattering are per metre and per channel. Water absorbs red first: values
near `[0.4, 0.1, 0.06]` with scattering near `[0.003, 0.011, 0.012]` give a clear bed at
the shore that turns teal and then dark within a few metres of depth. Shape the bed in
the terrain height function so the depth, and with it the colour, varies.

For the normal, a sum of three or four sine waves reads as parallel stripes from above.
Use eight or more: fan the directions around the wind by the golden angle, shrink the
wavelength geometrically and scale amplitude with wavelength, warp the sample position
with one slow wave so no crest stays straight, and fade waves smaller than a pixel
(`fwidth` of world position) into extra roughness instead of letting them alias.

Check water from the high view and the grazing view, with fog on and off. The basic
path (depth colour, sky reflection, sun glint, height fog) is verified; screen-space and
planar reflections, foam and shoreline effects are not.

### Interiors and local lights

The outdoor recipe does not transfer; an interior has no sun, sky or fog to lean on.

- **No sky means no `Skylight {}`.** An asset-less Skylight without an `Atmosphere` is a
  uniform white environment at full strength: every surface goes pale grey and no light
  pool is visible. Use `Skylight: { intensity: 0, ambientIrradiance: [r, g, b] }` with
  values near 0.05 for a faint fill, and let the lights do the work.
- **One layout authority.** Put room dimensions and bay spacing in one module; meshes,
  colliders and light positions all read it.
- **Directional textures and triplanar.** On a triplanar side face the second texture axis
  is vertical, on X-facing and Z-facing faces alike. Author streaks, form boards and
  courses so they vary slowly along V. A generator written "fall line first" can simply
  write its image transposed. If stains run sideways on some walls and down on others,
  the texture's axes are swapped; if they run sideways everywhere, so is the recipe.
- **Real-size meshes, triplanar materials.** Build each wall, column and beam at its true
  size (`createBoxGeometry(w, h, d)`) and texture it with
  `triplanar: { space: 'object', scale: 1 / tileMetres }`. Scaling a unit box with
  `Transform` stretches the texture with it.
- **Motivated lights.** Every light has a visible source: an emissive fixture
  (`emissiveIntensity` 15 to 30 so it blooms) with a `SpotLight` just below it. In metres,
  a spot of intensity about 90, range 16 and a 78 degree outer cone lights a 7 m high bay;
  260 washed the room out. Start low and raise.
- **Warm key, cool accents.** Low-intensity `PointLight`s of the opposite hue near walls
  and doors separate planes the key leaves dark.
- **Shadow budget.** Give `castShadow` to alternate fixtures first and add more only where
  a missing shadow is visible.
- **A reflective floor.** A box-projected `ReflectionProbe` gives the room's general
  tone; it cannot place a lamp's streak where the lamp is. Add
  `ScreenSpaceReflection: { maxDistance, thickness: 0.35, maxRoughness: 0.4 }` to the
  camera and author wetness in a roughness map: standing water near 0.015 over about half
  the floor, damp stone near 0.17 elsewhere. Mirror-smooth areas resolve cleanly; mid
  roughness is grainy in a single frame. Dark albedo (0.02 to 0.05) lets the reflection
  carry the floor.

- **Mirrors and the roughness cutoff.** A surface rougher than the camera's
  `ScreenSpaceReflection.maxRoughness` gets no screen-space reflection at all, and a mirror
  only shows what is lit above it: a puddle under a dark ceiling is a black shape. Before
  blaming the renderer for a dead floor, check both.
- **Observation captures and reflections.** `dev look --cameras` can draw without
  reflections until the game camera has drawn the same surfaces with them. Hold
  `dev camera set` on the shot for ten seconds, release, then look; compare two captures
  with a pixel difference before trusting either.
- **At most eleven `VolumetricFog` volumes render.** Above that none do. Give volumes to
  the lights nearest the camera.
- **A visible cone.** One `VolumetricFog` box over the bay you want to feature turns a
  lamp's light into a volume:
  `{ light, spotLight, boundsMin, boundsMax, extinction, albedo, emission, anisotropy: 0.4,
  sampling: VolumetricFogSamplingValue.uniform }`. Bound each volume to its own cone; a
  room-wide volume lifts every black in the frame. The right extinction depends on the
  light's intensity: with spots near 170 over a 60 m hall, 0.0004 to 0.0009 showed the
  cones and kept the shadows dark, and 0.014 washed the room out. Start an order of
  magnitude lower than looks necessary. `light` must name a `PointLight`
  or `DirectionalLight`; a spot goes in `spotLight` beside a point light at the same
  position. In a scene asset both are entity keys.

A 48 m hall with six spots (three shadowed), five point lights, TAA and bloom ran at the
control's frame rate (93 to 100 FPS at 1280x720), measured before the fog volume was added.
Diffuse GI, decals and hero props are untested.

- Under an `Atmosphere`, `Fog.color` is added light, not a tint: a bright fog colour
  washes the whole distance cream. Keep it near black and let aerial perspective carry the
  colour.
- A believable range rarely fits inside the playable terrain. Build it as a separate far
  mesh, kilometres out, with its own vertex-coloured rock, snow and forest bands, and raise
  the camera's far clip to match.

### Clouds

A sky without clouds is the cheapest way to look unfinished. `VolumetricCloudLayer`
takes a `cloud-material` whose WGSL `evaluateCloudMedium` returns extinction per metre
at a point; start from `packages/render/examples/volumetric-clouds` and put the Pack and
its `.wgsl` side by side. In the scene the layer needs only
`material`, `bottomMeters`, `thicknessMeters`, and `shadowMode: 1` with
`castCloudShadows: true` for moving shade on the ground.

A density function that reads as cumulus has three parts:

- **Weather:** low-frequency 2D noise thresholded into separate cells. Value-noise fBm
  clusters tightly round its mean (about 0.47 for four octaves), so the threshold for
  40% cover is near 0.5, and a guess such as 0.3 gives a solid overcast deck.
- **Profile:** a sharp rise just above the base and a rounded fall whose height follows
  the weather value, so strong cells tower and weak ones stay flat.
- **Erosion:** 3D noise subtracted more toward the top, through a **narrow** ramp. A wide
  ramp gives soft blobs.

Extinction near 0.01 per metre gives bright tops and grey bases. Parameters use the units
`'m'`, `'m/s'`, `'m^-1'` and `'unitless'`. In the lab scene the layer cost 3 to 7 FPS at
1280x720. Wind, cloud quality presets and night are untested.

## Traps

| Symptom | Cause | Do |
|:--|:--|:--|
| `import ... is not a pure generation dependency` | A Pack with a parameter that has `apply` runs under an import allow-list covering only a small part of the render vocabulary | Keep live `apply` parameters out of Packs that use Terrain, shadow filters or post components |
| Scene is nearly black after removing template parameters | The template set sun colour and intensity through those parameters | Author `color` and `intensity` on the light |
| `sdk-context-missing` from `project new` in a source checkout | Templates are discovered only in a packaged SDK | Copy `templates/game-3d`, link `@forgeax/engine` to `packages/engine`, then `project engine use-local <engine>` |
| Frame rate looks capped near 20 | Headless pacing | Measure headed, with a control |
| A water surface is flat white or haze-coloured when fog is on | Before Engine commit "Bind the frame atmosphere to the single-layer medium colour pass", the water pass fogged from a white fallback sky | Update the Engine; to confirm, compare the pass's atmosphere bindings with the main pass |
| Instanced meshes with LODs show sky-coloured or black holes under TAA, away from the start position | Before Engine commit "Draw cooked Standard materials in the GPU depth-and-velocity prepass", the prepass drew LOD0 while the colour pass drew the selected level | Update the Engine |
| `rhi timing` reports the same few milliseconds for every pass | Another process is using the GPU | Use the control comparison; time passes only when `valid` is true |
| Alpha-tested cards render white while `dev look --samples` reports a normal HDR colour | The material keeps texture alpha in its output (the default, as in Three.js), so the canvas is partly transparent and the page shows through | `alphaMode: 'opaque'` on the material |
| Trees are poles with a few fronds at distance | Generated LODs removed whole cards, or the mask lost coverage in the mips | Author the LOD chain; pass `alphaCutoff` to `textureFrom` |
| An interior is uniformly pale and flat | `Skylight {}` with no `Atmosphere` is a white environment | `Skylight: { intensity: 0, ambientIrradiance }` |
| A `triplanar` material is stretched on boxes or flat on generated meshes | Before Engine commit "Honour triplanar and object-space normals in cooked Standard materials", a Pack-cooked Standard material sampled by mesh UV | Update the Engine; never write constant UVs into a generated mesh |
| Fine stripes on every wall under a shadow-casting spot | Light falling straight down grazes vertical faces | `normalBias: 0.25, depthBias: 0.0006` on the spot, `mapSize: 2048` |
| A wear, moss or cloud mask is all or nothing | Thresholds set away from the noise mean: value-noise fBm sits near 0.47 with little spread | Start thresholds at 0.5 and move in steps of 0.03 |
| A whole interior is veiled in haze | Fog volumes as wide as the room, stacked along the sight line | One volume per light, a few metres around its cone; about 0.001 per metre for a 60 m view |
| Rebuilt an Engine package under a bound game | The running owner holds the previous build | `dev reload`, or `dev stop` then `dev start --headless true` |

## Quality bar

Judge every hero frame against these. Fix the first "no" before adding content.

1. **Silhouette:** is the skyline or outline interesting without colour?
2. **Three depths:** is there readable detail in the near, middle and far distance?
3. **Close-up:** from one metre, is the surface sharp, with no texture wider than the
   feature it depicts?
4. **Repetition:** can you find the tile or the repeated prop at a glance?
5. **Light range:** are there lit, shadowed and bounce-lit areas, with detail in each?
   Pure black shadows mean missing ambient or bounce.
6. **Material range:** do rough, glossy, wet and metallic surfaces read differently?
7. **Atmosphere:** does distance change colour and contrast?
8. **Density:** is any tenth of the frame empty without that being a choice?
9. **Scale:** do props relate correctly to the character?
10. **Motion:** does it hold under camera movement, with no shimmer, popping or stall?

## Hero assets

Background structure can be boxes and tubes with tiling materials. Anything the camera
dwells on cannot: two reviews in a row scored a pump built from tori, cylinders and
noise-threshold rust at 28 for geometry and 20 for materials, whatever was added to it.

- Build it with the modelling kernel (`forgeax-engine-modeling`): real sections, bevels,
  ribs, flanges and fasteners, unwrapped into atlases.
- Drive wear from the geometry with `composeSurface` (modelling reference, "Surface
  composition"): bake curvature, occlusion, position and normals for the atlas's slots,
  build masks from them, and stack material layers. Chipped paint and bare metal go on
  convex edges, rust and grime in cavities and seams, runs below them, dust and water on
  upward faces; roughness follows (enamel near 0.35, rust near 0.85). Noise only breaks the
  masks up, and it is sampled at baked positions so seams never show. Do not write a
  rasteriser, a blur or a per-texel loop: a pump's hand-written compositor took 81 s and
  550 lines where the layer recipe takes 17 s and 140.
- One `composeSurface` call per atlas: at 2048 every intermediate image is 16 MB per
  channel and they live until the call returns. Bake occlusion at half size (`ao.size`).
- Publish the asset from a cooked job (`assetsJobSources` in its own Pack, the job
  registered with `createMeshJobCooker` in the project's build plugin), and have that
  plugin call `initModelingKernel()` from `@forgeax/engine/modeling/tools` first: nothing
  else loads the kernel in the cook host, and composition fails without it.
- Time a build in a script the same way (`initModelingKernel()` before the first session),
  or it measures the TypeScript operators while the cook runs the kernel.
- Give every cooked job `fingerprint: moduleDigest(import.meta.url)` (from
  `@forgeax/engine/modeling/tools`). The cook key hashes only the text of `build`; a job whose
  `build` calls a helper in the same file or another module keeps serving stale outputs
  after the helper changes, with no message. Restarting the server does not help.
- Judge it alone first (`forgeax model render`), then in the scene under the scene's own
  lights. If the two disagree, the fault is in between: materials, projection, lighting.
  A machine lit only by distant point fills goes black; give it a key.
- Find the viewing angle that shows its best face in the standalone render and reproduce
  that angle in the scene. Turning it toward the camera can hide that face.

## When the engine is the obstacle

Real use exposes engine defects. Treat them as part of the task, not as constraints to
design around.

1. Reduce the failure to its smallest fact: the first failing command, the frame, or
   the profile row.
2. If an error names nothing, make it name the failing stage first. That fix is small,
   permanent, and usually reveals the cause.
3. Fix the owning subsystem in an Engine worktree, with a test that fails before the
   fix. A game-side workaround hides the defect from the next user.
4. Verify in the game, in the real browser, and re-measure against the control.
5. Record the friction and the measurement in the game's `docs/feedback.md` and follow
   `forgeax-engine-evolve` for anything not fixed in the same session.

## Not yet verified by this skill

These are available in the engine but have not been through a full iteration here.
Treat their entries in the owning skills as the only guidance until this list shrinks:
water reflections and foam, cloud wind and quality presets, diffuse GI, depth of
field, auto exposure, lens effects, GPU VFX, and release builds.
