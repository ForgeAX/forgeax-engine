# Self-Hosted / Custom V8 13.6 Monolith Build Recipe

ForgeAX Layer 2 (`v8-host`) consumes any V8 static library (`libwee8.a` or `libv8_monolith.a`) described by `v8-sdk-manifest.json`.

## Default Community Prebuilt vs Self-Hosted Build

| Source | Status | Features |
| :--- | :--- | :--- |
| **`puerts/backend-v8`** (`V8_13.6.233.17__260903`) | Default prebuilt cache (`~/.cache/forgeax/runtimes/`) | 5 platforms + OHOS, `use_custom_libcxx=false`, `pointer_compression=false`, Inspector enabled, `webassembly=false`, `i18n=false`, `maglev=false` |
| **Self-hosted / Forked `puerts/backend-v8`** | Escape hatch via `-DFORGEAX_V8_SDK_DIR=<dir>` / `--v8-sdk <dir>` | Enables `v8_enable_maglev=true` on Desktop/Android, optional `webassembly=true` or `i18n=true` during migration, zero Layer 1 Rust / Layer 3 JS changes |

## 6-Point ABI Admission Contract

1. **V8 Version**: Active LTS aligned (`13.6.x` matching Node 24).
2. **Five Targets**: `darwin-arm64`, `darwin-x64`, `android-arm64`, `ios-arm64`, `win32-x64` (+ `linux-x64`).
3. **Android**: NDK r27+, `use_custom_libcxx = false` (`libc++_shared.so`), 16 KB page alignment (`-Wl,-z,max-page-size=16384`).
4. **Windows**: Explicit CRT match (`/MD` or `/MT`, matched with `-DFORGEAX_WIN_STATIC_CRT=OFF|ON`).
5. **Pointer Compression & Macros**: `v8_enable_pointer_compression = false` (or declared in `v8-sdk-manifest.json` `defines`).
6. **iOS**: Static archive `.a`, `--jitless` runtime compatible, Debug builds retain `v8_inspector`.

## Building & Generating `v8-sdk-manifest.json`

Use the GN arg templates in [`gn-args/`](gn-args/) inside a V8 checkout (`gn gen out/<target> --args="..." && ninja -C out/<target> v8_monolith`), stage headers under `include/` and libraries under `lib/<target>/libv8_monolith.a`, then run:

```bash
node packages/native-runtime/v8-host/v8-sdk-build/generate-v8-manifest.mjs \
  --sdk-dir /path/to/custom-v8-sdk \
  --source forgeax-self-hosted \
  --maglev
```

Then configure Layer 2 without changing any code:

```bash
cmake -S packages/native-runtime/v8-host -B packages/native-runtime/v8-host/build \
  -DFORGEAX_V8_SDK_DIR=/path/to/custom-v8-sdk
```
