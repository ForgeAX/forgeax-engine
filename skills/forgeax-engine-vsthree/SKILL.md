---
name: forgeax-engine-vsthree
description: Controlled multi-theme A/B visual quality, token, and latency benchmark comparing ForgeAX native APIs against upstream Three.js. Use when running blind visual evolution rounds, diagnosing Engine gaps, or coordinating PR/archival closure.
---

# ForgeAX Native vs Vanilla Three.js Visual A/B Benchmark

[Simplified Chinese](SKILL.zh-CN.md)

Use this skill to run fair, repeatable, blind-reviewed A/B experiments comparing **ForgeAX Engine native authoring** directly against **upstream vanilla `three` (e.g. `three@0.187.0`, with no ForgeAX compatibility layer)** on identical high-ceiling 3D visual scene briefs, diagnose visual and efficiency root causes against published physically-based graphics literature and `rhi-debug` evidence, iterate the Engine cleanly, and verify generalization in subsequent unguided blind rounds.

## 1. Control the baseline, packing, and scaffolding

Keep every variable outside the rendering stack identical so blind verdicts, timings, and token counts reflect real Engine differences:

1. **Workspace isolation**: Create a fresh directory outside the Engine repository (e.g. `~/projects/forgeax-visual-ab/<round-id>/`) with two sibling projects:
   - `arm-native`: ForgeAX Engine native project scaffolded from the candidate tarball's `empty` template.
   - `arm-vanilla-three`: Minimal Vite + TypeScript + upstream `three` project (`three@0.187.0`, `@types/three`, `vite`, Playwright capture script) with **zero** `@forgeax/*` packages installed.
2. **Packing a local Engine candidate tarball**:
   - Work in an isolated `.worktrees/<branch>` worktree with a **clean git working tree** (`pack-engine.mjs` rejects dirty checkouts).
   - In a fresh worktree, ensure submodules (`third_party/blitz`, `third_party/wgpu`) and refreshed WASM (`pnpm -F @forgeax/engine-render-wasm fetch-wasm`, plus any updated WASM crates) before building.
   - Pack with `--templates empty`:
     ```bash
     node scripts/forgeax/pack-engine.mjs --version 0.8.0-vsthree.rN --templates empty --output /tmp/engine-pack-out
     ```
   - **Tarball integrity check**: Verify `tar -tzf <tgz>` contains **0** prebuilt `api-index.json` files (never ship stale indexes) and contains `package/authoring/templates/empty/package.json`.
3. **Neutral `arm-native` scaffolding**:
   - Always extract `package/authoring/templates/empty` from the `.tgz` (never `game-3d`, which pre-populates scenes/UI).
   - Pin `"@forgeax/engine": "file:../../engine-packages/forgeax-engine-<version>.tgz"` in `package.json`, run `pnpm install --no-frozen-lockfile`, copy `node_modules/@forgeax/engine/authoring/skills` into `skills/`, run `pnpm exec forgeax project skill install --json` and `pnpm exec forgeax project skill verify --json`, and confirm no stray `@forgeax/engine-devkit` dependency was added.
4. **Browser sandbox & host timing hygiene**:
   - All non-DevKit Chromium/Playwright capture scripts (including `arm-vanilla-three`) MUST start with `chromiumSandbox: true` (only DevKit owns the single sandbox-disabled retry after a confirmed sandbox failure).
   - Do not overlap heavy local builds (`pnpm build:engine`, `vitest`, `PR-Merger` rebases) with timed A/B rounds. If sibling tracks run concurrently on the same host, mark the round and never compare absolute wall-clock timings against idle-host rounds.

## 2. Multi-theme scene brief and strict paradigm separation

Give both arms the **exact same scene brief** and deliverable checklist, changing **only** the rendering-stack preamble:

- **Standard 5-theme round**: Run **5 distinct pure-3D visual themes** per round (~2/3 environment craft + ~1/3 bespoke multi-part procedural modeling), with zero theme overlap against prior rounds. Rotate across daylight exteriors, rich botanical/foliage scenes, twilight/night wet-reflection streets, interiors/architecture, cosmic/sci-fi, and stylized subjects so wins prove broad Engine strength rather than one lighting preset.
- **Self-contained & visuals-only**: No external model/texture downloads (all geometry and PBR maps are procedural or from `@forgeax/engine/content` / `@forgeax/engine/water/content`). No gameplay, HUD, UI overlay, FPS counter, or watermark.
- **Strict zero-coaching rule**: Never mention specific Engine APIs, classes, parameters, old skill names, or look-dev recipes in the prompt. Let `arm-native` discover capabilities organically via `AGENTS.md` → `forgeax-engine-authoring` → the Feature Tree catalog and leaf docs.
- **4 standardized screenshots** (`1280×720` lossless PNG, saved under `shots/`):
  1. `shots/shot-1-hero.png` — Wide hero establishing shot.
  2. `shots/shot-2-mid.png` — Mid-range architecture, hero subject & PBR craftsmanship.
  3. `shots/shot-3-closeup.png` — Close-up lighting, surface detail, foliage/wetness & micro-craft.
  4. `shots/shot-4-aerial.png` — Elevated oblique aerial overview (layout, terrain/water, horizon/sky).
- **Strict paradigm isolation & blindness**:
  - `arm-vanilla-three` renders purely with upstream `three` (`three/addons/...`, WebGLRenderer or WebGPURenderer), zero `@forgeax/*`.
  - `arm-native` renders purely through ForgeAX native APIs (`@forgeax/engine/<package>`), strictly forbidden from importing `@forgeax/engine/three` or installing `three`.
  - Both arms are forbidden from inspecting sibling `../arm-*` folders and must stop dev/preview servers on completion.

## 3. Two-layer `5+10` orchestration, model tiering, and session retention

Scale cleanly across 5 parallel themes without bloating the Track Manager's context:

1. **Two-layer `5+10` topology**:
   - **Track Manager** (top reasoning tier) owns theme selection, tarball sealing, parent coordination, combined blind-review HTML, unsealing, forensic audits, and Engine evolution decisions.
   - **5 Theme Coordinators** (`R<N>{A..E}-Coord`, 1 per theme) each spawn and supervise their 2 paired Workers (`Native` + `Three`), handle workspace trust prompts automatically, monitor on timer/event cadence (`schedule` every 3–5 min; never busy shell sleep loops), run isolation audits, extract transcript metrics, seal `blind-key.json`, stop leftover servers, and report completion upward.
2. **Model tiering discipline**:
   - Keep **Track Managers** on the top reasoning tier.
   - Below Track Manager, split AGY CLI tiers cleanly: use a **medium ops tier** (e.g. `--model gemini-helium-medium`) for Theme Coordinators, Reviewers, Archivers, and `PR-Merger`; use a **high/xhigh creation tier** (e.g. `--model gemini-helium-xhigh`) for 3D scene creation Workers.
   - Ensure both arms of any matched comparison use the **exact same runtime and model**.
3. **Desktop `Gemini.app` (`gemini-chat`) worker track (when used)**:
   - Concurrent shared use is safe when serialized by the bridge FIFO queue (no manual exclusive lock needed).
   - Run `gemini-chat doctor` preflight, give each Coordinator its own private `--cursor` file and distinct session title prefix, pass `--mcp "Local Shell"` on Turn 1, and operate strictly on sessions created by that track.
4. **Mandatory post-archival session retention**:
   - At round sealing, ONLY stop active watches (`gemini-chat watch --stop` / coordinator timers).
   - **Retain ALL original author and coordinator sessions** (Console and Desktop) throughout blind review, follow-up questions, human feedback, and archival.
   - Close or delete **only the exact tracked session list** of that round **after** remote archival push to `forgeax-engine-evolve` is verified.

## 4. Audit isolation, seal metrics, and deliver interactive lossless blind HTML

Before showing any images or numbers to the reviewer:

1. **Verify paradigm isolation & image integrity**: Confirm 0 `three` / `@forgeax/engine/three` imports in `arm-native`, 0 `@forgeax/*` imports in `arm-vanilla-three`, and that every PNG is exact `1280×720`, non-blank, and free of HUD/watermarks/identifying text.
2. **Extract sealed metrics from each arm's `transcript.jsonl`**:
   - Wall-clock duration (`endedAt - startedAt`), **shell execution seconds** (separates CLI/build overhead from model thinking), turns, and planner steps.
   - Token breakdown (`input_tokens` uncached, `cache_read_tokens`, `output_tokens`, total tokens).
   - Tool breakdown (`read_file`, Feature Tree catalog & leaf doc reads, file edits, `run_command`, **failed command count**).
   - **Zero-prompt organic API adoption**: count which newly introduced Engine primitives, flags, and rendering features were discovered and used organically without prompt hints.
3. **Cryptographically randomize A/B per theme & build interactive Base64 HTML**:
   - Map `{arm-native, arm-vanilla-three}` to `A` / `B` independently per theme via `crypto.randomInt(2)` and store in `blind-key.json`.
   - Generate a **100% self-contained single-file blind-review HTML** (combined 5-theme gallery for full rounds, or single-theme for targeted replays) with:
     - All PNGs embedded losslessly as static `<img src="data:image/png;base64,...">` attributes in HTML (never put megabytes of PNG Base64 exclusively in an inline `<script>` dictionary, which breaks zero-JS/QuickLook/sandboxed viewers; slider/lightbox views can lazily copy `.src` from the static `<img>` elements; 0 external `file://` or relative links; 0 stack leaks outside Base64).
     - **Interactive per-theme `Select A / Select B` vote buttons**, sticky live progress tally, and a **one-click Copy results button** (with `document.execCommand('copy')` fallback so it works under `file://`).
     - Collapsible neutral scene brief (stripped of stack names) and a **full-resolution lightbox supporting `Space` A↔B flip and `←`/`→` shot navigation**.
4. **Strict blindness**: Never leak finish order, duration, or token counts before the reviewer submits their blind verdict.

## 5. Unseal, attribute root causes, dogfood, and iterate Engine

Once the reviewer delivers their blind verdict and critique:

1. **Unseal & attribute into four buckets** (backed by transcripts, scene source, and GPU captures):
   - **Rendering / shader / pipeline bugs** (lighting, exposure, tonemapping, shadows, reflections, water, fog, volumetric clouds).
   - **Authoring ergonomics, defaults & composable geometry gaps** (missing primitives, unit/axis traps, painful TRS conversions, silent parameter drops).
   - **CLI / DevKit efficiency & shell overhead** (slow cold-frame floors, CLI startup latency, `forgeax api` / `dev look` friction, repeated tool failures). Always verify suspected DevKit wall-clock regressions with a quick **idle-host control probe** on a delivered project before rewriting startup paths, so parallel multi-agent host contention is separated from true load-invariant overhead (turns, pre-code context, error-envelope bloat, redundant cold restarts).
   - **Feature Tree & documentation gaps** (missing factual contracts, unit ambiguities, missing built-in asset pointers or opt-in switches).
   - Separate one-off agent layout mistakes from systematic Engine gaps.
2. **Clean-room physically-based grounding, neutral naming & strategy deduplication**:
   - Ground rendering, lighting, exposure, scalability, water, fog, and cloud math in published graphics literature, ForgeAX architecture contracts, and verified `rhi-debug` GPU captures (never inspect or cite proprietary third-party engine source).
   - Distinguish **new-project defaults** vs **low-level kernel defaults**, **scalability preset tables** vs **manual override ranges**, and **deprecated constants** vs active runtime math.
   - When near-equivalent strategies exist, converge on **one canonical strategy** (avoid parallel duplicates while respecting published numeric/wire version boundaries) and keep public and internal identifiers, constants, presets, filenames, and comments free of third-party engine branding.
3. **Mandatory `rhi-debug` GPU proof**:
   - For visual defects or multi-pass timing, capture `.rhitape` in single-threaded headless mode (`forgeax dev start --headless true --workers '{"engine":false,"render":false,"kernels":false}' --rhi-capture true` → `forgeax rhi capture`), inspect real pass bindings, uniforms, and RT outputs (`rhi summary --passes`, `rhi inspect`, `rhi read`), and avoid deferred mega-shader loops that blow Lavapipe/llvmpipe CI budgets.
4. **Composable atomic primitives & pre-blind dogfooding**:
   - Keep domain-specific presets (such as specific botanical species) out of core Engine packages; sink only general, composable atomic primitives (e.g. ribbon shaping, watertight silhouette subdivision, frame arrays, normal transfer, scatter, batchers).
   - Before sealing a major modeling or authoring upgrade for blind A/B testing, dogfood it directly in a standalone high-coverage visual showcase on real WebGPU: inspect rendered PNGs, harvest unanimous API friction, and prune unused helpers.
5. **Pure-fact Feature Tree docs & distinct verification modes**:
   - Record only factual contracts, exact units/defaults/limits, verified minimal usage, and craft invariants in `packages/<owner>/features/<slug>.md` (1-to-1 package coverage in `schemas/engine-features.json`).
   - Do not conflate verification modes: **Mode A** (unguided in-place upgrade of an existing session), **Mode B** (fresh matched blind A/B round or verbatim-prompt replay), **Mode C** (direct capability-ceiling tuning to isolate true Engine limits), and optional **blank-context 100-point rubric screening** (Composition 15, Lighting/Reflections 20, PBR/Detail 20, Water/Environment 15, Atmosphere/Sky 15, Cleanliness/AA 15).

## 6. Autonomous `PR-Merger`, remote archival, and continuous skill evolution

1. **Autonomous `PR-Merger` sub-session**:
   - Never touch the primary checkout's branch. Run local gates in `.worktrees/<branch>` (`pnpm build:engine`, `check:feature-tree`, `check:package-readmes`, `check:public-api`, `check:function-complexity`, `check:code-file-lines`, `check:runtime-boundaries` source & dist, `skills:check`, `check:doc-links`, `check:no-reports`, `check-root-docs.mjs`, Biome, plus targeted unit/Dawn/browser tests).
   - Include `WebGPU-Compatibility-Review: <decision and evidence>` in commit and PR descriptions for WebGPU/render-sensitive changes.
   - Delegate rebase, PR opening, CI shard monitoring, root-cause CI fixes (never weakening tests), `pnpm run ci:merge-candidate check --pr <num>`, squash-merge, and clean worktree removal to a dedicated `PR-Merger` sub-session (`--model gemini-helium-medium`) so the Track Manager can immediately advance the next iteration without blocking on CI.
2. **Remote archival closure (`forgeax-engine-evolve`)**:
   - Delegate round archival to a dedicated Archiver sub-session (`--model gemini-helium-medium`): pull latest `main`, archive all lossless PNGs, sources, prompts, sealed keys, metrics, and post-blind user feedback/Q&A, verify remote push, and **only then** close/delete that round's exact tracked sessions.
3. **Multi-track coordination**:
   - When sibling evolution tracks run concurrently, coordinate round numbers, tarball suffixes, worktree ownership, PR merge order, and `forgeax-engine-evolve` push locks through the top-level manager to avoid collisions.
4. **Keep this skill current**:
   - After any round or review that introduces a new durable workflow rule, gate, or engineering pattern, update both `skills/forgeax-engine-vsthree/SKILL.md` and `SKILL.zh-CN.md` promptly rather than leaving operational lessons only in external handoff notes.
