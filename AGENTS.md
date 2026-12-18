# Engine working rules

[Simplified Chinese](AGENTS.zh-CN.md)

ForgeAX is a TypeScript engine for AI agents building 3D games. Keep the concepts needed for a local change small. Prefer one authority, derived state and closed unions. Fix the owning subsystem. Avoid demo workarounds and parallel registries. Prefer a better API over a compatibility shim. Remove duplicate paths after migration and respect published API and wire version boundaries.

## Decide what belongs in Engine

Use the [ForgeAX Engine principles](PRINCIPLES.md) for scope decisions. Compare against the same agent free to choose libraries and write a custom solution. Ask what players gain, what survives a change of creative direction and what games that opt out pay.

- Invest in [visual quality, performance, assets, physics, cross-platform delivery and View](README.md#features). Keep game rules, control feel, multiplayer policy and server frameworks in projects. Preserve 3D HUD, texture and screen-space work. Do not grow a separate 2D game stack.
- Start with a real consumer. Keep shared machinery where it improves quality, cost or reliability across games. Prefer a project implementation when it can use existing primitives directly. Remove unused policy and its distribution cost before adding another option. Preserve automatic Agent skill installation, copying, mounting, repair and verification.
- **Openness.** A game should be able to replace one decision and keep unrelated optimizations and diagnostics. Exercise a custom consumer alongside the default when changing that boundary. Name any lost capability or extra work. Unused features should add no startup or per-frame work.
- **Reliability and observability.** Make ownership, failure and recovery explicit. Verify the actual output and the relevant failure path. Let agents inspect it without View. Keep View optional and tie human feedback to the same run, frame or asset revision.

## Start with the task

- Read the affected package README and implemented contract. `@forgeax/engine` is the public runtime/CLI umbrella; `packages/<owner>` retains implementation ownership. Do not infer APIs from architecture summaries.
- Use the [task routing table](rules/forgeax-engine-usage.md) to find the relevant skills in this repository. Edit directly unless the user selects a specific workflow. Preserve all applicable checks.
- Never switch the primary checkout's branch. Commit in an isolated `.worktrees/<branch>` worktree; preserve unrelated changes, active sessions and shared resources. Remove your clean worktree after delivery.
- Keep this entry brief. Maintain the principles and working rules alongside Engine source in English and Simplified Chinese. Keep required guidance and links within this repository. Document each module in its owning README. Omit feature histories, package inventories and deployment logs from entry points.

## Runtime architecture and performance

- Design for continuous partial change. Every admitted frame runs its normal stages for zero, sparse and dense edits. Reject scene-wide or subsystem-wide unchanged shortcuts. Process known edits at their source by row, range and affected consumers, or use a bounded sequential traversal. Count the cost of discovering changes, including compatibility observers during gameplay writes. Verify the same changing scene through its actual local or Worker entry and identify which thread paid each cost.
- Preserve the public Three.js interface and its observable behavior when optimizing supported features. Verify retained object references, in-place edits, matrix updates and resource disposal through ordinary Three.js calls. Games own gameplay and Three.js-facing setup. The compatibility layer translates Three.js semantics into native inputs. ECS publication, resource lifetimes and Worker synchronization belong to the engine. Choose precision for each consumer. Derived render data can use bounded numerical or visual error when it reduces measured frame cost. Check the error on moving content, including accumulated motion through the hierarchy.
- Keep one authority for World state, render scene data and each device submission queue. Give each handoff explicit ownership. Local and Worker receivers bind immutable program data to its admitted resource version once. Borrowed inputs stay live. Advance source publication after successful transfer, visual history and effects after actual submission, and recycle storage after its last reader.
- Built-in pipelines should emit ordered passes from current view dependencies. Keep the direct path viable on cold frames and repeated invalidation. Optional bundles, shadow copies and other accelerators default off and require a proven net benefit on changing inputs, a byte budget and a retirement event.
- Within established capacity, aim for zero engine allocations per entity, draw and pass. Bound scratch, transfers, pending work and retained resources by their owners and bytes. Include simultaneous old and new resources at replacement. Bound late-completion checks by live consumers and in-flight work. Exercise removal, identity reuse and out-of-order completion while the scene keeps changing.
- Judge optimizations on rotating partial edits, dense updates, cold starts and sustained game motion at matched quality and completed work. Report changed-frame CPU, completion intervals, tails, natural GC and retained memory. Target parity with or better than a pinned Three.js release for renderer CPU and completed-frame intervals on equivalent workloads. Report both engines' timings and any gap. A static-frame speedup alone cannot qualify a change.

## Implementation

- ESM-only TypeScript, strict flags from `tsconfig.base.json`. Schemas declare components/resources/events. Expected failures return structured `Result`; closed error-code unions and discriminated details remain source-owned and exhaustively handled.
- Runtime modules consume explicit host inputs and engine-owned diagnostics; they do not infer development mode from bundler metadata or ambient process environment. Tool and platform adapters own those inputs. Run `pnpm check:runtime-boundaries` and its built-output counterpart before delivery.
- English-only source and agent guidance. Follow Biome, package naming and `packages/runtime/README.md` naming rules. Avoid redundant wrappers, state copies and compatibility paths; wire/error-code compatibility follows the documented version boundary.
- **Skill maintenance (`skills/`):** Keep consumer skills concise, factual API and contract references—document public entry points, exact units/defaults/limits, built-in content assets, failure boundaries, and links to CI-verified examples (`packages/engine/examples/`). Omit creative/art-direction coaching, scene-building recipes, hardcoded look-dev presets, internal pass walkthroughs, and prose checklists for rules that types, defaults, or runtime diagnostics can enforce directly. Keep `SKILL.md` and `SKILL.zh-CN.md` synchronized and pass `pnpm skills:check` and `node scripts/forgeax/check-engine-examples.mjs`.
- Put tests in the nearest owning `__tests__/`. Follow the [test layout rules](scripts/check-test-layout.mjs) for runner-specific names and `bench/*.bench.ts`. For a reproducible bug, reproduce it with a failing test on the same path, fix the owner and pass the relevant checks.
- Fix vulnerabilities in the owning manifest/version policy and lockfiles, not installed/cache artifacts; verify a fresh consumer. Keep `pnpm-lock.yaml` and `bun.lock` synchronized; use `pnpm sync:check` and channel-alignment checks when those inputs change.

## Evidence and checks

> [!IMPORTANT]
> A blocked required check stays unverified. Preserve its failure, attempt supported recovery, and report missing evidence. Never substitute a weaker mock or CPU result for runtime, pixel, GPU, browser or device acceptance.

- Rendering development and debugging combine source inspection, reference implementations, live screenshots, and frame capture. **[RHI Debug](skills/forgeax-engine-rhi-debug/SKILL.md)** is the engine's lightweight, AI-friendly GPU frame capture and readback tool (`rhi summary --passes`, `rhi inspect`, `rhi read`, `rhi timing`): when a frame shows visual defects (broken reflections/refraction, noise or speckles, wrong lighting/post-process, depth/resolution or binding mismatches) or needs multi-pass attribution or before/after GPU pass timing, capture the actual frame and verify per-pass bindings and outputs before editing shaders—do not rely on screenshots and code guesses alone. Explicit startup/asset/schema errors go to their named owner.
- Basic initialization, `pnpm build:engine` and CPU tests need no Dawn toolchain. Engine/RHI/hello changes retain the maintained **60 completed-frame** core smokes, `pnpm test:browser` and `pnpm test:dawn`; browser-path failures need browser evidence. Longer soaks are opt-in. See [CI operations](scripts/ci/README.md) and `scripts/ci/dawn-smoke-roster.json`.
- Chromium launches start with `chromiumSandbox: true`. DevKit owns the one retry with sandboxing disabled after a confirmed sandbox failure. Keep other launchers on the sandboxed path. Use the user's exact SSH endpoint for a runner target, without guessing a nested container.
- CI runs a lean build-once / fan-out pipeline on the self-hosted Linux runner fleet with a 15-minute PR execution target (queueing reported separately). Validate candidate repairs locally with relevant `pnpm ci:focus` checks before pushing. Never push directly to main. CI changes update [CI operations](scripts/ci/README.md) and affected skill routes.
- Start with relevant build/type/unit/lint checks; shortcuts do not replace required acceptance. Use `pnpm test:layout` for moved/added tests. Metrics follow `schemas/forgeax-metrics.schema.json`; quality ratchets and full commands live in the [CI guide](scripts/ci/README.md) and [workspace scripts](package.json).
- Do not commit any `reports` directory or upload one as a CI artifact. Executable templates, test fixtures and required licensing and provenance remain source assets. Keep raw measurements outside the source checkout. Before committing run `pnpm check:no-reports` and `node scripts/ci/check-root-docs.mjs`.

## Read details only when needed

| Task | Contract |
|:--|:--|
| Package ownership or lifecycle change | Locate the module in the [architecture overview](README.md#architecture), then check its README, public exports and callers |
| Asset authoring / publication | [Asset authority schema](schemas/asset-authority.schema.json), Pack README and [asset skill](skills/forgeax-engine-assets/SKILL.md) |
| Engine package / npm release | [Release contract](packages/engine/RELEASING.md). Promotion consumes sealed Candidate bytes and never rebuilds or pre-creates version tags |
| Public Engine source | A checkout marked `.forgeax-public-distribution` builds with checked-in WASM and `pnpm build:engine` without private assets or submodules. See [source setup](README.md#get-started) |
| View and tool integration | [View checkout](scripts/ci/prepare-view-checkout.mjs) uses a pinned gitlink. Runtime packages do not depend on View or React |
| Game / CLI work | [CLI skill](skills/forgeax-engine-cli/SKILL.md); `forgeax` is the public entry, required templates target a directory outside the Engine installation |
| Build setup, commands and test naming | [Setup](README.md#get-started), [workspace scripts](package.json), [test layout](scripts/check-test-layout.mjs) and [CI operations](scripts/ci/README.md) |
