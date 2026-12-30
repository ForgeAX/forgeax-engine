<!-- LANG-SWITCH -->
**Language**: **English** · [简体中文](TECHNICAL-REFERENCES.zh-CN.md)

# Technical References & Agent-First R&D Methodology

ForgeAX Engine is an Apache-2.0 open-source TypeScript, WebGPU, and Rust/WASM 3D game engine designed for AI agents building 3D games. This document describes how the engine researches, designs, implements, and verifies its capabilities through an **Agent-First closed-loop R&D methodology**, and catalogs the **public academic literature, open graphics and platform specifications, and permissively licensed open-source projects** referenced across every major subsystem.

**Navigation:**
[Agent-First Closed-Loop R&D](#agent-first-rd) ·
[ECS & Multi-Worker Runtime](#ecs-runtime) ·
[RenderGraph & Visibility](#rendergraph-visibility) ·
[ClusterLod Geometry](#cluster-lod) ·
[DynamicGI](#dynamic-gi) ·
[Virtual & Direct Shadows](#shadows) ·
[PBR Materials & Lighting](#pbr-materials) ·
[Atmosphere, Volumetrics & Post](#atmosphere-post) ·
[Temporal Upscaling & AA](#temporal-aa) ·
[Water, Ocean FFT & Buoyancy](#water-fluid) ·
[VFX, Terrain, Physics, Nav, Animation & Modeling](#simulation-modeling) ·
[UI, 3D Text, Audio, Assets & XR](#ui-assets-xr) ·
[Attribution Summary](#attribution-summary)

---

<a id="agent-first-rd"></a>
## 1. Agent-First Closed-Loop R&D Methodology

ForgeAX Engine is engineered around a strict division of roles between humans and AI agents (see [PRINCIPLES.md](PRINCIPLES.md) and [AGENTS.md](AGENTS.md)):

- **Humans define goals, product requirements, architectural constraints, quality/performance budgets, and final acceptance criteria.**
- **AI agents execute the end-to-end engineering loop autonomously**—from public literature study and clean-room specification to implementation, real-GPU verification, and real-game consumption.

```mermaid
flowchart LR
    HUMAN["Human Goals & Acceptance Criteria<br/>priorities · budgets · playtest verdict"]
    LIT["1. Public Literature & Open Specs<br/>SIGGRAPH · EGSR · HPG · GDC · JCGT<br/>W3C · Khronos · OpenXR · OSS"]
    SPEC["2. Clean-Room Architecture Spec<br/>TypeScript · WebGPU/WGSL · Rust/WASM<br/>single authority · explicit failure contracts"]
    IMPL["3. First-Principles Implementation<br/>clean-room code · deterministic data layouts<br/>permissive OSS attribution in NOTICE"]
    VERIFY["4. Multi-Tier Automated Verification<br/>unit/property · rhi-null · Node Dawn / native wgpu<br/>browser suites · RHI Debug .rhitape capture"]
    CONSUME["5. Real Game & Showcase Consumption<br/>games · regression scenes · look-dev<br/>ergonomics · visual quality · frame-time telemetry"]

    HUMAN --> LIT
    LIT --> SPEC
    SPEC --> IMPL
    IMPL --> VERIFY
    VERIFY --> CONSUME
    CONSUME -->|"Counterexamples, bottlenecks & API friction"| SPEC
    CONSUME -->|"Playable builds & evidence"| HUMAN
```

### The Five Closed-Loop Engineering Stages

1. **Public Literature & Standards Research**
   Agents ground every algorithm in public technical sources: peer-reviewed academic papers (ACM SIGGRAPH, ACM TOG, EGSR, HPG, I3D, JCGT, JGT, Eurographics, SIAM), public conference courses (SIGGRAPH Physically Based Shading and Advances in Real-Time Rendering courses, GDC), open industry specifications (W3C WebGPU, WGSL, Web Audio, Khronos glTF 2.0, KTX 2.0, OpenXR 1.1, ANSI/IES LM-63), and permissively licensed open-source projects (MIT, Apache-2.0, BSD, Zlib, BSL-1.0, OFL-1.1).

2. **Clean-Room Design Specification**
   Before writing runtime code, agents author clean-room specifications tailored to ForgeAX Engine's native boundaries: ESM TypeScript public surfaces, archetype Structure-of-Arrays (SoA) ECS ownership, binary `SceneDelta` (`FXK1`) transport to the unified Rust `wgpu`/`naga` RenderKernel, GUID-addressed `ScriptablePack` asset cooking, and closed-union `Result<T, E>` error contracts.

3. **First-Principles Implementation**
   Agents implement algorithms cleanly from mathematical formulations and public specifications. Whenever an algorithm, data table, or compatibility layer adapts a permissive open-source project, upstream copyright notices, license texts, and file scopes are recorded in [NOTICE](NOTICE) and archived under [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES/README.md).

4. **Automated Multi-Tier & Real-GPU Verification**
   Every subsystem is qualified across complementary verification tiers rather than mocks alone:
   - **Pure CPU & structural gates:** unit, property-based (`fast-check`), allocation, and `rhi-null` structural tests.
   - **Real-GPU execution:** headless Node Dawn WebGPU tests (`pnpm test:dawn`), native Rust `wgpu` tests (including hardware Ray Query conformance), and real Chromium WebGPU/WebGL2 browser tests (`pnpm test:browser`).
   - **Frame-level GPU introspection:** [RHI Debug](packages/rhi-debug/features/rhi-frame-debug.md) captures self-contained `.rhitape` v7 GPU frames (`rhi summary --passes`, `rhi inspect`, `rhi read`, `rhi timing`) so agents directly inspect pass schedules, shader bindings, intermediate HDR/depth render targets, non-finite values, and reproducible GPU pass timings before and after changes.

5. **Real-Game & Showcase Self-Consumption**
   Engine features are never considered finished in isolation. AI agents build full 3D games, interactive environments, and visual parity showcases directly on top of the `@forgeax/engine` CLI (`forgeax` via [DevKit](packages/devkit/README.md)). Real production workloads expose ergonomics friction, cross-system integration bugs (e.g., animation/physics/render synchronization, Worker replication, mobile/WebGL2 fallbacks), visual edge cases, and frame-time regressions—feeding directly back into engine improvements and permanent regression tests.

---

<a id="subsystem-catalog"></a>
## 2. Subsystem-by-Subsystem Public Technical References

The catalog below maps every major subsystem in ForgeAX Engine to its owning packages, implemented techniques, and authoritative public references.

<a id="ecs-runtime"></a>
### 2.1 Archetype ECS, Schedules & Multi-Worker Runtime

**Owning packages:** [ECS](packages/ecs/README.md) · [Scene](packages/scene/README.md) · [App](packages/app/README.md) · [Plugin](packages/plugin/README.md) · [Runtime](packages/runtime/README.md) · [Math](packages/math/README.md) · [Three Compatibility](packages/three/README.md)

**Implemented mechanics:**
- Archetype Structure-of-Arrays (SoA) ECS storing dense typed numeric columns (`f32`, `f64`, `i32`, `u32`, `bool`, fixed/variable arrays, generational `EntityHandle`s) with contiguous `Query.spans()` / `Query.batches()` iteration and bounded `FrameArena` / `BufferLease` memory services.
- Deterministic `FixedUpdate` / `Update` / `PostUpdate` schedules with fixed-timestep accumulation and `ChildOf` / `Children` hierarchical transform propagation.
- Multi-Worker execution tiers (`main-serial`, `engine-worker`, `shared`) maintaining one logical World via `WorldReplica` delta replication (zero live-object transfer) and `SharedArrayBuffer` `QuerySpan` shards on a persistent Kernel Worker pool.
- Native Cordis `Context / Entry / Fiber` plugin runtime with declarative `inject / provide / effect` lifecycle unwinding.
- Allocation-explicit, out-parameter-first vector/matrix/quaternion/color math targeting WebGPU `[0, 1]` NDC and Reverse-Z projections.
- Three.js r187 object, material, light, and render-target compatibility adapter translating Three.js scenes directly into native RenderKernel submissions.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| Data-Oriented Design & Archetype SoA ECS | Mike Acton, *Data-Oriented Design and C++*, CppCon 2014; archetype SoA chunked ECS storage and `ChildOf`/`Children` relationship conventions referencing [Bevy Engine (`bevy_ecs`)](https://github.com/bevyengine/bevy) (Apache-2.0 OR MIT) | Conference Talk / Apache-2.0 OR MIT |
| Fixed-Timestep Simulation Loop | Glenn Fiedler, *Fix Your Timestep!*, Gaffer On Games, 2004 (canonical fixed-step accumulator and render interpolation) | Technical Article |
| Vector, Matrix, Quaternion & Bounding Math | [gl-matrix](https://github.com/toji/gl-matrix) (MIT), [wgpu-matrix](https://github.com/greggman/wgpu-matrix) (MIT), [glam-rs](https://github.com/bitshifter/glam-rs) (Apache-2.0 OR MIT), `bevy_math` (`smooth_nudge`, cardinal Catmull-Rom splines), and [Babylon.js](https://github.com/BabylonJS/Babylon.js) (Apache-2.0, AABB-center bounding sphere default) | Open-Source Libraries |
| Three.js Compatibility Layer | [Three.js](https://github.com/mrdoob/three.js) (r187 / r184 compatibility API, TSL, and bundled `examples/jsm` loaders; full attributions in [NOTICE](NOTICE)) | MIT License |

---

<a id="rendergraph-visibility"></a>
### 2.2 RenderGraph, StandardPipeline (Forward/Deferred) & Visibility/Culling

**Owning packages:** [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md) · [Render WASM](packages/render-wasm/README.md) · [Shader](packages/shader/README.md) · [Shader Compiler](packages/shader-compiler/README.md) · [RHI Debug](packages/rhi-debug/README.md)

**Implemented mechanics:**
- `FrameRecorder` and declarative/imperative RenderGraph deriving pass dependencies, resource usages, two-pass linear transient render-target pooling, and compatible raster pass batching in declaration order.
- `StandardPipeline` linear-HDR Forward and Deferred G-Buffer paths sharing one lighting/environment shader authority, Reverse-Z floating-point depth (including optional infinite far plane), fixed 4-BindGroupLayout ABI (`[view, material, mesh-array, instances]`), binary `SceneDelta` (`FXK1`) synchronization, and projected screen-space decals.
- Logarithmic-Z froxel Clustered Forward/Deferred local light binning across punctual and rectangular area lights.
- GPU-driven frustum culling with indirect indexed draw compaction and Two-Pass Reverse-Z Hierarchical-Z Buffer (HZB) Occlusion Culling with same-frame disocclusion recovery.
- Visibility Buffer rendering path (including optional native 64-bit atomic texture visibility on devices exposing `TEXTURE_INT64_ATOMIC`).
- Build-time WGSL module composition (`#define_import_path` / `#import`), validation, reflection, and GLSL lowering via `naga` and `naga_oil`.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| RenderGraph Architecture | Yuriy O'Donnell, *FrameGraph: Extensible Rendering Architecture in Frostbite*, GDC 2017 | GDC Talk |
| Clustered Shading | Ola Olsson, Markus Billeter & Ulf Assarsson, *Clustered Deferred and Forward Shading*, Proceedings of High-Performance Graphics (HPG 2012), 87–96; logarithmic-Z froxel binning referencing [Bevy Engine](https://github.com/bevyengine/bevy) | Academic Paper / Apache-2.0 OR MIT |
| GPU-Driven Pipelines & Two-Pass HZB Occlusion | Ulrich Haar & Sebastian Aaltonen, *GPU-Driven Rendering Pipelines*, ACM SIGGRAPH 2015 Course: Advances in Real-Time Rendering in Games | SIGGRAPH Course |
| Visibility Buffer Rendering | Christopher A. Burns & Warren A. Hunt, *The Visibility Buffer: A Cache-Friendly Approach to Deferred Shading*, Journal of Computer Graphics Techniques (JCGT), 2(2), 55–69, 2013 | Academic Paper |
| Reverse-Z Depth Precision | Nathan Reed, *Depth Precision Visualized*, 2015; Emil Persson & Matt Pettineo, floating-point reversed-Z `[1, 0]` depth mapping with infinite far plane | Technical Literature |
| WGSL Compilation & Module Composition | [gfx-rs/wgpu & naga](https://github.com/gfx-rs/wgpu) (Apache-2.0 OR MIT); [bevyengine/naga_oil](https://github.com/bevyengine/naga_oil) (Apache-2.0 OR MIT) | Open-Source Libraries |
| GPU Frame Capture & Inspection (`rhi-debug`) | [RenderDoc](https://github.com/baldurk/renderdoc) (MIT, offline GPU frame capture/replay inspection boundaries and texel color display mapping default) | MIT License |

---

<a id="cluster-lod"></a>
### 2.3 ClusterLod Mesh Streaming & GPU-Driven Geometry

**Owning packages:** [ClusterLod Feature Doc](packages/render/features/cluster-lod.md) · [Import](packages/import/README.md) · [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md)

**Implemented mechanics:**
- Offline hierarchical meshlet/cluster DAG builder (`buildClusterLod`, `encodeClusterLod`, `buildClusterLodStreamingPackage`) producing monolithic resident (`FXCL`) or streamed root + integrity-checked detail-page (`FXCR` + `FXCP`) packages with atomic replacement-group commits.
- Per-view independent detail selection for main and shadow cameras using screen-space projected edge error bounds (`targetPixelsPerEdge`, `shadowTargetPixelsPerEdge`), with optional flat orthographic shadow cut reuse across frames.
- GPU compute traversal supporting both flat selection and hierarchical median-split spatial-tree traversal (`hierarchy-frustum`), paired with GPU frustum culling, optional Reverse-Z HZB two-pass occlusion culling, and pooled indirect index buffers.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| Meshlet Clustering & Simplification | Arseny Kapoulkine, [meshoptimizer](https://github.com/zeux/meshoptimizer) (meshlet generation, edge-collapse simplification, vertex/index cache optimization) | MIT License |
| Hierarchical Cluster DAG & Continuous LOD | Hugues Hoppe, *View-Dependent Refinement of Progressive Meshes*, ACM SIGGRAPH 1997; Yoon et al., *Quick-VDR: Interactive View-Dependent Rendering of Massive Models*, IEEE Visualization 2004; Garland & Heckbert, *Surface Simplification Using Quadric Error Metrics*, ACM SIGGRAPH 1997 | Academic Papers |
| GPU-Driven Cluster Culling & Indirect Emission | Ulrich Haar & Sebastian Aaltonen, *GPU-Driven Rendering Pipelines*, ACM SIGGRAPH 2015 Course: Advances in Real-Time Rendering in Games | SIGGRAPH Course |

---

<a id="dynamic-gi"></a>
### 2.4 DynamicGI (Screen-Probe Gather, World Radiance Cache, Surface Cache & Ray Tracing)

**Owning packages:** [DynamicGI Feature Doc](packages/render/features/global-illumination.md) · [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md) · [Shader](packages/shader/README.md)

**Implemented mechanics:**
- Opt-in hardware ray-traced multi-bounce indirect lighting (`DynamicGI`) built on native `wgpu` Ray Query (`BLAS` / `TLAS` acceleration structures), paired with cross-platform Screen-Space Global Illumination (`SSGI`) and `Skylight` / `ReflectionProbe` fallbacks on backends without hardware ray queries.
- **Screen-Probe Gather:** adaptive screen-space radiance probes with octahedral directional sampling and bilateral/spatial-temporal reconstruction.
- **World-Space Radiance Cache:** 4-clipmap sparse indirection grid around the camera, physical 2D probe pool with LIFO free-list / LRU eviction and log2 priority budgeting, Clarberg equal-area octahedral radiance encoding, cosine-convolved irradiance atlas, Chebyshev occlusion moments, and parallax-corrected probe interpolation.
- **Surface Cache:** per-mesh multi-axis Mesh-Card atlas parameterization with budgeted physical tile allocation, direct lighting evaluation, and multi-bounce radiosity updates.
- **Screen-Space Indirect Lighting (`SSGI`):** 32-bit visibility-bitmask horizon tracing (`SSILVB`) with optional HZB mip selection and motion-reprojected temporal variance clamping.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| Octahedral Direction & Irradiance Mapping | Zina H. Cigolle, Sam Donow, Daniel Evangelakos, Michael Mara, Morgan McGuire & Quirin Meyer, *A Survey of Efficient Representations for Independent Unit Vectors*, Journal of Computer Graphics Techniques (JCGT), 3(2), 1–30, 2014 | Academic Paper |
| Equal-Area Spherical/Octahedral Parameterization | Petrik Clarberg, *Fast Equal-Area Mapping of the (Hemi)Sphere using SIMD*, Journal of Graphics Tools (JGT), 13(3), 53–68, 2008 | Academic Paper |
| Real-Time Probe & Radiance-Field GI | Zander Majercik, Jean-Philippe Guertin, Derek Nowrouzezahrai & Morgan McGuire, *Dynamic Diffuse Global Illumination with Ray-Traced Irradiance Fields*, JCGT, 8(2), 1–30, 2019 (Chebyshev visibility & irradiance probe principles) | Academic Paper |
| Spatial-Temporal Variance-Guided Filtering | Christoph Schied, Anton Kaplanyan, Chris Wyman, Anjul Patney, Chakravarty R. Alla Chaitanya, John Burgess, Shiqiu Liu, Carsten Dachsbacher, Aaron Lefohn & Marco Salvi, *Spatiotemporal Variance-Guided Filtering: Real-Time Reconstruction for Path-Traced Global Illumination (SVGF)*, Proceedings of High-Performance Graphics (HPG 2017) | Academic Paper |
| Screen-Space Indirect Lighting (SSILVB) | Olivier Therrien, Yannick Levesque & Guillaume Gilet, *Screen Space Indirect Lighting with Visibility Bitmask*, Proceedings of High-Performance Graphics (HPG 2023) | Academic Paper |
| Hardware Ray Query Execution | Khronos Vulkan `VK_KHR_ray_query` / Direct3D 12 Inline Raytracing / Metal Ray Tracing specifications via [gfx-rs/wgpu](https://github.com/gfx-rs/wgpu) | Open Specs / Apache-2.0 OR MIT |

---

<a id="shadows"></a>
### 2.5 Virtual Shadow Maps (VSM), Cascaded Shadow Maps & Direct Shadows

**Owning packages:** [Direct Lights & Shadows Feature Doc](packages/render/features/cascaded-shadows.md) · [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md) · [Shader](packages/shader/README.md)

**Implemented mechanics:**
- **Virtual Shadow Maps (VSM):** virtual clipmap levels with physical 64 KiB depth page pool, GPU page-table indirection, dirty-window invalidation on moving casters/instances, ClusterLod shadow-caster integration, outer virtual page requests for linked volumetric fog, and Shadow Map Ray Tracing (SMRT) soft penumbras.
- **Cascaded Shadow Maps (CSM) & Punctual Shadow Atlases:** directional sun CSM with cascade blending, perspective spot shadow maps, and largest-axis cubemap point shadow reconstruction.
- **Filtering & Biasing:** Percentage-Closer Soft Shadows (PCSS), rotated 5-tap Vogel disk PCF, separable PCFSoft, mobile 3×3 receiver-plane depth-biased PCF (`pcfMobile3`), world-space receiver normal biasing, screen-space contact shadows, and analytical capsule shadows for skinned characters.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| Virtual Shadow Maps & Paged Shadow Clipmaps | Markus Giegl & Michael Wimmer, *Queried Virtual Shadow Maps*, ACM I3D 2007; Ola Olsson, Erik Sintorn, Viktor Kämpe, Markus Billeter & Ulf Assarsson, *Efficient Virtual Shadow Maps for Many Lights*, ACM I3D 2014 | Academic Papers |
| Cascaded Shadow Maps (PSSM) | Fan Zhang, Hanqiu Sun, Leilei Xu & Lee Kit Lun, *Parallel-Split Shadow Maps for Large-Scale Virtual Environments*, ACM VRCIA 2006; Rouslan Dimitrov, *Cascaded Shadow Maps*, NVIDIA Technical Report, 2007 | Academic Paper / Tech Report |
| Percentage-Closer Soft Shadows (PCSS) | Randima Fernando, *Percentage-Closer Soft Shadows*, ACM SIGGRAPH 2005 Sketches | Academic Paper |
| Receiver-Plane Depth Bias & PCF Filtering | Ignacio Castaño, *Shadow Mapping Summary*; William Reeves, David Salesin & Robert Cook, *Rendering Antialiased Shadows with Depth Maps (PCF)*, ACM SIGGRAPH 1987; Vogel disk & separable PCFSoft referencing [Three.js](https://github.com/mrdoob/three.js) (MIT) | Academic Papers / MIT |
| Punctual Shadow Projection & Receiver Normal Bias | Largest-axis cube-shadow depth reconstruction and world-space receiver normal biasing referencing [Bevy Engine](https://github.com/bevyengine/bevy) (Apache-2.0 OR MIT); perspective spot shadow depth reconstruction referencing [Godot Engine](https://github.com/godotengine/godot) (MIT) | Open-Source Libraries |

---

<a id="pbr-materials"></a>
### 2.6 Physically Based Materials & Lighting

**Owning packages:** [PBR Materials Feature Doc](packages/render/features/pbr-materials.md) · [Render](packages/render/README.md) · [Shader](packages/shader/README.md)

**Implemented mechanics:**
- **Microfacet Cook-Torrance BRDF:** Trowbridge-Reitz / GGX normal distribution, height-correlated Smith visibility (`Vis_SmithJoint`), Schlick Fresnel with low-$F_0$ grazing occlusion, and multi-scattering energy conservation via a dual-scale rational + Bernstein DFG fit (plus precomputed 16×16 direct DFG LUT compatibility).
- **Area & Photometric Lighting:** Linearly Transformed Cosines (LTC) polygonal/rectangular area lights (64×64 RGBA16F LUTs), Planckian blackbody color temperature, ANSI/IES LM-63 photometric light profiles, and light-function projections.
- **Physical Surface Extensions (`Materials.standard` & `Materials.surface`):**
  - Dielectric **Clearcoat** (`KHR_materials_clearcoat`) with independent UV/normal maps;
  - **Sheen & Cloth**: Charlie microfacet sheen (`KHR_materials_sheen`) and inverse-GGX cloth with directional-albedo conservation;
  - **Thin-Film Iridescence**: Airy spectral interference across dielectrics and metals (`KHR_materials_iridescence`);
  - **Anisotropy**: dual-basis orthonormalized anisotropic GGX and bent-normal environment reflection (`KHR_materials_anisotropy`);
  - **Subsurface Scattering (SSS)**: Burley Normalized Diffusion screen-space radial diffusion and Beer-Lambert shadow thickness;
  - **Transmission, Volume & Dispersion**: refractive backdrop-mip transmission, Beer-Lambert volumetric absorption, and Abbe-number spectral dispersion (`KHR_materials_transmission`, `KHR_materials_volume`, `KHR_materials_dispersion`), plus `thin-translucent`, `two-sided-foliage`, `hair`, and `eye` shading models.
- **Specular Antialiasing & GPU Procedural PBR Graphs:** geometric normal-variance roughness broadening (`specular-aa.wgsl`) and height-first `GpuTextures.bakePbr` graphs emitting Scharr normals, horizon AO, multi-scale curvature, and Toksvig/LEADR co-mipmaps.
- **Image-Based Lighting & Color Management:** split-sum GGX PMREM / CubeUV prefiltering, L2 Spherical Harmonics diffuse irradiance, Lagarde specular occlusion, GPU studio softbox baking, stochastic alpha-hash coverage, bilateral Local Exposure, Display-P3 wide gamut, and Filmic / ACES / AgX / Khronos PBR Neutral / Reinhard / Cineon tone mapping.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| Principled Microfacet PBR & Split-Sum IBL | Brent Burley, *Physically Based Shading at Disney*, ACM SIGGRAPH 2012 Course; Brian Karis, *Physically Based Shading Course Notes: Real-Time Split-Sum Image-Based Lighting & Microfacet Shading*, ACM SIGGRAPH 2013 Course: Physically Based Shading in Theory and Practice | SIGGRAPH Courses |
| GGX NDF & Smith Visibility | T. S. Trowbridge & K. P. Reitz, *Average Irregularity Representation of a Rough Surface for Ray Reflection*, JOSA 65(5), 1975; Bruce Walter, Stephen R. Marschner, Hongsong Li & Kenneth E. Torrance, *Microfacet Models for Refraction through Rough Surfaces*, EGSR 2007; Eric Heitz, *Understanding the Masking-Shadowing Function in Microfacet-Based BRDFs*, JCGT 3(2), 2014 | Academic Papers |
| Multi-Scattering Energy Conservation | Eric Heitz, Johannes Hanika, Eugene d'Eon & Carsten Dachsbacher, *Multiple-Scattering Microfacet BSDFs with the Smith Model*, ACM TOG (SIGGRAPH 2016); Christopher Kulla & Alejandro Conty, *Revisiting Physically Based Shading at Imageworks*, ACM SIGGRAPH 2017 Course; Emmanuel Turquin, *Practical Multiple Scattering Compensation for Microfacet Models*, ILM Technical Memo, 2019 | Academic Paper / Course / Tech Memo |
| Fresnel & Photometric / Specular Occlusion | Christophe Schlick, *An Inexpensive BRDF Model for Physically-Based Rendering*, Eurographics 1994; Sébastien Lagarde & Charles de Rousiers, *Moving Frostbite to Physically Based Rendering 3.0*, ACM SIGGRAPH 2014 Course | Academic Paper / SIGGRAPH Course |
| LTC Polygonal Area Lights | Eric Heitz, Jonathan Dupuy, Stephen Hill & David Neubelt, *Real-Time Polygonal-Light Shading with Linearly Transformed Cosines*, ACM TOG (SIGGRAPH 2016), 35(4); [selfshadow/ltc_code](https://github.com/selfshadow/ltc_code) (BSD-2-Clause style) & [Three.js](https://github.com/mrdoob/three.js) table conversion (MIT) | Academic Paper / Permissive OSS |
| Sheen / Cloth | Alejandro Conty Estevez & Christopher Kulla, *Production Friendly Microfacet Sheen BRDF*, ACM SIGGRAPH 2017 Course; Khronos `KHR_materials_sheen` specification | SIGGRAPH Course / Open Spec |
| Thin-Film Iridescence | Laurent Belcour & Pascal Barla, *A Practical Extension to Microfacet Theory for the Modeling of Varying Iridescence*, ACM TOG (SIGGRAPH 2017), 36(4); Khronos `KHR_materials_iridescence` specification | Academic Paper / Open Spec |
| Anisotropic Reflections | Khronos `KHR_materials_anisotropy` specification; bent-normal IBL approximation referencing [Google Filament](https://github.com/google/filament) (Apache-2.0) | Open Spec / Apache-2.0 |
| Subsurface Scattering (Normalized Diffusion) | Per H. Christensen & Brent Burley, *Approximate Reflectance Profiles for Efficient Subsurface Scattering*, Pixar Technical Memo 15-04 / ACM SIGGRAPH 2015 Talks | Tech Memo / SIGGRAPH Talk |
| Transmission, Volume & Dispersion | Khronos glTF 2.0 extensions `KHR_materials_clearcoat`, `KHR_materials_transmission`, `KHR_materials_volume`, `KHR_materials_ior`, `KHR_materials_dispersion` | Open Specifications |
| Specular Antialiasing & Tangent-Space Normals | Michael Toksvig, *Mipmapping Normal Maps*, JGT 10(3), 65–71, 2005; Jonathan Dupuy et al., *Linear Efficient Antialiased Displacement and Reflectance Mapping (LEADR)*, ACM TOG (SIGGRAPH Asia 2013); Anton S. Kaplanyan et al., *Filtering Distributions of Normals for Shading Antialiasing*, HPG 2016; Morten Mikkelsen, *Simulation of Wrinkled Surfaces Revisited* (MikkTSpace), Master's Thesis, University of Copenhagen, 2008; Eric Lengyel, *Computing Tangent Space Basis Vectors for an Arbitrary Mesh*, Terathon Software, 2001 | Academic Papers / Thesis |
| Spherical Harmonics Irradiance | Ravi Ramamoorthi & Pat Hanrahan, *An Efficient Representation for Irradiance Environment Maps*, ACM SIGGRAPH 2001, 497–500 | Academic Paper |
| Stochastic Alpha Hashing | Chris Wyman & Morgan McGuire, *Hashed Alpha Testing*, ACM I3D 2017; object-space implementation referencing [Three.js](https://github.com/mrdoob/three.js) (MIT) | Academic Paper / MIT |
| Tone Mapping & Colorimetry | [Khronos PBR Neutral Tone Mapping](https://github.com/KhronosGroup/ToneMapping) (Apache-2.0); [ACES](https://github.com/ampas/aces-dev) (Academy Color Encoding System); Troy Sobotka, AgX display transform; Erik Reinhard et al., *Photographic Tone Reproduction for Digital Images*, SIGGRAPH 2002; ANSI/IES LM-63 photometric format | Open Specs / Academic Paper |

---

<a id="atmosphere-post"></a>
### 2.7 Atmosphere, Volumetric Clouds, Volumetric Fog & Post-Processing

**Owning packages:** [Atmosphere & Skylight](packages/render/features/atmosphere-sky.md) · [Volumetric Clouds](packages/render/features/volumetric-clouds.md) · [Fog & Volumetric Fog](packages/render/features/fog-and-volumetric-fog.md) · [Post-Processing](packages/render/features/post-processing.md) · [SSR](packages/render/features/screen-space-reflection.md) · [Planar Reflections](packages/render/features/planar-reflection.md) · [Reflection Probes](packages/render/features/reflection-probes.md)

**Implemented mechanics:**
- **Physical Atmosphere & Skylight IBL:** multi-LUT planetary Rayleigh/Mie/Ozone sky scattering (transmittance LUT, multi-scattering LUT, sky-view LUT, 3D and fast-slice mobile aerial perspective volumes) coupled to real-time time-sliced `Skylight` cubemap capture and L2 SH projection.
- **Volumetric Clouds:** programmable WGSL Volume materials on a spherical planetary shell with dual-lobe Henyey-Greenstein phase scattering, multi-scattering octaves, conservative density / empty-space skipping, projected Beer shadow maps, Cloud Sky Ambient Occlusion, blue-noise dithering, and quarter/half-res temporal bilateral reconstruction.
- **Height Fog, Froxel Volumetric Fog & Light Shafts:** nonlinear depth-sliced froxel volumetric scattering across directional and up to 32 local lights with temporal visibility reprojection, analytical exponential height fog handoff beyond `maxDistance`, and pre-TAA directional light-shaft occlusion and radial sun-shaft bloom.
- **Post-Processing, Ambient Occlusion, Reflections & OIT:**
  - Energy-preserving dual-filter downsample/upsample bloom pyramid plus paired-tap bilinear Gaussian bloom tiers;
  - Ground Truth Ambient Occlusion (GTAO) with cubic multi-bounce diffuse albedo restoration (`AOMultiBounce`) and multi-level HZB SSAO;
  - Layered reflection hierarchy (`PlanarReflection > HZB SSR > Box-Projected ReflectionProbe > Skylight IBL`);
  - Weighted Blended Order-Independent Transparency (OIT) on reversed-Z linear view depth;
  - 64-bin log-luminance histogram auto-exposure (eye adaptation), bilateral local exposure, tile-based Depth of Field, per-pixel Motion Blur, and Lens Effects (cosine-fourth vignette, chromatic aberration, film grain, optical lens flare).

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| Physical Sky & Atmosphere | Sébastien Hillaire, *A Scalable and Production Ready Sky and Atmosphere Rendering Technique*, Computer Graphics Forum (EGSR 2020), 39(4), 13–22 | Academic Paper |
| Volumetric Clouds | Andrew Schneider & Nathan Vos, *The Real-Time Volumetric Cloudscapes of Horizon: Zero Dawn*, ACM SIGGRAPH 2015 Course; *Nubis: Authoring Real-Time Volumetric Cloudscapes with the Decima Engine*, ACM SIGGRAPH 2017 Course; Sébastien Hillaire, *Physically Based Sky, Atmosphere and Cloud Rendering in Frostbite*, ACM SIGGRAPH 2016 Course | SIGGRAPH Courses |
| Froxel Volumetric Fog & Phase Scattering | Bart Wronski, *Volumetric Fog: Unified Compute Shader-Based Solution to Atmospheric Scattering*, ACM SIGGRAPH 2014 Course; L. G. Henyey & J. L. Greenstein, *Diffuse Radiation in the Galaxy*, Astrophysical Journal 93, 70–83, 1941 | SIGGRAPH Course / Academic Paper |
| Screen-Space Light Shafts | Kenny Mitchell, *Volumetric Light Scattering as a Post-Process*, GPU Gems 3, Chapter 13, 2007 | Technical Book Chapter |
| Bloom Pyramid | Jorge Jimenez, *Next Generation Post Processing in Call of Duty: Advanced Warfare*, ACM SIGGRAPH 2014 Course: Advances in Real-Time Rendering in Games | SIGGRAPH Course |
| Ground Truth Ambient Occlusion (GTAO) | Jorge Jimenez, Xianchun Wu, Angelo Pesce & Adrian Jarabo, *Practical Real-Time Strategies for Accurate Indirect Occlusion*, ACM SIGGRAPH 2016 Course (including cubic `AOMultiBounce`) | SIGGRAPH Course |
| HZB Screen-Space Reflections | Morgan McGuire & Michael Mara, *Efficient GPU Screen-Space Ray Tracing*, JCGT 3(4), 73–85, 2014; projected-space tracing adapted from [Three.js](https://github.com/mrdoob/three.js) (MIT) | Academic Paper / MIT |
| Weighted Blended OIT | Morgan McGuire & Louis Bavoil, *Weighted Blended Order-Independent Transparency*, JCGT 2(2), 122–141, 2013 (equation 9 depth weighting) | Academic Paper |
| Lens Post-Processing | Vignette, film grain, and optical ghost placement referencing [Three.js](https://github.com/mrdoob/three.js) (`VignetteShader`, `FilmShader`, `Lensflare`, MIT) | MIT License |

---

<a id="temporal-aa"></a>
### 2.8 Temporal Upscaling & Anti-Aliasing

**Owning packages:** [Post-Processing Feature Doc](packages/render/features/post-processing.md) · [Render](packages/render/README.md) · [RenderKernel](packages/render-kernel/README.md) · [Shader](packages/shader/README.md)

**Implemented mechanics:**
- **`TemporalUpscaler` & `TAA` / `TAAU`:** Halton sub-pixel camera jitter, shared motion-vector prepass and closest-occluder velocity dilation, YCoCg neighborhood variance clipping, Catmull-Rom / Lanczos history resampling, input-space shading/flicker/moiré analysis, reactive masks and disocclusion rejection, automatic texture mip-bias compensation under upscaling, and Adaptive Dynamic Resolution Scaling (DRS).
- **Spatial & Hardware Anti-Aliasing:** 3-pass SMAA v2.8 (edge detection, blending weights, neighborhood blend) for ghosting-free static sharpness, single-pass post-tonemap FXAA, and 4× hardware MSAA / MSAA+FXAA on Forward views.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| Temporal Anti-Aliasing & Supersampling | Brian Karis, *High-Quality Temporal Supersampling*, ACM SIGGRAPH 2014 Course: Advances in Real-Time Rendering in Games | SIGGRAPH Course |
| Variance Clipping & Temporal Super-Sampling | Marco Salvi, *Temporal Super-Sampling*, GDC 2016 (YCoCg color-space moment/variance clamping) | GDC Talk |
| History Resampling & Reconstruction | Edwin Catmull & Raphael Rom, *A Class of Local Interpolating Splines*, 1974 (bicubic Catmull-Rom 5-tap history reconstruction); Claude E. Duchon, *Lanczos Filtering in One and Two Dimensions*, Journal of Applied Meteorology, 1979; J. H. Halton, *On the Efficiency of Certain Quasi-Random Sequences of Points*, Numerische Mathematik, 1960 | Academic Papers |
| SMAA v2.8 | Jorge Jimenez, Jose I. Echevarria, Tiago Sousa & Diego Gutierrez, *SMAA: Enhanced Subpixel Morphological Antialiasing*, Computer Graphics Forum (Eurographics 2012), 31(2), 355–364; [iryoku/smaa](https://github.com/iryoku/smaa) (BSD-2-Clause; mandatory notice preserved in [NOTICE](NOTICE)) | Academic Paper / BSD-2-Clause |
| FXAA | Timothy Lottes, *FXAA*, NVIDIA White Paper, 2009 / FXAA 3.11, 2011; WGSL edge-search adaptation referencing [Three.js](https://github.com/mrdoob/three.js) (MIT) | White Paper / MIT |

---

<a id="water-fluid"></a>
### 2.9 Single-Layer Water, Spectral Ocean FFT, Shallow Fluid & Buoyancy

**Owning package:** [Water](packages/water/README.md)

**Implemented mechanics:**
- **Single-Layer Water (SLW) Optics:** Beer-Lambert exponential absorption and dual-path transmittance, Henyey-Greenstein / Schlick phase single-scattering, guard-clamped bilateral opaque-depth refraction, total-internal-reflection underwater underside optics, C1 overlapping near/far detail normals with Toksvig/LEADR roughness conservation, shoreline/crest/simulation foam, and SSBO-backed 3D OBB exclusion volumes.
- **Wave Synthesis:** deep-water Gerstner trochoidal wave synthesis (with modular large-world coordinate tiling for `f32` phase stability) and GPU Radix-2 Stockham FFT spectral ocean synthesis using directional Phillips / JONSWAP wind-wave spectra.
- **Conservative Shallow-Water Fluid Simulation:** 2D staggered Marker-and-Cell (MAC) shallow-water equations (SWE) with semi-Lagrangian monotonic bicubic advection, upwind Manning friction, conservative flux-limited depth integration, rigid SDF collider displacement, and baked river flowmaps.
- **Buoyancy & Spline/Quadtree Water Geometry:** Archimedes displaced spherical-cap pontoon buoyancy with minimum-variance Lagrange-multiplier support weights and linear/quadratic hydrodynamic drag; Fritsch-Carlson monotone piecewise cubic Hermite splines with Shoemake SQUAD quaternion framing and 5-point Gauss-Legendre arc-length parameterization; CDT / Clipper2 polygon meshing and CPU quadtree water meshing with continuous camera-distance vertex morphing.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| Gerstner Trochoidal Ocean Waves | Alain Fournier & William T. Reeves, *A Simple Model of Ocean Waves*, Proceedings of ACM SIGGRAPH 1986, 75–84 | Academic Paper |
| Spectral Ocean FFT & Wave Spectra | Jerry Tessendorf, *Simulating Ocean Water*, ACM SIGGRAPH 2001 / 2004 Course Notes (Phillips directional spectrum & Stockham/Cooley-Tukey FFT); K. Hasselmann et al., *Measurements of Wind-Wave Growth and Swell Decay during the Joint North Sea Wave Project (JONSWAP)*, Deutsche Hydrographische Zeitschrift, A12, 1973 | SIGGRAPH Course / Oceanography Paper |
| Shallow-Water Fluid Simulation | Francis H. Harlow & J. Eddie Welch, *Numerical Calculation of Time-Dependent Viscous Incompressible Flow of Fluid with Free Surface (MAC)*, Physics of Fluids 8(12), 1965; Jos Stam, *Stable Fluids*, ACM SIGGRAPH 1999; Nuttapong Chentanez & Matthias Müller, *Real-Time Simulation of Large Bodies of Water with Small Scale Details*, Eurographics/ACM SIGGRAPH SCA 2010 | Academic Papers |
| Participating Water Optics & Pool Reference | Beer-Lambert transmittance law; L. G. Henyey & J. L. Greenstein (1941) / C. Schlick phase approximations; pool demo shader referencing [evanw/webgl-water](https://github.com/evanw/webgl-water) (MIT) | Physics / MIT |
| Monotone Splines, Framing & Polygon Meshing | Frederick N. Fritsch & Ralph E. Carlson, *Monotone Piecewise Cubic Interpolation*, SIAM Journal on Numerical Analysis 17(2), 238–246, 1980; Ken Shoemake, *Animating Rotation with Quaternion Curves* (SIGGRAPH 1985 / 1987 SQUAD); [AngusJohnson/Clipper2](https://github.com/AngusJohnson/Clipper2) (BSL-1.0) | Academic Papers / BSL-1.0 |
| Hydrostatic Pontoon Buoyancy | First-principles Archimedes displaced spherical-cap volume integration, Lagrange-multiplier minimum-variance support weights, and quadratic hydrodynamic drag in SI units | First-Principles Physics |

---

<a id="simulation-modeling"></a>
### 2.10 GPU VFX, Terrain, Physics, Navigation, Animation & Procedural Modeling

**Owning packages:** [VFX](packages/vfx/README.md) · [VFX Compiler](packages/vfx-compiler/README.md) · [Terrain](packages/terrain/README.md) · [Physics](packages/physics/README.md) · [Rapier 3D](packages/physics-rapier3d/README.md) · [Geometry](packages/geometry/README.md) · [NavMesh Feature Doc](packages/geometry/features/navigation-navmesh.md) · [Animation](packages/animation/README.md) · [Modeling](packages/modeling/README.md) · [Modeling Kernel](packages/modeling-kernel/README.md)

**Implemented mechanics:**
- **GPU VFX:** GPU compute `vfx_spawn` / `vfx_update` particle simulation and indirect rendering for billboards, instanced meshes, ribbons, trails, and beams; declarative `VfxForceField`s (gravity, drag, vortex, attractor/repulsor, wind turbulence), scene-SDF collision, and water-grid particle emission.
- **Terrain:** bounded finite XZ heightfield terrain with continuous screen-size subsection LOD, $2^k - 1$ vertex morphing, coarser-neighbor edge stitching, multi-layer PBR weight/height/ID splatting with triplanar steep-slope projection and macro anti-tiling, GPU-baked layer texture arrays, and synchronized Rapier static heightfield collision.
- **Physics:** rigid-body dynamics, joints, continuous ray/shape queries, derived mesh/hull/heightfield/voxel colliders, and `moveAndSlide` kinematic character controller backed by Dimforge Rapier 3D & Parry WASM/SIMD and native builds.
- **Navigation:** build-time Recast voxel heightfield NavMesh baking (`@forgeax/engine/import/navigation-bake`) and runtime convex-polygon A* / funnel corridor pathfinding (`project`, `ground`, `findPath`). Agent steering and local crowd avoidance remain game-owned logic consuming corridor waypoints.
- **Animation & Skinning:** Linear Blend Skinning (LBS), rigid-bone single-matrix vertex compaction, Dual-Quaternion Skinning (DQS) in shared 16-float palette slots, clip blend spaces, layered masks, morph targets, analytical two-bone & constrained iterative chain/CCD IK, curve-driven Spline IK, secondary spring-bone dynamics, and BLAKE3 UUIDv8 target binding.
- **Procedural Modeling:** Rust/WASM manifold half-edge (B-Rep) n-gon editable mesh kernel, composable stateless `Solid` CSG booleans, bevel/chamfer/fillet/shell/sweep/loft, Catmull-Clark subdivision, NURBS curves and surfaces, 2D geometric constraint sketch solving, Constrained Delaunay Triangulation (CDT), UV projection/unwrapping/packing, high-to-low CPU/GPU texture baking, and canonical FXEM serialization.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| GPU Compute Particle & Ribbon Simulation | Gareth Thomas, *Compute-Based GPU Particle Systems*, GDC 2014 (AMD); indirect-draw GPU particle compaction, ribbon/trail strip generation, and vector-field advection | GDC Talk |
| Continuous Morphing Heightfield Terrain LOD | Filip Strugar, *Continuous Distance-Dependent Level of Detail for Rendering Heightmaps (CDLOD)*, Journal of Graphics, GPU, and Game Tools (JGT), 14(4), 57–74, 2009 (continuous vertex morphing & neighbor stitching concepts applied to ForgeAX bounded terrain subsections) | Academic Paper |
| Rigid-Body & Character Physics | [Dimforge Rapier & Parry](https://github.com/dimforge/rapier) ([parry](https://github.com/dimforge/parry), Apache-2.0) — impulse-based rigid-body solver, BVH broadphase, GJK/EPA narrowphase, and swept character queries | Apache-2.0 |
| NavMesh Baking & Corridor Pathfinding | Mikko Mononen, [Recast & Detour](https://github.com/recastnavigation/recastnavigation) (Zlib; integrated via `@recast-navigation` for build-time voxel NavMesh generation); Peter E. Hart, Nils J. Nilsson & Bertram Raphael, *A Formal Basis for the Heuristic Determination of Minimum Cost Paths (A\*)*, IEEE Trans. SSC, 1968; D. T. Lee & F. P. Preparata, *Euclidean Shortest Paths in the Presence of Rectilinear Barriers* (funnel algorithm, 1984). *(For game-level crowd avoidance built atop corridor paths, see Jur van den Berg et al., Reciprocal n-Body Collision Avoidance / ORCA, ISRR 2011.)* | Zlib / Academic Papers |
| Skeletal Skinning & Inverse Kinematics | Ladislav Kavan, Steven Collins, Jiří Žára & Carol O'Sullivan, *Skinning with Dual Quaternions*, ACM I3D 2007 & ACM TOG 27(4), 2008; Li-Chun Tommy Wang & Chih-Cheng Chen, *A Combined Optimization Method for Solving the Inverse Kinematics Problems of Mechanical Manipulators (CCD)*, IEEE Trans. Robotics and Automation 7(4), 1991; Andreas Aristidou & Joan Lasenby, *FABRIK: A Fast, Iterative Solver for the Inverse Kinematics Problem*, Graphical Models 73(5), 2011 | Academic Papers |
| Half-Edge B-Rep, Subdivision, NURBS & CDT | Lutz Kettner, *Using Generic Programming for Designing a Data Structure for Polyhedral Surfaces*, Computational Geometry 13(1), 65–90, 1999; Edwin Catmull & James Clark, *Recursively Generated B-Spline Surfaces on Arbitrary Topological Meshes*, CAD 10(6), 1978; Les Piegl & Wayne Tiller, *The NURBS Book* (2nd ed.), Springer, 1997; L. Paul Chew, *Constrained Delaunay Triangulations*, Algorithmica 4, 1989; Jonathan Richard Shewchuk, *Triangle: Engineering a 2D Quality Mesh Generator and Delaunay Triangulator*, WACG 1996 | Academic Papers / Textbook |

---

<a id="ui-assets-xr"></a>
### 2.11 UI, 3D Text, Audio, Asset Formats, Compression & Cross-Platform / XR

**Owning packages:** [UI](packages/ui/README.md) · [Blitz UI](packages/ui-blitz/README.md) · [Font](packages/font/README.md) · [Audio](packages/audio/README.md) · [glTF](packages/gltf/README.md) · [FBX](packages/fbx/README.md) · [Mesh I/O](packages/mesh-io/README.md) · [Image](packages/image/README.md) · [Codec](packages/codec/README.md) · [Pack](packages/pack/README.md) · [Input](packages/input/README.md) · [XR](packages/xr/README.md) · [WeChat](packages/platform-wechat/README.md) · [Native Runtime](packages/native-runtime/README.md)

**Implemented mechanics:**
- **Portable HTML/CSS UI & 2D Vector GPU Rendering:** single HTML/CSS/TypeScript UI authoring profile running on native browser Shadow DOM or headless WASM/native Blitz (`Stylo` CSS cascade, `Taffy` Flexbox/Grid layout, `Parley` text shaping, `Vello` GPU sparse-strip vector rendering) on WeChat Mini Games and native Desktop/Mobile/XR hosts.
- **3D Text & Signage:** build-time `.ttf` to Multi-Channel Signed Distance Field (MSDF) glyph atlas baking with `fwidth` median-of-three antialiasing (`GlyphText`), plus Worker-safe `OffscreenCanvas` PBR signage textures.
- **Spatial Audio:** realm-neutral ECS audio intents and deterministic `SoundCue` pools paired with Host-owned W3C Web Audio playback, equal-power 3D panning, directional cones, acyclic bus/send mixing graphs, and PCM16 RIFF/WAV streaming.
- **Asset Formats, Codecs & Input:** Khronos glTF 2.0 / GLB (`KHR_*` material extensions), `ufbx` WASM FBX importer, OBJ/STL/SVG mesh exchange, PNG/JPEG/WebP/HDR/EXR/TIFF/KTX2 decoding, Basis Universal GPU texture transcoding/encoding, Google Draco mesh compression, Zstandard binary supercompression, `SDL_GameControllerDB` gamepad mappings, and deterministic GUID-addressed `ScriptablePack` cooking.
- **Graphics APIs, Cross-Platform Hosts & XR:** W3C WebGPU / WGSL via unified Rust `wgpu` across browser WebGPU, WebGL2 fallback, WeChat Mini Games, and native Desktop/Mobile (Metal / DX12 / Vulkan / GLES); vendor-neutral OpenXR 1.1 Full-Space ECS core with single-pass multiview stereo, Reverse-Z depth layers, Quad UI layers, and Actions/Hands.

| Topic | Public Reference | Type / License |
|:--|:--|:--|
| Headless HTML/CSS UI & GPU Vector Rendering | [DioxusLabs/blitz](https://github.com/DioxusLabs/blitz) (Apache-2.0 OR MIT), [DioxusLabs/anyrender](https://github.com/DioxusLabs/anyrender) (Apache-2.0 OR MIT), [DioxusLabs/taffy](https://github.com/DioxusLabs/taffy) (MIT OR Apache-2.0), [linebender/parley](https://github.com/linebender/parley) (Apache-2.0 OR MIT), [linebender/vello](https://github.com/linebender/vello) (Apache-2.0 OR MIT), and [servo/stylo](https://github.com/servo/stylo) (MPL-2.0; source availability in [NOTICE](NOTICE)) | Permissive OSS / MPL-2.0 |
| Multi-Channel Signed Distance Fields (MSDF) | Viktor Chlumský, *Shape Decomposition for Multi-Channel Distance Fields*, Master's Thesis, Czech Technical University in Prague, 2015 | Academic Thesis |
| Spatial Web Audio | [W3C Web Audio API Specification](https://www.w3.org/TR/webaudio/) | Open Specification |
| 3D Asset & Image Container Formats | [Khronos glTF 2.0 Specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html); [Khronos KTX 2.0 Specification](https://registry.khronos.org/KTX/specs/2.0/ktxspec.v2.html); [ufbx](https://github.com/ufbx/ufbx) (MIT OR Unlicense); [TinyEXR](https://github.com/syoyo/tinyexr) / OpenEXR (BSD-3-Clause); [UTIF.js](https://github.com/photopea/UTIF.js) (MIT) | Open Specs / Permissive OSS |
| Geometry, Texture & Binary Compression | [BinomialLLC/basis_universal](https://github.com/BinomialLLC/basis_universal) (Apache-2.0); [google/draco](https://github.com/google/draco) (Apache-2.0); [zeux/meshoptimizer](https://github.com/zeux/meshoptimizer) (MIT); [facebook/zstd](https://github.com/facebook/zstd) (BSD-3-Clause elected); [101arrowz/fflate](https://github.com/101arrowz/fflate) (MIT) | Permissive OSS |
| Input Mappings & Fonts | [mdqinc/SDL_GameControllerDB](https://github.com/mdqinc/SDL_GameControllerDB) (Zlib); [notofonts/noto-cjk](https://github.com/notofonts/noto-cjk) Noto Sans SC (OFL-1.1) | Zlib / OFL-1.1 |
| Graphics & XR Platform Specifications | [W3C WebGPU Specification](https://www.w3.org/TR/webgpu/); [W3C WGSL Specification](https://www.w3.org/TR/WGSL/); [Khronos OpenXR 1.1 Specification](https://registry.khronos.org/OpenXR/specs/1.1/html/xrspec.html); [gfx-rs/wgpu](https://github.com/gfx-rs/wgpu) (Apache-2.0 OR MIT) | Open Specs / Apache-2.0 OR MIT |

---

<a id="attribution-summary"></a>
## 3. Open-Source Attribution & Licensing Boundaries

ForgeAX Engine is licensed under [Apache-2.0](LICENSE). Third-party copyright notices, adapted file scopes, upstream URLs, and MPL-2.0 source-code availability pointers for linked CSS/styling crates are maintained in [NOTICE](NOTICE), with upstream license texts archived under [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES/README.md).

- **Permissive open-source components** (MIT, Apache-2.0, BSD-2-Clause / BSD-3-Clause, Zlib, BSL-1.0, OFL-1.1) are attributed in [NOTICE](NOTICE) and [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES/README.md).
- **MPL-2.0 covered components** (Servo `stylo` and companion CSS parser crates linked in native/WASM Blitz UI builds, plus `lightningcss` as a build-time dev-server dependency) remain under MPL-2.0 with pinned public source links in [NOTICE](NOTICE), while independent ForgeAX Engine files remain under Apache-2.0.
- **Repository governance:** Source attribution, third-party license metadata, and contribution conventions are documented in [AGENTS.md](AGENTS.md) and [NOTICE](NOTICE).
- **IP & attribution contact:** Because this free open-source engine is largely developed by AI agents under human direction and not every line is manually audited by humans, rights holders who notice any potential IP concern or missing attribution are invited to open a GitHub issue or contact **forgeax@outlook.com** for prompt remediation.
