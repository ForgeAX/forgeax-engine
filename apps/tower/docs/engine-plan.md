# ForgeAX Engine Capability Adoption Plan — Astral Clocktower Demo

> Target: 100% procedural 3D Gothic clocktower boss sanctuary (`Astral_Clocktower/demo`), authored solely via ForgeAX `.pack.ts` + WGSL with zero imported external PNG/FBX/GLB/HDRI assets and strictly zero `VolumetricCloudLayer`.

---

```text
Need: Modular procedural Gothic cathedral & clocktower landmarks (05 7-piece coaxial clockwork, 06 12-petal shattered rose window, 07 revised wide-stair altar dais, 08 high-back Boss chair, 09 clustered columns, 10 6-bay pointed-arch arcade & quadripartite ribbed vault, 11 hinged entrance doors, 12 multi-tier candelabra & candles, and aisle secondary props)
Use: @forgeax/engine/modeling editable mesh kernel (extrude, revolve, bevel, inset, sweep, loft, UV projection, m.validate()) and @forgeax/engine/geometry (createMeshBuilder)
Entry: skills/forgeax-engine-modeling/SKILL.md and packages/modeling/README.md
Proof: m.validate() pass on every mesh, triangle budgets honored, forgeax model render silhouettes verified, shared 5.2m bay seam alignment and >=0.55m clockwork-to-rose-window clearance
Defer: External glTF/FBX imports, Boss character mesh (Lady Maria), skeletal animation clips, morph targets
Gap: None
```

```text
Need: Unlit-albedo GPU-generated PBR textures (13 wet/dry dark stone floor slabs, 14 weathered Gothic masonry & quatrefoil trim sheet, aged bronze & dark iron, carved dark wood, crimson velvet & tattered banner alpha, 15 hammered cracked stained glass, and dripping candle wax/flame)
Use: @forgeax/engine/pack/source gpuTextureOutputs + WGSL generators + @forgeax/engine/render Materials.standard with mips: { kind: 'generate' } and 16x anisotropic sampling
Entry: skills/forgeax-engine-material/SKILL.md and skills/forgeax-engine-shader/SKILL.md
Proof: forgeax asset verify passes WGSL compilation, forgeax asset preview --kind material visual check, physically valid PBR ranges with zero baked lighting/shadows/reflections
Defer: Runtime decal projectors, external KTX2 texture assets
Gap: None
```

```text
Need: Cross-surface RGB stained-glass Light Function projection paired orthogonally with real-time dynamic 3D rotating clockwork shadows (and shared-slot side lancet light functions)
Use: LightFunction companion component + LightFunctionAtlasSettings (rgba8unorm, edgeSize: 2, slotResolution: 256, debugPreview toggle) + domain:'light-function' WGSL (rose-window-lf.wgsl, side-lancet-lf.wgsl) + SpotLight (uvMode: clamp, castShadow: true, 2048 SpotShadow) + 8-10 grouped warm non-shadow candle PointLights
Entry: skills/forgeax-engine-render-pipeline/SKILL.md and skills/forgeax-engine-shader/SKILL.md
Proof: rhi summary --passes confirms light_function_atlas_bake and SpotShadow; 06_rgb_projection LF on/off + lfPip=on captures; 07_clockwork_shadow 3-timestamp captures (t0=0s, t1=35s, t2=75s) with zero double occlusion
Defer: Colored volumetric light-function scattering (approximated by toggleable window god-ray cards)
Gap: None
```

```text
Need: 2 cm shallow water layer (Y=0.02m) over dark stone floor (Y=0.00m) with dry altar exclusion, fine dynamic ripples, non-clipped reflections of the 16m rose window/clockwork/vault/candles, and clear visibility of floor slabs and RGB projection beneath
Use: PlanarReflection on main camera (normal:[0,1,0], distance:-0.02, generateMipmaps:true, distortion:2.6, resolutionScale:0.75, captureExtraFovDegrees:8, captureCullMask excluding WATER_LAYER_BIT = 1<<8) + Materials.standard({ planarReflection: true, alphaMode: 'blend', depthWrite: false, ior: 1.333 }) + Reverse-Z depth buffer + ScreenSpaceReflection for non-planar wet stone
Entry: skills/forgeax-engine-render-pipeline/SKILL.md and skills/forgeax-engine-water/SKILL.md
Proof: rhi summary --passes confirms PlanarReflection + Forward water pass + SSR; 08_water_reflection captures with Planar on/off showing zero off-screen clipping, zero Z-fighting, and sharp dry-altar cutout
Defer: Single-Layer Water deep-ocean absorption/buoyancy, GPU FFT ocean simulation, live character footstep ripple emitter (hook contract pre-frozen in assets/shared/boss-hooks.ts)
Gap: None
```

```text
Need: Cold-grey overcast exterior skybox & subdued ambient IBL, subtle ground-hugging cold mist, and delicate window god-rays without volumetric clouds
Use: Deterministic 512x256 procedural equirect asset (assets/lighting/sky-overcast.pack.ts) bound to SkyboxBackground.equirect and Skylight.equirect + Fog (exp + heightFalloff) + toggleable procedural god-ray cards + AmbientOcclusion + Bloom + ACES Filmic + FXAA/TAA
Entry: skills/forgeax-engine-render-pipeline/SKILL.md
Proof: Hardware WebGPU captures across all 8 views matching 01_master_scene.png cold-grey grading; zero VolumetricCloudLayer imports
Defer: VolumetricCloudLayer and 4-channel cloud texture baking (explicitly out of scope for this phase)
Gap: None
```

```text
Need: Static walkable collision (unobstructed central combat arena |x|<=7.6, z in [-11.0, +17.8], smooth central altar stair ramp, column & outer-wall blockers) and typed Boss seat/approach hooks
Use: @forgeax/engine/physics + Rapier 3D backend (physicsComponentsPlugin) + frozen BossEncounterHooks / WaterRippleHooks resources
Entry: skills/forgeax-engine-physics/SKILL.md
Proof: assets/__tests__/hall-layout.unit.test.ts enforces zero obstacles in combat zone and altar water exclusion; physics plugin mounts cleanly in dev verify
Defer: Player combat controller, Boss AI state machine, dynamic rigid bodies, NavMesh baking
Gap: None
```

```text
Need: Pure 01_master startup (HUD hidden by default), hotkeys 1-8 for 8 canonical views with automatic cutaway group toggling, Orbit/WASD free-roam, Space clockwork pause/resume, H collapsible debug drawer, full URL query protocol, and read-only gameProjection
Use: Cordis plugin roots (forge.json v3 engine/frontend/build), @forgeax/engine/ui (UiAsset + mountUi + ShadowRoot portable CSS), InputSnapshot, ECS Update systems, and gameHost.gameProjection.registerRead
Entry: skills/forgeax-engine-app/SKILL.md, skills/forgeax-engine-ui/SKILL.md, and skills/forgeax-engine-cli/SKILL.md
Proof: forgeax dev verify --json, forgeax project play scripts/playthrough.mjs --json, and 14-image capture-views.mjs matrix pass on hardware WebGPU with zero console/renderer errors
Defer: Audio (BGM/SFX), release packaging (web-zip/single-html/tauri)
Gap: None
```
