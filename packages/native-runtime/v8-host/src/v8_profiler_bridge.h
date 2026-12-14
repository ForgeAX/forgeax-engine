// ForgeAX Layer 2 V8 Profiler & OS Memory Stats Bridge.
// Provides zero-default-overhead, offline-capable V8 CpuProfiler (.cpuprofile),
// V8 SamplingHeapProfiler (.heapprofile), and V8 + OS physical memory snapshots
// across macOS, iOS (including --jitless), Android, Linux, and Windows.
#ifndef FORGEAX_V8_PROFILER_BRIDGE_H
#define FORGEAX_V8_PROFILER_BRIDGE_H

#include <v8.h>

#include <cstdint>
#include <string>
#include <vector>

namespace v8 {
class CpuProfiler;
}

namespace forgeax::v8host {

class V8ProfilerBridge {
 public:
  V8ProfilerBridge() = default;
  ~V8ProfilerBridge() = default;

  V8ProfilerBridge(const V8ProfilerBridge&) = delete;
  V8ProfilerBridge& operator=(const V8ProfilerBridge&) = delete;

  // Must be called inside an Isolate::Scope + HandleScope prior to isolate->Dispose().
  void Dispose(v8::Isolate* isolate);

  // Starts a V8 CpuProfiler recording with sample timestamps enabled.
  // Returns false if a profile with the same title is already active or cannot start.
  bool StartCpuProfile(v8::Isolate* isolate,
                       const std::string& title,
                       int sampling_interval_us);

  // Stops the named CPU profile (or the most recently started if title is empty)
  // and returns a Chrome DevTools `.cpuprofile` JSON string (empty string if not found).
  std::string StopCpuProfileJson(v8::Isolate* isolate, const std::string& title);

  // Starts V8 SamplingHeapProfiler. Returns false if already active or unsupported.
  bool StartHeapProfile(v8::Isolate* isolate,
                        uint64_t sampling_interval_bytes,
                        int stack_depth,
                        uint32_t flags);

  // Captures the active V8 SamplingHeapProfiler allocation profile as a Chrome DevTools
  // `.heapprofile` JSON string and stops sampling (empty string if not active).
  std::string StopHeapProfileJson(v8::Isolate* isolate);

  // Builds a JS object with V8 Isolate HeapStatistics (all byte counts).
  static v8::Local<v8::Object> BuildHeapStatisticsObject(v8::Isolate* isolate,
                                                         v8::Local<v8::Context> ctx);

  // Builds a JS object combining V8 HeapStatistics + low-overhead OS process memory stats
  // (Apple phys_footprint / os_proc_available_memory, Android/Linux /proc/self/status,
  // Windows WorkingSetSize / PrivateUsage).
  static v8::Local<v8::Object> BuildMemoryStatsObject(v8::Isolate* isolate,
                                                      v8::Local<v8::Context> ctx);

 private:
  v8::CpuProfiler* cpu_profiler_ = nullptr;
  std::vector<std::string> active_cpu_titles_;
  bool heap_profiler_active_ = false;
};

}  // namespace forgeax::v8host

#endif  // FORGEAX_V8_PROFILER_BRIDGE_H
