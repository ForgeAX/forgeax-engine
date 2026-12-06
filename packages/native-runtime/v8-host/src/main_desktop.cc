// Desktop CLI entry point for ForgeAX Layer 2 V8 Host.
// Usage:
//   forgeax-v8-host <entry.mjs> [--asset-root <dir>] [--data-root <dir>]
//                   [--jitless] [--inspect[=<port>]] [--max-workers <N>]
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
               "  --asset-root <dir>   Mount read-only Layer 1 VFS asset directory\n"
               "  --data-root <dir>    Mount writable Layer 1 atomic data directory\n"
               "  --jitless            Run V8 in --jitless mode (simulates iOS W^X)\n"
               "  --inspect[=<port>]   Initialize V8 Inspector session (default port 9229)\n"
               "  --max-workers <N>    Cap concurrent Multi-Isolate Workers (default 4)\n"
               "  --present-mode <m>   Swapchain present mode: fifo (default), immediate, mailbox\n",
               argv0);
}

}  // namespace

int main(int argc, char** argv) {
  if (argc < 2) {
    PrintUsage(argv[0]);
    return 2;
  }

  std::string entry_path;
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
      const char* mode = argv[++i];
#ifdef _WIN32
      _putenv_s("FORGEAX_PRESENT_MODE", mode);
#else
      setenv("FORGEAX_PRESENT_MODE", mode, 1);
#endif
    } else if (arg.rfind("--present-mode=", 0) == 0) {
      std::string mode = arg.substr(15);
#ifdef _WIN32
      _putenv_s("FORGEAX_PRESENT_MODE", mode.c_str());
#else
      setenv("FORGEAX_PRESENT_MODE", mode.c_str(), 1);
#endif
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

  std::error_code ec;
  std::filesystem::path abs_entry = std::filesystem::weakly_canonical(entry_path, ec);
  if (!ec && std::filesystem::is_regular_file(abs_entry, ec)) {
    entry_path = abs_entry.generic_string();
    config.base_dir = abs_entry.parent_path().generic_string();
  } else if (!config.asset_root.empty()) {
    config.base_dir = config.asset_root;
  }

  std::string create_error;
  auto host = forgeax::v8host::V8Host::Create(config, &create_error);
  if (!host) {
    std::fprintf(stderr, "[forgeax-v8-host] Initialization failed: %s\n", create_error.c_str());
    forgeax::v8host::ShutdownV8Process();
    return 1;
  }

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
