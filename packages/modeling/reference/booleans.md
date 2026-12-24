# Booleans and repair

Part of the [`@forgeax/engine/modeling` reference](../README.md).

## Booleans and repair (compute jobs)

Call `m.boolean(kind, operand, options)` with `'union'`, `'difference'`,
`'intersection'` or `'split'`. In the [panel example](../examples/panel/panel.ts),
`m.boolean('difference', drills, { label: 'drill' })` cuts the holes and
`m.boolean('split', cover, { label: 'cover' })` keeps both closed pieces.
`m.split(edges)` instead separates faces along selected edges.

The operand can be another model, an FXEM snapshot or a selection of closed
components in `m`. In the last case the remaining components are the target.
Both inputs must be closed and face outwards. If a cut fails this precondition,
check the boundaries and winding before using `fillHoles` or `orient`.
The default path runs on the live Rust mesh. `compute: 'native'` requires an
injected backend and returns `model-capability-unavailable` when it is missing.

- `details: 'weld' | 'float' | 'omit'` (union and difference, a session or FXEM operand only)
  acts when every face of the operand is `detail` (`m.attributes(faces, { role: 'detail' })`) and the target is not:
  `float` (union) adds it as separate shells flagged floating, `omit` leaves it out (the
  report counts `omitted` faces), and a difference treats `float` as `weld`. Floating shells
  are carried untouched by later booleans (a union also brings the operand's), so a host
  that holds only floating shells fails `union` and `difference` with `model-precondition`
  and a hint naming them; `m.attributes(sel.all(), { float: false })` unfloats. Without a detail operand
  or floating faces, every `details` value equals the plain boolean.
- Provenance maps every result face to its source face: material, origin, tags and
  flags come from it, corner values by barycentric position in its source triangle,
  and target edge intent along source edges is kept. The cut curve is sharp where the
  faces fold. With `label`, only the faces the boolean brings in take it: operand faces
  get role `cutB`, and every face of the `split` piece role `piece` (the piece is a new
  part). Target faces, cut or not, keep their own label and role, as with `loopCut` and
  `cutPlane`; there is no target role (the target faces a cut touches are
  `sel.createdBy(label, 'cutB').grow(1).minus(sel.createdBy(label, 'cutB'))`). `tag` and `material` apply to the operand faces
  (and the piece). Operand faces without values in a target channel are reported.
- The front end regroups same-source faces with `cleanup.planar`; a region with holes
  is first cut by straight lines through its holes, since n-gons hold none.
- Then it collapses slivers (`metrics.slivers`): a face narrower than `slivers` (default
  1/1000 of the operands' bounding diagonal) and than a tenth of its source face is a
  remainder the cut left beside a feature of the other operand; faces a few tolerances
  wide always are. Its short edges collapse in turn, each merged vertex at the
  least-squares meet of its other faces' planes; the sliver goes only if every one of
  those faces stays within the tolerance of its plane, keeps its orientation and a simple
  outline, and the mesh stays manifold, and no vertex moves more than twice the width
  limit. Whole tool faces (a small drill's facets) and untouched target faces are their
  own source, so they never count. `slivers: 0` keeps every remainder but degenerate ones.
- Postconditions (any backend): closed manifold, every face inside its source face,
  volume within the operation's bounds. Otherwise the result is `partial` with `detail.locations`; the default
  `onPartial: 'error'` fails with `model-partial`; `'accept'` keeps it with a warning
  only when it is still a closed manifold within the volume bounds and just some faces
  lost their source face. An open, non-manifold or out-of-bounds result always fails.
  A difference that removes nothing, an empty intersection or split piece is
  `model-op-no-effect`.
- Locality: no result vertex lies outside the target's bounding box (the union of both boxes
  for `union`), widened by ten tolerances. A backend that returns displaced geometry fails with
  `model-internal` and `detail.guard: 'locality'`, and the session rolls back. For grid-snapped
  operands the volume identities `V(A+B) + V(A*B) = V(A) + V(B)` and `V(A-B) = V(A) - V(A*B)`
  hold to about 1e-7 of the larger operand where a curved cut is welded.
- Inspect the operation diagnostic for backend identity, cache key and work.
  If the job exceeds `budget.work` it stops with `model-work-budget`.

## Repair and repeated cuts

- `cleanup.planar(faces?)` merges coplanar adjacent faces with identical attributes
  into hole-free n-gons and drops collinear vertices; edges with intent and corner
  discontinuities stay. `resolveTJunctions({ distance? })` inserts boundary vertices
  lying on other boundary edges. `weldEdgeSequence(edges, { maxDistance? })` stitches
  two facing boundary sequences, matching vertices by arc length.
- `cleanup.slivers(faces?, { width })` removes faces narrower than `width` (their
  height over the longest edge), locally: short edges collapse where every neighbour
  stays planar, oriented, simple and manifold, and needles (every vertex within the width
  of the long edge's line) are deleted while their apexes join the face across that edge
  (on an open boundary, the boundary moves in by at most the width). No other face is
  retriangulated; a needle joins only a neighbour whose plane holds its apex (on an open
  boundary an off-plane needle is deleted instead), and slivers
  that cannot go are listed in a warning (`quiet: true` makes finding none an `info`
  instead of `model-op-no-effect`, for conditional passes). `surface` applies the
  same removal to its own faces at a quarter of `snap`, so a trim passing a grid node
  leaves no needle for `shell` to trip on. The width test is purely geometric: dense pole
  fans and narrow but intended strips (a lip or flange no wider than `width` on an open
  boundary) qualify too, so pass the faces to clean rather than the whole part.
- To make a single low mesh for baking, combine overlapping solids with
  [`buildLowpoly`](voxels-remesh.md). Check for remaining crossings with
  `m.validate({ shells: {} })`.
- For disjoint holes, collect the cutters in a model with `tools.append(cutter)`
  and call `m.boolean('difference', tools)` once. This avoids rewriting the target
  for each hole. Merge overlapping cutters with `'union'` first. Batching can
  change face ordering, so use labels for subsequent selections.
- A poisoned session or its snapshot is a failing operand: `append`, `arrayGeometry`, the
  booleans, `shrinkwrap` and `bakeMaps` report `model-precondition` with `detail.cause`
  (the operand's failure code) instead of adding its partial geometry. A session operand also
  carries `detail.origin`: the first failure (code, expectation, `site` and selector), followed
  through operands of operands.

[Boolean test cases](../src/__tests__/boolean-cases.ts) cover coplanar cuts,
tilted tools and repeated spoke windows. Reproduce a failure with the part
parameters and the operation diagnostic.
