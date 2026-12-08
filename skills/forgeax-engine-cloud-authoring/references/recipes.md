# Texture recipes

## Inspect the active inputs

Read the active Pack descriptors, texels, and sampled kernel. Use one
compatible comparison set. Verify dimensions, formats, byte order, color
space, mips, sampler, texture coordinates, world scale, and density weights
before comparing. Decode half-floats and packed channels before measuring.
Compare channel previews at the same display gain: inspect the weather
composite and its lanes, the mask at its sampled offset, profile rows at
weak and strong weather, and orthogonal body-volume slices.

Use the observed coordinates and contribution strengths to choose the
bandwidth and signal ranges. The values below are VC starting points,
not a requirement of every sampled shader. See
[VC inputs and density transfer](vc-reference.md#read-the-density-transfer-function)
when working with that program.

## Bake a candidate on hardware

Dispatch build-time compute passes for the three 2D outputs and all slices of the 3D body volume at their declared dimensions. Evaluate noise, warps, masks and profile curves on the GPU, including any intermediate noise grids. The host supplies the seed, dimensions and parameters, submits work, and reads back completed output for serialization, previews and checksums. Reject software adapters and CPU-generated payloads, including textures computed on the host and uploaded for a GPU screenshot.

| Output | Starting recipe | Inspect before the next pass |
| :--- | :--- | :--- |
| `layout-pattern` | Blend periodic Perlin octaves and bend their coordinates with coarse and fine warps (`1, 2, 4, 8` with weights `0.60, 0.25, 0.11, 0.04`). For cumulus, start with broad contiguous families, then add smaller lobes and gaps. For thin-sheet or cirrus skies, use distinct rotated integer orthogonal periodic bases per lane—such as `(1,2)/(-2,1)`, `(1,3)/(-3,1)`, and `(2,3)/(-3,2)`—to mimic upper-level wind shear and eliminate parallel stripe regularity while keeping exact periodicity. Use $C^\infty$ smooth ridges (`1 - sqrt(v^2 * k^2 + eps)`) rather than `1 - abs(v)` (which leaves straight creases overhead). Snap invisible sub-threshold dust (e.g. `<= 0.08..0.10`, strictly zero rendered density) cleanly to `0` so sky gaps are exact `[0, 0, 0, 0]`, and apply coarse macro cluster fields to the outer amplitude envelope rather than adding large offsets inside per-lane signal sums (which can flood a whole compass sector). | RGB composite and individual lanes show varied clusters, clean pure-zero open-sky corridors, and continuity across tile edges. Verify all eight compass sectors at the effective world scale. |
| `layout-mask` | Generate a lower-frequency regional envelope and break up its margin with the weather field. Apply the inverse of the actual sample offset when baking the world envelope. Start with a weak additive contribution (`<= 0.18`) confined strictly inside supported weather spines (`0` wherever `pattern` is empty). | Compare with the weather map after undoing the sample offset. Test at both `maskWeight = 0` and `maskWeight = 1` on hardware to ensure zero ghost haze in clear sky openings. |
| `height-profile` | Bake a smooth asymmetric or rounded hyperbolic signed-height-distance curve (`peak - slope * (sqrt(d^2 + r^2) - r)`) per active lane across height and weather strength. Keep peaks where the body term can sculpt silhouettes (`~0.55–0.67`, not `0.80+`) and keep adjacent height-axis steps gentle (`maxStepH <= 0.0055` for fixed-step 1× thin sheets). **Prevent V-axis cutoff walls:** ramp `peak(p)` smoothly below the visibility threshold (e.g. down to `~0.18`) *before* the neutral wrap-fade `active` drops to zero at `V = 0` and `V = 1`; otherwise strong `body.g` voxels crossing the wrap-fade create sharp vertical contour cuts. | Plot weak, medium, and strong strength rows (`p = 0.03, 0.2, 0.5, 0.8`) and measure `max abs(dH/dh)` per texel. Confirm both `V = 0` and `V = 1` rows are neutral zero and that `peak(p)` already yields zero density before `active` begins tapering. |
| `body-noise` | Build periodic 3D noise by mixing Perlin and inverted Worley bands without heavy multi-pass box-blurring of G. In the VC kernel, use R for crisp horizontal coordinate warp, G for volume structure and hollows, B for `useDetail = true` erosion, and A for fine microcells. For rounded cumulus, use isotropic lobes and hollows in G. For wind-swept thin sheets, stretch G along a curl-bent diagonal basis `(cu + cv, cv - cu)` with slightly lower vertical frequency (`rmsZ < rmsX/Y`) so silhouettes read as feathery strands rather than cotton balls or horizontal slabs. | Inspect XY and XZ slices of R, G, B, and A separately (explicitly mapping `[2, 1, 0, 3]` when decoding `bgra8unorm` `[B, G, R, A]` bytes for RGB previews so R and B are never swapped). Verify gradient RMS on X/Y vs Z, seams, and that `useDetail = true` (B) stays luminous and eroded. |

Estimate a volume feature size in meters by dividing the world tile size by the kernel sampling multiplier and the noise frequency. Use that estimate to set bands before adding finer detail.

### Fast periodic baking and test-size hygiene

- If a GPU bake exceeds its budget, time each pass. For low-frequency fields, test smaller periodic GPU intermediates and measure the readback error against the full-resolution GPU bake before adopting them.
- **Guard small preview/test grids against aliasing**: When unit tests call the 3D generator at small sizes (`size = 12` or `32`), cap spatial frequencies proportionally (`maxBand = size >= 128 ? 32 : Math.max(2, Math.floor(size / 6))`) so small-grid gradient checks remain unaliased while keeping full `128³` output untouched.

When a distant bank reads like a wall, reduce tall weather selectively outside the near region. Use a gradual warped transition and check the horizon from multiple directions. For a specifically requested sun opening, project the sightline through the relevant cloud shell at the reference pose and author a clearing in **world space**. Check its rim and neighboring headings. The mode's material and density stay usable with another camera or sun direction.

## Export and compare

- Keep the seed, parameters, and generation entry point with the recipe. Export one RAW or native texture file and one preview per role outside the source checkout. When decoding `bgra8unorm` (`layout-mask`, `body-noise`) into PNG previews, map `[B, G, R, A]` bytes via `[2, 1, 0, 3]` to logical `[R, G, B, A]`. For a volume, export both XY and XZ mid-slices and label the slice index and channel order. Label which image axes represent height and strength in the profile, and record any preview display gain (e.g. `4×` on weak `layout-mask`).
- Record each role's GUID, byte count, format, dimensions, channel meanings, linear or sRGB encoding, mip policy, and a content digest. Verify the manifest against the exported bytes and the Cook graph / runtime `textureGuids`. Keep authored layout distances in recipe metadata. Record runtime controls separately with the render evidence.
- Inspect a GPU density slice or hardware transmittance frame to locate cutoff walls, creases and profile/body imbalance. Follow the [hardware frame checks](preview-and-triage.md).
