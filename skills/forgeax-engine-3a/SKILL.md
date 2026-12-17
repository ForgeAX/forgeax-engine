---
name: forgeax-engine-3a
description: >-
  Practical tips for high-end visuals and performance on ForgeAX: lighting, procedural
  surfaces, foliage, interiors, clouds, hero assets, and rendering traps. Use when a scene
  looks flat, empty, stretched, noisy, or slow.
---

# forgeax-engine-3a

[Simplified Chinese](SKILL.zh-CN.md)

Practical recipes and common pitfalls for pushing visual quality and frame rate on ForgeAX.
Use only the sections that fit your scene. For API details, see `forgeax-engine-render-pipeline`
(camera, light, post), `forgeax-engine-material` / `forgeax-engine-shader` (surfaces),
`forgeax-engine-modeling` (hero meshes), `forgeax-engine-assets` (Packs), and
`forgeax-engine-rhi-debug` (frame capture).

## Recommended order of work

When building or polishing a high-detail scene, working roughly in this order avoids wasted tuning:

1. **Scale and shared layout.** Fix play-space scale in metres and derive terrain, scatter and gameplay spawns from one pure module (`heightAt(x, z)`, `surfaceAt(x, z)`).
2. **Lighting first.** One shadow-casting key light at a deliberate angle, sky, and exposure. Fix readability in neutral/grey materials before spending time on textures.
3. **Large surfaces.** Ground, walls and horizons fill most of the frame.
4. **Population.** Scatter props with `Instances` and LODs.
5. **Atmosphere and lens.** Fog, anti-aliasing, bloom, grading.
6. **Hero assets.** Spend modelling/baking budget on what the camera dwells on.

Tips for iterating efficiently:
- Keep 2–3 fixed camera viewpoints (hero shot, 1–2 m close-up, far sight line) when using `forgeax dev look --hide-ui true --cameras '[...]' --json` (requires a running `dev start --headless true`), so you can compare edits reliably.
- Wait briefly after reload before capturing if per-frame shader variants are still compiling.
- **Don't benchmark FPS in headless mode.** Headless Chrome self-paces frames (often ~20 FPS where headed runs 80+ FPS). Measure headed with [`scripts/frame-intervals.mjs`](scripts/frame-intervals.mjs) and read p50/p95/max rather than mean alone.
- When diagnosing a slow frame, check phases (`profile capture` / `profile summary`), JS hot functions ([`scripts/cpu-profile.mjs`](scripts/cpu-profile.mjs)), or GPU passes (`rhi capture` + `rhi summary --passes` / `rhi timing` on an idle GPU).

## Diagnosing wrong pixels

Capture the failing frame before guessing at shaders: `rhi summary --passes` shows which pass draws an object; `rhi inspect --work-index <n> --fields '["pipeline","bindings"]'` shows its depth, blend, shader source and bindings. Compare a broken draw against a working draw in the same pass:

- **Fallback textures in bindings:** a slot holding `fallback-*` or `*-neutral-*` in one pass and a real texture in another means that pass never received the input.
- **Direct vs. indirect draws across passes:** if a color pass has depth writes off, an earlier pass must draw the same geometry/LOD selection.
- **Ablate one switch at a time:** toggling fog, shadows or bloom off often isolates the owning stage in seconds.
- **Sky-colored holes:** sky above the horizon and near-black below, split cleanly across objects, means fragments were rejected or never drawn (not a lighting fault).
- **Soft white discs or washed-out bloom** that vanish when `bloomIntensity = 0` are non-finite (`NaN`/`Inf`) pixels spread by bloom: use `rhi read` to check `stats.nonFinite` per pass, find the offending draw, and check its mesh for zero-length normals/tangents (common at parametric poles).

## One layout authority

Express world terrain/layout as pure deterministic functions of `(x, z)` and a seed — such as `heightAt(x, z): number` (metres) and `surfaceAt(x, z): { height, slope, ... }` — so terrain Packs, prop scatter and gameplay spawns always agree (avoid `Math.random`, clocks or I/O inside `.pack.ts` builds).

## Procedural content

### Noise & textures

- Engine ships tileable `valueNoise` and `fractalNoise` (`@forgeax/engine/modeling`) and 1D Perlin (`@forgeax/engine/math`). For world-space terrain/masks, domain-warped ridged/cellular noise with an optional `period` serves both seamless textures and open terrain.
- Derive albedo and normal maps (`normalFromHeight`) from one shared tileable height field so shading and color align.
- `textureFrom` expects linear color and encodes sRGB itself; data maps (normal/roughness/AO) stay linear.
- Keep natural albedo dark and restrained: sunlit grass near `0.05–0.15` linear reads as grass; `0.4` looks like plastic.
- Value-noise fBm clusters tightly near `0.47`, so mask thresholds around `0.5` (nudged in steps of `0.03`) work much better than `0.3` (which turns almost solid).

### Meshes & population

- For organic props, sample parametric surfaces `p(u, v)` and compute normals from partial derivatives (step slightly off poles to avoid zero-length normals).
- Bake cheap vertex-color occlusion (darker undersides/roots, lighter tips); Standard materials multiply `baseColor` by vertex color.
- Generate LODs for solid props with `generatePackMeshLods` (`maxError` in `[0, 1]`, `levels: [{ triangleRatio, screenSize }]`).
- Thin two-sided cards need `renderState: { cullMode: 'none' }` and front-face winding aligned with their authored normals.
- For manufactured props/architecture, `model()` sessions (`@forgeax/engine/modeling`) give bevels, weighted normals and named slots quickly; bevel small parts in sub-sessions before merging.
- Scatter static props at build time into `Instances: { transforms }` (one entity per mesh variant, identity `Transform`, jittered grid + slope/height/cluster noise).
- You can dry-run a `.pack.ts` directly in Node (`pack.build({ packageId: pack.packageId })`) to check output counts and build time without starting the browser.

### Foliage

- Build crowns from alpha-masked branch cards rather than smooth cone/blob primitives.
- Pass `alphaCutoff` to both `textureFrom` (preserves mip coverage at distance) and `Materials.standard({ baseColorTexture, alphaCutoff, alphaMode: 'opaque', roughness: 0.9, specular: 0.25, renderState: { cullMode: 'none' } })`. Note: without `alphaMode: 'opaque'`, texture alpha leaks into the canvas alpha and shows the page background through.
- Point card vertex normals outward/upward from the crown center so foliage shades as a cohesive volume.
- Author foliage LODs explicitly with fewer, wider cards (automatic simplifiers delete whole cards into poles); compute switch thresholds with `lodScreenSize({ radius, distance, fovY })`.
- **Shadow stand-ins:** alpha-tested crowns are expensive in shadow cascades. Use a narrower opaque low-poly cone (`Instances` with the same transforms) on `MeshRenderer.renderLayers: 2` with `Camera.cullMask: 1` (casts shadows, hidden from main camera) and set `ShadowParticipation: { cast: false }` on the crowns.

## Rendering recipes

### Outdoor lighting & terrain

| Setting | Typical values | Notes |
|:--|:--|:--|
| Key sun | `DirectionalLight { direction, color, intensity, castShadow: true }` at 20–40° elevation | `castShadow` defaults to `false` |
| Shadows | `cascadeCount: 3–4`, `shadowDistance`, `shadowFilter: DirectionalShadowFilterValue.pcssMedium`, `contactShadowLength: 0.3` | Set `ShadowParticipation: { cast: false }` on dense grass/pebbles |
| Sky & ambient | `Atmosphere {}` + asset-less `Skylight {}` | Ambient is the visible sky. Measure sunlit:shaded ground with `dev look --samples`: the defaults give about 4:1 under a 50° sun. Lower `Skylight.intensity` for harder shadows (0.5 gives about 6:1; sky reflections dim with it) |
| Camera | `tonemap: TONEMAP_ACES_FILMIC`, `antialias: ANTIALIAS_TAA` (or `FXAA`/`SMAA` for lighter cost) | Set `far` beyond distant horizon meshes |
| Bloom | `bloom: BLOOM_ENABLED, bloomThreshold: 1, bloomIntensity: 0.2–0.3` | Default threshold blooms too broadly |
| Atmosphere fog | Keep `Fog.color` near black under `Atmosphere` | Under `Atmosphere`, `Fog.color` adds light; bright fog color washes out the distance |
| Terrain | `TerrainLayer.period`: 4–8 m for grass/soil, 10–20 m for rock | `columns - 1` and `rows - 1` must be multiples of `subsectionVertices - 1`; plain Standard materials with bare GUID textures; static `RigidBody` + translation-only `Transform` |

For distant mountain ranges beyond the playable terrain, use a separate low-poly far mesh kilometres out with vertex-colored bands and a matching `Camera.far`.

### Water

For full lakes/rivers/oceans/foam/buoyancy, see [`forgeax-engine-water`](../forgeax-engine-water/SKILL.md). For a quick custom water surface, use `surface: { model: 'single-layer-medium', module }` with red-first absorption (e.g. `[0.4, 0.1, 0.06]` per metre), scattering near `[0.003, 0.011, 0.012]`, 8+ golden-angle waves, and `fwidth`-based sub-pixel wave roughness fade.

### Interiors and local lights

- **No sky means no default `Skylight {}`:** an asset-less `Skylight` without `Atmosphere` acts as a bright white environment. Use `Skylight: { intensity: 0, ambientIrradiance: [0.05, 0.05, 0.05] }` (tuned to mood) so local lights shape the space.
- **Triplanar materials on real-size meshes:** build walls/columns at true dimensions (`createBoxGeometry(w, h, d)`) with `triplanar: { space: 'object', scale: 1 / tileMetres }` instead of non-uniformly scaling a unit box. On triplanar side faces, V is vertical on both X-facing and Z-facing faces.
- **Local lights & shadows:** pair emissive fixtures (`emissiveIntensity: 15–30`) with `SpotLight` / `PointLight` (start with low candela and raise; e.g. ~90 cd, range 16 m for a 7 m bay). Enable `castShadow` selectively on key fixtures.
- **Reflective floors (SSR):** add `ScreenSpaceReflection: { maxDistance, thickness: 0.35, maxRoughness: 0.4 }` on the camera and author low-roughness puddles (~0.015) vs damp stone (~0.17) over dark albedo (`0.02–0.05`). Surfaces rougher than `maxRoughness` get no SSR.
- **Volumetric fog cones:** at most 11 `VolumetricFog` volumes render (above 11 none render). Bound each box tightly to its light cone rather than room-wide, and start `extinction` low (`0.0004–0.0009` for bright spots over a 60 m hall; `0.014` washes out the room).

### Clouds

Use `VolumetricCloudLayer` with a `cloud-material` (see [Render Pipeline: Volumetric clouds](../forgeax-engine-render-pipeline/SKILL.md#volumetric-clouds)). For cumulus density in WGSL: threshold low-frequency 2D weather noise around `~0.5`, shape a sharp base rise + rounded top scaled by weather strength, and erode edges with 3D noise through a narrow ramp (`extinction` ~`0.01 / m`).

## Hero assets

For close-up hero props, use the modeling kernel (`forgeax-engine-modeling`) with real bevels, ribs and flanges:
- Drive wear/grime from baked geometry maps (`composeSurface` with curvature, occlusion, position, normals) rather than hand-written per-texel loops. Keep one `composeSurface` call per atlas and bake AO at half resolution.
- Call `initModelingKernel()` from `@forgeax/engine/modeling/tools` in the project's build plugin before running cooked modeling jobs.
- Pass `fingerprint: moduleDigest(import.meta.url)` on cooked jobs whose `build` calls helper modules so edits invalidate the cook cache.
- Inspect standalone first (`forgeax model render`), then under the scene's actual lights.

## Common traps

| Symptom | Likely cause | Fix |
|:--|:--|:--|
| `import ... is not a pure generation dependency` | Pack with a live `apply` parameter hits the pure-generation import allow-list | Keep live `apply` parameters out of Packs using Terrain, shadow filters, or post components |
| Scene nearly black after removing template parameters | Starter sun color/intensity came from those parameters | Author `color` and `intensity` directly on `DirectionalLight` |
| Frame rate looks capped near 20 FPS | Headless browser pacing | Measure in a headed browser |
| Alpha-tested cards render white on a light page | Texture alpha passes into canvas alpha (`alphaMode` default) | Set `alphaMode: 'opaque'` on the material |
| Trees collapse into poles at distance | Automatic LOD deleted cards, or mipmaps lost alpha coverage | Author foliage LODs and pass `alphaCutoff` to `textureFrom` |
| Interior looks uniformly pale and flat | Asset-less `Skylight {}` without `Atmosphere` is a white environment | Use `Skylight: { intensity: 0, ambientIrradiance }` |
| Fine stripes on walls under a downward `SpotLight` | Grazing shadow acne | Raise `normalBias` (~0.25), `depthBias` (~0.0006), `mapSize: 2048` |
| Noise wear/moss/cloud mask is all-or-nothing | Value-noise fBm sits tightly near `0.47` | Start thresholds at `0.5` and adjust in steps of `0.03` |
| Whole interior veiled in haze | Room-wide stacked `VolumetricFog` volumes or high extinction | Bound one volume per featured cone; keep extinction near `0.0004–0.001` |

## Visual sanity checklist (optional)

Useful points to check when reviewing a hero screenshot:
- **Silhouette & depth:** readable foreground, midground and background; no unintended empty void.
- **Close-up & repetition:** sharp textures at 1–2 m; tiling or repeated props broken up.
- **Light & material range:** distinct lit/shadowed/bounce areas; rough, glossy, wet and metallic surfaces read differently.
- **Motion stability:** holds up under camera movement without shimmer, popping or frame stalls.
