# Worked example — Alpine Valley Clouds

The target was a reference-inspired sky with rounded cumulus groups, blue openings, and lower distant banks. The requested layer ran from 1 km to 10 km. The first hardware shot showed smooth pillars with banded edges. Inspection found narrow, isolated layout footprints and height-profile peaks near 0.97. The profile contributed far more shape than the body texture across many columns.

The two historical VC production captures used different presets. Treat the observed
silhouette change as case evidence; compare new texture sets with fixed controls.

## What changed

| Role | Evidence and rework |
| :--- | :--- |
| Layout | The UE pattern's RGB lanes showed textured cloud regions at several scales. The new `1024 x 1024 RGBA16F` pattern used continuous periodic fields and warps, an elongated R band, a broad G cumulus field, and B crests correlated with the stronger G regions. The world tile was 144 km. |
| Mask | The UE mask showed a regional envelope with edge structure. The new `1024 x 1024 RGBA8` mask added weak density inside selected weather regions, using the half-tile shift for this kernel. |
| Profile | Sampled R and G values in `T_Profile_08` were commonly around 0.3 to 0.6. The new `256 x 256 RGBA16F` LUT used rounded asymmetric curves with peaks around 0.67. Low cloud and cumulus used different profile widths. With base 1000 m and thickness 9000 m, the most visible cloud groups could occupy a subset of the shell. |
| Volume | The UE volume slice showed increasing cellular detail across lanes. The new `128 x 128 x 128 RGBA16F` field combined periodic Perlin and inverted Worley at several scales. R warped the coordinates, G provided broad lobes and folds, and B supplied fine variation through the enabled detail variant. |

These values describe the case. Recalibrate the field scales and signal ranges against the next reference and its active density kernel.

## Review outcome

The Cook published a material referencing all four texture GUIDs. The `1280 x 720` production playthrough used Apple Metal WebGPU. It exercised the HUD and captured the reference view, horizon, upward view, and left, right, and rear headings. The new layout gave thicker cloud groups, horizontal low banks, and blue gaps that remained while turning. The review still showed softer near edges and more upper-frame coverage than the art reference. The flat VC test scene provided the background. That historical render used 2.5 times view sampling with blue noise off. The main shot's instantaneous HUD readout was about 8 FPS, which motivates a quality-versus-cost comparison for a production target.
