# ForgeaX Mobile Lab (`tools/mobile-lab`)

Phase-1 real-device orchestration, shared HTTPS `game-3d` bundle delivery, telemetry collection, resumable batch runner, and matrix reporting across Android and iOS devices.

## Principles & Safety Boundaries

1. **Single USB Lock Authority**: Every `adb` and `xcrun devicectl` command executes strictly inside `~/.local/bin/usb-device-lock run --serial <exact_serial>`. `mobile-lab` never maintains a parallel device-lock registry, always passes `--include-all-apps` to `xcrun devicectl device info apps`, and strictly excludes reserved mainline devices.
2. **12-Cell Primary Matrix + Supplementary iOS Chrome**:
   - Primary 12 cells = `4 target devices x 3 primary hosts` (`browser`, `webview`, `native`).
   - Primary `browser` cell tests **Safari (`com.apple.mobilesafari`)** on iOS via `safaridriver` and **Chrome (`com.android.chrome`)** on Android via CDP + `adb reverse`.
   - Supplementary **iOS Chrome (`com.google.chrome.ios`)** runs via `--hosts ios-chrome` and is stored/rendered separately in `supplementaryCells` so it never substitutes for iOS Safari or blocks Phase-1 acceptance.
3. **External Evidence Root**: All generated bundles, TLS certificates, telemetry logs, screenshots, batch checkpoints, and HTML/JSON outputs live outside the Git repository under `/tmp/forgeax-mobile-phase1/`.
4. **Comparable Cross-Host Web Contract**: Mobile browsers and Tauri 2 WebView consume the exact same sealed `templates/game-3d` build (`/tmp/forgeax-mobile-phase1/builds/game-3d-web/`), HTTP security headers (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: cross-origin`), and TLS contract (`/tmp/forgeax-mobile-phase1/builds/web-contract.json`).
5. **Zero-Cost Opt-In Telemetry**: Diagnostic instrumentation in `scenarios/telemetry-head.html` exits on its first check unless `?mobileLabRun=<runId>` is present in the query string, leaving default game rendering and quality untouched.

## CLI Commands

```bash
# List Phase-1 device slots and probe connected OS / Safari / Chrome / WebView versions
node tools/mobile-lab/cli.mjs devices --probe --json

# Build or verify the sealed game-3d web bundle + SHA-256 manifest
node tools/mobile-lab/cli.mjs build-web --json

# Run a standalone HTTPS + telemetry ingest server for Safari, Chrome, or Tauri WebView
node tools/mobile-lab/cli.mjs serve --port 18443

# Execute primary browser verification (iOS Safari + Android Chrome) across devices in parallel
node tools/mobile-lab/cli.mjs run --batch-id phase1-m1 --hosts browser --perf-repeats 3 --json

# Execute supplementary iOS Chrome check (recorded separately from primary 12-cell matrix)
node tools/mobile-lab/cli.mjs run --batch-id phase1-m1 --devices iphone-13-pro --hosts ios-chrome --json

# Resume an interrupted/preempted batch (skips finished cells, verifies build & serial identity)
node tools/mobile-lab/cli.mjs resume --batch-id phase1-m1 --hosts browser --json

# Query batch cell status or regenerate JSON + filterable HTML matrix
node tools/mobile-lab/cli.mjs status --batch-id phase1-m1 --json
node tools/mobile-lab/cli.mjs report --batch-id phase1-m1 --json

# Compare two batches cell-by-cell
node tools/mobile-lab/cli.mjs compare --base <batchA> --candidate <batchB> --json
```

## Module Layout

- `cli.mjs` -- Command-line entrypoint with `--json` output across all subcommands.
- `devices/pool.mjs` -- `usb-device-lock` integration, excluded-serial guard, and locked Android/iOS (`--include-all-apps`) probing.
- `scenarios/telemetry-head.html` -- Opt-in `?mobileLabRun=` telemetry hook separating completed scene frame intervals, CPU worker timings, GPU submit-to-complete timings, OS screen present (`null` + reason on Web), and JS `requestAnimationFrame` cadence.
- `scenarios/build-game-3d-web.mjs` -- Reproducible `templates/game-3d` bundle builder and SHA-256 manifest sealer.
- `hosts/https-server.mjs` -- Local Root CA + SAN leaf TLS HTTPS server, telemetry ingest (`/__mobile-lab/ingest`), and `web-contract.json` publisher.
- `hosts/chrome-android.mjs` -- Primary Android Chrome runner via `adb reverse` + CDP + real OS `adb shell input` touch gestures across all 5 Phase-1 checkpoints + 3x perf repeats, plus 8-bit/16-bit PNG scene analyzer.
- `hosts/safari-ios.mjs` -- Primary iOS Safari runner via `safaridriver` (`acceptInsecureCerts: true`) + real W3C iOS touch pointer gestures + Retina screenshots across all 5 Phase-1 checkpoints + 3x perf repeats.
- `hosts/chrome-ios.mjs` -- Supplementary iOS Chrome (`com.google.chrome.ios`) locked runner & provisioning/TLS diagnostic recorder.
- `runner/batch-runner.mjs` -- 12-cell (`4 devices x 3 primary hosts`) + supplementary cross-device parallel / per-device serial scheduler with preemption-safe `resume` and drift validation.
- `analysis/report.mjs` -- Machine-queryable JSON and self-contained filterable HTML matrix + SVG frame-interval distribution charts.
