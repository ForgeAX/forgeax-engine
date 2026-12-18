---
name: forgeax-engine-cloud-authoring
description: Author and verify ForgeAX volumetric cloud texture sets. Use when matching a sky reference, GPU-baking four cloud textures, or fixing texture-driven cloud shape, coverage, or banding.
---

# ForgeAX cloud texture authoring

[Simplified Chinese](SKILL.zh-CN.md)

## Choose the route

For ready-to-use volumetric clouds without authoring textures or custom WGSL, use the built-in `EngineContent.clouds` material (`M_SimpleVolumetricCloud` equivalent) and presets (`cumulus`, `stratocumulus`, `overcast`, `wispy`) documented in [Render Pipeline: Volumetric clouds](../forgeax-engine-render-pipeline/SKILL.md#volumetric-clouds).

Use this guide when matching a sky reference through a custom four-texture sampled cloud set. If an unmodified set shows the same rendering defect under identical controls, inspect a real frame with [RHI Debug](../forgeax-engine-rhi-debug/SKILL.md).

A sampled cloud program consumes four texture slots: layout pattern, regional mask,
height profile, and 3D body noise. For slot wiring details, see
[VC inputs and bindings](references/vc-reference.md).

## Author and verify

1. Match channel order, sampling coordinates, world tile scale, and relative strength of
   the profile, mask and body terms to the target cloud program; see
   [Texture recipes](references/recipes.md).
2. Author the weather layout and mask, fit smooth height profiles to the weather
   strengths, then tune the 3D body noise against the target silhouettes using a fixed
   seed (hardware GPU bake recommended for production texels/voxels).
3. Cook the four outputs under stable GUIDs and bind them via the base material's
   override route or a cooked `cloud-material-instance`. See
   [Volumetric cloud assets](../forgeax-engine-assets/SKILL.md#volumetric-cloud-assets).
4. Compare rendered frames under fixed camera, wind, sun, exposure and sample settings;
   see [Cook and rendering checks](references/preview-and-triage.md) and
   [Fixed-step comparison](references/fixed-step-textures.md) for diagnosing banding.

Calibration examples: [Alpine Valley](references/alpine-valley-case.md) (rounded cumulus
volume) and [Sunrise Thin-Sheet](references/sunrise-thin-sheet-case.md) (thin wispy clouds).
