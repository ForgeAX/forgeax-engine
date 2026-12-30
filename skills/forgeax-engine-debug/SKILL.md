---
name: forgeax-engine-debug
description: >-
  ForgeAX troubleshooting with RHI Debug first.
  Use when updating an open PR, reusing CI checks, diagnosing slow or failed checks,
  wrong rendering, asset hot reload, or clean-checkout differences.
---

# forgeax-engine-debug

For Light Function Atlas, IES, or Cookie regressions on KernelRenderHost, run
`pnpm ci:focus --kind dawn --select light-function-atlas`. The group observes
linear HDR, split-screen display output, and the low-limit device fallback.

<a id="temporal-upscaler-checks"></a>
### TemporalUpscaler checks

| Path | Reproduce | Inspect |
|:--|:--|:--|
| Browser renderer | `pnpm ci:focus --kind browser --select packages/runtime/src/__tests__/temporal-upscaler-renderer.browser.test.ts` | Check 60 completed frames and replay for both Forward and Deferred. |
| Render Worker | `pnpm ci:focus --kind browser --select packages/app/__tests__/render-worker-temporal-upscaler.browser.test.ts` | Compare five local and Worker HDR frames in a fresh process. Check submitted frames, completions and returned buffers before diagnosing shutdown. |
| Motion direction and disocclusion | `FORGEAX_CI_CORE_VALIDATION=1 node scripts/ci/local-gpu-lease.mjs --timeout-ms 230000 -- pnpm exec vitest run --config config/vitest.dawn.config.ts --project dawn --maxWorkers=1 packages/render/src/__tests__/temporal-upscaler-feedback.dawn.test.ts` | Check compute and raster frame counts, completed readbacks and the CI product SHA in `[temporal-upscaler-feedback-ci-ledger]`. |

### Other recovery paths

When an upload loses final confirmation, compare the submitted archive digest and size with the current run inventory before replacing its canonical artifact. Native release hits use local verification. Inspect the nested recovery action on a cache or source build.

[Simplified Chinese](SKILL.zh-CN.md)

For slow Focus preparation, check whether the selected Node test consumes any build output. For package owners, inspect Rapier release hydration before investigating Rust compilation.

Engine Coverage keeps B-rep tessellation, serialization and the public quad remesher. Modeling CI runs the complete B-rep and quad unit directories. Engine core retains reference examples, authored integration journeys and representative baking, bevel, blending, boolean, highlight, joint, recipe and UV operators. Asset-construction unit tests and extended parameter sweeps for those operator families remain available in full Coverage. Mesh jobs, topology export, remeshing and golden bakes retain their independent Engine checks. The C4 turret shaded and UV galleries and S6a vehicle turnaround can run locally. The automated Dawn profiles keep real surface-view, texture and Modeling Show coverage. Browser core runs both WebGL2 temporal quality scales. Full Browser also records the 512px timing tapes for offline replay. The required Smoke fleet runs all six Standard transmission partitions and the canonical 60-frame receipt once. Direct Dawn diagnosis still runs the complete transmission owner. Browser owns the core Three.js reference-input, node family, material instance, scene-format add-on and point-color comparisons against r187. Native-only cases remain in Dawn. Check edited workflows with `actionlint -shellcheck= -pyflakes= .github/workflows/ci.yml` before updating the PR.

For uneven Modeling Coverage partitions, compare the regular files in all four successful shards with the core file timings. Use module queue and completion from the same reporter PID. Keep the expanded profile separate and compare end-to-end time after any placement change.

For slow pnpm setup or cleanup on Linux, distinguish local tool-cache admission
from remote lockfile-verdict transport. For a long View shard one, replay the
complete four-lane roster including its Project Play tail. See
[CI operations](../../scripts/ci/README.md) for both routes.

For a long Modeling Coverage child, inspect the individual case times. The housing
query keeps its analytic cases on coverage-perf and the contact sheet in the full suite.
Full V8 coverage runs the motion-bound scan and NURBS analytic marcher in the serial geometry child under their original 60-second case limits.
For Modeling intersection (including the NURBS analytic hook), cable and subdivision stress, Profiler D-6
and ECS iteration failures, inspect coverage-perf. Primary owns script, app
and Modeling test typechecks after its declaration build. On a coverage SIGKILL,
compare the cgroup OOM counters and working set at the next child admission.

For Native GI jobs canceled after shared shader preparation consumes their
execution window, use the existing Main core/point producer admission before
the GPU jobs. Preserve exact source, compiler/profile and payload verification,
all three complete rosters, and their original thirty-minute execution bounds.
Explicit manual diagnostics retain the independent complete source producer.
Keep qualified earlier successes and never relabel an artifact receipt or treat
the completed prefix of a canceled job as a passed owner. See
[Native GI shader input admission](../../scripts/ci/README.md).

For exhaustive Standard lean-input Dawn failures, select the case from the
`surface-pipelines` native group. Retain all 2,560 paired comparisons and the ten-minute case bound.
The [Dawn gate guide](../../scripts/ci/README.md)
records compiler admission.

For Browser stalls before the test body, distinguish profile preparation from
GPU execution. Run the exact GPU-driven View file through the maintained Browser
project; its native-WGSL owner uses source publication and empty Pack roots as
documented in [CI operations](../../scripts/ci/README.md). Keep mixed-roster
dependencies, original cases, deadlines and sixty-frame assertions. A cancelled
preparation run is not a passed test.

For slow native manifest reuse, profile the real complete text before adding
caches. Keep bounded per-chunk ASCII/UTF-16 identity and complete digest checks;
compare cold admission, actual reuse and a later original control with retained
heap and peak memory. Production callers needing one Renderer
inspection domain request that field instead of collecting unrelated diagnostics.
Serialize temporary publications without retaining their producer objects across
the consumer's asynchronous render session; verify actual V8 lifetime and peak RSS.
Share lookup indexes only after a complete manifest admission. A rejected
replacement leaves the previous validated admission reusable. Retire offscreen
surface images and error listeners with their owning configuration.
The DevKit offscreen-target CPU lifetime Focus needs package outputs only.
Run the native modeling render owner separately for actual validation and pixels.
When a Shader test-only edit invalidates the Core template receipt, inspect the
producer's input key. Retain executable compiler outputs, raw source, WASM and
payload verification. Qualify the affected CI consumers with complete native
evidence.

For new Dawn files, extend the explicit discovery contract without rewriting
historical timing receipts. Charge source-owned deadline reserves or the existing
conservative unmeasured forecast,
retain every measured cohort and qualify the actual added native owner.

When new Browser files fail the roster or core-ratio guards, update the file cost
table from successful, complete Linux Browser children. Include each file's
share of positive process overhead, and preserve the retention thresholds and
all original cases. A failed parent job may supply a successful complete child;
identify that child's exact source, roster and process receipt. Do not use the
failed child's passing prefix as a timing sample.
See the [Browser timing procedure](../../scripts/ci/README.md).

For Browser module-fetch failures before test collection, inspect the Vite transform
error before retrying the browser. Windows OXC may misresolve automatic composite
project references. The canonical Browser project pins the shared compiler options
with Vite's top-level `tsconfig` setting for both transform and optimizer; preserve
strict type-check project references and the original runtime test.

For repeated Node transform startup, use the shared source/config/lockfile-keyed
filesystem cache across the existing children. Keep fresh evaluation, mocks and
native lifetimes. Run the real cache invalidation/V8-counter gate before publishing;
coverage adapters disable Node bytecode caching while retaining transform reuse.
Measure a complete instrumented owner cold, warm and with a later uncached control.

For a Coverage shard cancelled before its report, use the live case failure
categories and complete child timings. Keep interrupted work as a separate
reservation. Use the [Coverage placement guide](../../scripts/ci/README.md)
to rebalance the existing four lanes and qualify the new partition.

For long Three Dawn input families, count native device requests before tuning
placement. Reuse one Renderer within each serial immutable configuration, with
file-owned cleanup; retain each complete frame stream and fresh-device replay.
Boundary-rejection cases keep a fresh Renderer and their empty-source assertions.
Do not share devices across isolated files or change their original deadlines.
After fixture lifetime edits, run the complete Dawn roster Focus as well as the
native owners. Conservation checks retain semantic case inputs, deadlines and
oracle helpers; keep historical whole-body hashes immutable instead of treating
allocation boilerplate as acceptance or rewriting old evidence.
For subdivision/sweep CPU coverage Focus, prepare package outputs only; shader
profile production is unrelated to that oracle. Candidate Modeling integration
uses the existing bounded worker admission, matching the CI resource policy.
A clean candidate must build the package before digest fixtures import both
invariant owners. Reuse the existing file-phase reporter during the full suite.

For slow renderer startup, profile actual Browser work before editing prewarm
policy. Publication metadata coalesces lossless JSON row children before complete
structural interning. Retain the fallback for signed zero, sparse arrays, optional
values and nonstandard prototypes, all source digests and strict reflection
admission. Qualify both complete SDK profiles under the existing retained-heap
bound; delaying the whole table can trade CPU time for a failed memory gate.

For long checkout stalls, identify the exact Git operation from completed logs
before blaming cleanup or disk pressure. Workflow-level Git HTTP low-speed
bounds must exist before checkout, with the same five-minute checkout window in
every workflow, including the caller around fixed-submodule composite checkouts.
Check newly added input-admission jobs too: their producer-wait window does not
replace the checkout step's five-minute bound.
Preserve auth, TLS, full history and bounded retries. Run the
native stalled-transfer and healthy-reconnection regression through existing
Primary; never infer an unobserved transfer rate from total fetch time.

For long Project Play coverage tails, keep all seven native browser cases on
existing View shard one after BASE acceptance and verified POINT restoration.
Core removes only the repeated V8 owner; full/Nightly retains it and all coverage
thresholds. Require the actual new steps in source View-zero/one executions
before CI repair reuse. Qualify both complete combined View owners under their
original thirty-minute window, then all changed coverage lanes fresh.

For a killed View or live Browser producer, compare cgroup OOM deltas with the
process tree before diagnosing a manifest fetch or transport error. DevKit's
default backend heap is a quarter of admitted host/container memory; its build
child inherits that budget. Preserve explicit caller limits. The live-look
fixture shares the existing exclusive Scene owner in local unit and full
coverage routes. Daily primary executes all three native Browser journeys once
without instrumentation, on its existing prepared worker; core coverage excludes
them. Keep exact roster checks, every oracle and all original timeouts when
moving an acceptance owner. Do not drop native acceptance with its coverage copy.
Reproduce the generated Worker game in headed Chrome under Xvfb for Primary
and full-profile V8. Record the ready count at the 240-second deadline and
check the following 1280x720 resize through 60 more completed frames.
For a full V8 shard timeout, replay completed children from the four jobs
against the last complete full roster. Keep missing times as forecasts and
check the placement against both runs before dispatching the complete profile.
For large native fixture manifests, use the shared owned sealed-byte publication
instead of decoding and percent-encoding the same complete document per Renderer.
Keep independent devices and every workload/falsifier; retire the URL after all
owners. A transport optimization does not qualify a previously stalled GPU frame.

For CPU performance-case timeouts, distinguish the ratio assertion from total
sampling time. Use performance Focus selectors `ecs-ratios` and `render-ratios`
to reproduce CI's complete single-worker, uninstrumented projects and shared CPU
diagnostics. The performance config shares the workspace's project definitions and
excludes unrelated app initialization. Both relationship arms use the built ECS package.
The daily visibility gate defers its unrelated unasserted flat
diagnostic, retaining both 101-sample 10k-entity streams, the ten-percent bound and
sixty-second limit. Full-profile execution retains the flat baseline. Preserve
failed samples and qualify the entire performance owner before publishing.

For Content Water ENOENT in a clean `ci-core` checkout, prepare its pinned Assets
inputs with `prepare-assets-checkout.mjs` before package JS builds. The Content
lifecycle validates each original digest; public SDK source uses its sealed
resource closure. Do not waive the binary gate or replace missing source bytes.

For a local shared Assets checkout, recover Focus with
`--assets-source-root <exact-pin-export>`. This supported parameter verifies the
gitlink's exported Water blobs and forwards Content's explicit source directory;
it preserves shared dirty files and the normal semantic package cache.

For the no-View verifier's temporary source, retain `SDK_RESOURCE_ALLOWLIST`
before selecting public source mode. Its tracked-file copy omits prepared binary
resources. Validate Water provenance in that sealed closure; keep private Assets
and View absent and retain the original Engine build and API probes.

For no-View shader failures, inspect the template manifest and resolve the
selected program from the temporary Engine build. Keep the independent compiler
rebuild and the original public API probes.

For source-compiling coverage OOMs, use the split runner's existing exclusive
source owner and capacity-derived producer heap, with one actual Vitest file
worker. Admit compiler workers through the existing cold producer budget after
reserving its heap: at most four by default, bounded by CPU and remaining memory; preserve explicit caller limits.
Coverage Focus uses the same admission. `createVitest()` adapters must forward
the CLI worker limit into resolved project configs. Keep ordinary child heaps,
full variants, original timeouts and aggregate coverage thresholds intact; a
resource-control regression does not replace original Linux compilation.

For published-manifest Null-RHI admission timeouts under V8 coverage, inspect
metadata decoding/sharing and the concurrent child before changing runtime code
or case bounds. The full GTAO structural case uses the existing exclusive CPU
contract batch with its original thirty-second deadline. Preserve its preceding
three-file timing identity, the added reservation and every original assertion;
partial selections cannot inherit that complete receipt. Rerun all affected
coverage producers and the strict aggregate after membership changes.
Serialize large diagnostic manifests only on the existing evidence path; keep
the real manifest and case deadline. A partial daily timing cohort must identify
its validation profile: core-only observations cannot price the full/Nightly
roster. Preserve failed/unstarted reservations and every historical replay bound,
then qualify all four producers and their strict aggregate fresh.
The shader manifest URL control patches the published source table and its
digest references directly. Keep the full manifest and mixed URL admissions
and the original five-second bound for the transport assertion.

For full-atmosphere WebGL2 parity failures, preserve
`artifacts/ci-focus/atmosphere-full/` in the Browser failure upload. Its WebGPU
reference runs first; a post-disposal screenshot does not identify the failing
backend or preserve replay inputs. Inspect the capabilities and startup/warm RHI
tapes before shader edits. Keep GPU-stage, scene, case, pixel and frame bounds.

For direct-DFG cold-source timeouts, compare the complete Engine manifest roster
and actual compiler throughput before treating the case deadline as a regression.
The owning tests share `SHADER_MANIFEST_TEST_TIMEOUT_MS` (900 seconds); the former
300-second direct-DFG budget did not cover the larger maintained source roster.
Keep all three independent cold builds, assertions and source admission. A case
budget correction is not a measured speedup. Shard 0 has a 50-minute total job
bound; shards 1/2/3 retain 45 minutes. The independent conditional budget check
does not guarantee completion after the worker correction. Keep the approximately
30-minute execution target; late source admission can still leave insufficient
time. Record
that remaining boundary and use original completed child costs for placement.
The current Water roster splits the serial Vite source child into three cold
owners through the existing exclusive-group mechanism: unit/public/resampling,
Surface and direct-DFG. Their 650/530/530-second reservations are forecasts;
retain all five files exactly once, the full four-shard merge and historical
roster identities. Changed coverage lanes and aggregate execute fresh. Do not
substitute a prepared profile or change case deadlines.

When coverage placement moves an ordinary child, compare its measured file-worker
policy with the destination lane's request. The current Render half-two receipt
uses two admitted workers; all four shards request two.
The existing CPU/memory caps and exclusive source policy remain authoritative.
Keep membership stable for a resource-only repair, preserve original passed
artifacts, and let normal qualification decide reuse. A historical faster child
does not prove the repaired lane's complete wall time.

When a merge tree differs from its green PR, the native planner may keep one
current lane per unaffected suite only after comparing the exact source delta
and qualifying every original omitted execution. Unclassified inputs run the
full matrix. View layout changes require fresh original placement receipts for
affected lanes. Read [CI operations](../../scripts/ci/README.md)
before changing a return path or interpreting inherited timings.

For ray Surface qualification, use a compute-only invalid WGSL call to exercise fatal Pack errors through the normal compiler worker budget.

## Daily CI workload and disk pressure

When only the shared shader projection fails, retain the completed Core
archive after source, digest and class verification. The source-recovery step
rechecks those classes and rebuilds the missing projection. Keep a missing or
corrupt Core archive on the established package source path.

For slow or unstable CI, inspect finished job steps, cgroup limits and free disk
before editing test budgets. Missing Node tooling on a clean SDK seed belongs to
the existing locked-install owner; install before source guards rather than
relying on persistent modules or removing the guard. The Browser/Dawn/Coverage core profile uses the reviewed
`core-validation-deferred.json` list; explicit full-profile runs retain those
owners. Keep core RHI, completed-frame and pixel gates. Coverage retains every
project and threshold; remove redundant preparation at the consumer owner.
The workflow default shell disables native core dumps before running commands. Preserve ordinary failure diagnostics and distinguish queue time from
execution time. See [CI operation](../../scripts/ci/README.md).

When retiring redundant cases, change the owning test matrix shared by local,
PR and Nightly. Preserve the representative backend and original thresholds.
Qualify revised native device counts and distinguish historical case time from
measured critical-path savings. See [reduced matrices](../../scripts/ci/README.md).

Run `43781598349` timed out coverage shard 1 while its complete cold resampling
owner was pending. Its ordinary DevKit and Vite Pack children now request that
existing bounded two-worker policy. Preserve the exact partition, exclusive
source admission, original timeouts and passed sibling artifacts. Run the repaired
ordinary owners under their actual admitted workers; local throughput is not a
substitute for the complete failed Linux shard and strict coverage merge.

Core App producers use the Smoke roots declared in the artifact contract.
Before adding an App build, identify the consuming shader, Pack or preview
output. The required inventory check and Browser aggregate run independently
of Smoke. The Vite transport and DFG coverage tests consume the admitted BASE profile.
Core owns cold compilation. Full-profile and standalone source checks retain
the independent compilation path.
During SDK CI repair, check the archive profile recorded in each receipt.
An expanded scope must execute fresh when a valid expanded predecessor
cannot be established. See [required PR work by consumer](../../scripts/ci/README.md).

For ordinary PR throughput, read the Core native-scope receipt and the
[core validation policy](../../scripts/ci/README.md).
Narrow only explicitly owned backends or isolated test inputs with qualified
base executions. View paired smoke can use the admitted shared shaders. The
independent Engine source build clears that input and remains the falsifier
for changes to the standalone build boundary. App producers deliver artifacts
to Smoke while the required primary gate checks declarations and clean references.

For an ordinary PR with an isolated native test edit, verify its lane with the
actual daily CI profile. Missing historical lane execution or unknown input
ownership leaves the existing matrix. Explicit repair qualification keeps its
current selection rules. Inspect Browser process starts and reuse separately
from file costs. Ordinary Browser groups use the measured duration budget with
up to sixteen files; the rendering group and exclusive-owner bounds still
apply. Refresh the Core Browser placement from complete exact child receipts
across all four runners. Include startup, cleanup and serial tails in replay,
then qualify the new placement with fresh Browser shards. When checking the
expanded SDK archive, locate the independent browser
receipt on the source consumer and the installed View receipt on project. The job-local game-3d cache shares build data across MCP, View
and DevKit with separate project lifecycles. Use the
[CI guide](../../scripts/ci/README.md) for Coverage
receipt admission and benchmarked GPU runner routing.

For frame allocation or pass ordering regressions, reproduce the Render Kernel
step of `primary-pnpm` from `packages/render-kernel`. Its four files run outside
the package shard roster. For sky invalidation, run
`pnpm ci:focus --kind browser --select packages/runtime/src/__tests__/atmosphere-full-webgl2.browser.test.ts`
from the repository root. Check the captured sky rebuilds and aerial updates
separately from on-device presentation intervals and allocation traces.

## PR CI repair workflow

For RenderKernel Dawn failures while loading the kernel module, verify the Core artifact
contains `packages/render-wasm/pkg` with its `provenance.json`.
The [Dawn guide](../../scripts/ci/README.md) describes its source build.

Use the representative required lanes in the
[CI operations guide](../../scripts/ci/README.md).
A narrowed native plan still needs qualified same-base evidence and current
execution of its affected owner. Report the actual lanes and test workloads.

For missing workspace imports in the WebGPU compatibility owner tests, check a
clean checkout of the WebGPU RHI dependency closure. Reference and Legacy build
that closure without the Engine scene packages. Stable and WebKit also use the
qualified Core compiler receipt for their scene phases. Keep every native carrier
and its original time bounds.

If a new Browser owner crosses the core work budget, keep the new acceptance
and look for duplicate tests before changing the roster. The tutorial
CubeCamera case duplicates the Hello SSR six-face orientation test verbatim.
The daily profile retains Hello SSR, and the full profile still runs both.
Retain the original budget assertion.

Read the Core `native-validation` decision before diagnosing a short Browser,
Dawn or View matrix. Verify the original execution on its exact base and the
real representative lane. Explicit repair and Nightly use the complete matrix.
For same-tree main View reuse, check the fresh startup result and the four
original PR executions. Follow the
[core validation contract](../../scripts/ci/README.md).

For an ordinary Dawn SIGKILL, correlate the cgroup OOM-counter delta with the
original job before assigning a cause. The bounded module-phase reporter retains
which files started and ended; its historical Modeling name does not restrict
its public Vitest lifecycle observations. Preserve both ordinary forks and all
case bounds. A signal, lifetime memory peak or unfinished file alone cannot
identify a leaking owner; fresh native execution still qualifies the repair.
GI-4 and Screen Probe retain exclusive admission and bounded software GPU
workers in CI and Focus. Check the cgroup OOM delta in addition to the isolated
process result. See [bounded native Dawn pairs](../../scripts/ci/README.md).
For template collision startup, inspect the initial physical completion (30 seconds)
and the completed authored scene in renderer startup (120 seconds) before the
60/96/24-tick input journey. For a browser process timeout after WaterMesh
finishes, compare its full file duration with the remaining group time.

When core Dawn lanes move, verify that Level, shallow-water history and
screen-probe reconstruction still run in a serial phase. For a full nightly environment
bake failure before its first presented frame, check all 13 Three WebGL
pipeline cases on a lane with a serial phase. Keep the pre-start synchronous
cube captures, both PMREM bounces, presentation attempts and pixel assertions.
For a rotated field room timeout, compare the timestamps of the closed and open
field samples and all four exact-reference windows. Reproduce with eight
Lavapipe threads and normal LLVM optimization on the locked driver.
For a split full nightly, use completed native receipts from the same smoke assignment when reserving work.
When all native owners pass and ordinary backfill runs out of time, compare
complete owner durations across runner classes. Spread serial Surface, Three
Surface and GI-4 across lanes, then requalify all four retained lanes.
For run `45026514954`, exchange the complete Path Tracer and Compact-1 owners.
Keep Path Tracer exclusive with its 360-second placement reserve. Replay the
retained timing cohorts before requalifying the four affected Dawn lanes.

For Render Coverage import time, compare cold and warm isolated files in the
same child. Native utility shaders compile from the checkout into the child's
temporary directory. A fresh child must repeat the cook. Compare executed
assertions, production coverage and peak memory on the same machine.
For a suppression upload timeout, vary the GPU address extent with the same
live population and inspect the first and last changed words, upload bytes and
repeat-patch visits under V8 coverage.

When Preview collision has a completed preparation frame, check the separate
scene presentation deadline. Require a completed ready presentation before
movement and retain the fixed-tick approach and settling checks. Preview smoke
scripts participate in the WebGPU compatibility surface. Run the Core surface
check locally and record the reviewed digest with the browser evidence.

When the Three Surface expression file crosses its native case budgets beside
ordinary work, use its existing two-slot Dawn owner. Keep the complete cook,
60-frame, texture, rebind and replay evidence at the original 120-second limits.
Core Dawn exercises Standard, including the tracked draw and shadow receiver.
Full Dawn and core Chromium exercise Standard, Unlit and Roughness.
Requalify all four Dawn lanes after moving the owner.

Each Chromium Three Surface expression case owns an exclusive process. Keep
all three cases and special lights in the Browser roster with the captures,
original deadlines and sixty completed frames. Requalify all four Browser
lanes after changing placement or exclusive admission.

For a WebGL2 capsule-shadow completion failure, inspect the structured device
error, last completed variant and RHI tapes in the Browser failure artifact.
Reproduce the complete batch in fresh Chromium with the original parallel scheduling.

If the complete Three Node inputs file passes but a paired material instance
file reaches the 300-second Browser process deadline, preserve both complete
files in separate processes with their original deadlines. When the Node
inputs hook reaches its 30-second limit during a cold Cook, check the named
Three materials preparation phase. The dedicated process cooks the exact
publication in Vite before Chromium starts and retains its existing 300-second
group deadline. Requalify the affected Browser evidence.

If the isolated Node inputs process still reaches the original 30-second
material hook deadline, use its single-material Worker to give the admitted
compiler slots to program variants. Keep the real Cook, exact map and alpha-map
publication, all 18 cases, and the original Browser deadlines.

For a Coverage timeout in the evenodd SVG case, check the cold isolated Worker
startup with Coverage Focus on `formats.integration.test.ts`. Preserve the
five-second test deadline and the independent DOM, hole geometry and stroke
assertions. If Coverage spends time before the first child starts, measure the
planner separately and compare exact group assignments and replay windows.

For Standard transmission Coverage failures, select the failing Water selection
file and retain its complete output checks and 60-second batch deadlines. See
[Standard transmission output coverage](../../scripts/ci/README.md).

For cold publication Coverage timeouts, retain Pack's parent graph and
Runtime's complete transport and selection contracts. Verify the real built
compiler and original deadlines in the existing serial owner. For Standard
material parity, cache reuse, anisotropy or shadow timeouts, select
`pack-program-reuse.integration.test.ts` with Coverage Focus. Trace the
compiled passes and source captures against each case's assertions. Preserve
the isolated Worker routes, recovery, cooked identities and all independent
shadow, ray and texture-mode assertions.

For an exclusive Shader Compiler tail, compare complete children and per-file
phases. The split batches retain every instrumented file and its original
deadline. Run Coverage Focus for each child and requalify all four shards.
Keep the two serial compiler batches on separate jobs when later timings
change the layout. A canceled tail supplies a forecast, not a timing sample.

For a private Chromium Worker import failure, inspect the network events for the transitive module. HTTP 200 for the entry can precede an incomplete cached dependency after HTTP 304. Check for `ERR_CACHE_WRITE_FAILURE` and verify the full module response on first start and reload.

When the five Modeling View steps pass but backend stop stalls, inspect the
backend-dispose phase and active Modeling work. Check that superseded frontend
requests cancel their transport and that model render and replay observe
cancellation after capture and between frame submissions. Run View Focus for
`modeling` with the full real browser journey and backend disposal.

For Direct Surface shadow and consumed-resource preparation timeouts, keep
both existing exclusive Coverage children, real Cooks and original case
deadlines. Use the bounded source-compiler budget and package-only preparation.

For the Standard Pack schema reuse timeout, select
`material-program-schema-reuse.integration.test.ts` with Coverage Focus.
Its existing exclusive owner starts before the parallel Coverage batch and
uses package-only preparation with up to six admitted compiler workers. Capture
immutable shipped sources once per fixture. Keep both cold schema transitions,
all portable contexts, the original 30-second deadlines, compiler call counts,
and complete artifact hash comparisons.

For the portable startup document assertion, select
`packages/devkit/src/__tests__/startup-ui.unit.test.ts` with Unit Focus.
The DevKit fixture statically loads the production startup document generator.
Its original five-second assertion verifies the complete document through the
public UI authoring parser.

For Standard source alias and eight-target publication timeouts, run the
corresponding exclusive Shader Compiler Coverage Focus owner. The alias case
starts before the parallel coverage batch. Its own process retains both
portable backends and the original five-second deadline. The eight-target owner
retains every distinct visible-surface artifact and entry validation. See the
[coverage admission guide](../../scripts/ci/README.md).

For Standard/Skin cold-cook coverage timeouts, preserve the complete four-root
file, every variant/artifact assertion and each original 15-second case deadline.
Use the existing exclusive source-contract batch rather than another child or
competing ordinary workers. Keep one sequential material worker, its four
program-worker cap, and the validated selection facts returned to V8. Retain
the historical three-file receipt; the current five-file
forecast is 155 seconds, including the new independent 60-second reservation.
Verify complete scheduler contracts and actual instrumented cold cooking before
publication; fresh four-shard coverage and aggregation still qualify the final
commit. See the [coverage admission guide](../../scripts/ci/README.md).

If internal naming validation raises `EISDIR` after Browser captures, inspect
the discovered filesystem entry types. Snapshot directories can end in `.ts`;
keep the evidence and ensure discovery admits files while still visiting real
TypeScript children beneath those directories.

For a cold path-tracer fixture timeout, retain every real material cook, wire
roundtrip, complete loader admission and original case deadline. The nine-material
fixture only needs a second full serialized publication for emission; other
selected GPU programs keep their real cooked bytes without unused return copies.
The retained GPU/raster bridge consumers still receive complete publications.
For GBuffer-v2 AO falsifiers, preserve actual raster normal/validity/roughness words
and change AO in the packed normal, not reflectance alpha. Keep zero/partial AO,
unchanged direct/emission, fresh replay and all original pixel tolerances.

For SDK/compatibility compiler fingerprint mismatches, compare the actual Core
WASM/glue provenance with the independently rebuilt consumer. An equal Rust source
key does not prove equal compiler bytes. Admit the exact original Core compiler
through the shared verified publisher before profile admission; compatibility uses
`--prepare-compiler`, SDK/Native downloads do this before admission. Retain original
source SHA, provenance, rebuilt JavaScript and full profile/payload verification.
Refresh paired raw browser glue and keep stale-source/corrupt-byte falsifiers.

For native source publication repairs, keep template manifests intact beside
compiled Core inputs; validate their library instead of forcing a compiled delta.
Compiled deltas retain reflection bindings and nested entry-read references.
An isolated development host admits only literal module-relative resource files,
including the compiler provenance and raw glue; keep directory isolation and byte
verification. For cube progress beside a pending display, capture the original
frame and distinguish the encoded face from sibling presentation readiness.
Only matching target/generation encoding and its accepted fence advance a face.
The existing exclusive Render cold-producer child retains the full stock, Skin,
scene-data, planar and retained-GI files after run 44024988647's coverage timeouts;
keep their case bounds, immutable timing identity and explicit added reservations.

For a new Dawn file absent from the measured core cohort, register its conservative
forecast in the existing `fileReserves` map. Include those reserves in exact core
discovery without rewriting historical receipts. Retain the largest-file fallback
until complete Linux child evidence qualifies its own cost; a local native pass
is correctness evidence. Run the roster/placement owner through Node Focus before
publication and retain all four final-head Dawn lanes.

When reducing Browser device or case counts, update the workload budgets and
validate both directions through
`pnpm ci:focus --kind node --select scripts/ci/__tests__/browser-work.test.mjs`.
Keep real Browser execution to confirm the new counts.
For project-session ownership in DevKit coverage, exercise the actual Vite
lifecycle plugin on two short-lived servers. Preserve delayed admission,
replacement and stale-owner close. Keep complete shader and Pack preparation
in the browser journeys.

Lighting Channels keeps the complete Forward/Deferred live masks and uses the
physical material's directional and rectangular lights for core replay. Use
fresh-device falsification for both families and verify the emitted native
evidence before qualifying the CI change.

For ordinary Dawn timeouts, run the failed cases against the PR profile with
their case deadlines. Wet-hull keeps all 300 simulation steps and five phase
readbacks on the smaller moving window. Level/View retirement still observes
three full unload/attachment-resize cycles and 42 rendered retirement frames
per cycle. Direct full runs retain the wider hull window and eight cycles.

For stalled CI artifact restores, check body progress and the enclosing transfer
deadline. Keep the accelerated restore's 25-second idle retry inside its existing
120-second wall bound, plus exact product SHA and digest checks. Core and SDK
use the common 128 MiB range threshold. For larger archives, a transient range
failure closes all writers before requesting a fresh single stream. Preserve
integrity failures and ordinary downloads' independent body-idle policy. Use
Node Focus for the downloader and input-preparation owners.

For render-worker recovery, retain separate Worker termination and explicit GPU
loss after confirmed dynamic-mesh admission, including replacement frames.

Before publishing source repairs, run `node scripts/ci/check-webgpu-compatibility.mjs`.
It inspects only the PR's changed RHI/WASM/WGSL/native-WebGPU inputs without a
checked-in snapshot file. When compatibility inputs changed, record a concrete
`WebGPU-Compatibility-Review:` line in the PR description or commit message and
keep semantic/GPU acceptance gates.

Transmission Dawn partitions verify the complete assertion count, including
skipped rows in each native child. When adding cases, update the feature
partitions and the Smoke roster-count tests together. Preserve the canonical
60-frame receipt and run the affected native owner before publishing.

For checkout `git clean` failing on inaccessible root dependency shims, clear
only the current runner workspace's `node_modules` before checkout, from the
runner temporary directory with noninteractive sudo. The existing later install
cannot repair an earlier checkout failure. Exercise the exact shell's path and
symlink boundaries with the setup-node-pnpm Node Focus owner; retain successful
sibling checks through the explicit repair declaration.

For a dense procedural watershed cook exceeding its existing case bound, inspect
the author generator's repeated shore calculations before changing admission.
Derive immutable edge coefficients once and preserve exact nearest-distance
arithmetic when pruning impossible candidates. Compare the complete Pack output
digests and run the original instrumented coverage child. For queued DOM toggle
errors after fixture teardown, retire the form's section and document listeners
through its existing removal owner before closing the realm.

If the dense Watershed cook still exceeds its original 5-second bound, inspect
duplicate height evaluation across Terrain variants and slope neighbors. Share
invariant heights within one Pack build, preserve exact numeric coordinate keys
and independently apply the variant offset. Verify every sampled height and the
complete Pack output digest, then execute the complete Water coverage child.
Do not round coordinates, coarsen the Terrain or raise the case deadline.

Water's registered CPU Node projects (`@forgeax/water-mesh-demo` and
`@forgeax/water-r8-integration-acceptance`) derive unit and coverage Focus
package-only preparation from the existing project roster.
Do not build an unused Engine
shader fleet before that complete instrumented child; preserve the original
preparation failure and keep runtime consumers' Engine prerequisite. Common
coverage runner changes require fresh shard qualification.

After run 44023395616's Dawn lane timeout, retain the complete core-profile
ordinary/native receipts and unfinished GI forecasts. The current one-pass
sequencer backfills the complete-owner exchange between Direct Light/GI-6 and
Surface pipelines. Modeling captures retain first start even beside a larger
reserved owner. Keep four lanes, every native lifetime and the original bounds;
qualify changed Dawn placement and Node contracts fresh.

For run 44681831426, use the completed GI-4 and GI-6 receipts to redistribute
the native load from lane two to lanes one and four. Retain the previous
ordinary-2 forecast and the original forty-minute step. Replay every retained
cohort locally and qualify all four Dawn lanes fresh.

For run 45660863359, exchange the complete Transmission and Renderer groups
between Dawn lanes two and four. Keep the existing ordinary forecasts and
the forty-minute step. Replay the retained cohorts and qualify all four Dawn
lanes fresh.

For run 45672761560, keep the completed S6c Modeling case in Core with its
native render assertions and original deadline. Run it in an exclusive Dawn
process on lane three and move Screen Probe Support to lane one. Replay the
retained cohorts and qualify all four Dawn lanes fresh.

For run 44681831426's Browser process timeout, retain the complete Level case
receipts and the interrupted Editor and bootstrap URL evidence. Isolate Level
and Editor, and drain neighboring Browser work during the Editor owner.
Keep the original case and process deadlines. Requalify all four Browser
shards after changing group placement.

For the cold path-tracer timeout in run 44691088768, request each probe's
material publications through the shared real cooker. Keep all nine
publications in the complete file, along with the fresh replay device,
original sample counts and 120-second case deadlines. Qualify lane one fresh.

When rebasing this Three compatibility series, retain the split node-input
family's complete cases through deterministic fold/expand placement; do not
restore historical layout fitting. Shader Compiler and Modeling unit/type Focus
use the existing package-only prerequisite, while source-producing coverage
keeps its explicit current prerequisites. Cold Audio Worker dependencies must be
optimized before the page imports them; keep native stereo and timeout oracles.

For retained-Shell refresh failures, preserve the first terminal diagnostic and
check pagehide before socket disconnect. Revoke the retiring caller's result
admission immediately; only an independently authenticated replacement may
publish ready. Reproduce a preview close already in flight when pagehide arrives:
old-realm transport interruption must not poison replacement admission, while
native cleanup failures and timeouts remain visible. Manually advance the watcher
interval after the real owner removal and await its next scheduled check before
advancing the grace clock. A schedule from a check already in flight can precede
the removal; its count cannot prove empty ownership. Keep real disk locks and
process identities. An empty observer fixture needs a
backend root separate from its game. After retirement, `projectTarget` is null;
the previous identity remains in `projectStatus.target`. Embedded fixtures await
the published project document and its Engine readiness marker before reading
the live target. The root View broker must forward Engine status changes even
before a browser connects. A View restart retains the backend but retires its frontend lease;
explicit same-root admission must recover the exact lost Engine session, not
reuse its failed target or replay a non-lost failure. Retain the new-target
assertion and real rendered frames. Hidden iframe probes
must settle on the Shell clock, retaining World and stopped-submission oracles;
the hidden document cannot supply rAF. Native content exports retain one latest
Blob URL until replacement or panel disposal. Qualify delayed downloads and
cleanup in Chromium, then retain the real SDK persistence/reopen journey.
Wait for the enabled Save action before starting the native download deadline;
observe the click and download together so readiness failures retain their cause.
Qualify inspection held beyond the download budget with the real browser button.
For a same-document library embedding, its Shell already occupies the Engine
target URL. Reuse that document's Engine presentation; a second project Frame
would replace its live Host socket. Preserve the actual preview/Play/capture
journey and qualify native X11 window visibility on Linux.
For resource replacement with a lagging child subscription, cancel only the
retired preview lease and serialize retirement with new placement. Preserve the
new preview request while its state read observes the old target's withdrawal.
Pack reveal and page listing use the same Shell-owner population, excluding
embedded aliases. Keep red/green owner regressions and complete texture,
authoring and Modeling browser qualification on the retained-Shell contract.
Modeling checkpoint errors must surface before the unchanged wait deadline, and
failed live-preview evidence must fail the journey. A missing platform Dawn
addon blocks native model images; browser WebGPU cannot qualify that owner.
View unit entries include package-local adjacent and `src/__tests__` regressions. Verify the
actual runner population before calling a directly invoked regression covered by CI.
If an external failed-target query masks its renderer cause with a routing
mismatch, retain that session's published document/target identity for dispatch.
Keep live `projectTarget` null and reject foreign identities; the session owns
the original operation failure.

For View/SDK failures after retained-Shell startup changes, read the actual
failure screenshot and document URL before retrying a locator timeout. Project
admission uses Next, a plain Shell URL and one Engine project iframe; inspect
renderer globals and resource canvases in that Frame after its readiness marker.
Keep Shell controls in their parent document and retain pixel, capture, frame and
refresh assertions. Normalize browser URL comparisons and put `project` inside
JSON command input instead of mixing named flags. CLI-adopted sessions persist
root/target identity without requiring an explicit entry URL. SDK packaging must
include the real project-document helper and cold-import it from the installed
tool. Fixed MCP carriers need the service's stable binding heartbeat; native
Codex migration remains routing-owned. Projectless diagnostic pages must not auto-open the chooser.
App test providers publish lifecycle status/document through the owning contract;
missing fixture fields must not bypass capture/artifact assertions. See the
[paired repair route](../../scripts/ci/README.md).

Core builds packages and publishes the source library with the Pack catalog.
The standard-capacity projection forwards those outputs. Retain verified source
and payload identity, actual Core execution and original successful attempts on
consumer-only retries. Stable and WebKit require the successful Core compiler
artifact before native preparation. Preserve the independent reference and
legacy carriers and the original GPU assertions.

The PR SDK seed reuses the exact Core archive's two Three program strings and
missing declarations via `--reuse-core-build`. The SDK builds JavaScript,
checks and emits declarations with fresh maps and executes installed consumers.
Candidate and independent source builds retain cold preparation.

For the sealed-successor Browser cleanup case, record the Host's admitted
frame at pause and compare it with the last Render Worker receipt. Drain
through that frame within the original resume window before normal disposal
with a pending remote eval. Keep the separate forced-disposal cases and their
5-second Render Worker and 10-second source boundaries.

When a Host-only Audio Worker times out after Vite reloads, check the exact
optimizer route from the affected Browser group. Admit nested `clipper2-ts`
through its installed Water owner for the spatial Audio fixture and verify
its real audio and Worker assertions within their original deadlines.

For shared-input source recovery OOM, admit the existing source producer budget
before loading its compiler plugins and remove fixed orchestration heap arguments
at the caller. Keep the cgroup reserve and four-worker cap; verified projections
stay light. Preserve the original OOM and skip empty post-failure diagnostics,
while retaining mandatory successful-run roster evidence.

For a slow runtime metrics job, separate setup from actual producer time. A disabled,
unbudgeted software-compositor FPS probe must not install a second browser. Preserve
the real sandboxed Browser path, original LOD/GPU assertions and sixty-frame smokes.
For delayed shard admission, compare the Core completion timestamp with the first consumer step. Core owns both artifact IDs and the shared input fingerprint. The SDK verifies both uploads against the identified producer execution.

For Core-transfer recovery, check the existing shared artifact's independently
verified BASE companion before compiling that profile again; do not substitute
POINT, relax fingerprints or add another transfer/job.
If Engine-without-View fails after recovering Shared but losing Core transfer,
admit that same BASE companion across the separate source projection. Preserve
the parent revision, rebuilt compiler fingerprint and payload verification;
do not copy parent JS or manufacture a source receipt. Run the Core restoration
and Engine-without-View source contracts together, then the actual Linux source
verifier. Budget changes also run Primary's typed execution/lifecycle cohort,
not only the Node preparation contracts.

For a Coverage timeout after fast verified input restoration, compare complete
child costs and actual parallel/exclusive phases before blaming transfer. Admit
only successfully completed children into the existing replay ledger, preserve
interrupted/unstarted forecasts and all prior windows, and rebalance the same
four jobs. Run the complete coverage placement contracts and qualify all four
changed lanes fresh. A placement replay cannot replace that runtime evidence.
For repeated native Vitest startup, the dedicated Dawn configuration can reuse
source/config/lockfile-keyed transforms while retaining separate GPU lifetimes.
Run the real same-size/same-timestamp source-invalidation contract and the
original complete pixel owner before qualifying the changed Dawn lanes fresh.
For timing-ledger repairs, run the actual Core `pnpm run lint` before publication,
including every new JSON receipt and fixture. A focused source-file lint misses
JSON formatting failures that block all downstream consumers. Preserve every
parsed measurement and provenance field through formatting; canonical structured
receipt hashes may ignore whitespace, while historical raw log digests stay fixed.

For uniform slowdowns across complete Dawn owners, compare actual CPU models,
native binary identities, driver versions and pressure alongside quota capacity.
Matching runner labels and CPU counts do not establish equivalent throughput;
affinity modes can follow different CPU topology rather than a binding defect.
Qualify the slower observed CPU class before closing its timeout failure. Daily
native pairing uses only measured one-slot owners inside the existing two-worker
capacity, at most four raster threads per paired child. Unknown or large owners
retain both slots. Preserve initial reserved starts, then backfill longer native
forecasts first from the existing timing authority. Keep membership and historical
values unchanged. Preserve fresh processes and drain native work before ordinary
workers; full/diagnostic execution remains serial. Measure complete matched
owners and container peak memory, and qualify all changed lanes fresh. Serial
history is a forecast, never paired acceptance. Do not extend original bounds.

Refresh daily Dawn placement with complete matching-profile child costs,
conserving both ordinary worker slots and native process wall time. Preserve
larger historical observations and early-start reserves; a latest-only layout
can regress earlier cohorts. Run the complete roster/replay contracts before
fresh four-lane qualification.

For repeated missing-declaration preflights, inspect whether an owning JS build
clears `dist` or emits bundled entry declarations. Adopt the shared tsup policy:
`tsc` owns the complete declaration graph, JS preserves it and prunes only obsolete
JS chunks after success. Do not mask missing outputs in the preflight or increase
its timeout. Reproduce loss using the actual package configuration, then verify
preservation and a subsequent cache hit.

For Naga or shader-compiler unit/type Focus, use package-only preparation. These
build-time owners consume raw WASM and cannot need a precompiled Engine profile.
The six exact publication/registry JSON fixture files use the same preparation;
their complete source/row/transaction assertions and native Node probe remain.
Use package-only Focus for `packages/pack/src/__tests__/runtime-publication.unit.test.ts`.
This fixture owns the complete Pack inputs for its canonical digests.
Keep the full Shader project and real manifest consumers on Engine preparation.
Keep runtime/profile consumers on their original preparation route. If source
compilation itself is expensive, reuse only definition-independent Naga import IR
under exact source equality for the retained registration prefix. Preserve contiguous
native span indices by rebuilding its changed suffix, never replacing a hole. Keep
option-map conflict admission, fresh entry
validation, automatic-binding allocation and conditional-import fallback.

For duplicate compose-to-reflection parsing, transfer only the checked writer's
owned consumer IR under exact WGSL-byte equality. Apply the existing portability
normalizer before independent reparse, validation and full buffer-ABI comparison.
Keep one bounded, one-shot witness; changed sources parse fresh. Preserve public
phase calls, opaque handle ownership, render-entry checks and complete reflection.

For repeated quality fixtures, share only inputs proven invariant across cases.
TemporalUpscaler's 8x raster reference is independent of the configured temporal scale; retain
fresh temporal histories, every frame, motion-stop check, capture and pixel bound.
Input/time DevKit tests keep a real Unlit box and browser without unrelated lights.
Require actual native/browser execution after these fixture changes.

For expensive metrics-only app builds, inspect whether the owning bundle-size
declaration has a regression threshold. The twelve unbudgeted Water app size
diagnostics are retired with explicit reasons in their manifests; do not restore
complete builds for missing informational measurements. Keep package size gates,
every declared threshold and independent app/runtime acceptance.

A standalone cold-source Focus must use the shared capacity-derived compiler
admission, matching the CI capacity preflight. Apply the group's documented
heap and compiler allowance, smaller explicit requests and original case
deadlines. [Coverage admission](../../scripts/ci/README.md)
Keep the two-worker 889.57-second sample; qualify the complete cold owner after
changing its default instead of extending its 900-second deadline.

Run 44046829101 also requires exclusive cold-source admission for the complete
glTF transmission/physical imports, imported/Scriptable Standard Pack publication,
and material-cook/GBuffer/static-switch/Worker-pool Compiler files. Extend the
existing Compiler and Pack owners, preserve their historical receipt labels,
and mark self-producing consumers package-only. Keep glTF in the existing
serial publication batch instead of paying another cold child startup. Keep all cases, portable
contexts, instrumentation and original 30/60/90/120-second bounds. Requalify all
four Coverage shards and their aggregate when this membership changes.

For the Standard material alias coverage timeout, retain the full material
cook in its standalone file within the existing exclusive source compiler
group. An independent file starts the single-material program pool without the
previous multi-material batches. Keep both backends and the original deadline.

For cold source Coverage Focus, derive package-only preparation from the
canonical group's explicit prerequisite. The standalone DFG/Surface owners
produce their own input; do not compile unused point/base profiles first.
Other consumers retain Engine preparation. Preserve instrumentation, compiler
budgets and every selected test; a cancelled preparation is not acceptance.

For repeated identical cold Engine source compilation, consolidate the assertion
sets in the existing DFG cold owner. Cluster ABI, resampling publication and DFG
fit/LUT inspect one fresh full source result; real Vite publication remains an
independent cold build. This current ownership supersedes older prescriptions
below to retain three duplicate full builds. Keep variants, timeouts, coverage
thresholds and original historical costs; require fresh changed-owner execution.

Run the Deep Agent, GI and Learn Render native point-shadow smokes with their
source template publication. Investigate preparation failures through the
runtime compiler and selected program diagnostics. Keep the original frame,
pixel, shadow and deadline assertions.

> [!IMPORTANT]
> For Dawn placement, the current rule here supersedes older replay-window
> prescriptions below. Use current conservative weights and complete-owner
> reserves through the deterministic sequencer. Keep immutable historical
> evidence and its integrity checks; historical layout fitting is retired.
> Preserve all real runtime assertions, case/process deadlines and four lanes.

For planar capture/replay timeouts in ordinary Dawn workers, use the existing
serial Surface owner for both complete planar carriers. Keep the original
sixty-frame warmup, case deadlines, clip/multi-camera/replay oracles and four
lanes. Preserve `artifacts/planar-reflection/dawn/` in the existing failure upload.

For repair reuse that falls back with `coverage-artifact-unqualified` or a missing
metrics cohort, inspect actual artifact availability before changing declarations.
Successful CI must retain the original Core/shared, four Coverage and closed
metrics artifacts until their existing producer expiry; deleting them immediately
prevents qualified reuse. The shared deletion owner serves both normal cleanup
and the default-branch completion backstop. Keep large app transport cleanup,
original retry identities and failed captures; missing source identity retains
expiry. Backstop deployment follows normal merge.

For a repair-history query failure, preserve the original run/job/artifact cohort.
The shared qualification and artifact client retries bounded transient transport
failures, caches successful history only within one invocation, and reports safe
error codes. Authorization, missing history and exhausted recovery retain normal
fresh execution; an already inherited metrics provider instead fails closed to
prevent mixed evidence. Do not loosen cohort qualification to recover transport.

For View/SDK failures after retained-Shell startup changes, read the actual
failure screenshot and document URL before retrying a locator timeout. Project
admission uses Next, a plain Shell URL and one Engine project iframe; inspect
renderer globals and resource canvases in that Frame after its readiness marker.
Keep Shell controls in their parent document and retain pixel, capture, frame and
refresh assertions. Projectless diagnostic pages must not auto-open the chooser.
App test providers publish lifecycle status/document through the owning contract;
missing fixture fields must not bypass capture/artifact assertions. See the
[paired repair route](../../scripts/ci/README.md).

For private source submodule authentication failures after a checkout with
`persist-credentials: false`, retain the supplied `GH_TOKEN`/`GITHUB_TOKEN` in
the source preparer's child-only Git environment. The shared HTTP environment
owner falls back to that token only for `https://github.com` when no matching
header is configured. Keep existing configuration precedence, header-list reset,
pin validation and the clean-checkout regression; never persist the token.

For Host authoring publication timeouts under V8 coverage, profile the original
case with the admitted CI publication and existing workspace timing before edits.
Distinguish private parsed JSON ownership from borrowed public inputs; retaining
strict eager reflection, reference and source-digest validation is mandatory.
Compare complete cold-case time and peak memory, not an isolated faster helper.
Keep the original fifteen-second deadline and all publication/HMR assertions.

For an exclusive source-manifest timeout, compare completed-program progress,
lowering/compile phases and whole-process CPU/heap observations before selecting a
repair. `FORGEAX_SHADER_COMPILE_DIAGNOSTICS=1` is bounded build-time telemetry,
not a passed source build. Retain every family, variant, independent cold producer
and original deadline. A busy four-worker batch is not evidence of a queue hang.

For an unrecorded Modeling case failure, select its exact path with
`FORGEAX_DAWN_CAPTURE_TEST` in the Engine Dawn test owner. Instrument the real
constructor and existing four-argument ready-frame helper through the official
recorder; do not edit a frozen source submodule or substitute a device. Preserve
the original error, submissions and preparation/completion deadlines, and report
unavailable captures explicitly. Representative pipelines cannot qualify the
original device, descriptor or first draw.

For morph Surface SSR preparation failures, capture the first original SSR
submission and its native receipt before the failing readiness wait. Preserve
preparation settlement and pipeline inspection without awaiting another signal
or drawing a recovery frame. A post-failure tape cannot qualify the original
pending frame. Keep the original stage, case, frame and pixel bounds.

When the original receipt isolates SSR trace PSO compilation, profile that exact
native recipe before changing shader math. Keep tangent-plane validation outside
the inner coarse-march loop while retaining one traversal counter, candidate
order, failed-candidate resume state and all refinement/coverage checks. Compare
complete original mesh and skin replay outputs, not only shader byte size or a
diagnostic ablation. Keep the 64/1024 traversal bounds and original GPU deadlines.

When a cold first-use timeout follows passing pixels, preserve the actual tape
and separate process startup, native first use, hot replay and cleanup. Keep the
same device limits, original scenes and deadlines. A successful hot replay does
not qualify cold startup; a diagnostic source ablation does not qualify the
original fixture. Existing lighting specialization must follow the accepted
View facts, published variant domain and complete native cache identities.

For missing Outline pixels, preserve the fixture's bounded `artifacts/outline/dawn/`
tapes through the existing Dawn lighting/AO/GI failure upload. Inspect its initial
frame and pipeline demand before shader edits. An unavailable historical upload is
missing evidence; retain the original pixel thresholds, readiness and replay gates.

For VFX limit-16 GPU completion timeouts, inspect the live receipt and Renderer
state plus `artifacts/ci-focus/vfx-mesh-lighting/limit16/original-operation.rhitape`
in the existing Browser failure upload. Capture starts before construction with
an empty registry (250ms snapshot and 64MiB bounds) and ends on the original draw;
it neither waits for the failed GPU fence nor submits another frame. Preserve
explicit capture failure and all original readiness, pixel and replay gates.
For managed scene recording CPU failures, select
`packages/render/src/__tests__/managed-scene-recording.integration.test.ts` with unit Focus.
The fixture owns its shader manifest and uses verified package outputs. Keep Browser and
Dawn qualification for real-device recording.

For a visibility-extraction performance timeout, retain the completed profile,
all 101 samples, populations, ratio assertion and original sixty-second deadline.
Run the complete Render ratio suite through the maintained CPU-affinity owner;
compare interval CPU-pressure records before attributing the timeout to runtime
code. A local pass does not replace final-head Linux execution.

For `lint:internal` V8 heap exhaustion near 2 GiB, retain the primary step's
explicit 4 GiB old-space budget and the full scan, rules and diagnostics.

For `sdk-seed` failing to import `yaml` during source dependency export, reproduce
the clean-checkout module resolution. Prepare pinned pnpm/npm and run the existing
frozen workspace install before that complete acceptance owner, once. Preserve
the generated-workflow parser, all export/provenance assertions and the original
SDK execution bounds; a warm local dependency tree does not qualify bootstrap.

Inspect the `engine-package-size-<run-id>` receipt from SDK PR Preflight for
Engine npm packaging changes. The same producer rejects any final compressed
archive over 64,000,000 bytes locally and in CI. The receipt includes the paired
Engine revision and archive digest.

After a PR is opened, every subsequent update must use this workflow. The initial
CI run establishes its baseline; each subsequent push declares `CI-Repair-From`
to reuse qualified successful checks from the same PR. Change type, purpose and
size never exempt an update. The agent maintains the declaration without special
user wording or additional approval. A check that cannot reuse evidence executes
fresh within this workflow; it is not a reason to remove the declaration.

| When | Required action |
|:--|:--|
| Diagnose | Read the current PR head, CI run and jobs. Reproduce finished failures while independent jobs finish; keep their results. |
| Prepare | Pass relevant local `pnpm ci:focus` checks on the final candidate. Wait for the current CI run to complete before the next push; use that completed same-PR run as the baseline, even if its overall conclusion failed. If no CI run exists yet, establish the initial run before pushing another update. |
| Before each push | Preserve the PR description and replace or add exactly one `CI-Repair-From:` line with the baseline run ID or URL. Update `CI-Repair-Rerun:` for checks that need fresh execution, then read back the body before pushing. Follow the [declaration and artifact contract](../../scripts/ci/README.md). |
| Observe | Verify the new run targets the final PR head. Inspect `[ci-repair-reused]` steps and qualification summaries; record original run/job/source SHA for inherited successes and fresh results separately. A green check alone does not prove reuse. |
| Reuse falls back | Inspect the emitted qualification reason. Correct declaration or baseline errors before the next repair push; report missing history or artifacts. Keep eligible unrelated successes and let unqualified checks execute under the contract. |
| Qualify | Require complete final-head CI qualification through fresh execution or qualified reuse before merging. Advance the baseline to this completed CI run before the next update. |

Allow independent matrix siblings to finish on the initial run so the first repair can qualify their results.

For Core Coverage reuse, inspect the original group and artifact IDs in
`shard.json`. Verify the main-base input comparison, affected package closure
and complete merged thresholds. Missing or unqualified group evidence executes
fresh. For View, Dawn and Browser roster changes, use the retained native
owners and full-profile rules in [Core validation](../../scripts/ci/README.md).

Coverage core validation retains Modeling kernel suites, nominal S6 and
representative consuming motion and publication tests. The CI guide lists the
reviewed showcase exclusions and retained owners. Producers and merge select the
same profile. Core uses twelve Modeling partitions across four existing jobs.
Full-profile Coverage uses sixteen. Requalify all four shards after membership
changes and reserve unmeasured partition costs without reusing historical timings.

For run 43802933357's distinct failures, preserve their individual owners:
SDK source-export guards need the existing locked install first; cold authoring
publication needs existing exclusive coverage admission; the portable VFX core
carrier delegates redundant point-shadow directions to the unrestricted carrier.
Keep its original texture limit, timeout, IBL, depth and replay assertions.
The kernel and WebGL loss owners drain GPU neighbors in their original batches.
When a newly discovered Browser file leaves a trailing singleton, rebalance the
existing batches within their count and cost bounds. Retain complete discovery,
exclusive-runner admission and the full planner regression owner.
Morph's four backend/skin cases use the same existing singleton with exclusive
runner admission after a captured cold SSR preparation timeout beside another
heavy GPU group. Keep the original fifteen-second preparation boundary.
For mixed native/Three shadow readiness, run the interop file in a fresh process
and drain GPU neighbors. Preserve its 20-second bound, 60 completed frames and
native capture/pixel/replay checks.
Use the Renderer/Host optimizer HTTP fixture to distinguish loopback transport
errors from non-200 Vite responses or changed optimized dependency bytes.
View Modeling panel screenshots already exercise real highlight rendering; repeated
CLI pictures without another oracle are unnecessary. Record stage signals and
cgroup OOM deltas before attributing a termination to GPU or shader failure.

When View capability placement changes, rerun all four `view-integration-N`
checks. Keep complete command populations, live/cold chains, the thirty-minute
job cap and historical setup reserves. After a timed-out parent, record only
complete owner measurements; retain unfinished owners and their historical
forecasts when balancing the next placement. A completed cold-build stage inside a
cancelled parent does not qualify that parent; the new bounded compiler policy
and every remaining browser owner need fresh runtime evidence. Shared shader
admission may reuse live immutable facts only after current inventory and payload
bytes pass their owner checks; release must not retain a process-global graph.

Final-head qualification accepts inherited evidence; it does not require every
check to execute again. File categories and runtime changes alone do not justify
dropping the declaration. Failed, cancelled, missing and new checks and required
artifact dependencies follow the guide's execution and historical-recovery rules.
The required `ci-repair-policy` status is published by the existing `ci-core`
execution, retaining GitHub Actions attribution and scoped status-write permission.
Old workflow greens without that status cannot qualify for merge. Core enforces
the declaration before expensive
preparation; missing, invalid or stale declarations and unavailable history fail
the job and block merge qualification. Only the initial PR revision may omit it.
Same-revision retries and reopening retain their original baseline. This gate
adds no job or matrix lane. Recover a failed policy check through the same repair
workflow; never remove the declaration to force full CI.

The workflow reads the PR body captured in its trigger event; editing the body
after launch does not retrofit that run.

For a Terrain Basis recovery color mismatch, read the pixel and GPU errors in
the failed Dawn job. Inspect the exact phase tape in the
`dawn-terrain-basis-failure-*` artifact with RHI Debug before changing the
renderer. Preserve the 60 ready frames and both color thresholds.

The no-View source verifier uses ordinary `pnpm build:engine` and exercises
template admission and selected program preparation from its built packages.

A declared completed manual anchor may supply prior successes only after the
repair owner verifies the repository, branch and independent commit-to-PR
association. Peer workflows must use the same original commit. Keep the actual
manual run/job/source provenance; missing evidence executes the check normally.
The current repair workflow itself still runs as a PR event.
Its calling jobs need `actions: read`, `contents: read`, and `pull-requests: read`
for the independent association check in private repositories.

For a View capability introduced alongside an Engine PR, declare the full
`Engine-Revision` in the View PR before pushing. View's CI context selects that
paired Engine source; its repair declaration preserves a qualified architecture
success while failed/missing build and browser consumers execute. Keep the exact
paired artifacts and actual GPU/View acceptance. See the same CI guide.

For a partial coverage repair, retain passed shard executions and restore their
original artifacts through the shared repair artifact owner. Covered source and
compiler inputs are checked during shard admission against the digest-verified
original coverage map and original execution SHA. Changed inputs select that
shard's normal fresh execution before a reuse marker; missing evidence does too.
Keep the aggregate's strict validation and every original artifact/source hash.
These inputs must remain unchanged; the existing merge still requires the
exact complete group partition and all original thresholds. Do not rewrite an
old artifact's source SHA or treat an interrupted child as completed evidence.
Historical placement tests replay their original project/file roster and recorded
costs; current CI discovery still includes newly registered inputs. Keep the
original budget assertions and distinguish forecasts from completed execution.

For SDK CI repair, retain each qualified successful consumer even if another
consumer failed. The repair aggregate fetches and checks original artifacts with
their run/job/source identities, alongside the freshly executed failures. Missing
or inconsistent provenance remains a failure. Normal SDK/publication acceptance
still requires the complete same-source byte cohort; never rewrite an inherited
receipt to the current SHA or SDK version.

After a failed-only retry, shader admission matches a copied successful producer
to its original execution through complete job history and exact start/end times.
Keep its original attempt's artifact name, job ID, source SHA and digest. Missing
or ambiguous history and a new execution without its own artifact remain failures;
do not rerun a passed producer or relabel an old artifact to repair admission.

For a coverage timeout without an assertion failure, compare interval deltas
from the affinity owner's pressure samples. Its explicit coverage command
retains raw host CPU accounting and cgroup CPU usage; another invocation opts
in with `FORGEAX_CI_CPU_TIME_DIAGNOSTICS=1`. Host
steal ticks, cgroup usage nanoseconds and throttled-time units remain separate.
Do not infer a new OOM from a cumulative peak or lifetime event count. Preserve
qualified passed checks, original partitions and deadlines while diagnosing.
When only one coverage shard failed, force only that shard fresh. Do not declare
the aggregate consumer fresh: that deliberately rebuilds every provider. The
failed aggregate executes normally and restores qualified sibling artifacts.

For selected-template startup timeouts, preserve startup inspection and receipt
metadata from that page. The daemon's private browser cannot supply its tape;
report the missing attachment. Retain startup and gameplay deadlines.
For MCP replacement Preview timeouts, use the current target's backend timing
and original restart milestones. Include Pack commit timings from both cleanup
snapshots; a late URL publication does not pass the original iframe deadline.
Failed startup attempts hand the current page/browser and original error back
before final teardown. Record diagnostics while that page is available, then
attempt each resource's cleanup independently through the caller's single owner.

For a View restore stalled in authored Pack production, use the existing
`FORGEAX_WORKSPACE_TIMING=1` backend records. Join source worklist phases and
native discovery/cook recipes by their process-monotonic `atMs`, source key and
GUID. Separate phase admission waits from actual recipe durations; retain
structured failures and starts without ends. These diagnostics do not qualify
cache reuse, a ready generation or the original View acceptance deadline.
The shared disposable-project reducer also visits nested Packs and caps their
declared procedural texture resolution at the supported 512-square minimum.
Keep the full modeling job, output identities, geometry, rig and animation;
never alter authored template defaults or omit a material to pass startup.
Qualify the complete View and SDK consumers with their original deadlines.

For `directional-shadow-candidate-failed` during IBL preparation, compare the
settled attempt's queue acceptance with `sceneSubmitted`. Accepted preparation
work has no current shadow pixel evidence and must not manufacture a candidate
error. Recording/submit failures and invalid light configuration remain errors.
Reproduce the complete `image-environment-presentation.browser.test.ts` owner;
preserve its real completion fence, pixel assertions and deadlines.

For Modeling Show preparation failures, read the original failure frame,
`preparation-events.jsonl` and final settlement under
`artifacts/modeling-show/dawn/` in the existing Dawn failure upload. Distinguish
an admitted pending native PSO from a missing preparation request; teardown
settlement does not qualify the original frame or pixels. Retain the original
90-second readiness, 15-second preparation and sixty-frame assertions.
Keep the Modeling Show in a two-slot native reservation to retain the
runner's admitted compiler and raster budgets during cold preparation.

For a live-sync smoke's flat canvas after a ready status, use `dev verify` when
the assertion requires rendered pixels. `dev capture` intentionally observes
the current surface, including preparation. Keep the final revision, UI text,
pixel and recovery assertions and the existing capture deadline.

When placement changes check membership, list every affected successful check
in `CI-Repair-Rerun` before pushing. They execute fresh; unrelated passed checks
retain their original evidence. Keep the execution deadlines and file roster.
When Dawn discovery or placement changes, use complete Linux receipts and rerun
all four native lanes.
If fixed native tails alone exceed a lane's replay window, redistribute complete
owners before ordinary backfill. Historical rows retain their observed roster and
explicit reservations; later discoveries still use conservative current capacity.
When a lane reaches its deadline during ordinary work, compare each completed
native owner with its planning cost before moving files. Carry the observed
reservation with the owner so ordinary backfill cannot consume the same time.
Keep interrupted work outside measurements. Run the complete Dawn roster Node
owner and qualify changed primary contracts plus all four Dawn lanes fresh.
Keep historical samples under their original source and worker identities. See [Dawn gates](../../scripts/ci/README.md).
After adding reuse, update workflow contract assertions to include its guard
while preserving lane, prerequisite-order and failure-evidence requirements.
The cross-repository Modeling candidate workflow shards only its Vitest suite
with `test:modeling -- --candidate --modeling-shard=<index>/4`; every shard
retains the Engine and Modeling builds, type gates, consumers and admission
checks. Keep its four jobs independent and qualify reuse with each expanded
check name and the checked-out Modeling head SHA.
An explicitly fresh coverage or smoke aggregate needs every producer to execute,
even after a fully green baseline suite. Preserve the exact artifact count; do
not mix a reused producer without current artifacts into a fresh aggregate.
For coverage history blocked before execution, include the current artifact
restoration step in the unrun-step guard. It must be skipped and unique when
present; retain older captures without it and reject any executed restoration.
Exercise the complete reuse owner with the current workflow-derived step roster.
A separate Linux host is not
a publication prerequisite; required Linux execution remains in PR CI. Keep
cancelled or failed attempts in the evidence.
For artifact-runtime preflight failures, retain the upload/install admission
guard and its canonical parenthesized status condition, such as
`steps.ci-repair.outputs.reused != 'true' && (failure())`. Run the complete
`artifact-policy-runtime` Node contracts; do not weaken their runtime check.

For a Bun portability rebuild missing pinned Water files, run the existing
asset-checkout preparer after Node setup and before input recovery and the
uncached topological build. Retain exact-pin and provenance validation, the
Bun-owned dependency tree, every runtime probe and the repair reuse guard.

## Other troubleshooting routes

For Bevy SSAO on/off pixel equality, inspect each receipt's presentation before
changing shading. A completed preparation submission has no scene picture.
Use the maintained ready-frame driver for sixty pictures per variant, preserving
the World during retries, both pixel thresholds and the failure images/observations.

For SDK source-export contracts failing to import `yaml` on a clean runner,
install the declared workspace before the complete contract roster. Preserve
every source policy test and use the SDK shader-artifact workflow-order gate;
a warm local dependency tree does not prove clean-runner preparation.

For SDK source Host disconnection, read the retained backend log before changing
transport. A shared shader inventory failure in an external temporary project
uses the producer's explicit workspace root, supplied by DevKit to
`forgeaxShader`. Keep missing-inventory and publication rejection; do not infer
the producer root from the temporary Vite project or substitute another profile.

For a missing bundle metric, inspect the owning declaration and artifact class.
Shader/Pack closures do not establish a compressed browser bundle. The twelve
unbudgeted Water app diagnostics and their unused preparation owner are retired.
Package/file/directory measurements retain all emitted bytes, missing/empty-output
rejection and thresholds; never fabricate a successful measurement. On Windows, use the existing
owning pnpm lifecycle entry for bench dispatch and VFX production; an entry guard
must compare native file paths rather than construct a file URL by concatenation.
Preserve producer failures and unavailable prerequisite reports. Follow the CI
operating guide.
For pixel-parity startup on Windows, execute the fixture's existing Vite
JavaScript entry with Node, retaining the owning pnpm fallback and both mandatory
builds. Preserve native spawn errors and producer exits; CPU transport controls
do not qualify either Browser capture.

For SDK seed `ERR_MODULE_NOT_FOUND` before production, inspect the exact failed
Node test's imports and workflow order. Source-export policy regressions use
workspace dependencies such as `yaml` and run after the seed's existing primary
workspace install, with pinned sources prepared first. Preserve every test and
reuse that install; do not add a second unconditional install, stub the import or
remove the test. See [SDK consumers](../../scripts/ci/README.md).

For an SDK PR seed canceled in its cold Engine stage, follow the SDK route and
inspect live child output. Same-head Main core base and shared point preparation
must finish before seed execution; the seed rebuilds its compiler before verifying
and restoring the original publications. Keep producer waiting distinct from the
unchanged 30-minute seed budget and reject missing or mismatched artifact inputs.
See [SDK consumers](../../scripts/ci/README.md).

For an SDK build OOM, inspect the actual `pnpm build:engine` stage and child
heap before changing capacity. The SDK packages Engine template sources and the
portable compiler. Keep the independent source and installed-consumer journeys.

For Stable/WebKit startup, check admission of the successful same-source Core
compiler artifact before inspecting runtime shader composition. A missing or
invalid tracked compiler remains a preparation failure. Keep the original GPU
assertions, sandbox and carrier deadlines.

For an app-dist admission failure, inspect the producer's Pack index and
transferred inventory. Cooked Catalog members use `*.runtime-pack*.json`; align
the required-path contract with the producer and preserve the membership and
body guards. A native smoke that queries the app's Catalog also needs its root
GUID declared in the Dawn roster or its package's
`forgeax.smokeArtifacts.packGuids`. Hello Text and Bevy Text2d both declare
the DejaVu Font root.

On Windows and macOS, local Browser work including the compatibility scene
selects the physical GPU with `FORGEAX_BROWSER_GPU=native`. Keep the physical GPU
lease when applicable.
Adapter identity admission, sandboxing, original frames and deadlines remain
required. Browser/Dawn `--continue-on-failure` collects independent complete
owners while retaining a nonzero aggregate; local native results do not qualify
the default software CI carrier. See [CI operations](../../scripts/ci/README.md).

For absolute CPU-tier failures, verify the actual heavy-pool capacity and keep
the canonical runtime-only Vitest route with coverage and typechecking disabled.
Retain CPU-pressure receipts, complete cases, samples and original budgets;
complete typing still belongs to the coverage owner. A different-host Focus pass
is diagnostic evidence, not replacement for the failed required check.

For readiness-related pixel or capture failures, separate physical preparation
submissions from completed scene pictures. A first ready native GPU completion
after signalled pipeline preparation shares the original settlement budget;
pending/steady fences retain 15 seconds. Close a recording at each physical
submission, re-arm exact-frame observations, and let timeout-control clocks
advance through the current owner budget. Follow
[readiness-aware test drivers](../../scripts/ci/README.md).
Publication submitters return the receipt before awaiting GPU completion, so
the readiness driver sees its preparation signal. Recycle the packet only after
physical completion and await recycling in `onCompleted`. Keep bounded failure
evidence and the original owner deadlines.
Lighting-channel recovery follows that same transaction: re-arm observations
and a single-submission recording on every physical attempt, then retire pending
observations after completion before retrying the unchanged World snapshot.

For green main pushes with skipped runtime owners, inspect post-merge
qualification. Reuse requires identical Git trees and the latest matching PR
CI success; unchanged main alone is insufficient after an early admin merge.
Pending/failed/cancelled runs and missing API evidence retain full CI. Follow
[post-merge qualification reuse](../../scripts/ci/README.md).

Before an admin merge, run `pnpm ci:merge-candidate check --pr <number>` and merge
only on `exact`: PR CI tests the head tree, so a head that lacks the base tip was
never tested as `main` will hold it. On `drifted`, merge `main` into the branch and
let CI run on the new head. After the merge, `verify --pr <number>` must report
`verified`. See [merge candidate](../../scripts/ci/README.md#merge-candidate).

For failed PR matrices, inspect the first failed child before cancelled siblings.
Ordinary PR matrices release remaining runner capacity on failure. Explicit
CI-repair iterations and push/manual runs retain independent sibling results for
reuse or diagnosis. Interrupted owners provide no timing
samples. Recover the original owner with `ci:focus`, then complete the full
workflow including all cancelled siblings before qualification. See
[failed PR matrix admission](../../scripts/ci/README.md).

For a file-discovery CLI oracle, compose the canonical owner with the existing
shared Vitest policy instead of importing the root entry and then replacing its
project list. The latter still constructs discarded Browser/Dawn projects.
Keep the real CLI collection, file assertions and original test/child deadlines;
qualify the complete instrumented coverage child on local and Linux hosts.

For a Dawn ordinary child that consumes its native tail's window, retain complete
process overhead in all four children and replay their whole-file shares in the
existing sequencer. Preserve older snapshots, uncompleted-owner forecasts and
the 2,200-second replay bound; do not extend forty-minute steps. Ordinary membership
changes require all four fresh native lanes. Follow
[Dawn execution](../../scripts/ci/README.md).
For a compact-owner exchange, use Linux Focus to execute both complete compact
groups and the interrupted native journey. A green placement replay alone does
not qualify the new native execution.
For a partial completed cohort, admit only completed process overhead and native
owners; retain interrupted-owner forecasts and every older replay. Timing archives
are decoded by `config/dawn-timings.ts`; independent golden receipts remain test
fixtures. Consolidating a native texture case into its existing mipmap owner keeps
all assertions and budgets, and changes membership in all four fresh Dawn lanes.
When a merge introduces ordinary Dawn files, replace their largest-file
fallbacks using complete successful child receipts with shared process overhead.
Replay the original file roster for each historical receipt and verify current
discovery independently.
Until complete receipts exist, backfill new discoveries after measured owners
without displacing their qualified lanes. Retain the full fallback cost and
global largest-file spread, then verify every historical window and the complete
current roster before fresh four-lane qualification.
For Import's browser-entry coverage timeout, keep the real Vite build in its child
fixture and all module/export oracles in the instrumented parent. Preserve both
deadlines and qualify the entire owning coverage group.
For partial ordinary cohorts, record explicit inherited file forecasts separately
from complete process observations. Freeze missing-file forecasts in older
snapshots before admitting later measurements; retain global maxima for capacity.
Check forecast provenance, full-file conservation and every original replay window.
Freeze older missing-owner reservations before a later completed measurement
raises the global maximum. Keep interrupted ordinary process costs unverified;
partial file durations may inform explicit forecasts with conservative startup
overhead, but do not become completed process samples.
For a pair-swap placement minimum, bounded cohort-rank and first-wave restarts
must retain the same largest-file spread, retained capacity and replay windows.
Freeze missing native-owner forecasts as well as ordinary-file forecasts. If
pairwise refinement stalls, compare the bounded deterministic first-wave seeds
against every retained cohort; preserve capacity and the largest-file spread.
If cold-owner reserves concentrate real work on other lanes, exchange complete
native owners before changing ordinary-file search. Preserve every reserve and
deadline, then qualify all historical replay windows and four fresh lanes.
For a Browser job cancelled after its complete test roster, inspect the remaining
smoke tail. Move the complete server/pixel/cleanup owner to measured peer headroom
within the existing four jobs; preserve both lighting paths and all deadlines.

For a coverage lane timeout before its serial tail drains, replay completed child
costs from all four jobs. Update only complete observations, retain inherited
reservations and keep interrupted/unstarted owners at their admitted forecasts;
follow [coverage execution](../../scripts/ci/README.md).
For cold ScriptablePack Worker timeouts beside another coverage compiler child,
retain the complete captured-JSON and publication-clock files in the existing
exclusive Pack publication owner. Keep single/reusable execution, artifact
cleanup, V8 instrumentation and the original 5-second and 15-second bounds.
Expanded batches retain historical timing identity and add an explicit current
reservation; qualify the complete child and every retained replay window.

For a cold Surface Pack inheritance timeout, run the complete exclusive child
with Coverage Focus. Inspect the material Worker's nested program allocation
before changing the outer worker count. Preserve the complete source variants
and original 30-second case bound. See [coverage ownership](../../scripts/ci/README.md).

For an instrumented asset-library catalog timeout during native Water cooking,
route the whole library integration file with the existing exclusive DevKit
bootstrap owner. Preserve its receipt identity and original observation; use
`reservationWeight` for combined capacity. Keep every case and deadline, replay
all retained scheduling windows, and rerun all four coverage producers plus the
aggregate when membership changes. Follow the CI guide's coverage routing.
Select `packages/devkit/src/__tests__/asset-libraries.integration.test.ts` through
coverage Focus to qualify both complete files under their original budgets.
For an ordinary Render coverage half stranding a one-worker job, preserve its
complete import/test/cleanup receipt and place it on an existing job that admits
two ordinary workers. Keep the workflow's worker budget, native isolation and
all historical replay windows; every whole-lane rotation and optimizer mutation
must preserve that execution policy. Do not restamp one-worker wall times as
two-worker observations. Complete final-head CI qualifies the changed placement.
For a late cold direct-DFG owner canceled by the job limit, retain its partial
receipt separately and reserve its existing full case budget without extending
the case or enclosing job. Admit only completed children into a distinct cohort;
unfinished owners keep explicit forecasts, including forecast-only owners with
no observation. Preserve previous forecast identities. Measured-cost greedy
restarts must admit constrained two-worker halves before unconstrained peers.
Replay the new cohort and every retained historical window before publishing.
For a Modeling image disappearing during the View journey, retain its actual
failure picture, DOM and journey JSON in the existing View failure upload before
attributing a cause. Record page crashes and correlate backend/cgroup evidence;
another diagnostic's screenshot is not the failed frame.
For a real Vite child crossing its short browser-entry bound inside a broad
instrumented Import group, keep the full file in the existing exclusive
publication batch. Preserve the explicit historical receipt even when another
project is visited first, reserve the added case separately, and retain the
real bundle and all export/identity/Node-leak assertions. Rerun every coverage
producer and the aggregate after changing membership; do not extend either
the child or case deadline.
When pair and three-group moves strand a retained window, qualify the existing
search's four-group cycle with complete replay contracts and Linux Focus. Keep
the same whole-group admission, search bounds and historical measurements.
Compare complete child times across unrelated owners before attributing a
uniform slow cohort to the changed runtime. Admit that run as its own scenario;
never replace its unfinished owners with cancellation durations or erase the
preceding complete cohort's source identity. Membership changes require every
affected lane to execute fresh.
Record a partial run as its own replay; preserve the admitted complete cohort's
observations and source identity. Raise underestimated reservations without
restamping that cohort, and retain all older replay headroom bounds.
Derive current capacity through the existing `reservationWeight` from later
complete replay receipts. Keep the earlier complete seed's historical cost and
missing-owner identity; qualify both historical windows and current capacity.

Qualify distinct frozen, current and retained-max forecasts through the same
two-slot replay model; larger placeholders can change greedy pairing. Use
recorded-cohort restart seeds and bounded whole-owner lookahead for a remaining
placement minimum. Never round away an overrun or replace its recorded window.
Runtime-only coverage ranks child launch order by mean cost normalized to each
applicable replay budget, while keeping broad halves first; reuse that order in
every replay. Typecheck-enabled planning retains cohort ranking and its fixed
job-zero preflight reservation.
A forecast-only placement seed must revalidate the exact roster, execution
mode, every admission rule and all retained windows before use; reject stale
seeds and retain normal planning. It never substitutes for complete CI.
Record an explicit fallback for every missing owner; a job-limit cancellation
supplies no completed-child timing sample. Repeated slow waves remain separate
scenarios; retain larger forecasts for interrupted or unstarted owners. A late
subdivision cancellation does not prove a subdivision regression when the
preceding complete wave consumed its window.
For a partial four-shard run, record only completed child timings and keep each
interrupted or unstarted owner's admitted reservation. Run all four producers
and the aggregate fresh after a coverage-placement change.
If measured work exceeds ideal lane capacity, stop tuning placement alone.
Modeling file workers may use bounded heavy-runner admission; keep V8, file
isolation, full cases and heap/deadline limits. Measure complete children and
resident memory; a plain or shared-module pass does not qualify that route.

For multi-camera Browser process timeouts, retain the complete World,
publication and published-VFX owners in separate exclusive processes. Keep their
180-second cases,300-second process bounds and existing frame/pixel/recovery
controls; use the Browser gate guide rather than retrying a slow combined file.
When Render Worker recovery and full-Renderer pressure share a process that
exceeds 300 seconds, keep recovery and both pressure tiers as complete
singleton/exclusive owners. Preserve the original 180-second cases, 300-second
process bounds and four-job matrix; rerun all four Browser producers after the
membership change.

For cold material-output readiness failures, inspect actual first-frame pass
timings and native pipeline requests. Reuse generation-owned asynchronous PSO
preparation; missing required pipelines or material entries keep presentation
pending. Preserve sixty completed frames, reference/replay controls and original
bounds; follow [Browser gates](../../scripts/ci/README.md).
For CSM capture preparation timeouts, verify the maintained runner-affinity
wrapper also owns the Browser's GPU worker threads. Preserve the first error,
original readiness bound and complete scene; no tape exists before admission.

For LOD CPU admission beside improved GPU timestamps, inspect both clocks in
version 5 evidence: submitting-thread CPU owns the synchronous draw gate;
process CPU also includes native workers and remains a raw diagnostic. Preserve
the 20% CPU limit, both sample orders, complete windows and all GPU/falsifier gates.
Use `ci:focus --kind performance --select hello-lod-occlusion` for the real
Linux producer. Its separate `hello-lod-occlusion-profile` selector enables the
existing bounded phase captures; those instrumented samples do not qualify
ordinary performance admission. Retain failed raw evidence and full PR metrics.

For GI off/dark byte mismatches after pipeline preparation changes, inspect the
baseline image's receipt before changing shading. Image oracles use the shared
ready-frame driver without advancing World during retries; preserve exact pixels,
volume state and replay controls. Follow [native acceptance](../../scripts/ci/README.md).

For a direct-light attachment-provenance timeout, distinguish its two completed
scene frames from the spot-shadow convergence captures. Preserve the 15-second
case bound, all attachment assertions and the complete eight-case Browser file;
follow [Browser gates](../../scripts/ci/README.md).

For a primary manual-override stance failure, inspect the named workflow field
and run `node apps/hello/triangle/scripts/ac-08-grep-gate.mjs` on the exact source.
Keep its rule unchanged. Native publication follows strict job failure policy;
core preflight rejects policy drift before expensive preparation and matrices.
For its 30-second process timeout, inspect source enumeration and token filtering
before changing test placement. Preserve symlink coverage, all rules and the
original deadline; run the source-inventory regression and complete stance gate. Share physical
reads and lexing across the existing source rules without retaining the whole
source tree. Run the complete owner locally and on Linux with
`ci:focus --kind node --select scripts/ci/__tests__/rapier-release-payload.test.mjs`;
`node` uses the file's real Node runner, not an empty Vitest selection.
The complete Rapier payload file runs serially before the primary Node pool
when its full-tree scan competes with a TypeScript compiler contract. Retain
the source scope, one-read assertions and thirty-second subprocess bound.

For Rapier setup cache `ECONNRESET` followed by source rebuilding, use the
source-keyed release fallback before optional cache transfer. The unchanged
producer owns both dimension keys and final byte/inventory verification. For a
Linux inventory mismatch after Mac packaging, inspect the archive's AppleDouble
members and regenerate it without host metadata; never relax the inventory. Keep
rollback, locked source fallback and all runtime/sixty-frame owners; follow
[CI input recovery](../../scripts/ci/README.md).

For FBX/Basis setup delayed by optional cache, use the shared preparation owner
in main, Focus and SDK. Release readiness precedes cache admission; strict
complete-file checks retain the locked source fallback. Preserve the real FBX
parse, Basis encode/transcode and all runtime owners. Follow
[CI input recovery](../../scripts/ci/README.md).

For UI Blitz or render-wasm setup delayed by optional cache transport, verify the
current local/release payload before cache admission. Preserve source/byte
verification, source-keyed cache fallback and the locked native build. Follow
[CI input recovery](../../scripts/ci/README.md).

For Candidate checkout `Unable to replace auth placeholder in .git/config`,
inspect standalone View and Modeling Git directories before recursive checkout;
follow [Modeling source preparation](../../scripts/ci/README.md).

For public-source `export-source-missing` naming `packages/modeling`, prepare
that exact gitlink in the screening checkout before export; follow [Modeling
source preparation](../../scripts/ci/README.md).

For cold ready-picture failures, inspect receipt preparation and capture-view
program readiness before adding settling sleeps. Preserve positive picture counts
and independent physical/missing-draw controls. SDK run acceptance uses `run verify`;
`run capture` can correctly show an unfinished startup cover.
An unread-observation admission failure in a retained thumbnail carrier belongs
to its retry driver: await preparation and GPU completion, consume the pending
receipt's actual observation domains, then rearm. Keep the Renderer queue bound.

For a managed-material fixture rejected as non-operational on its first draw,
await the concrete host initialization before exposing the public Renderer
facade. For native image probes, queue completion alone does not establish
scene readiness; retain their ready-picture count and original pixels.

For SVG source rejected by the zero-binary gate, inspect the file's actual bytes
and follow [text vector source assets](../../scripts/ci/README.md).
Keep binary media and NUL-content rejection active. A startup module imported
from a data URL has no filesystem directory: embed its vector source at build
time and run `tools/forgeax-mcp/test/runtime-acceptance.mjs` for the complete
portable-document and failure-observation gate. Native default-screen failures
also retain the UI CSS validator, SVG decoder and painter: qualify the real
Blitz startup Logo pixels and the complete WeChat recovery owner. Do not relax
the portable CSS profile to admit browser-only ellipsis.

Package READMEs and AGENTS.md own design contracts. Diagnose current source and
actual failure evidence; historical lane numbers and old run narratives are not
operating instructions.
For coverage-only cold source scans or real compiler/discovery timeouts,
reproduce the complete project selection before changing admission. Use the
existing exclusive-file owner, exclude it from ordinary siblings, and preserve
V8 instrumentation, case deadlines and every retained placement window. Inspect
the runner's sampled memory and CPU topology before changing compile capacity.
The serial material owners use the ordinary heap and spare compiler capacity
under [CI operations](../../scripts/ci/README.md).
Keep the complete frozen Toon publication file in the exclusive Shader Compiler
child with its existing five-second cases and real Forward and ShadowCaster cooks.
For Linux graphics preparation blocked by Ubuntu mirror size mismatches or
HTTP 502, use the existing signed-source and bounded mirror recovery installer.
Keep package failures fatal and requalify all affected native carriers; follow
[Build inputs](../../scripts/ci/README.md).

For a ready first WebGL2 frame stalled at GPU completion, capture its actual
works and inspect shadow-reception specialization. Follow the
[shadow-free first-frame route](../../scripts/ci/README.md);
retain the completion bounds and real receiving-shadow controls.

For a Nightly `startup_failure` with zero jobs, compare the reusable CI
permissions with the caller. For Metal World parity failures, check fixture
preparation on the Metal host before the native tests. Both contracts are
covered by `scripts/ci/__tests__/nightly-linux-owner.test.mjs`.

For Nightly coverage cancellation at the job deadline after successful Dawn,
follow [Nightly Linux ownership](../../scripts/ci/README.md).
Linux calls the same-commit full CI graph, including four coverage shards and
the global threshold aggregate; do not restore a serial unsharded fallback.
For a full Dawn timeout, price completed native owners and files from the full
run. Pair only the native owners whose complete inputs received the daily
memory qualification. Run the canonical query group against the locked driver
for a failed geometry, clearance or Screen receiver GPU readback. Reproduce a cold Screen receiver with the group's eight raster threads, driver-selected vector width and four compiler workers. When a native worker exits, check the complete five-file group as well as the individual receiver. Inspect the saved directional phases for actual blocker hits before changing a visibility threshold. In full nightly,
use the existing smoke matrix roster for multiview, room, cavity, curved, directional,
moving-divider, colored-panel and Card/silhouette cases. Check the JSON report
against the declared files and every expected test status.
For a native lane-two timeout, compare the time of ordinary admission with the
complete GI-2 file durations. Reproduce Radiance Cache with one raster thread
and the original allocator limits on native lane two. Screen Probe runs on native lane one,
and the moving-screen occluder runs on smoke zero. GI-6 and Three
surface-expression run together with GI-4 on native lane four.
A screen/axis room timeout needs the actual closed/open divider case on locked
Mesa 25.2.8. Use the roster's eight raster threads and `GALLIVM_PERF=nopt`.
Verify the complete file report and partition match under the original 900 s.
Preserve the original frame and case limits when comparing compiler settings. For a screen cavity fence, time the actual cold pass. Compare uniform ray words with the published general generator across inactive slots and temporal phases before qualifying a specialization.
Check its explicit `nightly_full_profile` input as well as the reused Dawn
step: Nightly retains full frames and browser-owned unit workloads, while
PR/main keep their bounded profile. Consistency gates follow that call edge.
Preserve hosted probes, Metal and every acceptance bound. Timeout cancellation
must remain visible in tracking issues; only a complete Nightly run qualifies it.

For an E1 corpus timeout, compare the Modeling file start and end records with concurrent examples. Full V8 coverage runs all 24 corpus cases in the serial geometry child with their original deadlines.

For a Modeling bake or NURBS intersection timeout, inspect the process placement in the job log. For the bake, verify the `[dawn-graphics]` record selects the locked Mesa 25.2.8 ICD. `pnpm ci:focus --kind dawn --select modeling-bake` exercises both bake cases. The serial subdivision coverage group owns the complete NURBS crossing file and, in full coverage, the analytic-hook file. For a late ordinary Dawn file, compare its start time with its completed full-profile cost. Preserve the 1024-square maps, geometric bounds and case deadlines.

For a capture-timing integration failure comparing hot and cold wall times,
inspect the phase report contract and actual rebuild parameter trace. A warm
Worker can legitimately take longer. Retain measured durations, environment
identity and the separate performance tier gates; follow
[coverage execution](../../scripts/ci/README.md).

For long collision scans, profile the complete owner and check nearest-triangle
query work while retaining the full motion report and negative controls. Follow
[CPU preparation](../forgeax-engine-performance/SKILL.md#remove-cpu-preparation-and-collection-work).

For runner communication loss, join command-window memory PSI and raw cgroup
OOM event deltas by kernel fingerprint before assigning a cause. Historical
OOM totals and later host pressure do not establish an incident-time kill;
preserve the failed run and every interrupted child's qualification boundary.

For slow Pack checks, time the complete original builds and their actual
operation journals before editing. Reject strictly disjoint bounds before exact
geometry predicates while preserving closed contacts, error order and complete
output bytes. Falsify sampled function attribution with phase timing, then
compare matched ordinary windows; profiling is not a throughput result.

For slow native case tests, separate material/source production and Catalog
adoption from actual draw/readback. A backend-specific fixture target needs
portable-producer parity and complete native pixel controls. Keep fresh consumer
state and original frames, assertions and bounds; phase timing is diagnosis.

For an App capture with no scene work, distinguish a preparing receipt from a
completed ready picture. Positive shared-verifier owners use `waitForAppScene`
and the Engine's current World/device frame-completed event instead of a fixed
warmup. Raw RHI capture remains available for failure diagnosis. For Skin/history
changes, rebuild the actual Render carrier before native acceptance; source-only
unit success does not certify a stale native consumer.

For a pinned Ubuntu stable compatibility-scene failure, reproduce the complete
carrier with `ci:focus --kind compatibility --select stable`; generic Browser
Focus can select a different executable and policy. Keep the verified sandbox,
actual limits and all native/archive/pixel/fallback controls. Inspect quota-owned
GPU workers before changing rendering or readiness bounds. Preserve the failed
phase and screenshot; zero completed pictures supply no scene pixel acceptance.
For archive-import Instance loss after the initial sixty frames, retain the native
`pw:browser` stderr from compatibility CI/Focus before naming its exit cause.
Keep the pinned carrier policy and every frame, pixel and deadline control.
For an MCP App capture racing recovered-scene preparation, require a ready
completion matching the latest submitted World/device before capture. Retain
the sixty-frame floor, 180-second wait and complete Play/Preview pixel journey.
The full Browser roster must select the maintained scene project, retaining its
120-second case owner and the separate 15-second readiness stage bounds.

For directional CSM Browser failures, inspect its serial child in Browser shard
1 after Runtime Pack Worker. Keep Dawn normalization after the Worker gate.
Distinguish a job cancellation after completed Vitest children from a CSM
rendering failure; rebalance using complete child costs and existing tail
reservations, preserving interrupted owners' earlier forecasts. List all changed
Browser lanes in `CI-Repair-Rerun`. Reuse verified inputs and retain the
four-cascade resolution, tape and live/replay controls. Cold preparation waits
on the Engine signal inside the owner's startup budget; GPU submission and
completion retain their short bounds. A readiness failure before recorder
admission cannot supply a frame tape. Follow
[Browser gates](../../scripts/ci/README.md).

For `runtime-tool-*`, `runtime-host-*` or `runtime-test-export`, fix
the named owner using the [runtime boundary contracts](../../scripts/ci/README.md).
Run `pnpm check:runtime-boundaries`, `pnpm test:runtime-boundaries` and the dist
check after normal package production. Do not hide a runtime dependency with
a consumer define, development-mode fallback or violation baseline.

For the Water browser distribution probe failing to resolve the package before
rendering, verify its Vite root is `packages/engine`, the declared umbrella
consumer, and that Water dist was built. Preserve public/internal package imports
without source aliases; root-level dependency hoisting is not required. Follow
the [suite entry](../../scripts/ci/README.md).

For cube/plane contact-matrix timeouts, run the Forward and Deferred Browser
owners separately; each retains all 36 cases, its cold renderer and original
frame/pixel/deadline bounds. A buffered log ending at dependency scanning does
not establish a scanner stall. Inspect completed case timings or capture live
process/page evidence before assigning the cause; follow
[Browser gates](../../scripts/ci/README.md).

For a workflow stance failure, fix the named job configuration. Auxiliary
publication must report its own verification and publication failures; bounded
optional transport steps do not authorize a job-level override.

For an instrumented coverage child failure, use `ci:focus --kind coverage`
with its exact maintained child label or isolated file. Keep all cases and V8
instrumentation; ordinary unit success is insufficient. The four-shard merge
still owns full-roster thresholds and final-head acceptance. Prepare the pinned
real asset checkout before full local coverage. Before the Engine build, validate
WASM through each producer's `ensure-wasm.mjs` and the Codec no-dynamic-Function
gate; existing ignored `pkg/` files do not prove the current native contract.
For raw-glue provenance mismatch after CI restore, compare the core and shared
compiler fingerprints, not only their source content keys. Follow
[shared-input recovery](../../scripts/ci/README.md): adopting the verified shared
compiler must derive its matching raw glue in normal and partial recovery.
Keep source, byte and fingerprint validation intact.
Rehydrate through the producer rather than editing generated glue. A Node tooling
test must run through Node's test runner, outside its package's Vitest runtime
roster; preserve its assertions in the required CI owner. For same-size watcher fixture
failures, inspect stat timestamps; establish a distinct initial fixture timestamp
before observing instead of adding sleeps or extending deadlines.

For repeated whole-job timeouts with uneven completed child loads, retain
complete observations as distinct run scenarios instead of replacing the prior
cohort with a partial or unusually fast sample. Compare every retained replay,
keep larger reservation bounds, full process overhead and interrupted-owner
forecasts, and move only whole children/files. Use a completed compiler cost only
in its matching scenario. Do not add an all-run-maxima capacity constraint that
excludes placements satisfying the actual scenarios; retain their execution
windows and original job deadlines. Bound each job to at most one child above
its even roster share, so optimistic estimates cannot collect a long serial tail
on one runner. Complete all four local V8 shards and their threshold merge before
pushing a replacement after a repeated coverage-parent timeout. Follow
[complete-run placement scenarios](../../scripts/ci/README.md).
For native single-receiver direct-light deadlines, capture the full RHI interval
before changing its optional occlusion profile. Shadow/clearcoat fixtures keep
their default occlusion path; preserve all HDR/reference/shadow assertions and
24/60 completed frames. Focused Linux success still requires final-head CI.

For a Three material-output first-completion timeout, retain its failed RHI tape
and inspect the actual fragment entry and View slot. A fog-free view must carry
its admitted `viewFog` fact through both hidden preparation and visible recording
to select the existing unfogged entry. Keep active analytic fog and finite
atmosphere on their composition paths, unknown helper contexts conservative,
all cases, sixty-frame windows, pixels, fresh replay devices and deadlines.

For View tape replay losing its browser Instance, keep the captured tape, failing
page and device-loss facts. Compare the shared software launch with Vitest's
watchdog policy and inspect retained `pw:browser` stderr before naming a native
crash cause. A shortened watchdog diagnostic is a controlled falsifier, not proof
of the original runner's exit. Re-run the unchanged real tape and complete View
diagnostics with sandboxing and all replay/pixel/frame deadlines intact.

For coverage parent cancellation with idle peer jobs, inspect cross-project
partition placement as well as sibling separation. Broad project halves must
span the existing jobs together; retain whole children, all instrumented files,
coverage thresholds and original deadlines. Only complete child receipts update
timing measurements; a cancelled child's elapsed window is not a sample.
Stamp each completed observation with its run. A partial timing-table refresh
must not optimize against older peer samples: retain their larger forecasts
until complete observations from the current run are available.
A complete refresh stamps every current row. Test stale-sample handling with
an explicit partial receipt rather than a mutable entry in the live table.
When a cancelled parent has only passing complete children, compare its ordinary
work and exclusive tail against every peer before assigning a test regression.
Admit the complete four-job receipts as a separate cohort and keep unfinished
owners at their earlier forecasts. A local full-file pass isolates correctness
but does not replace final-head parent CI. When equal-sized moves preserve an
unbalanced job-size pattern, qualify one-for-two whole-owner exchanges under
the same child-count, broad/fine-partition and exclusive-admission caps. Keep
the independent typechecked schedule and all historical replay bounds.
If a long exclusive compiler starts near the parent deadline, inspect its
admission headroom as well as total weights. Spread cost-ranked fine-partition
waves while the longest fifteen-minute exclusive forecast reserves its job
before placement and keeps other exclusive owners off its serial tail. A fine-
partition quota alone can move the bottleneck into ordinary project backfill.
Raise each complete partition forecast independently, retaining larger inherited
reservations. Preserve broad-half separation, complete roster membership and
every original deadline. Replays
guide placement; only complete final-head CI qualifies it.
Refresh complete-child observations from every successful child of the same
four-job run, including current groups without earlier samples. Keep larger
`reservedSeconds` and source forecasts while recording the latest observation
separately. A tighter replay bound does not certify the job's execution target;
include setup, transfer and cleanup in final-head acceptance.
Retain a recorded coverage window's typecheck mode; a separate preflight must
not silently add lane-zero work to that replay. Keep its original cost window.
Freeze completed receipts in replay regressions, so a live timing-table refresh
cannot replace the failure oracle. An interrupted compiler supplies no sample;
retain its source forecast and all original job, file and assertion bounds.
For a job-budget cancellation without a failing assertion, identify the last
started command from immediate stage output. Exclusive source coverage emits
bounded public Vitest module/case phases; no-View source preparation and SDK
source commands stream their original output before close. Preserve captured
logs, child exit identity and the existing stage heartbeat. Missing completion
remains unverified; diagnostics do not justify a longer deadline or cached
production bytes in an independent source-build proof.
Keep local single-job coverage usable: placement cannot move work to a peer job
when none exists; its execution barriers still serialize every exclusive owner.
For an individual Modeling test timeout inside an ordinary coverage partition,
use one exclusive V8 coverage owner for the complete file when neighboring
coverage work can contend with its case. Keep the original case deadline and
exclude the file from every ordinary partition; failed children are not timing
samples.

For dual-host Standard parity capture preparation deadlines, keep its complete
pixel/compositor/falsifier owner in the existing short-bootstrap exclusive lane.
Initialize the hosts concurrently, then complete their cold scene pictures in
sequence so a peer's real GPU frame cannot retain a pending preparation barrier.
Preserve both hosts, the 15-second ready-frame bound and the 90-second case bound;
qualify the same-head Linux owner and the full Browser roster.
For its single-cube lighting benchmark, keep optional GPU occlusion disabled
while retaining GPU visibility and indirect draws. The Browser owner also
enables default occlusion on both devices and requires byte-identical pictures;
retain that control, light restoration and the 30-second benchmark startup bound.
For apparently empty GBuffer work, inspect the selected material pass as well
as published WGSL entries. `fs_gbuffer` in a Forward module does not certify a
GBuffer draw. Only complete current-device contributor proof may omit lighting;
retain attachment loads/clears and full SceneData rejection for missing coverage.

For Three texture/flat-shading deadlines with repeated reference device creation,
use the maintained upstream reference fixture: a fresh Renderer/node cache per
comparison on its independent file-owned device. Preserve all nine fresh replay
devices, original pixels and frames. Keep each flat-shading material in its own
120-second Browser and Dawn case so all three complete material matrices remain
within their individual deadlines; the Browser work guard enforces eleven
device requests. Follow the
[CI fixture budgets](../../scripts/ci/README.md).

For multi-camera and Three alpha-shadow replay process deadlines, inspect the
readback phase and overlapping native devices. Qualify both complete files in
the existing exclusive admission lane, retaining cases, pixels and deadlines.

For weapon-spirit `draw-entity-missing`, inspect the retained pre-disposal
canvas, Renderer state and asynchronous PSO facts in
`artifacts/ci-focus/weapon-spirit/`. A passing same-head Focus does not explain
the original failure or qualify full CI; keep the original budgets and use
RHI Debug evidence before editing the rendering owner.

For independent-view readiness or Three texture/flat-shading deadlines beside
another native/replay owner, reproduce the complete file with the same-head
CI-profile Linux Focus diagnostic. These owners drain competing Browser groups
through existing exclusive admission. Preserve all cases and original bounds;
local hardware and focused passes do not qualify full-shard CI. Follow the
[Browser gates](../../scripts/ci/README.md).

For Standard material first-submit timeouts, capture the actual frame before
changing shaders. Separate cold submission from warm replay and inspect the
selected fragment Surface discard override. Direct draws use the shared mask
with GPU LOD coverage absent and camera clipping preserved; programs without the
declaration keep their original constants. Retain clipping pixel controls,
sixty completed frames and original bounds. Qualify the complete Linux CI-profile
file and full Browser gate; local replay timing alone is insufficient.

For a Toon first-ready `draw-entity-missing`, keep its original failure, inspect
its adapter identity, shader-info and pipeline timestamps, then read its post-failure RHI
tape. Match Focus's CI profile and pinned Lavapipe driver before comparing;
a successful diagnostic frame cannot qualify the earlier failed owner.

For Three/native shadow readiness, distinguish the first shadow pipeline GPU
fence from the 60-frame stability window. Preserve both caster directions,
the original stability and case limits, and the native replay.

For Standard Surface Browser deadlines, identify whether rendering or App
lifecycle reached its limit. Both owners use the Surface-only before-consume
catalog in exclusive processes. Keep the lifecycle's deferred draw and both
calibrated water cells so its baseline fits the original 30-second deadline.
The rendering owner covers the full roster. Preserve both recovery journeys
and all existing case and process limits.

For IES Browser process deadlines, inspect retained case screenshots before
assigning a startup stall. Ordinary and publication owners run separately with
all four cases, 19 independent live/replay devices, original case/process
deadlines and exclusive admission. Construct the selected cold profile directly.
The shared settlement owner bounds multiple completed preparation waves and a
ready picture separately from each 15-second submit/pending-or-steady-GPU/ordinary-compile wait;
a completed ready GPU picture after legitimate preparation waves must not be
reported as a missing compilation signal. Follow the [Browser gates](../../scripts/ci/README.md).

For full-source shader production failing at parent-side `ValueDeserializer`,
inspect retained input/output bodies before changing heap limits. Worker replies
transport their immutable WGSL body once; the roster owner interns equal bodies
while preserving every variant and independent metadata. Compare complete
publication bytes and use the actual Node heap/worker profile. A JS heap failure
and a Naga internal panic remain distinct evidence; neither is a transport retry.

For native select-oracle mismatches, inspect both state/event receipts and actual
popup screenshots. CDP DOM focus does not prove an OS popup remains open: another
page activation can dismiss it and commit later keyboard navigation. Native UI
oracle groups use the existing exclusive admission and a single foreground
window. Preserve all assertions and deadlines; requalify all four Browser shards
when this changes their cost-weighted placement. See the [CI operating guide](../../scripts/ci/README.md).

For native or coverage parent timeouts after successful children, compare all
four ordinary Dawn ledgers or all sixteen Modeling partitions before changing
placement. Completed children retain their full file costs even when a later
GI owner reaches the parent deadline; exclude interrupted owners. Rotate the
latest complete snapshot into the previous slot when admitting a new window.
Spread long capture owners across native lanes while retaining each startup
reserve before ordinary backfill; move complete owners without splitting cases.
Preserve independently admitted snapshots as separate replays and the first
cost-ranked ordinary wave on distinct lanes; interrupted owners keep forecasts.
Freeze outgoing replay fixtures so timing refreshes cannot erase the failure
oracle. Retain larger costs, complete owners, four jobs and original deadlines. Follow the [Dawn placement ledger](../../scripts/ci/README.md)
and coverage execution owners below. Preserve complete coverage child receipts
through parent cancellation; append a partial cohort with inherited unfinished
reservations instead of restamping it as the latest complete cohort. See
[complete-run placement scenarios](../../scripts/ci/README.md).

For a coverage lane stranded behind isolated source production, compare its
ordinary project forecast with the actual excluded files. Charge the moved
source work once, retain completed child evidence and keep all coverage owners
and deadlines; follow [coverage execution](../../scripts/ci/README.md).
For Modeling coverage overruns, refresh all completed partition file ledgers,
including process overhead. Derive placement reservations from that same ledger
after excluding separately owned and performance-only files; retain larger
observed file costs and every partition.
Spread each consecutive set of four Modeling partitions across the four jobs;
an equal per-partition forecast must not cluster similarly ranked costly files.
When DevKit and Render halves accumulate after Modeling on a cancelled lane,
enforce the broad-partition ceiling across projects as well as within each
project. Use completed slow-lane samples; equal CPU quotas do not establish equal
elapsed time. Keep the original job bound and qualify final-head CI.

For the 1024 mip-padding bake oracle, preserve the complete three-bake quality
and falsifier workload under its sixty-second case bound. It uses the existing
public four-Worker row executor; retain the independent serial/Worker byte-parity
gate and complete V8 file ownership. Do not substitute smaller textures, a longer
timeout or an uninstrumented replacement. Failed children supply no timing sample;
rebalance only with completed child receipts through the existing coverage ledger.

For a coverage job deadline after uneven Modeling partitions, first compare
complete-child receipts across all four jobs. Admit partial runs as distinct
replays, preserving inherited maxima; interrupted children supply no sample.
Refresh file costs when file placement needs repair, including skipped-file
overhead. Preserve every file, exclusive owner and deadline; planning replays
still require final-head CI. Follow [coverage execution](../../scripts/ci/README.md).

For live-daemon recovery or ordinary App Worker build timeouts under coverage,
qualify the complete files in exclusive CPU children before changing deadlines.
Preserve HTTP recovery, module identity and graphics falsifiers; nested native
cases retain their own GPU admission. Follow the
[coverage execution owners](../../scripts/ci/README.md).

For Vite shader coverage stalled in full source production, retain the resampling,
Surface ABI and direct DFG files in the existing exclusive source owner. Publication
checks inherit the runner compiler budget; call-count and mock-bound checks retain
their observing realm. See the execution-owner contract above. Three Browser
readiness failures retain native tapes through the [failure artifact selector](../../scripts/ci/README.md);
verify uploaded bytes before claiming the failed frame is available.
CI Focus retains the same Three/IES tape and pixel roots. Full and focused uploads
derive literal source/test directories from tracked owners before globbing;
a dependency exclusion or wildcard package depth cannot bound traversal. A timed-out optional upload leaves frame evidence missing;
keep the originating failure and recover an actual capture before shader edits.
Synthetic native recording contexts must carry the required camera snapshot,
even when their witness shader does not consume View uniforms. Use the existing
frame-snapshot producer; preserve native depth, material Pass and clipping assertions.

For a cold scene-material regression, verify Forward/Deferred async preparation
at the main-geometry producer, separately from Feature, shadow and temporal
getters; do not change the global getter policy. GPU-driven async admission belongs
to registered preparation and its pending barrier, including builtin Unlit. Normal
encode lookups keep synchronous readiness for cube/offscreen captures. Qualify the
complete multi-camera Browser owner and real delayed-PSO UI replay after changing this boundary. Ordinary missing draws use submitted-draw
evidence; do not mark the whole frame as a non-drawing preparation barrier. Preserve
the before-submit hook for pending-view work. If a pending-scene UI tape contains only UI work and differs from live pixels,
check whether the compositor loaded a surface that no scene pass initialized.
Resolve clear/load from actual encoded surface work at Record, retaining the
prepared graph/output; verify a real native pipeline-delivery gate and fresh
replay for pending, dynamic and retained UI. Static image oracles retry the same
World snapshot with the shared ready-frame driver and retain their original pixels,
frame count and capture/replay checks. Rebuild Engine before a direct native test:
source-map paths alone do not prove that its public dist contains the edited source.

Core native smokes must count ready scene pictures, not completed preparation
barriers. Reuse the same World snapshot during retries and await its Engine-owned
`preparationCompleted` signal for shader/native compilation, then require a new
completed ready receipt. Do not infer preparation readiness from a sleep. A uniform black frame
must fail against sampled background pixels. Before changing material shaders,
capture the failing frame and isolate shadow participation from a flat-normal
oracle. Prepare positive capture frames before arming; submission readback hooks
must not draw again. See [Core smoke scene readiness](../../scripts/ci/README.md).
Paused recovery captures keep the World snapshot fixed, including physical input.
Structural unsupported-video controls retain completed submissions rather than
requiring a picture that their native host cannot produce.

For Bevy completed-frame smoke failures, distinguish preparation receipts, the
first ready GPU completion and later ready frames. Cold native pipeline work has
a bounded first-ready allowance inside the unchanged total completed-frame
budget; pending and steady receipts retain their tighter bound. Verify stalled
cold/steady receipts still fail and count only completed ready frames.

For Editor Assistance readiness in Dawn, select the renderer group with
Dawn Focus. Its mesh, line, depth and outline checks consume the ordinary
ready-frame helper with the original 15-second frame deadline.

For 16 GB Dawn GI runs, verify which complete Renderer journeys the Native
Ray Query matrix already owns. Keep the independent Dawn shader and reflection
checks in core. For full software traversal, select the Dawn owner explicitly
or use the full profile. See [Core validation](../../scripts/ci/README.md).

For a native job cancellation, inspect the actual test-step verdict and setup
cost before changing test membership or timing forecasts. Optional artifact
transport loss can trigger a complete source rebuild. Dawn keeps a 40-minute
test-step limit and a 50-minute job bound for setup/cleanup; the total 30-minute
CI target is separate and must not be reported as achieved by extending a bound.

For a Browser command stall before Vitest prints `RUN`, inspect the
`browser-startup` owner/phase/heap observation before assigning a Renderer cause.
Use the same-head CI-profile Linux Focus diagnostic; preserve the original
failure when it does not reproduce. A focused pass is not complete PR CI and
is not evidence that the failure was an external transport error.

When a material comparison fails late in a native/reference/replay parent,
retain its exact failing frame and full case roster. Bound the process lifetime
with complete case partitions, preserving pixel controls, fresh replay devices,
all sixty frames and the original readiness/case/process deadlines. A local
Focus pass alone neither diagnoses transport nor qualifies the new ownership.
For the directional Three shadow owner, keep the baseline, authored-filter and
layer/variance phases sequential in one renderer so the sixty-frame warmup and
fresh replay roster remain shared while each phase retains the original case
deadline.
For a Spot shadow timeout beside another GPU group, qualify its complete
native/reference/replay journey alone before assigning exclusive admission.
Retain the single 240-second case, sixty-frame warmup and fresh replay devices;
repartitioned Browser lanes require fresh final-head qualification.
For a job deadline after successful Browser children, compare complete file
ledgers across all four jobs before changing placement. Retain larger historical
costs, charge startup/cleanup once and reserve completed serial smoke phases.
Interrupted later work supplies no cost sample; keep every case and deadline.

For a cold Preview template Catalog stall, separate source cooking from browser
readiness using its named preparation timings. Long watcher-snapshot diagnostics
belong to Vite Pack's revision observer. Its bounded path inspections retain every
root, the construction baseline and drain/close freshness fences. Record the
Catalog preparation allowance and keep the browser, GPU, case and job bounds
separate. Report runtime speed separately.
[Preview startup budgets](../../scripts/ci/README.md)

For sky/IBL preparation deadlines inside a long native test parent, inspect the
named resource and qualify the complete consumer in a fresh native lifetime.
Preserve cue/pixel controls, completed frames and readiness budgets. Balance
fixed native reservations before ordinary backfill; include complete process
overhead and retain larger forecasts when updating timing inputs. A balanced
native reservation does not compensate for stale ordinary-file costs: compare
all four completed ordinary children and refresh their full file ledgers before
repartitioning. Keep the original job deadline and all discovered files.
Admit reserved complete capture journeys before their ordinary backfill; keep
original case deadlines, pixel controls and all sixty frames. An interrupted
capture is not a timing sample.
Keep compiler-state call-count cases in their compiler observing realm, apart
from unrelated publication state, while preserving all target contexts and
artifact equality. If independent schema transitions overload one case, keep
them as sequential falsifiers in the same cooker and verify the cached Standard
return after each; preserve the full portable matrix and per-case budget.
Follow the same execution-owner contract above.

For production CSP fixture timeouts, distinguish Worker initialization from
Preview teardown. Close the Vite Preview owner so unfinished HTTP connections
cannot retain the fixture. Keep both real inline/external WASM cases and their
deadlines; qualify the actual unfinished-request cleanup budget in the existing
CI contract job before rerunning the complete Browser gate.

For Browser/Dawn fixture overhead, audit both reachable source graphs, including
conditional shadow flags. Inspect actual shadow resources and replay queue work
before reducing a fixture. Keep performance/precision profiles, independent
publication and falsifier devices, selected-work provenance and every frame.
Follow the [CI fixture budgets](../../scripts/ci/README.md)
and [native replay owners](../../scripts/ci/README.md).

For an independent-run SDK UI color mismatch, inspect the retained PNG and the
status footer at the actual CI viewport before assigning a Renderer cause.
A full version can wrap into an authored UI color oracle. Preserve exact color
and solid-patch assertions while reserving the fixture's minimum UI height;
follow [SDK consumers](../../scripts/ci/README.md).

For instrumented global-probe partial-write recovery timeouts, keep the complete
file in the existing exclusive GI coverage child rather than competing with broad
DevKit coverage. For a Dawn lane cancellation, compare completed ordinary children
and complete native-owner costs across all four lanes before adjusting owner
reservations. Preserve cases, pixels and original deadlines. Interrupted or
cancelled owners supply no completion sample; include skipped files in their
completed ordinary child's process overhead. Follow
[GI coverage and material publication](../../scripts/ci/README.md).
An interrupted later owner does not invalidate an earlier successful ordinary
child. Refresh its measured file costs in `scripts/ci/dawn-file-seconds.json`
while retaining larger inherited forecasts and the complete native roster. If
completed capture owners finish well below their placement reserves, replay all
four ordinary file shares and complete native-owner receipts against the same
lane bound before moving those reserves. Preserve first-in-lane capture
admission and verify the exact discovery-to-lane partition.

For large GPU snapshot or reference-oracle costs, inspect actual matcher traversal
before changing native work. Follow [native payload and startup work](../../scripts/ci/README.md);
keep full payload equality, provenance and independent negative controls. A byte
work-budget failure requires fixing the oracle, not exempting the test.

For tape transport costs, separate lossless gzip work from GPU execution.
RHI Debug selects native zlib only in Node and keeps its portable browser/Worker
codec through a package condition. Qualify real codec-call budgets, complete
cross-codec bytes, corrupt-input failures and browser packaging before full
Dawn timing; retain every capture, replay and digest check.

For wire interning costs, inspect the actual artifact byte path in Pack's codec.
Preserve complete bytes, ordinary metadata and publication identities through
[the shared program contract](../../packages/pack/README.md#shared-material-program-transport).

For slow material-publication fixtures, retain validated artifact byte views until
the real publication digest and wire encoding; apply the existing Pack numeric
projection once before native JSON encoding. Storage WebGPU-only fixtures can
declare the qualified cooker target; GI/ray requires `webgpu-storage-ray` to
retain both ray-hit and Card programs. Keep actual output-context work guards,
full compiler byte parity and portable/constrained/fallback coverage; see
[material fixture production](../../scripts/ci/README.md).
A preliminary JSON roundtrip makes the publication digest traverse every byte
as an ordinary numeric array. Preserve the real source/decode/adopt path and its
artifact-integrity checks.

For material-parity timeouts, inspect binary comparison overhead before changing
compiler concurrency or deadlines. Keep exact byte and metadata equality,
concurrent cooks, diagnostics and crash recovery.

For Modeling Dawn collection or stale-frame guards, retain the self-contained default TG scene and the native validation/recovery falsifier; an external `TG_CASE_DIR` is optional. After shader template edits, keep the probe SH work test on the actual production preblend block, regardless of `let`/`var` spelling. See [Modeling admission](../../scripts/ci/README.md).

For a Modeling `R-internal-C` failure, rename the marked internal member and its typed callers in the kernel owner, run the complete candidate gate, merge the kernel PR, then bump the Engine pin. Preserve the naming gate; [source preparation](../../scripts/ci/README.md) describes candidate admission.

For a Modeling coverage long tail, check the active profile's native project partitions across four jobs and their exact manifest membership. Preserve the retained test oracles, aggregate thresholds and deadlines. For C-410 region-query timeouts, retain the complete brute-force connectivity oracle and original geometry falsifiers. For S7 playback timeouts, profile label inspection and preserve the complete animation case and its 600-second bound. For capture heap mismatches, verify the budgeted Node host: inherited V8 flags override Worker resource limits. See [coverage execution](../../scripts/ci/README.md).

For declared-material publication timeouts in an already exclusive coverage
child, check whether a file-wide spy setting disabled the normal Node material
Worker route. Only Naga call-count cases need the observing realm. Keep every
authored material, real cook, publication assertion and original deadline; see
the [coverage guide](../../scripts/ci/README.md).

For absolute Modeling tier failures, record the failed clock, case and runner
class before changing execution placement. Use the nominal heavy CPU pool for
that uninstrumented owner; keep every runtime/offline case, sample, attempt and
budget. Cross-host timing is diagnostic, never an algorithm speedup or a reason
to retry a failed measurement. See the [tier contract](../../scripts/ci/README.md).

For a first-picture preparation timeout, correlate the pending receipt with
native pipeline requests and queue completion. A pending reason names that
receipt's first blocker, not necessarily the longest later operation. Keep the
shared ready-frame driver and its Engine compilation completion signal rather than flooding the GPU queue;
retain its readiness bound and every required completed picture. Dense IES
capture/replay uses the existing exclusive Browser admission route, with its
complete file and original deadlines.

For an SDK source job that finishes its consumers but expires in its integrity
tail, inspect `verifySdkArtifactInventory` and `verifyImmutableSdkStore`. Reuse
the SDK's bounded file-I/O owner, reread all current bytes, and preserve the
SQLite-only mutable-store exception. See the [consumer contract](../../scripts/ci/README.md).

For a source job cancelled after its verifier emits `ok: true`, preserve the
cancelled result and inspect the complete cold-build, template, View, exit and
upload costs. Capacity admission already exports compiler parallelism; an
archive-step default does not change that configuration. The measured source
journey now has a 40-minute job budget, with both cold profiles and all original
browser/case bounds unchanged. This calibration is not a speedup; the 30-minute
target remains unmet and the complete job still needs fresh Linux qualification.

For a generated Worker project that times out while reporting ready frames,
check the Vulkan loader environment of that step and the CPU masks of the
browser GPU threads. Keep the Hello M4 Lavapipe selection scoped to its smoke.
Measure the DevKit journey through both the touch viewport and the final resize.

For concurrent CI slowdowns, compare the affinity receipts' kernel fingerprints,
CPU masks and execution intervals. Equal masks alone do not prove a shared host.
Quota-only containers retain all available physical cores in the scheduler pool,
with one allowed logical CPU per verified core; a runner-name hash cannot reserve
host cores. Inspect every owned GPU thread because SwiftShader may reset sparse
inherited masks to contiguous IDs. Apply the existing generation-checked correction
to the full pool, and keep quota-derived worker caps and acceptance bounds. See the
[runner resource contract](../../scripts/ci/README.md).

For Bun portability source-scan timeouts, compare visible CPUs with the admitted
cgroup CPU/memory budget and actual concurrent scan owners. The complete
Math/ECS canary uses one Vitest worker through the existing runner CPU-affinity
owner: an admitted six-worker CPU quota still let live-tree reads contend in
run `41572730945`. Preserve every case, source-scan negative control, type check
and original deadline; a local serial pass is not Linux runner acceptance. See the
[CI recovery route](../../scripts/ci/README.md).

For SDK bootstrap or publication failures, compare the actual Node, npm and pnpm
versions with `.nvmrc`, `.npm-version` and `.pnpm-version` in the
[CI guide](../../scripts/ci/README.md). PR, Candidate and Promotion use the same
toolchain. Repair the owning operation while retaining sealed source, version
and immutable package bytes.

For a Candidate collision cancellation, distinguish the job's cold-build budget
from the browser journey's own deadline. Read the check annotation and shader
producer timings before retrying; preserve the pinned source and all collision
assertions. Follow the [Candidate critical path](../../scripts/ci/README.md)
for the cold-build ceiling and complete-Candidate recovery after cancellation.

For repeated Candidate shader cold builds, check the optional same-source BASE
and POINT producer admission before changing source or deadlines. Receiver
compiler/source/profile and payload verification remain required; follow the
[Candidate critical path](../../scripts/ci/README.md).

For public source CI cancelled at its job limit, distinguish a cold-build budget
from a compiler failure. Keep the complete Engine build and setup dry-run; the
public PR has one sixty-minute build and the publisher derives its wait from
that budget. Retain the exact admitted Git tree and sealed Candidate. Publication
controller repairs may use an explicit reviewed Main SHA through
`publication_controller_sha`; never rebuild an occupied npm version. The optional
`public_preflight_runner` admits only CPU preflight work through the shared task
gate; mirroring must not hold that lease while waiting for remote CI. Follow
[publication recovery](../../packages/engine/RELEASING.md#repairing-publication-after-immutable-bytes-exist).

For SDK full Scene readiness timeouts, compare the exact artifact on a
separately admitted carrier before changing source or test requirements.
Retain backend, viewport and sixty ready frames. Inspect whether cold readiness
consumes the steady-picture budget: the diagnostic owner bounds the first ready
picture and the subsequent sixty-frame total separately at ninety seconds each
(180 seconds combined), recording both phase starts. This is a functional
readiness boundary, not a runtime performance benchmark waiver.
The Candidate's `full_scene_runner` selector can place npm diagnostics and
both project/source archive owners on an already qualified Linux carrier.
Qualify the exact archive's project journey as well as the npm diagnostic
workload, retain shared task admission for each selected owner and keep
private host configuration isolated; follow the
[Candidate critical path](../../scripts/ci/README.md).
For a conditional runner-policy failure, validate every literal branch through
the existing pool/capability owner. Dynamic label values remain unverified;
never exempt a workflow or ignore the unselected branch to pass CI.
If that parser exceeds the complexity gate, separate conditional branch
aggregation from scalar/matrix classification and rerun both policy tests and
the complete function-complexity gate; keep its fail-closed assertions.

For a Pack draft that retains a source-declaration error after repair, compare
the source digest with the draft revision. Explicit reopen uses Pack's serialized
source refresh and preserves edits; verify the native authoring recovery gate
before changing View waits or runtime parameter controls.

For Render's `No test suite found` on managed-asset benchmark `.test.mjs` files,
run their native `node:test` owner in `primary-pnpm`; the Render Vitest project
must retain its source tests and exclude only those benchmark contracts.
See [CI reproduction](../../scripts/ci/README.md).

For an empty-frame smoke result, compare the sampled coordinates with the full
GPU readback before assigning a Renderer fault. A visible subject can lie outside
two background probes. Keep the actual pixel threshold and lifecycle controls.
Full local Smoke also needs the selected fixture producers; follow
[CI reproduction](../../scripts/ci/README.md) for the LOD input directory.
CI Focus and Smoke preflight both apply the core app-build deferrals. Run
`pnpm ci:focus --kind smoke --select hello-gi/smoke --frames 60` for the
procedural GI case with the Engine point-shadow shader profile. The authored
Sponza bundle belongs to the GI gallery.

For native UI control failures, inspect the paired snapshots in `artifacts/ui-*/` before assigning a layout cause. Verify the UI WASM provenance and browser version, and use the Host platform's native edit modifier. Reproduce the exact file through CI Focus Browser with the `ci` profile; preserve geometry, pixel and lifecycle assertions. See [failure recovery](../../scripts/ci/README.md).

For a Browser measured-roster coverage failure, refresh missing file costs from
completed successful exact-child observations through [Browser gates](../../scripts/ci/README.md).
Keep the 85% floor, inherited costs and retained cases; skipped or interrupted
work does not establish a measured cost.

For opposite native-UI geometry failures on different runners, compare their
actual Chrome versions before changing the portable owner again. Host reuse and
cached installation must both satisfy the existing
[Browser version policy](../../scripts/ci/README.md). Preserve the
original native assertions; repair stale toolchain admission rather than
alternating implementations or retrying until a compatible runner is selected.

For a Browser optimizer preflight deadline, replay the complete discovery file
with Node CI Focus. Use the Browser gate's quota-aware CPU affinity on Linux and
retain all six cold configurations and their 60-second subprocess deadline.
See [Browser gates](../../scripts/ci/README.md).

For a Worker-policy browser failure at `replacement-epoch`, preserve the execution report and reproduce real termination. Check render-credit waiting before changing the source frame deadline; retain stale/duplicate phase fencing and the real recovery assertions. Follow [split Worker admission recovery](../../scripts/ci/README.md).

For Dawn native-lane cancellations, preserve the original job and recover its
unfinished complete owner through `ci:focus`. Placement may use only complete
successful child receipts, with skipped-file overhead included and larger inherited
forecasts retained. Keep all four lanes, native lifetimes and deadlines; follow
[complete-owner placement](../../scripts/ci/README.md) before another full CI run.

For Three browser group timeouts, compare each complete native/reference/replay
journey with its planner weight. Shadow/filter mutations, manual-update replay, loading, material-output,
environment, transmission, output, rendering and texture comparisons must
not fall back to the unknown-file five-second weight; follow
[Browser gates](../../scripts/ci/README.md). Preserve cases, frames,
pixel/replay assertions and deadlines when correcting scheduling estimates.
The directional, point and spot shadow/filter journeys each own a separate
Browser process through `shadow.fixture.ts`; run the corresponding
`shadow-<kind>.browser.test.ts` owner rather than recombining their deadlines.
For the directional journey, retain its existing exclusive admission when
reproducing the complete native/reference/replay timeout; follow the CI guide.
The managed-material runtime pixel owner retains its original short case bound
and uses the existing exclusive bootstrap process set to drain neighboring work.
For compatibility scene/archive readiness, run its complete three-case owner in
its exclusive bootstrap process after shader preparation. Retain both native
sixty-frame windows, the automatic WebGL2 window and every pixel control. Retain
the actual archive initialization signal in the existing cold settlement budget;
ordinary submission and steady GPU stages remain 15 seconds. Separate compilation
pressure from device evidence;
a focused Linux pass still requires complete final-head Browser CI.
For shadow-alpha process timeouts, run both complete Basic and Standard material
owners in their separate exclusive Browser processes through the shared fixture.
Retain each original case/process bound, all pixels and fresh replay devices.
The complete 24-case Three material-output owner also drains neighboring Browser
groups after run `39457755532` exhausted its original process bound beside a
long GPU group. Keep its measured receipt, cases, pixels and deadlines intact.
For the complete Three render/reference/replay case, distinguish native readiness,
capture and cold fresh-device replay receipts before changing scheduling. Its two
bounded replay slots retain independent devices and immutable tapes, drain before
renderer teardown and propagate replay failures. Preserve all original pixels,
sixty-frame windows and the 120-second case limit; see the
[repeated GPU work policy](../../scripts/ci/README.md).

For View texture channels, source mip/slice or environment projection failures,
run `tools/view/scripts/verify-texture-preview-integration.mjs` and inspect its
PNG/pixel evidence under `artifacts/texture-preview`. It uses the real browser
Pack path and the existing exact-target capture. One-level Equirect sources do
not expose Renderer-owned IBL roughness mips. Follow RHI Debug first for an
unexplained rendering failure; see the [View texture gate](../../scripts/ci/README.md).

For View UV layouts or material primitive/navigation failures, run
`tools/view/scripts/verify-resource-preview-lifecycle.mjs` and inspect its UV and
material PNGs plus exact target diagnostics. The maintained workspace shard owns
this real-browser journey. A script syntax error routes to the View probe owner;
preserve its runtime assertions while repairing startup. Follow RHI Debug first
for unexplained rendered output.

For a blank MCP View with React error #527, run its emitted frontend startup gate
through the View contracts owner. The MCP builder resolves React and React DOM
from View's installed dependencies; inspect that owner before changing startup
deadlines. Continue through the full game-3d/Play/Stop gate after repair.

For a View shard reaching its job deadline, inspect emitted stage seconds before
changing a timeout. Keep Game 3D's stdio and native workspace journeys together.
Price work after BASE acceptance when a lane also owns a POINT browser gate.
Keep the longer plugin journey off both POINT lanes. Place measured probes as
complete owners across the four existing shards. Preserve the complete JS and
TS live/cold chains, all assertions and the original cap. See the
[Engine/View integration roster](../../scripts/ci/README.md).
For a long Engine-only source build, inspect producer receipts for a verified
shared shader cache miss before moving owners. The projected source may carry
the shared payload only as a candidate: the rebuilt compiler, source and profile
fingerprint must match before reuse, with source compilation retained on a miss.
An artifact-only transport failure requires a same-source rerun, not a weaker
success aggregate.

For a View startup Host disconnect, read the failed probe's Backend diagnostics
under `artifacts/view-integration/<probe>/` before assigning a renderer cause.
The CI owner matches native daemon spawn records to the failed child and retains
its stderr after cleanup. Preserve the original timeout and failed exit; follow
the [failure recovery route](../../scripts/ci/README.md).
For an MCP bundle 404 whose URL appends a bare package name to the importing
module's directory, repair the dynamic import adapter's specifier classification.
Package names retain native resolution; URL references retain broker admission.
Preserve optional import rejection and qualify repeated Play through its original
browser owner; removing a fabricated source request alone does not prove recovery.
For SDK source View project-open Host failures, inspect
`artifacts/sdk/view-source/backend/` for the original diagnostic child's daemon
log. PID and start-time matching exclude unrelated sessions. Keep the native
failure when log collection is unavailable; a disconnected socket alone does
not identify the server or process cause.

For repeated app builds, slow metric aggregation or successful diagnostic uploads,
follow [one build and one metrics execution owner](../../scripts/ci/README.md).
Check the disjoint App/Bevy source roster and actual metric consumers before
adding a cache or scheduler rule. Keep all retained Bevy cases at 60 completed
frames and preserve metric producer failures through the required aggregate.
For Bevy input tails that stop before release, use the existing ready-receipt
frame driver; RAF callbacks are not completed App frames. Preserve authored
simulation horizons when reducing ECS fixture submissions.

For native template movement timeouts after Runtime Vase regeneration, inspect
the producer/recovery render boundary before changing input waits. The shared
probe requires its original submitted prefix to complete ready, including
recovery; CPU adoption and submitted-only frames do not qualify the picture.
For a Wave 1 Browser two-loss timeout after recovered-frame receipts, compare
the elapsed frame phases and overlapping software GPU groups. Its existing
singleton process drains competing Browser groups. Preserve both cycles, the
120-second deadline, pixel and resource assertions, and the recovery screenshots.
For Bloom device-loss recovery with an empty pre-loss graph, inspect completed
`ready` receipts before triggering the crash. Submitted warming frames and HUD
pixels do not establish a rendered scene. Follow the Bloom recovery gate in the
[CI guide](../../scripts/ci/README.md); preserve its deadlines and pixel thresholds.
Measure complete Runner minutes and the critical path without queue time.
For a shared shader producer exiting 134 with V8 heap exhaustion, compare its
parent heap with the shared `build-shaders` step's limit before changing shader
variants or worker admission. Follow [shared shader budgets](../../scripts/ci/README.md)
and retain the cold-source failure and verified publication receipt.
For compiler `sourceContentKey` mismatches during input restoration, compare the
actual wgpu/Blitz checkouts with the Engine gitlinks before rebuilding. The shared
input entry must synchronize existing public source checkouts too; `Cargo.toml`
presence is not pin admission. Retain compiler source and byte verification.
For frozen-install `ERR_PNPM_PACKAGE_MANAGER_NO_IMPORTER`, check whether the named
package exists in target HEAD. A removed submodule left by checkout routes to
`prepare-pnpm-workspace.mjs`; follow [Build inputs](../../scripts/ci/README.md)
and retain the checkout warning and original install error.
An independent nested checkout can have an embedded `.git` directory and no
root submodule config. Prove its exact historical gitlink from the local HEAD
reflog before pruning; preserve unrelated repositories and changed commits.
For repeated native fixture startup, compare actual device requests and replay
submissions before changing placement. Follow [native fixture workload budgets](../../scripts/ci/README.md): reuse renderer/device preparation across independent World/asset owners, retain constrained/publication hosts and fresh falsifiers, and restore redundant work as a failing control. Never bind one asset registry to multiple Worlds. Alpha Hash keeps its cold live hosts and batches only replay work; aggregate counters still check every original texel. Furnace readiness must belong to the current ready receipt, and multiview GI reuses staging storage while retaining every frame and owned readback snapshot.

For a Dawn overall job cancellation with passing groups, compare complete group
costs, ordinary-file backfill and lane headroom in `dawn-gate-roster.mjs`; follow [Build inputs](../../scripts/ci/README.md)
while preserving the full roster, native process isolation and existing deadlines.
Check new files against the measured cost table: the maximum-file fallback can
strand a lane even when the new file itself is short. Admit only complete-child observations.
For independent-view lighting readiness, read `preparation-failure.json` and
its original pending reason before assigning native compilation or shader ownership.
Compare complete child costs with their placement forecasts before changing lane
membership; refresh stale file and owner costs first, then replay ordinary
backfill. Keep an interrupted owner at its inherited forecast.
The job result and native child result are separate: a child that passed with
its complete emitted roster can supply costs even when the overall job later
times out during cleanup. Include that cleanup headroom when qualifying all four
lanes; do not treat passing groups as a successful job or raise the job deadline.
Check serial Dawn's Mesa worker count against the admitted heavy CPU budget;
CI and Dawn Focus use eight workers, while concurrent Browser processes retain
four each. Preserve capacity admission and the single native Vitest worker.
For a Linux nightly failure in `Build shared shader inputs`, inspect the Node heap
limit separately from the Dawn shard. The source producer needs the same explicit
4 GiB V8 heap as its downstream Dawn command; the 2 GiB default can exhaust while
assembling the full reflected shader publication.
For Bevy Skybox's missing Chrome after a passing Dawn smoke, repair the
fleet's browser preparation through the shared installation action. Its composite
smoke retains the real WebGL2 journey; see [failure recovery](../../scripts/ci/README.md).
For guide-form input scroll-width mismatches, compare native client widths and
outer rectangles before assigning layout overflow. Follow the UI owner's
[control parity contract](../../packages/ui-blitz/README.md#ownership-and-observable-behavior);
retain ancestor extents, external geometry and the complete input journey.
Check newly discovered files against the same cost table: its largest-file
fallback can reserve minutes for a short new test. Admit costs only from complete
successful children, retain process overhead and larger inherited forecasts, and
exclude interrupted owner tails before running the final full matrix. Distribute
ordinary-process overhead across emitted skipped files too; a missing file result
keeps its inherited forecast. When all
groups complete but one job exceeds its envelope, a complete owner can move from
a lane with measured headroom to the overrun lane; replay ordinary-file backfill
for all four lanes before keeping that placement.

For Linux software validation, use `pnpm ci:graphics setup` and the
[isolated graphics contract](../../scripts/ci/README.md).
For a native Rust GPU-owner crash, retain the failed process evidence and use
the workflow's serial test entry, matching the upstream GPU suites. Preserve
the complete target roster and required Ray Query admission; SIGSEGV is not
an artifact transport failure or a passing GPU result.
The pinned official archive snapshot retains package bytes after moving mirrors
remove old releases; retain download/hash errors rather than bypassing setup.

Basic source initialization and ordinary tests do not require Dawn. `pnpm test`
retains its DevKit browser journeys. A frozen workspace install supplies the
upstream Dawn prebuild for `pnpm test:dawn`. Install `upstream-webgpu@npm:webgpu@0.6.2` as an optional devDependency in standalone games (see [`packages/rhi-debug/README.md`](../../packages/rhi-debug/README.md)).
Report missing GPU evidence and keep the native wgpu Ray Query gate independent.

On Windows, run `pnpm test:browser` / `pnpm test:dawn` through the
[Node suite entry](../../scripts/ci/README.md).
It preserves the full roster and owner deadlines while passing environment
values directly; no POSIX assignment or package-manager upgrade is required.
For Smoke roster drift or exit-zero shell controls without a receipt, inspect
the [Windows repository shell route](../../scripts/ci/README.md).
Retain the real child assertions and canonical frame evidence; exit zero alone
does not qualify the command.
For a Windows multi-project Vitest failure, verify that CLI exclusion globs reach
the resolved project with forward slashes. The actual workspace regression in
`scripts/ci/__tests__/run-vitest-projects.test.mjs` requires ordinary tests and
rejects the excluded file; retain the separately leased DevKit native groups.

Package-script environment prefixes use the workspace's pnpm `shellEmulator`;
direct child launchers must use `pnpmCommand`, including composite Smoke gates.
Use the existing shell and keep a failed child's failing receipt.
For a cold package build that imports an unbuilt workspace compiler, inspect its
`forgeax.buildDependencies` selection and declared `devDependencies`; the package
build graph owns ordering and cache invalidation for these build-only tools
([CI guide](../../scripts/ci/README.md)). Keep the compiler out of player imports.
For workflow ShellCheck failures, follow the [CI shell transport contract](../../scripts/ci/README.md)
and retain the original file roster and preparation failure exits.
For a missing descendant PID in `gate-process-lifecycle.test.mjs`, inspect fixture
startup and parallel Node admission before assigning a cleanup failure. The
complete owner runs serially after the bulk regression batch; keep its original
1.5/2-second command deadlines and every readiness, escalation and exit assertion.
See the [owned process route](../../scripts/ci/README.md).
For a leaked Vite port or a completed browser smoke that never exits, follow
the [owned server lifetime route](../../scripts/ci/README.md).
Inspect descendants that retain inherited output, use the shared owned
process-tree cleanup and its actual TCP regression, and terminate only
the owned process tree. For Import
sidecar `EPERM`, compare the actual destination bytes: only an equivalent
publication succeeds; mismatches retain the structured failure and rollback.
For a View integration owner failure, use CI Focus `kind=view` with its exact
`run-view-integration.mjs --list-groups` name (for example `game3d`). This retains
the complete owner, real transport and capture assertions; a focused pass still
cannot replace complete final-head CI. Preserve CLI timeout failures even when
a fallback page screenshot is healthy.
For a View job reaching its deadline after its paired candidate passed, inspect
the completed owner receipts and the next active file. The workspace Runtime
Pack Worker partition owns the real offline single-HTML journey. Requalify both
View lanes when moving a file and retain the four-job and original test budgets.
For Chrome 158 `SiteInstanceImpl` / `Check failed: has_site_` in runtime acceptance,
reproduce with that exact browser version. The parent must navigate to its owned
HTTP Host before creating the sandboxed `srcdoc`; retain `allow-scripts`, opaque
child origin, Chromium sandboxing and every original pixel/failure assertion.
Run the complete View `contracts` owner; do not substitute a retry or disable
site isolation. See the [MCP CI guide](../../scripts/ci/README.md).
For an all-transparent fallback color-lighting result, compare the original pixel
bytes, frame presentation receipt and Three reference before changing shaders.
Chromium and WebKit read the visible ForgeAX WebGL canvas through the same
Playwright compositor bridge. Reproduce on the failing carrier version and
retain all six cases and exact pixel comparisons. Metrics Browser owns and
reads its local fallback receipt. The remaining fallback checks retain their
independent required job.
For a full Browser gate failure that passes CI Focus, select `browser_profile=ci`
in the maintained workflow before attributing the difference to renderer code.
Its default local workload differs from the full gate; keep the original
lifecycle, pixel assertions and deadlines. For a native Focus publication rejected
before Renderer creation, inspect inherited Browser-only policy inputs. Leave
unselected optional policies absent; do not export an empty string or relax the
owning validator. See the [CI guide](../../scripts/ci/README.md).
For SSR recovery compilation near its 20-second deadline, inspect the actual
pipeline labels and admitted specs. Standard uses the material cache and exact
LKG recovery requests; keep the targeted bootstrap and the current
deadline. The tree-shake owner builds missing production output through
the maintained source builder and still fails if the actual bundle is absent.
For Node paths containing spaces, that builder starts Node directly without a
shell; preserve its actual hello-cube production-bundle regression.
For cold bundle preparation under coverage, verify that the tree-shake test
forwards `FORGEAX_SHARED_APP_INPUTS_MANIFEST` to the maintained app builder.
Keep the source-key admission and original timeout; repeated shader preparation
inside the fixture is not a reason to widen its deadline.
For direct-DFG manifest boot timeouts under coverage, retain the Renderer's
ordinary shared/packaged manifest selection. The shader-owner producer test
still forces source compilation; the boot consumer keeps JSON publication,
fit/LUT and material-admission checks within its original deadline. See the
[shader coverage preparation](../../scripts/ci/README.md).
If Windows Rapier preparation stalls after compilation, inspect the declaration
producer and its exact tsup entry; retain the real junction-mounted regression in
`scripts/__tests__/rapier-wasm-declarations.test.mjs` before rebuilding the payload.

For Runtime Pack's Windows `wgpu-webgl2` assertion, follow [Windows Runtime Pack WebGPU admission](../../scripts/ci/README.md). Keep the backend, pixel and sixty-frame assertions.
For Mesh I/O `adapter-unavailable` on Windows CI, check whether Linux-only
Vulkan/SwiftShader flags reached Chromium. For its sRGB source-color oracle,
inspect the real linear readback and RHI live/replay/missing-draw triptych;
native format conversion precision is separate from the unchanged authored
linear HDR budget. Retain the twenty cases and gamma/UV falsifiers.

For native artifact producer scheduling, follow [Windows native Ray Query artifact producer](../../scripts/ci/README.md). Windows hosted producers use explicit maintainer dispatch in the nightly lane; daily PR and post-merge checks retain self-hosted runners and strict artifact admission.
For the upstream Linux Naga producer, a Vulkan SDK `tar` failure naming missing
`xz` belongs to archive-tool setup. Install `xz-utils` before the pinned SDK action
and rerun the original WGSL/SPIR-V snapshots; setup failure is not a snapshot pass.

For slow isolated native GI imports, prepare the source-bound shared shader inputs and pass `FORGEAX_SHARED_APP_INPUTS_MANIFEST` through the ordinary shader builder, as the native CI group does. Retain the full GPU roster and its falsifiers; never point the consumer at an unchecked old manifest.
For late Preview or Capability Lab readiness, follow [failure recovery](../../scripts/ci/README.md).
Keep the actual failed frame and distinguish Browser evidence from diagnostic
Dawn replay. Separate Catalog preparation, payload decoding and completed-frame
readiness before assigning a renderer cause. Source-byte reuse must retain digest
and size admission; a faster decoder alone does not qualify startup.
If a template smoke inherits on-demand production, inspect its owned Vite child's
readiness policy: native imports belong to the existing before-consume Catalog
barrier, before browser admission. Preserve the browser and completion deadlines.

For SDK contracts that cannot import built Engine subpaths on a clean runner,
inspect [build inputs](../../scripts/ci/README.md) and the seed's
production outputs before its producer-owned contracts. For a missing native
binding after npm installation, reproduce with the exact package bytes and
installation flags. Preserve the published bundle layout and external peer edges
in DevKit run snapshots; a successful install is not a successful native run.
Compact shader source fragments and receipt tables must survive transport and
materialization without replacing source identity with table indices.

For `ERR_PNPM_TASK_CYCLE`, inspect the exact producer build closure. Preserve an
existing deliberate-cycle setting only on the owning build step; other filtered
commands must continue to reject unexpected cycles.

For Preview Catalog timeouts or Windows DDC publication `EPERM`, inspect the
producer-readiness option, native watcher and destination bytes before assigning
a shader or renderer cause. For template startup failures, preserve native Error
fields through console transport and inspect the named cause. Follow the
[SDK failure route](../../scripts/ci/README.md): visible terminal
errors fail promptly, healthy startup retains its allowance, and backend stop
requires its own retirement evidence. Preview keeps separate Catalog and
completed-frame deadlines; an inspection connection or capture is not readiness.

For a Screen Probe Support deadline failure, compare the first submission
duration and the effective child worker counts with the last complete run.
The isolated owner uses the existing bounded software GPU worker policy.
Keep the thin-wall case deadline and all support controls.

For Screen Probe motion, noise or receiver-sequence failures, follow
[RHI Debug](../../packages/rhi-debug/features/rhi-frame-debug.md) and inspect actual probe and pixel
work before changing history budgets. Keep whole-scene quality and physical
timing separate from kernel controls. Download current-source motion tapes,
pixel bytes and typed replay reads while CI artifacts remain available; metadata
or older tapes cannot qualify missing current evidence. Native Ray Query remains
a separate backend from Dawn. Diagnostic uploads never admit a failed gate.

For VFX Mesh lighting failures, inspect `artifacts/ci-focus/vfx-mesh-lighting/`.
For native publication and limit-16 failures, compare the original receipt's
GPU credit and Renderer completion alongside the bounded first-submission tape.
An in-flight frame retains its unavailable-capture result; diagnose its recorded
renderer/device owner before requesting a later frame. Check both local and
publication variants' exclusive admission under [Browser gates](../../scripts/ci/README.md)
before changing a first-frame GPU deadline. For WebSocket status 1009
or `WS_ERR_UNSUPPORTED_MESSAGE_LENGTH`, preserve the original error, tape bytes
and transport budget. For Topology Browser failures, read
`artifacts/ci-focus/topology/failure.json`: Catalog startup belongs to its named
producer; frame or PNG failures use RHI Debug. Follow [failure recovery](../../scripts/ci/README.md)
and retain the original oracle and timeout.

For a daily Dawn lane-four memory failure, compare the exclusive and bounded
phases with a complete serial run. Both phases use the same discovered
partition. Track the faulting file and cgroup OOM counters before changing
admission. The full profile keeps its original serial execution.

For an oversized Three feature Browser file, keep the shared feature callback
and its initial/edited captures intact, then inspect all four partition entries
and the external-texture file. Refresh their existing Browser cost-table entries
from complete successful children, including startup/cleanup, so normal grouping
does not recreate the timeout. Label local timing separately from CI receipts;
retain the 120-second case and 300-second process deadlines.

If the Three `skin-lit-rigid` case misses its 60 completed frames, compare
its completion gaps with overlapping Browser group lifetimes. Keep the
existing `features-1.browser.test.ts` group exclusive and preserve the
20-second readiness window.
For a Dawn lane canceled at the job deadline, inspect complete process receipts,
exact file rosters and the GitHub job annotation: even a native `PASS` can exceed the job budget
during cleanup. Preserve the failed gate and use completed children only for cost
observations; final-head CI must still pass after a placement refresh.
When complete PR children diverge from full-profile forecasts, retain historical
maxima and derive the existing ledger's `coreProfile` only from complete children
with matching execution policy. Interrupted owners retain their prior forecast;
they never become completion samples. Full local and Nightly placement keep the
full-profile costs. Measured native owners replace per-file fallbacks; explicit
reserves remain. Exchange whole owners across the existing four lanes, preserve
Modeling first starts and independent captures, then qualify the final head.
Shared sequencer changes require fresh Coverage through the existing input guard.
Run `42147390301` reached lane 4's `screen-probe` after 39 minutes and interrupted
it at the unchanged 40-minute step deadline. Keep its previous forecast and
redistribute completed owner work across the same four lanes; see the
[Dawn placement ledger](../../scripts/ci/README.md).
Run `42156059037` then timed out lanes three and four at the same 40-minute step:
lane four's ordinary shard alone took 1773 seconds before its native owners, and
lane three timed out during `direct-light`. Keep the four lanes and deadline;
move `surface-pipelines` and `heavy-1/2` to lane one, `vfx-depth` and
`nested-discard` to lane two, and place `gi-5` with `ordinary-4` so its retained
600-second reserve participates in ordinary-file balancing. Distribute the
completed lane-four owners across lanes one and two in `dawn-gate-roster.mjs`.
The interrupted `direct-light` and `gi-6` groups supply no completion sample.
Refresh only `dawn-file-seconds.json` placement forecasts. An interrupted
owner contributes no completion sample. Keep the four-lane sequencer and original
native deadlines; a cost refresh alone is not proof of a faster complete gate.
A new isolated owner inherits conservative per-file costs until its first complete
child receipt. Replace that fallback with the measured complete-owner cost,
including startup and cleanup; do not infer a cost from an interrupted lane.
When the admitted worker-count policy changes, replace stale placement costs
with complete receipts from the current policy. Keep the prior estimate for any
interrupted owner, and require the complete final-head CI gate after recalculating.
For a cold Preview capture interrupted by Vite `full-reload`, inspect optimizer
logs for late dependencies. A literal dynamic import remains eligible for Vite
pretransform even with `@vite-ignore`; Node-only transports must load only on
their native execution path. Preserve native remote-server and real cold-browser
regressions when correcting that boundary.
For the learn-render 4.10 MSAA paired proof, a cold Vite optimizer scan followed
by the app's 30-second `page.goto` timeout has one signature-bound retry through
the [Browser gate guide](../../scripts/ci/README.md). Keep the
real OFF/ON captures and P2 assertions on both attempts; a repeated timeout stays
red.
For Play startup `ERR_OUTDATED_OPTIMIZED_DEP`, check the frozen plugin graph's
preparation order. Vite optimizer `init()` starts its scan asynchronously;
plugin capture must await that initial scan before freezing module URLs. Keep
the cold-start Play, same-project lock, cache-reuse and renderer-failure checks.
Check the scan's entry set too: declared Runtime Pack secondary exports can
introduce dependencies outside App's main graph. Resolve those entries through
the executing client before optimization; retain native Engine module identity.
For a native Worker preload fixture reload followed by a 504 optimized-module
fetch, use the late dependency named in the original Vite log. Add that dependency
to the fixture's existing include list through its owning workspace package
(`@forgeax/engine-runtime > @forgeax/engine-water > clipper2-ts` for Water), retaining all six native
error/lifecycle negatives and zero-GPU assertions. Run the complete focused owner,
then the full `pnpm test:browser` entry point; keep the failed evidence.
For paired replay work-index divergence, compare each consumer's selection
against the tape's swapchain provenance and trailing probe work. The shared
application selector owns both defaults and explicit work-index transport;
retain the same-artifact, backend and pixel oracles.

For Dawn partition roster drift, compare actual Vitest titles with the
case-sensitive patterns in `scripts/ci/run-dawn-partitions.mjs`. VFX depth's
standalone Player MeshFilter belongs to the mesh partition in both modes.
For Standard transmission include the expanded Forward, Deferred and shadow
parameter combinations when reconciling the declared test count.
Follow the [Dawn gate roster](../../scripts/ci/README.md) and retain
unique coverage, original assertions, and failed-result rejection.

For run `38488147135` at `9ef74f951`, follow
[artifact sharing and adopted Play readiness](../../scripts/ci/README.md).
Separate live WeakRef sharing from collection/refetch, and distinguish hidden
fatal markup from an actual startup failure. MCP Backend logs belong to the
spawning CLI child; keep the original 120-second readiness/cleanup bound.

For `7a25ead8e` initial MCP connection or mobile input failures, use
[first workspace connection and concurrent validation](../../scripts/ci/README.md).
Inspect the owned Backend stages and complete pointer-event evidence. A reduced
compiler invocation count does not qualify the original Browser deadlines.

For Snake late-join `ACK retry budget exhausted`, follow
[multiplayer startup and baseline ACK admission](../../scripts/ci/README.md).
Keep initial polling with the World receive system and reproduce delayed Host
activation on the real browser path without expanding the game ACK budget.

## Cold compiler and graphics admission

For a killed ordinary Dawn child, pair the last started files with the runner's
cgroup OOM counter. GI rooms and curved GI share lane three's exclusive phase.
Verify the exclusive and bounded phases cover its original file roster. For a
DevKit physics closure timeout, run all four production entries and check the
instrumented file's serial coverage admission in the CI guide. For GI multiview,
verify the loaded adapter, cold driver cache and first completed GPU frame with
the locked group's LLVM and raster-worker settings.

For clearcoat publication timeouts in `declared-standard-material.integration.test.ts`,
use the existing exclusive coverage file owner in
[CI operations](../../scripts/ci/README.md). Keep all material/compiler assertions
and original test deadlines; verify the file has one owner and no competing
instrumented child before changing runtime code. Ordinary publication checks
use the existing storage-WebGPU profile and file-owned cooker; the independent
cold composition/cache contracts retain all portable backends. Verify actual
program selections and the instrumented coverage path before claiming recovery.

For a Three render/reference/replay timeout, retain its complete fresh Browser
process and exclusive runner admission. Verify the native, reference and replay
journeys at their existing frame counts and deadlines; do not relax pixel or
capture assertions to absorb competing graphics work.

## Rendering: RHI Debug first

For difficult or unexplained rendering failures, use
[forgeax-engine-rhi-debug](../../packages/rhi-debug/features/rhi-frame-debug.md) before speculative
shader or material changes. Capture the real failing frame and inspect its work,
bindings, resources and pixels. This covers missing output, wrong lighting or
shadows, flicker, post-processing artifacts and backend divergence. A concrete
startup, asset or schema error goes directly to its named owner. If capture is
unavailable, preserve the structured failure and use the RHI Debug recovery path.

A broken demo may expose an Engine gap. Trace the owner instead of introducing
placeholder assets, manual frame loops or demo-side fetch workarounds.

A camera-free World is valid. Repair `empty` startup by tracing any `render-system-no-camera` event to the renderer owner (no Camera needed). Template Browser
smokes reject that event rather than exempting empty scenes from console checks.

For a paired View install missing `@forgeax/engine-modeling`, materialize the
Engine-pinned `packages/modeling` before `pnpm install`; preserve checkout
credentials for that preparation. For a GPU texture preview missing stable
Chrome, use the maintained browser channel or explicit executable on both the
initial launch and cold reopen. Keep sandboxing and every pixel/lifecycle check.

For paired publication, qualify and merge View before the Engine pin: Engine
requires maintained-branch ancestry. A fully successful View cohort can retain
its original build and four browser executions; partial cohorts need fresh
artifacts. Main promotion requires the identical qualified PR tree. Trace empty
post-merge PR lists through source/branch and commit association; never hide a
newer failed or unfinished qualification behind an older green run.

## CI diagnosis and iteration

If the CI install-entrypoint contract fails, run
`prepare-pnpm-workspace.mjs` before each filtered frozen `pnpm install` on the
same workflow entrypoint, retain the package filter, then rerun the focused
`prepare-pnpm-workspace.test.mjs` contract.
Core preflight runs that original entrypoint check before native preparation;
the complete primary lifecycle batch remains required. For macOS compiler-cache
path mismatches, canonicalize the fixture's temporary root before deriving its
expected paths; keep exact source-isolation and artifact assertions.

For `check-no-assets-load`, inspect the named Pack production dependency.
`AssetRegistry.load` is the supported game runtime API; the guard belongs to
Pack's offline source/evidence boundary. Keep runtime imports out of Pack and
retain the executable allowed-game/rejected-Pack regression cases.

For a manual run that rejects evidence already on the PR target branch, inspect
the guard's comparison base. Follow [manual CI comparison base](../../scripts/ci/README.md)
and dispatch with the actual target comparison SHA through `comparison_base`.
Keep new-evidence rejection and the complete product checks; do not delete
unrelated baseline files to compensate for a missing PR event base.

For a synthetic merge that schedules eight Dawn lanes while checked-out product
source accepts four, align the workflow and executable selectors during main
integration. SDK ZIP/npm groups and their receipt aggregate must likewise match
the four consumers. When native owner arrays are shortened, map retained cost
samples by their original files before assigning the new numeric group labels. Preserve original native, pixel, lifecycle and seed identity
checks; a selector failure before execution is not a backend failure.

For `[function-complexity]` or `[dependency-vulnerabilities]` failures, follow
[source quality ratchets](../../scripts/ci/README.md): split the
named function by owner or upgrade the owning dependency declaration; accept a
baseline increase only with a reviewed reason.
When a withdrawn advisory leaves a stale exception, verify the upstream status
and the live lockfile scan before removing that entry. For Atlas matcher edits,
retain the bounded built-CLI case, both positive glob controls and synchronized
lockfiles.

For an unmaintained dependency notice without a patched release, inspect locked
target feature trees. An unused optional Cargo adapter can remain in a lockfile;
accept it only with exact owning manifests, non-reachability evidence and an
expiry, retaining the complete digest-pinned scan and fresh CI qualification.

For CI code reduction, follow [CI code ownership](../../scripts/ci/README.md).
A sudden roster or fixture-cost increase after a merge may restore retired work.
Check deletion history and retain the shared budgets and four-job matrices while
keeping genuine new feature and lifecycle coverage. Follow the
[SDK consumer mapping](../../scripts/ci/README.md): the npm
diagnostics install must also run the shipped Game 3D Play helper, while ZIP
project retains TypeScript live/cold coverage. A local Engine View success does
not qualify the installed Play snapshot. Inspect the failing owner's stage log
before changing a deadline or splitting the four-consumer matrix again.
Use `pnpm ci:focus --kind <kind> --select <selector>` (also `bun fx ci`) for source reproduction;
the local Actions emulator and workflow-string snapshot suites are retired.
The explicitly listed Node planner suites run from source after the locked
install and retain every assertion. Native and generated-output owners keep
their existing preparation. When changing a CI runner script, use the same
`pnpm run lint` and `pnpm check:function-complexity` gates as Core alongside
its focused tests. When a TypeScript test gains or changes an import from a
JavaScript helper, keep its explicit declaration in sync and run Core's
`node node_modules/typescript/bin/tsc -b` after workspace preparation.
Check the whole Coverage planner suite when changing placement computation.
Compare the exact assignments and lane forecasts across retained historical
scenarios as well as both current typecheck modes. For Profiler D-6 startup,
reopen the verified Core BASE+SSAO bytes when available and keep the original
paired frame and allocation gates.
For a shader cache miss during repair, reproduce the existing bounded archive
recovery with `ci:focus --kind node --select scripts/ci/__tests__/recover-repair-shader-inputs.test.mjs`.
The Core producer computes both source fingerprints and validates each recovered
payload. A changed or unavailable profile still compiles from source.
Run both Actionlint and `node apps/hello/triangle/scripts/ac-08-grep-gate.mjs`
for workflow edits. Complete final-head CI checks execution.
Artifact bytes and source admission remain enforced at their actual consumers;
do not recreate `timingRoster` or a second expected workflow graph.
Smoke schema 3 has scalar oracles and manifest-owned commands; retain exact gate
membership and reject mixed-schema receipts. Bun consumes core/shared artifacts
directly and tests its own install/build/runtime path; repeat source scans stay
with the primary owner. The optional real-GPU timing workflow validates the
producer report in one job; its retired host-contention admission report is no
longer a qualification claim.
The workflow and executable rosters are the scheduling authority. Do not restore
the retired terminal-SLO projection, cost ledger, DDC relay or feature-branch
attestation jobs. Node/pnpm setup has one shared Action; Smoke receipt validation
remains with its required aggregate. Inspect that job's log after success and the
original shard evidence after failure.

Use the [CI operating guide](../../scripts/ci/README.md). It owns the current
four Browser lanes, four Dawn lanes, core Smoke roster and four SDK consumers.
Every matrix stays within four actual jobs, including platform entries.
Compare focused and full CI CPU admission before treating a diagnostic pass as
reproduction. The shared material-edit fixture keeps one complete-case budget
across Browser and Dawn; all lifecycle, pixel and error assertions still run.
For interrupted dpkg state, use the existing system-dependency installer. A
skipped target-repair step is missing recovery evidence, even when its job is green.
For measured Browser roster coverage failures, refresh missing costs from completed
process receipts using the [Browser cost formula](../../scripts/ci/README.md).
Keep source-run provenance, distinguish amortized group costs from independent
file timings, and preserve the coverage threshold without counting startup twice.
For all-zero TAA Dawn readbacks, inspect native pipeline validation in the actual
RHI capture and use validated async pipeline creation in the fixture. Nearest
samplers paired with unfilterable float textures require non-filtering layouts.
For resize equivalence failures, compare the frozen reference and production
attachments before changing WGSL. Keep texel-boundary witnesses away from exact
interpolation ties and retain a GPU falsifier for the physical-lattice guard.
The suite deliberately retains representative core coverage. Keep unique browser
transport, Worker, media and recovery cases; shared numerical fixtures can have
one real-backend owner. Keep deleted duplicate tests and historical
scheduling guards retired.
For `live-dev-client` startup-deadline teardown ENOENT, retain the 500 ms project
deadline and three-second case bound. The detached fixture child may still be
starting without a published session file. Stop the actual spawned child and
await its exit before deleting the project; keep the owner-liveness assertion.

For a Dawn job cancelled at its 27-minute limit during or after native execution,
inspect the job annotation, complete owner costs and runner variation through the [Dawn cost table](../../scripts/ci/README.md).
Preserve the cancelled receipt and qualify the refreshed placement with full final-head CI.
If a full-lane retry of the same head hits the same deadline, refresh completed
file and owner costs before another attempt; attribute the repeated delay
to transient contention only with evidence.
Refresh the existing file/owner table from multiple completed native rosters.
When fixed reservations and observed tails diverge, redistribute complete owners
within the existing four lanes and let the same sequencer place ordinary files.
For a cancelled run, admit only individually completed owners and ordinary-file
receipts; count a partial owner or an unstarted tail as incomplete. Retain
per-file observation provenance in the investigation artifact. For a deadline
recovery, retain the larger of the inherited forecast and each newly completed
observation; unobserved files keep the sequencer's conservative fallback. Include each ordinary file's
share of native process overhead and each fixed owner's complete child-process
and cleanup costs. Nearly equal file counts can hide unequal work when many
new files receive the maximum-file fallback. Report measured-cost coverage
alongside the replay before attributing the entire delay to runner variation.

For full-profile run `42929802533`, retain the four complete ordinary receipts
and 28 completed native owners. `shadow-fields` stopped after 9/12 assertions;
keep its 172.358-second inherited reservation and exclude the 75.378-second
partial process from completed costs. Move the complete 442.941-second
`modeling-s6` owner from lane one to lane two, replay every retained window, and
keep the original 40-minute Dawn deadline. The [Dawn cost table](../../scripts/ci/README.md)
records the placement forecast; the full Nightly run remains required.
For a View parent timeout, compare complete owner receipts across all four
shards before changing placement. Keep Game 3D stages contiguous, language
live/cold chains intact and RHI pages first on their lane. Split measured
diagnostic probes into complete owners when needed to balance lanes. Put the
complete Modeling journey last on an existing lane with measured headroom; an
interrupted journey keeps its earlier complete forecast. Preserve
every command and the original four jobs and 30-minute cap; follow
[Modeling window verification](../../scripts/ci/README.md).

For a complete GI journey reached near the native-step deadline, use the
existing placement-reserve admission before ordinary backfill. Spread independent
long capture journeys across existing lanes when a slow runner amplifies both
Modeling owners before the same ordinary backfill. Keep interrupted
work out of measured costs, retain all earlier replay scenarios, and prove the
journey still starts early without changing its tests or original deadline.
A coverage parent cancelled during artifact upload remains unqualified even
when all children passed; replay complete children with typecheck and transfer
headroom before another full final-head run.
A completed ordinary process from a cancelled job remains a cost observation;
the interrupted owner and unstarted tail do not. Verify complete file identity
when a process-start line is absent before admitting an emitted file set.
Freeze an older missing-owner forecast before admitting a larger observation;
keep the new measurement in current capacity and its independent replay. A
historical cohort must not change merely because another runner completed that
owner later. Exhaust the four-lane first-wave permutations before changing an
execution window; see the [Dawn gate receipts](../../scripts/ci/README.md).
If complete-file redistribution cannot fit the retained constraints, evaluate
complete native-owner transfers under those same constraints, then rerun every
affected lane. A successful subpartition does not measure its interrupted owner.
For a native worker exit, compare the selected ordinary roster with emitted
file results to identify the missing owner. Verify its complete capture/replay
test in a fresh process, then use the existing isolated-owner route when shared
native lifetime is implicated. Keep every file, assertion and original deadline;
the failed process supplies no completed cost sample.
When a completed file within an interrupted owner already exceeds that owner's
reservation, the old forecast is disproven even though no new complete duration
exists. The CI guide documents a reservation estimate using that file's slowdown
against complete matching rosters. Keep the estimate, its assumption and original
failure separate from measured owner durations; full final-head CI remains required.
Ordinary work automatically moves when costs change. Replay
actual current discovery across all four lanes before moving complete groups,
show missing historical costs as forecasts, and keep job setup and runner
variation separate from new CI measurements. Preserve all four jobs, the
27-minute deadline, frame windows and backend assertions. When upstream removes
duplicate wrappers, reconcile explicit owners against actual discovery and remap
heavy-group cost samples by file identity rather than their old numeric labels.
If a new complete observation exceeds its existing forecast while other lanes
finish early, replay the actual current discovery with the conservative maximum
before moving complete owners. A single heterogeneous-runner observation cannot
justify lowering costs. Keep interrupted owners on their historical forecasts;
report those unmeasured tails separately and require a complete final-head run.
Account for complete transmission, shadow, Screen Probe and multi-view GI owners
rather than concentrating their serial native processes on one lane. Separate
Surface, VFX depth and Direct Light too; updated ordinary costs must share that
same placement. Core flow self-tests belong to the existing
primary regression batch; keep source admission and actual output production
on the core producer.
For a slow shared-input producer, separate cache admission, cold shader
compilation and catalog preparation. It uses the existing heavy pool with the
shared cgroup capacity check; size workers from the shared cgroup capacity.
Compare identical cold outputs and CPU work before attributing gains to resource
allocation, and keep cache-hit timing separate from compilation speed.
For `ERR_INPUT_TYPE_NOT_ALLOWED` in a declaration Worker, reproduce with the
actual Dawn preload. Start the fixture from a file instead of forwarding an
eval-only argument into tsup Workers; retain declaration content assertions.
For a slow Coverage tail, inspect [coverage execution](../../scripts/ci/README.md):
ordinary children must fill available slots before the exclusive phase. Refresh
existing project costs from complete runs rather than adding worker exceptions.
Render and Vite Pack retain independent ordinary children; keep their
large import costs bound to their own packages.
Include type preflight and each exclusive owner in the complete lane estimate;
stale exclusive costs can concentrate the serial tail on one shard.
For Browser placement, retain the larger historical or complete-child amortized
cost when calibrating across different runners. Include the actually completed
Runtime Pack Worker and Mesh tails before assigning groups; unstarted tails
retain their earlier forecasts. A failed parent can supply successful child
timings, but never a full-CI success. Report setup and queue time separately.
If a broad DevKit/Render half starts late behind fine-partition waves, admit that
complete half first on its job and model the same order in placement. Keep the
exclusive barrier and full roster; an interrupted child is not a timing sample.
If repeated within-wave ranks still cluster on a job, spread those cohorts too.
Place each complete fine wave atomically across the same four jobs to avoid a
greedy dead end; preserve exact file discovery and exclusive source headroom.
Keep complete-child observations and retained maxima in the coverage child-cost
ledger. Refinement may balance completed work only within the retained capacity
envelope. Verify the real CLI typecheck override: runtime coverage children must
not duplicate the unchanged central declaration-test owner. Update both locks
when changing the existing Vitest project-override patch.
When splitting a complete long project into native partitions, keep those halves
on different jobs through both initial placement and refinement; two parallel
slots must not reunite them on one runner. Prove exact file conservation with
actual discovery and the configured sequencer, while retaining exclusive owners,
ordinary non-coverage routing, concurrency, heaps and original deadlines.
Type-test roots retain selected tests, imported source and ambient declarations;
core/primary own ordinary source checks. For the runtime-vase browser tail, verify
the shared canvas budget applies before UI edits, while full UI screenshots and
both 60-frame execution routes remain intact. A View diagnostic resume must wait
for the real buffer resize as well as frame completion; an old-size completion
is not resize evidence.
For Play capture followed by an `extent-mismatch` pick, verify that the completed
receipt's output mapping still matches the current drawing buffer. A later
canvas resize invalidates an old ready completion as a screenshot.
Coverage placement estimates its parallel phase and serial exclusive tail separately;
keep that shared plan independent of each Runner's execution resource limit.
For Browser placement, use complete child costs (including startup/cleanup) from
`browser-file-seconds.json` and measured serial tails. Do not add another fixed
startup surcharge to those costs; validate longest-lane forecasts in complete CI.
For a group timeout after several passing files, inspect the complete serial
batch cost. Ordinary batches use the same measured table with a 150-second
target inside the unchanged five-minute deadline; keep isolated owners intact.
For large capture transfers, reuse the shared lossless `compactTape` fixture.
Keep the seeds, events, pixel checks and real replay falsifiers; omit duplicate
work/resource JSON only when it is reconstructible from the retained tape and
has no downstream consumer.
Smoke placement assigns the authoritative roster and prepared Bevy examples in
one plan with fixed tails. Include startup in complete gate costs and replay
the total job against multiple measured runs before changing four-lane
placement. Keep the original frame gates and validate all four workers. For an
idle App build slot, inspect start order: the existing input inventory
prioritizes larger closures without adding another cost table or increasing
concurrency. Live-sync uses the
shared disposable-project reducer; retain the real CLI/daemon/browser journey
and report fixture size reduction separately from measured elapsed-time effects.
Mesh keeps sixteen distinct routes and all real capture/replay/falsifier checks.
Successful CI retains every offline analyzer input while omitting duplicate
control tapes, geometry dumps and previews. Run the full Mesh `verify` package
command; the browser script alone does not qualify its source numeric oracles.
For GI load, use the shared ray budget and the smaller two-level multi-view grid.
Edit/rebuild convergence, movement signal/noise, Screen Probe history and multi-view
fairness keep 64-ray overrides on both backends. Validate shared reductions on Dawn
and native Ray Query; a failed lower-sample oracle never justifies looser thresholds.
Volumetric fog has one required Smoke owner; its removed Dawn wrapper repeated
that same script and its extra byte-difference assertion now belongs to the script.
For Dawn duration, distinguish static setup from temporal acceptance. Reuse
`render-quality.json`'s static frame count in unchanged material/color fixtures;
Surface optical/MSAA, Forward/Deferred parity, clipping, lighting-channel
baselines, material MRT and framebuffer preparation use that same budget.
Shadow-field comparisons also use its map size and a distinct half/twice-size
pair; retain all twelve assertions, fresh hosts and varied/held pixel controls.
Keep cube-face completion, recovery windows and every pixel/replay falsifier.
Lens samples override the default to six frames and retain their composition
window to preserve the 60-frame fixture lifetime. Keep convergence, asynchronous
readiness and canonical 60-frame smoke budgets.
Remove report-only GPU benchmarks without a cost bound. GI diagnostics and
pass-presence checks inspect `renderer.inspect().gi` and
`host.getFeatureDiagnostics().gi`; keep per-frame absence checks, numerical
thresholds, replay and falsifiers.
Direct-light regression and Deferred producer scopes are disjoint: `pnpm test:dawn`
owns regressions, required color-lighting metrics owns the four native captures
joined with Browser Forward. For a producer failure, run
`FORGEAX_DAWN_PARTITION_SCOPE=producer node scripts/ci/run-direct-light-dawn.mjs`;
reuse each live capture for artifact checks instead of rendering it again.
Mesh interchange keeps distinct format/material/camera/skin routes; repeated
OBJ/GLB performance samples belong to its opt-in fidelity benchmarks. Optional
Mesh, lighting-channel/GI and Wave 1 captures upload only after failure. Inspect
the successful check logs rather than treating an absent optional artifact as
missing acceptance; required producer artifacts and receipts remain mandatory.
Reverse-Z Dawn preserves its frame tape, inspection report and pixels under
`artifacts/reverse-z/dawn/` in the same failure upload.

Read the failed head's logs and separate preparation, execution, teardown and
transport. Reproduce with the owning package or `pnpm ci:focus`. Keep the real
backend and failure assertion. Fix the owner, run its relevant checks, then
qualify complete CI and SDK on the final commit. Retained 60-frame smokes, pixel
thresholds, negative controls and coverage thresholds remain unchanged.
For FBX skin exit 139 after a logged pass, inspect the standalone smoke's native
teardown. Retire Renderer, World context and its offscreen target, then drain the
shared Dawn owner before the receipt. Verify both the real 60-frame smoke and
`FALSIFY=static`; a local non-reproduction does not qualify the failed CI job.

Missing outputs require [source build or verified producer artifacts](../../scripts/ci/README.md).
CI artifact consumers restore and verify first; only a real source-build miss
provisions the wgpu, Rapier, Blitz UI and Codec owners through the shared
preparation Action. For SDK Candidate UI contract failures, inspect parsed YAML
conditions for both the verified shared-artifact branch and source fallback;
retain receiver cleanup, source/byte verification and preparation-before-build.
A clean
worktree needs pinned submodules before frozen installation. A retained assets
`shallow.lock` routes to `prepare-assets-checkout.mjs`: only an exclusive matching
Actions workspace may recover a lock older than the current source checkout.
Keep local/current-job locks and the foreign-Git-directory rejection intact.
Native payloads must pass their source/recipe and byte checks. CI Focus prepares Rapier before the
Engine build even for browser selectors. Chromium always runs sandboxed. Use
the local GPU lease and existing process cleanup rather than adding retries,
longer deadlines or per-test scheduler exceptions.
For Rapier cache misses, compare `build-rapier-native.mjs <2d|3d> --key` with
the cache entry and `--verify`; the producer content key owns the input closure.
For a Rapier post-step upload stall after successful verification, inspect the
verified payload cache and follow [Build inputs](../../scripts/ci/README.md).
Rapier reuses that payload across runs; it does not upload a second Cargo target archive.
For fetch 401/exit 128, inspect URL-matched checkout HTTP configuration: temporary
Git repositories receive it through `git-http-environment.mjs` and the existing
bounded fetch. Never print or persist the authorization header.
For simultaneous input-preparation failures, inspect the core producer first.
Its upload must succeed before fanout. The shared `prepare-ci-inputs` Action
verifies restored bytes before provisioning wgpu/Rapier for a genuine source miss.
Keep native preparation off the successful restoration path. A filtered pnpm
install still runs root lifecycle hooks unless `--ignore-scripts` is set; inspect
root postinstall hook costs before blaming Rust or the package cache.
Distinguish action-download stalls from actual artifact transfer using the last
executed producer log entry.
If `Getting action download info` stalls before a composite starts, its unused
cold-path actions can still be the cause. The wgpu fallback uses the same GitHub
cache Action as its payloads, avoiding a separate Rust-cache Action resolution.
For cold dependency installation, compare downloaded package platforms with the
actual host. Ordinary CI keeps `PNPM_CONFIG_SUPPORTED_ARCHITECTURES` consistent
across install and run/exec; one-off install flags cause pnpm 12 to reinstall
the broad closure. `prepare-pnpm-workspace.mjs --install` avoids `--force` and
root postinstall hooks. Filtered frozen installs use the same preparer with
`--filter <package>` so cleanup precedes dependency resolution without widening
the package closure. SDK PR preflight and benchmark installs use that same
preparation, including SDK source-rebuild reinstalls; a retired workspace importer is not a reason to
regenerate its lockfile. SDK publication
still requires its complete installed platform closure; keep that preparation
with the distribution owner rather than changing the global workspace policy.
For Snake browser ACK exhaustion, check that the process fixture disables the
server's automatic clock before owning its ACK-paced World updates. Two clocks
bypass backpressure; retain real socket recovery and the original retry bounds.
For cold Rapier preparation stalls after Rust finishes, inspect `wasm-opt` and
cgroup `cpu.stat`. The shared Rapier Action derives `BINARYEN_CORES` from
`runnerResources()` with a four-thread ceiling; Cargo's worker limit does not
control Binaryen. Reproduce with an actual CPU quota, not only affinity, and
compare payload hashes while keeping the existing optimizer flags.
Shared catalog/shader preparation does not need Runtime or Rapier: its empty
Vite entry never loads Runtime's dev transport. Keep Runtime and both Rapier
dimensions outside its production build selection and native preparation with
actual runtime owners. Codec remains in that closure and needs preparation.
Use `--filter-prod` for both positive and negative selectors; mixed selector
families can unintentionally include unrelated workspaces.
For LOD `FORGEAX_E03_INPUTS_DIR` failures, check the CI step's existing importer
producer preparation against the hydrated app shader manifest.

For DevKit native unit queues, keep `new-project-workers` CPU preparation outside
an outer GPU lease; its `native-unit-owner` acquires the lease for prepared work.
`scene-bootstrap` uses WebGPU directly and retains its outer lease. The split-unit
runner schedules both complete journeys last from one shared file-set definition.

For a slow DevKit Browser journey, measure Vite server creation and the first
presented frame separately. Inspect authored-Pack timing for the active fixture.
The lightweight Worker, live-look, MCP Game 3D and Runtime Vase fixtures use their own assets.
They share the opt-in reduction for the optional Engine content mount. On the
View matrix, keep the JS live/cold chain together on shard 0 and the cache-sharing game-3d and project Play checks on shard 1. Library
admission has a dedicated owner and the full profile keeps the template mount. The
lightweight Worker interaction fixture also omits its optional local reflection
probe. Keep the authored probe in the IBL diagnostic and in the full profile.

For Windows GPU timing lifecycle child imports, convert the built fixture path
with `pathToFileURL` before passing it to ESM import. Retain the real-device
receipt GC, destroy count, child-exit assertions and their original deadlines.

CI resource detection and concurrency budgets belong to
[`runner-resources.mjs`](../../scripts/lib/runner-resources.mjs); ordinary fixture
sizes belong to [`render-quality.json`](../../scripts/test/render-quality.json).
For Coverage contention, compare child compiler budgets with container capacity:
parallel children share CPU/memory; exclusive work retains the full budget.
Never derive shard membership from a particular Runner's quota.
For multiplayer Browser ACK stalls, inspect the session error, drawing-buffer
size and presentation viewport. `browser-canvas-budget.mjs` bounds App canvases;
Snake also derives its presentation and screenshot size from that shared budget
to bound software Chromium composition. Keep the real network journey and finite
ACK policy. Startup admission waits for App's first completed frame before the
next client, not only the join command. Keep each client's Chromium process
independent: separate contexts still share a GPU process, so one device's startup
can stall another client's frame-driven ACKs. For Pack inventory coverage
timeouts, keep the oversized-cache boundary but use the existing small-input
snapshot owner for mutation checks.
Reuse these owners and the CI guide's disposable-project reducer when fixing
overload instead of introducing another probe or per-consumer patch.
For Dawn import costs, use the builder's prepared JSON serialization through the
shared manifest URL fixture. Do not expand and republish already verified blocks
or replace source validation with a path-only cache. Preserve native isolation;
passing assertions followed by worker termination warnings do not qualify a
shared-module experiment. The CI guide names the retained Browser/Dawn owners
for expensive shared fixtures and the explicit high-quality subsurface control.
For core upload stalls, distinguish CreateArtifact retries from blob transfer.
The CI guide owns the bounded PR upload and source recovery; retain independently
verified shared inputs when only core transport fails. Core transfer maps omit
embedded source text, not JavaScript mappings needed for coverage attribution.
Declarations are built from source without a remote declaration cache.
Lighting-channel Browser files use ordinary bounded batches; the Dawn
shadow-fields owner retains its twelve assertions in three native processes.
For Browser startup stalls, inspect Pack and authored material preparation: explicit groups
use their workspace owners and declared shared source roots, including material
contracts imported through shared test fixtures. Keep the original
deadline and first failure; keep whole-group automatic retries retired.
For Core/shared-input stalls, distinguish Pack cook, template serialization and
compiler substrate transfer. Verify any reused source library against the
producer's compiler, source and payload receipt. Runtime composition belongs
to the carrier evidence.
Browser and Dawn coverage consume source templates. Compile-specific fixtures
explicitly request composed publications and keep their source, ABI and worker
lifecycle assertions.
SDK package verification owns the default production build; the custom-base
empty-project build retains direct CLI coverage. Package the unchanged
project from the existing build.
For SDK subprocess failures, run `pnpm test:sdk:contracts` before the installed consumers.
For public-source View device loss, keep its Playwright browser-process output,
original tape and selected work index. Verify fresh-device disposal and real
captured-frame pixels; a local pass does not qualify the failed SDK consumer.
For npm-consumer `ERR_HTTP_HEADERS_SENT`, inspect the upstream body read before
response headers are committed. The SDK registry regression in `sdk-lib.test.mjs`
executes the build, preflight and publication listeners against an interrupted
HTTP response; preserve the 502 outcome and the next successful request.
For SDK packing, compare the shared archive writer's compression time and bytes;
its deterministic level 6 policy is shared by every npm carrier. Source build
work is serial and uses ordinary process priority inside the Runner's cgroup.
SDK doctor, tests, build and Browser share one disposable consumer copy; its
256-square shadow map retains the authored three cascades. The archive stays unchanged. Installed View retains JS/TS live publication and JS cold reopening.
Game 3D build/input/rendering belongs to SDK Project and its complete Play/restart
journey belongs to Engine/View integration, without a second installed View run.
View Game 3D imports the reducer from the paired Engine checkout.
For its preparation Stop timeout, follow
[Play preparation cancellation](../../scripts/ci/README.md).
Retain the real Play gesture, matching request cancellation and original
30-second recovery; a previously observed Preparing label cannot classify a
later adopted Stop. Keep native readiness and cleanup as separate required evidence.
If an adopted Play is hidden before its document arrives, inspect presentation CSS:
Chromium suspends native iframe rAF under `visibility:hidden`. Keep it transparent
and pointer-inert until Engine cleanup acknowledgment; preserve the 120-second
bound and real frame/cleanup assertions.
MCP Host response contracts wait for actual query admission and drain native response events under the existing 500 ms reply bound. Preserve the three blocked queries, four exact successful replies and asynchronous service work when diagnosing timing failures.
For View tail latency, use the per-owner timings from `run-view-integration.mjs`.
Keep four shards, complete owners, JS/TS live publication and JS cold reopening.
Keep historical completed maxima and replay observed timeout windows with both
post-pairing browser gates and any observed source recovery. An interrupted
owner keeps its previous complete forecast. A successful paired step still
needs headroom for runner cleanup. Preserve the four-job 30-minute cap and the
120-second setup and transfer reserve.

| Shard | Complete owners |
|:--:|:--|
| 0 | Contracts, Engine-only, texture preview, Pack authoring, GPU texture 2D, then POINT Runtime Pack browser |
| 1 | Game 3D, lifecycle, Pack save/reopen, GPU texture array, then POINT Project Play |
| 2 | Plugin, workspace, runtime JS |
| 3 | RHI pages, runtime TS, Modeling |

Modeling stays last so no later browser journey inherits its GPU work.
Its preview capture waits for the overlay and selects the Mesh page before
requiring the next completed frame from that target. Update
the placement contract and both CI guides when memberships change, then rerun
all four View shards fresh. Preserve the real post-profile game-state assertion
and failure capture when removing redundant diagnostic observations. Run the
projectless no-WebGPU probe after backend restart, before any project intent can
start another GPU-owning game.
Diagnostics use the shared canvas budget; distinguish CSS layout from drawing
buffer size, and retain a real reallocation across hidden/resumed presentation.
After deliberate View target retirement, assert the lost state and use guarded
workspace reopen before mounting Scene on the new target. Do not navigate the
retired target and try to drain its asynchronous notices before tab clicks.
Select the RHI Debug tab explicitly after reload or service restart; the default
page is Scene. Preserve guarded target identity and the independent-run checks.
For replay device-limit failures, compare the capture and replay browser channels
and adapter limits. View's Linux default follows the shared browser configuration.
For Learn Render observation stalls, measure the complete quiet window with the
monotonic clock and restart it on new errors within the existing five-second
bound. Nine-light uses the existing exclusive Browser admission. Boss Lightning's
baseline/field and SDF commands keep separate Smoke receipt owners. See the
CI guide's Browser and managed VFX sections for these shared boundaries.
Full SDK Candidate retains four parallel consumer owners after source-producing
jobs; retain their full-scene profile window and require a complete seal. An
isolated consumer pass cannot qualify Promotion. For npm visibility or publication
transport failure, follow [SDK release recovery](../../scripts/ci/README.md):
rerun failed jobs in the completed Promotion instead of repeating successful
qualification and publication jobs. Distinguish submitted/staged npm bytes from
public metadata, exact tarball bytes and the fresh-consumer result.
For Candidate seed transport failures before verification, follow the
[SDK consumer guide](../../scripts/ci/README.md): reuse the bounded
downloader and keep exact artifact counts and source/byte checks. Retry failed
jobs only while the unchanged-source run's required artifacts remain complete;
source repairs, expired inputs or a cancelled run need a new Candidate. Retained
failed-run artifacts never authorize Promotion: the controller requires a
successful completed Candidate as well as the complete seal.

For an external transport-only failure, rerun failed jobs only. A passing test
prefix, cancelled tail or missing artifact is not success. Compare measured job
time and total runner occupation; queue time is reported separately. Keep new
run evidence in the delivery PR, not appended to this skill.

Multithread frame-p95 comparison is an explicit `bench:production` diagnostic;
ordinary CI retains capability, Worker recovery and raw-kernel speedup in
`shared-inputs-browser`, reusing its setup without changing build dependencies.
GPU timing refusal, null-backend and artifact-validator unit assertions belong
to Render coverage; keep them in that job. Keep short
consumer probes out of core/shared, artifact and metrics producers. Use stable
benchmark conditions for end-to-end performance claims. CPU capacity and affinity
alone do not qualify them, and raw-kernel success is narrower evidence.
Copy timestamp envelopes include marker and synchronization overhead. Use the existing
60-frame `gpu-pass-timing-copy.dawn.test.ts` for ordering, bytes, query retirement and
recovery; a larger independent copy need not have a longer envelope. Keep
the duplicate copy-size comparison out of the correctness gate.
Specular AA keeps its image reference and G-buffer replay falsifier. Keep
its deleted repeated cost report retired (it had no performance threshold). For a Dawn
lane cancellation, compare completed processes and the unfinished tail; an equal
container CPU budget does not establish equal runner speed or a passing estimate.

For managed scene-SDF failures, use the [CI guide](../../scripts/ci/README.md)
and its linked real-carrier evidence. Missing Pack indexes or field/program
artifacts belong to app-shard preparation; prepare them before GPU admission.

For SDK dirty-source errors, inspect the named paths. Post-checkout cleanup of
retired submodules belongs only in disposable CI workspaces before preparation;
never clean a contributor checkout or disable source admission. For backend-stop
deadlines, keep the owner log and native disposal trace; a healthy game or complete
replay does not prove retirement. Follow the CI guide's build and recovery routes.
If a replay passes its pixel assertions but crashes during native shutdown,
trace the `bootstrapDawn` disposal lease through every caller. Await replay
disposal and the native owner; calling optional `destroy` on an opaque RHI
device does nothing. Follow the CI guide's native cleanup ordering, including
replacement timestamp devices, before treating the process as a pass.
The textures bootstrap retains its existing exclusive short-renderer owner and
original deadlines; an isolated passing run cannot replace complete CI.

For Browser Catalog HTTP failures, inspect the bounded failed-source response
observation before investigating rendering. The observer retains the original
scoped Catalog response without another request; unobserved bodies remain
unverified. Preserve the original failed check and its producer error.

For a Preview Catalog startup timeout, distinguish a listening Vite server from
accepted Pack production. Inspect the existing startup stage timings and native
cooker admission; dev wrappers must retain explicit concurrency declarations.
ScriptablePack only batches opted-in reentrant outputs, at most four, preserving
authored result order and failure draining. Keep the Catalog deadline and full
source closure; an isolated startup pass does not qualify the browser gate.

For native startup overhead or Preview first-frame timeouts, use the
[CI guide](../../scripts/ci/README.md). Inspect real frame
resources before reducing a smoke fixture. CI uses bounded native batches and
the shared [test workload](../../scripts/test/render-quality.json) and
[project reducer](../../scripts/test/reduce-test-project.mjs) for ordinary fixtures.
Check captured dimensions when a scene omits quality fields: shared test reduction
must also bound engine defaults. Follow literal `new URL` Worker bootstraps
when auditing fixture quality; an ordinary geometry fixture must declare its
shadow map and cascade workload too. Include the existing DevKit runtime-browser
companion: Node filenames can own real Playwright drawing buffers. Keep explicit overrides for quality/capacity
owners, complete assertions and the original deadlines. For native replay cost,
check whether individual reads reset and replay the same GPU prefix. Batch
independent selected-work reads while retaining exact provenance, intermediate
bytes and fresh devices for independent falsifiers.
For authored Three shadow timeouts, join `three-shadow-measure` and
`three-render-replay` by the light/mutation label. Their `milestonesMs` are
cumulative from each operation's start, so subtract adjacent milestones to
locate capture, upstream rendering or cold replay cost. A scheduled replay is
not completed evidence. Keep the original case deadline and fresh replay devices.
If identical work is much slower in a full shard than in Focus, compare
`runner-cpu-pressure` counter deltas and the distinct container/host PSI scopes
over those phase windows. Preserve unavailable counters; cumulative throttling
totals and host pressure alone cannot assign a cause. Test partitioning is not
evidence that the complete original journey became faster.
Each shadow case must drain its replay slots before passing. Separate public
phase cases keep independent completion barriers. A single complete case may
pipeline its internal live phases through the same two immutable-capture slots,
then drain every fresh replay before returning. Keep all controls and original
case/process bounds; teardown cannot supply missing case acceptance.
For Nested Discard cost, retain its shared ordinary pixel assembly and bounded
shadow declaration. Temporal captures and replays stay independently owned; the
fixture's actual device and shadow inspections guard those boundaries.

For `build-shared-app-inputs.mjs` heap exhaustion after a shared archive timeout,
check the recovery child's Node launch flags. It needs the same bounded 4 GiB
parent heap as the normal shader producer, separately from compiler worker
admission. Retain verified core inputs, the complete shader publication and
original transfer/recovery deadlines; follow [Build inputs](../../scripts/ci/README.md).

For native Host failures, follow the CI guide's
[build-input](../../scripts/ci/README.md),
[Rapier](../../scripts/ci/README.md), and
[Codec](../../scripts/ci/README.md)
owners. Check explicit Host initialization, the `forgeax-native` condition,
source identity and complete generated inventories before runtime diagnosis.
Preserve retryable initialization and real native tests; report a missing Host boundary instead of intercepting global
WebAssembly. Actual simulator/device evidence
remains separate from Node qualification. UI fixtures without external Packs
use explicit Browser source selection while mixed selection retains its closure.
If a selected Browser file is discarded by the maintained project runner,
inspect `config/browser-file-selection.ts` and reproduce the exact existing
file through `scripts/ci/run-vitest-projects.mjs`. The Vitest CLI and this runner
must select the same file, optimizer entries and authored Pack roots. Preserve
broad/mixed selectors and the unrelated-runner guard. Run the nearest
`scripts/__tests__/vitest-browser-project.test.ts` controls, then retain actual
Browser acceptance separately with its original connection and pixel deadlines.
For compact manifest failures, inspect v4 source fragments and resolved receipt
facts; matching numeric indices are not matching ABI values. Frame-based probes
wait for the submitted receipt's completed-frame signal, not animation callbacks.

## English-only guidance gate

Run `python3 scripts/forgeax/check-agent-docs-english.py` after changing agent
instructions. Preserve command/API identifiers and update links when headings
change. Localized ordinary README files remain permitted.

## Symptom index

| Symptom | Likely cause | Reference |
|:--|:--|:--|
| CPU profiling needed on a Linux/CI host without a GPU; `requestAdapter()` returns null or only a software adapter | No usable GPU; software WebGPU would spend the measured CPU on emulation. | [RHI Debug](../../packages/rhi-debug/features/rhi-frame-debug.md) |
| Textured demo shows a white square without texture or lighting gradient | Texture paramValues contain unresolved GUID strings instead of Handles. | [Material skill](../../packages/render/features/pbr-materials.md), [Assets Runtime](../../packages/assets-runtime/README.md) |
| spawn-data-unknown-field or invisible/gray entities | Misspelled/stale data field, such as MeshRenderer.material instead of materials. | [Scene contract](../../packages/scene/README.md) |
| register MaterialAsset reports shader not registered | Stale shader identifier in pack.json. | [Shader skill](../../packages/shader/features/custom-surface-shaders.md), [Pack](../../packages/pack/README.md) |
| CI fails despite all assertions passing | Unhandled rejection during teardown sets exit 1. | [CI operations](../../scripts/ci/README.md) |
| Fresh worktree alone fails with ENOENT/unresolved package | Submodule initialization or build missing. | [Source setup](../../README.md#get-started), [CI operations](../../scripts/ci/README.md) |
| Texture disappears after warm HMR | vite-plugin-pack DDC loses sourcePath or writes to source tree. | [vite-plugin-pack](../../packages/vite-plugin-pack/README.md) |
| Windows-only failures or CRLF diffs | Missing LF attributes or path-separator handling. | [CI operations](../../scripts/ci/README.md) |
| Upside-down cubemap | Redundant V-flip in skybox.wgsl. | [Render Pipeline skill](../../packages/render/features/standard-pipeline.md), [RHI Debug](../../packages/rhi-debug/features/rhi-frame-debug.md) |
| All CSM shadows fully lit despite valid matrices and running cascades | Negative viewZ compared to positive splitPlanes selects the near cascade; distant projections leave the tile and return 1.0. | [Render contract](../../packages/render/README.md), [RHI Debug](../../packages/rhi-debug/features/rhi-frame-debug.md) |
| Meshes do not cast shadows although castShadow is enabled | Hand-authored materials omit ShadowCaster and never enter the shadow depth pass. | [Material skill](../../packages/render/features/pbr-materials.md), [Render contract](../../packages/render/README.md) |
| Standard material black during cold startup or without IBL | Asynchronous Skylight cubemap is the only ambient source. | [Material skill](../../packages/render/features/pbr-materials.md), [Render contract](../../packages/render/README.md) |
| Multi-mesh glTF nodes bind every mesh's materials | Bridge fails to filter by meshIndex. | [Import contract](../../packages/import/README.md), [Assets skill](../../packages/pack/features/pack-pipeline.md) |
| One mesh missing while the rest of the frame renders; onError `rhi-descriptor-invalid` names a missing `@location(N)` | The material's vertex stage reads an attribute the mesh layout lacks; the renderer skips that draw instead of creating an invalid pipeline. Author the attribute (MeshBuilder completes normal/uv/tangent for triangle lists) or use a material that does not read it. | `packages/render/src/vertex-input-guard.ts` |
| pbr-skin pipeline fails with missing binding/vertex slot 5 | Skin shader reuses standard PBR layout; JOINTS_0/WEIGHTS_0 are not uploaded. | [Skinning contract](../../packages/geometry/src/skinning/README.md), [Shader skill](../../packages/shader/features/custom-surface-shaders.md) |
| Browser skin black but Dawn passes; VBO 768 instead of 1152 bytes | Break in parser, bridge, mesh-loader, render-data, pipeline context, or extraction. | [Skinning contract](../../packages/geometry/src/skinning/README.md), [RHI Debug](../../packages/rhi-debug/features/rhi-frame-debug.md) |
| hello-skin dev Fox black with asset-not-imported while smoke passes | Missing build/submodule or sibling using the port. | [Assets skill](../../packages/pack/features/pack-pipeline.md), [Source setup](../../README.md#get-started) |
| Skin remains in bind pose while clip/world matrices advance | Palette allocator/dynamic-offset/extract wiring, MAX_JOINTS overflow, or async instantiation before SkinAsset registration. Skin.joints.length=0 and JointCountMismatchError identify the latter; SceneAsset.skinGuids and fail-fast skin-asset-unresolved guard registration order. | [Skinning contract](../../packages/geometry/src/skinning/README.md), [Skin palettes](../../packages/render/README.md#skin-palettes) |
| Distorted/flipped FBX skin animation in historical SDK implementation | Removed binding.cc misread Euler degrees as quaternions and sampled one axis; ufbx bridge.c uses ufbx_evaluate_transform. | [FBX package](../../packages/fbx/README.md) |
| FBX parity snapshot fails | bridge.c drift in axis conversion, material classification, node filtering, or animation extraction. | [FBX package](../../packages/fbx/README.md) |
| FBX WASM ENOENT | Contributor checkout lacks generated pkg payloads. | [FBX package](../../packages/fbx/README.md) |
| FBX WASM initializes in browser but fails in Node | ENVIRONMENT flags or Node version mismatch. | [FBX package](../../packages/fbx/README.md) |
| SkinPaletteOverflowError needs=16384 cap=16320 at first frame | MAX_JOINTS=256 exceeds the pbr-skin group-2 binding-1 capacity. | [Skin palettes](../../packages/render/README.md#skin-palettes) |
| Edge adapter-unavailable and black output | Browser settings disable hardware GL. | [Runtime contract](../../packages/runtime/README.md), [App skill](../../packages/app/features/app-runtime.md) |
| Startup/release reports only WebGPU, adapter-unavailable, or object Object | Flattened diagnostics or only one backend channel observed; insufficient to declare the machine unsupported. | [Runtime contract](../../packages/runtime/README.md), [DevKit startup diagnostics](../../packages/devkit/README.md#startup-diagnostics) |
| WebGL2 fallback validation panic: storage/uniform mismatch or VIEW_FORMATS | Missing capability gates in variant keys, graph viewFormats, or texture reinterpretation. | [Render WASM](../../packages/render-wasm/README.md), [RHI Debug](../../packages/rhi-debug/features/rhi-frame-debug.md) |
| WebKit reports mesh SSBO ceiling 0 B and black scene | Downlevel defaults report maxStorageBufferBindingSize=0, incorrectly consumed as a real ceiling. | [Render WASM](../../packages/render-wasm/README.md), [Render Kernel](../../packages/render-kernel/README.md) |
| WebKit black/GPU loss after submit without onError | wgpu error-sink failures never reach JS. | [Render WASM](../../packages/render-wasm/README.md), [Runtime contract](../../packages/runtime/README.md) |
| WebKit probe panics Surface does not exist while hello-triangle works | Probe main returns after a finite loop without retaining Renderer; GC finalizes the WASM Surface. | [Render WASM](../../packages/render-wasm/README.md), [Runtime contract](../../packages/runtime/README.md) |
| CI job, cache or skip behavior differs from old troubleshooting notes | Workflow layout has changed; verify the failing commit before applying historical advice | [CI operating guide](../../scripts/ci/README.md) |
| GPU buffer/texture/cubemap counts grow throughout long sessions | Missing symmetric release in store eviction, instance buffers, transient resize, or handle-keyed WeakMaps. | [Performance skill](../forgeax-engine-performance/SKILL.md#numeric-allocation-ownership), [Render WASM](../../packages/render-wasm/README.md) |

Open the owning contract or skill; verify the hypothesis against the current
failing frame or process. Package contracts remain the design authority.

For a PR SDK seed timeout, separate checkout fetch time from assembly and consumer
work. Keep its exact-head checkout and targeted ancestor fetch: the capability
baseline check needs history. Do not fetch unrelated branches/tags or extend
the 30-minute deadline. Replay the real ancestry/source-export and SDK checkout
regressions, then require complete final-head consumer CI.

For `release-source-not-on-main` or `release-source-not-on-stable` after a successful resolve step, follow [shallow release ancestry](../../scripts/ci/README.md). Compare complete branch history before assigning source drift; the release-policy owner must fetch sufficient history and still reject outsiders. Keep the sealed Candidate bytes and all publication guards.

For green MCP checks with a black Scene or fatal Play screenshot, follow the
[consumer acceptance gate](../../scripts/ci/README.md).
Inspect the real screenshots, visible native fatal details and console errors;
old completed-frame counters and an empty `pageerror` array are insufficient.
Preserve the failing frame through RHI Debug. For local Vite cold-start delay,
check and prepare the packaged shader inputs after the last package build before
retrying the original browser deadline.

For a minimum-limit WebGPU PBR `pbr-view-bgl` binding mismatch, retain the first
native validation message before its invalid-bundle/submit cascades. Compare the
selected cooked program context with the actual View topology; storage buffers
do not imply the extended sampled-texture budget. Re-cook obsolete publications
through the Shader compiler owner, then verify the same browser and pixels.

For a required Runtime Pack plugin stuck in dependency retention, compare the same
publication through native HTTP and the actual MCP iframe bridge. Preserve the
first blocked stage and cancellation cause. Inspect resource sizes, MIME-independent
wire compression and chunk counts before changing startup deadlines. A fast native
read is an isolation control, not an MCP or GPU acceptance pass.
For incompressible resources, verify the broker's 192 KiB window and the shared
document/Worker/Node decoder: stride comes from the first actual chunk, with at
most four reads in flight. Preserve full byte comparisons and response/cache
bounds; rerun the nested consumer under the maintained runner CPU affinity.
When raw artifact-cache misses repeat already installed material reads, inspect
the existing material artifact owner before adding another cache or shrinking
the publication. Capture may borrow its bytes by the frozen artifact digest,
but must still verify the complete publication and reject altered bytes.

For an embedded Runtime Pack failure mentioning CacheStorage or ServiceWorker,
read the structured game-operation error and inspect the native frontend's
borrowed PackProgramHost capability. Preserve the sandbox and the executing
Engine namespace identities. Reuse the real template interaction/recovery probe;
frames and a healthy startup barrier do not prove the operation succeeded.

For an MCP renderer crash during Runtime Pack module import, preserve CDP crash
evidence and native browser stderr. Check `runtime-import.mjs` before attributing
heap growth to assets: remote compilation leaves the adapter's captured
native importer unmodified. Local UI generation must use ordinary button events
with native input validation; opaque documents have no form-navigation permission.

For a first Host timeout with a restoring-project header, inspect the recorded
`nativeViewConnected` value. Test native transport connection within 60 seconds;
project restoration shares the first Editor's 180-second frame deadline. Measure
the two owners separately, each with its own header label.
For a ready-project DOM fixture that expires while attaching the browser
observer, initialize the iframe and polling first. Keep the fixture's original
project-state deadlines and the complete cold MCP App journey.
For `MCP document failed` with a transport request timeout after native View
connection, inspect document compilation separately from project restoration.
The presentation owns pending compilation; short document queries poll its
completed resource reference. Preserve RPC/source-read deadlines, bounded tasks,
replacement cancellation, terminal source failures and the complete native Scene,
Play/Stop and Backend recovery journey. See the [MCP consumer gate](../../scripts/ci/README.md).

For a View project left in `starting`, read the failed document reply in
`artifacts/view-integration/mcp-app/result.json` before changing the startup
budget. A closed Vite source connection warrants one fresh-socket GET within
the existing read slot and deadline. Exercise both the bundler transport tests
and the native game-3d browser journey.
Use the replacement Engine target and recovered scene frames to qualify a
backend restart. View can reopen on the same service URL.

For a direct-light attachment timeout after cold renderer creation, retain the
complete file's existing lighting comparison before the attachment contract.
The comparison admits cold preparation through its original budget; the separate
attachment capture keeps its fresh World, completed-frame count, assertions and
15-second bound. Preserve the failed timing and require the complete Browser
owner plus final-head CI; a local phase trace alone is diagnostic.

For a coverage tail with completed slow children and unfinished owners, keep
completed receipts distinct from explicit reservations. Balance retained maxima
after all admitted replay windows fit; do not optimize them away using an older
fast cohort. Keep complete four-way waves, broad halves and source isolation;
numeric modulo-rank spread is not an additional workload constraint. Verify all
retained windows locally before pushing, with the original job deadlines,
concurrency, coverage ownership and thresholds unchanged.
For Dawn placement headroom failures after adding files, check their measured
entries before changing sharding. Admit complete ordinary-child costs, including
skipped-file overhead, through the [placement ledger](../../scripts/ci/README.md).
Retain existing forecasts, snapshots, lanes and deadlines.
Run 42388664877 is a complete ordinary cohort with an interrupted Direct Light
owner. Retain its full forecast and all older replays when updating file costs;
rerun every changed ordinary lane.
Run 42394605381 supplies another complete ordinary cohort with 22 completed
native owners. Preserve it separately from all sixteen earlier scenarios; its
interrupted GPU Timing and six unstarted owners retain their admitted forecasts.
Move complete native owners into existing headroom, replay all seventeen windows
and rerun all four affected lanes. Do not add a runtime solver or copy a generated
ordinary file assignment into source; the existing sequencer owns whole-file
placement with the same retained maxima, first-wave spread and deadlines.

For procedural Content coverage timeouts, compare actual V8 execution as well as
ordinary Node timing. Share ordered statistics only where source channels are
identical; retain complete byte hashes, original dimensions/mips and hook bounds.
Content unit Focus uses package-only preparation; runtime consumers retain their
full preparation. Do not accept fewer arithmetic operations when the instrumented
owner gets slower.

For a Browser serial tail above the execution target, compare its complete
business owner with headroom in an already prepared consumer. Runtime Pack
browser acceptance shares View shard zero after its original BASE checks and
verified POINT restoration. Keep every case and original environment/deadline,
include View in the Browser aggregate, and require actual source execution
steps before inheriting a historical success under the expanded owner name.
For a Host runtime fault reload failure during disposal, inspect the replacement
App's entry and completed frames before shutdown. Owner publication precedes the
Worker startup. Retain the original ready, terminal-fault and disposal checks.
When Browser shard zero finishes Vitest and then exhausts its job budget, retain
the original MSAA and multiplayer reconnect gates in the required fallback job
after its owned servers stop. Retain shard zero's planning headroom. Qualify the
new owner from both completed execution steps before inheriting its result.
Matching core/lightweight/fixed-smoke group receipts can price dispatch without
changing group membership. Retain complete child overhead, exclusive admission,
unknown-group/full-profile forecasts and all original samples. Do not add
processes or treat a placement replay as actual browser qualification.

For a Dawn step timeout, compare each complete native owner and ordinary child
with its lane forecast. A final owner starting near the step deadline indicates
placement exhaustion; refresh the completed-child receipts before rerunning.
Run `44113035424` completed 372 ordinary files and 22 native owners before VFX
depth began with only 87 seconds remaining. Admit those complete receipts,
retire the measured SSR file's provisional reserve, and reserve the complete VFX
journey before ordinary backfill. Keep the interrupted owner unmeasured, all
older observations and original bounds, and qualify all four changed lanes.
If retained serial work exceeds four windows together, placement alone cannot
qualify it. Follow [bounded ordinary forks](../../scripts/ci/README.md):
verify resource admission and the actual resolved project pool, retain raw serial
costs and full native owners, then qualify all four PR lanes and full nightly.
Retain complete startup/import/cleanup overhead across ordinary files, including
skipped files, and every older independent snapshot. Derive file shares only from
complete ordinary processes and conserve their elapsed time. An interrupted
multi-phase owner keeps its full forecast even when an early phase passed; add
no partial timing sample. Reserve its complete journey before ordinary backfill
and balance complete owners across the existing lanes.
If a new complete-child forecast exceeds all four windows, retain it as
infeasible and prioritize every feasible historical window before minimizing its
overload. An impossible cohort must not trade away earlier headroom or suppress
their bounded first-wave search. Keep partial PR depth receipts separate from
full-owner forecasts. Only final-head native execution can qualify that candidate;
passing historical placement is insufficient.
When Alpha Hash completes alone but loses a Worker inside an ordinary child,
keep its dedicated serial fork and two-slot admission. Preserve the five
forward/deferred cases, their temporal frames and replay assertions. Use complete
historical file cost for placement and retain failed child logs separately.
Require local red/green placement replay and relevant final-candidate `ci:focus`
checks before publication. Required Linux native owners execute in final-head PR CI.

If Screen Probe Support stalls at first submit, recover the complete
`pnpm ci:focus --kind dawn --select screen-probe-support` group with the
CI carrier. On Linux, run `pnpm ci:graphics setup` and pass its bundle path
through `FORGEAX_CI_GRAPHICS_ROOT`. Compare `before-finish`, `before-submit`,
`submitted` and `world-readback` using a fresh shader cache. Keep all controls
and their original deadlines.

If World Card Bounds or World Bounds Index reaches its case deadline in
ordinary Dawn, run `pnpm ci:focus --kind dawn --select world-card-bounds`
for the complete GPU group. Compare the `[world-bounds-index]` phase markers
for strict traversal, retained move and the canonical-guard mutant. The
strict traversal case owns the disabled candidate and the stale-index
mutation. The separate guard mutant case still compares the real
composition rejection with the mutated World query. Keep the dedicated
serial group, the original case deadlines and four final-head Linux lanes.

If a Standard nonreceiver stalls in its first native GPU completion, retain the
actual failing tape and inspect its declared shadow reception before changing
budgets. The direct draw may project that source fact into the declared fragment
specialization; mixed or unknown batches keep the conservative default. Verify
receiver/nonreceiver lookup separation, unchanged pixels and positive dynamic
shadow controls, then run the complete Browser owner with its original frames
and deadlines.

For missing built-in programs in roster Browser tests, inspect the Vite source
publication and runtime compiler error. Keep exact test selection, frame and
pixel assertions and the original deadlines.

For Linux CI setup failures or disk exhaustion after native crashes, use the
shared Node/pnpm environment owner before adding workflow-specific exports.
Preserve existing `BASH_ENV` fragments when installing Dawn preloads; verify the
next runner Bash step and descendant core limits on Linux. Source-test guards
that import workspace packages must follow the root locked install. The shared
setup regression checks every workflow for cold Node test imports; follow
[core validation and crash output](../../scripts/ci/README.md).

For LOD performance reproduction, use the Focus performance owner, which shares
CI's CPU-affinity wrapper and default 10-GiB Node heap ceiling. A local default
2-GiB heap abort is preparation failure, not a measured performance regression.
Preserve explicit caller options and the complete paired measurement protocol.

For artifact Create/Finalize `ECONNRESET`, distinguish completed blob bytes from
an accepted artifact receipt. Use the common upload owner: required transfers
have three staggered same-name attempts, acceleration inputs retain two, and
canonical overwrite avoids retry-specific duplicates. Preserve exhausted upload
failures and the actual successful attempt; no receipt means no qualified input.
If the action reports a stalled blob and the process remains alive, use the
upload wrapper's post-failure exit guard. It retires a failed action with open
sockets before the next same-name retry. Active uploads retain their normal
transport policy.
For a download deadline, use the common artifact downloader. Check that an
abandoned request receives an abort and the file writer closes before the next
attempt. Test metadata, sequential bodies and ranges with a cancellation that
stays pending, then validate the replacement artifact digest.
For a Vite smoke startup stall, use the common HTTP readiness probe. Verify
recovery from a warming response and the existing startup deadline when a
probe ignores cancellation.
For a native material DDC test that stalls after a hot read, time the
assertion separately from the real importer and native Cook. Compare complete
typed array products with Node strict equality and retain the producer call
counts, source invalidation and test deadline.
Do not rerun successful tests for an external transport failure. See
[core validation and transport recovery](../../scripts/ci/README.md).

For authored-shadow process timeouts after all cases pass, inspect completed
fresh-device replay counts as well as test-hook duration. The explicit daily core
replay policy retains every native/reference picture and pixel assertion, defers
only reviewed duplicate replays, and admits new states. Full/Nightly retains the
complete replay roster. Validate both profiles on the actual GPU path; do not
widen the process bound or treat scheduling receipts as completed replays.

For canonical-kit cache recovery cost, use the existing package selector through
root package mode in a prepared workspace. Preserve actual cache-hit evidence,
missing/corrupted-byte recovery and metadata identity. Engine/full modes must
reject partial selection. Use the bounded process owner so timeout and cleanup
are observable.

When Browser's serial Mesh/FXAA tail dominates an overloaded shard, move the
complete owner to measured headroom in an existing prepared browser consumer.
Mesh and WebGPU FXAA now share the shorter fallback worker and its existing
FXAA server; install Vulkan there and retain explicit channel selection.
Keep its environment, pixel commands, failure evidence and owned-server cleanup,
and include the consumer in the required Browser aggregate. Refresh only complete
successful child observations, include amortized startup, and preserve older
larger forecasts across heterogeneous samples. Qualify all changed placements
fresh; an estimate or failed parent run cannot establish execution success.

For Smoke/Bevy setup duplication, use the four existing Smoke workers for the
complete canonical and package-derived inventories. Drain canonical tails before
Bevy's serial native phase. Existing app producers build the retained Bevy apps and
transfer shader deltas plus package-declared `smokeArtifacts.packGuids` through
the strict Pack closure. After verified restore and shader expansion, use
`bevy:smokes -- --prepared-inputs`; missing inputs fail before native admission.
Pack roots from the app package and canonical roster are additive. Include
authored materials loaded by the shared scene, not only textures loaded directly
by its smoke script. Clearcoat retains its derived material GUID as well as HDR.
An app with authored Shader programs must pass its complete built publication
to the renderer; an engine-only manifest does not publish those programs.
Parallax consumes that existing app publication without another engine build.
Composite preview owners declare `smokeArtifacts.preview: true` and enable the
Vite build manifest. Transfer all emitted chunks, CSS and assets named by that
manifest, including dynamic imports, and retain the generated hidden descriptor
in all three app-shard uploads. Skybox keeps both native and WebGL2 acceptance
without a second build. Use the shared owned-server helper so startup failures,
occupied ports and browser-launch errors cannot leave a detached preview behind.
Run the existing CI execution/lifecycle regression early in primary after input
restoration. Recovery fixtures must include Bevy in the merged Smoke source
scope; preserve exact membership and fail-fast coverage of that execution graph.
For app-shard build timeouts, inspect producer callback costs and discarded
outputs. Core `--consumer-inputs` builds retain the real app/Shader graph and
Pack hooks while externalizing unused Engine runtime JS from transfer-only
bundles. Preview, project-CLI and program/Worker facade hosts keep full builds;
preserve Engine metadata resolution for producer identity. Full/Nightly does not
opt in. Keep output mode and producer bytes in cache identity, compare actual
Shader publications, and retain per-app timing/RSS in the existing shard report.
Core app builds retain 192/240 (80%): only 48 reviewed Bevy boilerplate
bundles defer, with no custom WGSL, Pack carrier, assets or prebuild. Their
complete native smokes remain required; new apps and full/Nightly build by
default. Match producer, source recovery and aggregation profiles.
Local Bevy commands still build by default. Preserve their separate
duration policies and sixty completed frames. All three protected Bevy names
remain lightweight standard-pool projections of the actual four-worker result.
Do not remove required names, create another heavy matrix or infer success from a
renamed job. Verify exact membership, inherited CPU/preload policies and combined
runtime on the supplied runner class before fresh final-head qualification.
Update the shared repair consumer inventory when execution moves: keep the real
worker reusable and make result-only projections always observe its current
matrix. Preserve the checkout, provenance and step guards of every real consumer.
Keep explicit execution deadlines on every actual daily CI/SDK/compatibility
job, including cheap result projections and final cleanup. The early shared
deadline contract prevents accidental six-hour defaults. Diagnose queueing and
unresponsive cancellation separately; a timeout is a containment boundary, not
evidence of runner recovery.

For large artifact transfer latency, use the shared bounded range owner rather
than duplicating download clients in workflows. Require advertised ranges,
strong immutable identity, exact per-range boundaries and the complete original
SHA-256. Keep storage requests free of the GitHub API bearer token. Unsupported
ranges fall back only after every partial writer retires; corrupt identity or
bytes fail. Preserve the existing retry/idle bounds and qualify the real large
archive on the runner class. The daily/final timing report distinguishes physical
execution from inherited successful consumers.

Node policy Focus and CPU ratio Focus validate package build receipts through
`--packages-only`; do not cook unused Engine Shader/asset publications for those
CPU owners. Browser, Dawn, Smoke, View, LOD and runtime-unit Focus retain their
full Engine preparation. Run the actual selected owner; never turn a preparation
shortcut into a skipped test or complete-CI claim.

For `RangeError: Invalid string length` in native Shader manifest URI encoding,
use the process-owned `processShaderManifestUrl` publication in bounded native
smoke children. Keep byte identity and plain/zstd decoding; long-lived owners
use `openShaderManifestPublication` and explicit disposal. Never raise the heap
or weaken the actual frame/pixel owner to accommodate percent-encoded JSON.
For a native Blob manifest returning 404 behind a local Pack fetch shim, use
`createDistAssetFetch` to intercept only the fixture origin and preserve native
transports. For ENOSPC during delta expansion, keep the merged catalog sealed
and atomic, and let prepared Bevy execution expand only its selected group.
Keep the frame/pixel gates and the complete four-group roster unchanged.
Prepared Bevy consumers must use restored app-shard projections, or the source
builder's `--retain-artifact-only` layout; raw producer deltas are not runtime
manifests. Review the compatibility surface diff after these harness changes and
update only reviewed inputs after real owning execution. Run the surface checker
locally before the repair push. The same gate belongs in the shared core
producer before downstream jobs fan out, so an unreviewed harness change
cannot start the native/browser fleet before failing in primary.
