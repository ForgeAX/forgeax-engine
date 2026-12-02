# Cook and rendering checks

## Follow the project through Cook and runtime

1. Record the bake adapter and backend, and verify hardware execution. For each of the four slots, compare SHA-256 of the GPU readback with the corresponding uncompressed Cook texel payload in the same channel order, with transfer-row padding removed. From the owning project root, confirm the texture Pack produces the four expected GUIDs. Inspect Cook receipts and compare the published descriptors with the generated assets. Read the base material interface at Cook time. For the exact VC overrides and HUD route, see [VC bindings](vc-reference.md#bind-a-vc-texture-set).
2. For a frozen build, run `forgeax project build` and `forgeax project play <script> --release --backend hardware --require-ui` using the already available local CLI. Discover the installed flags through `forgeax help <path> --json`; see the [CLI quick contract](../../forgeax-engine-cli/SKILL.md#quick-contract). Use `--dist` for a named output directory. For live tuning, check the owner with `forgeax dev status` and `forgeax dev verify --require-ui` when available. Record the actual preview adapter alongside the revision, Engine binding and build identity. Require a completed frame on hardware.
3. Apply a few distinctive controls manually, then switch sets through the game's normal selection path. Check each of the four texture GUIDs, shared material and kernel identity, program variant, numeric and static settings, preset identity, and camera. Freeze the clock while comparing its full snapshot. Wait for a completed frame after the binding change in the active device generation. Match `completedAdoption` to the request revision when the layer reports it. Capture the selection UI when present and clean frames for review. If the program exposes these controls, exercise both `useDetail` variants and a `maskWeight = 1` clear-sky pass. Switch back and repeat the preservation check.

## Inspect the images

Keep the live view-ray blue noise and sample budget when switching assets. For VC stripe repairs, apply the [fixed-step texture comparison](fixed-step-textures.md) on every capture. Freeze pose, lens, resolution, sun, exposure, and history settle time for each comparison. Read the actual PNGs at full size around cloud edges and shaded interiors.

| View | Look for |
| :--- | :--- |
| Reference heading | Cloud proportions, spacing, blue openings, light direction, and visible depth |
| Horizon | Low horizontal banks, gaps between distant groups, and repeated or vertically stacked silhouettes |
| Nearby upward view | Rounded lobes, local erosion, edge quality, and optical thickness |
| Other headings | Coherent weather distribution as the camera turns. Check left, right, and rear for an explorable sky, or the directions requested by the user. |

## Route findings

The numerical tuning examples below apply to the VC reference program. Read
the bound program before applying those values elsewhere.

| Observation | Isolate and act |
| :--- | :--- |
| Thin smooth pillars or identical silhouettes | Compare weather footprint widths and the active profile term against body variation. Broaden and vary the weather field, soften its profile range, and restore multiple scales in G before tuning optics. |
| Dense fog in a sky gap | Inspect all active pattern lanes and the mask at its actual sample offset. Test the mask contribution at zero and at the authored weight. |
| Featureless cloud edges after selecting the mode | Check whether `body.g` was over-blurred, verify `body.r` warp strength and deck height (`heightScale = 0.05 + h * 0.95` amplifies R-warp at higher altitudes), check effective world wavelengths, and verify whether the `useDetail` (B) variant was adopted. Inspect a close silhouette after the renderer settles. |
| Sharp vertical cutoff wall or straight overhead crease | Inspect a GPU transmittance frame and an orthogonal volume slice. A vertical contour wall usually means `height-profile`'s `peak(p)` stayed above the density zero-crossing down to the `V = 0` wrap-fade `active` ramp—taper `peak(p)` smoothly below visibility (`~0.18`) before `active` decays. A straight overhead crease usually means a $C^0$ `1 - abs(x)` ridge kink—replace with $C^\infty$ `smoothRidge`. |
| One compass sector floods with clouds or fails sector-balance checks | Check per-channel occupancy across all eight sectors at true runtime `layoutScaleMeters`. If a coarse low-frequency cluster/climate field is added inside a lane's signal threshold sum (`+ w * cluster`), troughs lift above the threshold across an entire sector; move macro cluster terms to the outer amplitude envelope instead, and re-verify rendered reference-view coverage after any adjustment. |
| Bands, mosaic, or grain also appear in an unchanged mode | Run a controlled comparison with identical camera, lighting, resolution, and sample budget. Check the loaded Engine build and GPU resource adoption. Read transmittance and normal-color frames at the locked budget. Attribute a shared residual to rendering only after checking the reference sets and resource adoption. Start with [RHI Debug](../../forgeax-engine-rhi-debug/SKILL.md) for a shared or unexplained failure. |
| Pack build expires | Inspect the nested diagnostic for the exact source and phase. First cut recipe cost with bandwidth-matched periodic resampling (`64³ → 128³` trilinear lookup for low-frequency 3D Worley bands and `512² → 1024²` bilinear resampling for 2D weather maps), which typically reduces cold cook times 6–8× with `< 0.5 LSB` difference. Only use a bounded CLI timeout override (e.g. `FORGEAX_SCRIPTABLE_PACK_BUILD_TIMEOUT_MS`) when the optimized recipe still needs extra cold-generation budget. |
| Missing terminal worklist product after moving a checkout or reusing its cache | Check the named source subject and cache provenance. Retry with a fresh workspace build cache or the checkout where the inputs and artifacts were produced. Use the supported `FORGEAX_BUILD_CACHE_DIR` override if available. Verify source-library and Engine bindings before retrying. |
| Built Engine differs from source | Rebuild through the owning checkout's workflow, restart or reload the preview, and verify the loaded revision before retrying the visual comparison. |

If the user explicitly requests lighting or quality changes, apply and compare them through their own controls. Keep the binding switch texture-only. Report measured GPU cost with its workload and the cost of any preview-only settings. A HUD FPS value is a snapshot of that run.

## Hand off a preview URL

Serve the tested distribution with `forgeax project preview` when a URL is requested. Open the exact reported URL in a fresh browser session. Verify it reaches a rendered frame and that the user can switch to the authored texture set. Share the tested revision and identify the URL as a frozen build or a live checkout.
