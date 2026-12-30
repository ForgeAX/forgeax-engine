<!-- LANG-SWITCH -->
**Language**: **English** · [简体中文](README.zh-CN.md)

<p align="center">
  <img src="packages/app/src/forgeax-logo.svg" width="96" alt="Tiangong ForgeAX Engine" />
</p>

<h1 align="center">ForgeAX Engine</h1>

<p align="center">
  <strong>A TypeScript engine for AI agents building 3D games.</strong>
</p>

<p align="center">
  Build the parts that make your game unique.<br/>
  Reuse the renderer, simulation, asset pipeline and tools where they help.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <a href="https://github.com/ForgeAX/forgeax-engine/actions/workflows/public-source.yml"><img src="https://github.com/ForgeAX/forgeax-engine/actions/workflows/public-source.yml/badge.svg" alt="CI" /></a>
  <a href="https://forgeax.github.io/"><img src="https://img.shields.io/badge/docs-forgeax.github.io-brightgreen.svg" alt="Docs" /></a>
  <img src="https://img.shields.io/badge/TypeScript-ESM-3178c6.svg" alt="TypeScript ESM" />
  <img src="https://img.shields.io/badge/rendering-WebGPU-ff6a00.svg" alt="WebGPU" />
</p>

<p align="center">
  <a href="#made-with-forgeax">Showcase</a> ·
  <a href="#features">Priorities</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#ai-efficiency">AI efficiency</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#explore">Explore</a>
</p>

[**ForgeAX Engine principles**](PRINCIPLES.md) · When an AI can write a custom implementation for every game, why build an engine?

> [!IMPORTANT]
> **Can a game change one thing and keep the rest?** A project should be able to write its own movement rules and still query the physics world, or animate vertices and keep the same shadows. We judge an extension by what the game can reuse and what it must give up.

<a id="made-with-forgeax"></a>
## Made with ForgeAX

Games built on the engine, authored through the `forgeax` CLI and an AI-first workflow.

<table>
  <tr>
    <td width="50%" align="center">
      <a href="https://forgeax.github.io/games/tiangong-warframe/"><img src="https://forgeax.github.io/assets/games/covers/tiangong-warframe.jpg" alt="Tiangong Warframe" width="100%" /></a><br/>
      <strong>Tiangong Warframe</strong> · Mecha action / 3D
    </td>
    <td width="50%" align="center">
      <a href="https://forgeax.github.io/games/ai-weapon-spirit/"><img src="https://forgeax.github.io/assets/readme/games/ai-weapon-spirit.jpg" alt="My AI Companion Can't Be an Ancient Weapon Spirit!" width="100%" /></a><br/>
      <strong>My AI Companion Can't Be an Ancient Weapon Spirit!</strong> · ARPG / 3D
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="https://forgeax.github.io/games/go-karts/"><img src="https://forgeax.github.io/assets/readme/games/go-karts.jpg" alt="Pet Go-Karts" width="100%" /></a><br/>
      <strong>Pet Go-Karts</strong> · Racing / 3D
    </td>
    <td width="50%" align="center">
      <a href="https://forgeax.github.io/games/brotato-v2/"><img src="https://forgeax.github.io/assets/readme/games/brotato-v2.jpg" alt="Rotten Farm" width="100%" /></a><br/>
      <strong>Rotten Farm</strong>
    </td>
  </tr>
</table>

<p align="center"><a href="https://forgeax.github.io/showcase/">Browse the full showcase →</a></p>

<a id="features"></a>
## What we invest in

ForgeAX focuses on 3D games. Agents write game-specific behavior in the project. The engine concentrates on work that benefits from shared algorithms, hardware testing and reliable operation across games.

| Priority | What it gives a game |
|:--|:--|
| **Visual quality** | Programmable [materials and shaders](packages/shader/README.md), lighting, shadows and effects. A custom look should carry through depth, shadows and motion. |
| **Performance** | More moving content at the same quality. Measure completed frames, slow frames and memory, including the cost of finding changes. |
| **Assets** | Import models, generate geometry in code and [create content during play](packages/assets-runtime/README.md#content-created-during-play). Use [Pack](packages/pack/README.md) for content that needs repeatable builds. |
| **Physics** | [3D simulation and spatial queries](packages/physics/README.md) that games can use independently of character controls and movement rules. |
| **Cross-platform delivery** | Build for a browser, WeChat Mini Game or native host. Inspect the active capabilities and verify output on the target device. Support varies by backend and feature. |
| **View** | An optional visual workspace for people to inspect assets, scenes and runs. The goal is to point an agent at an exact result and compare revisions. |

**Openness, reliability and observability** apply across all six. Games choose their own networking and server architecture. The engine keeps shared work inspectable through the CLI without requiring View. Check package contracts for the exact capabilities and limits of your version.

<a id="get-started"></a>
## Get started

With Node.js and pnpm available, install the latest stable release of Engine, create a project and start development.

```bash
npm install -g @forgeax/engine
forgeax project new my-game --template game-3d
cd my-game
forgeax dev start
```

To try upcoming changes, install the development channel with `npm install -g @forgeax/engine@next`.

For a visual workspace, run `forgeax project view --json` in the project and open the returned URL. Project creation installs `AGENTS.md`, `CLAUDE.md`, and project-local skills — open your AI coding CLI (Claude Code, Codex, Antigravity, etc.) **inside `my-game/`** so rules and skills load automatically. Call `Skye` (`/skye`) whenever you want a direct, plain-language engine representative to diagnose your project or advise on engine capabilities and limits.

To reproduce a specific setup, install the exact version from its release notes.
See the [Engine package guide](packages/engine/README.md#create-a-project) for
local package testing.

`game-3d` is a third-person reference; `empty` is a minimal start. Read the generated README and skills, then see [Engine](packages/engine/README.md) and the [CLI guide](packages/devkit/features/devkit-cli-workflow.md).

<details>
<summary>Run and verify</summary>

```bash
pnpm exec forgeax help --tree --json
pnpm exec forgeax project check
pnpm exec forgeax dev status --json
pnpm exec forgeax dev capture --json
pnpm exec forgeax dev stop --json
pnpm exec forgeax project test
pnpm exec forgeax project package --format web-zip
```

Observations carry a `revision`; captures return PNG and report references. For entity lookup, camera control, and runtime identity constraints, see [persistent live control](packages/devkit/README.md#persistent-live-control).

</details>

<details>
<summary>Build from Engine source</summary>

Toolchain versions are defined in [`.nvmrc`](.nvmrc), [`.pnpm-version`](.pnpm-version), and [`.bun-version`](.bun-version).

```bash
pnpm install
pnpm build:engine
pnpm test
```

| Scenario | Entry |
|:--|:--|
| Public source checkout | Independent public source marked by `.forgeax-public-distribution` or `.forgeax-standalone-repository` with prebuilt WASM; run the install / build commands above (or `bun fx setup`) without private submodules |
| Full contributor checkout | Clone with `--recurse-submodules` for authorized private asset access; run `pnpm build` for the complete application fleet |
| Single demo iteration | Run `pnpm build:app hello/triangle`. For acceptance see [CI operations](scripts/ci/README.md) and the [Dawn smoke roster](scripts/ci/dawn-smoke-roster.json) |

`pnpm engine:pack --output <directory>` builds the Engine npm archive under
the 64 MB compressed size limit (64,000,000 bytes). The
[authoring guide](skills/forgeax-engine-authoring/SKILL.md) covers game work.
Both local and GitHub development releases publish this package under `next`.
See the [release procedure](packages/engine/RELEASING.md).

</details>

<a id="prerequisites"></a>
## Prerequisites

- **Node.js** at the version in [`.nvmrc`](.nvmrc)
- **pnpm** at the version in [`.pnpm-version`](.pnpm-version), via Corepack (`corepack enable`)
- **Bun** at or above the version in [`.bun-version`](.bun-version)
- A **WebGPU-capable browser** (latest Chrome / Edge)

<a id="ai-efficiency"></a>
## AI efficiency

Efficiency means **verified useful work**, accounting for diagnosis and rework, context, and tool round trips.

| Capability | How it improves AI efficiency |
|:--|:--|
| **Transparent rendering** | [RHI-debug](packages/rhi-debug/README.md) records and replays self-contained frames, exposing draw/dispatch work, bindings, resources, and pixels to locate incorrect inputs |
| **Transparent runtime logic and data** | [ECS](packages/ecs/README.md) makes components, queries, and schedules explicit; [Remote](packages/remote/README.md) queries live instances to locate failures from actual state |
| **Authorable, traceable assets** | [ScriptablePack / Pack](packages/pack/README.md) generate content in TypeScript or declare it in JSON; stable GUIDs connect sources and artifacts, with repair routed through the producer |
| **Reversible plugin changes** | [Native Cordis](packages/plugin/README.md) unifies dependencies, activation, and cleanup; failed configuration updates can restore the last working Fiber |
| **Measurable performance and results** | [Profiler](packages/profiler/README.md) provides bounded CPU captures and offline comparison; [Preview](packages/devkit/src/preview/README.md), browser captures, and project tests supply runtime evidence |
| **CLI-first operation** | [DevKit](packages/devkit/README.md) unifies `forgeax` discovery, JSON input/output, and persistent instances for repeatable, composable operations |
| **Context on demand** | [Skills](skills/), package contracts, and tool descriptions reveal only the knowledge needed for the task |
| **Structured failure and recovery** | [`Result` and closed error unions](packages/types/README.md) provide codes, expectations, hints, and details; capabilities, execution tiers, and recovery state are explicit |

> [!NOTE]
> Screenshots, structural checks, and real GPU execution answer different questions. CPU captures cannot substitute for GPU performance measurements.

<details>
<summary><strong>Design principles</strong></summary>

**Keep local changes local.** Avoid duplicate state, extra lifecycles and implicit branches.

| Design principle | How ForgeAX applies it |
|:--|:--|
| **AI is the primary user** | Give agents callable operations with verifiable results. Let people inspect the same results in View |
| **One source of truth** | World owns game state, Renderer owns render projections, and source assets plus Meta own author facts; other layers consume or derive |
| **Derive from declarations** | Material `paramSchema` derives layouts; RenderGraph derives dependencies and lifetimes from accesses; project declarations generate the Catalog |
| **Compose within domain boundaries** | Physics, rendering, assets, and audio own their execution data; plugins assemble capabilities and ECS schedules frame work |
| **Native lifecycle and unified cleanup** | Cordis `Context / Entry / Fiber` manage capability existence; `inject / provide / effect` express dependencies, services, and cleanup |
| **Explicit states and failures** | Closed unions, structured errors, and reported capability absence and fallback reduce hidden branches |
| **Prepare at build time, consume at runtime** | Import, WGSL composition and reflection, and VFX compilation produce published content for runtime loading |

Read the [Engine principles](PRINCIPLES.md) for the reasoning behind these choices and the [working rules](AGENTS.md) for implementation and verification.

</details>

<a id="architecture"></a>
## Architecture

**The diagram follows an ECS game.** Its World owns simulation state. Projects using [Three.js objects](packages/three/README.md) can also submit scene changes directly to RenderKernel without duplicating their scene in ECS.

```mermaid
flowchart TB
    PROJECT["Game project<br/>forge.json · code · asset sources"]
    DEVKIT["DevKit / CLI<br/>project operations · build · inspect"]
    COOK["Build-time production<br/>import · cook · shader / VFX compilation"]
    ASSETS["AssetRegistry<br/>GUID → published content"]
    APP["App + native Cordis<br/>realm assembly · input · frame pacing · lifecycle"]
    WORLD["ECS World<br/>state · time · Update / FixedUpdate"]
    DOMAINS["Domain systems<br/>scene · animation · physics · audio intents"]
    RUNTIME["Runtime<br/>select backends and services · assemble Renderer"]
    RENDER["Render<br/>persistent projection · extract / prepare / record"]
    GRAPH["RenderGraph<br/>resource accesses · pass dependencies · lifetimes"]
    RHI["RHI<br/>opaque handles · capabilities"]
    GPU["rhi-webgpu / rhi-wgpu<br/>browser WebGPU / wgpu WASM"]
    NULL["rhi-null<br/>structural validation"]
    DEBUG["RHI-debug<br/>capture · replay · inspect"]
    PROJECT --> DEVKIT
    DEVKIT --> COOK
    COOK --> ASSETS
    DEVKIT --> APP
    APP --> WORLD
    APP --> RUNTIME
    WORLD <--> DOMAINS
    RUNTIME --> RENDER
    WORLD -->|"Change evidence and scene data"| RENDER
    ASSETS --> RENDER
    RENDER --> GRAPH
    GRAPH --> RHI
    RHI --> GPU
    RHI --> NULL
    RHI -.->|"Optional recording"| DEBUG
```

<details>
<summary><strong>Rendering and GPU</strong></summary>

| Subsystem | Key design and responsibility | Read more |
|:--|:--|:--|
| **Render / RenderGraph** | Persistent CPU projection and capability-gated GPU Scene; programmable pipelines and RenderFeatures; derived dependencies, usages, and lifetimes with raster / compute / copy passes executed in declaration order | [Render](packages/render/README.md) |
| **Shader / Material** | Schema-derived parameter and binding layouts; WGSL composition, Naga validation and reflection; runtime lookup of content-addressed compiled artifacts | [Shader](packages/shader/README.md) · [Compiler](packages/shader-compiler/README.md) |
| **GPU VFX** | GPU simulation and indirect rendering; code authoring and build-time compilation; particles, ribbons, trails, billboards, and meshes | [VFX](packages/vfx/README.md) · [VFX render](packages/vfx/src/render/README.md) |
| **RHI / Backends** | Unified Rust `wgpu` execution across native desktop/mobile/XR, browser WebGPU, and WebGL2 fallback with `.rhitape` v7 frame capture and replay | [RenderKernel](packages/render-kernel/README.md) · [RHI Debug](packages/rhi-debug/README.md) |

</details>

<details>
<summary><strong>ECS and multiple Workers</strong></summary>

[ECS World](packages/ecs/README.md) owns entities, components, relationships, resources, and time. Systems declare access and scheduling in `Update` / `FixedUpdate`. [Scene](packages/scene/README.md) owns hierarchy and transforms. Game modes use typed World resources. Renderer consumes World changes into a persistent projection.

```mermaid
flowchart LR
    HOST["Host<br/>DOM / UI · input · Web Audio · frame credit"]
    ENGINE["Engine Worker<br/>World + Renderer + Assets + game plugins"]
    KERNEL["Kernel Worker pool<br/>QuerySpan shards over shared numeric columns"]
    HOST -->|"Input and one frame credit"| ENGINE
    ENGINE -->|"Results and audio intents"| HOST
    ENGINE -->|"Eligible numeric work"| KERNEL
    KERNEL -->|"Completion barrier"| ENGINE
```

| Execution tier | Placement | Constraints and scope |
|:--|:--|:--|
| `shared` | Engine Worker plus persistent Kernel Worker pool | Requires cross-origin isolation, SharedArrayBuffer, and related capabilities; only eligible numeric work runs in parallel |
| `engine-worker` | World, Renderer, assets, and game plugins in one Worker | Host retains DOM, input, and audio; requires Worker rendering capabilities |
| `main-serial` | World and Renderer on the main thread | The direct serial execution path |
| `auto` | Selects an available tier from capabilities | Reports the actual selection and reason; explicitly requesting an unavailable tier returns an error |

> [!NOTE]
> Multiple Workers preserve **one logical World** with serial structural changes, no live-object transfer, and no split RenderGraph. Partial shared writes require World rebuild. See [App execution](packages/app/README.md#worker-execution) and the [multithreaded example](apps/hello/multithreaded-execution/README.md).

</details>

<details>
<summary><strong>Text and scripted assets</strong></summary>

**Procedural generation and parameter reuse bring content into the code workflow.** AI can generate assets in batches, edit text directly, review diffs, and validate automatically.

| Authoring form | Purpose |
|:--|:--|
| **ScriptablePack · `.pack.ts`** | Generate asset collections with functions, loops, and composition; reuse scene and geometry logic |
| **Parameterized instances** | Independent package identity, parent source, and sparse overrides for reusable variants |
| **Pack · `.pack.json`** | Declare assets, references, and instance parameters for direct field editing and diff review |
| **Imported assets and sidecars** | External glTF / FBX / image sources and metadata share the identity and cooking path |

> [!IMPORTANT]
> **Sources and artifacts are separate.** `.pack.ts` executes at build time; runtime loads cooked content by stable GUID. Textures, models, and audio can still use binary sources. Repair source inputs, then cook again. See the [Pack authoring contract](packages/pack/README.md).

</details>

<details>
<summary><strong>Game and engine plugins</strong></summary>

Game and engine plugins share native Cordis dependencies, activation, updates, and disposal.

| Plugin layer | Typical responsibility | Composition |
|:--|:--|:--|
| Project assembly | Installed plugins, configuration, and realm placement | `forge.json#roots` references one plugin asset GUID per engine / frontend / build / host root; DevKit compiles the plugin programs for native Loader activation |
| Engine plugins | Scene, input, physics, audio, and ECS capabilities | Native `inject / provide` declare dependencies and services; `effect` registers contributions and their inverses |
| Game plugins | Player movement, camera, game UI, and gameplay systems | The reference template composes child plugin assets with `mountPluginAsset` in `assets/game.pack.ts` (the engine root); the frontend root mounts game UI |

Effects unwind when their Fiber exits. ECS schedules frame work; plugin assembly stays outside hot paths. See the [plugin contract](packages/plugin/README.md) and [`game-3d` root plugin](templates/game-3d/assets/game.pack.ts).

</details>

<details>
<summary><strong>Simulation and interaction</strong></summary>

| Subsystem | Key design and responsibility | Read more |
|:--|:--|:--|
| **Physics** | Rapier 3D integrates collision queries, fixed simulation steps and pose writeback. Games choose which movement to request. | [Physics](packages/physics/README.md) |
| **Animation / Skinning** | Clip sampling, playback, skin binding and joint paths. Games decide when to change motion. | [Animation](packages/animation/README.md) · [Skinning](packages/geometry/src/skinning/README.md) |
| **Input / UI / Audio** | Frozen frame-start input snapshots; Shadow DOM UI; realm-neutral audio intents played by Host Web Audio | [Input](packages/input/README.md) · [UI](packages/ui/README.md) · [Audio](packages/audio/README.md) |

</details>

<a id="explore"></a>
## Explore

| Entry | Purpose |
|:--|:--|
| [AGENTS.md](AGENTS.md) | Design axioms, module ownership, errors, source-work rules, and verification constraints |
| [Technical References](TECHNICAL-REFERENCES.md) | Agent-first closed-loop R&D methodology and public papers, open specs, and open-source references per subsystem |
| [Engine feature discussions (Chinese)](FEATURE-REVIEW.zh-CN.md) | Current judgments, open questions and evidence for each feature under consideration |
| [Packages](packages/) | Package READMEs defining APIs, lifecycles, and capability contracts |
| [Schemas](schemas/) / [CI guide](scripts/ci/README.md) | Machine-readable contracts and verification workflows |
| [Engine skills](skills/) | Task-oriented capability discovery and operating paths |
| [Apps](apps/) / [Templates](templates/) | Examples, regression scenarios, and game starting points |

<a id="contact"></a>
## Community

- 🌐 Website — [forgeax.github.io](https://forgeax.github.io/)
- 📧 Email — forgeax@outlook.com
- 🐧 QQ group — [join here](https://qun.qq.com/certify-share/s/kRjlj8fNt7?_nsp=1)

> [!NOTE]
> The default README is English; [README.zh-CN.md](README.zh-CN.md) is the Simplified Chinese translation. Keep both versions in sync. Linked package contracts define precise capabilities and limitations.

<a id="open-source-and-ip-notice"></a>
## Open-source development & IP notice

ForgeAX Engine is a free, open-source project released under [Apache-2.0](LICENSE). A large portion of this repository is developed by AI coding agents under human direction and automated verification, and not every file or line of code is manually audited by humans.

We respect the intellectual property and open-source licenses of all third-party projects and authors. Third-party attributions and license texts are maintained in [NOTICE](NOTICE) and [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES/README.md). If you believe any file, asset, naming, or attribution in this repository infringes your rights or omits required credit, please open a GitHub issue or email **forgeax@outlook.com** — we will investigate promptly and cooperate in good faith to correct, attribute, or remove the affected material.

## License

[Apache-2.0](LICENSE).
