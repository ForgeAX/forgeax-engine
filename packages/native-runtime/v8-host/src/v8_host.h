// ForgeAX Layer 2 minimal V8 Host runtime (Multi-Isolate-Safe).
// Owns ONLY:
//  1. v8::Platform / v8::Isolate / v8::Context lifecycle, microtasks, timers, console, crypto.
//  2. Generated Layer 1 C-ABI bindings (`globalThis.__forgeaxNative`) with ABI_HASH verification.
//  3. Native ESM module loading (filesystem + Layer 1 VFS).
//  4. Lossless `v8::ValueSerializer` / `v8::ValueDeserializer` + bounded Multi-Isolate Worker pool.
//  5. Mobile/Desktop lifecycle, VSync wakeup, and in-process NativeBridge dispatch hooks.
#ifndef FORGEAX_V8_HOST_H
#define FORGEAX_V8_HOST_H

#include <v8.h>

#include "v8_profiler_bridge.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <queue>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace forgeax::v8host {

class EsmLoader;
class InspectorSession;
class WorkerPool;

// Process-wide V8 platform initialization (safe to call once per process).
// If `jitless` is true (mandatory on iOS App Store, optional on desktop), passes `--jitless`.
bool InitializeV8Process(bool jitless = false);
void ShutdownV8Process();
v8::Platform* GetV8Platform();

// NativeBridge result resolved asynchronously from OS (Android Kotlin / iOS Swift / Host).
struct BridgeCallResult {
  bool ok = false;
  std::string value_json;
  std::string error_code;
  std::string error_message;
};

// Optional OS-provided NativeBridge transport hooks (injected by Android JNI / iOS ObjC++ / Desktop).
struct BridgeCallbacks {
  std::function<bool(const std::string& plugin)> has_plugin;
  std::function<void(uint64_t call_id,
                     const std::string& plugin,
                     const std::string& method,
                     const std::string& payload_json,
                     std::vector<uint8_t> transfer_bytes)>
      invoke;
};

struct HostConfig {
  bool is_worker = false;
  bool jitless = false;
  uint32_t max_workers = 4;
  // Log event-loop pumps slower than this; 0 disables the trace.
  double pump_trace_threshold_ms = 0.0;
  std::string asset_root;
  std::string data_root;
  std::string base_dir;
  bool enable_inspector = false;
  uint16_t inspector_port = 9229;
  std::vector<std::string> args;
  BridgeCallbacks bridge;
};

// Monotonic clock in milliseconds since process V8 host epoch.
double MonotonicNowMs();

// Fill buffer with OS cryptographic random bytes.
bool FillRandomBytes(uint8_t* dst, size_t len);

// Format a V8 exception (message + stack trace) into a human-readable string.
std::string FormatV8Exception(v8::Isolate* isolate,
                              v8::Local<v8::Context> context,
                              const v8::TryCatch& try_catch);

// Cross-Isolate lossless serialized payload supporting Transferable ArrayBuffers,
// SharedArrayBuffers, and (when WebAssembly is enabled) CompiledWasmModules.
struct SerializedPayload {
  std::vector<uint8_t> bytes;
  std::vector<std::shared_ptr<v8::BackingStore>> transferred_buffers;
  std::vector<std::shared_ptr<v8::BackingStore>> shared_buffers;
#ifdef FORGEAX_V8_ENABLE_WEBASSEMBLY
  std::vector<v8::CompiledWasmModule> wasm_modules;
#endif
};

// Serialize a V8 value (with optional Transferable array) into a SerializedPayload.
bool SerializeV8Payload(v8::Isolate* isolate,
                        v8::Local<v8::Context> context,
                        v8::Local<v8::Value> value,
                        v8::Local<v8::Value> transfer_list,
                        SerializedPayload* out);

// Deserialize a SerializedPayload back into a V8 value in the target Isolate.
v8::MaybeLocal<v8::Value> DeserializeV8Payload(v8::Isolate* isolate,
                                               v8::Local<v8::Context> context,
                                               SerializedPayload* payload);

// Serialize a V8 value into lossless binary bytes via v8::ValueSerializer.
bool SerializeV8Value(v8::Isolate* isolate,
                      v8::Local<v8::Context> context,
                      v8::Local<v8::Value> value,
                      std::vector<uint8_t>* out_bytes);

// Deserialize binary bytes back into a V8 value via v8::ValueDeserializer.
v8::MaybeLocal<v8::Value> DeserializeV8Value(v8::Isolate* isolate,
                                             v8::Local<v8::Context> context,
                                             const uint8_t* data,
                                             size_t len);

class V8Host {
 public:
  static std::unique_ptr<V8Host> Create(const HostConfig& config, std::string* out_error = nullptr);
  ~V8Host();

  V8Host(const V8Host&) = delete;
  V8Host& operator=(const V8Host&) = delete;

  v8::Isolate* isolate() const { return isolate_; }
  v8::Local<v8::Context> context() const { return context_.Get(isolate_); }
  const HostConfig& config() const { return config_; }
  bool is_worker() const { return config_.is_worker; }

  EsmLoader* esm_loader() const { return esm_loader_.get(); }
  WorkerPool* worker_pool() const { return worker_pool_.get(); }
  InspectorSession* inspector() const { return inspector_.get(); }

  // Load and evaluate an ES module from local filesystem or Layer 1 VFS.
  // Pumps the event loop until the module's top-level evaluation Promise settles.
  bool RunModuleFile(const std::string& specifier, std::string* out_error = nullptr);

  // Compile and run inline ES module or classic script source (used by blob Workers & tests).
  bool RunModuleSource(const std::string& source_code,
                       const std::string& resource_name,
                       std::string* out_error = nullptr);
  bool RunClassicScript(const std::string& source_code,
                        const std::string& resource_name,
                        std::string* out_error = nullptr);

  // Thread-safe task posting onto this Isolate's owning thread.
  void PostTask(std::function<void(V8Host&)> task);

  // Lock-free VSync wakeup (called from Android Choreographer / iOS CADisplayLink UI thread).
  void NotifyVsync(int64_t frame_time_nanos);

  // Thread-safe OS memory warning hook: triggers V8 critical memory pressure GC on the JS thread.
  void NotifyMemoryPressureCritical();

  // Thread-safe NativeBridge resolution & OS -> JS event delivery.
  void ResolveBridgeCall(uint64_t call_id, BridgeCallResult result);
  enum class TouchAction { Down, Up, Move, Cancel };
  void EmitTouch(TouchAction phase, int32_t pointer_id, float x, float y, float density);
  void EmitBridgeEvent(const std::string& plugin,
                       const std::string& event_name,
                       const std::string& payload_json);

  // Pump V8 platform tasks, cross-thread queue, due timers, rAF callbacks, and microtasks.
  // If `wait_if_idle` is true, blocks until a posted task, VSync, next timer deadline, or stop.
  void PumpOnce(bool wait_if_idle, int max_wait_ms = 50);

  // Synchronously drain all queued V8 platform foreground tasks without a per-pump budget
  // (used on explicit flush or shutdown teardown).
  void FlushV8PlatformTasks();
  bool HasPendingV8PlatformTasks() const { return has_more_v8_platform_tasks_; }

  // Run the event loop until no active timers, workers, bridge calls, or queued tasks remain,
  // or until RequestStop() is called.
  void RunUntilIdle();

  // Run continuous frame/event loop (for mobile 3-thread hosts) until RequestStop() is called.
  void RunEventLoop();

  void RequestStop();
  bool IsStopping() const { return stop_requested_.load(std::memory_order_acquire); }

  uint64_t unhandled_rejection_count() const { return unhandled_rejections_; }

  // Symmetric external BackingStore memory accounting (anti-Jetsam).
  std::shared_ptr<std::atomic<int64_t>> external_freed_bytes() const { return external_freed_bytes_; }
  void DrainExternalMemoryAdjustments();
  void SetPumpTraceThresholdMs(double threshold_ms);
  std::string GetPumpTraceSummaryJson() const;
  V8ProfilerBridge& profiler_bridge() { return profiler_bridge_; }

  // Internal helpers exposed for V8 static callbacks.
  struct HostPostGate {
    std::mutex mu;
    V8Host* host = nullptr;
  };
  std::shared_ptr<HostPostGate> post_gate() const { return post_gate_; }
  uint64_t RegisterPendingCodecCall(v8::Local<v8::Promise::Resolver> resolver);
  bool TakePendingCodecCall(uint64_t call_id, v8::Local<v8::Promise::Resolver>* out_resolver);

  uint64_t ScheduleTimer(v8::Local<v8::Function> cb,
                         double delay_ms,
                         bool is_interval,
                         std::vector<v8::Local<v8::Value>> extra_args = {});
  void CancelTimer(uint64_t id);
  uint64_t ScheduleAnimationFrame(v8::Local<v8::Function> cb);
  void CancelAnimationFrame(uint64_t id);
  uint64_t RegisterBridgeSubscriber(v8::Local<v8::Function> listener);
  void UnregisterBridgeSubscriber(uint64_t sub_id);
  v8::Local<v8::Promise> InvokeBridgeFromJs(const std::string& plugin,
                                            const std::string& method,
                                            const std::string& payload_json,
                                            std::vector<uint8_t> transfer_bytes);

  static V8Host* FromIsolate(v8::Isolate* isolate);

 private:
  explicit V8Host(HostConfig config);
  bool Initialize(std::string* out_error);
  void InstallAsyncCodecBindings(v8::Local<v8::Context> ctx, v8::Local<v8::Object> native_obj);
  bool InstallCoreGlobals(v8::Local<v8::Context> ctx);
  bool InstallHostObject(v8::Local<v8::Context> ctx);
  bool InstallBootstrapHelpers(v8::Local<v8::Context> ctx);

  struct PumpTraceSample {
    double ext_mem_ms = 0.0;
    double v8_plat_ms = 0.0;
    uint32_t v8_plat_n = 0;
    double xthread_ms = 0.0;
    double xthread_max_ms = 0.0;
    uint32_t xthread_n = 0;
    double vsync_ms = 0.0;
    uint32_t vsync_n = 0;
    double timers_ms = 0.0;
    double timers_cb_ms = 0.0;
    double timers_micro_ms = 0.0;
    uint32_t timers_n = 0;
    double top_timer_ms = 0.0;
    std::string top_timer_desc;
    double micro_ms = 0.0;
    double wait_ms = 0.0;
  };

  struct PumpTraceSummary {
    uint64_t slow_pumps = 0;
    double max_pump_ms = 0.0;
    double max_active_ms = 0.0;
    double sum_ext_mem_ms = 0.0;
    double sum_v8_plat_ms = 0.0;
    double sum_xthread_ms = 0.0;
    double sum_vsync_ms = 0.0;
    double sum_timers_ms = 0.0;
    double sum_micro_ms = 0.0;
    double sum_wait_ms = 0.0;
    double sum_gc_ms = 0.0;
    uint64_t gc_count = 0;
  };

  void DrainCrossThreadTasks(PumpTraceSample* trace = nullptr);
  void FireDueTimers(PumpTraceSample* trace = nullptr);
  std::optional<double> FallbackFrameDeadlineMs() const;
  void FireVsyncCallbacks(PumpTraceSample* trace = nullptr);
  void PerformMicrotaskCheckpointAndCheckRejections();
  bool HasPendingWorkLocked() const;
  bool HasPendingWork();

  static void OnPromiseReject(v8::PromiseRejectMessage message);
  static void OnGcPrologue(v8::Isolate* isolate, v8::GCType type, v8::GCCallbackFlags flags);
  static void OnGcEpilogue(v8::Isolate* isolate, v8::GCType type, v8::GCCallbackFlags flags);

  struct TimerEntry {
    uint64_t id = 0;
    double fire_at_ms = 0.0;
    double interval_ms = 0.0;
    bool is_interval = false;
  };

  struct TimerGreater {
    bool operator()(const TimerEntry& a, const TimerEntry& b) const {
      if (a.fire_at_ms != b.fire_at_ms) return a.fire_at_ms > b.fire_at_ms;
      return a.id > b.id;
    }
  };

  struct PendingRejection {
    v8::Global<v8::Promise> promise;
    std::string message;
  };

  HostConfig config_;
  v8::ArrayBuffer::Allocator* allocator_ = nullptr;
  v8::Isolate* isolate_ = nullptr;
  v8::Global<v8::Context> context_;

  std::unique_ptr<EsmLoader> esm_loader_;
  std::unique_ptr<WorkerPool> worker_pool_;
  std::unique_ptr<InspectorSession> inspector_;

  struct TimerRecord {
    v8::Global<v8::Function> callback;
    std::vector<v8::Global<v8::Value>> args;
  };

  // Timer state (Isolate thread only).
  uint64_t next_timer_id_ = 1;
  std::priority_queue<TimerEntry, std::vector<TimerEntry>, TimerGreater> timer_heap_;
  std::unordered_map<uint64_t, TimerRecord> active_timers_;

  // Animation frame callbacks (Isolate thread only).
  uint64_t next_raf_id_ = 1;
  std::vector<std::pair<uint64_t, v8::Global<v8::Function>>> raf_callbacks_;
  std::unordered_set<uint64_t> cancelled_rafs_;
  double last_raf_fire_ms_ = 0.0;
  std::atomic<bool> has_os_vsync_{false};

  // Symmetric external BackingStore freed-bytes accumulator (thread-safe for GC deleters).
  std::shared_ptr<std::atomic<int64_t>> external_freed_bytes_ =
      std::make_shared<std::atomic<int64_t>>(0);

  // Unhandled promise rejection tracking (Isolate thread only).
  std::vector<PendingRejection> pending_rejections_;
  uint64_t unhandled_rejections_ = 0;

  // NativeBridge promises & event subscribers (Isolate thread only).
  uint64_t next_bridge_call_id_ = 1;
  std::unordered_map<uint64_t, v8::Global<v8::Promise::Resolver>> pending_bridge_calls_;
  uint64_t next_bridge_sub_id_ = 1;
  std::unordered_map<uint64_t, v8::Global<v8::Function>> bridge_subscribers_;

  // Async OS-threadpool codec Promises (Isolate thread only) + shutdown post gate.
  std::shared_ptr<HostPostGate> post_gate_;
  uint64_t next_codec_call_id_ = 1;
  std::unordered_map<uint64_t, v8::Global<v8::Promise::Resolver>> pending_codec_calls_;

  struct PendingTask {
    std::function<void(V8Host&)> fn;
    int64_t coalesced_touch_move_pointer_id = -1;
  };

  void DeliverBridgeEvent(v8::Local<v8::Context> ctx, v8::Local<v8::String> plugin,
                          v8::Local<v8::String> name, v8::Local<v8::Value> payload);
  void PostCoalescedTouchMove(int64_t pointer_id, std::function<void(V8Host&)> task);

  // Cross-thread task queue & lock-free VSync wakeup.
  mutable std::mutex queue_mutex_;
  std::condition_variable queue_cv_;
  std::deque<PendingTask> pending_tasks_;
  std::atomic<bool> vsync_pending_{false};
  std::atomic<int64_t> last_vsync_nanos_{0};
  std::atomic<bool> stop_requested_{false};
  bool has_more_v8_platform_tasks_ = false;

  // Opt-in PumpOnce 6-stage + V8 GC diagnostics (zero overhead when threshold <= 0).
  double pump_trace_threshold_ms_ = 0.0;
  bool gc_callbacks_installed_ = false;
  bool gc_in_progress_ = false;
  double gc_start_ms_ = 0.0;
  double current_pump_gc_ms_ = 0.0;
  uint32_t current_pump_gc_count_ = 0;
  uint32_t current_pump_gc_mask_ = 0;
  PumpTraceSummary pump_trace_summary_{};
  V8ProfilerBridge profiler_bridge_;
};

}  // namespace forgeax::v8host

#endif  // FORGEAX_V8_HOST_H
