// Desktop CLI entry point for ForgeAX Layer 2 V8 Host.
// Usage:
//   forgeax-v8-host <entry.mjs> [--asset-root <dir>] [--data-root <dir>]
//                   [--jitless] [--inspect[=<port>]] [--max-workers <N>]
#include "desktop_http.h"
#include "forgeax_native.h"
#include "v8_host.h"

#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <string>

namespace {

forgeax::v8host::V8Host* g_active_host = nullptr;

void OnSignal(int /*sig*/) {
  if (g_active_host) {
    g_active_host->RequestStop();
  }
}

void PrintUsage(const char* argv0) {
  std::fprintf(stderr,
               "Usage: %s <entry.mjs> [options]\n"
               "Options:\n"
               "  --asset-root <dir>         Mount read-only Layer 1 VFS asset directory\n"
               "  --data-root <dir>          Mount writable Layer 1 atomic data directory\n"
               "  --jitless                  Run V8 in --jitless mode (simulates iOS W^X)\n"
               "  --inspect[=<port>]         Initialize V8 Inspector session (default port 9229)\n"
               "  --max-workers <N>          Cap concurrent Multi-Isolate Workers (default 4)\n"
               "  --present-mode <m>         Swapchain present mode: fifo (default), immediate, mailbox\n"
               "  --pipeline-cache-dir <dir> Directory for persisted GPU pipeline caches\n"
               "  --spirv-pack-path <file>   Path to build-time AOT .spvpack shader library\n"
               "  --wgsl-harvest-dir <dir>   Development directory for harvested scene WGSL\n"
               "  --ui-cpu-fallback          Rasterize UI on CPU instead of GPU path\n"
               "  --trace-pump-ms <ms>       Log event-loop pumps slower than this threshold\n",
               argv0);
}

std::string EscapeJsonString(const std::string& input) {
  std::string out;
  out.reserve(input.size() + 8);
  for (unsigned char c : input) {
    if (c == '\\') out += "\\\\";
    else if (c == '"') out += "\\\"";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else if (c == '\t') out += "\\t";
    else if (c >= 0x20) out.push_back(static_cast<char>(c));
  }
  return out;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2) {
    PrintUsage(argv[0]);
    return 2;
  }

  std::string entry_path;
  std::string present_mode;
  std::string pipeline_cache_dir;
  std::string spirv_pack_path;
  std::string wgsl_harvest_dir;
  bool ui_cpu_fallback = false;
  forgeax::v8host::HostConfig config;
  config.is_worker = false;
  config.max_workers = 4;

  for (int i = 1; i < argc; ++i) {
    std::string arg = argv[i];
    if (arg == "--help" || arg == "-h") {
      PrintUsage(argv[0]);
      return 0;
    } else if (arg == "--jitless") {
      config.jitless = true;
    } else if (arg == "--ui-cpu-fallback") {
      ui_cpu_fallback = true;
    } else if (arg == "--inspect") {
      config.enable_inspector = true;
    } else if (arg.rfind("--inspect=", 0) == 0) {
      config.enable_inspector = true;
      config.inspector_port = static_cast<uint16_t>(std::atoi(arg.c_str() + 10));
    } else if (arg == "--asset-root" && i + 1 < argc) {
      config.asset_root = argv[++i];
    } else if (arg.rfind("--asset-root=", 0) == 0) {
      config.asset_root = arg.substr(13);
    } else if (arg == "--data-root" && i + 1 < argc) {
      config.data_root = argv[++i];
    } else if (arg.rfind("--data-root=", 0) == 0) {
      config.data_root = arg.substr(12);
    } else if (arg == "--max-workers" && i + 1 < argc) {
      int n = std::atoi(argv[++i]);
      if (n > 0) config.max_workers = static_cast<uint32_t>(n);
    } else if (arg.rfind("--max-workers=", 0) == 0) {
      int n = std::atoi(arg.c_str() + 14);
      if (n > 0) config.max_workers = static_cast<uint32_t>(n);
    } else if (arg == "--present-mode" && i + 1 < argc) {
      present_mode = argv[++i];
    } else if (arg.rfind("--present-mode=", 0) == 0) {
      present_mode = arg.substr(15);
    } else if (arg == "--pipeline-cache-dir" && i + 1 < argc) {
      pipeline_cache_dir = argv[++i];
    } else if (arg.rfind("--pipeline-cache-dir=", 0) == 0) {
      pipeline_cache_dir = arg.substr(21);
    } else if (arg == "--spirv-pack-path" && i + 1 < argc) {
      spirv_pack_path = argv[++i];
    } else if (arg.rfind("--spirv-pack-path=", 0) == 0) {
      spirv_pack_path = arg.substr(18);
    } else if (arg == "--wgsl-harvest-dir" && i + 1 < argc) {
      wgsl_harvest_dir = argv[++i];
    } else if (arg.rfind("--wgsl-harvest-dir=", 0) == 0) {
      wgsl_harvest_dir = arg.substr(19);
    } else if (arg == "--trace-pump-ms" && i + 1 < argc) {
      config.pump_trace_threshold_ms = std::atof(argv[++i]);
    } else if (arg.rfind("--trace-pump-ms=", 0) == 0) {
      config.pump_trace_threshold_ms = std::atof(arg.c_str() + 16);
    } else if (arg == "--") {
      for (int j = i + 1; j < argc; ++j) {
        config.args.emplace_back(argv[j]);
      }
      break;
    } else if (!arg.empty() && arg[0] != '-') {
      if (entry_path.empty()) {
        entry_path = arg;
      } else {
        config.args.push_back(arg);
      }
    } else {
      if (!entry_path.empty()) {
        config.args.push_back(arg);
      } else {
        std::fprintf(stderr, "[forgeax-v8-host] Unknown option: %s\n", arg.c_str());
        PrintUsage(argv[0]);
        return 2;
      }
    }
  }

  if (entry_path.empty()) {
    std::fprintf(stderr, "[forgeax-v8-host] Missing entry module path.\n");
    PrintUsage(argv[0]);
    return 2;
  }

  // Development flags reach the runtime as one explicit configuration, not as environment.
  if (!present_mode.empty() || !pipeline_cache_dir.empty() || !spirv_pack_path.empty() ||
      !wgsl_harvest_dir.empty() || ui_cpu_fallback) {
    std::string runtime_config = "{";
    bool first = true;
    auto append_sep = [&]() {
      if (!first) runtime_config += ",";
      first = false;
    };
    if (!present_mode.empty()) {
      for (char c : present_mode) {
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-' || c == '_')) {
          std::fprintf(stderr, "[forgeax-v8-host] Invalid --present-mode: %s\n", present_mode.c_str());
          return 2;
        }
      }
      append_sep();
      runtime_config += "\"presentMode\":\"" + present_mode + "\"";
    }
    if (!pipeline_cache_dir.empty()) {
      append_sep();
      runtime_config += "\"pipelineCacheDir\":\"" + EscapeJsonString(pipeline_cache_dir) + "\"";
    }
    if (!spirv_pack_path.empty()) {
      append_sep();
      runtime_config += "\"spirvPackPath\":\"" + EscapeJsonString(spirv_pack_path) + "\"";
    }
    if (!wgsl_harvest_dir.empty()) {
      append_sep();
      runtime_config += "\"wgslHarvestDir\":\"" + EscapeJsonString(wgsl_harvest_dir) + "\"";
    }
    if (ui_cpu_fallback) {
      append_sep();
      runtime_config += "\"uiCpuFallback\":true";
    }
    runtime_config += "}";
    const ForgeaxByteSlice config_slice = {
        reinterpret_cast<const uint8_t*>(runtime_config.data()), runtime_config.size()};
    if (forgeax_runtime_configure(config_slice) != 0) {
      const ForgeaxByteSlice message = forgeax_native_last_error();
      std::fprintf(stderr, "[forgeax-v8-host] %.*s\n", static_cast<int>(message.len),
                   reinterpret_cast<const char*>(message.ptr));
      return 2;
    }
  }

  std::error_code ec;
  std::filesystem::path abs_entry = std::filesystem::weakly_canonical(entry_path, ec);
  if (!ec && std::filesystem::is_regular_file(abs_entry, ec)) {
    entry_path = abs_entry.generic_string();
    config.base_dir = abs_entry.parent_path().generic_string();
  } else if (!config.asset_root.empty()) {
    config.base_dir = config.asset_root;
  }

  std::shared_ptr<forgeax::v8host::V8Host::HostPostGate> active_post_gate;
  forgeax::v8host::AttachDesktopHttpBridge(&config, [&active_post_gate]() {
    return active_post_gate;
  });

  std::string create_error;
  auto host = forgeax::v8host::V8Host::Create(config, &create_error);
  if (!host) {
    std::fprintf(stderr, "[forgeax-v8-host] Initialization failed: %s\n", create_error.c_str());
    forgeax::v8host::ShutdownV8Process();
    return 1;
  }
  active_post_gate = host->post_gate();

  g_active_host = host.get();
  std::signal(SIGINT, OnSignal);
  std::signal(SIGTERM, OnSignal);

  std::string run_error;
  bool ok = host->RunModuleFile(entry_path, &run_error);
  if (!ok) {
    std::fprintf(stderr, "[forgeax-v8-host] Execution failed: %s\n", run_error.c_str());
  } else {
    host->RunUntilIdle();
  }

  const uint64_t rejections = host->unhandled_rejection_count();
  g_active_host = nullptr;
  host.reset();
  forgeax::v8host::ShutdownV8Process();

  if (!ok || rejections > 0) {
    return 1;
  }
  return 0;
}
