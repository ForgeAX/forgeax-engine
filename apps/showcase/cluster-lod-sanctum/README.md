# Ancient Canyon Sanctum (`@forgeax/app-showcase-cluster-lod-sanctum`)

Full-screen monumental geometry showcase demonstrating **GPU-Driven Cluster LOD v2** 2D batched DAG cut selection, tiered dynamic capacity buffers, and **Compact Deferred Visibility Buffer** shading across two reproducible scene tiers:

- **Default Fast CI Tier (`standard`, `6.59M` Virtual Triangles)**: `139` sculpted stone and relic-bronze instances (`6,587,968` virtual source triangles, `9`-level DAGs `L0..L8`, ~16s offline bake).
- **Flagship Monumental Tier (`--tier=100m` / `?tier=100m`, `114.71M` Virtual Triangles)**: `636` rigid + uniform-positive-scale instances (`136` guardian statues, `148` 32-flute columns, `116` canyon cliff massifs, `88` flagstone terraces, `64` coffered ribbed arches, `84` wind-eroded rock spires = **`114,711,712`** virtual source triangles across `10–11`-level DAGs `L0..L10`).

## Highlights

- **6 Watertight Closed 2-Manifold Archetypes (`0` Open Boundary Edges)**:
  - Standard tier (`30.3 MiB` total `.clod`): `38.6k – 55.9k` source triangles per archetype (`285,908` unique triangles, `4,470` unique clusters, `L0..L8`).
  - Flagship `100m` tier (`107.3 MiB` total `.clod`): `159.2k – 209.3k` source triangles per archetype (`1,070,116` unique triangles, `16,594` unique clusters, `L0..L10`).
- **4 Procedural 512×512 PBR Materials**:
  - `canyon-sandstone`, `temple-limestone`, `volcanic-basalt`, and `weathered-bronze`, each synthesized deterministically with seamless sRGB albedo, tangent-space normal maps, and glTF metallic-roughness maps.
- **Unified GPU Pipeline (Cluster LOD v2 + Visibility Buffer)**:
  - Compact Deferred GBuffer (`renderPath: 'deferred'`, `gbufferFormat: 'default'`)
  - Visibility Buffer 64-bit primitive-ID rasterization + compute material binning & shading (`visibilityBuffer: true`)
  - GPU-Driven Cluster LOD v2 2D batched compute selection (`cs_cluster_lod_init` -> `cs_cluster_lod_decide` × `L` -> `cs_cluster_lod_emit` -> `cs_cluster_lod_finish`) with power-of-2 capacity tiers (`Small <= 8k`, `Medium <= 32k`, `Large <= 128k`, `Full` tris) and `targetPixelsPerEdge = 1.5`
  - Raking directional canyon sunlight with cascaded shadows, physical atmosphere & skylight, golden aerial height fog, ACES filmic tonemapping, and bloom.

## Running & Capturing

```bash
# 1. Bake default fast CI tier .clod binaries (automatically invoked via predev / prebuild if missing)
pnpm --filter @forgeax/app-showcase-cluster-lod-sanctum bake:sanctum

# 2. Launch interactive browser dev server (append ?tier=100m for 636-instance layout)
pnpm --filter @forgeax/app-showcase-cluster-lod-sanctum dev

# 3. Build production bundle & run Chromium WebGPU browser smoke
pnpm --filter @forgeax/app-showcase-cluster-lod-sanctum build
node scripts/ci/local-gpu-lease.mjs --timeout-ms 600000 -- pnpm --filter @forgeax/app-showcase-cluster-lod-sanctum smoke:browser

# 4. Bake & run 1920x1080 real-GPU Cluster LOD v2 steady-state benchmark + annotated captures
#    Standard 6.59M tier -> /tmp/cluster-lod-sanctum-evidence/
#    Flagship 114.71M tier -> /tmp/cluster-lod-sanctum-100m-v2-evidence/
pnpm --filter @forgeax/app-showcase-cluster-lod-sanctum bake:sanctum:100m
node scripts/ci/local-gpu-lease.mjs --timeout-ms 600000 -- pnpm --filter @forgeax/app-showcase-cluster-lod-sanctum capture:sanctum:100m
```

## Interactive Controls & 9 Viewport Visualization Modes

| Key / Control | Action |
| :--- | :--- |
| `1` | **Lit PBR** — Full deferred lighting, shadows, physical sky, golden canyon fog, ACES filmic tonemap, and bloom |
| `2` | **Cluster LOD · Clusters** — Per-cluster deterministic hash palette across the live GPU DAG cut |
| `3` | **Cluster LOD · Groups** — Atomic simplification group partitions with locked crack-free boundaries |
| `4` | **Cluster LOD · Hierarchy Levels** — Continuous DAG depth progression (`L0` near blue/cyan -> `L8/L10` far amber/red) |
| `5` | **Cluster LOD · Screen Error** — Projected screen-space simplification error heatmap relative to `targetPixelsPerEdge` |
| `6` | **Cluster LOD · 2×2 Overview** — Simultaneous 2×2 split inspection of Clusters, Groups, Hierarchy Levels, and Screen Error |
| `7` | **Visibility Buffer · Triangles** — Per-triangle primitive IDs decoded from the 64-bit Visibility Buffer |
| `8` | **Visibility Buffer · Material Bins** — Compute-binned shading classification across active material shading bins |
| `9` | **Visibility Buffer · 2×2 Overview** — Simultaneous 2×2 split inspection of Triangles, Draw Rows, Material Bins, and Linear Depth |
| `0` | Toggle **Visibility Buffer** (`ON`) vs **Hardware GBuffer Raster** (`OFF`) |
| `C` / `F1–F4` | Cycle 4 camera viewpoints (`grand-vista`, `monolith-closeup`, `colonnade-sweep`, `canyon-overlook`) |
| `Space` | Pause / resume slow cinematic camera dolly |
| `H` / `?hideUi=1` | Hide / show all HUD chrome for clean full-screen captures |
| `WASD` + `QE` + `Shift` + Drag | Free-fly camera movement and pointer-drag look |
| **Edge Threshold Slider** | Live `targetPixelsPerEdge` adjustment (`0.5` – `4.0` px) |

## Measured 1920×1080 Cluster LOD v2 Real-GPU Metrics (Apple M4 Pro · Metal 3)

| Metric (`1920×1080`, `targetPixelsPerEdge = 1.5`, No-Readback Steady State) | Standard Tier (`6.59M`) | Flagship `100m` Tier (`114.71M`) |
| :--- | ---: | ---: |
| **Admitted / Total Instances (`0` rejected, `0` fallbacks)** | `139 / 139` | `636 / 636` |
| **Virtual Source Triangles** | `6,587,968` | `114,711,712` |
| **Submitted Triangles (DAG Cut Reduction)** | `2,415,132` (`-63.34%`) | `13,744,608` (`-88.02%`) |
| **Selected / Candidate Clusters** | `19,138 / 102,999` (`L0..L6`) | `109,535 / 1,774,504` (`L0..L10`) |
| **2D Batches & Capacity Tiers (`S / M / L / Full`)** | `14` (`37 / 44 / 0 / 58`) | `21` (`248 / 209 / 119 / 58`) |
| **Active Dynamic GPU Buffers (vs Un-Tiered V1)** | `53.18 MiB` (vs `~176.02 MiB`) | `415.53 MiB` (vs `~3,063.61 MiB`, `-86.44%`) |
| **`cluster-lod-select` Compute Dispatches (vs V1)** | `168` (vs `~1,668`, `9.9×` fewer) | `285` (vs `~8,876`, `31.1×` fewer) |
| **GPU `cluster-lod-select` Pass Time** | `2.499 ms` | `4.708 ms` |
| **GPU `visibility-raster` Pass Time** | `1.892 ms` | `9.318 ms` |
| **GPU `visibility-binning` Pass Time** | `3.260 ms` | `2.646 ms` |
| **GPU `visibility-shade` Pass Time** | `1.817 ms` | `1.937 ms` |
| **Whole-Frame GPU Active Union (`p50`)** | `13.310 ms` (`13.435 ms`) | `22.125 ms` (`22.020 ms`) |
| **Host+GPU Steady-State Frame Interval / FPS** | `13.647 ms` (**`73.3 FPS`**) | `22.976 ms` (**`43.5 FPS`**) |
| **Geometric Foreground Coverage / Fallback Magenta** | `98.70%` / `0 px` | `99.11%` / `0 px` |
