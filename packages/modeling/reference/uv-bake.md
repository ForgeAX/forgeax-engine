# UVs, trim sheets and baking

Part of the [`@forgeax/engine/modeling` reference](../README.md).

## UV unwrap and pack (compute jobs)

![Checker pattern on a rim, with square cells on the barrel and compressed strips around the lip](images/uv-checker.png)

Compare the barrel with the thin strips around the rim. If squares turn into long
rectangles, inspect the chart stretch and seam placement before increasing texture
resolution. Try the [wheel UV example](../examples/wheel-uv/) with the same checker.

Run `m.uv.project({ mode: 'box' | 'planar' | 'cylinder', scale, faces?, channel? })` after the
last topology edit: `finish` rejects faces without `uv0`, and without `uv1` once any face has it.

`m.uv.unwrap(options)` flattens faces (default all; `faces` selects) per island. Islands
are cut by seams: `seams: 'marked'` (default, edges flagged by `m.attributes(edges, { seam: true })`), `'sharp'`
(marked plus sharp edges) or an edge selector (marked plus the
selection, not written back), and by the selection boundary. Corners of one vertex
split into UV elements around it, so bowties and slit ends split exactly. Each island is
flattened by `method: 'lscm'` (default) or `'expmap'`, then normalized to its 3D area
(1 UV unit = 1 m), turned to its minimal bounding rectangle (wider than tall) and laid
out side by side along +u. Pack afterwards for an atlas.

- LSCM: two pins are substituted out (their columns move to the right-hand
  side) and the reduced least-squares system is solved directly: Cholesky of its normal
  matrix in envelope storage under a reverse Cuthill-McKee order (exact, 0 iterations;
  CGLS needs about n iterations where slivers meet large triangles). An island whose
  envelope exceeds 16M entries, or whose normal matrix is numerically singular, goes to
  the `solve.sparse` CGLS (Jacobi column scaling, `tolerance` default 1e-9,
  `maxIterations`). `pins: 'boundary'`
  (default) takes the farthest-apart pair of the longest boundary loop,
  `'extent'` of the whole island. An island without a boundary
  is `model-precondition` (hint: mark a seam); a collapsed island or a vertex on no
  positive-area triangle is `model-degenerate`; a solve that does not converge is
  `model-solver-diverged` with `method`, `iterations`, `residual` and `island`.
- ExpMap: geodesic polar coordinates grown by Dijkstra from the element
  nearest the area centroid, with tangent frames transported along the tree. For small,
  nearly developable patches (decals, badges); a whole sphere folds.
- **SLIM refinement (`refine: 'slim'`, opt-in; default off, output unchanged)**: after
  the island is flattened, a flip-free minimization of the symmetric Dirichlet energy
  (local rotation fit, weighted global least-squares proxy, step
  bounded by the first sign change of any triangle's determinant, then backtracking)
  runs from that layout, at most 24 iterations, deterministic. It is applied per
  island, so seams stay cuts: islands are never joined, split or reordered. A folded
  disk island restarts from its Tutte embedding (`refineRepaired`); any other island
  SLIM cannot run on keeps its layout (`refineUnavailable`). Rectified quad grids are
  not refined. The result replaces the layout only when the gate accepts it: no flipped
  or zero-area triangle, strictly lower energy, no more overlapping triangle pairs than
  before (exact predicates) and an area distortion (the texel density spread)
  not above the start's; otherwise the start is kept (`refineRejected`). The density
  test allows only a 1e-9 relative rounding slack, by measurement: on `uv.auto` of five
  real parts (armor-bake base, actuator shell, the three scifi-mech low sets; 1729
  islands) 349 refinements were accepted and none widened the spread; the 28 density
  rejections widened it by 0.68 % to 50 % (median 1.6 %) for energy gains of 2.5e-6 to
  1.8e-3 relative. No proposal fell between the slack and 0.68 %, so a looser tolerance
  would only trade texel density for negligible stretch. Energy is per
  3D area at the island's own scale, so 4 is isometric. Metrics, only when `refine` is
  set: `refined`, `refineRejected`, `refineUnavailable`, `refineRepaired`,
  `refineIterations`, `overlaps` (UV triangle pairs that overlap), area-weighted
  `energyBefore` / `energyAfter` of the refined islands that started flip-free, and per
  island `refineStatus` (`accepted`, `no-gain`, `flipped`, `overlap`, `density`,
  `unavailable`, `rectified`), `refineIterations`, `flippedBefore`, `energyBefore`,
  `energyAfter`. A warn diagnostic reports remaining overlaps. An unknown value is
  `model-invalid-argument`. `uv.auto({ refine: 'slim' })` forwards it to its unwrap.
- Metrics (info diagnostic, per job and per island up to 32): Sander L2 and L-infinity
  stretch normalized for scale (1 = isometric), area distortion (max over triangles of
  max(rho, 1 / rho), clipped at 100), flipped and zero-area triangles, CG iterations and
  residual, texel density dispersion. Soft assertions (warn): faces with zero-area or
  inverted UV triangles, and islands with area distortion >= 4 (cut long strips with
  non-developable parts such as pockets into more islands).
- `m.uv.pack({ resolution, padding })` packs the islands of faces (default all; islands
  are connected components of equal corner values) into one square atlas: islands are
  scaled to their 3D area (`normalize`, default true), turned to their minimal bounding
  rectangle (`rotate`, default true), sorted by height and placed bottom-left on a
  skyline with both quarter turns; a binary search finds the largest common scale that
  fits. `padding` texels separate islands (half at the border); `padding: { mips: k }` is 2^(k+1)
  texels, enough to keep islands apart down to mip k with a filled bake gutter. Faces without the channel
  are `model-precondition`; an atlas that cannot hold the islands is `model-precondition`.
  Metrics: texels per meter, coverage, rectangle utilization, turned islands, texel
  density dispersion.
- **Pack upgrades**: `method: 'raster'` packs conservative cell masks (cells of
  at most 512 per atlas side, dilated by half the padding) instead of bounding rectangles,
  so small islands go into holes and concave parts. Greedy strategies are tried in turn
  until one fits: largest first to the lowest top edge, skyline rows for the big islands
  with the small ones into the gaps, tallest first, and the plain skyline positions (so
  raster never fits less than skyline). The scale search starts at the skyline scale.
  `rotate: { step: 45 }` adds eighth turns. `stack: true` gives congruent islands (same
  triangles, same shape within 1e-4 of the extent, up to quarter turns) the leader's
  placement and bit-identical UVs (metric `stacked`). `stack: 'mirrored'` also stacks the island of every
  `FACE_MIRRORED` copy (what `mirror` makes) onto the island of the faces it reflects, paired by position
  within the model tolerance: each paired vertex takes its partner's UV, so the copy's UV triangles are the
  inverted mirror image and `checkWritten` accepts them. Metrics `mirrored`, `mirrorUnpaired`, `texelsSaved`;
  the info detail has `pairs`, `mirroredPairs`, `unpaired`, `texelsSaved`. A copy that was moved or edited
  after mirroring has no partner: it is counted in `unpaired`, keeps its own texels, and is no error. Partners
  that differ in material slot or tag set are warned about (`uv.pack` names the faces). `stack: true` never
  stacks a reflection. A partial pairing (an edited copy face, or `plan` mirrored then `stack: true`) leaves the
  paired copy faces with their partner's reflected UVs but on their own texels: `uv.pack` warns once, naming those
  faces and the reason (`reflectedUnstacked`, `unpairedCopies`), instead of blaming slivers. Known limit:
  `measureUv(...).flipped`, stretch and density are not stack-aware; stacked followers are inverted triangles by
  construction, so `flipped` counts them. Likewise `measureUv(...).stretchL2/stretchLinf` of a mirror-image
  island (every UV triangle reversed) reads 0, because the measurement takes the unreflected UVs; the
  `uv.straighten` / `uv.plan` reports measure such an island in its reflected frame and equal its unmirrored
  partner, so read the report, not `measureUv`, for mirrored copies (kept as a limit: changing `measureUv`
  would change the compute digest and the meaning of `flipped` for stacked followers). `density: { target, tolerance? }`
  packs at `target` texels per meter (normalized islands) and may drop to
  target x (1 - tolerance), or fails `model-precondition` (its detail and hint name the
  `achievable` density that does fit). `target` may be omitted (the largest base that
  fits). `density.parts: { <face tag>: multiplier }` (normalize only) packs an island whose
  faces mostly carry the tag at multiplier x the base density (hero 2, default 1, hidden
  0.5 are caller presets; multipliers and the base 1 span at most 64x, else
  `model-invalid-argument`; `{}` is no table); the info detail gains a per-part table (`ratio` = measured
  density / base) and warnings name a tag no face carries or an island spanning two parts
  (cut part borders as seams: `uv.plan` `tagBorders`). `with: [models]` shares one
  atlas across sessions: the job takes one FXEM per session, and each call writes
  only its own session, so pass the same list to every session.
  Gates (`uv-pack.unit.test.ts`): ring islands with chips are 0.62 raster vs 0.50 skyline;
  bevelled panels are 0.70 vs 0.50; stacked copies coincide exactly.
  Raster costs seconds on hundreds of islands (`wheel-uv` wheel: 919 islands, about 9 s);
  skyline stays the default.
- **Rectify**: `uv.unwrap({ method: 'rectify' })` maps islands that are quad
  grids to straight rows and columns. Each u (or v) grid line sits at the running sum of
  the average 3D edge length between lines, so a curved bevel ribbon or a revolved band
  becomes a rectangle (rectangularity 1). Other islands take LSCM (metrics `rectified`,
  `rectifyFallbacks`). Grids that do not develop warn at area distortion >= 1.25
  (falsifier: a domed patch). `uv.auto({ method: 'rectify' })` does the same per chart.
  Gate (`wheel-pack.unit.test.ts`): the `wheel-uv` wheel rectified packs at 0.62 coverage
  (0.67 raster) against 0.25 from its LSCM arcs, max area distortion 1.23.
- **Straighten**: `uv.straighten({ edges?, faces?, maxAngle?, maxStretch? })` works on any
  island, not only quad grids. Boundary runs between corners (a vertex turning more than
  `maxAngle`, default 20 degrees) whose chord deviation stays within `maxAngle` are put on
  their chords at the 3D arc-length parameter, in flip-free stages with SLIM relaxing the
  interior and the chains held. An island keeps the result only when it is flip-free, its
  max stretch stays within `maxStretch` (default 1.15) of the value before, and no overlap is
  added, all judged on the f32 values that are stored; otherwise its UVs stay byte for byte
  and the warn diagnostic names the verdict: `flipped` (a folded,
  mixed-orientation or zero-area triangle in the input island, or a zero-area triangle once the result is rounded to f32), `blocked` (no chain move stays flip-free, for
  example a frozen neighbor sits between the chain and its chord), `stretch`, `overlap`,
  `unavailable` (no 3D rest shape). A fully mirror-image island (every triangle negative in
  UV, such as a BK54 mirrored copy) is straightened in its mirrored frame and keeps its
  handedness. Boundary loops with fewer than two corners (a smooth disc, a single-corner
  teardrop) have no chord and are not counted in `chains`. The info diagnostic reports `chains`,
  `straightened`, `maxAngleError` (degrees, gate <= 1) and per-island stretch before and
  after (a mirror-image island reports them in its reflected frame, equal to its unmirrored partner). With `edges` only chains containing a selected edge move; with `faces` the selection
  border is frozen. Run it before `uv.pack`; a repack keeps the straight edges.
- **Pack orientation**: `uv.pack({ orient })` is `'straight'` (default: dominant boundary
  direction on an axis when 40 percent of the boundary agrees), `'minimal'` (minimal
  rectangle) or `'worldUp'`. `'worldUp'` rotates each island so world +Y, mapped through the
  UV Jacobian, points to +v and the pack does translation only (no quarter turns), for
  directional textures; an island with no defined up (weak mean direction) falls back to
  `'straight'`.
- **Repack-only**: `uv.pack` on a channel that already holds charts re-packs them without
  unwrapping: island count, per-island stretch and area distortion are unchanged for any
  resolution, padding, method or `density.parts` (gate `uv-density.unit.test.ts`). `rotate:
  false` keeps rotations; `normalize: false` keeps each island's current relative scale
  (earlier part multipliers survive), and there `density.target` is the layout's mean
  texels per meter. Padding 0 can make neighbours share corner values and merge on a repack.
- **Texel density**: `validate({ texelDensity: { resolution, target, tolerance?,
  channel?, parts? } })` measures each island's density the way `measureUv`, `uv.pack` and
  `uv.trim` do (resolution x sqrt(UV area / 3D area)). Islands farther than `tolerance`
  (default 0.2) from `target` are one `texel-density` warning with `min`, `max`,
  `outside` and the worst islands; a face without the channel is a `missing-channel`
  warning. With `parts` (the pack table) an island is checked against target x its
  part's multiplier and the warning adds `byPart` rows (`part`, `target`, `islands`,
  `outside`, `min`, `max`). Gate: a 205–536 px/m mesh is reported, and one density gives
  no finding; a uniform pack fails a 2x part, the multiplied pack passes.
- `measureUv(mesh, channel?)` measures any complete channel the same way (per island and
  totals plus `faceIsland`); `validate({ uniqueUv: true })` reports overlaps.
- Both UV unwrap and pack run through the internal compute-job runner (`uv.unwrap`, `uv.pack`:
  one FXEM in, f32 corner UVs in FXEM order out, provenance `faceIsland` plus island metrics or
  placements) and are byte-deterministic. The native backends (Eigen, xatlas) are deferred:
  `compute: 'native'` fails `model-capability-unavailable`.

### Seam planning: `uv.plan`

`m.uv.plan({ faces?, ...options })` writes seams as `m.attributes(edges, { seam: true })` intent and leaves the islands
unpacked (run `uv.pack` after it). Order of work: marked seams, material and tag borders and
edges sharper than `hardAngle` first; then every island is unwrapped and measured, and each one
over `maxStretch`, flipped, collapsed or self-overlapping is cut open by a geodesic cone cut or a
tree-cotree cut graph (bisected when that fails) and unwrapped again. The measurement loop is a
safety net; the semantic seams do the work.

| Option | Default | Meaning |
|:--|--:|:--|
| `hardAngle` | 75 | edges sharper than this many degrees are seams; strips made by bevel or round are judged by the flat face they grew from |
| `smallGroup` | 8 | a soft-edge face group this small gives up its angle-only seams toward a larger neighbor (0 keeps every hard edge) |
| `maxStretch` | 1.6 | largest per-island L-infinity stretch accepted before an island is cut |
| `maxRounds`, `slitRounds` | 30, 2 | measure-and-cut rounds, and cone or tree-cotree cuts tried before bisecting |
| `materialBorders`, `tagBorders` | true | borders between materials or tag sets are seams |
| `respectSharp` | false | sharp-flagged edges are seams too (leave off when normals are baked) |
| `refine` | off | `'slim'` refines every unwrapped island |
| `minWidth` | 1.5 % of the diagonal | islands narrower (2 x area / perimeter) or smaller than its square merge into the neighbor sharing the longest border, when the merged island still unwraps within `maxStretch` without flips or overlap; also elongated islands (perimeter squared over area above 40) and thin arms of a compact island, found by opening the UV image |
| `manual` | false | only marked seams define islands; hard edges, materials and tags are ignored and measured cuts remain |
| `mergeMarked` | false | thin or small islands may also give up marked seams (the stretch and overlap bounds stay) |
| `force` | none | edge selector: these edges become seams first (source `patch`) |
| `forbid` | none | edge selector: the planner never cuts these edges (semantic, measured, bisect and arm cuts all skip them); forced or already marked and forbidden is `model-invalid-argument` (`detail.code` `conflict`); a closed island whose every cut is forbidden is `model-precondition` (`forbid-closed`), and an island that still exceeds `maxStretch` or `maxLength` when no allowed cut applies to it is `model-precondition` (`forbid-unresolved`); both failures restore the mesh (uv0, seam flags) to its state before the call: forbid never yields an `ok` plan with an unresolved island |
| `avoid`, `avoidCost` | none, 8 | edge selector: cone, tree-cotree and path cuts pay `avoidCost` times the length on these edges, so they route around them when they can |
| `minArea` | `minWidth` squared | islands smaller than this area merge like thin ones |
| `maxLength` | unbounded | an island whose longest geodesic is longer is bisected, and a merge never builds one |

The info diagnostic carries `semantic` (seams from semantics), `merged`, `pruned` (arms cut off),
`cuts`, `islands`, `unresolved`, `thin` and `sources`. `sources` counts the final seams by origin in the closed order
`part` (material and tag borders), `patch` (seams marked before the call, `force`), `feature` (`hardAngle`,
`respectSharp`) and `curvature` (measured stretch, length and arm cuts); between equally long borders a merge prefers to give up the weakest source
(curvature, then feature, patch, part). The planner is deterministic. The plan on a
form survives `buildLowpoly` (the simplifier keeps seam edges); re-plan the final low with
`manual: true` so only measured cuts are added.

`uv.pack` options for regular layouts: `snap: true` rounds every island rectangle to whole
texels (an island that would stretch more than 6 % on an axis is only translated); `groups`
(raster only) takes face tags naming the parts, so islands mostly carrying one tag share one
rectangular atlas region, regions split the atlas by guillotine cuts proportional to island area,
largest part first. With `method: 'raster'`, islands that are mostly straight take the
orientation that makes their edges axis-aligned unless that grows the rectangle more than 10 %.
`uv.auto`'s `pack` option passes `method`, `rotate`, `stack`, `snap` and `density` through.

`uv.pack` tiles, priority and fill (BK57, raster only): `tiles: { across, down?, by, zones? }` packs several
atlases in one call; tile `t` is the unit cell `(t mod across, floor(t / across))` of the channel, so `floor(uv)`
names the tile and a tile is an S1 material zone when the cells match the surface `zones` table (at most 64 tiles).
`by: 'group'` gives each `groups` entry its own tile (its index in `groups`); `by: 'zone'` places each `groups`
tag in the cell `tiles.zones[tag]` (a part without a cell is `model-precondition`, detail `tile-zone-unknown`; then
`validate({ surface: { zones } })` passes); `by: 'fit'` fills tile 0 first in priority then size order and spills the
rest on (`tile-grid-small` when the grid is too small; nothing is dropped). A part too large for its tile fails
`model-precondition` with `detail.tile` and `detail.achievable`. Stacked islands must share their leader's tile
(`tile-stack-conflict`). `priority: { tag: number }` places the higher priority first; with `density.target` and
`tolerance` the top level keeps the target while lower levels may fall to the floor. Equal or absent priority is
byte-identical to a pack without it. `fill: 'tight'` (needs `groups`) adds a tight-region search per cut: about 7x
the work, it draws at most 60 % of the budget left when it starts, keeps the better layout and otherwise the
proportional one, so its result can depend on `budget`; on the turret it lifts utilization from 0.7288 to 0.7938 and
raises mean stretch from 1.5937 to 1.5953 (a texel-snap effect). Default `'proportional'` is unchanged.
`uv.plan({ mirror: 'mirrored' })` plans a mirrored model's original half alone and copies its seams to the
`FACE_MIRRORED` copies through the position pairing (the mirror-plane edges become seams, so each half is its
own island); the copies also take their partner's corners, moved aside. Run `uv.pack({ stack: 'mirrored' })`
next. Info `uv.plan mirror` reports `pairs`, `unpaired` and `asymmetric`; an unpaired copy is planned like any
other face and warned about. `force`, `forbid` and `avoid` name edges of the original half.

## Automatic UVs and baking (compute jobs)

> [!IMPORTANT]
> Union, then triangulate once, then unwrap and bake: combine overlapping parts with `m.lowpoly` (exact union, [Voxels](voxels-remesh.md)) before `uv.auto`, and gate the low mesh with `m.validate({ shells: { expected } })` (`shell-overlap`, [Validation](validation.md)). Appended overlapping instances bake buried faces into the maps.

`m.uv.auto({ resolution, padding })` cuts seams automatically: the `uv.chart` job seeds `maxCharts` (default 100) patches by
normal-weighted farthest-point sampling over the face graph, grows them by the same
distance, then merges neighbors (most similar first, normal limit in four stages up to
`maxNormalDeviation`, default 45 degrees) while the joint ExpMap keeps the area-weighted
mean area distortion within `maxDistortion` (default 1.5) and no triangle above four
times it. Marked seams, open edges and, with `respectSharp` (default true), sharp edges
are hard boundaries; a patch that is not a disk (a closed part, a band between two hard
loops) gets another seed until every patch is one, and a merge must stay a disk, so LSCM
never folds a band. A patch still invalid after that (not a disk, or over the distortion
limits) splits along its own farthest faces until it is valid or one face, and a chart
that holds both sides of a hard edge (a slit: a crease that dies out, an isolated sharp
edge) splits between them, so every hard edge is a chart border. Charts never merge
across parts or hard edges: every separate part is at least one chart, so `maxCharts`
is the seeding target, not a merge quota; when validity needs more charts than
`maxCharts`, a warning reports it with the part count. The chart borders become
seams of one `uv.unwrap` (`method`, default LSCM) and the result is packed by `uv.pack`;
`pack: { method, rotate, stack, density }` passes those `uv.pack` options through (default skyline, so `pack: { method: 'raster' }` fills ring holes and concave charts).
Each LSCM island starts from its ExpMap and keeps the ExpMap when LSCM folds, collapses
or distorts it more (unwrap metric `fallbacks`).
The info diagnostic reports charts, parts (`components`), initial patches, splits,
`slitSplits`, merges and the unwrap / pack metrics; the effect assertion is that no
chart crosses a hard edge (`crossedEdges`).

`bakeMaps({ base, detail, maps, resolution })` bakes a detail (high) mesh onto a base
(low) with uv0 (the `bake` job, CPU only). One correspondence pass feeds every evaluator in `maps`: each base
sample casts one ray from its cage, `cage.offset` outside the base along the direction
field, inward for at most `cage.maxRay`, and takes the first detail triangle of its own
bake group that faces the ray (within 84 degrees); a miss takes the nearest facing detail
point of the group.

| Map | Value |
|:--|:--|
| `normal` | detail shading normal in the base tangent space: exactly the inverse of the shaders' `applyTBN` with the exported `computeTangentVec4` frame (render the base with the same `normals` export mode) |
| `normalObject` | detail shading normal in object (world) space, 0.5 + n / 2: independent of tangents, the map to compare with other bakers |
| `ao` | open fraction of `ao.rays` (32) cosine-distributed rays in the cone 15 degrees (`ao.bias`) above the tangent plane; an occluder at distance t weighs 1 - t / reach (`ao.attenuation: 'linear'`, default; `'none'`: full), reach `ao.distance` (default per group min(0.1 x its diagonal, 0.5 m)); `ao.floor` adds a ground plane at that world y |
| `curvature` | mean curvature (convex positive) mapped by its 95th percentile around 0.5; on the texture target measured in texture space from the corresponding detail points and normals of neighbouring texels of one chart, so creases with split normals and fillets both show and flat regions are exactly 0 (the vertex target interpolates vertex curvature) |
| `edgeWear` | smoothstep of normalized convex curvature over `edgeWear.range` (default [0.15, 0.5]), times 1 - `edgeWear.noise.amount` x value noise (`noise.scale` 0.02 m) |
| `cavity` | smoothstep of normalized concave curvature over `cavity.range` (default [0.15, 0.5]) |
| `height` | signed offset along the ray, (h - inner) / (outer - inner) over `height.range` (default symmetric: the largest cage `offset` or `maxRay - offset`; `provenance.heightRange`); floaters read the solid detail under them. `height.bits: 16` stores it as `r16unorm` |
| `position` | detail point normalized by `provenance.positionBounds`: the detail's box per axis (`position.bounds: 'box'`) or the cube around its bounding sphere (`'sphere'`, uniform scale) |
| `thickness` | mean of min(t, reach) / reach over `thickness.rays` (32) cosine-distributed rays into the detail (0 thin, 1 at least `thickness.distance` thick; default 0.1 x the group diagonal) |
| `opacity` | fraction of a texel's samples whose ray found the detail (no nearest-point fallback); its mips keep the alpha-test coverage at `opacity.cutoff` (default 0.5) |
| `ormh` | R = AO, G = roughness and B = metallic of the hit material slot (`slots`, below), A = height |
| `materialId` | detail slot's authored `materialId` or `MATERIAL_ID_PALETTE` fallback, stored as sRGB; its mips point-sample level 0, so every level holds only slot colors; `provenance.materials` lists the resolved linear colors (an id mask; appearance comes from `baseColor`) |
| `baseColor` | the hit slot's `baseColor` (sRGB RGBA, an sRGB texture); its alpha also multiplies `opacity` |
| `emissive` | the hit slot's linear `emissive` x `emissiveIntensity` over `provenance.emissiveScale` (the brightest slot, at least 1; use it as the material's emissive intensity), linear RGB |
| `resample` | a detail texture (`resample`, rgba8) through the detail uv0 |

**Wrap and tileable bakes**: `wrap: { u?, v? }` joins opposite atlas borders per uv
axis. `true` joins them in texture space only: the B-spline filter, the gutter and
texture-space curvature cross the border (a cylinder whose u runs once around). A world
vector also names the translation of one uv period (a trim strip or a tiling patch whose
uv0 spans [0, 1]): the detail repeats at -1, 0 and +1 periods along that axis, so rays,
occlusion and curvature near the border see the neighbouring tiles and opposite borders
match. Each map kind has at most one settings object named after it (`height`,
`position`, `thickness`, `edgeWear`, `cavity`, `opacity`).

**Slots**: `slots: Record<slot, BakeSlot>` is the one per-material table the slot
maps read: `{ baseColor?: [r, g, b, a] (sRGB), roughness?, metallic?, emissive?: [r, g, b]
(linear), emissiveIntensity?, materialId?: [r, g, b] (linear) }`. `ormh` reads roughness and metallic, `baseColor` the colour,
`emissive` the emission, `opacity` the alpha (times its ray-hit coverage). A slot without an
entry, or an unset field, takes `slots['*']`, then the defaults (white opaque, 0.5, 0, no
emission, intensity 1); `'*'` never names a material slot. Fields out of range are
`model-invalid-argument`, misspelt ones too (`detail.option`).
`materialId` takes three finite channels in [0, 1]: the slot's value, then `slots['*']`,
then the existing slot-order palette (which cycles after eight colors). Assign distinct
colors for stable slot identities beyond that palette, or share a color across slots
to bake a semantic family mask. Changing appearance or slot order does not change an
authored ID. ID colors affect only the ID map and its provenance; they do not affect
base color, opacity, emission or material response.
IDs stay categorical through the complete bake: each texel keeps its first accepted
opaque correspondence sample, gutter rings copy the first covered neighbor in row
order, the B-spline filter skips IDs, and mips point-sample level 0. Continuous maps
keep their existing sample and gutter averaging. This also corrects mixed boundary
and gutter colors in legacy palette bakes; the palette colors themselves are unchanged.
Gate (`bake-slots.unit.test.ts`): a glow strip's emissive covers its projection at IoU 1
(gate 0.95) and is zero elsewhere; without a glow entry nothing glows, swapped names move it,
and alpha 0.3 drops the hull's opacity to 77.

**Bake groups**: the bake reads one face-tag convention, `tags: { groupPrefix,
floater }`. `tags.groupPrefix: 'bake:'` splits both meshes by face tag: a face tagged `bake:<id>` belongs to
group `<id>`, untagged faces to group `''`. Rays only find detail of their own group, so
parts that touch or overlap in projection bake as if exploded (tags replace name matching). `groups[id]` overrides `cage` and `direction` per group. AO
occluders follow `ao.scope`: `'group'` (default, the sample's own group) or `'all'` (every
group but `ao.exclude`).
`tags.floater` marks detail faces that float over the surface (bolts, plates without a
mesh join): they bake into the normal map, but `height` reads the solid detail under them
and AO never sees them. A face with two group tags, or a base group without detail faces,
is `model-precondition`. `provenance.groups[].steepArea` is the share of the group's
detail area that stands within 15 degrees of its rays (V3: vertical engraving and boss
walls). Read this value per group when choosing a projection direction.

**Cage**: `cage: { offset, maxRay }`, each `'auto'` (default) or meters. Auto measures
the group both ways on a grid of 1/64 of its diagonal (every detail sample against its
nearest base point, every base sample against its nearest facing detail point) as the
distance along the ray to the detail triangle's plane (on facets within 15 degrees of the
ray, which would inflate it by 1 / cos, the sample's own distance along the ray; a 0.1 m
blind hole measured 0.61 m before): the largest outward distance times
1.05 is `offset`, `offset` plus the largest inward distance times 1.05 is `maxRay` (at least 0.1% of the diagonal each). An automatic offset or depth beyond 20% of the group
diagonal is `model-precondition` with the group (split the parts into groups or pass an
explicit cage). `provenance.groups` reports each group's resolved cage, samples, ray hits
and nearest-point fallbacks (V2). The miss clusters locate uncovered regions.

**Direction** (`direction`, also per group):

| Mode | Rays | Use |
|:--|:--|:--|
| `'averaged'` (default) | position-welded, angle-weighted vertex normals of the group, interpolated | continuous across hard edges: no seam, no ray gap |
| `'shading'` | the base's exported (split) shading normals | the pre-cage behaviour; opens seams and gaps at hard edges |
| `'face'` | each base face's geometric normal | floaters and panel details on flat faces stay round and in place (no skew); gaps at hard edges |
| `{ face: tag }` | tagged base faces along their face normal, the rest averaged | per-face skew control without a brush |
| `{ blend: meters }` | averaged at hard edges, turning (smoothstep) to the face normal at `blend` meters from them | both: no seam at the edge, no skew inside; the recommended mode for hard-surface panels |

Hard edges for `blend` are base edges whose faces disagree on a shading normal, or that
separate groups (`report.metrics.hardEdges`). The vertex target takes `'averaged'` or
`'shading'`.

**Parallel bakes**: `bakeMapsParallel(options, executor)` returns the same
`BakeResult` as `bakeMaps` (byte for byte; only `report.metrics.work` differs) with the
texture target's 32-texel tile rows sampled by a `BakeExecutor` function. `bakeWorkers({
workers, timeoutMs?, maxHeapMb? })` from `@forgeax/engine-modeling/tools` (Node only, the bake twin of the
capture Worker) starts that many Worker threads; each prepares the request once and takes
rows from a shared queue (the internal `bakePhases`). Rows are independent and merged by
position, so any worker count, split or completion order gives the same bytes; the work
budget spans all Workers and cancellation stops them between rows. A Worker that exits, errors or sends an unreadable message, or a bake past `timeoutMs` (default 10 min), settles the bake with a structured failure and terminates every Worker. Worker failures cross
the thread boundary as plain `BakeFailure` data and become `ModelingError`s on the
calling thread. The vertex target runs serially. Bake rays traverse a binned SAH BVH (16 bins
per axis): closest hits break ties by (distance, triangle index) and nearest points by
(squared distance, triangle index); a hit outside its triangle's box (a ray almost in the
triangle's plane, whose distance is round-off) is dropped, and pruning keeps a 1e-9
safety margin, so the tree changes the node visits (about half on the `bvh-sah` gate
scene), never the result (gate: every vertex query of the maid-whale G6 model agrees on
the SAH and median trees). Shrinkwrap, layer and shut-line queries keep the old median
tree with its round-off hits (`LEGACY_BVH`, internal) so the shapes tuned on them do not
move; the round-off hits are a known shrinkwrap defect to fix with their owners. Pitfall: each
Worker repeats the preparation (BVH build and cage estimate), so small bakes gain little
(2.8 s serial vs 2.0 s with 4 Workers on the gate fixture); use Workers for the long
bakes.

Texels run in 32 x 32 tiles with `samples` (1, 4, 9, 16) per texel, a cubic B-spline
reconstruction within each chart (`filter`, material ids unfiltered) and a gutter: `gutter:
'fill'` (default) grows every chart until the atlas is full (each empty texel averages its
nearest chart texels, ring by ring), a number grows that many texels. Results are
`TextureAsset`s (`mips` default true; `texture` stores them through a `TextureSink` and fills
`references`). `target: 'vertex'` evaluates the same maps per base vertex and group
(object-space normals) and returns per-corner colors plus the base FXEM with the first map
as vertex colors. A base whose uv0 covers no texel is `model-precondition`.
Pitfall: the B-spline reconstruction also blurs creases inside a chart (a 45-degree chamfer
p95 9.5 degrees, an L corner 7 degrees, against 0.3 with `filter: 'none'`); bake hard-surface
details whose creases fall inside a chart with `filter: 'none'` and enough `samples`.

**Mip bleed** (V4): `provenance.bleed[k - 1]` counts the 2^k x 2^k blocks of the box
mip chain that hold a chart texel and also a texel of another chart, a gutter texel two
charts share, or background. `protectMip` (default: the uv module's one mip-protection
default on the shorter side, the level where it reaches 128 texels, so 3 at 1024)
is the lowest level that must stay clean: blocks there report `mip-bleed`, and
`metrics.protectedBleed` sums them. Pack for it with `m.uv.pack` / `m.uv.auto` `padding: { mips: k }`, which spaces
islands 2^(k+1) texels apart (1024 -> k 3 -> 16 texels); with `gutter: 'fill'` that is
exactly enough for mip k.

**Options** are checked: an option the bake does not read, nested ones included (`ao.reach`,
a removed `distance`), is `model-invalid-argument` with `detail.option` (`bakeMaps`,
`bakeMapsParallel`, `bakeSources`). `detailNormals` defaults to autoSmooth 35 degrees (the
trim sheet's rule): a hard-surface chamfer bakes flat (a 45 degree chamfer box: 0.19
degrees, against 16.6 with smooth normals) while a sculpt or a fine round (steps under 35
degrees) stays smooth; pass `{ mode: 'smooth' }` for the old result. The B-spline filter
does not blend texels whose detail normals turn by more than 20 degrees, so creases stay
sharp (the plain filter bent the texels next to a chamfer crease by about 9.5 degrees).
`report.metrics.work` counts each tile row's own BVH visits, so every Worker split reports
the serial count.

**Bake observations** (BK-V). Read `result.provenance.groups` for measurements and
`result.issues` for located diagnostics. A successful bake can still contain misses.
The baking and validation APIs share the `BakeCheck` catalogue. Its
mesh-time part (`BAKE_CHECKS`) runs in `validate({ bake })`. The cage-clip check needs a bake
outcome: pass `validate({ bake: { outcome: result } })`, and without it the report lists `cage-clip`
as not checked. The outcome carries no mesh identity, so pass the result of the mesh being validated.
Measurements stay in
`provenance`; `diagnostics` keeps one info line (maps, sampled texels, backend, metrics).

| Code | BK-V | Reported when | `detail` | Fix |
|:--|:--|:--|:--|:--|
| `ray-miss` | V2 | a sampled group has at least one miss cluster | `subject` (group id), `samples`, `rayHits` | widen the cage (`offset` out, `maxRay` in) or split the parts into groups |
| `mip-bleed` | V4 | a 2^k block down to `protectMip` mixes charts or background | `protectMip`, `bleeding` (`level`, `blocks`) | pack with `padding: { mips: protectMip }` and keep `gutter: 'fill'` |
| `stack-conflict` | V5 | any texture bake: sub-samples that stacked or mirrored UVs share conflict when their bake tangent-space normals differ by more than 5 degrees or their heights along the ray by more than 2 % of the height range (each later triangle re-derives both; strict interior only, so shared chart edges do not count); reported over 1 % of the stacked sub-samples, or at 4 or more conflicts when one reaches 45 degrees or 10 % of the height range (a small asymmetric bump) | `subject` (base face of the first conflicting texel), `samples`, `conflicts`, `maxAngle` (degrees), `maxHeight` (m); totals also in `provenance.stack` | stack only modules with the same detail; mirror the detail with a mirrored island, or give the island its own UV space |
| `tangent-seam` | tangent handedness | samples land on base triangles whose corners disagree on tangent handedness; the frame interpolates through w = 0 and the normal map bends up to 15 degrees | `subject` (smallest such base face), `samples`; `provenance.handedness` | `exportMesh` already splits a welded mirror seam on uv0 handedness, so this fires only for a corner whose face has no uv area (sign 0 joins either side): give that face uv area or cut a UV seam there |
| `opacity-coverage` | V12 | an opacity mip, down to a 16-texel side, moves its alpha-test coverage more than 0.05 from mip 0 | `level`, `coverage`, `base`, `cutoff` | keep the default coverage-preserving opacity mips; do not re-filter the map |
| `cage-clip` | cage span | any sample of a group has facing detail outside its cage span: within `maxRay` beyond the ray's start (the start sits inside a feature, so the ray found a surface under it or nothing) or, when the ray found nothing, within `maxRay` past its end (a hole deeper than the cage). V2's 99 % ratio let a small stamp top or a pinhole vanish silently | `subject` (group id), `samples`, `clipped`, `offset`, `maxRay`, `hint`, `clusters` (one per clipped feature: `side`, `samples`, `worst`, `bounds`, `baseFaces`, `detailFaces`, `hint`); `provenance.groups[].clipped`, `.clipClusters` | raise `offset` above the tallest feature and `maxRay` past the deepest, or use the automatic cage; each cluster's `hint` names the values to raise, or the feature to bake as its own group |
| `stray-detail` | hovering part | samples landed on a detail part (welded by its source vertices, floaters excluded) whose smallest distance to the group's base exceeds the relief of the parts that touch it (plus 0.1 % of the diagonal): a foreign part the cage caught | `subject` (group id), `parts`, `gap` (meters), `samples`, `hint`, `clusters` (one per hovering part: `part`, `samples`, `gap`, `bounds`, `baseFaces`, `detailFaces`, `hint`); `provenance.groups[].stray`, `.stray.clusters` | move the part to its own bake group (`tags.groupPrefix`), tag it `tags.floater` if it is meant to float, or drop it from the detail |

`cage-clip` costs one extra any-hit ray per sample (two on a miss), `stray-detail` one
nearest-point query per detail vertex at preparation; both leave the output bytes unchanged
(`report.metrics.work` counts the extra visits).

Both issues group their findings into clusters (PIPELINE S5c), additive to the per-group
fields. A cage-clip cluster joins the clipped samples of one feature (adjacent cells of a
grid of 1/32 of the group diagonal, per `side`: `above` the cage start, `below` the cage end)
with its sample count, `worst` excess in meters, `bounds` (`min`/`max`, base-surface space) and
the base and detail face ids (FXEM face ids of the exported meshes, at most 32 listed, the
`*FaceCount` is exact); locating a clipped sample casts one more ray and leaves `work`
unchanged. A stray cluster is one hovering detail part with the samples it caught, its `gap`,
bounds and faces. Clusters are ordered by sample count and bounds (stray: by part), and Worker
parts merge by key (counts add, `worst` is a maximum, bounds a min and a max), so a Worker-split
bake lists the serial clusters. The issue `hint` and each cluster `hint` name the fix: raise
`offset` and `maxRay` by the worst excess, split the feature into its own group, or remove the
floater island (or tag it `tags.floater`). Gates (`bake-audit.unit.test.ts`): a cage starting 1 cm up under a 3 cm stamp fails where a 5 cm start passes,
a 0.1 m hole fails at `maxRay` 0.1 and passes at 0.2, a 0.2 m square hovering 0.1 m over the
plate fails (gap 0.05 m) and passes when tagged floater, and an attached stamp is not stray.
The same file also gates: a 4 mm bump on one of two stacked plates fails
`stack-conflict` below the ratio (identical plates pass), plates 9 mm apart fail it with a
height map only, a base corner of flipped handedness fires `tangent-seam` (a welded mirror seam passes), the cage of
a 0.1 m blind hole stays under 0.12 m, an unknown option names itself, and a chamfer crease
keeps its flat texels under the B-spline filter.

Pitfalls (each is measured by a gate in `bake-cage.unit.test.ts`):

- A fillet that spans fewer than about 6 texels shows a 5-10 degree step at the UV seam even
  with the averaged cage: that is its own gradient, not a seam. Raise the resolution or widen
  the bevel.
- The averaged cage skews detail away from the face normal over the whole face of a low
  poly box (a bolt 20 mm from a plate edge shifted 2.7 texels); use `{ blend }` or `'face'`
  for flat panels with floaters.
- `'face'` and `'shading'` open seams at hard edges (44 degrees on a rounded box); keep them
  away from rounded edges, or blend.
- A detail far from its base (a flange of another part) inflates the automatic cage of a
  shared group and leaks into neighbours: group the parts.
- `bleed` counts box-mip footprints; bilinear sampling at mip k also reads the neighbouring
  block, so keep one more level of padding where a chart edge must stay exact at mip k.
- Walls parallel to the rays are never sampled: a vertical step shows no curvature and no
  cavity at its foot. Slope or round such walls in the detail (`bake-maps` gate uses a
  frustum).
- Coverage-preserving opacity mips can only match coverage where alpha varies: a wire grid
  aligned to the texel grid gives few distinct alphas per level, so coverage moves in steps.
- With linear attenuation AO is lighter overall than the old full-hit AO; set
  `ao.attenuation: 'none'` to compare with older bakes.
- Low AO ray counts leave noise that dominates compressed size: `ao.denoise: 2` (texel
  radius) averages each texel with its chart neighbours whose detail normals agree,
  keeping contact shadows (gate: 8 rays reach 37% of the undenoised error to a
  512-ray reference).
- Under an `opacity` map, the other maps take only the samples whose ray hit the detail;
  transparent texels are filled from the hits around them by the gutter, so their mips
  stay consistent (gate: 3.5 against 49 degrees for nearest-point fallbacks).
- `resolution: [width, height]` bakes strips (trims): the mip chain runs down both sides
  and `protectMip` follows the shorter side.
- A detail that extends far beyond the base (a wall standing at the edge of a floor plate)
  trips the automatic cage limit; give such bakes an explicit cage.

In a Pack, `bakeSources({ base, detail, maps, resolution, key })` returns
`texture/<key>-<map>` `modeling-bake` cook sources instead (the key is a lower-case
Pack segment and multiword map suffixes use kebab-case: `base-color`, `edge-wear`,
`normal-object`, `material-id`); the project's build plugin
registers `createBakeCooker()` (`nativeCookers`), which runs the job once per distinct
bake outside the build timeout and publishes each map as an ordinary texture. The TS
backend identity digests every TS kernel source (bake, cage, BVH, voxel / remesh, charts,
skin weights and the boolean core), so a kernel change misses the cooker's DDC entries;
native Embree is deferred
(`compute: 'native'` is `model-capability-unavailable`).

**Compute-job cache.** `ComputeOptions.cache` (the `@forgeax/engine-types` `ByteCache`,
`{ get(key), put(key, bytes) }`) is a host result store keyed internally by request inputs and
backend identity (reported as `report.cacheKey` on cached bake/cook jobs). An entry
carries the digest of its key and body; a verified entry returns the stored result
byte-identical to a run (outputs, provenance, locations, status and metrics including
`work`), while a missing, corrupt or foreign entry runs the job and rewrites it. A
cancelled run, or an entry whose recorded work exceeds the current budget, is never
served. `bakeMaps({ cache })` forwards it; `createBakeCooker` and `createMeshJobCooker`
forward the cook host's `context.cache` (DevKit backs it with the project build DDC), and
an assets job receives it as `build(params, { packageId, cache })` for the jobs it runs, so
a geometry edit re-runs only the jobs whose inputs changed.

**Part map and group ID map (`m.attributes`, `idMap`)**: instead of tagging `bake:<id>` per face, list the parts once:
`m.attributes(faces, { bakeGroups: { parts: ['barbette', 'house'] } })` tags each
selected face `<prefix><group>` (`prefix` default `'bake:'`) by the first matching part: a narrower entry goes before the
entry it carves out of, `group` renames or merges a part, `where` restricts it to a selection. Faces of `roles` (default
`form` and `detail`; `tool` never bakes) are grouped; a face that already has a group tag keeps it. Run it on the low and on
the high with the same map. Unmatched faces and parts with no new face arrive as one `warn` diagnostic (`kept`, `untagged`,
`empty`). `idMap(m.editMesh, { prefix?, channel?, size? })` paints the UV layout with one flat color per group (transparent
outside the islands) and returns `{ texture, groups: [{ id, color, faces }] }`: look at it before baking to see which island
reads which group. A mesh without the channel on every corner is a `model-precondition` Result with
`detail.code: 'no-uv'` (`faceOwners` also guards `uvHeatmapTexture`), never a throw.

**Analytic bake: `analytic` (BK63)**: `bake({ ..., analytic: true })` (or `{ verify?, patches?, domain? }`; `true` is `{ verify: 'all' }`) answers `position`, `normal`, `normalObject` and `height` from the exact `m.surface` patches instead of rays against their tessellation. Default off: the bake is byte-identical to the ray bake (a test pins a golden digest). Texture target only. Every other map (`ao`, `thickness`, `curvature`, `cavity`, `edgeWear`, `opacity`, `ormh`, `baseColor`, `emissive`, `materialId`, `resample`) stays on rays; when a ray-only map shares the sample, the ray evaluation still runs and only the four analytic maps are overwritten, so the ray maps are byte-identical.

- Analytic sampling reads normalized patch coordinates `(s, t)` from the non-rendered `domain` corner channel by default. An explicit `analytic.domain` selects the base corner channel. The domain interpolated at the sample seeds a damped Newton solve of `S(s, t) = P + lambda c` (3x3 Cramer, at most 8 iterations, (s, t) clamped to the domain, residual at most `1e-7` of the diagonal). The hit is accepted under the ray bake's own rules: the height `dot(S - P, c)` lies in the cage span `[offset - maxRay, offset]`, the patch normal (turned to the base triangle's side, so reflected and transposed patches are exact) faces the ray by more than the 84 degree rule, and under an averaged cage direction it stays within the own-side cone. A solve that does not converge, leaves the span or fails a rule is not an answer: that sample is ray-baked.
- Coverage is fail-closed. A bake group is analytic only when every detail face of it carries a patch tag and none floats; a base triangle is analytic when the domain is set on its three corners and a patch of its group tags its face. The report counts `analyticSamples` and `raySamples` per group and overall, and a group that is not analytic names its `reason`: `no-patches` (no base triangle carries the domain), `detail-not-patches` (an untagged or floating detail face), `tiled-detail` (a `wrap` period: the patches describe one tile), `detail-moved` (the stale-descriptor guard: the detail's vertices left the patch), `mismatch` (the verifier failed it). A bytes detail has no patch records (pass `analytic.patches`); the vertex target and a map set without an analytic map skip the analytic bake with an `info` diagnostic that says why.
- Tolerance: the analytic and ray answers must agree within `max(step, chord)` for height and position and `turn + normalStep` for normals, where `step` is one encoded step (height `(outer - inner) / (2^bits - 1)`, position extent / 255), `normalStep` is `atan(2 / 255)` = 0.45 degrees, `chord` is the patch's tessellation setting and `turn` is the measured tessellation turn of the detail: the largest angle between the exact normals of two consecutive corners of one detail face (the ray bake interpolates normals across a face, so it differs from the exact normal by less than that turn; measured with the facet reference on the honest assets the largest analytic-to-ray normal deviation is 2.9 to 6.9 degrees against limits of 8.9 to 12.5 degrees (quality-body without blends 4.1 against 7.6). A detail without the domain channel has no measured turn: the recorded `angle` bounds the normal instead (12 degrees by default), which hides normal errors below it. A coarse detail legitimately differs by its own turn (28 degrees for a 90 degree sphere zone in 8 faces), and the tolerance follows it: the normal check is only as sharp as the tessellation it is compared with, so verify against a fine detail. Descriptors come from the detail Model's recorded surfaces; `m.surface({ chord, angle })` are recorded with them (defaults 0.001 m and 12 degrees).
- Verifier (`verify`): `'all'` (default) compares the exact patch with `Baker.probe` (the ray bake's own correspondence) at every analytic sub-sample before sampling. `'sample'` compares at most 256 area-stratified, deterministic points per group and `'off'` trusts the patches; both are explicit opt-outs with a limit. A 256-point sample missed a 10 mm move of four faces in 2 of 10 positions (more than 35 texels more than 4 mm off) that `'all'` caught in all 10, and `'off'` writes whatever the descriptors say except what the guard below refuses. The analytic bake buys accuracy, not speed: at 256 x 256 the ray bake takes about 0.5 s, the analytic bake 1.1 s with `'off'` or `'sample'` and 1.9 s with `'all'`. A disagreement beyond the tolerance ray-bakes the whole group (fail-closed), raises the `warn` check `analytic-mismatch` and lists `{ group, patch, map, worst, tolerance, count }` in `provenance.analytic.mismatches`. The guard compares every face of one patch up to 2048 faces and a deterministic every-Nth-face stride above that (a 2484-face patch is compared at stride 2; one moved face is still caught through its shared vertices, a contiguous 2 to 25 % hole is caught by `sample` and `all`, and a single deleted face is missed by `sample` and caught by `all`); under `off` it sees no deleted face at all, so a large patch under `off` is only as safe as its descriptor. The normal limit is `turn + 0.45 degrees` where `turn` is the measured corner turn of the detail. Without the domain channel the limit is the declared tessellation `angle` plus 0.45 degrees: that is the declared tolerance, not a verified bound on the honest facet deviation, and without uv1 the normal check is chord-limited to about `chord * sin(angle)`. This is a precise documented loss: at the default angle 12 a flat patch tilted up to about 11 degrees inside a crease is accepted there (the limit is 12.45 degrees), and the normal check does not require uv1. A known over-refusal (behaviour unchanged, recorded): on `quality-body` with blends the honest hood's normal worst is 1.5589 against a limit of 1.5514 (0.0075 degrees over), inside a group that already falls back to rays on the fender (28.28 against 7.44), so the hood's miss has no output effect today. The verifier compares the exact patch normal with the detail triangle's own facet normal (not the interpolated shading normal), so an autoSmooth crease leans the shading but not the facet: the honest 30 degree crease stays analytic with a 0 degree normal deviation. Measured tilt acceptance of a flat patch inside that crease (default autoSmooth 35, detail chord 0.01 m, tessellation angle 12): with the domain channel (guard on) 2, 5, 8 and 11 degrees are refused as `mismatch` on the normal, and 30 degrees as `detail-moved`; without the domain channel (guard off, patch angle 12) 2, 5, 8 and 11 degrees are accepted (normal limit 12.45 degrees, the documented loss), 30 degrees is refused; with the patch angle 4 (guard off), 5, 8, 11 and 30 degrees are refused and 2 degrees (inside 4.45) is accepted. A mesh `tag` equal to a patch name tags every face, so the guard matches a patch's faces by its name tag minus every other patch's name tag. A wrong or shifted patch therefore never reaches the output with the default verifier, which the mutation set in the gate proves.
- Stale descriptor guard (independent of `verify`): a Model detail records its patches when `m.surface` runs, and a later `translate`, `scale`, `rotate` or edit of the detail moves the vertices and not the descriptors. Before sampling, up to 2048 faces per patch (a deterministic stride) are checked: every corner of a face tagged with the patch carries the patch domain in the detail's own channel, and the patch evaluated there must lie within the patch `chord` of the corner's vertex. A patch that fails sends its group to rays with reason `detail-moved`, and the move is listed as a `position` mismatch (`worst` is the largest distance, `count` the corners beyond the chord) with the `analytic-mismatch` warn. The guard needs the domain channel on the detail: a bytes detail or a Model detail that lost it reports `guarded: 0` for the group, and its descriptors are trusted exactly as far as the verifier checks them. Small edits inside the chord pass the guard by design (they are within the tolerance of the verifier too).
- Report: `provenance.analytic` has `verify`, `analyticSamples`, `raySamples`, per-map `{ verified, max, p99, tolerance }` (meters, or degrees for normals), per-group `{ id, patches, analytic, reason?, verified, guarded, analyticSamples, raySamples }` and `mismatches`; an `info` diagnostic summarizes the exact share. With an analytic bake `report.metrics.samples`, `rayHits` and `rayHitRatio` count the ray samples only (an analytic-only bake can report 0 samples); `report.metrics.analyticSamples` carries the exact ones, and `analyticSamples + samples` equals the `samples` of the ray-only bake. Unknown option names are rejected (`model-invalid-argument`).
- Parallel bake: `bakeMapsParallel` produces the same bytes (the plan is re-prepared deterministically in each worker).
The [analytic bake tests](../src/__tests__/bake-analytic.unit.test.ts) exercise
a sphere, cylinder and bicubic surface. The [audit cases](../src/__tests__/bake-analytic-audit.unit.test.ts)
cover stale descriptors, orientation and sampling failures.

## Mapping part of a texture

Define a `TrimRegion` alongside the texture. On a 512 by 512 atlas, a 33-pixel
cell with half a pixel of inset on each side spans 32 texels. For a part 0.125 m
wide this gives 256 texels per meter.

```ts
import { model, sel, type TrimRegion } from '@forgeax/engine/modeling/edit';

const region: TrimRegion = {
  sheet: 'kit', id: 'bolt', family: 'bolt', scale: 1, variant: 0,
  resolution: 512, rect: [16, 96, 33, 33], inset: 0.5,
  uv: [16 / 512, 96 / 512, 49 / 512, 129 / 512],
  size: [0.125, 0.125], density: [256, 256], tiling: 'none',
};
const m = model();
try {
  m.box({ size: [0.125, 0.125, 0.125] });
  const result = m.uv.trim({ faces: sel.all(), region });
  if (result.status !== 'ok') throw result.error;
  console.log(result.diagnostics);
} finally {
  m.dispose();
}
```

| Goal | Operation |
|:--|:--|
| Preserve scale | `m.uv.trim` maps connected runs independently. Seams, sharp edges and turns over `split` (default 30 degrees) separate runs. The default `'metric'` fit on a single cell rejects runs that exceed its size. |
| Fill a cell | Use `fit: { u: 'fit', v: 'fit' }`. Pass a family of regions to choose a scale per instance. |
| Continue a strip across parts | Use a region with `tiling: 'u'`, set `axis` along the strip and use `anchor: 'world'`. The U coordinate repeats in physical units. |
| Sample a flat colour | `m.uv.swatch({ faces, region })` maps each face inside the inset. |

In the info diagnostic, compare `densityU` and `densityV` with the chosen region's
`targetDensityU` and `targetDensityV` per instance. `metrics.densityDeviation` is the
largest relative error over all instances and both axes. `metrics.projectionError`
measures the relative difference between the area-derived density and the geometric
mean of the two mapped densities. Pass `tolerance: 0.1` to warn about density errors
above 10%. Without a tolerance the measurements are still available.

## Thin holes and grilles: `thinHole`, `thinHoleCheck`

Vents, grilles and perforated plates a few millimeters thick are not worth through-geometry
in the runtime mesh (a rule of thumb): the runtime keeps one flat quad, the perforated plate
exists only at build time, and the holes are baked as an alpha-tested cutout or a shallow
recess. This is a recipe over `bakeMaps`; `thinHole` only builds its two sessions and the
settings, so nothing here is a new bake concept.

| Mode | Holes are | Bake | Runtime |
|:--|:--|:--|:--|
| `'opacity'` (default) | see-through | detail plate with real through-holes; `opacity` map (coverage-preserving mips) plus `height` of the solid plate | material `baseColorTexture` = the opacity map, `alphaCutoff` = `plan.cutoff`; a dark quad behind the plate stays real geometry |
| `'recess'` | blind pockets `depth` deep (at most the plate thickness) | detail plate over a floor slab at `-depth`; no opacity map | opaque material with `displacementTexture` from the `height` map (POM or vertex displacement) and the baked normal and AO |

```ts
import { bakeMaps } from '@forgeax/engine/modeling/bake';
import { thinHole, thinHoleCheck } from '@forgeax/engine/modeling/recipes';

const plan = thinHole({
  width: 0.12, height: 0.12, diameter: 0.007, pitch: 0.011, pattern: 'hex',
  thickness: 0.0015, resolution: 512, maps: ['normal', 'ao'],
});
if (!plan.ok) throw plan.error;
const { base, detail, settings } = plan.value;                 // base: one quad, uv0 over [0, 1]^2
const baked = bakeMaps({ base, detail, ...settings });          // or bakeSources({ base, detail, ...settings, key })
if (!baked.ok) throw baked.error;
const report = thinHoleCheck(baked.value, plan.value);          // { pass, expected, measured, maxError }
```

- **`thinHole(options)`** returns `{ detail, base, settings, holes, openFraction, cutoff, mode,
  width, height }` or `model-invalid-argument` (non-positive or non-finite sizes, `diameter >=
  pitch`, fewer than 3 `segments`, `cutoff` outside (0, 1), a recess `depth` outside (0,
  thickness], a tile no hole fits). The tile spans [0, width] x [0, height] in the XY plane, the plate
  top is the base plane z = 0 facing +z, and holes sit on a `'square'` or staggered `'hex'`
  grid (`pitch`; hex rows `pitch x sqrt(3) / 2` apart), whole holes only. `detail` is a closed manifold
  that passes `validate()`; `openFraction` is the exact polygon area of the holes over the tile.
- **`settings`** are the bake settings: `samples: 4`, a cage of `offset = thickness` and
  `maxRay = 3 x thickness`, `height.range = [-relief, 0]` (relief is the plate thickness, or
  the recess depth) so the solid plate reads 1 and the pocket floor 0, and `opacity.cutoff`.
  Override any field by spreading after `...settings` (`maps` adds further kinds such as
  `ormh`).
- **Parallax never digs a see-through hole.** The height map of an opacity bake encodes the
  plate alone; a hole's texels are transparent, so POM must not run on this material (the
  hole is cut by alpha, not by depth). A backing that the hole should reveal is runtime
  geometry, not part of the bake detail. Using it as detail fills the holes (the opacity
  rays hit it), which `thinHoleCheck` reports as a failure.
- **`thinHoleCheck(bake, plan, tolerance = 0.05)`** compares the result with the exact area.
  Opacity: the alpha-test coverage (alpha >= cutoff) on every mip down to a 16-texel side
  stays within `tolerance` of the solid share `1 - openFraction`, so the holes neither
  close nor widen with distance. Recess: the share of mip-0 floor texels is within
  `tolerance` of `openFraction`. A missing map fails.
- **Reading a vent bake.** Check whether the `ray-miss` clusters line up with the holes.
  Their walls can account for a large `steepArea`. Compare the measured coverage with
  `plan.openFraction` and inspect the detail geometry with `validate()`.
- **Choose by distance.** A hole smaller than about one texel at the closest view cannot
  be resolved: pick `'recess'` or flat shading there. Keep real geometry for holes
  seen at grazing angles at arm's length (classifier `classifyDetail`).
- Gate: `thin-hole.unit.test.ts` (exact open fraction and closed valid detail; hole centers
  alpha 0 and web alpha 1; mip coverage within 0.05 of the exact area; the backing-plate
  falsifier; recess floor and web heights). Example: [thin-vent](../examples/thin-vent/).

## Surface contract: `validate({ surface })` / `toMesh({ surface })`

The game mesh channel contract (P2-S1). `color` lanes R = ambient occlusion, G = curvature,
B = wear, A = variation seed, all in [0, 1]. `uv0` is `zone + local`: the integer cell
`floor(uv0)` is the material zone declared for the face's tag, the fraction is the position
inside the zone, so a metric uv0 stays inside one cell (period at least the largest island).
`uv1` is the decal / emissive set, every corner in [0, 1].

`SurfaceContract { zones?: tag -> [i, j]; tiling?: tags; need?: channels; uniqueUv1? }`. Each finding is a
`surface` warning whose `detail.check` is one of `SURFACE_CHECKS`: `channel-missing`,
`color-range`, `uv0-range` (a NaN or infinite uv0 corner), `uv1-range`, `uv1-overlap` (only with `uniqueUv1: true`: uv1 triangles of different faces overlap), `zone-straddle` (a face across two cells), `zone-unknown`
(`detail.reason`: `mismatch`, `no-zone`, `ambiguous`). Tags listed in `tiling` skip both zone
checks and are reported as one `info` (`reason: 'exempt'`). `toMesh({ surface })` returns the
same findings in `report.diagnostics`; the export is unchanged and no channel is rewritten.
Design note: `phase2/design-P2-S1-surface-contract.md`.

### Game UV from the patch domain: `m.uv.fromPatch`

`m.surface` stores normalized patch coordinates in the separate `domain` corner channel.
Surface normals and `m.uv.fromPatch({ mode, channel?, zone?, period?, faces? })` read those coordinates.
`fromPatch` writes `uv0` by default. For a decal that uses the second texture set, call
`m.uv.fromPatch({ mode: 'intrinsic', channel: 'uv1' })` before assigning the material.
This keeps the original texture scale on `uv0`. Faces join a patch group across an edge when the patch coordinates
match on both sides. A discontinuity starts a new group.

| `mode` | Coordinates written for each group |
|:--|:--|
| `intrinsic` | `zone + (s, t)`: each group fills its own unit cell, density follows the parameterization |
| `conformalScaled` | `zone + ((s - s0) * lu, (t - t0) * lv) / period`: `lu`, `lv` are the group's area-weighted RMS isoparm lengths in meters, `period` (meters per cell, default the largest group extent) is shared, so every patch has one texel density and stays in its cell |

The info diagnostic carries `mode`, `groups`, `faces`, `skipped` (degenerate domains keep their
existing texture coordinates, plus a `degenerate-domain` warning), `period` and `densitySpread` (largest over smallest
group density, 1 is uniform). Errors: `model-invalid-argument` with `detail.code` `mode`, `zone`
`period` or `overflow` (`zone` is an integer cell within +-1024; a result that float32 cannot hold, such as a tiny `period`, fails and writes nothing); `model-precondition` with `no-patch-domain` when a face has no patch coordinates. A `period`
below a group's extent makes the result straddle its cell, which `validate({ surface })` reports
as `zone-straddle`. Gate: `uv-from-patch.unit.test.ts`. Design note:
`phase2/design-C-BK51-uv-from-patch.md`.

### Dual channels: `m.uv.lightmap`, `m.uv.channel` (BK56)

`uv0` is the tiling material set (may overlap); `uv1` is the unique unit-square set for lightmaps and decals.

- `m.uv.lightmap({ resolution, padding?, from?, pack? })` packs the uv0 islands once into uv1: `stack: false` (a lightmap cannot share texels), `normalize: true` (one texel density), one atlas, padding `{ mips: k }` with k the largest keeping the 128-texel mip free of bleeding (override with `padding`). `uv0` is never written. `pack` takes `method`, `rotate`, `snap`. The info diagnostic carries the pack metrics. Check the result with `validate({ surface: { uniqueUv1: true } })` (`uv1-overlap`).
- `m.uv.channel({ op, from?, to?, faces? })` copies, swaps or deletes texture coordinates. A copy from an absent channel reports `channel-missing`. Deleting `uv0` or editing `domain` reports `channel-protected`.
- After `m.uv.lightmap({ resolution: 256 })`, `uv1` holds the lightmap. You can rerun `m.uv.fromPatch({ mode: 'intrinsic' })` to regenerate material coordinates from the original patch. No copy to `uv2` is needed.
- When using `m.append`, `arrayGeometry(m, operand, options)` or a Boolean operation, either or both inputs can have lightmaps. Patch coordinates remain independent of the texture channels.

See `uv-channel.unit.test.ts` for the four lightmap combinations, channel edits and surface normal checks.

### Role visibility audit: `m.auditVisibility`

Part roles (`form`, `detail`, `tool`) decide what `buildLowpoly` keeps and what the bake reads as detail,
and roles can be wrong. `m.auditVisibility({ views?, occluders?, samples?, minVisible?, faces? })`
returns `Result<VisibilityAudit>` and never changes the session. A part is a vertex-connected
component of faces that share one role (a `detail` boss welded to a `form` body is its own part, so
its role is audited). From `views` viewpoints on a Fibonacci sphere (2 x the bounding diagonal around the box
centre, default 96) each face is tested at its centroid (`samples: 4` adds three inner points): a
viewpoint counts when it is above the face plane (cosine 0.15, as `sel.hidden`) and the ray meets no
triangle of an occluding role other than the face's own triangles (default `form` and `detail`; a tool
is never part of the asset). The ray starts on the surface, so a skin of any thickness hides what is
behind it.
`visible` is the area-weighted share of facing viewpoints that see the part (0 hidden, 1 fully
exposed); `views` counts viewpoints that see any of its faces.

| Finding | Meaning | Action |
|:--|:--|:--|
| `form-hidden` | a `form` part with `visible` under `minVisible` (default 0.02): interior structure the low keeps and unwraps | mark it `detail` or delete it |
| `detail-seen` | a `detail` part with `visible` at or above `minVisible`: the low drops it, so the silhouette or shading changes unless the bake covers it; expected for bolts and studs, check large `area` | confirm the bake covers it, or promote to `form` |
| `tool-seen` | a `tool` part at or above `minVisible`: a cutter left in the session | delete it or mark it `detail` |

`byRole` sums parts, area and exposed area per role. Errors: `model-invalid-argument` with
`detail.code` `views`, `samples`, `minVisible` or `occluders`. The audit measures exposure to the
outside, not a particular camera. Gate: `visibility-audit.unit.test.ts` (mutants without occlusion, facing
threshold, area weighting, default occluders, samples, the self-exclusion, the per-role split and the
thin-skin case fail it; the any-hit flag is an equivalent mutant: it only stops the ray early). Turret at 32 viewpoints (C-600, measured before the per-role split and the lift removal; re-run before quoting): the high has 9 form and 133 detail parts, 132 detail-seen
(bolts and studs) and 3 `form-hidden` cradle parts; the low has 9 form parts with the same 3
`form-hidden` (`pins:0`, `pins:1`: 66 faces, 13.9 m2 each; `bores:0`/`bores:1`: 568 faces, 222.6 m2,
exposure 0.003), the interior cradle bores and pins that the low keeps and unwraps. Design note:
`phase2/design-C-BK64-role-visibility-audit.md`.

### Seam hidden score: `m.seamVisibility`

`m.seamVisibility({ channel?, views?, occluders?, minHidden?, resolution? })` returns
`Result<SeamVisibilityReport>` and never changes the session. A seam is an interior edge whose two
sides disagree on a corner value of the channel (default `uv0`). For each seam edge the viewpoints
are the `auditVisibility` Fibonacci sphere (default 96, 2 x the bounding diagonal); a viewpoint counts
when it faces either adjacent face (cosine 0.15) and sees the edge when the ray to its midpoint meets
no triangle of an occluding role (default `form` and `detail`) other than the two adjacent faces.
An edge's `hidden` is `1 - seen / counted` (1 when no viewpoint counts).

Stated semantics and limits (pinned by tests). (1) A seam no viewpoint faces (`counted` 0: zero-area or
degenerate faces) counts as hidden 1, so degenerate geometry never reads as an exposed seam. (2) The two
faces on either side of a seam never occlude it. On a closed solid other faces block, but on open sheets
or thin shells a concave crease is scored visible from viewpoints that sit behind the neighbouring face:
a V-groove of two open sheets scores `hiddenScore` 0 where a true visibility test gives about 0.67. Read
the score as a proxy for convex or closed forms; close the shell (or add the neighbouring part as `form`)
before trusting a crease. (3) Seams of `tool` faces are counted although `tool` faces do not occlude by
default. (4) A non-finite vertex position is a `model-precondition` result with `detail.code`
`non-finite-position` and the `vertex` index, not a thrown `RangeError`.

`hiddenScore` is the length-weighted mean of `hidden` over all seams (1 without seams), and
`visibleLength` the seam length left visible. `chains` are connected seam edges between one island pair,
sorted by visible length (at most 32) with a `worst` point; `exposed` counts chains under `minHidden`
(default 0.5). `byIsland` gives each island's seam `border` length, `hidden` share and `thin`
(under 6 texels across, or 6 or more times longer than wide, at `resolution` 1024, as the turret
baseline counts). It is a proxy for placement, not an aesthetic judgment. Errors: `model-invalid-argument`
with `detail.code` `views`, `minHidden`, `resolution` or `occluders`; `model-precondition` without the channel or with a non-finite position.

Turret low after `unwrapLow` (C-BK58, honest baseline; the BK50 threshold is unchanged): 1688 seams,
904.6 m, 271.8 m visible, `hiddenScore` 0.6995, 59 exposed chains, median island hidden 0.79. The two
thin islands are the mantlet (island 39, 2 faces, hidden 0.867) and the apron (island 46, 34 faces,
hidden 0.957); the hatch recess is not thin. Gate: `seam-visibility.unit.test.ts`. Design note:
`phase2/design-C-BK58-seam-hidden-score.md`.

## Bake verification metrics (tools)

`@forgeax/engine/modeling/tools` (Node only) exports the image metrics. Images are `ColorImage { width, height, rgb }` with sRGB-encoded values in
[0, 1] (`colorImage(width, height, rgba8)` from a readback, `readPng(bytes)` through the
Engine image decoder); `PixelMask` is one byte per pixel.

| Function | Definition | Validation |
|:--|:--|:--|
| `ssim(ref, test, mask?)` | SSIM on luma, Gaussian 11 taps sigma 1.5, K1 0.01, K2 0.03 | identity, symmetry, monotonic in noise |
| `deltaE2000(lab1, lab2)`, `imageDeltaE(ref, test, mask?)`, `srgbToLab` | CIEDE2000, D65 sRGB | all 34 published pairs within 5e-5 |
| `shimmer(frames, mask?)` | mean per-pixel temporal standard deviation of luma over frames rendered at sub-pixel camera offsets (BK-V6 proxy) | 0 on still frames; an aliasing checker rises |
| `heatmapPng(map, width, height, max, mask?)` | an error map as a PNG (Engine PNG encoder), masked pixels gray | decoder round trip |

For silhouettes from ID or alpha passes, use `maskIoU` from `@forgeax/engine/modeling/recipes`.
Compare masks at the same resolution.

## Inspect a bake

`forgeax model bake --source a.pack.ts --base <session> --detail <session> --resolution N`
(`model.bake`) captures both sessions, bakes them with `bakeMaps` (the bake options as
arguments: `maps`, default normal and AO, `samples`, `distance`, `gutter`, `filter`,
`normals`, `detailNormals`, `ao`) and returns a `forgeax.model.bake/2` report with
the sessions and outputs, the job metrics (ray hit ratio, covered, ray hits, nearest,
cache key), per-map channel statistics, and `issues` (`validate({ bake })` on the base and
the bake's own warnings). `--out <dir>` writes `<map>.png` (level 0, project-relative;
paths outside the project are `tool-invalid-args`). `--compare true` adds `model.render`
argument pairs of the high and low sessions over the front, three-quarter, top and grazing
views (`BAKE_COMPARE_VIEWS`). Compare those views under the same lighting.
