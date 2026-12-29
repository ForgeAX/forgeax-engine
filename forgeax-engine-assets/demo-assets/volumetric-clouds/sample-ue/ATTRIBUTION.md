# Material and texture provenance

Copyright Epic Games, Inc. All Rights Reserved.

## Scope and terms

The UE-derived material, parameter descriptions, textures, converted texture
data and UE asset metadata are Licensed Technology. Recipients may use that
source material only under the [Unreal Engine agreement](UE-EULA.txt)
provided with the UE revision below, subject to any applicable separate
agreement with Epic. The bundled copy is the unmodified LICENSE.txt from
that checkout. These inputs are outside the parent Apache-2.0 grant.

The five weather presets in `assets/weather.ts` are project data from the
CloudDemo controller. The importer reads 13 scalar and vector settings per
keyframe from `InitTimeKeyframes` and `ApplyCloudShapeToMaterials`. They are
distinct from Epic's texture inputs. Reuse of CloudDemo contributions depends
on the rights held by the project owner. This inventory does not grant
third-party rights to CloudDemo or the Epic inputs.

Independent ForgeAX packaging and conversion tools retain the parent
repository's Apache-2.0 license.

## Sources

- UE 5.10.0 source checkout `f7327bf1a015f4a6a4b50515db1919157e89949d`.
- CloudDemo checkout `6081ecfcf4ea0397e24cf60af169fb955977c7d3` with the local
  time-of-day controller edits preserved. Export taken 2026-12-26 at 11:15:15 UTC.
- `provenance.json` records the complete exported material digest and original
  asset digests. For every image it also records the original source digest,
  the digest over concatenated platform mip levels and the Pack bytes digest.
  No .uasset or historical KTX2 payload is used at runtime.

## Reproduction

From this package, with access to the licensed export, run

```sh
python3 scripts/import-ue.py "$EXPORT_DIRECTORY" "$UE_CHECKOUT" "$CLOUD_DEMO"
```

The input directory contains material.json and the ten source and platform
mip sets. Keep those original files private. Review the shader against changes
to that graph before accepting a new export. The script extracts the master
interface, both instance overrides and the controller's weather keys. It reads
the engine and game asset files for provenance only. The shader is maintained
by hand, with expression references in its comments.

## Storage

Pattern uses the 256² RGBA16F Blur1 platform chain (9 levels) derived by UE
from 1024² RGBA32F. Mask uses 1024² RGBA8 (11 levels), profile 256² RGBA16F
(9 levels). BGRA8 is byte-swizzled to RGBA8. The 128³ Balanced and Comp
volumes share one original RGBA16F source. UE's uncompressed X0 platform
volume is stored as RGBA8-sRGB and its optimized companion as linear BC3.
Both have one mip. Devices lacking sliced BC3 decode the same blocks to
linear RGBA8 before sampling. The separately accessible original volume
keeps each half-float bit unchanged.

Lightning's 64³ R8-sRGB chain (7 levels) uses identical code values in RGB
of RGBA8-sRGB for WebGPU. This preserves the transfer before interpolation.
The 128×8192 and 128×1025 scalar blue-noise atlases keep all rows. The
renderer derives complete square frames by integer division. The master
also retains the 1² black and 4³ default textures.

The material uses the shared World Wrap sampler and explicit levels. Level 0
is used except for the blurred lightning sample, whose LOD comes from
Storm_LightningClouds.A. See TextureSampleFunctions.ush, MaterialTemplate.ush,
VolumetricCloudMaterialPixelCommon.ush and VolumetricCloud.usf. The advanced
output preserves all four conservative-density channels. The eligible SM5
path uses the Default/Deferred switch outputs. MobileShadingRenderer.cpp
excludes volumetric clouds from the mobile shading path.
