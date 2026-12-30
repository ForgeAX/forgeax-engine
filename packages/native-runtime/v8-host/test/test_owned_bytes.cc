// Exercise the actual Rust asset readers, generated sync binding and async host completion.
#include "v8_host.h"

#include <v8-external-memory-accounter.h>

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <string>

namespace {
namespace fs = std::filesystem;
constexpr int64_t kBytes = 1024 * 1024;

int64_t Pressure(v8::Isolate* isolate) {
  v8::Isolate::Scope scope(isolate);
  // HeapStatistics::external_memory() alone misses the extra manual charge.
  return v8::ExternalMemoryAccounter::GetTotalAmountOfExternalAllocatedMemoryForTesting(isolate);
}

bool Check(forgeax::v8host::V8Host& host) {
  auto run = [&](const char* js) {
    std::string error;
    if (host.RunClassicScript(js, "test_owned_bytes.js", &error)) return true;
    std::fprintf(stderr, "script failed: %s\n", error.c_str());
    return false;
  };
  auto* isolate = host.isolate();
  auto collect = [&] {
    v8::Isolate::Scope scope(isolate);
    isolate->LowMemoryNotification();  // Explicit GC only in this lifetime test.
  };
  collect();
  const int64_t start = Pressure(isolate);
  if (!run(R"(
    const n = globalThis.__forgeaxNative;
    if (n.ioReadAsset('empty.bin').length) throw Error('empty file');
    globalThis.first = n.ioReadAsset('asset.bin');
    globalThis.alias = first.subarray(7);
  )")) return false;
  const int64_t sync = Pressure(isolate) - start;
  if (!run(R"(
    n.ioReadAssetCandidatesAsync(['missing.bin', 'asset.bin'], false, 0, -1)
      .then(result => { globalThis.second = result.bytes; });
  )")) return false;
  host.RunUntilIdle();
  if (!run(R"(
    if (first.byteLength !== 1048576 || second.byteLength !== first.byteLength ||
        alias[0] !== 42 || second[7] !== 42) throw Error('bad payload');
    globalThis.first = null;
  )")) return false;
  collect();
  const int64_t both = Pressure(isolate) - start;
  if (!run("globalThis.second = null; if (alias[0] !== 42) throw Error('lost owner');")) return false;
  collect();
  const int64_t alias = Pressure(isolate) - start;
  if (!run("globalThis.alias = null;")) return false;
  collect();
  const int64_t released = Pressure(isolate) - start;
  std::fprintf(stderr, "external bytes (sync, both, alias, released): %lld %lld %lld %lld\n",
               static_cast<long long>(sync), static_cast<long long>(both),
               static_cast<long long>(alias), static_cast<long long>(released));
  return sync == kBytes && both == 2 * kBytes && alias == kBytes && released == 0;
}
}  // namespace

int main() {
  using namespace forgeax::v8host;
  const auto root = fs::temp_directory_path() /
      ("forgeax-owned-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
  if (!fs::create_directory(root)) return 1;
  if (!std::ofstream(root / "empty.bin", std::ios::binary) ||
      !(std::ofstream(root / "asset.bin", std::ios::binary) << std::string(kBytes, '*'))) return 1;
  if (!InitializeV8Process(false)) return 1;
  HostConfig config;
  config.asset_root = root.string();
  config.max_workers = 0;
  std::string error;
  auto host = V8Host::Create(config, &error);
  if (!host) std::fprintf(stderr, "host creation failed: %s\n", error.c_str());
  const bool passed = host && Check(*host);
  host.reset();
  ShutdownV8Process();
  fs::remove_all(root);
  return passed ? 0 : 1;
}
