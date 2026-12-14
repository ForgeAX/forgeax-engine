# Astral Clocktower — ForgeAX Engine 3D Scene Demo

A dark-gothic cathedral Boss-arena showcase built on **ForgeAX Engine** (WebGPU / TypeScript ESM), featuring a broken 12-petal stained-glass rose window, rotating 3D mechanical clockwork casting live dynamic `SpotShadow` sweeps, GPU-baked **RGB LightFunction Atlas** stained-glass projection across stone floors/altar steps/columns, and a 2 cm shallow water sheet (`single-layer-medium` v2) with live mipped **PlanarReflection** and organic condensation ripples.

---

## Run from the Engine checkout

Ported from Astral Clocktower source commit `93206f9`. Use the toolchain versions in the Engine checkout. From the repository root:

```sh
git submodule update --init
pnpm install --frozen-lockfile
pnpm build:engine
pnpm --filter @forgeax/app-tower dev
```

> [!TIP]
> If the Engine could not fetch WASM during install, prepare the pinned [renderer](../../packages/render-wasm/README.md), [UI](../../packages/ui-blitz/README.md), [texture codec](../../packages/codec/README.md), and [FBX codec](../../packages/fbx/README.md) using their Engine build instructions before running `pnpm build:engine`.

Follow the URL printed by ForgeAX in a browser with WebGPU. Use `?mode=play` to start as the hunter, or press <kbd>Tab</kbd> to switch between the viewer and play mode.

## Build and deploy

| Command from the repository root | Output |
| :-- | :-- |
| `pnpm --filter @forgeax/app-tower build` | Verified browser files in `apps/tower/dist/`. |
| `pnpm --filter @forgeax/app-tower preview` | Local HTTP preview of those files. |
| `pnpm --filter @forgeax/app-tower package` | A Web ZIP for static hosting. |

Deploy the contents of `dist/` to a static HTTPS host. For a site under a path such as `/tower/`, build with `pnpm --filter @forgeax/app-tower build --base /tower/`. On a local machine use the preview command instead of opening the HTML from disk. The browser can use the ordinary static hosting path; it does not require cross-origin isolation to start. Configure COOP and COEP as described in the [DevKit documentation](../../packages/devkit/README.md) if you want the same worker placement as the isolated preview.

> [!NOTE]
> The scene and [player sources](assets/player) form one app. ForgeAX cooks the animation takes directly from the player source during asset preparation. See the [player sources and authoring commands](docs/player.md).

## Verify

```sh
pnpm --filter @forgeax/app-tower check
pnpm --filter @forgeax/app-tower typecheck
pnpm --filter @forgeax/app-tower test
pnpm --filter @forgeax/app-tower play:release --headers none --backend hardware --headless true --json
```

---

## Interactive Controls & URL Parameters

### Keyboard & Mouse Shortcuts

| Input | Action |
|:--|:--|
| `1` – `8` | Switch between the 8 canonical verification cameras (auto-syncs roof/east-wall cutaway for `02` & `04`) |
| `R` | Reset the active camera preset and canonical cutaway state |
| `Space` | Play / pause deterministic 3D clockwork rotation (`05` hands, inner ring, and 4 meshed gears) |
| `H` | Toggle the collapsible Chinese Lookdev Inspector drawer (`调参 [H]` top-right pill) |
| `W` `A` `S` `D` / `Q` `E` | Free-fly camera movement (hold `Shift` to sprint) |
| Left-drag / Right-drag / Scroll | Orbit around target / rotate look direction / dolly zoom |

### Lookdev Inspector (`调参 [H]`), Floor Separation & Post-Processing Stack

- **Floor Illumination vs Puddle Reflection Separation**: Underlying weathered stone floor (`stone-floor.wgsl`, roughness `0.60–0.88`) catches crisp diffuse RGB LightFunction projections and clockwork shadows, cleanly separated from organic shallow puddles (`water-ripple.wgsl`, `puddleCoverage: 0.45`, mirror `roughness: 0.040–0.068`). Includes 3 one-click floor presets (`纯干石照射` / `干湿混合` / `大面积积水`).
- **Native Dark-Gothic Post-Processing Stack (`post-process.pack.ts`)**: `Camera` ACES Filmic (live switchable to `AgX` / `UE电影` / `中性`), `7400 K` white balance, deterministic `32×32×32` `rgba8unorm` 3D `ColorLUT` (`0.45`), high-threshold `Bloom` (`threshold: 1.05`, zero shadow grey washout), `AmbientOcclusion`, `LensEffects` (vignette, grain, chromatic aberration), and toggleable `DepthOfField`.
- **Chinese Collapsible Panel (`hud.ui.html`)**: 5 collapsible sections covering floor separation, lighting/LightFunction, post-processing, focal materials, and atmosphere/clockwork, plus local A/B comparison slots (`存槽 A/B` / `读槽 A/B`), `复制参数 JSON`, and `全部重置`.

### URL Query Parameters

| Parameter | Default | Description |
|:--|:--|:--|
| `view` | `master` | Camera preset (`master`, `overhead`, `player`, `cutaway`, `glass-closeup`, `rgb-projection`, `clockwork-shadow`, `water-reflection`, or `1`–`8`) |
| `lf` | `on` | Toggle LightFunction Atlas modulation (`on` / `off`) |
| `lfPip` | `off` | Show live 2-slot LightFunction Atlas PiP preview in top-right (`on` / `off`) |
| `lfSat` | `0.72` | Linear stained-glass saturation multiplier (`0.0`–`1.5`; `1.0` for vivid test check) |
| `clock` | `play` | Clockwork animation mode (`play` / `pause`) |
| `clockTime` | `0` | Deterministic clockwork timestamp in seconds (e.g. `0`, `35`, `75`) |
| `water` | `on` | Toggle 2 cm shallow water sheet visibility (`on` / `off`) |
| `planar` | `on` | Toggle live 960×540 mipped `PlanarReflection` capture (`on` / `off`) |
| `fog` | `on` | Toggle ground-hugging interior exponential fog (`on` / `off`) |
| `hud` | `off` | Toggle Debug HUD drawer on load (`on` / `off`) |
| `cutawayRoof` / `cutawayEastUpper` | preset-driven | Override roof or east upper-wall cutaway visibility (`on` / `off`) |

---

## Hardware Test Environment & Measured Performance

Measured via `node scripts/capture-views.mjs` on a warmed headless Chromium session (`1280×720`, hardware WebGPU, 4× MSAA, `--rhi-capture true`, 0 console errors, 0 page errors):

- **GPU Adapter**: Apple M4 (`vendor: apple`, `architecture: metal-3`, `device: apple-m4`, `isFallbackAdapter: false`)
- **Driver / OS**: Metal driver on macOS Version 26.6.2 (Build 25G83)
- **Scene Geometry**: `206` visible `MeshRenderer` entities (`39` unique meshes, `274` submesh draws; `42` procedural JS-readable mesh entities totaling `25,352` triangles plus cooked pack meshes; `91` shadow-caster draws in `standard-shadow-depth`, `183` opaque forward draws, `20` pre-transmission transparent draws, `1` `single-layer-medium` v2 water draw)
- **LightFunction Atlas**: `512×512 rgba8unorm` (`2×2` grid of `256×256` slots), `7` active SpotLights deduplicated into `2` unique GPU slots (`1` rose window + `6` shared side lancets)
- **Planar Reflection**: `960×540 rgba16float` (`0.75` scale) with full 9-level mipmap chain (`480×270` down to `1×1`), `distortion = 1.35`, `captureCullMask` excluding `WATER_LAYER_BIT`

### Live 60-Frame Timings (1280×720, Hardware WebGPU, 4× MSAA)

| View | Avg Frame Interval | P95 Frame Interval | Effective FPS | Engine Update Avg | Engine Update P95 | Console / Page Errors |
|:--|--:|--:|--:|--:|--:|:--:|
| `01_master` | `16.67 ms` | `17.46 ms` | `60.0` | `0.45 ms` | `0.66 ms` | `0 / 0` |
| `02_overhead` | `16.67 ms` | `16.99 ms` | `60.0` | `0.32 ms` | `0.46 ms` | `0 / 0` |
| `03_player` | `16.68 ms` | `16.90 ms` | `60.0` | `0.46 ms` | `0.69 ms` | `0 / 0` |
| `04_cutaway` | `16.68 ms` | `17.47 ms` | `60.0` | `0.40 ms` | `0.65 ms` | `0 / 0` |
| `05_glass_closeup` | `16.67 ms` | `17.65 ms` | `60.0` | `0.40 ms` | `0.62 ms` | `0 / 0` |
| `06_rgb_projection` | `16.67 ms` | `17.47 ms` | `60.0` | `0.40 ms` | `0.61 ms` | `0 / 0` |
| `07_clockwork_shadow_t0` | `16.67 ms` | `18.26 ms` | `60.0` | `0.28 ms` | `0.38 ms` | `0 / 0` |
| `08_water_reflection` | `16.68 ms` | `18.15 ms` | `60.0` | `0.50 ms` | `0.67 ms` | `0 / 0` |

### RHI Debug GPU Pass Attribution (`forgeax rhi summary --passes`)

Two complementary RHI tapes were captured from `01_master`:

1. **PlanarReflection + Shadow Submit (`01_master`, 13 passes, `1,771` commands, `278` resources, `47.16 MB`)**:
   - `#0 standard-shadow-depth` (`1024×1024 depth32float`, `91` draws) — primary `SpotShadow` casting real dynamic shadows from the rotating 3D clockwork and rose-window tracery.
   - `#1 standard-bg-texture` (`960×540 rgba16float`, `1` draw) — overcast HDR skybox backdrop.
   - `#2 standard-forward-opaque` (`960×540 rgba16float`, `197` draws on `standard.4bgl-pbr`) — inverted reflection view of the rose window, clockwork, columns, banners, and candelabras.
   - `#3 standard-present-copy` (`960×540 rgba16float`, `1` draw) -> `ecs.planar-reflection.capture`.
   - `#4–#12 kernel.mipgen.pass` (`480×270` down to `1×1`, `9` draws) — full mip chain for roughness-aware water reflections.
2. **Main-View Submit (`01_master_mainview`, 35 passes, `3,138` commands, `437` resources, `71.12 MB`)**:
   - `#0 standard-bg-texture` (`1280×720 rgba16float`, `1` draw).
   - `#1 light-function-atlas-bake` (`512×512 rgba8unorm`, `2` draws) — live bake of `material/lf-rose-window` and deduplicated `material/lf-side-lancet` into `light-function-atlas-rgba8unorm-512`.
   - `#2–#14` depth prepass (`183` draws) + 11-level HZB pyramid (`1280×720` to `1×1`) + `ssao-calc` (`1280×720 r8unorm`).
   - `#15–#16 standard-forward-depth-prepass` + `standard-forward-opaque` (`1280×720 rgba16float`, 4× MSAA, `183` draws on `standard.4bgl-pbr` with `kernel_light_function` active).
   - `#17 single-layer-medium-opaque-resolve` (`1280×720 rgba16float` + `r32float` + `depth32float`, `1` draw) — paired MSAA opaque color/depth snapshot.
   - `#18 standard-transparent-pre` (`1280×720 rgba16float`, `20` draws) — candle flames and soft god-ray shafts.
   - `#19 standard-forward-transparent` (`1280×720 rgba16float`, `1` draw) — `clocktower::water_ripple` (`single-layer-medium` v2 at `RenderQueue.Transparent + 2 = 3002`), sampling live `t_scene_backdrop`, `t_opaque_depth`, and mipped `planarReflectionTexture`.
   - `#20–#34` `ssr-scene-color-history` + 12-pass bloom extract/downsample/blur/composite + ACES Filmic `standard-tonemap` (`1280×720 bgra8unorm`).

> **RHI Replay Timing Preflight Note**: `forgeax rhi timing` executed cleanly on all 4 captured tapes (20 replays + warmup, hardware timestamp queries enabled, zero quantization), but preflight reported `INVALID` (`gpu-idle-before` / `gpu-idle-after` at `30%–82% >= 5%`) due to unrelated concurrent GPU workloads sharing this macOS host (`Placidusax_Arena/demo`, `vc-ue5`, and Dawn GPU tests). Consequently, raw shared-host replay milliseconds are not claimed as isolated single-process GPU benchmarks; live presented frame timing on this same host remained locked at `60.0 FPS` (`16.67 ms` avg, `16.90–18.26 ms` P95) across every view.

---

## Verification Screenshot Index (`artifacts/review/`)

All 15 screenshots are captured deterministically at `1280×720` into `artifacts/review/` with machine-readable metrics in `artifacts/review/capture-report.json`:

| File | Camera / State | What It Verifies |
|:--|:--|:--|
| `01_master.png` | `master`, defaults (`lfSat=0.72`) | Full cold-grey gothic mood, dry 5-step altar dais, Boss chair, broken rose window + clockwork, RGB LightFunction + mirror water |
| `02_overhead.png` | `overhead` (roof cutaway) | Full nave layout, centered altar dais, 12-petal RGB projection + 3D clockwork shadow + 6 side lancets |
| `03_player.png` | `player` (entry eye-level) | Boss-arena sightline, grazing mirror reflection of the full stained-glass rose window over dark flagstones |
| `04_cutaway.png` | `cutaway` (roof + east upper cutaway) | Nave/aisle proportions, columns, flying arches, banners, stained-glass floor pools, dry altar border |
| `05_glass_closeup.png` | `glass-closeup` | 3D clockwork teeth/spokes/brass rim highlights cleanly separated from stained glass, black lead cames, overcast gap |
| `06_rgb_projection.png` | `rgb-projection` (`lf=on`, `lfSat=0.72`) | Multi-colored ruby/sapphire/amber/violet LightFunction projecting continuously across floor, altar steps, and pillars |
| `06_rgb_projection_sat100.png` | `rgb-projection` (`lf=on`, `lfSat=1.00`) | Higher-chroma saturation sweep (`meanAbs = 0.79`, `4.11%` floor pixels shifted deeper) |
| `06_rgb_projection_lf_off.png` | `rgb-projection` (`lf=off`) | A/B baseline without LightFunction (`meanAbs = 10.68`, `50.24%` of floor pixels changed vs `lf=on`) |
| `06_rgb_projection_lf_pip.png` | `rgb-projection` (`lfPip=on`) | Live 2-slot `rgba8unorm` LightFunction Atlas PiP overlay in top-right corner |
| `07_clockwork_shadow_t0.png` | `clockwork-shadow` (`t = 0s`) | Fixed-camera baseline clock hand angles & floor/altar shadow sweep |
| `07_clockwork_shadow_t1.png` | `clockwork-shadow` (`t = 35s`) | Rotated 3D clockwork hands/gears sweeping shadows across floor & altar (`meanAbs = 1.18` full / `0.58` floor vs `t0`) |
| `07_clockwork_shadow_t2.png` | `clockwork-shadow` (`t = 75s`) | Continued lockstep rotation & shadow movement (`meanAbs = 0.45` floor vs `t1`) |
| `08_water_reflection.png` | `water-reflection` (`water=on`, `planar=on`) | Grazing 2 cm water reflecting rose window, blue lancets, columns & warm candle streaks over readable flagstones + RGB LF |
| `08_water_reflection_planar_off.png` | `water-reflection` (`water=on`, `planar=off`) | A/B proof of live PlanarReflection (`meanAbs = 35.67`, `85.58%` of floor pixels changed vs `planar=on`) |
| `08_water_reflection_water_off.png` | `water-reflection` (`water=off`, `planar=off`) | Bare wet stone floor + RGB LightFunction + god rays (`meanAbs = 11.82`, `66.03%` floor pixels changed vs `water=on`) |
