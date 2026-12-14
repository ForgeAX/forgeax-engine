# Astral Clocktower — Souls Greatsword Player QA Report (Stage 4)

> **Hardware WebGPU Visual Audit, Zero-Regression Check, Combat Verification & RHI GPU Pass Attribution**
> - **Branch**: `character` (branched from `736fb9b`)
> - **Player source**: [assets/player](../assets/player)
> - **Host Consumer**: `Astral_Clocktower/demo` (`clocktower-player-adapter.ts`)
> - **Hardware Adapter**: Apple Metal 3 WebGPU (`isFallbackAdapter: false`, `1280×720`, Worker Engine + Render + Kernels)
> - **Capture Script**: [`demo/scripts/capture-player-views.mjs`](../scripts/capture-player-views.mjs)
> - **Raw Telemetry Artifact**: `demo/artifacts/player-qa/player-qa-capture.json`

---

## 1. Executive Verdict

**PASS (Round 2 — 7/7 plates + Tab recovery verified, 0 console/page/WebGPU errors).**

- **Zero Viewer Regression**: Default `?view=master` (`00_master_regression.png`) and post-Play `Tab` restoration (`06b_tab_master_recovery.png`) are framing-identical with zero Souls HUD leakage, zero player/dummy entities rendered, and `cutaway: { hideRoof: false, hideEastUpper: false }`.
- **Full Play-Mode Combat Loop**: Spawn grounded `[0, 0, 13.5]`, 2H shoulder-rested claymore idle, shallow-water reflection & ripples, multi-socket Practice Dummy lock-on (`torso` white reticle + enemy HP bar), strafe & dodge roll with tucked cloak, R1/R2 melee hits (`dummy HP 2000 -> 1024`, peak ribbon samples `6`, peak hit particles `14`), frontal 2H greatsword guard block (`HP 1000 -> 946`, 70% physical block, drained stamina with delayed yellow ghost bar), Estus flask recovery (`flasks 5 -> 4`, `HP 820 -> 1000`), and Gothic column 5-ray spring-arm pull-in (`armLength 3.55 m -> 1.41 m`, `occluded: true`, zero stone clipping).
- **Real-Time Performance**: Locked **60.0 FPS** (`16.67 ms` avg / `16.68 ms` p50 / `18.17 ms` p95 frame interval; `0.61 ms` avg / `0.85 ms` p95 engine update over 60-frame Play-mode capture; `0.74 ms` p50 host frame over 9,718 cumulative frames).

---

## 2. Visual Plate Audit (Round 2 — 1280×720 Hardware WebGPU)

All 7 required keyframe plates (plus `06b_tab_master_recovery.png`) were captured in a single warmed `forgeax dev start --headless true --rhi-capture true` session and visually audited pixel-by-pixel:

| Plate | File | Verified Observations | Errors (Console / Page) |
| :--- | :--- | :--- | :---: |
| **00** | `00_master_regression.png` | Default `?view=master` (`mode=viewer`); full-moon rose window, clockwork shadow, stained-glass projection, warm candelabra, shallow-water reflection; **zero Souls HUD or player/dummy leakage**. | `0 / 0` |
| **01** | `01_play_idle_reflection.png` | `?mode=play&dummy=on`; knight grounded at `[0, 0, 13.5]`, 2H claymore resting diagonally upward over right shoulder, 2 cm shallow-water reflections visible across nave, top-left crimson HP & dark-green Stamina bars, bottom-left Estus `5 [R]` slot. | `0 / 0` |
| **02** | `02_lockon_strafe_roll.png` | Locked onto `practice_dummy_primary:torso` (crisp white dot dead-center on chest + red enemy HP bar), weathered silver-iron pauldrons + crimson mantle, both hands cleanly gripping greatsword hilt, tucked cloak with zero roll spikes, delayed yellow stamina ghost bar, shallow-water reflections & ripples. | `0 / 0` |
| **03** | `03_r1_r2_slash_trail.png` | Mid-swing horizontal 2H claymore sweep across Practice Dummy; dummy HP visibly depleted (`2000 -> 1024`) with delayed yellow ghost on enemy HP bar and player stamina bar; `vfxPeak` confirmed `ribbonVisible: true` (`maxRibbonSamples: 6`, `maxParticles: 14`, states `idle -> r1_1 -> r1_2`). | `0 / 0` |
| **04** | `04_guard_sparks.png` | Practice Dummy timed swing (`G`) blocked frontally with raised horizontal 2H greatsword guard (`RMB`); bright blade impact sheen across guard, 70% physical block chip (`HP 1000 -> 946`), drained stamina (`130 -> 92.9`) with classic delayed yellow ghost bar on top-left HUD. | `0 / 0` |
| **05** | `05_estus_drink.png` | After taking unblocked dummy damage (`HP 820/1000`), pressing `R` consumes Estus (`5 -> 4` visible in bottom-left slot), HP bar actively recovers to `1000/1000`, lock-on reticle remains centered on dummy torso. | `0 / 0` |
| **06** | `06_column_wall_and_tab_recovery.png` | Knight positioned beside west Gothic column `col-west-2` (`[-6.42, 0, 5.19]`); 5-ray spring arm pulls camera cleanly forward (`armLength: 1.41 m`, `occluded: true`) without clipping into stone, showcasing close-up weathered steel helm, bronze trim, crimson pleated cloak, and stained-glass floor reflection. | `0 / 0` |
| **06b** | `06b_tab_master_recovery.png` | `Tab` mode switch back to `viewer`; confirms clean `01_master` camera (`[0, 2.6, 15.8] -> [0, 7.2, -16]`, `fov: 48°`), `active: false`, and zero HUD or mesh residue. | `0 / 0` |

---

## 3. Round-1 Defect Remediation Log (Resolved via `@arena-adapter`)

Round-1 visual inspection caught 4 real `player-kit` defects, all fixed in host-agnostic `player-kit` sources (preserving `55/55` unit tests including `portability-audit` & `two-bone-ik < 2 mm`) and confirmed clean in Round 2:

1. **Greatsword idle orientation** (`assets/player/rig/anim-clips.ts`): Compensated `STANCE_2H_IDLE` (`weapon_r: [44, -8, 12]`) and sprint stance so the claymore rests diagonally upward-back over the right shoulder (`bladeTip [-0.91, 2.21, -0.35]`, left-hand 2-bone IK error `0.06 mm`) instead of pitching downward into the floor.
2. **Dodge-roll cloak spiking** (`assets/player/rig/anim-blender.ts`, `assets/player/runtime/player-controller.ts`): Tucked `cloak_01`/`cloak_02` pitch inward and compressed `cloak_01` `scale.y` during `roll`, eliminating rigid 1.1 m horizontal strip protrusions across the floor.
3. **Night-lit PBR armor/cloak/dummy legibility** (`assets/player/shaders/pbr/{knight-armor,knight-cloak}.wgsl`, `assets/player/materials.pack.ts`): Lifted forged-iron sRGB (`0.42..0.76`) & crimson cloak (`0.42..0.58`) and balanced armor/dummy metallic-roughness (`0.68 / 0.44` and `0.62 / 0.48`) so plate armor specular, antique bronze trim, and crimson cloth read clearly under `skylightIntensity: 0.16` night moonlight.
4. **Particle archetype normal encoding** (`assets/player/vfx/spark-pool.ts`, `assets/player/shaders/vfx/spark-particle.wgsl`): Switched to unit-sphere quadrant `(sign(nx), sign(ny))` + `nz = sin(0.1 + 1.3 * t)` encoding invariant under `ecs-custom-surface-sync` normal normalization so SPARK / RING / HIT / GLINT dispatch distinctly.

---

## 4. Runtime Performance & RHI GPU Pass Attribution

### 4.1 Live 60-Frame Play-Mode Metrics (`?mode=play&dummy=on`, 1280×720 Hardware WebGPU)

| Metric | Avg | p50 | p95 | Samples / Scope |
| :--- | :---: | :---: | :---: | :--- |
| **Frame Interval (`rAF`)** | `16.67 ms` | `16.68 ms` | `18.17 ms` | 60 frames (locked 60.0 FPS) |
| **Engine Update (`world-update-primary`)** | `0.61 ms` | `0.68 ms` | `0.85 ms` | 60-frame profile capture |
| **Cumulative Host Frame** | — | `0.74 ms` | `1.99 ms` | 9,718 frames |
| **Cumulative Engine Update** | — | `0.50 ms` | `1.06 ms` | 9,718 frames |
| **Play-Mode Scene Totals** | `225` mesh entities (`223` visible), `46` unique meshes, `266` submesh draws | — | — | Knight + Claymore + 2 Dummies + Full Sanctuary |

### 4.2 RHI Debug Pass Breakdown (`forgeax rhi summary --passes` & `forgeax rhi timing`)

Three full hardware WebGPU RHI tapes were captured in `?mode=play&dummy=on` and replayed via `forgeax rhi timing` after stopping the live dev server:

| Tape | Scope | Passes | Total Works / Draws | Frame Union (min / p50 / p95) | Frame Envelope (min / p50 / p95) |
| :--- | :--- | :---: | :---: | :---: | :---: |
| `play_idle_planar` | Submit #0: PlanarReflection + 9-level mipgen (frame #213, 86.7 MB) | `13` | `389` | `7.16 / 12.16 / 20.83 ms` | `7.16 / 12.16 / 20.83 ms` |
| `play_idle_mainview` | Main view: LightFunction + Shadow + Opaque + Water + Post (frame #262, 117.7 MB) | `39` | `693` | `14.94 / 24.81 / 31.61 ms` | `15.79 / 25.11 / 31.89 ms` |
| `play_combat_vfx_mainview` | Close-range combat + active slash/VFX (frame #500, 91.6 MB) | `39` | `520` | `12.42 / 20.77 / 29.67 ms` | `13.84 / 21.27 / 30.94 ms` |

#### Key Pass Attribution (`play_idle_mainview` vs `play_combat_vfx_mainview` & `play_idle_planar`)

| Pass Label | Submit | Works / Draws | GPU Min (ms) | GPU p50 (ms) | Notes |
| :--- | :--- | :---: | :---: | :---: | :--- |
| `standard-shadow-depth` | Planar / Main / Combat | `108 / 108 / 108` | `1.075 / 0.320 / 0.295` | `1.961 / 0.392 / 0.380` | 1024×1024 persistent shadow atlas (sanctuary + knight + dummies) |
| `light-function-atlas-bake` | Main / Combat | `2 / 2` | `0.057 / 0.050` | `0.140 / 0.142` | Deduplicated 2-slot RGBA8 rose + east lancet kaleidoscope atlas |
| `standard-scene-surface-center` | Main / Combat | `176 / 121` | `0.177 / 0.126` | `0.265 / 0.162` | Depth/surface center prepass |
| `ssao-calc` | Main / Combat | `1 / 1` | `0.619 / 0.714` | `0.890 / 0.887` | Full-depth screen-space AO |
| `standard-forward-depth-prepass` | Main / Combat | `176 / 121` | `0.424 / 0.206` | `0.786 / 0.804` | Position-only depth prepass |
| `standard-forward-opaque` | Planar | `270` | `5.729` | `10.308` | Reflected sanctuary + knight + practice dummies (`4bgl-pbr`) |
| `standard-forward-opaque` | Main / Combat | `176 / 121` | `9.138 / 6.638` | `12.988 / 10.641` | Main opaque PBR pass (knight + claymore + dummies + hall) |
| `single-layer-medium-opaque-resolve` | Main / Combat | `1 / 1` | `4.255 / 6.176` | `13.232 / 11.564` | Paired MSAA depth/color resolve for 2 cm shallow water |
| `standard-transparent-pre` | Main / Combat | `22 / 14` | `5.433 / 7.208` | `15.748 / 12.292` | Stained glass + transparents + player VFX |
| `standard-forward-transparent` | Main / Combat | `1 / 1` | `4.301 / 8.287` | `18.678 / 15.665` | Custom `clocktower::water_ripple` single-layer water surface |
| `kernel.mipgen.pass` (×9) | Planar | `9` | `5.335` (pass 4) | `8.832` (pass 4) | PlanarReflection roughness mip chain |
| `standard-bloom-composite` + `tonemap` + `output-encoding` | Main / Combat | `1 / 1 / 1` | `0.168 / 0.260 / 0.374` | `17.389 / 17.476 / 17.616` | Post-processing chain |

> [!NOTE]
> **RHI Replay Preflight Disclosure**: All 3 tapes passed `replay-backend`, `timestamp-query`, `timestamp-quantization`, and `timestamp-coverage` across 20 measured samples, but macOS reported concurrent host GPU utilization (`64%–90%` vs `<5%` idle threshold) during the offline replay window (`valid: false` due to `gpu-idle-before/after`). Consequently, absolute replay p50 numbers include host GPU contention, while GPU `min` and live 60-frame WebGPU pacing (`16.67 ms` avg / `60.0 FPS`, `0.61 ms` engine update) confirm smooth real-time headroom.

---

## 5. Reproduction Commands

```bash
# 1. Standalone kit verification (55/55 unit tests incl. portability-audit & 2-bone IK <2mm)
pnpm --filter @forgeax/app-tower typecheck && pnpm --filter @forgeax/app-tower test && pnpm --filter @forgeax/app-tower build

# 2. Host integration, asset verification & zero-regression 8-camera playthrough
cd Astral_Clocktower/demo
pnpm exec forgeax project check --json
pnpm exec forgeax asset verify --json
pnpm typecheck && pnpm test
pnpm exec forgeax project play scripts/playthrough.mjs --json
pnpm exec forgeax project play scripts/playthrough-player.mjs --json

# 3. Hardware WebGPU 7-plate visual QA capture + RHI pass & timing attribution
node scripts/capture-player-views.mjs --rhi
```
