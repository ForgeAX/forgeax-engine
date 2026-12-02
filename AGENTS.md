# Engine working rules

[Simplified Chinese](AGENTS.zh-CN.md)

AI-first TypeScript game engine; AI is the primary user. Reduce the concepts a reader must hold, not line count. Prefer one authority, derived state and closed unions. Fix the owning subsystem rather than adding a demo workaround or parallel registry. Prefer the better API over compatibility shims; published wire/API changes retain their versioning rules.

## Start with the task

- Read the affected package README and implemented contract. `@forgeax/engine` is the public runtime/CLI umbrella; `packages/<owner>` retains implementation ownership. Do not infer APIs from architecture summaries.
- Never switch the primary checkout's branch. Commit in an isolated `.worktrees/<branch>` worktree; preserve unrelated changes, active sessions and shared resources. Remove your clean worktree after delivery.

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
- Tests belong in the nearest owning `__tests__/`; runner-specific filenames and `bench/*.bench.ts` follow the reference. Add a same-path regression gate for a reproducible bug; reproduce it red, fix its owner, then pass relevant checks.
- Fix vulnerabilities in the owning manifest/version policy and lockfiles, not installed/cache artifacts; verify a fresh consumer. Keep `pnpm-lock.yaml` and `bun.lock` synchronized; use `pnpm sync:check` and channel-alignment checks when those inputs change.

## Evidence and checks

> [!IMPORTANT]
> A blocked required check stays unverified. Preserve its failure, attempt supported recovery, and report missing evidence. Never substitute a weaker mock or CPU result for runtime, pixel, GPU, browser or device acceptance.

- Rendering development and debugging combine source inspection, reference implementations, live screenshots, and frame capture. **[RHI Debug](skills/forgeax-engine-rhi-debug/SKILL.md)** is the engine's lightweight, AI-friendly GPU frame capture and readback tool (`rhi summary --passes`, `rhi inspect`, `rhi read`, `rhi timing`): when a frame shows visual defects (broken reflections/refraction, noise or speckles, wrong lighting/post-process, depth/resolution or binding mismatches) or needs multi-pass attribution or before/after GPU pass timing, capture the actual frame and verify per-pass bindings and outputs before editing shaders—do not rely on screenshots and code guesses alone. Explicit startup/asset/schema errors go to their named owner.
- Basic initialization, `pnpm build:engine` and CPU tests need no Dawn toolchain. Engine/RHI/hello changes retain the maintained **60 completed-frame** core smokes, `pnpm test:browser` and `pnpm test:dawn`; browser-path failures need browser evidence. Longer soaks are opt-in. See [CI operations](scripts/ci/README.md) and `scripts/ci/dawn-smoke-roster.json`.
- Chromium launches start with `chromiumSandbox: true`. DevKit owns the one retry with sandboxing disabled after a confirmed sandbox failure. Keep other launchers on the sandboxed path. Use the user's exact SSH endpoint for a runner target, without guessing a nested container.
- CI keeps approximately 80% core validation, at most four actual jobs per matrix, and a 30-minute execution target (queueing reported separately). For CI repairs, validate the final candidate locally with relevant `pnpm ci:focus` checks before publishing it, then qualify the final PR commit before merging. A separate Linux test host is not a publication prerequisite; required Linux execution remains in PR CI. Never push directly to main. Retry only failed jobs for proven external transport failures. CI changes update the operating guide and affected skill routes.
- For a large change, ask whether the developer can provide a test host with a similar CI environment and resource budget. While PR CI runs, use that host to reproduce and fix failed checks and validate relevant checks that have yet to pass. Keep the original workloads and limits. Wait for the current run to finish before publishing the locally validated repair, and reuse eligible successful checks through the repair workflow below.
- **Every subsequent PR update must use the [PR CI repair workflow](skills/forgeax-engine-debug/SKILL.md#pr-ci-repair-workflow). The required `ci-repair-policy` status is published by the existing `ci-core` job before expensive preparation; old workflow successes without this status cannot qualify for merge.** The initial CI revision establishes the baseline. Before each subsequent push, set exactly one `CI-Repair-From:` line in the PR description to the completed preceding CI run, reusing qualified successful checks. Missing, invalid or stale declarations and unavailable history block CI and merge qualification; no change type, purpose, size, label or additional approval exempts an update. Keep the declaration when individual checks cannot reuse evidence; those checks execute fresh under CI qualification rules. Follow the skill for baseline preparation, qualified manual recovery, fresh checks, artifacts and provenance. Final-commit CI qualification includes valid inherited successes.
- Start with relevant build/type/unit/lint checks; shortcuts do not replace required acceptance. Use `pnpm test:layout` for moved/added tests. Metrics follow `schemas/forgeax-metrics.schema.json`; quality ratchets and full commands live in the CI guide/reference.

## Read details only when needed

| Task | Contract |
|:--|:--|
| Package ownership or lifecycle change | Module design map, then owning README |
| Asset authoring / publication | [Asset authority schema](schemas/asset-authority.schema.json), Pack README and [asset skill](skills/forgeax-engine-assets/SKILL.md) |
| Engine package / npm release | [Release contract](packages/engine/RELEASING.md). Promotion consumes sealed Candidate bytes and never rebuilds or pre-creates version tags |
| Public Engine source | `.forgeax-public-distribution`: no private asset/submodule requirement; checked WASM payloads and `pnpm build:engine` remain sufficient for source build; see source-mode details |
| View / tool integration | View source contract; View is a fixed gitlink, Harness floats; runtime packages do not depend on View/React |
| Game / CLI work | [CLI skill](skills/forgeax-engine-cli/SKILL.md); `forgeax` is the public entry, required templates target a directory outside the Engine installation |
| Build setup / commands / test naming | Contributor reference and CONTRIBUTING |
