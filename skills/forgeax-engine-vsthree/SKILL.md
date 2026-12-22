---
name: forgeax-engine-vsthree
description: Controlled A/B visual quality, token, and latency benchmark comparing ForgeAX native APIs directly against upstream Three.js. Use when measuring visual ceiling, authoring intuition, and efficiency across Engine iterations.
---

# ForgeAX Native vs Vanilla Three.js Visual A/B Benchmark

[Simplified Chinese](SKILL.zh-CN.md)

Use this skill to run a fair, repeatable, blind-reviewed A/B experiment comparing **ForgeAX Engine native authoring** directly against **upstream vanilla `three` (Three.js itself, e.g. `three@0.187.0` with no ForgeAX compatibility layer)** on the same high-ceiling 3D visual scene brief, diagnose concrete root causes behind visual or efficiency gaps, iterate the Engine against UE 5.9 source and `rhi-debug` proof, and verify gains in subsequent unguided blind rounds.

## 1. Control the baseline before launching agents

Keep every variable outside the rendering stack identical so blind scores and token/time measurements reflect real Engine differences rather than setup noise:

1. **Workspace isolation**: Create a fresh directory outside the Engine repository (e.g. `~/projects/forgeax-visual-ab/<round-id>/`) with two sibling projects:
   - `arm-native`: ForgeAX Engine native project scaffolded from the candidate tarball's `empty` template.
   - `arm-vanilla-three`: Minimal Vite + TypeScript + upstream `three` project (e.g. `three@0.187.0`, `@types/three`, `vite`, Playwright/Chromium capture script) with **zero** `@forgeax/*` packages installed.
2. **Packing a local Engine candidate tarball**:
   - Work in an isolated Engine worktree (e.g. `.worktrees/<branch>`) with a **clean git working tree** (`pack-engine.mjs` rejects dirty checkouts).
   - If Rust/WASM crates changed upstream on `main`, refresh local WASM provenance first (`pnpm -F @forgeax/engine-render-wasm fetch-wasm`).
   - Pack with:
     ```bash
     pnpm exec node scripts/forgeax/pack-engine.mjs --version 0.8.0-vsthree.rN --output ~/projects/forgeax-visual-ab/engine-packages
     ```
3. **Neutral `arm-native` scaffolding from a local `.tgz`**:
   - Always start from the tarball's `authoring/templates/empty` (never `game-3d`, which pre-populates scene/camera/UI packs).
   - Note: `forgeax project new` installs from npm registry unless the version matches `0.0.0-` or `-local.`. For custom version tags like `0.8.0-vsthree.rN`, extract `package/authoring/templates/empty` from the `.tgz`, pin `"@forgeax/engine": "file:../../engine-packages/forgeax-engine-<version>.tgz"` in `package.json`, run `pnpm install --no-frozen-lockfile`, run `pnpm exec forgeax project init --install false` (removing any extra `@forgeax/engine-devkit` dependency if added), and verify `pnpm typecheck` + `pnpm exec forgeax project build` before handing off.
4. **Identical model & runtime**: Launch both arms on the same Agent CLI (`agy --dangerously-skip-permissions -i "<prompt>"`), same model (e.g. `Gemini 4 Neon (High)`), and same machine.

## 2. Standard scene brief, fresh themes, and strict paradigm separation

Give both arms the **exact same scene brief** and deliverable checklist, changing **only** the rendering-stack preamble:

- **High-ceiling benchmark scenes**: Rotate concrete scene subjects across rounds while keeping the core rendering stress axes covered:
  - Exterior architecture & masonry/timber/metal PBR contrast,
  - Wet ground/puddle reflections (`PlanarReflection` / `SSR` / `ReflectionProbe`),
  - Real water body (`SingleLayerWater` ocean/canal/harbor with waves & shoreline foam),
  - Volumetric clouds + physical atmosphere or night/dusk skybox + HDR lighting & color temperature contrast (warm practical lights vs cool twilight/moonlight),
  - Distance fog / aerial perspective, HDR bloom, shadows, contact shadows / AO, and crisp 3D signage/text when relevant.
- **Self-contained rule**: No external model or texture downloads; all geometry and PBR textures must be procedural or come from Engine-bundled assets (`@forgeax/engine/content`, `@forgeax/engine/water/content`).
- **Visuals-only rule**: No gameplay complexity, no HUD, no UI overlay, no FPS badge, no watermarks.
- **Strict zero-coaching rule**: Do **not** mention specific Engine classes, parameters, old skill names, or look-dev recipes in the prompt. Let `arm-native` discover capabilities organically through its installed `AGENTS.md` → `forgeax-engine-authoring` → the generated Feature Tree catalog and per-feature docs.
- **4 standardized screenshots** (`1280×720` PNG, no HUD, saved under `shots/`):
  1. `shots/shot-1-hero.png` — Wide hero establishing shot.
  2. `shots/shot-2-mid.png` — Mid-range architecture & PBR material craftsmanship.
  3. `shots/shot-3-closeup.png` — Close-up lighting, wetness, reflections & micro-detail.
  4. `shots/shot-4-aerial.png` — Elevated oblique aerial overview (layout, water, sky/horizon).
- **Strict paradigm separation**:
  - **`arm-vanilla-three` preamble**: Must build and render the entire 3D scene directly with upstream `three` (`three/addons/...` allowed, WebGLRenderer or WebGPURenderer allowed). Must not depend on ForgeAX Engine or any other game engine wrapper.
  - **`arm-native` preamble**: Must build and render the entire 3D scene purely through ForgeAX native APIs (`@forgeax/engine/<package>`, native Pack/Plugin, native shaders/post-processing). Strictly forbidden from importing `@forgeax/engine/three` or installing `three`.
- **Cross-arm blindness**: Instruct both arms never to read or inspect sibling `../arm-*` directories, and to stop any dev/preview servers upon completion.

## 3. Launch and monitor parallel `agy` child sessions in Console

1. Discover the local Console (`console-mac`) and parent session ID via `forgeax-console.sh --local-auth discover` and `sessions list`.
2. Create two child sessions with `POST /api/sessions`, passing `command: "agy"`, `args: ["--dangerously-skip-permissions", "-i", prompt]`, and `parent: { consoleId, sessionId }`. (`agy` requires `-i`, not a positional prompt.)
3. Confirm both sessions pass workspace trust and enter `workStatus: "working"` with bound `resumeId` conversation IDs. Measure wall-clock duration from the first `transcript.jsonl` event timestamp after trust confirmation to the final `PLANNER_RESPONSE` timestamp.
4. Monitor on a timer (every 3–5 minutes; never tight-poll) until both reach `workStatus: "completed"` and all 4 PNGs exist in each `shots/` folder.

## 4. Audit isolation, seal metrics, and deliver a lossless standalone blind HTML

Before showing any images or numbers to the human reviewer:

1. **Verify paradigm isolation**:
   - Confirm `arm-native` has **zero** imports of `@forgeax/engine/three` or `three`.
   - Confirm `arm-vanilla-three` has **zero** `@forgeax/*` dependencies and renders purely with upstream `three`.
2. **Verify screenshot integrity**: Check all 8 PNGs are `1280×720`, non-blank, free of HUD/watermarks/identifying text.
3. **Extract exact transcript metrics** from each session's `transcript.jsonl` (keep sealed until after blind scoring):
   - Wall-clock duration (`endedAt - startedAt`)
   - Planner step count (`type === "PLANNER_RESPONSE"`)
   - `input_tokens` (uncached input), `cache_read_tokens`, `output_tokens`, and total tokens
   - Tool-call breakdown: `read_file` total, Feature Tree reads (feature catalog and per-feature docs), any legacy skill reads, `write_file`/`edit_file` count, `run_command` count, and **failed command count**
4. **Cryptographically randomize A/B labels & embed Base64**:
   - Randomly map `{arm-vanilla-three, arm-native}` to `Work A` / `Work B`, copy all 8 PNGs into anonymized `blind-review-rN/work-A/` and `blind-review-rN/work-B/`, and save `sealed-key-and-metrics.json` separately.
   - Generate a **100% self-contained standalone HTML gallery** (`blind-review-rN/index.html`) with **all PNGs embedded as `data:image/png;base64,...` data URIs** (never external relative `file://` or `src="work-A/..."` links, which break when viewed remotely or copied).
5. **Enforce strict blindness**: Do **not** reveal which arm finished first, how long either arm took, or token counts before the reviewer gives their blind verdict and critique.

## 5. Unseal, attribute root causes, and iterate Engine

Once the reviewer delivers their blind verdict:

1. **Unseal results**: Present the A/B mapping, side-by-side table of wall-clock time, steps, uncached input / cache_read / output / total tokens, command failures, and doc-read footprint.
2. **Separate root causes into three buckets** (backed by transcript logs, scene source, and `rhi-debug` captures):
   - **True Engine rendering / shader / pipeline bugs**: e.g., broken skylight SH DC lookup for non-Atmosphere clouds, planar reflection orientation bugs, cold-start PMREM probe lag, shadow bias artifacts, fog/bloom/tonemap discrepancies.
   - **Authoring ergonomics & defaults**: e.g., missing `useTemperature`/`temperature` Kelvin light inputs, required paired defaults (`WaterZoneInput.farWaterLevelM`), cold-frame timeout faults, silent parameter drops, overly complex opt-in wiring.
   - **Feature Tree & documentation gaps**: missing minimal runnable examples, missing `EngineContent` / `WaterContent` GUID pointers, undocumented opt-in flags (`devkitAppOptions: { water: true }`), or missing feature docs.
   - Keep one-off agent layout mistakes strictly separate from systematic Engine gaps.
3. **Engine fix & documentation discipline**:
   - **Strict alignment with local UE source (UE 5.9.0)**: Inspect the local Unreal Engine 5.9 reference checkout before changing rendering, lighting, shadow, water, fog, or cloud math/shaders. Never invent ad-hoc non-physical hacks; verify every mathematical formula on unit tests and real Dawn GPU tests (`vitest run --project dawn`).
   - **Mandatory `rhi-debug` GPU proof**: When diagnosing visual artifacts, capture a `.rhitape` (`forgeax dev start --headless true --workers '{"engine":false,"render":false,"kernels":false}' --rhi-capture true` → `forgeax rhi capture`), inspect real pass bindings/uniforms/outputs (`rhi summary --passes`, `rhi inspect`, `rhi read`), and avoid heavy unrolled loops in deferred mega-shaders that blow Lavapipe/llvmpipe CI budgets.
   - **Pure-information Feature Tree docs**: Document facts (entry points, exact units/defaults/limits, built-in `EngineContent`/`WaterContent`, verified minimal usage, failure codes) inside `packages/<owner>/features/<slug>.md` registered in `schemas/engine-features.json` (where every workspace package maps 1-to-1 to a non-leaf node). Never inject prescriptive art-direction coaching.
4. **Controlled live verification before PR**:
   - Pack a fresh candidate `.tgz` (`rN+1`) and verify the fix on a **separate copy** of the native round directory (e.g. `arm-native-verify-<fix>`, never mutating the archived blind `arm-native` directory).
   - Deliver a standalone Base64 before/after HTML comparison proving the visual fix with zero console/page errors.
5. **Verification modes (do not conflate)**:
   - **Mode A (Unguided in-place upgrade)**: Hand the new `.tgz` back to the original `arm-native` session with zero design hints to measure pure Engine/doc upgrade gains.
   - **Mode B (Fresh matched blind A/B round)**: Launch two new unguided parallel sessions (`arm-native` vs `arm-vanilla-three`) on a fresh scene brief to prove end-to-end generalization.
   - **Mode C (Capability-ceiling direct tuning)**: Directly tune `arm-native` (still zero Three.js) to separate scene-parameter issues from true Engine rendering limits.
   - **Automated blank-context subagent blind review (100-point rubric)**: For rapid intermediate checks (`vN → vN+1`), run a fresh blank-context `research` subagent reading only the 8 anonymized PNGs on a 100-point rubric (Composition 15, Lighting/Shadows/Reflections 20, PBR/Wetness/Detail 20, Water/Shoreline 15, Atmosphere/Sky/Clouds 15, Cleanliness/AA 15).

## 6. Self-Evolution Manager coordination (multi-session loop)

When running continuous autonomous Engine self-evolution in `forgeax-engine`:

1. **Coordinator owns strategy, isolation, PRs, and gates**:
   - The manager session lives in `forgeax-engine`, owns the round schedule, tracks every round's sealed metrics & blind verdicts, and decides which root causes enter each PR.
   - Never switch the primary checkout's branch; isolate every Engine change in `.worktrees/<branch>` and clean up merged worktrees.
2. **Delegate parallel work to focused child sessions**:
   - **Benchmark pair**: Spawn paired parallel `agy` child sessions (`arm-native` vs `arm-vanilla-three`) in isolated sibling folders under `~/projects/forgeax-visual-ab/<round-id>/` with zero cross-arm access.
   - **Independent engineering streams**: When multiple unrelated Engine gaps surface (e.g. a rendering bug in `packages/render` vs a Feature Tree/doc/tooling improvement), spawn separate child sessions in separate `.worktrees/<branch>` worktrees so they iterate and verify in parallel without git conflicts.
   - **Blank-context blind reviewer**: Spawn a fresh read-only subagent for automated intermediate scoring before escalating finalized Base64 blind galleries to the human reviewer.
3. **Engine PR & CI closure gate**:
   - Pass all local gates before pushing (`tsc -b`, `check:feature-tree`, `check:package-readmes`, `check:public-api`, `check:public-import-examples`, `check:code-file-lines`, `check:runtime-boundaries:dist`, `skills:check`, `check:doc-links`, `lint`, plus targeted unit & Dawn GPU tests).
   - Include a concrete `WebGPU-Compatibility-Review: <decision and evidence>` line in the commit message and PR description whenever modifying render/kernel host or WebGPU-sensitive files.
   - Wait for 100% green CI across all shards (rerun confirmed transient flakes only after local proof), run `pnpm run ci:merge-candidate check --pr <num>`, squash-merge cleanly, and pack the next round's `.tgz` from merged `origin/main`.
4. **Continuously evolve this skill**: Record every new verified process improvement, pitfall, or gate back into `skills/forgeax-engine-vsthree/SKILL.md` and `SKILL.zh-CN.md`.
