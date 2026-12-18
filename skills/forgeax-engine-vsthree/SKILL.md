---
name: forgeax-engine-vsthree
description: Controlled A/B visual quality, token, and latency benchmark comparing ForgeAX native APIs against @forgeax/engine/three. Use when measuring visual ceiling and authoring efficiency across Engine iterations.
---

# ForgeAX Native vs Three.js Visual A/B Benchmark

[Simplified Chinese](SKILL.zh-CN.md)

Use this skill to run a fair, repeatable, blind-reviewed A/B experiment comparing **ForgeAX Engine native authoring** against **`@forgeax/engine/three`** on the same high-ceiling 3D visual scene brief, diagnose the concrete root causes behind visual or efficiency gaps, and verify whether Engine improvements actually close or invert the gap in a matched Round 2 run.

## 1. Control the baseline before launching agents

Keep every variable outside the rendering paradigm identical so blind scores and token/time measurements reflect real Engine differences rather than setup noise:

1. **Workspace isolation**: Create a fresh directory outside the Engine repository (e.g. `~/projects/forgeax-visual-ab/<run-id>/`) with two sibling projects:
   - `arm-three`
   - `arm-native`
2. **Neutral template**: Scaffold both projects with `--template empty` (never `game-3d`, which pre-populates native scene/camera/UI packs):
   ```bash
   forgeax project new --root "$DIR/arm-three" --template empty --id "visual-ab-three" --name "Visual AB Three" --package-name "forgeax-visual-ab-three"
   forgeax project new --root "$DIR/arm-native" --template empty --id "visual-ab-native" --name "Visual AB Native" --package-name "forgeax-visual-ab-native"
   ```
3. **Engine version under test**: Pin both `package.json` files to the exact same `@forgeax/engine` version (either the published `@next` dist-tag for a baseline round, or the identical local candidate tarball built from the Engine worktree for a verification round). Run `pnpm install` and `pnpm exec forgeax project check` in both directories before handing off.
4. **Identical model & runtime**: Launch both arms on the same Agent CLI (`agy --dangerously-skip-permissions -i "<prompt>"`), same model, and same machine.

## 2. Standard scene brief and strict paradigm separation

Give both arms the exact same scene brief and deliverable checklist, changing **only** the rendering-path preamble:

- **Default high-ceiling benchmark scene** (or a user-specified equivalent testing the same rendering axes):
  - **Dusk After-Rain Coastal Stone Bridge, Lighthouse & Pier**: weathered stone lighthouse with glowing lantern room + warm keeper's stone cottage on a rocky headland; multi-arch stone bridge + rain-wet stone pier with puddle specular reflections, cast-iron bollards, vintage warm street lamps, wooden fishing boat/rowboat, crates and ropes; ocean waves with sunset specular, shallow-to-deep transition and coastal foam; low-angle golden-hour sun vs cool twilight sky fill, dusk sky gradient and clouds, light post-rain sea mist, HDR bloom, contact shadows and AO; coastal pines/grass and gulls.
  - **Self-contained rule**: No external model or texture downloads; all geometry and PBR textures must be procedural or come from Engine-bundled assets.
  - **Visuals-only rule**: No gameplay complexity, no HUD, no UI text, no FPS badge, no watermarks.
- **4 standardized screenshots** (`1280×720` PNG, no HUD, saved under `shots/`):
  1. `shots/shot-1-hero.png` — Wide hero establishing shot (lighthouse, bridge, pier, ocean, dusk sky).
  2. `shots/shot-2-mid.png` — Mid-range architecture & material craftsmanship (cottage, stone masonry, lamps, boat, wood).
  3. `shots/shot-3-closeup.png` — Close-up lighting & wet reflections (puddles/water sunset reflections, metal/stone detail).
  4. `shots/shot-4-aerial.png` — Elevated oblique aerial overview (headland, bridge, pier layout, ocean surface).
- **Strict paradigm separation**:
  - **`arm-three` preamble**: Must build and render the entire 3D scene through `@forgeax/engine/three` (and bundled Three addons such as `WebGPURenderer`, `EffectComposer`, etc.). Must not substitute ForgeAX native render/water/scene components.
  - **`arm-native` preamble**: Must build and render the entire 3D scene purely through ForgeAX native APIs (`@forgeax/engine/ecs`, `@forgeax/engine/scene`, `@forgeax/engine/render`, `@forgeax/engine/water`, `@forgeax/engine/vfx`, `@forgeax/engine/geometry`, `@forgeax/engine/modeling`, `@forgeax/engine/app`, `@forgeax/engine/pack/source`, native Pack/Plugin, native shaders/post-processing). Strictly forbidden from importing `@forgeax/engine/three` or any Three addons.
- **Cross-arm blindness**: Instruct both arms never to read or inspect sibling `../arm-*` directories, and to stop any dev/preview servers upon completion.

## 3. Launch and monitor parallel `agy` child sessions in Console

1. Discover the local Console (`console-mac`) and parent session ID via `forgeax-console.sh --local-auth discover` and `sessions list`.
2. Create two child sessions with `POST /api/sessions`, passing `command: "agy"`, `args: ["--dangerously-skip-permissions", "-i", prompt]`, and `parent: { consoleId, sessionId }`. (Do not pass `initialPrompt` as a positional argument for `agy`; `agy` requires `-i`.)
3. Confirm both sessions pass workspace trust and enter `workStatus: "working"` with bound `resumeId` conversation IDs. Measure wall-clock duration from the first `transcript.jsonl` event timestamp after trust confirmation to the final `PLANNER_RESPONSE` timestamp.
4. Check progress on a timer (every 3–5 minutes; avoid tight polling) until both report `workStatus: "completed"` and all 4 PNGs exist in each `shots/` folder.

## 4. Audit isolation, seal metrics, and present a blind review

Before showing any images or numbers to the reviewer:

1. **Verify paradigm isolation**:
   - Confirm `arm-native` has **zero** real imports of `@forgeax/engine/three` (`rg "@forgeax/engine/three"` in `assets/`, `src/`, `scripts/`).
   - Confirm `arm-three` renders through `@forgeax/engine/three` and does not rely on native `@forgeax/engine/render` or `@forgeax/engine/water`.
2. **Verify screenshot integrity**: Check all 8 PNGs are `1280×720`, non-blank, free of HUD/watermarks/identifying text, and visually inspected by the coordinator.
3. **Extract exact transcript metrics** from each session's `transcript.jsonl` (keep sealed until after blind scoring):
   - Wall-clock duration (`endedAt - startedAt`)
   - Planner step count (`type === "PLANNER_RESPONSE"`)
   - `input_tokens` (uncached input), `cache_read_tokens`, `output_tokens`, and total tokens
   - Tool-call breakdown: `read_file` total vs Engine `skills/`/`docs` reads, `write_file`/`edit_file` count, `run_command` count, and failed command count
4. **Cryptographically randomize A/B labels**: Randomly map `{arm-three, arm-native}` to `Work A` / `Work B`, copy all 8 PNGs into anonymized `blind-review/work-A/` and `blind-review/work-B/` folders, save the sealed key + metrics JSON separately, and generate a side-by-side `blind-review/index.html` gallery.
5. **Enforce strict blindness**: Do **not** reveal which arm finished first, how long either arm took, or token counts before the reviewer gives their blind verdict and visual critique.

## 5. Unseal, attribute root causes, and iterate Engine

Once the reviewer delivers their blind verdict:

1. **Unseal results**: Present the A/B mapping, side-by-side table of wall-clock time, steps, uncached input / cache_read / output / total tokens, and tool/doc-read counts.
2. **Separate root causes into two buckets** (backed by transcript logs, `harbor.pack.ts` / scene code, and Engine source/RHI capture):
   - **Engine rendering & default-cohesion gaps**: e.g., atmosphere/IBL orientation or sky-to-object color coupling, horizon fog/aerial perspective blending, water shadow/reflection/boundary artifacts, cloud-lighting mismatch.
   - **Agent API & authoring friction**: e.g., cold-frame timeout faults (`frameTimeoutMs`), silent CLI/parameter rejections (`dev look --cameras` units, clamped vs dropped cloud parameters), boilerplate-heavy subsystem setup (such as Cloud `cloud.wgsl` + material/instance plumbing or Ocean `WaterZone`/`WaterBody`/`WaterWaveSet`/`buildWaterMaterialFamily` wiring), or fragmented docs forcing 10+ skill reads.
   - **Subsystem authoring-difficulty audit**: explicitly inspect major visual subsystems (e.g., Clouds, Ocean/Water, Atmosphere/Fog) in the native arm's code and measure boilerplate line count, manual GUID/shader/texture plumbing, and friction points to identify structural simplification opportunities.
   - Keep one-off scene-layout mistakes by an Agent (e.g., placing a lamp in the middle of a path) clearly separated from systematic Engine gaps.
3. **Propose a converged, minimal Engine improvement plan** targeting the owning packages (`packages/render`, `packages/shader`, `packages/water`, `packages/app`, `packages/devkit`, `skills/`):
   - Prefer fixing defaults, validation errors, authoring ergonomics, and cohesion at the owning layer over adding wrapper abstractions.
   - **Pure-information Skill boundary & slimming**: Engine skills must supply concise, accurate factual contracts (units, ranges, defaults, built-in `EngineContent` / `WaterContent` GUIDs, failure modes, verified examples under `packages/engine/examples/`) — **never** prescribe how a user or Agent should compose or style a scene. During each optimization cycle, slim bloated consumer skills by cutting internal-repo history/CI prose and prescriptive recipes while filling factual gaps.
   - **Mandatory `rhi-debug` GPU readback proof & Dawn/Lavapipe awareness**: When screenshots expose visual artifacts (dark seams, glowing shadowed bands, clipping, missing reflections, unexpected tint), capture a real `.rhitape` with single-threaded capture flags (`forgeax dev start --headless true --workers '{"engine":false,"render":false,"kernels":false}' --rhi-capture true` then `forgeax rhi capture`), replay from the Engine worktree, and verify **actual GPU uniforms** (`rhi read` on `u_view` / `u_mat` / `extra[...]`) and before/after pass target crops (`rhi summary` / `rhi inspect` / `rhi read`) instead of guessing. Verify every shader/pipeline fix on real Metal/Vulkan Dawn GPU tests (`vitest run --project dawn`), and avoid heavy unrolled `textureLoad` loops inside deferred mega-shaders that blow software Vulkan (`Lavapipe`/`llvmpipe`) cold-JIT compile budgets in CI browser shards (prefer hardware comparison ops such as `shadow_sample_compare_2d_array` / `textureSampleCompareLevel` where available).
4. **Verify via three distinct modes (do not conflate their purposes)**:
   - Build and pack a fresh local `@forgeax/engine` tarball from the improved worktree.
   - **Mode A — In-place upgrade on the original native session (unguided AI upgrade test)**: Hand the newly packed `@forgeax/engine` tarball back to the **original `arm-native` (`Work A`) session** to upgrade `@forgeax/engine` and iterate on its existing scene.
     - **Strict zero-coaching rule**: The coordinator must **not** edit the game project itself and must **not** give any design hints, visual critiques, or tuning instructions to the child session — state **only** the new Engine version/tarball path and the upgrade/optimization task so the improvement genuinely reflects Engine + factual-skill gains.
   - **Mode B — Matched fresh A/B blind round (end-to-end AI authoring benchmark)**: Scaffold fresh `--template empty` sibling projects pinned to the new local `@forgeax/engine` tarball (or newly merged `main` pack), launch two new parallel `agy` sessions on the exact same scene brief, and compare blind visual scores, wall-clock time, and token cost before vs after.
   - **Mode C — Capability-ceiling direct tuning & Engine bug triage (engine ceiling verification)**: When the explicit goal shifts from testing unguided AI authoring to proving whether ForgeAX Engine itself can match or exceed the Three.js visual ceiling, the coordinator may directly tune materials, lighting, atmosphere, and scene parameters on `arm-native` (still strictly forbidding `@forgeax/engine/three` imports) to strip away scene-authoring noise and classify every remaining visual defect into either a **material/lighting parameter issue** or a **true Engine rendering bug / capability gap** fixed strictly against UE source.
5. **Automated blank-context subagent blind review loop (100-point rubric)**:
   - For fast, repeatable scoring across intermediate engine versions (`vN → vN+1`), anonymize the 8 `1280×720` PNGs into flat paths (`entry-1/shot-1..4.png`, `entry-2/shot-1..4.png`) with a freshly randomized A/B order each round and zero repo/engine metadata hints.
   - Launch a fresh blank-context read-only `research` subagent instructed to read ONLY those 8 PNGs and score both entries on a fixed 100-point rubric:
     1. Composition & Silhouette (15 pts)
     2. Lighting, Shadows & Reflections (20 pts)
     3. PBR Materials, Wetness & Micro-Detail (20 pts)
     4. Water & Shoreline Realism (15 pts)
     5. Atmosphere, Sky, Clouds & Dusk Mood (15 pts)
     6. Image Cleanliness, Anti-Aliasing & Artifact-Free Finish (15 pts)
   - Pair the rubric scores with per-shot `/10` ratings, concrete pixel-region strengths/flaws, and a side-by-side HTML comparison page (`compare-vN.html`) including 2× nearest-neighbor diagnostic crops of the fixed defects.
6. **Engine PR & CI closure gate**:
   - Before pushing Engine fixes for PR, sync with latest `origin/main` and pass local `ci-core` static gates (`check:code-file-lines`, `check:function-complexity`, `check:public-api`, `check:runtime-boundaries`, `lint:grep`, `lint`, `skills:check`) plus targeted unit and Dawn GPU suites.
   - Monitor GitHub Actions until all required shards (`ci-core`, `WebGPU compatibility`, `vitest-dawn`, `vitest-browser`, `unit-tests`, `view-integration`, `smoke-fleet`, `shared-inputs-browser`) are 100% green, then squash-merge cleanly.
7. **Continuously evolve this skill**: Whenever new workflow constraints, audit axes, or verification modes are established during an iteration, record them back into `skills/forgeax-engine-vsthree/SKILL.md` and `SKILL.zh-CN.md` so future runs remain reproducible.
