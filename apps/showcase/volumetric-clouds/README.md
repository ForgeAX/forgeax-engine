# Volumetric Clouds Showcase

A self-contained ForgeaX Engine volumetric cloud showcase demonstrating engine-owned `TextureGeneratorAsset` / `GpuTextureAsset` runtime GPU texture generation paired with the 4-texture `VolumetricCloudLayer`, `Atmosphere`, `Skylight`, `Fog`, and `DirectionalLight`.

## Highlighted Engine Capabilities

- **Zero-Offline-Bake `GpuTextureAsset` Pipeline** (`assets/clouds.pack.ts`, `assets/shaders/*.wgsl`): Declares all six procedural cloud textures via `gpuTextureOutputs(...)`—five 2D raster passes (`layout-pattern`, `layout-mask` reading `layout-pattern`, `height-profile`, `layout-cirrus`, `profile-cirrus`) plus one 3D `rgba8unorm` `compute-volume` pass (`body-noise`)—generated directly on the consuming GPU without shipping raw binary blobs.
- **Cooked `cloud-material` & `cloud-material-instance` Variants** (`assets/clouds.pack.ts`, `assets/build.pack.ts`): Uses the canonical 4-texture `sampled` density pipeline with `SampledTextureAsset` (`texture` or `gpu-texture`) bindings, including live sunrise thin-sheet cirrus texture overrides and toggleable 3D micro-detail erosion (`useDetail`).
- **Physical Optics & Lighting** (`assets/engine.pack.ts`, `assets/shared/presets.ts`): Dual-lobe Henyey-Greenstein silver lining (`phaseG` / `phaseG2` / `phaseBlend`), 2-octave multi-scattering, live Secondary Raymarch vs. Beer Shadow Map (`shadowMode: 0 | 1`) switching, atmospheric cloud shadows, distant sky light sampling, blue-noise temporal reconstruction, and continuous wind advection.
- **Interactive Sky & Camera Controls** (`assets/frontend.pack.ts`):
  - `1`–`4`: Sky presets (`Golden Hour Cumulus`, `Alpine Midday Cumulus`, `Sunrise Thin-Sheet Cirrus`, `Storm Break Anvil`)
  - `F1`–`F5`: Camera viewpoints (`Golden Canyon`, `Above Cloud Sea`, `Inside Cloud Deck`, `Zenith Dome`, `Horizon Vista`)
  - Drag + `WASD`/`QE` (`Shift` for boost): Free-fly camera navigation
  - `H`: Toggle HUD visibility (`?hideUi=1` starts with HUD hidden)

## Commands

```bash
# Start interactive dev preview (GPU generates all 6 cloud textures on first frame)
pnpm --filter @forgeax/app-showcase-volumetric-clouds dev

# Typecheck and unit tests
pnpm --filter @forgeax/app-showcase-volumetric-clouds typecheck
pnpm --filter @forgeax/app-showcase-volumetric-clouds test

# Build release bundle and run 60-frame browser smoke
pnpm --filter @forgeax/app-showcase-volumetric-clouds build
pnpm --filter @forgeax/app-showcase-volumetric-clouds smoke:browser
```
