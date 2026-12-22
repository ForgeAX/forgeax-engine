# Examples

Each directory pairs a procedural asset with its builders and tests. Start with the
[crate](crate/crate.pack.ts) for an editable prop or [wheel rim](wheel-rim/wheel-rim.pack.ts)
for repeated parts controlled by a parameter. For the API see the [package reference](../README.md).

Examples import the physical packages (`@forgeax/engine-modeling`, `@forgeax/engine-render`, ...) because they
live inside the Engine workspace; a Pack anywhere else imports the same exports through the
`@forgeax/engine/<package>` subpaths (`@forgeax/engine/modeling`, `@forgeax/engine/render`).

| Example | Teaches |
| --- | --- |
| [limit-cage](limit-cage/) | `subdivide`, `transform` with `sel.facing`, `snapToLimit`, `checkpoint` in straight-line code |
| [crease-neck](crease-neck/) | Fractional `crease` sharpness on a rim, `snapToLimit` onto the refined cage |
| [bracket](bracket/) | `extrude`, `fillet`, `bevel`, `sel.createdBy`, `sel.edges.dihedral` and `sel.edges.concave` |
| [feature-bracket](feature-bracket/) | Parametric rebuild with `sel.createdBy` provenance selectors instead of indices, `regen` stability |
| [tunic](tunic/) | `layer`, `shrinkwrap`, `knife` projection, `revolve`, `sel.tag`, `sel.near` on a garment |
| [wheel-uv](wheel-uv/) | `uv.unwrap` (LSCM, ExpMap) with seams, `uv.pack`, `inset`, `sel.inBox` |
| [spec-single-source](spec-single-source/) | One spec module owns lengths and landmarks; two parts and a `derived` drawing read it, `validate({ drawing })` flags a stale part |
| [crate](crate/) | First prop: `inset`, `extrude`, `shell`, `mirror`, `append`, `attributes`, `checkpoint`, `sel.extreme` |
| [pauldron](pauldron/) | `subdivide` with sharp creases, `taper`, lattice dome, `rig.finish` binding parts to a skeleton |
| [joint-boot](joint-boot/) | `MeshJob` cook via `meshJobSources`: voxel union, remesh, `simplify`, `m.attributes(edges, { sharp: true })` clamps |
| [housing](housing/) | `inset` slots, `shell` hollowing, `cutPlane` planes, screw bosses and ribs |
| [panel](panel/) | Boolean `difference`/`union`/`intersect` jobs, `arrayGeometry` hole grids, `split` |
| [sketch-bracket](sketch-bracket/) | `sketch.solve` constraint profile (tangent slot, bore, slanted edge) with `dof`, extruded with `extrudePolygon` |
| [armor-bake](armor-bake/) | `uv.auto` charts plus `bakeMaps` normal, AO and material-id maps from a detail mesh |
| [thin-vent](thin-vent/) | `thinHole` grille as an opacity cutout over one flat quad, `thinHoleCheck` mip coverage, a real dark backing quad |
| [hair-fork](hair-fork/) | `buildPipeNetwork` with per-node and per-edge radii for forking, tapering strands |
| [pipe-weld](pipe-weld/) | `buildPipeNetwork` hard-welded joints with `weld` and `fillet`, mitered bends |
| [desk-lamp](desk-lamp/) | `split` + `fillHoles`, `duplicate`, `disconnect`, `sel.edges.meshBoundary`, `sel.near` |
| [forearm](forearm/) | `arap` pose-fitting with handles, `smooth.implicit` fairing, `bend` comparison session |
| [shaping](shaping/) | `bevel` width list (gradient plate, three-width corner), `applyDraft` about a neutral plane, `nurbs.surface.fair` |
| [pipe-manifold](pipe-manifold/) | `buildPipeNetwork` tee, cross and 5-way nodes joined into one manifold |
| [pipe-bend](pipe-bend/) | `buildPipeNetwork` elbows with bend radius, 3D double bend, section radius checks |
| [body-blockout](body-blockout/) | `intersectThreeView` outline fitting, `attachDrawing`, view-prism intersection, wheel-arch `difference` |
| [patch-network](patch-network/) | `featureLine` curves, `nurbs.fitSurface` patch layout, G2 knee blends, `diagnostics` |
| [blend-corner](blend-corner/) | Blend run-outs and setback corners between patches, `weld`, `diagnostics` |
| [transforming-limb](transforming-limb/) | Multi-part `rig` with `JointSpec`, `PosePath` transformation, `DesignedContact`, `scan` |
| [c4carrier](c4carrier/) | Hard-surface twin turret: `loft` minus inner `loft`, `difference` windows/bores/slots, `bevel`, `cutPanelLine`, `revolve` barrels; 5-joint `rig` and yaw x pitch x recoil `scan` with `clearance` |
| [wheel-rim](wheel-rim/) | `revolve` section, radial `arrayGeometry` of window prisms, `union`, `bevel` of window rims |
| [suspension](suspension/) | `sweep` tubes along polylines, `loft` between sections, helix spring, `arrayGeometry` studs |
| [body-panels](body-panels/) | NURBS `surface` panels with trims, `loft`, `mirror`, `shell`, `proceduralMaterials`, `textRegion` |
| [hood-linkage](hood-linkage/) | Closed four-bar: local pin joints, `rig.solve` loop closure, `sweep`, mobility `scan` |
| [quality-body](quality-body/) | Feature-line network, `loft` panels and rolling-ball blends versus a traced dense patch |
| [orchid-station](orchid-station/orchid.pack.ts) | Greenhouse cabinet and orchids with seven shading models, WGSL petal pigment and brass patina, woven cloth and matched stock controls |

## Complete assemblies and test fixtures

| Path | What it is |
| --- | --- |
| `oracles/` | Test-infrastructure evidence: the analytic oracle table and a fuzz gallery of exact coplanar, touching, tangent and flush-cap survivors rendered on Dawn; not a modeling example |
| `case/` | Shared render and history harness (`record.ts`, `render.ts`) used by the case tests; not a modeling example |
| `scifi-mech/` | Large whole-subject build (C-410): hard-surface kit with low/high levels and bake wear maps |
| `maid-whale/` | Large whole-subject build (C-200): staged body, clothing, hair, details; read one file after a smaller example |
| `mech-gt/` | Large whole-subject build (C-100 car/mech); shared proportions that other examples import |
| `c131/` | Stress case (C-131) collecting known kernel limits: welded pipe joints, a mounting kit with interference pairs, a split and hemmed panel, blends |
| `tg-cases/` | Tileable trim and texture cases (C-401 to C-406: tread plate, nets, rivets, engraving, weave, rope) baked through a shared harness (`lib.mts`); run as scripts, not Pack builds |
| `freeze-kernel-fixtures.ts` | Test fixture generator: regenerates the kernel tests' frozen FXEM inputs from example builds |

## Check an example

From the Engine root, build the package and run the test beside the builder.

```sh
pnpm --filter @forgeax/engine-modeling build
pnpm --filter @forgeax/engine-modeling exec vitest run examples/crate/__tests__/crate.unit.test.ts
```

To locate an edit in a multi-stage character, run the history command from
`packages/modeling`. For example, inspect how the [body](maid-whale/g2-body.pack.ts)
changes between its `trunk` and `arms` checkpoints.

```sh
forgeax model history --source examples/maid-whale/g2-body.pack.ts --json
```

Read `sessions[].steps` for operations and source locations, and
`build.meshOutputs` for the resulting buffers. Use the same source with
`forgeax model render --checkpoint arms` to inspect that intermediate shape.

For rendered steps, use the corresponding `*.case.dawn.test.ts` with the Engine
Dawn test configuration. Set `FORGEAX_CASE_OUT` to a directory outside the checkout
and `FORGEAX_CASE_COMMIT` to the tested revision to collect the frames, source
snapshot and history. [record.ts](case/record.ts) associates journal entries with
the source, and [render.ts](case/render.ts) defines each step in `history.json`.
