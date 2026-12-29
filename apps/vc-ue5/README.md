# VC UE5 lake and glass tower

This project renders the same UE 5.10 CloudDemo sky as the VCUE Demo wall
scene. This project owns the 26-entity ground scene, including the mountain
range, 18 m deep Single Layer Water lake, glass tower and monolith,
tapered spire, beacon, local lights, and the reference eye and camera route.
The terrain and authored views come from apps/vc-ue5 at 3737c0104f.
The lake body owns wave attenuation depth. Maximum wave height is set on
the wave set. The game cooks a closed 128-point lake spline and a continuous
height mesh from one shoreline function. The opaque lake bed supplies the
WaterInfo pass with its true depth. Smooth terrain normals, submerged rocks
and conifer stands are generated at pack time. The water uses the built-in
water addon, physical absorption, scattering and refraction. The main camera
captures the reflected landscape across the lake plane at half resolution.
The sky capture provides the environment contribution. Use 倒影 for the
shallow shelf and cloud reflections or 水面 for the lower lake view.

## Shared sky

Initialize the pinned private asset checkout at `forgeax-engine-assets`.
The sole cloud library is `@forgeax-assets/ue-volumetric-clouds` in
`demo-assets/volumetric-clouds/sample-ue`. Its Volume material, textures,
instances, atmospheric lighting, weather interpolation, render profiles,
and controller are shared. The editor is local to this project. The package's license and
attribution apply to the imported UE content. Keep cooked outputs private.

The local Scene declares its component schema and camera modes explicitly.
DevKit uses these declarations to include atmosphere, auto exposure,
temporal reconstruction and the optional screen effects in the build.
Keep the X2 noon browser check when moving code across package boundaries.

## Procedural scene assets

The floor shader evaluates a one-metre checker and 18 mm joints in local
coordinates. It integrates the pattern over the pixel footprint to reduce
aliasing at grazing angles. The four strips around the lake share a single
UV origin. No grid image, external game checkout or import step is required.

The wall, towers and terrain are generated from geometry at pack time.
The lake uses the engine's procedural water textures and the live sky.
Cloud thumbnails are derived only from the private cloud package described
above. Removing the former floor texture does not change that license.

## Run

From this directory after building the engine and installing dependencies:

```sh
pnpm typecheck
pnpm test
pnpm check
pnpm build
pnpm dev --backend hardware --headless false
```

Click the canvas to look around, press Escape to release the pointer, or
right-drag. Use WASD to move, Q/E to descend or ascend, Shift to accelerate
and the wheel to change speed. F toggles the 22-second wall orbit. R restores the
original wall camera. The camera buttons below the parameter summary select the following views.

| Button | View |
| --- | --- |
| 墙体 | Original TSY wall framing |
| 倒影 | Low angle above the lake facing the reflected sky |
| 全景 | Lake, glass, spire and distant peaks in one frame |
| 远景 | Original ground eye facing the peaks |
| 风暴 | Storm inspection angle |
| 水面 / 水下 | Lake surface and submerged view |
| 玻璃 | Translucent tower behind a second glass panel |
| 夜景 | Beacon lighting angle |
| 尖塔 | Foreground silhouette and sky |
| 俯瞰 | Overview from 3,200 m |

Changing a view keeps the selected weather and time. Pair 夜景 with 深夜
for night lighting, or 风暴 with 黄昏 for dense clouds.

The initial view is X2 at noon with 67% TSR. Use 0–5 for quality, the time
slider or brackets for solar time, L for shape lock and H for the HUD.
X0 uses the balanced input. X1–X4 use the compressed input of the same
master. X5 disables clouds. G and U toggle timing readouts.

## Performance preview and UE Details

After building, run `pnpm preview:performance` in the engine workspace for a
1920x1080 hardware preview. An optional explicit viewport is supported,
for example `pnpm preview:performance 1440x810`. The HUD reports the actual
output size. The preview uses the workspace Playwright installation and
the local ForgeAX preview server. Set FORGEAX_BROWSER_CHANNEL to choose a
locally installed Chrome channel. Close the window to stop this preview.

Only that private browser runs with its presentation limit and GPU vsync
disabled. This can increase power use. The normal dev command remains
available. The browser measures actual GPU intervals with the same engine
summary as CloudDemo. Cloud P50 and P95 describe the most recent 120 valid
HUD observations, sampled about ten times per second. Passes can overlap
on Metal, including water rendering during the cloud resolve interval.
The lake uses eight subdivisions per 8 m tile at the highest detail level.

The right panel follows the vcue-demo component and material layout. Edit
a value to pin it, or reset it to follow the tier and time. Distances use
kilometres. Search accepts UE names and Chinese labels. Texture swatches
show the source data. The compressed and uncompressed variants preview
the same noise source. The selected texture GUID controls the actual draw.

See [validation](docs/feedback.md) for the hardware and release checks.
