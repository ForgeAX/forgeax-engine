# VC texture inputs and bindings

## Inspect the source and the renderer

Resolve these two technical references directly from `forgeax-engine-assets/demo-assets/volumetric-clouds/` in the local source checkout. Use the asset revision pinned by the active Engine checkout and read its shader source. In VC, report either missing shared input rather than substituting an application copy, installed dependency, or synthetic UE reference. A standalone game uses its own compatible Pack and reference; it need not have the VC library.

| Reference | Files under the shared library | What to inspect |
| :--- | :--- | :--- |
| Converted UE | `sample-ue/assets/texture-definitions.ts` and its `textures/` directory | `T_CloudPattern.raw`, `T_CloudMask.raw`, `T_Profile_08.raw`, `VT_PerlinWorley_Balanced.raw` |
| Generated Clouds | `assets/clouds.pack.ts`, `assets/reference-textures.ts`, `assets/texture-noise.ts` | Slot bindings, reference noise functions and channel ranges. Use this source as a recipe when implementing GPU kernels. |

Read the Pack descriptors and texel data. Decode packed byte order and half-floats before making channel previews or computing percentiles. Use the same display range when comparing signal strengths. Inspect the UE layout composite, individual mask lanes, weak and strong rows of its profile, and a representative volume slice. Compare them with the Generated Clouds source. Use the observations to choose field bandwidth, signal range, and which lanes carry distinct weather types.

> [!NOTE]
> Texture roles are stable across VC modes. Formats are versioned by the producer. A converted UE body volume can be `RGBA16F` while an authored mode uses `BGRA8`. Verify dimension, format, channel order, color space, mip count, and sampler in the actual Pack and kernel.

## Read the density transfer function

These are reference values for the documented VC sampled program. Confirm the bound program before using them.

The VC reference kernel maps horizontal world coordinates to $(-Z, X)$ and divides by `layoutScaleMeters`. It samples the pattern there, the mask half a tile away on each axis, and the volume at separately scaled and warped coordinates. The shared scale changes the world size of both weather features and volume noise. Match recipe frequencies to the current scale. Keep that runtime scale fixed when swapping sets. The reference profile uses $U=h=(a-b)/t$ and $V=P_c$, where $a$ is altitude, $b$ is the layer base, $t$ is thickness, and $P_c$ is the pattern value in the matching lane. Derive thickness as top minus base.

For the reference program at full layout and profile weights, read the density before extinction and distance fade as

$$
\rho = \max\left(0,\ m + \max(P_R,P_G,P_B)\left[\max_c H_c(h,P_c)-0.5+d\right]\right).
$$

Here $m$ is the weighted additive mask term and $d$ is the body term. In the checked kernel $d$ starts at $0.8[(G-0.5)w_\mathrm{body}+b_\mathrm{coverage}]$ (so at default $b_\mathrm{coverage} = -0.2$, $d = 0.8(G - 0.7)$). `body.r` (sampled at high frequency, e.g. `(60, 60, 75)`) warps the `body.g` lookup (`(4.167, 4.444, 9.091)`) by `distortion = (body.r - 0.8) * 0.08 * erosionWeight`, scaled laterally by `heightScale = 0.05 + h * 0.95`. **When `useDetail = false`, this height-scaled `body.r` warp is the primary high-frequency wispy edge-erosion engine**: placing thin sheets too low ($h \approx 0.15$) suppresses lateral warp to ~`0.19×`, whereas placing mid-high/high sheets at $h = 0.25..0.58$ unlocks `0.30..0.60×` lateral shredding without increasing vertical stepping. The static `useDetail` variant samples `body.b` (`(30, 40, 25)`) and mixes its contribution according to `erosionWeight`. `body.a` can carry micro-cellular data. Read the live variant for weights, gates, and alternate kernel behavior. A profile peak close to `1` leaves a vertical term around `0.5` and overpowers $d$; verify both terms on representative points before committing the profile range.

## Bind a VC texture set

- Keep the current sampled base program, selected preset and density controls.
  In the cooked instance, set only `layoutPattern`, `layoutMask`,
  `heightProfile`, and `bodyNoise` in `overrides`. Use the HUD Cloud Assets
  selector for texture sets and keep render type separate.
- Verify the effective `layoutScaleMeters` from the finished frame; for the
  thin-sheet case it was 256 km, even though older recipe metadata said 80 km.
  Record authored tile distance as recipe metadata.
- In this kernel, clear each active pattern lane and the corresponding
  half-tile-offset mask region for a sky opening. Inspect the active
  height-profile gate for additive mask density. Check the opening at
  `maskWeight = 1` and render both `useDetail` variants.
- Use [fixed-step comparisons](fixed-step-textures.md) for VC texture banding
  and [Cook and rendering checks](preview-and-triage.md) for adoption evidence.
