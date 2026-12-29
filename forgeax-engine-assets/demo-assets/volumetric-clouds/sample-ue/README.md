# UE volumetric clouds

Private local comparison package for the exported UE 5.10.0 Volume material.
See [terms and sources](ATTRIBUTION.md), [the bundled Unreal Engine agreement](UE-EULA.txt) and [source hashes](provenance.json).
The parent procedural package is independent.

Add `@forgeax-assets/ue-volumetric-clouds` to the project's asset libraries.
The standard Volume cookers compile `assets/simple-volume.wgsl` with both static
permutations. The package has no project build plugin or runtime network request.

Import `ueCloudRefs`, `ueCloudParameters`, `ueCloudBalanced`, `ueCloudCompressed`
and `ueCloudWeather` from `@forgeax-assets/ue-volumetric-clouds/references`.
This entry does not import the image payloads. All references have a `$asset` GUID.

| Reference | Role |
|---|---|
| material | Master with UE's actual black and default volume inputs |
| balanced / compressed | Two cooked instance references with real pattern, mask, profile and volume |
| noise / noiseCompressed / noiseSource | X0 platform RGBA8 sRGB, optimized linear BC3, optional original RGBA16F |
| pattern / mask / profile / lightning | Authored material texture inputs |
| black / defaultVolume | Master defaults |
| blueNoise / blueNoiseMobile | R8 atlases for the rendering component |

Use `material` on `VolumetricCloudLayer.material` and the chosen instance on
`materialInstance`. The master's 29 adjustable definitions include labels,
slider ranges, dependencies and vector channel labels. A separate fixed
lightning texture expression is bound by the master. The weather array contains
five sets of the thirteen values applied by CloudDemo. The game owns the clock,
interpolation, lighting and layer geometry.

To edit a live instance, read the loaded instance, create a private copy with
`assets.create(cloudMaterialInstanceKind, value)`, then use
`assets.update(handle, { overrides: { ...value.overrides, ...controls } })`.
Load new texture dependencies before selecting them and release acquired handles
at teardown. Preserve the last accepted controls when the update returns an error.

From a built Engine checkout run
`node node_modules/vitest/vitest.mjs run --config forgeax-engine-assets/demo-assets/volumetric-clouds/sample-ue/vitest.config.ts`.

## CloudDemo integration

The optional `./demo/scene`, `./demo/engine` and `./demo/frontend` exports
provide the reference sky, runtime controls and shared HUD. Both the ground
reference and the wall demo use these entries. Each host supplies its own
geometry, camera path, local scene components and build plugin. Its camera
declares TSR and automatic exposure so DevKit can select the required render
plugins from the project. The lightweight `./references` import stays independent
of the sample runtime. The X0–X5 and weather tables are available through
`./demo/presets` and `./demo/time-of-day`.
