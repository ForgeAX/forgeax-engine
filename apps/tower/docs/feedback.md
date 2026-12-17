# Astral Clocktower Demo — Engine & Lookdev Feedback

Honest technical findings discovered via live hardware WebGPU lookdev and **RHI Debug** (`forgeax rhi capture`, `rhi summary --passes`, `rhi inspect`, `rhi read`, `rhi timing`) during Stage 3 verification on Apple M4 (`metal-3`, macOS 26.6.2). All observations below are backed by concrete RHI tapes and source references in `forgeax-engine`.

---

## 1. `forward-screen-shadow` Receiver Omits `kernel_light_function` (High Impact)

- **Symptom**: With the default `Camera.antialias: ANTIALIAS_FXAA` (1× sample count), the LightFunction Atlas baked cleanly into `light-function-atlas-rgba8unorm-512` (verified via both `lfPip=on` and `rhi read` on `texture:440`), and `light-function-atlas-info` (`buffer:443`) held valid `worldToLight` matrices and atlas UV slots — yet all opaque sanctuary geometry (floor, altar steps, pillars) received monochrome white SpotLight illumination only.
- **RHI & Source Proof**:
  - `rhi summary --passes` on the main view showed `standard-forward-opaque` executing `standard.forward-screen-shadow-receiver.direct-row.pso.16` (selected by `createKernelCompatRenderer.ts:2111` whenever `forwardScreenEligibility.eligible && !isWebGl2Backend && !worldHasActiveSsr`).
  - `packages/render-kernel/src/pipeline/forward-screen-shadow.ts:1374-1377` rewrites `kernel_light_modulation(...)` to `screen_light_modulation(...)`, and `screen_light_modulation` (`forward-screen-shadow.ts:1550-1574`) evaluates only `t_light_cookie` (`s_light_modifiers`), never calling `kernel_light_function(light_index, world_pos)`.
- **Demo Resolution**: Switching `Camera.antialias` to `ANTIALIAS_MSAA` (4× hardware MSAA) makes `inspectForwardScreenShadowEligibility` return `eligible: false`, routing `standard-forward-opaque` to `standard.4bgl-pbr` (`kernel_light_function` active). Full ruby/sapphire/amber/violet stained-glass projection immediately appeared across the entire sanctuary while maintaining `60.0 FPS` (`16.67 ms` avg / `17.46 ms` P95).
- **Recommended Engine Fix**: Either wire `kernel_light_function` into `screen_light_modulation()` (binding `t_light_function_atlas` and `s_light_function_info` to the forward-screen-shadow receiver group) or disqualify `forwardScreenShadow` in `inspectForwardScreenShadowEligibility` whenever any light has an active `LightFunction` component.

---

## 2. `single-layer-medium` Materials Are Not Auto-Promoted Past `transmissionPreEnd` (High Impact)

- **Symptom**: Whenever any ordinary transparent material (`candle-flame`, `fx/god-ray-*`) was visible alongside our `single-layer-medium` v2 shallow water sheet (`queue: RenderQueue.Transparent = 3000`), the water sheet turned solid milky white at grazing angles and pitch black overhead.
- **RHI & Source Proof**:
  - `rhi inspect --work-index 583 --fields '["bindings"]'` showed `clocktower::water_ripple` executing in Pass `#18 (standard-transparent-pre)` with `@group(2) @binding(7)` (`t_scene_backdrop`) bound to `textureView:14` (the 1×1 fallback texture) instead of the resolved 1280×720 scene backdrop.
  - `packages/render/src/kernel/ecs-asset-sync.ts:3298` marks `backdropCustomMaterials` (`single-layer-medium`) as `transmissiveMaterials`, which enables the 3-bucket transmission split (`transparentQueueCount: 3`, `transmissionPreEnd: 1`). However, `ecs-asset-sync.ts:2977` only auto-promotes `transmission > 0` materials to `RenderQueue.Transparent + 2` (`3002`), leaving `single-layer-medium` at its authored `RenderQueue.Transparent` (`3000` = Bucket 0 = `standard-transparent-pre`, before `standard-transmission-copy-1`).
- **Demo Resolution**: Setting `renderState.queue: RenderQueue.Transparent + 2` (`3002`) in `buildShallowWaterMaterial()` moved `water_ripple` cleanly into Pass `#19 (standard-forward-transparent)` after `standard-transmission-copy-1`, restoring both the live 1280×720 HDR floor backdrop and live 960×540 mipped `PlanarReflection` simultaneously with all candle flames and god rays visible.
- **Recommended Engine Fix**: Auto-promote `backdropCustomMaterials` / `singleLayerMediumMaterials` to at least `RenderQueue.Transparent + 2` in `ecs-asset-sync.ts` (matching `transmission > 0`) so `single-layer-medium` authors do not hit a silent fallback-backdrop trap when combining water with standard transparents.

---

## 3. `Materials.standard({ planarReflection: true, queue: Transparent })` Does Not Bind `planarReflectionTexture`

- **Observation**: In Round 0, authoring the shallow water sheet with `Materials.standard({ planarReflection: true, queue: RenderQueue.Transparent })` produced virtually no A/B difference between `planar=on` and `planar=off` (`meanRGB = 0.12` on the floor) even though `ecs.planar-reflection.capture` (`960×540 rgba16float` + 9 mips) was actively rendered every frame.
- **Resolution**: Migrating `material/shallow-water` to the native `single-layer-medium` v2 surface model (`EcsMediumFrameSync` binding `planarReflectionTexture@g1b15` and `PlanarReflectionUniform@g1b16`) immediately yielded crisp grazing reflections (`meanAbs = 35.67`, `85.58%` of floor pixels changed between `planar=on` and `planar=off`).
- **Recommendation**: Clarify in `forgeax-engine-water` / `forgeax-engine-material` docs whether `Materials.standard({ planarReflection: true })` is supported on transparent queues in `KernelRenderHost`, or warn at cook/validation time if `planarReflection: true` is ignored on that path.

---

## 4. `forgeax rhi capture` Captures First Submit When `PlanarReflection` Is Active

- **Observation**: In a frame with an active `PlanarReflection` component, `forgeax rhi capture` records submit #0 (the 13-pass `SpotShadow` + `PlanarReflection` capture + 9-level mipgen submit) rather than the display-camera submit. To inspect the main camera's 35 passes (`light-function-atlas-bake`, HZB, SSAO, MSAA 4× `standard-forward-opaque`, `single-layer-medium-opaque-resolve`, `standard-transparent-pre`, `standard-forward-transparent`, bloom, tonemap), we had to capture a companion frame with `planar=off`.
- **Recommendation**: Adding a `--submit all` or `--submit present` option to `rhi capture` would let developers inspect both offscreen reflection/shadow submits and the final display submit from a single unmodified frame.

---

## 5. `forgeax rhi timing` Preflight on Shared Multi-Workspace Hosts

- **Observation**: Even after stopping our own `Astral_Clocktower/demo` dev server before replaying `.rhitape` artifacts, `rhi timing` preflight honestly marked the replay runs `INVALID` (`gpu-idle-before` / `gpu-idle-after` at `30%–82% >= 5%`) because unrelated concurrent sessions (`Placidusax_Arena/demo`, `vc-ue5`, and Dawn GPU tests) were using the same Apple M4 GPU.
- **Note**: Preflight correctly prevented attributing noisy shared-host replay numbers as isolated pass benchmarks. No workaround was used; isolated GPU pass microbenchmarking requires a dedicated idle GPU window.

---

## 6. Minor Inspection Ergonomics

- **`assets.read(handle)` on Cooked Pack Meshes**: Querying all `206` `MeshFilter + MeshRenderer` entities in `dev eval` showed `39` unique mesh handles, of which `42` entities exposed raw CPU geometry via `assets.read()` / `assets.readMeshGeometry()`, while the remaining cooked binary pack meshes rendered normally on GPU without exposing CPU index counts through `assets.read()`. Providing a lightweight read-only mesh metadata summary (`vertexCount`, `triangleCount`, `submeshCount`) on cooked handles would make scene budget auditing effortless.
