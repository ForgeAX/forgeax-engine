---
name: forgeax-engine-cloud-authoring
description: Author and verify ForgeAX volumetric cloud texture sets. Use when matching a sky reference, GPU-baking four cloud textures, or fixing texture-driven cloud shape, coverage, or banding.
---

# ForgeAX cloud texture authoring

[Simplified Chinese](SKILL.zh-CN.md)

## Choose the route

This recipe changes cloud shape and coverage through a texture set. To mount an
existing cloud layer, change lighting, wind or shadows, or use the starter
material, follow [Render Pipeline: Volumetric clouds](../forgeax-engine-render-pipeline/SKILL.md#volumetric-clouds).
If an unmodified set shows the same defect under identical controls, start with
[RHI Debug](../forgeax-engine-rhi-debug/SKILL.md) on a real failing frame.

Before baking, identify the active Engine revision, texture Pack, sampled cloud
program and comparison set. This workflow needs a program with four compatible
texture parameters: layout pattern, regional mask, height profile, and 3D body
noise. The copyable Render example demonstrates layer and instance adoption and
does not declare these four slots. In a standalone game, use a compatible
project-owned Pack and sampled program; report any missing input. For the
pinned VC source path, see VC inputs and bindings.
A user image sets the
visual target; a compatible texture set and the live kernel calibrate the bake.

## Author and verify

1. Record the reference view, cloud family, amount of open sky, and layer base
   and top in meters. Inspect the actual channel order, sampling coordinates,
   world tile scale, and relative strength of the profile, mask and body terms.
   Read Texture recipes before designing the inputs.
2. Author the weather layout and mask, fit the smooth height profiles to the
   weather strengths, then tune the unblurred body volume against the
   silhouettes. Build every production texel and voxel on a hardware GPU from a
   fixed seed. If no hardware adapter is available, report the bake as blocked.
   Export correctly decoded channel previews, including XY and XZ mid-slices.
3. Cook the four outputs under stable GUIDs. Bind them through the sampled base
   material's supported override route; use a cooked `cloud-material-instance`
   for texture-only switching. Keep the base program, runtime scale, runtime
   density controls and selected preset unchanged. Read the
   [asset entry](../forgeax-engine-assets/SKILL.md#volumetric-cloud-assets) for
   source and Cook ownership.
4. Follow Cook and rendering checks to match
   GPU readback hashes to Cook texels, confirm actual slot adoption, and inspect
   completed hardware frames. Compare the reference heading, horizon, a nearby
   upward view and other requested headings. Exercise both detail variants and
   a clear-sky mask check when the program exposes those controls. For VC
   texture banding, use the fixed-step comparison.
   Keep the camera, clock, wind, sun, exposure, sample budget and material
   controls fixed across candidates; keep visual tuning separate from
   requested lighting or sampling changes. Repeat the rendered comparison
   after every final texture or test adjustment.
5. Deliver the four files, their role and format metadata, seed and recipe,
   adapter and readback hashes, preview settings, channel images, and actual
   hardware screenshots. Report the tested build and views, visible differences,
   and measured sampling cost if relevant. For a preview URL, verify a fresh
   session reaches a frame and can switch sets on that exact URL. If the user
   asks for an asset and screenshot review first, hand off the rendered
   candidate at that point.

Use Alpine Valley to calibrate rounded
cumulus volume and Sunrise Thin-Sheet
for thin clouds with wispy edges at fixed sampling. Their numerical settings
are calibration evidence for their own program and build.
