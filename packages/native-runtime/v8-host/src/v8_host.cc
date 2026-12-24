#include "v8_host.h"

#include "binding_v8_generated.h"
#include "esm_loader.h"
#include "forgeax_native.h"
#include "inspector_stub.h"
#include "offscreen_canvas_bootstrap.generated.h"
#include "worker_pool.h"

#include <libplatform/libplatform.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <sstream>
#include <thread>

#if defined(__APPLE__)
#include <TargetConditionals.h>
#include <sys/sysctl.h>
#include <malloc/malloc.h>
#include <pthread/qos.h>
#include <stdlib.h>
#include <sys/sysctl.h>
#elif defined(__ANDROID__)
#include <android/api-level.h>
#include <android/log.h>
#include <unistd.h>
#include <malloc.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/system_properties.h>
#include <system_error>
#elif defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <timeapi.h>
#include <bcrypt.h>
#include <malloc.h>
#else
#if defined(__GLIBC__)
#include <malloc.h>
#endif
#include <sys/random.h>
#include <sys/utsname.h>
#include <fstream>
#endif

namespace forgeax::v8host {
namespace {

std::unique_ptr<v8::Platform> CreateV8Platform() {
#if defined(__ANDROID__)
  // V8 starts its pool on construction. Workers would otherwise inherit the
  // game thread's urgent display priority. Lower only a short-lived creator:
  // restoring a negative nice value on the game thread can require privileges.
  if (getpriority(PRIO_PROCESS, 0) < 0) {
    std::unique_ptr<v8::Platform> platform;
    std::thread creator;
    try {
      creator = std::thread([&platform] {
        if (setpriority(PRIO_PROCESS, 0, 0) == 0) {
          platform = v8::platform::NewDefaultPlatform();
        }
      });
    } catch (const std::system_error&) {
      return v8::platform::NewDefaultPlatform();
    }
    creator.join();
    if (platform) return platform;
  }
#endif
  return v8::platform::NewDefaultPlatform();
}

std::once_flag g_v8_init_once;
std::unique_ptr<v8::Platform> g_v8_platform;
v8::ArrayBuffer::Allocator* g_array_buffer_allocator = nullptr;
std::atomic<bool> g_v8_initialized{false};
std::atomic<bool> g_v8_disposed{false};
#if defined(_WIN32)
std::atomic<bool> g_win_timer_period_set{false};
#endif
const auto g_process_epoch = std::chrono::steady_clock::now();

std::string ToUtf8(v8::Isolate* isolate, v8::Local<v8::Value> value);

// Returns freed native heap pages (e.g. V8 external ArrayBuffers and bulk texture/mesh
// staging allocations) back to the OS kernel immediately after GC or memory warnings.
void PurgeNativeAllocator() {
#if defined(__APPLE__)
  malloc_zone_pressure_relief(nullptr, 0);
#elif defined(__ANDROID__)
#if defined(M_PURGE_ALL)
  if (mallopt(M_PURGE_ALL, 0) == 0) {
#if defined(M_PURGE)
    (void)mallopt(M_PURGE, 0);
#endif
  }
#elif defined(M_PURGE)
  (void)mallopt(M_PURGE, 0);
#endif
#elif defined(__GLIBC__)
  (void)malloc_trim(0);
#elif defined(_WIN32)
  (void)_heapmin();
#endif
}

void V8_Gc(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (host) host->DrainExternalMemoryAdjustments();
  isolate->LowMemoryNotification();
  if (host) host->DrainExternalMemoryAdjustments();
  PurgeNativeAllocator();
}

void V8_SetPumpTraceThresholdMs(const v8::FunctionCallbackInfo<v8::Value>& args) {
  V8Host* host = V8Host::FromIsolate(args.GetIsolate());
  if (!host) return;
  double threshold = 0.0;
  if (args.Length() >= 1 && args[0]->IsNumber()) {
    threshold = args[0]->NumberValue(args.GetIsolate()->GetCurrentContext()).FromMaybe(0.0);
  }
  host->SetPumpTraceThresholdMs(threshold);
}

void V8_GetPumpTraceSummary(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host) {
    args.GetReturnValue().SetEmptyString();
    return;
  }
  const std::string json = host->GetPumpTraceSummaryJson();
  args.GetReturnValue().Set(
      v8::String::NewFromUtf8(isolate, json.data(), v8::NewStringType::kNormal,
                              static_cast<int>(json.size()))
          .ToLocalChecked());
}

void V8_StartCpuProfile(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host) {
    args.GetReturnValue().Set(false);
    return;
  }
  std::string title = "default";
  if (args.Length() >= 1 && !args[0]->IsNullOrUndefined()) {
    title = ToUtf8(isolate, args[0]);
  }
  int interval_us = 1000;
  if (args.Length() >= 2 && args[1]->IsNumber()) {
    interval_us = static_cast<int>(args[1]->NumberValue(ctx).FromMaybe(1000.0));
  }
  args.GetReturnValue().Set(
      host->profiler_bridge().StartCpuProfile(isolate, title, interval_us));
}

void V8_StopCpuProfile(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host) {
    args.GetReturnValue().SetEmptyString();
    return;
  }
  std::string title = "default";
  if (args.Length() >= 1 && !args[0]->IsNullOrUndefined()) {
    title = ToUtf8(isolate, args[0]);
  }
  const std::string json = host->profiler_bridge().StopCpuProfileJson(isolate, title);
  args.GetReturnValue().Set(
      v8::String::NewFromUtf8(isolate,
                              json.data(),
                              v8::NewStringType::kNormal,
                              static_cast<int>(json.size()))
          .ToLocalChecked());
}

void V8_StartHeapProfile(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host) {
    args.GetReturnValue().Set(false);
    return;
  }
  uint64_t interval_bytes = 32768;
  if (args.Length() >= 1 && args[0]->IsNumber()) {
    const double raw = args[0]->NumberValue(ctx).FromMaybe(32768.0);
    if (std::isfinite(raw) && raw > 0.0) interval_bytes = static_cast<uint64_t>(raw);
  }
  int stack_depth = 32;
  if (args.Length() >= 2 && args[1]->IsNumber()) {
    stack_depth = static_cast<int>(args[1]->NumberValue(ctx).FromMaybe(32.0));
  }
  uint32_t flags = 0;
  if (args.Length() >= 3 && args[2]->IsNumber()) {
    flags = args[2]->Uint32Value(ctx).FromMaybe(0u);
  }
  args.GetReturnValue().Set(
      host->profiler_bridge().StartHeapProfile(isolate, interval_bytes, stack_depth, flags));
}

void V8_StopHeapProfile(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host) {
    args.GetReturnValue().SetEmptyString();
    return;
  }
  const std::string json = host->profiler_bridge().StopHeapProfileJson(isolate);
  args.GetReturnValue().Set(
      v8::String::NewFromUtf8(isolate,
                              json.data(),
                              v8::NewStringType::kNormal,
                              static_cast<int>(json.size()))
          .ToLocalChecked());
}

void V8_GetHeapStatistics(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  if (V8Host* host = V8Host::FromIsolate(isolate)) {
    host->DrainExternalMemoryAdjustments();
  }
  args.GetReturnValue().Set(V8ProfilerBridge::BuildHeapStatisticsObject(isolate, ctx));
}

void V8_GetMemoryStats(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  if (V8Host* host = V8Host::FromIsolate(isolate)) {
    host->DrainExternalMemoryAdjustments();
  }
  args.GetReturnValue().Set(V8ProfilerBridge::BuildMemoryStatsObject(isolate, ctx));
}

// Process-wide bounded OS worker threadpool for stateless native codec tasks
// (Basis, Zstd KTX2, Meshopt, Draco). Runs completely off the V8 Isolate thread
// and works even when V8 Web Workers are disabled (`--max-workers 0` on iOS).
class NativeCodecThreadPool {
 public:
  ~NativeCodecThreadPool() { Shutdown(); }

  void Enqueue(std::function<void()> task) {
    {
      std::lock_guard<std::mutex> lock(mu_);
      if (stopped_) return;
      EnsureStartedLocked();
      tasks_.push_back(std::move(task));
    }
    cv_.notify_one();
  }

  void Shutdown() {
    std::vector<std::thread> to_join;
    {
      std::lock_guard<std::mutex> lock(mu_);
      stopped_ = true;
      tasks_.clear();
      to_join.swap(threads_);
    }
    cv_.notify_all();
    for (auto& t : to_join) {
      if (!t.joinable()) continue;
      if (t.get_id() == std::this_thread::get_id()) {
        t.detach();
      } else {
        t.join();
      }
    }
  }

 private:
  void EnsureStartedLocked() {
    if (!threads_.empty()) return;
    unsigned int hw = std::thread::hardware_concurrency();
    size_t count = hw >= 8 ? 4 : (hw >= 4 ? 3 : 2);
    threads_.reserve(count);
    for (size_t i = 0; i < count; ++i) {
      threads_.emplace_back([this]() { WorkerLoop(); });
    }
  }

  void WorkerLoop() {
    for (;;) {
      std::function<void()> task;
      {
        std::unique_lock<std::mutex> lock(mu_);
        cv_.wait(lock, [this]() { return stopped_ || !tasks_.empty(); });
        if (stopped_) return;
        task = std::move(tasks_.front());
        tasks_.pop_front();
      }
      task();
    }
  }

  std::mutex mu_;
  std::condition_variable cv_;
  std::deque<std::function<void()>> tasks_;
  std::vector<std::thread> threads_;
  bool stopped_ = false;
};

NativeCodecThreadPool& GetCodecThreadPool() {
  static NativeCodecThreadPool pool;
  return pool;
}

NativeCodecThreadPool& GetIoThreadPool() {
  static NativeCodecThreadPool pool;
  return pool;
}

struct ForgeaxVfsReadMeta {
  uint32_t status;
  uint32_t reserved;
  uint64_t total_len;
  uint64_t range_start;
  uint64_t range_end;
};

extern "C" int32_t forgeax_io_read_asset_candidates(const ForgeaxByteSlice* candidates_ptr,
                                                    size_t candidates_len,
                                                    uint8_t has_range,
                                                    int64_t range_start,
                                                    int64_t range_end,
                                                    ForgeaxVfsReadMeta* out_meta,
                                                    ForgeaxOwnedBytes* out_bytes);

struct AsyncCodecOwnedDeleterState {
  void* release_ctx;
  size_t byte_length;
  std::weak_ptr<std::atomic<int64_t>> freed_counter;
};

v8::Local<v8::Uint8Array> WrapAsyncOwnedBytesZeroCopy(v8::Isolate* isolate,
                                                      ForgeaxOwnedBytes owned) {
  V8Host* host = V8Host::FromIsolate(isolate);
  if (host) host->DrainExternalMemoryAdjustments();
  if (!owned.ptr || owned.len == 0) {
    if (owned.release_ctx) forgeax_native_bytes_release(owned.release_ctx);
    auto ab = v8::ArrayBuffer::New(isolate, 0);
    return v8::Uint8Array::New(ab, 0, 0);
  }
  const size_t len = owned.len;
  isolate->AdjustAmountOfExternalAllocatedMemory(static_cast<int64_t>(len));
  std::weak_ptr<std::atomic<int64_t>> counter;
  if (host) counter = host->external_freed_bytes();
  auto* state = new AsyncCodecOwnedDeleterState{owned.release_ctx, len, std::move(counter)};
  std::unique_ptr<v8::BackingStore> backing = v8::ArrayBuffer::NewBackingStore(
      owned.ptr,
      len,
      [](void* /*data*/, size_t /*length*/, void* deleter_data) {
        auto* st = static_cast<AsyncCodecOwnedDeleterState*>(deleter_data);
        if (auto c = st->freed_counter.lock()) {
          c->fetch_add(static_cast<int64_t>(st->byte_length), std::memory_order_relaxed);
        }
        if (st->release_ctx) {
          forgeax_native_bytes_release(st->release_ctx);
        }
        delete st;
      },
      state);
  auto ab = v8::ArrayBuffer::New(isolate, std::move(backing));
  return v8::Uint8Array::New(ab, 0, len);
}

bool CopyJsBytes(v8::Isolate* isolate, v8::Local<v8::Value> val, std::vector<uint8_t>* out) {
  out->clear();
  if (val->IsNullOrUndefined()) return true;
  if (val->IsArrayBufferView()) {
    auto view = val.As<v8::ArrayBufferView>();
    const size_t len = view->ByteLength();
    if (len > 0) {
      out->resize(len);
      const size_t copied = view->CopyContents(out->data(), len);
      out->resize(copied);
    }
    return true;
  }
  if (val->IsArrayBuffer()) {
    auto ab = val.As<v8::ArrayBuffer>();
    const auto* base = static_cast<const uint8_t*>(ab->Data());
    if (base && ab->ByteLength() > 0) {
      out->assign(base, base + ab->ByteLength());
    }
    return true;
  }
  isolate->ThrowException(v8::Exception::TypeError(
      v8::String::NewFromUtf8Literal(isolate, "Expected Uint8Array or ArrayBuffer")));
  return false;
}

std::string ReadNativeLastError(const char* fn_name) {
  ForgeaxByteSlice err = forgeax_native_last_error();
  std::string msg = std::string(fn_name) + ": ";
  if (err.ptr && err.len > 0) {
    msg.append(reinterpret_cast<const char*>(err.ptr), err.len);
  } else {
    msg.append("native codec call failed");
  }
  return msg;
}

void DispatchAsyncCodecWork(
    const v8::FunctionCallbackInfo<v8::Value>& args,
    std::function<int32_t(ForgeaxOwnedBytes*, std::string*)> work) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host) {
    isolate->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8Literal(isolate, "V8Host unavailable")));
    return;
  }
  v8::Local<v8::Promise::Resolver> resolver = v8::Promise::Resolver::New(ctx).ToLocalChecked();
  v8::Local<v8::Promise> promise = resolver->GetPromise();
  const uint64_t call_id = host->RegisterPendingCodecCall(resolver);
  auto gate = host->post_gate();

  GetCodecThreadPool().Enqueue([gate = std::move(gate), call_id, work = std::move(work)]() {
    ForgeaxOwnedBytes out_bytes{nullptr, 0, nullptr};
    std::string err_msg;
    int32_t rc = work(&out_bytes, &err_msg);

    std::lock_guard<std::mutex> lock(gate->mu);
    if (!gate->host) {
      if (out_bytes.release_ctx) forgeax_native_bytes_release(out_bytes.release_ctx);
      return;
    }
    gate->host->PostTask([call_id, rc, out_bytes, err_msg = std::move(err_msg)](V8Host& h) mutable {
      v8::Isolate* iso = h.isolate();
      v8::HandleScope hs(iso);
      v8::Local<v8::Context> c = h.context();
      v8::Context::Scope cs(c);
      v8::Local<v8::Promise::Resolver> res;
      if (!h.TakePendingCodecCall(call_id, &res)) {
        if (out_bytes.release_ctx) forgeax_native_bytes_release(out_bytes.release_ctx);
        return;
      }
      if (rc == 0) {
        v8::Local<v8::Uint8Array> view = WrapAsyncOwnedBytesZeroCopy(iso, out_bytes);
        (void)res->Resolve(c, view);
      } else {
        if (out_bytes.release_ctx) forgeax_native_bytes_release(out_bytes.release_ctx);
        v8::Local<v8::String> msg = v8::String::NewFromUtf8(
            iso, err_msg.data(), v8::NewStringType::kNormal, static_cast<int>(err_msg.size()))
            .ToLocalChecked();
        (void)res->Reject(c, v8::Exception::Error(msg));
      }
    });
  });

  args.GetReturnValue().Set(promise);
}

void V8_CodecTranscodeKtx2Async(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 2) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "codecTranscodeKtx2Async expects (bytes, targetFormat)")));
    return;
  }
  std::vector<uint8_t> bytes;
  if (!CopyJsBytes(isolate, args[0], &bytes)) return;
  std::string target = ToUtf8(isolate, args[1]);
  DispatchAsyncCodecWork(
      args,
      [bytes = std::move(bytes), target = std::move(target)](ForgeaxOwnedBytes* out,
                                                             std::string* err) {
        ForgeaxByteSlice b{bytes.data(), bytes.size()};
        ForgeaxByteSlice t{reinterpret_cast<const uint8_t*>(target.data()), target.size()};
        int32_t rc = forgeax_codec_transcode_ktx2_sync(b, t, out);
        if (rc != 0) *err = ReadNativeLastError("codecTranscodeKtx2Async");
        return rc;
      });
}

void V8_CodecUnpackNativeKtx2Async(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 1) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "codecUnpackNativeKtx2Async expects (bytes)")));
    return;
  }
  std::vector<uint8_t> bytes;
  if (!CopyJsBytes(isolate, args[0], &bytes)) return;
  DispatchAsyncCodecWork(args, [bytes = std::move(bytes)](ForgeaxOwnedBytes* out, std::string* err) {
    ForgeaxByteSlice b{bytes.data(), bytes.size()};
    int32_t rc = forgeax_codec_unpack_native_ktx2_sync(b, out);
    if (rc != 0) *err = ReadNativeLastError("codecUnpackNativeKtx2Async");
    return rc;
  });
}

void V8_CodecZstdDecompressAsync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 1) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "codecZstdDecompressAsync expects (bytes)")));
    return;
  }
  std::vector<uint8_t> bytes;
  if (!CopyJsBytes(isolate, args[0], &bytes)) return;
  DispatchAsyncCodecWork(args, [bytes = std::move(bytes)](ForgeaxOwnedBytes* out, std::string* err) {
    ForgeaxByteSlice b{bytes.data(), bytes.size()};
    int32_t rc = forgeax_codec_zstd_decompress_sync(b, out);
    if (rc != 0) *err = ReadNativeLastError("codecZstdDecompressAsync");
    return rc;
  });
}

void V8_CodecDecodeMeshoptAsync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  if (args.Length() < 4) {
    isolate->ThrowException(v8::Exception::TypeError(v8::String::NewFromUtf8Literal(
        isolate, "codecDecodeMeshoptAsync expects (count, stride, source, mode, filter?)")));
    return;
  }
  uint32_t count = args[0]->Uint32Value(ctx).FromMaybe(0);
  uint32_t stride = args[1]->Uint32Value(ctx).FromMaybe(0);
  std::vector<uint8_t> source;
  if (!CopyJsBytes(isolate, args[2], &source)) return;
  std::string mode = ToUtf8(isolate, args[3]);
  std::string filter = (args.Length() >= 5 && !args[4]->IsNullOrUndefined())
                           ? ToUtf8(isolate, args[4])
                           : std::string("NONE");
  DispatchAsyncCodecWork(
      args,
      [count, stride, source = std::move(source), mode = std::move(mode), filter = std::move(filter)](
          ForgeaxOwnedBytes* out, std::string* err) {
        ForgeaxByteSlice s{source.data(), source.size()};
        ForgeaxByteSlice m{reinterpret_cast<const uint8_t*>(mode.data()), mode.size()};
        ForgeaxByteSlice f{reinterpret_cast<const uint8_t*>(filter.data()), filter.size()};
        int32_t rc = forgeax_codec_decode_meshopt_sync(count, stride, s, m, f, out);
        if (rc != 0) *err = ReadNativeLastError("codecDecodeMeshoptAsync");
        return rc;
      });
}

void V8_CodecDecodeImageRgbaAsync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 1) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "codecDecodeImageRgbaAsync expects (bytes)")));
    return;
  }
  std::vector<uint8_t> bytes;
  if (!CopyJsBytes(isolate, args[0], &bytes)) return;
  DispatchAsyncCodecWork(args, [bytes = std::move(bytes)](ForgeaxOwnedBytes* out, std::string* err) {
    ForgeaxByteSlice b{bytes.data(), bytes.size()};
    int32_t rc = forgeax_codec_decode_image_rgba(b, out);
    if (rc != 0) *err = ReadNativeLastError("codecDecodeImageRgbaAsync");
    return rc;
  });
}

void V8_CodecResizeRgbaSync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  if (args.Length() < 5 || !args[0]->IsArrayBufferView()) {
    isolate->ThrowException(v8::Exception::TypeError(v8::String::NewFromUtf8Literal(
        isolate, "codecResizeRgbaSync expects (rgbaUint8Array, sw, sh, dw, dh)")));
    return;
  }
  const int32_t sw = args[1]->Int32Value(ctx).FromMaybe(0);
  const int32_t sh = args[2]->Int32Value(ctx).FromMaybe(0);
  const int32_t dw = args[3]->Int32Value(ctx).FromMaybe(0);
  const int32_t dh = args[4]->Int32Value(ctx).FromMaybe(0);
  if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) {
    isolate->ThrowException(v8::Exception::RangeError(
        v8::String::NewFromUtf8Literal(isolate, "codecResizeRgbaSync: dimensions must be positive")));
    return;
  }
  const uint64_t src_needed = static_cast<uint64_t>(sw) * static_cast<uint64_t>(sh) * 4ULL;
  const uint64_t dst_needed = static_cast<uint64_t>(dw) * static_cast<uint64_t>(dh) * 4ULL;
  if (dst_needed > 256ULL * 1024ULL * 1024ULL) {
    isolate->ThrowException(v8::Exception::RangeError(
        v8::String::NewFromUtf8Literal(isolate, "codecResizeRgbaSync: target bitmap exceeds 256 MiB")));
    return;
  }
  auto view = args[0].As<v8::ArrayBufferView>();
  if (view->ByteLength() < src_needed) {
    isolate->ThrowException(v8::Exception::RangeError(
        v8::String::NewFromUtf8Literal(isolate, "codecResizeRgbaSync: source buffer shorter than sw*sh*4")));
    return;
  }
  const auto* src = static_cast<const uint8_t*>(view->Buffer()->Data()) + view->ByteOffset();
  auto out_ab = v8::ArrayBuffer::New(isolate, static_cast<size_t>(dst_needed));
  auto* dst = static_cast<uint8_t*>(out_ab->Data());

  if (sw == dw && sh == dh) {
    std::memcpy(dst, src, static_cast<size_t>(dst_needed));
  } else if (sw % dw == 0 && sh % dh == 0) {
    const int32_t rx = sw / dw;
    const int32_t ry = sh / dh;
    const uint32_t area = static_cast<uint32_t>(rx) * static_cast<uint32_t>(ry);
    const uint32_t half_area = area >> 1;
    const size_t src_stride = static_cast<size_t>(sw) * 4;
    for (int32_t y = 0; y < dh; ++y) {
      const size_t sy0 = static_cast<size_t>(y) * static_cast<size_t>(ry);
      uint8_t* dst_row = dst + static_cast<size_t>(y) * static_cast<size_t>(dw) * 4;
      for (int32_t x = 0; x < dw; ++x) {
        const size_t sx0 = static_cast<size_t>(x) * static_cast<size_t>(rx) * 4;
        uint32_t r = 0, g = 0, b = 0, a = 0;
        for (int32_t ky = 0; ky < ry; ++ky) {
          const uint8_t* p = src + (sy0 + static_cast<size_t>(ky)) * src_stride + sx0;
          for (int32_t kx = 0; kx < rx; ++kx, p += 4) {
            r += p[0];
            g += p[1];
            b += p[2];
            a += p[3];
          }
        }
        uint8_t* d = dst_row + static_cast<size_t>(x) * 4;
        d[0] = static_cast<uint8_t>((r + half_area) / area);
        d[1] = static_cast<uint8_t>((g + half_area) / area);
        d[2] = static_cast<uint8_t>((b + half_area) / area);
        d[3] = static_cast<uint8_t>((a + half_area) / area);
      }
    }
  } else {
    const float scale_x = static_cast<float>(sw) / static_cast<float>(dw);
    const float scale_y = static_cast<float>(sh) / static_cast<float>(dh);
    const size_t src_stride = static_cast<size_t>(sw) * 4;
    for (int32_t y = 0; y < dh; ++y) {
      float fy = (static_cast<float>(y) + 0.5f) * scale_y - 0.5f;
      if (fy < 0.0f) fy = 0.0f;
      if (fy > static_cast<float>(sh - 1)) fy = static_cast<float>(sh - 1);
      const int32_t y0 = static_cast<int32_t>(fy);
      const int32_t y1 = (y0 + 1 < sh) ? (y0 + 1) : (sh - 1);
      const float ty = fy - static_cast<float>(y0);
      const uint8_t* row0 = src + static_cast<size_t>(y0) * src_stride;
      const uint8_t* row1 = src + static_cast<size_t>(y1) * src_stride;
      uint8_t* dst_row = dst + static_cast<size_t>(y) * static_cast<size_t>(dw) * 4;
      for (int32_t x = 0; x < dw; ++x) {
        float fx = (static_cast<float>(x) + 0.5f) * scale_x - 0.5f;
        if (fx < 0.0f) fx = 0.0f;
        if (fx > static_cast<float>(sw - 1)) fx = static_cast<float>(sw - 1);
        const int32_t x0 = static_cast<int32_t>(fx);
        const int32_t x1 = (x0 + 1 < sw) ? (x0 + 1) : (sw - 1);
        const float tx = fx - static_cast<float>(x0);
        const float w00 = (1.0f - tx) * (1.0f - ty);
        const float w10 = tx * (1.0f - ty);
        const float w01 = (1.0f - tx) * ty;
        const float w11 = tx * ty;
        const uint8_t* p00 = row0 + static_cast<size_t>(x0) * 4;
        const uint8_t* p10 = row0 + static_cast<size_t>(x1) * 4;
        const uint8_t* p01 = row1 + static_cast<size_t>(x0) * 4;
        const uint8_t* p11 = row1 + static_cast<size_t>(x1) * 4;
        uint8_t* d = dst_row + static_cast<size_t>(x) * 4;
        for (int c = 0; c < 4; ++c) {
          float v = p00[c] * w00 + p10[c] * w10 + p01[c] * w01 + p11[c] * w11 + 0.5f;
          if (v < 0.0f) v = 0.0f;
          if (v > 255.0f) v = 255.0f;
          d[c] = static_cast<uint8_t>(v);
        }
      }
    }
  }
  args.GetReturnValue().Set(v8::Uint8Array::New(out_ab, 0, static_cast<size_t>(dst_needed)));
}

void V8_CodecDecodeDracoAsync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 1) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "codecDecodeDracoAsync expects (bytes, configJson?)")));
    return;
  }
  std::vector<uint8_t> bytes;
  if (!CopyJsBytes(isolate, args[0], &bytes)) return;
  std::string config_json =
      (args.Length() >= 2 && !args[1]->IsNullOrUndefined()) ? ToUtf8(isolate, args[1]) : std::string{};
  DispatchAsyncCodecWork(
      args,
      [bytes = std::move(bytes), config_json = std::move(config_json)](ForgeaxOwnedBytes* out,
                                                                       std::string* err) {
        ForgeaxByteSlice b{bytes.data(), bytes.size()};
        ForgeaxByteSlice cfg{reinterpret_cast<const uint8_t*>(config_json.data()),
                             config_json.size()};
        int32_t rc = forgeax_codec_decode_draco_sync(b, cfg, out);
        if (rc != 0) *err = ReadNativeLastError("codecDecodeDracoAsync");
        return rc;
      });
}

void V8_IoReadAssetCandidatesAsync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  if (args.Length() < 1 || !args[0]->IsArray()) {
    isolate->ThrowException(v8::Exception::TypeError(v8::String::NewFromUtf8Literal(
        isolate, "ioReadAssetCandidatesAsync expects (candidatesArray, hasRange?, start?, end?)")));
    return;
  }
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host) {
    isolate->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8Literal(isolate, "V8Host unavailable")));
    return;
  }
  v8::Local<v8::Array> arr = args[0].As<v8::Array>();
  const uint32_t n = arr->Length();
  std::vector<std::string> candidates;
  candidates.reserve(n);
  for (uint32_t i = 0; i < n; ++i) {
    v8::Local<v8::Value> elem;
    if (arr->Get(ctx, i).ToLocal(&elem) && !elem->IsNullOrUndefined()) {
      candidates.push_back(ToUtf8(isolate, elem));
    }
  }
  const uint8_t has_range = (args.Length() >= 2 && args[1]->BooleanValue(isolate)) ? 1 : 0;
  const int64_t range_start =
      (has_range && args.Length() >= 3 && args[2]->IsNumber())
          ? static_cast<int64_t>(args[2]->NumberValue(ctx).FromMaybe(0.0))
          : 0;
  const int64_t range_end =
      (has_range && args.Length() >= 4 && args[3]->IsNumber())
          ? static_cast<int64_t>(args[3]->NumberValue(ctx).FromMaybe(-1.0))
          : -1;

  v8::Local<v8::Promise::Resolver> resolver = v8::Promise::Resolver::New(ctx).ToLocalChecked();
  v8::Local<v8::Promise> promise = resolver->GetPromise();
  const uint64_t call_id = host->RegisterPendingCodecCall(resolver);
  auto gate = host->post_gate();

  GetIoThreadPool().Enqueue([gate = std::move(gate),
                             call_id,
                             candidates = std::move(candidates),
                             has_range,
                             range_start,
                             range_end]() {
    std::vector<ForgeaxByteSlice> slices;
    slices.reserve(candidates.size());
    for (const auto& s : candidates) {
      slices.push_back(ForgeaxByteSlice{reinterpret_cast<const uint8_t*>(s.data()), s.size()});
    }
    ForgeaxVfsReadMeta meta{};
    ForgeaxOwnedBytes out_bytes{nullptr, 0, nullptr};
    std::string err_msg;
    int32_t rc = forgeax_io_read_asset_candidates(
        slices.empty() ? nullptr : slices.data(),
        slices.size(),
        has_range,
        range_start,
        range_end,
        &meta,
        &out_bytes);
    if (rc != 0) {
      err_msg = ReadNativeLastError("ioReadAssetCandidatesAsync");
    }

    std::lock_guard<std::mutex> lock(gate->mu);
    if (!gate->host) {
      if (out_bytes.release_ctx) forgeax_native_bytes_release(out_bytes.release_ctx);
      return;
    }
    gate->host->PostTask(
        [call_id, rc, meta, out_bytes, err_msg = std::move(err_msg)](V8Host& h) mutable {
          v8::Isolate* iso = h.isolate();
          v8::HandleScope hs(iso);
          v8::Local<v8::Context> c = h.context();
          v8::Context::Scope cs(c);
          v8::Local<v8::Promise::Resolver> res;
          if (!h.TakePendingCodecCall(call_id, &res)) {
            if (out_bytes.release_ctx) forgeax_native_bytes_release(out_bytes.release_ctx);
            return;
          }
          if (rc == 0) {
            v8::Local<v8::Object> obj = v8::Object::New(iso);
            obj->Set(c, v8::String::NewFromUtf8Literal(iso, "status"),
                     v8::Integer::NewFromUnsigned(iso, meta.status))
                .Check();
            obj->Set(c, v8::String::NewFromUtf8Literal(iso, "totalLength"),
                     v8::Number::New(iso, static_cast<double>(meta.total_len)))
                .Check();
            obj->Set(c, v8::String::NewFromUtf8Literal(iso, "rangeStart"),
                     v8::Number::New(iso, static_cast<double>(meta.range_start)))
                .Check();
            obj->Set(c, v8::String::NewFromUtf8Literal(iso, "rangeEnd"),
                     v8::Number::New(iso, static_cast<double>(meta.range_end)))
                .Check();
            v8::Local<v8::Uint8Array> view = WrapAsyncOwnedBytesZeroCopy(iso, out_bytes);
            obj->Set(c, v8::String::NewFromUtf8Literal(iso, "bytes"), view).Check();
            (void)res->Resolve(c, obj);
          } else {
            if (out_bytes.release_ctx) forgeax_native_bytes_release(out_bytes.release_ctx);
            v8::Local<v8::String> msg = v8::String::NewFromUtf8(
                iso, err_msg.data(), v8::NewStringType::kNormal, static_cast<int>(err_msg.size()))
                .ToLocalChecked();
            (void)res->Reject(c, v8::Exception::Error(msg));
          }
        });
  });

  args.GetReturnValue().Set(promise);
}

constexpr uint32_t kHostDataSlot = 0;

void LogHostError(const char* prefix, const std::string& msg) {
#if defined(__ANDROID__)
  __android_log_print(ANDROID_LOG_ERROR, "ForgeaxV8Host", "%s: %s", prefix, msg.c_str());
#endif
  std::fprintf(stderr, "%s: %s\n", prefix, msg.c_str());
  std::fflush(stderr);
}

void LogHostInfo(const char* prefix, const std::string& msg) {
#if defined(__ANDROID__)
  __android_log_print(ANDROID_LOG_INFO, "ForgeaxV8Host", "%s %s", prefix, msg.c_str());
#endif
  std::fprintf(stderr, "%s %s\n", prefix, msg.c_str());
  std::fflush(stderr);
}

const char* HostPlatformName() {
#if defined(__ANDROID__)
  return "android";
#elif defined(__APPLE__) && defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE
  return "ios";
#elif defined(__APPLE__)
  return "darwin";
#elif defined(_WIN32)
  return "win32";
#else
  return "linux";
#endif
}

const char* HostArchName() {
#if defined(__aarch64__) || defined(_M_ARM64)
  return "arm64";
#else
  return "x64";
#endif
}

#if defined(__APPLE__)
std::string ReadSysctlString(const char* name) {
  size_t len = 0;
  if (sysctlbyname(name, nullptr, &len, nullptr, 0) != 0 || len <= 1) return {};
  std::string out(len - 1, '\0');
  if (sysctlbyname(name, out.data(), &len, nullptr, 0) != 0) return {};
  while (!out.empty() && out.back() == '\0') out.pop_back();
  return out;
}
#elif defined(__ANDROID__)
std::string ReadAndroidProp(const char* key) {
  char buf[PROP_VALUE_MAX] = {};
  int n = __system_property_get(key, buf);
  return n > 0 ? std::string(buf, static_cast<size_t>(n)) : std::string();
}
#endif

std::string HostOsVersion() {
#if defined(__ANDROID__)
  std::string rel = ReadAndroidProp("ro.build.version.release");
  int api = android_get_device_api_level();
  if (!rel.empty() && api > 0) return "Android " + rel + " (API " + std::to_string(api) + ")";
  if (!rel.empty()) return "Android " + rel;
  if (api > 0) return "Android (API " + std::to_string(api) + ")";
  return "Android";
#elif defined(__APPLE__) && defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE
  std::string ver = ReadSysctlString("kern.osproductversion");
  return ver.empty() ? "iOS" : "iOS " + ver;
#elif defined(__APPLE__)
  std::string ver = ReadSysctlString("kern.osproductversion");
  return ver.empty() ? "macOS" : "macOS " + ver;
#elif defined(_WIN32)
  using RtlGetVersionFn = LONG(WINAPI*)(OSVERSIONINFOW*);
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  auto rtl_get_version =
      ntdll ? reinterpret_cast<RtlGetVersionFn>(GetProcAddress(ntdll, "RtlGetVersion")) : nullptr;
  if (rtl_get_version) {
    OSVERSIONINFOW info = {};
    info.dwOSVersionInfoSize = sizeof(info);
    if (rtl_get_version(&info) == 0) {
      std::string name =
          (info.dwMajorVersion == 10 && info.dwBuildNumber >= 22000) ? "Windows 11"
          : (info.dwMajorVersion == 10)                             ? "Windows 10"
                                                                    : "Windows";
      return name + " (build " + std::to_string(info.dwBuildNumber) + ")";
    }
  }
  return "Windows";
#else
  struct utsname u = {};
  if (uname(&u) == 0) return std::string(u.sysname) + " " + std::string(u.release);
  return "Linux";
#endif
}

std::string HostDeviceModel() {
#if defined(__ANDROID__)
  std::string mfg = ReadAndroidProp("ro.product.manufacturer");
  std::string model = ReadAndroidProp("ro.product.model");
  if (model.empty()) return mfg;
  if (mfg.empty()) return model;
  std::string lower_mfg = mfg;
  std::string lower_model = model;
  std::transform(lower_mfg.begin(), lower_mfg.end(), lower_mfg.begin(), ::tolower);
  std::transform(lower_model.begin(), lower_model.end(), lower_model.begin(), ::tolower);
  if (lower_model.rfind(lower_mfg, 0) == 0) return model;
  return mfg + " " + model;
#elif defined(__APPLE__) && defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE
  return ReadSysctlString("hw.machine");
#elif defined(__APPLE__)
  return ReadSysctlString("hw.model");
#else
  return {};
#endif
}

std::string ToUtf8(v8::Isolate* isolate, v8::Local<v8::Value> value) {
  if (value.IsEmpty()) return {};
  v8::String::Utf8Value utf8(isolate, value);
  if (!*utf8) return {};
  return std::string(*utf8, static_cast<size_t>(utf8.length()));
}

std::string FormatConsoleValue(v8::Isolate* isolate,
                               v8::Local<v8::Context> ctx,
                               v8::Local<v8::Value> val) {
  if (val->IsUndefined()) return "undefined";
  if (val->IsNull()) return "null";
  if (val->IsBigInt()) {
    return ToUtf8(isolate, val) + "n";
  }
  if (val->IsString()) {
    return ToUtf8(isolate, val);
  }
  if (val->IsNativeError()) {
    v8::Local<v8::Object> obj = val.As<v8::Object>();
    v8::Local<v8::Value> stack;
    if (obj->Get(ctx, v8::String::NewFromUtf8Literal(isolate, "stack")).ToLocal(&stack) &&
        stack->IsString()) {
      return ToUtf8(isolate, stack);
    }
  }
  if (val->IsObject() && !val->IsFunction()) {
    v8::TryCatch tc(isolate);
    v8::Local<v8::String> json;
    if (v8::JSON::Stringify(ctx, val).ToLocal(&json)) {
      return ToUtf8(isolate, json);
    }
    tc.Reset();
  }
  v8::Local<v8::String> s;
  if (val->ToString(ctx).ToLocal(&s)) {
    return ToUtf8(isolate, s);
  }
  return "[unprintable]";
}

void ConsolePrint(const v8::FunctionCallbackInfo<v8::Value>& args,
                  FILE* stream,
                  const char* prefix) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  std::string line;
  if (prefix && prefix[0] != '\0') {
    line.append(prefix);
  }
  for (int i = 0; i < args.Length(); ++i) {
    if (i > 0) line.push_back(' ');
    line.append(FormatConsoleValue(isolate, ctx, args[i]));
  }
#if defined(__ANDROID__)
  int prio = (stream == stderr) ? ANDROID_LOG_ERROR : ANDROID_LOG_INFO;
  __android_log_print(prio, "ForgeaxV8Host", "%s", line.c_str());
#endif
  std::fwrite(line.data(), 1, line.size(), stream);
  std::fputc('\n', stream);
  std::fflush(stream);
}

void V8_ConsoleLog(const v8::FunctionCallbackInfo<v8::Value>& args) {
  ConsolePrint(args, stdout, "");
}

void V8_ConsoleWarn(const v8::FunctionCallbackInfo<v8::Value>& args) {
  ConsolePrint(args, stderr, "[WARN] ");
}

void V8_ConsoleError(const v8::FunctionCallbackInfo<v8::Value>& args) {
  ConsolePrint(args, stderr, "[ERROR] ");
}

void V8_RequestExit(const v8::FunctionCallbackInfo<v8::Value>& args) {
  V8Host* host = V8Host::FromIsolate(args.GetIsolate());
  if (host) {
    host->RequestStop();
  }
}

void V8_PerformanceNow(const v8::FunctionCallbackInfo<v8::Value>& args) {
  args.GetReturnValue().Set(v8::Number::New(args.GetIsolate(), MonotonicNowMs()));
}

void V8_GetRandomValues(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 1 || !args[0]->IsArrayBufferView()) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "crypto.getRandomValues expects a TypedArray")));
    return;
  }
  v8::Local<v8::ArrayBufferView> view = args[0].As<v8::ArrayBufferView>();
  if (view->ByteLength() > 65536) {
    isolate->ThrowException(v8::Exception::RangeError(v8::String::NewFromUtf8Literal(
        isolate, "crypto.getRandomValues quota exceeded (> 65536 bytes)")));
    return;
  }
  if (view->ByteLength() > 0) {
    auto* base = static_cast<uint8_t*>(view->Buffer()->Data());
    auto* dst = base ? base + view->ByteOffset() : nullptr;
    if (!dst || !FillRandomBytes(dst, view->ByteLength())) {
      isolate->ThrowException(v8::Exception::Error(
          v8::String::NewFromUtf8Literal(isolate, "OS CSPRNG failed")));
      return;
    }
  }
  args.GetReturnValue().Set(args[0]);
}

void V8_QueueMicrotask(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  if (args.Length() < 1 || !args[0]->IsFunction()) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "queueMicrotask expects a function")));
    return;
  }
  isolate->EnqueueMicrotask(args[0].As<v8::Function>());
}

void V8_SetTimeout(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || args.Length() < 1 || !args[0]->IsFunction()) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "setTimeout expects a callback function")));
    return;
  }
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  double delay = 0.0;
  if (args.Length() >= 2 && !args[1]->IsUndefined()) {
    delay = args[1]->NumberValue(ctx).FromMaybe(0.0);
    if (!std::isfinite(delay) || delay < 0.0) delay = 0.0;
  }
  std::vector<v8::Local<v8::Value>> extra;
  for (int i = 2; i < args.Length(); ++i) extra.push_back(args[i]);
  uint64_t id =
      host->ScheduleTimer(args[0].As<v8::Function>(), delay, /*is_interval=*/false, std::move(extra));
  args.GetReturnValue().Set(v8::Number::New(isolate, static_cast<double>(id)));
}

void V8_SetInterval(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || args.Length() < 1 || !args[0]->IsFunction()) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "setInterval expects a callback function")));
    return;
  }
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  double interval = 1.0;
  if (args.Length() >= 2 && !args[1]->IsUndefined()) {
    interval = args[1]->NumberValue(ctx).FromMaybe(1.0);
    if (!std::isfinite(interval) || interval < 1.0) interval = 1.0;
  }
  std::vector<v8::Local<v8::Value>> extra;
  for (int i = 2; i < args.Length(); ++i) extra.push_back(args[i]);
  uint64_t id =
      host->ScheduleTimer(args[0].As<v8::Function>(), interval, /*is_interval=*/true, std::move(extra));
  args.GetReturnValue().Set(v8::Number::New(isolate, static_cast<double>(id)));
}

void V8_ClearTimer(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || args.Length() < 1 || args[0]->IsNullOrUndefined()) return;
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  double id_d = args[0]->NumberValue(ctx).FromMaybe(0.0);
  if (id_d > 0.0) {
    host->CancelTimer(static_cast<uint64_t>(id_d));
  }
}

void V8_RequestAnimationFrame(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || args.Length() < 1 || !args[0]->IsFunction()) {
    isolate->ThrowException(v8::Exception::TypeError(v8::String::NewFromUtf8Literal(
        isolate, "requestAnimationFrame expects a callback function")));
    return;
  }
  uint64_t id = host->ScheduleAnimationFrame(args[0].As<v8::Function>());
  args.GetReturnValue().Set(v8::Number::New(isolate, static_cast<double>(id)));
}

void V8_CancelAnimationFrame(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || args.Length() < 1 || args[0]->IsNullOrUndefined()) return;
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  double id_d = args[0]->NumberValue(ctx).FromMaybe(0.0);
  if (id_d > 0.0) {
    host->CancelAnimationFrame(static_cast<uint64_t>(id_d));
  }
}

void V8_Serialize(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();

  v8::ValueSerializer serializer(isolate);
  serializer.WriteHeader();
  v8::Local<v8::Value> value =
      args.Length() > 0 ? args[0] : v8::Undefined(isolate).As<v8::Value>();
  if (!serializer.WriteValue(ctx, value).FromMaybe(false)) {
    return;
  }
  auto released = serializer.Release();
  uint8_t* raw_ptr = released.first;
  size_t raw_len = released.second;
  if (!raw_ptr || raw_len == 0) {
    if (raw_ptr) std::free(raw_ptr);
    auto ab = v8::ArrayBuffer::New(isolate, 0);
    args.GetReturnValue().Set(v8::Uint8Array::New(ab, 0, 0));
    return;
  }
  auto backing = v8::ArrayBuffer::NewBackingStore(
      raw_ptr,
      raw_len,
      [](void* data, size_t /*length*/, void* /*deleter_data*/) { std::free(data); },
      nullptr);
  auto ab = v8::ArrayBuffer::New(isolate, std::move(backing));
  args.GetReturnValue().Set(v8::Uint8Array::New(ab, 0, raw_len));
}

void V8_Deserialize(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  if (args.Length() < 1) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "__v8Deserialize expects Uint8Array or ArrayBuffer")));
    return;
  }
  uint8_t stack_buf[256];
  const uint8_t* ptr = nullptr;
  size_t len = 0;
  if (args[0]->IsArrayBufferView()) {
    auto view = args[0].As<v8::ArrayBufferView>();
    len = view->ByteLength();
    if (len > 0 && !view->HasBuffer() && len <= sizeof(stack_buf)) {
      len = view->CopyContents(stack_buf, len);
      ptr = stack_buf;
    } else {
      const auto* base = static_cast<const uint8_t*>(view->Buffer()->Data());
      ptr = base ? base + view->ByteOffset() : nullptr;
    }
  } else if (args[0]->IsArrayBuffer()) {
    auto ab = args[0].As<v8::ArrayBuffer>();
    ptr = static_cast<const uint8_t*>(ab->Data());
    len = ab->ByteLength();
  } else {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "__v8Deserialize expects Uint8Array or ArrayBuffer")));
    return;
  }
  v8::Local<v8::Value> out;
  if (!DeserializeV8Value(isolate, ctx, ptr, len).ToLocal(&out)) {
    return;
  }
  args.GetReturnValue().Set(out);
}

void V8_SpawnWorker(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || !host->worker_pool()) {
    isolate->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8Literal(isolate, "Nested Workers are not permitted inside Worker Isolates")));
    return;
  }
  if (args.Length() < 1 || !args[0]->IsString()) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "spawnWorker expects scriptOrSource string")));
    return;
  }
  std::string script_or_source = ToUtf8(isolate, args[0]);
  bool is_blob = args.Length() >= 2 ? args[1]->BooleanValue(isolate) : false;
  bool is_module = true;
  std::string name;
  if (args.Length() >= 3 && args[2]->IsObject()) {
    v8::Local<v8::Object> opts = args[2].As<v8::Object>();
    v8::Local<v8::Value> type_v;
    if (opts->Get(ctx, v8::String::NewFromUtf8Literal(isolate, "type")).ToLocal(&type_v) &&
        type_v->IsString()) {
      std::string t = ToUtf8(isolate, type_v);
      is_module = (t != "classic");
    }
    v8::Local<v8::Value> name_v;
    if (opts->Get(ctx, v8::String::NewFromUtf8Literal(isolate, "name")).ToLocal(&name_v) &&
        name_v->IsString()) {
      name = ToUtf8(isolate, name_v);
    }
  }
  v8::Local<v8::Object> handle;
  if (host->worker_pool()
          ->SpawnWorkerHandle(ctx, script_or_source, is_blob, is_module, name)
          .ToLocal(&handle)) {
    args.GetReturnValue().Set(handle);
  }
}

void V8_BridgeHasPlugin(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || args.Length() < 1 || !args[0]->IsString()) {
    args.GetReturnValue().Set(v8::Boolean::New(isolate, false));
    return;
  }
  std::string plugin = ToUtf8(isolate, args[0]);
  bool has = host->config().bridge.has_plugin ? host->config().bridge.has_plugin(plugin) : false;
  args.GetReturnValue().Set(v8::Boolean::New(isolate, has));
}

void V8_BridgeInvoke(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || args.Length() < 2) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "bridgeInvoke expects (plugin, method, payloadJson?, transfer?)")));
    return;
  }
  std::string plugin = ToUtf8(isolate, args[0]);
  std::string method = ToUtf8(isolate, args[1]);
  std::string payload = (args.Length() >= 3 && !args[2]->IsNullOrUndefined())
                            ? ToUtf8(isolate, args[2])
                            : std::string{};
  std::vector<uint8_t> transfer;
  if (args.Length() >= 4 && args[3]->IsArrayBufferView()) {
    auto view = args[3].As<v8::ArrayBufferView>();
    const size_t len = view->ByteLength();
    if (len > 0) {
      transfer.resize(len);
      const size_t copied = view->CopyContents(transfer.data(), len);
      transfer.resize(copied);
    }
  }
  v8::Local<v8::Promise> promise =
      host->InvokeBridgeFromJs(plugin, method, payload, std::move(transfer));
  args.GetReturnValue().Set(promise);
}

struct BridgeUnsubData {
  V8Host* host;
  uint64_t sub_id;
  v8::Global<v8::Function> self_weak;
};

void V8_BridgeUnsubscribe(const v8::FunctionCallbackInfo<v8::Value>& args) {
  auto* data = static_cast<BridgeUnsubData*>(args.Data().As<v8::External>()->Value());
  if (data && data->host) {
    data->host->UnregisterBridgeSubscriber(data->sub_id);
  }
}

void V8_BridgeSubscribe(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || args.Length() < 1 || !args[0]->IsFunction()) {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "bridgeSubscribe expects a listener function")));
    return;
  }
  uint64_t sub_id = host->RegisterBridgeSubscriber(args[0].As<v8::Function>());
  auto* unsub_data = new BridgeUnsubData{host, sub_id, {}};
  v8::Local<v8::External> ext = v8::External::New(isolate, unsub_data);
  v8::Local<v8::Function> unsub_fn =
      v8::Function::New(ctx, &V8_BridgeUnsubscribe, ext).ToLocalChecked();
  unsub_data->self_weak.Reset(isolate, unsub_fn);
  unsub_data->self_weak.SetWeak(
      unsub_data,
      [](const v8::WeakCallbackInfo<BridgeUnsubData>& info) {
        auto* p = info.GetParameter();
        p->self_weak.Reset();
        delete p;
      },
      v8::WeakCallbackType::kParameter);
  args.GetReturnValue().Set(unsub_fn);
}

void V8_Utf8Decode(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 1 || args[0]->IsNullOrUndefined()) {
    args.GetReturnValue().Set(v8::String::Empty(isolate));
    return;
  }

  uint8_t stack_buf[256];
  const uint8_t* base_ptr = nullptr;
  size_t base_len = 0;
  if (args[0]->IsArrayBufferView()) {
    auto view = args[0].As<v8::ArrayBufferView>();
    base_len = view->ByteLength();
    if (base_len > 0 && !view->HasBuffer() && base_len <= sizeof(stack_buf)) {
      base_len = view->CopyContents(stack_buf, base_len);
      base_ptr = stack_buf;
    } else {
      const auto* raw = static_cast<const uint8_t*>(view->Buffer()->Data());
      base_ptr = raw ? raw + view->ByteOffset() : nullptr;
    }
  } else if (args[0]->IsArrayBuffer()) {
    auto ab = args[0].As<v8::ArrayBuffer>();
    base_ptr = static_cast<const uint8_t*>(ab->Data());
    base_len = ab->ByteLength();
  } else if (args[0]->IsSharedArrayBuffer()) {
    auto sab = args[0].As<v8::SharedArrayBuffer>();
    base_ptr = static_cast<const uint8_t*>(sab->Data());
    base_len = sab->ByteLength();
  } else {
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "__forgeaxUtf8Decode expects a TypedArray or ArrayBuffer")));
    return;
  }

  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  size_t offset = 0;
  if (args.Length() >= 2 && !args[1]->IsUndefined()) {
    double d = args[1]->NumberValue(ctx).FromMaybe(0.0);
    if (d > 0.0) {
      offset = static_cast<size_t>(d);
    }
  }
  if (offset > base_len) offset = base_len;

  size_t len = base_len - offset;
  if (args.Length() >= 3 && !args[2]->IsUndefined()) {
    double d = args[2]->NumberValue(ctx).FromMaybe(static_cast<double>(len));
    if (d <= 0.0) {
      len = 0;
    } else {
      size_t req = static_cast<size_t>(d);
      if (req < len) len = req;
    }
  }

  if (!base_ptr || len == 0) {
    args.GetReturnValue().Set(v8::String::Empty(isolate));
    return;
  }
  if (len > static_cast<size_t>(std::numeric_limits<int>::max())) {
    isolate->ThrowException(v8::Exception::RangeError(
        v8::String::NewFromUtf8Literal(isolate, "__forgeaxUtf8Decode length exceeds V8 string limit")));
    return;
  }
  v8::Local<v8::String> decoded;
  if (!v8::String::NewFromUtf8(isolate,
                               reinterpret_cast<const char*>(base_ptr + offset),
                               v8::NewStringType::kNormal,
                               static_cast<int>(len))
           .ToLocal(&decoded)) {
    return;
  }
  args.GetReturnValue().Set(decoded);
}

void V8_Utf8Encode(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  v8::Local<v8::String> str;
  if (args.Length() < 1 || args[0]->IsUndefined()) {
    str = v8::String::Empty(isolate);
  } else if (!args[0]->ToString(ctx).ToLocal(&str)) {
    return;
  }
  const size_t byte_len = str->Utf8LengthV2(isolate);
  v8::Local<v8::ArrayBuffer> ab = v8::ArrayBuffer::New(isolate, byte_len);
  if (byte_len > 0) {
    if (void* dst = ab->Data()) {
      str->WriteUtf8V2(isolate,
                       static_cast<char*>(dst),
                       byte_len,
                       v8::String::WriteFlags::kReplaceInvalidUtf8);
    }
  }
  args.GetReturnValue().Set(v8::Uint8Array::New(ab, 0, byte_len));
}

// Minimal UTF-8 TextEncoder/TextDecoder, structuredClone, and built-in Worker wrapper.
// All properties are configurable/writable so Layer 3 `@forgeax/engine-platform-native` can extend or replace them.
constexpr const char* kBootstrapJsChunks[] = {
R"JS((() => {
  const define = (key, value) => {
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  };

  if (typeof globalThis.TextEncoder === 'undefined') {
    class TextEncoder {
      constructor() { this.encoding = 'utf-8'; }
      encode(input = '') {
        return globalThis.__forgeaxUtf8Encode(String(input));
      }
      encodeInto(input, dest) {
        const str = String(input);
        let read = 0;
        let written = 0;
        for (let i = 0; i < str.length; i++) {
          let cp = str.charCodeAt(i);
          let step = 1;
          if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
            const lo = str.charCodeAt(i + 1);
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
              step = 2;
            }
          }
          const need = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
          if (written + need > dest.byteLength) break;
          if (need === 1) {
            dest[written++] = cp;
          } else if (need === 2) {
            dest[written++] = 0xc0 | (cp >> 6);
            dest[written++] = 0x80 | (cp & 0x3f);
          } else if (need === 3) {
            dest[written++] = 0xe0 | (cp >> 12);
            dest[written++] = 0x80 | ((cp >> 6) & 0x3f);
            dest[written++] = 0x80 | (cp & 0x3f);
          } else {
            dest[written++] = 0xf0 | (cp >> 18);
            dest[written++] = 0x80 | ((cp >> 12) & 0x3f);
            dest[written++] = 0x80 | ((cp >> 6) & 0x3f);
            dest[written++] = 0x80 | (cp & 0x3f);
          }
          read += step;
          if (step === 2) i++;
        }
        return { read, written };
      }
    }
    define('TextEncoder', TextEncoder);
  }

  if (typeof globalThis.TextDecoder === 'undefined') {
    class TextDecoder {
      constructor(encoding = 'utf-8', options = {}) {
        const enc = String(encoding).trim().toLowerCase();
        this.encoding = (enc === 'utf8' || enc === 'utf-8' || enc === 'unicode-1-1-utf-8') ? 'utf-8' : enc;
        this.fatal = Boolean(options && options.fatal);
        this.ignoreBOM = Boolean(options && options.ignoreBOM);
      }
      decode(input) {
        if (!input) return '';
        const bytes = input instanceof Uint8Array
          ? input
          : ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
            : new Uint8Array(input);
        let offset = 0;
        let length = bytes.byteLength;
        if (length === 0) return '';
        if (
          this.encoding === 'utf-8' &&
          !this.ignoreBOM &&
          length >= 3 &&
          bytes[0] === 0xef &&
          bytes[1] === 0xbb &&
          bytes[2] === 0xbf
        ) {
          offset = 3;
          length -= 3;
        }
        return globalThis.__forgeaxUtf8Decode(bytes, offset, length);
      }
    }
    define('TextDecoder', TextDecoder);
  }

  if (typeof globalThis.structuredClone === 'undefined') {
    define('structuredClone', (value) => globalThis.__v8Deserialize(globalThis.__v8Serialize(value)));
  }

  // Base64 helpers (atob / btoa)
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  if (typeof globalThis.btoa === 'undefined') {
    define('btoa', (input) => {
      const str = String(input);
      let out = '';
      for (let i = 0; i < str.length; i += 3) {
        const b0 = str.charCodeAt(i) & 0xff;
        const b1 = i + 1 < str.length ? (str.charCodeAt(i + 1) & 0xff) : 0;
        const b2 = i + 2 < str.length ? (str.charCodeAt(i + 2) & 0xff) : 0;
        const n = (b0 << 16) | (b1 << 8) | b2;
        out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] +
               (i + 1 < str.length ? B64[(n >> 6) & 63] : '=') +
               (i + 2 < str.length ? B64[n & 63] : '=');
      }
      return out;
    });
  }
  if (typeof globalThis.atob === 'undefined') {
    const rev = new Int16Array(128).fill(-1);
    for (let i = 0; i < B64.length; i++) rev[B64.charCodeAt(i)] = i;
    define('atob', (input) => {
      const s = String(input).replace(/[\t\n\f\r ]+/g, '');
      let out = '';
      for (let i = 0; i < s.length; i += 4) {
        const c0 = rev[s.charCodeAt(i)] ?? 0;
        const c1 = rev[s.charCodeAt(i + 1)] ?? 0;
        const c2 = s[i + 2] === '=' ? -1 : (rev[s.charCodeAt(i + 2)] ?? 0);
        const c3 = s[i + 3] === '=' ? -1 : (rev[s.charCodeAt(i + 3)] ?? 0);
        out += String.fromCharCode((c0 << 2) | (c1 >> 4));
        if (c2 >= 0) out += String.fromCharCode(((c1 & 15) << 4) | (c2 >> 2));
        if (c3 >= 0) out += String.fromCharCode(((c2 & 3) << 6) | c3);
      }
      return out;
    });
  }

  // Event / CustomEvent / EventTarget / AbortController
  if (typeof globalThis.Event === 'undefined') {
    class Event {
      constructor(type, init = {}) {
        this.type = String(type);
        this.bubbles = Boolean(init.bubbles);
        this.cancelable = Boolean(init.cancelable);
        this.composed = Boolean(init.composed);
        this.defaultPrevented = false;
        this.target = null;
        this.currentTarget = null;
        this.timeStamp = globalThis.performance.now();
      }
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
      stopPropagation() {}
      stopImmediatePropagation() {}
    }
    class CustomEvent extends Event {
      constructor(type, init = {}) {
        super(type, init);
        this.detail = 'detail' in init ? init.detail : null;
      }
    }
    class EventTarget {
      constructor() { this._listeners = new Map(); }
      addEventListener(type, fn, opts) {
        if (!fn) return;
        const key = String(type);
        let list = this._listeners.get(key);
        if (!list) { list = []; this._listeners.set(key, list); }
        if (!list.some((e) => e.fn === fn)) list.push({ fn, once: Boolean(opts && opts.once) });
      }
      removeEventListener(type, fn) {
        const list = this._listeners.get(String(type));
        if (!list) return;
        const idx = list.findIndex((e) => e.fn === fn);
        if (idx >= 0) list.splice(idx, 1);
      }
      dispatchEvent(ev) {
        ev.target = this;
        ev.currentTarget = this;
        const list = this._listeners.get(ev.type);
        if (!list) return !ev.defaultPrevented;
        for (const item of [...list]) {
          if (item.once) this.removeEventListener(ev.type, item.fn);
          if (typeof item.fn === 'function') item.fn.call(this, ev);
          else if (typeof item.fn.handleEvent === 'function') item.fn.handleEvent(ev);
        }
        return !ev.defaultPrevented;
      }
    }
    define('Event', Event);
    define('CustomEvent', CustomEvent);
    class ProgressEvent extends Event {
      constructor(type, init = {}) {
        super(type, init);
        this.lengthComputable = Boolean(init.lengthComputable);
        this.loaded = Number(init.loaded ?? 0);
        this.total = Number(init.total ?? 0);
      }
    }
    define('ProgressEvent', ProgressEvent);
    define('EventTarget', EventTarget);
  }

  if (typeof globalThis.AbortController === 'undefined') {
    class AbortSignal extends globalThis.EventTarget {
      constructor() {
        super();
        this.aborted = false;
        this.reason = undefined;
        this.onabort = null;
      }
      throwIfAborted() { if (this.aborted) throw this.reason; }
      static abort(reason) {
        const s = new AbortSignal();
        s.aborted = true;
        s.reason = reason ?? new Error('AbortError');
        return s;
      }
    }
    class AbortController {
      constructor() { this.signal = new AbortSignal(); }
      abort(reason) {
        if (this.signal.aborted) return;
        this.signal.aborted = true;
        this.signal.reason = reason ?? new Error('AbortError');
        const ev = new globalThis.Event('abort');
        if (typeof this.signal.onabort === 'function') this.signal.onabort(ev);
        this.signal.dispatchEvent(ev);
      }
    }
    define('AbortSignal', AbortSignal);
    define('AbortController', AbortController);
  }

  // URLSearchParams & URL (minimal WHATWG subset for relative/absolute game asset & API URLs)
  if (typeof globalThis.URLSearchParams === 'undefined') {
    class URLSearchParams {
      constructor(init = '') {
        this._entries = [];
        if (typeof init === 'string') {
          const s = init.startsWith('?') ? init.slice(1) : init;
          if (s) {
            for (const part of s.split('&')) {
              const eq = part.indexOf('=');
              const k = decodeURIComponent((eq >= 0 ? part.slice(0, eq) : part).replace(/\+/g, ' '));
              const v = eq >= 0 ? decodeURIComponent(part.slice(eq + 1).replace(/\+/g, ' ')) : '';
              this._entries.push([k, v]);
            }
          }
        } else if (init && typeof init === 'object') {
          for (const [k, v] of Object.entries(init)) this._entries.push([String(k), String(v)]);
        }
      }
      get(k) { const hit = this._entries.find((e) => e[0] === k); return hit ? hit[1] : null; }
      getAll(k) { return this._entries.filter((e) => e[0] === k).map((e) => e[1]); }
      has(k) { return this._entries.some((e) => e[0] === k); }
      set(k, v) { this.delete(k); this._entries.push([String(k), String(v)]); }
      append(k, v) { this._entries.push([String(k), String(v)]); }
      delete(k) { this._entries = this._entries.filter((e) => e[0] !== k); }
      entries() { return this._entries[Symbol.iterator](); }
      [Symbol.iterator]() { return this.entries(); }
      toString() {
        return this._entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
      }
    }
    define('URLSearchParams', URLSearchParams);
  }

  if (typeof globalThis.URL === 'undefined') {
    const blobStore = new Map();
    let nextBlobId = 1;
    class URL {
      constructor(input, base) {
        let raw = String(input);
        if (base && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
          const b = String(base);
          const bm = b.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:)(?:\/\/([^/?#]*))?([^?#]*)/);
          const bOrigin = bm && bm[2] ? `${bm[1]}//${bm[2]}` : '';
          const bPath = bm && bm[3] ? bm[3] : '/';
          if (raw.startsWith('//') && bm) {
            raw = `${bm[1]}${raw}`;
          } else if (raw.startsWith('/')) {
            raw = bOrigin + raw;
          } else {
            const slash = bPath.lastIndexOf('/');
            const dir = slash >= 0 ? bPath.slice(0, slash + 1) : '/';
            raw = bOrigin + dir + raw;
          }
        }
        const m = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:)(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/);
)JS",
R"JS(        this.protocol = m ? m[1].toLowerCase() : '';
        const rawAuthority = m && m[2] ? m[2] : '';
        const atIdx = rawAuthority.lastIndexOf('@');
        const userInfo = atIdx >= 0 ? rawAuthority.slice(0, atIdx) : '';
        const userColon = userInfo.indexOf(':');
        this.username = userColon >= 0 ? userInfo.slice(0, userColon) : userInfo;
        this.password = userColon >= 0 ? userInfo.slice(userColon + 1) : '';
        this.host = atIdx >= 0 ? rawAuthority.slice(atIdx + 1) : rawAuthority;
        if (this.host.startsWith('[')) {
          const closeBracket = this.host.indexOf(']');
          if (closeBracket >= 0 && this.host[closeBracket + 1] === ':') {
            this.hostname = this.host.slice(0, closeBracket + 1);
            this.port = this.host.slice(closeBracket + 2);
          } else {
            this.hostname = this.host;
            this.port = '';
          }
        } else {
          const colon = this.host.lastIndexOf(':');
          this.hostname = colon >= 0 ? this.host.slice(0, colon) : this.host;
          this.port = colon >= 0 ? this.host.slice(colon + 1) : '';
        }
        const rawPath = m ? (m[3] || (m[2] ? '/' : '')) : raw;
        if (rawPath.includes('/.') || rawPath.startsWith('./') || rawPath.startsWith('../')) {
          const segs = rawPath.split('/');
          const out = [];
          for (const s of segs) {
            if (s === '.' || (s === '' && out.length > 0 && out[out.length - 1] === '')) continue;
            if (s === '..') {
              if (out.length > 1 || (out.length === 1 && out[0] !== '')) out.pop();
            } else {
              out.push(s);
            }
          }
          this.pathname = out.join('/') || '/';
        } else {
          this.pathname = rawPath;
        }
        this.search = m && m[4] ? m[4] : '';
        this.hash = m && m[5] ? m[5] : '';
        this.origin = this.protocol && this.host ? `${this.protocol}//${this.host}` : 'null';
        this.searchParams = new globalThis.URLSearchParams(this.search);
      }
      get href() {
        const q = this.searchParams.toString();
        const search = q ? `?${q}` : this.search;
        const auth = this.host ? `//${this.host}` : '';
        return `${this.protocol}${auth}${this.pathname}${search}${this.hash}`;
      }
      toString() { return this.href; }
      static createObjectURL(blob) {
        const url = `blob:forgeax/${nextBlobId++}`;
        blobStore.set(url, blob);
        return url;
      }
      static revokeObjectURL(url) { blobStore.delete(String(url)); }
      static _resolveBlob(url) { return blobStore.get(String(url)); }
    }
    define('URL', URL);
  }

  // Blob / Headers / Response / Request
  if (typeof globalThis.Blob === 'undefined') {
    const enc = new globalThis.TextEncoder();
    const dec = new globalThis.TextDecoder();
    class Blob {
      constructor(parts = [], options = {}) {
        const chunks = [];
        let total = 0;
        for (const p of parts) {
          let u8;
          if (p instanceof Blob) u8 = p._bytes;
          else if (p instanceof Uint8Array) u8 = p;
          else if (ArrayBuffer.isView(p)) u8 = new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
          else if (p instanceof ArrayBuffer) u8 = new Uint8Array(p);
          else u8 = enc.encode(String(p));
          chunks.push(u8);
          total += u8.byteLength;
        }
        this._bytes = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { this._bytes.set(c, off); off += c.byteLength; }
        this.size = total;
        this.type = options.type ? String(options.type).toLowerCase() : '';
      }
      async arrayBuffer() { return this._bytes.slice().buffer; }
      async bytes() { return this._bytes.slice(); }
      async text() { return dec.decode(this._bytes); }
      stream() {
        const bytes = this._bytes.slice();
        return new globalThis.ReadableStream({
          start(controller) {
            if (bytes.byteLength > 0) controller.enqueue(bytes);
            controller.close();
          },
        });
      }
      slice(start = 0, end = this.size, type = '') {
        return new Blob([this._bytes.slice(start, end)], { type });
      }
    }
    define('Blob', Blob);
  }

  // Minimal Web Streams (ReadableStream / WritableStream / TransformStream)
  // Enables CompressionStream('gzip') / DecompressionStream('gzip') & Response.body streaming.
  if (typeof globalThis.ReadableStream === 'undefined') {
    class ReadableStream {
      constructor(underlyingSource = {}) {
        this._source = underlyingSource || {};
        this._queue = [];
        this._waiters = [];
        this._closed = false;
        this._errored = false;
        this._error = undefined;
        this.locked = false;
        const controller = {
          enqueue: (chunk) => {
            if (this._closed || this._errored) return;
            if (this._waiters.length > 0) {
              const w = this._waiters.shift();
              w.resolve({ value: chunk, done: false });
            } else {
              this._queue.push(chunk);
            }
          },
          close: () => {
            if (this._closed || this._errored) return;
            this._closed = true;
            while (this._waiters.length > 0) {
              this._waiters.shift().resolve({ value: undefined, done: true });
            }
          },
          error: (err) => {
            if (this._closed || this._errored) return;
            this._errored = true;
            this._error = err;
            while (this._waiters.length > 0) {
              this._waiters.shift().reject(err);
            }
          },
        };
        this._controller = controller;
        if (typeof this._source.start === 'function') {
          Promise.resolve(this._source.start(controller)).catch((e) => controller.error(e));
        }
      }
      _readChunk() {
        if (this._queue.length > 0) {
          return Promise.resolve({ value: this._queue.shift(), done: false });
        }
        if (this._errored) return Promise.reject(this._error);
        if (this._closed) return Promise.resolve({ value: undefined, done: true });
        if (typeof this._source.pull === 'function') {
          Promise.resolve(this._source.pull(this._controller)).catch((e) => this._controller.error(e));
          if (this._queue.length > 0) {
            return Promise.resolve({ value: this._queue.shift(), done: false });
          }
          if (this._errored) return Promise.reject(this._error);
          if (this._closed) return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => {
          this._waiters.push({ resolve, reject });
        });
      }
      getReader() {
        if (this.locked) throw new TypeError('ReadableStream is locked');
        this.locked = true;
        const stream = this;
        let released = false;
        return {
          read() {
            if (released) return Promise.reject(new TypeError('Reader released'));
            return stream._readChunk();
          },
          cancel(reason) {
            released = true;
            stream.locked = false;
            return stream.cancel(reason);
          },
          releaseLock() {
            if (!released) {
              released = true;
              stream.locked = false;
            }
          },
        };
      }
      cancel(reason) {
        this._closed = true;
        if (typeof this._source.cancel === 'function') {
          return Promise.resolve(this._source.cancel(reason));
        }
        return Promise.resolve();
      }
      pipeTo(writable) {
        const reader = this.getReader();
        const writer = writable.getWriter();
        return (async () => {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              await writer.write(value);
            }
            await writer.close();
          } catch (err) {
            await writer.abort(err);
            throw err;
          } finally {
            reader.releaseLock();
            writer.releaseLock();
          }
        })();
      }
      pipeThrough(transform) {
        this.pipeTo(transform.writable).catch(() => {});
        return transform.readable;
      }
      [Symbol.asyncIterator]() {
        const reader = this.getReader();
        return {
          async next() {
            const r = await reader.read();
            if (r.done) reader.releaseLock();
            return r;
          },
          async return() {
            reader.releaseLock();
            return { value: undefined, done: true };
          },
        };
      }
    }

    class WritableStream {
      constructor(underlyingSink = {}) {
        this._sink = underlyingSink || {};
        this.locked = false;
        this._closed = false;
        if (typeof this._sink.start === 'function') {
          this._sink.start({});
        }
      }
      getWriter() {
        if (this.locked) throw new TypeError('WritableStream is locked');
        this.locked = true;
        const stream = this;
        let released = false;
        return {
          ready: Promise.resolve(),
          write(chunk) {
            if (released) return Promise.reject(new TypeError('Writer released'));
            if (typeof stream._sink.write === 'function') {
              return Promise.resolve(stream._sink.write(chunk));
            }
            return Promise.resolve();
          },
          close() {
            stream._closed = true;
            if (typeof stream._sink.close === 'function') {
              return Promise.resolve(stream._sink.close());
            }
            return Promise.resolve();
          },
          abort(reason) {
            stream._closed = true;
            if (typeof stream._sink.abort === 'function') {
              return Promise.resolve(stream._sink.abort(reason));
            }
            return Promise.resolve();
          },
          releaseLock() {
            if (!released) {
              released = true;
              stream.locked = false;
            }
          },
        };
      }
    }

    class TransformStream {
      constructor(transformer = {}) {
        let readableController = null;
        this.readable = new ReadableStream({
          start(controller) { readableController = controller; },
        });
        if (typeof transformer.start === 'function') {
          transformer.start(readableController);
        }
        this.writable = new WritableStream({
          async write(chunk) {
            if (typeof transformer.transform === 'function') {
              await transformer.transform(chunk, readableController);
            } else {
              readableController.enqueue(chunk);
            }
          },
          async close() {
            if (typeof transformer.flush === 'function') {
              await transformer.flush(readableController);
            }
            readableController.close();
          },
          abort(reason) {
            readableController.error(reason);
          },
        });
      }
    }

    define('ReadableStream', ReadableStream);
    define('WritableStream', WritableStream);
    define('TransformStream', TransformStream);
  }

  if (typeof globalThis.Headers === 'undefined') {
    class Headers {
      constructor(init) {
        this._map = new Map();
        if (init instanceof Headers) {
          for (const [k, v] of init.entries()) this._map.set(k, v);
        } else if (Array.isArray(init)) {
          for (const [k, v] of init) this.set(k, v);
        } else if (init && typeof init === 'object') {
          for (const [k, v] of Object.entries(init)) this.set(k, v);
        }
      }
      get(k) { return this._map.get(String(k).toLowerCase()) ?? null; }
      has(k) { return this._map.has(String(k).toLowerCase()); }
      set(k, v) { this._map.set(String(k).toLowerCase(), String(v)); }
      append(k, v) {
        const lk = String(k).toLowerCase();
        const prev = this._map.get(lk);
        this._map.set(lk, prev ? `${prev}, ${v}` : String(v));
      }
      delete(k) { this._map.delete(String(k).toLowerCase()); }
      entries() { return this._map.entries(); }
      [Symbol.iterator]() { return this._map.entries(); }
    }
    define('Headers', Headers);
  }

  if (typeof globalThis.Response === 'undefined') {
    const enc = new globalThis.TextEncoder();
    const dec = new globalThis.TextDecoder();
    class Response {
      constructor(body = null, init = {}) {
        this.status = init.status ?? 200;
        this.statusText = init.statusText ?? (this.status === 200 ? 'OK' : '');
        this.ok = this.status >= 200 && this.status < 300;
)JS",
R"JS(        this.headers = new globalThis.Headers(init.headers);
        this.url = init.url ?? '';
        this.bodyUsed = false;
        this._stream = null;
        if (body == null) {
          this._bytes = new Uint8Array(0);
        } else if (typeof globalThis.ReadableStream !== 'undefined' && body instanceof globalThis.ReadableStream) {
          this._bytes = null;
          this._stream = body;
        } else if (body instanceof Uint8Array) {
          this._bytes = body;
        } else if (ArrayBuffer.isView(body)) {
          this._bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
        } else if (body instanceof ArrayBuffer) {
          this._bytes = new Uint8Array(body);
        } else if (body instanceof globalThis.Blob) {
          this._bytes = body._bytes;
        } else {
          this._bytes = enc.encode(String(body));
        }
      }
      get body() {
        if (this._stream) return this._stream;
        const bytes = this._bytes || new Uint8Array(0);
        this._bytes = null;
        this._stream = new globalThis.ReadableStream({
          start(controller) {
            if (bytes.byteLength > 0) controller.enqueue(bytes);
            controller.close();
          },
        });
        return this._stream;
      }
      async _consumeBytes() {
        this.bodyUsed = true;
        if (this._bytes !== null) {
          const out = this._bytes;
          this._bytes = null;
          return out;
        }
        const stream = this._stream;
        this._stream = null;
        if (!stream) return new Uint8Array(0);
        const reader = stream.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const u8 = value instanceof Uint8Array
            ? value
            : ArrayBuffer.isView(value)
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
              : value instanceof ArrayBuffer
                ? new Uint8Array(value)
                : enc.encode(String(value));
          if (u8.byteLength > 0) {
            chunks.push(u8);
            total += u8.byteLength;
          }
        }
        reader.releaseLock();
        if (chunks.length === 0) return new Uint8Array(0);
        if (chunks.length === 1) {
          const only = chunks[0];
          return only.byteOffset === 0 && only.byteLength === only.buffer.byteLength
            ? only
            : only.slice();
        }
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
        return merged;
      }
      async arrayBuffer() {
        const u8 = await this._consumeBytes();
        return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength
          ? u8.buffer
          : u8.slice().buffer;
      }
      async bytes() { return await this._consumeBytes(); }
      async text() { return dec.decode(await this._consumeBytes()); }
      async json() { return JSON.parse(await this.text()); }
      async blob() { return new globalThis.Blob([await this._consumeBytes()]); }
      clone() {
        if (this._bytes === null) throw new TypeError('Cannot clone unread stream Response');
        return new Response(this._bytes.slice(), { status: this.status, statusText: this.statusText, headers: this.headers });
      }
    }
    define('Response', Response);
  }

  if (typeof globalThis.Request === 'undefined') {
    class Request {
      constructor(input, init = {}) {
        const opts = init || {};
        this.url = typeof input === 'string' ? input : (input instanceof globalThis.URL ? input.href : String(input.url));
        this.method = String(opts.method || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
        this.headers = new globalThis.Headers(opts.headers ?? (input && typeof input === 'object' ? input.headers : undefined));
        this.body = opts.body ?? null;
      }
    }
    define('Request', Request);
  }

  // MessagePort / MessageChannel (in-Isolate async microtask channel)
  if (typeof globalThis.MessageChannel === 'undefined') {
    class MessagePort extends globalThis.EventTarget {
      constructor() {
        super();
        this.onmessage = null;
        this._peer = null;
        this._closed = false;
      }
      postMessage(data) {
        if (this._closed || !this._peer || this._peer._closed) return;
        const cloned = globalThis.structuredClone(data);
        const target = this._peer;
        globalThis.queueMicrotask(() => {
          if (target._closed) return;
          const ev = new globalThis.Event('message');
          ev.data = cloned;
          if (typeof target.onmessage === 'function') target.onmessage(ev);
          target.dispatchEvent(ev);
        });
      }
      start() {}
      close() { this._closed = true; }
    }
    class MessageChannel {
      constructor() {
        this.port1 = new MessagePort();
        this.port2 = new MessagePort();
        this.port1._peer = this.port2;
        this.port2._peer = this.port1;
      }
    }
    define('MessagePort', MessagePort);
    define('MessageChannel', MessageChannel);
  }

  // crypto.randomUUID + performance.timeOrigin + console helpers
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID !== 'function') {
    globalThis.crypto.randomUUID = () => {
      const b = new Uint8Array(16);
      globalThis.crypto.getRandomValues(b);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    };
  }
  if (globalThis.performance && typeof globalThis.performance.timeOrigin !== 'number') {
    globalThis.performance.timeOrigin = Date.now() - globalThis.performance.now();
  }
  if (globalThis.console) {
    const timers = new Map();
    if (typeof globalThis.console.time !== 'function') {
      globalThis.console.time = (label = 'default') => timers.set(String(label), globalThis.performance.now());
    }
    if (typeof globalThis.console.timeEnd !== 'function') {
      globalThis.console.timeEnd = (label = 'default') => {
        const key = String(label);
        const t0 = timers.get(key);
        timers.delete(key);
        if (t0 !== undefined) globalThis.console.log(`${key}: ${(globalThis.performance.now() - t0).toFixed(3)}ms`);
      };
    }
    if (typeof globalThis.console.assert !== 'function') {
      globalThis.console.assert = (cond, ...rest) => {
        if (!cond) globalThis.console.error('Assertion failed:', ...rest);
      };
    }
    if (typeof globalThis.console.trace !== 'function') {
      globalThis.console.trace = (...rest) => {
        globalThis.console.log('Trace:', ...rest, new Error().stack ?? '');
      };
    }
  }

  if (typeof globalThis.Worker === 'undefined' && typeof globalThis.__forgeaxHost?.spawnWorker === 'function') {
    class HostWorker {
      constructor(scriptOrSource, options = {}) {
        let src = String(scriptOrSource);
        let isBlob = Boolean(options && options.isBlob);
        if (!isBlob && src.startsWith('blob:')) {
          const blob = globalThis.URL?._resolveBlob?.(src);
          if (blob) {
            src = new globalThis.TextDecoder().decode(blob._bytes);
            isBlob = true;
          }
        }
        this._handle = globalThis.__forgeaxHost.spawnWorker(src, isBlob, options);
        this.onmessage = null;
        this.onerror = null;
        this._handle.addEventListener('message', (ev) => {
          if (typeof this.onmessage === 'function') this.onmessage(ev);
        });
        this._handle.addEventListener('error', (ev) => {
          if (typeof this.onerror === 'function') this.onerror(ev);
        });
      }
      postMessage(msg, transfer) { this._handle.postMessage(msg, transfer); }
      addEventListener(type, fn) { this._handle.addEventListener(type, fn); }
      removeEventListener(type, fn) { this._handle.removeEventListener(type, fn); }
      terminate() { this._handle.terminate(); }
    }
    define('Worker', HostWorker);
  }
  if (typeof globalThis.WebAssembly === 'object' && globalThis.WebAssembly) {
    const WA = globalThis.WebAssembly;
    WA.compileStreaming = async function compileStreaming(source) {
      const resp = await source;
      if (!resp || typeof resp.arrayBuffer !== 'function') {
        throw new TypeError('WebAssembly.compileStreaming: expected Response or Promise<Response>');
      }
      const bytes = await resp.arrayBuffer();
      return WA.compile(bytes);
    };
    WA.instantiateStreaming = async function instantiateStreaming(source, importObject) {
      const resp = await source;
      if (!resp || typeof resp.arrayBuffer !== 'function') {
        throw new TypeError('WebAssembly.instantiateStreaming: expected Response or Promise<Response>');
      }
      const bytes = await resp.arrayBuffer();
      return WA.instantiate(bytes, importObject);
    };
  }
  if (typeof globalThis.fetch === 'undefined' && typeof globalThis.__forgeaxNative === 'object') {
    const native = globalThis.__forgeaxNative;
    const guessMime = (p) => {
      const s = String(p).toLowerCase();
      if (s.endsWith('.wasm')) return 'application/wasm';
      if (s.endsWith('.json')) return 'application/json; charset=utf-8';
      if (s.endsWith('.js') || s.endsWith('.mjs')) return 'text/javascript; charset=utf-8';
      if (s.endsWith('.css')) return 'text/css; charset=utf-8';
      if (s.endsWith('.png')) return 'image/png';
      if (s.endsWith('.webp')) return 'image/webp';
      if (s.endsWith('.jpg') || s.endsWith('.jpeg')) return 'image/jpeg';
      return 'application/octet-stream';
    };
    define('fetch', async function hostVfsFetch(input, init) {
      const rawUrl = typeof input === 'string' ? input : (input && input.url ? String(input.url) : String(input));
      if (rawUrl.startsWith('data:')) {
        const comma = rawUrl.indexOf(',');
        const meta = rawUrl.slice(5, comma);
        const body = rawUrl.slice(comma + 1);
        const bytes = meta.includes(';base64')
          ? Uint8Array.from(globalThis.atob(body), (c) => c.charCodeAt(0))
          : new globalThis.TextEncoder().encode(decodeURIComponent(body));
        return new globalThis.Response(bytes, { status: 200, headers: { 'content-type': meta.split(';')[0] || 'application/octet-stream' } });
      }
      if (rawUrl.startsWith('blob:')) {
        const blob = globalThis.URL?._resolveBlob?.(rawUrl);
        if (blob) return new globalThis.Response(blob._bytes, { status: 200, headers: { 'content-type': blob.type || 'application/octet-stream' } });
      }
      let path = rawUrl;
      try {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)) path = new globalThis.URL(rawUrl).pathname;
      } catch {}
      const clean = decodeURIComponent(path.split(/[?#]/)[0]).replace(/^\/+/, '');
      const candidates = [clean, 'bundle/' + clean];
      if (typeof native.ioReadAssetCandidatesAsync === 'function') {
        let rangeHdr = null;
        let ifRangeHdr = null;
        const hdrs = init && init.headers;
        if (hdrs) {
          if (typeof hdrs.get === 'function') {
            rangeHdr = hdrs.get('range');
            ifRangeHdr = hdrs.get('if-range');
          } else if (Array.isArray(hdrs)) {
            for (const kv of hdrs) {
              if (!kv) continue;
              const lk = String(kv[0]).toLowerCase();
              if (lk === 'range') rangeHdr = String(kv[1]);
              else if (lk === 'if-range') ifRangeHdr = String(kv[1]);
            }
          } else if (typeof hdrs === 'object') {
            for (const k of Object.keys(hdrs)) {
              const lk = k.toLowerCase();
              if (lk === 'range') rangeHdr = String(hdrs[k]);
              else if (lk === 'if-range') ifRangeHdr = String(hdrs[k]);
            }
          }
        }
        const makeVfsEtag = (key, totalLen) => {
          let h1 = 0x811c9dc5;
          let h2 = 0x9e3779b9;
          for (let i = 0; i < key.length; i++) {
            const ch = key.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
            h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
          }
          return `"vfs-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}-${totalLen}"`;
        };
        let hasRange = false, rStart = 0, rEnd = -1;
        if (typeof rangeHdr === 'string') {
          const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHdr.trim());
          if (m && (m[1] !== '' || m[2] !== '')) {
            hasRange = true;
            if (m[1] === '') { rStart = -Number(m[2]); rEnd = -1; }
            else { rStart = Number(m[1]); rEnd = m[2] === '' ? -1 : Number(m[2]); }
          }
        }
        const res = await native.ioReadAssetCandidatesAsync(candidates, hasRange, rStart, rEnd);
        if (res.status === 206) {
          const etag = makeVfsEtag(clean, res.totalLength);
          if (typeof ifRangeHdr === 'string' && ifRangeHdr.trim() && ifRangeHdr.trim() !== etag) {
            const fullRes = await native.ioReadAssetCandidatesAsync(candidates, false, 0, -1);
            if (fullRes.status === 200) {
              return new globalThis.Response(fullRes.bytes, {
                status: 200,
                statusText: 'OK',
                headers: {
                  'content-type': guessMime(clean),
                  'accept-ranges': 'bytes',
                  'content-length': String(fullRes.bytes.byteLength),
                  etag: makeVfsEtag(clean, fullRes.bytes.byteLength),
                },
              });
            }
          }
          return new globalThis.Response(res.bytes, {
            status: 206,
            statusText: 'Partial Content',
            headers: {
              'content-type': guessMime(clean),
              'accept-ranges': 'bytes',
              'content-length': String(res.bytes.byteLength),
              'content-range': `bytes ${res.rangeStart}-${res.rangeEnd}/${res.totalLength}`,
              etag,
            },
          });
        }
        if (res.status === 200) {
          return new globalThis.Response(res.bytes, {
            status: 200,
            statusText: 'OK',
            headers: {
              'content-type': guessMime(clean),
              'accept-ranges': 'bytes',
              'content-length': String(res.bytes.byteLength),
              etag: makeVfsEtag(clean, res.bytes.byteLength),
            },
          });
        }
        if (res.status === 416) {
          return new globalThis.Response(new Uint8Array(0), {
            status: 416,
            statusText: 'Range Not Satisfiable',
            headers: { 'content-range': `bytes */${res.totalLength}` },
          });
        }
        return new globalThis.Response(new Uint8Array(0), { status: 404, statusText: 'Not Found' });
      }
      for (const candidate of candidates) {
        if (typeof native.ioAssetExists === 'function' && native.ioAssetExists(candidate)) {
          const bytes = native.ioReadAsset(candidate);
          return new globalThis.Response(bytes, { status: 200, statusText: 'OK', headers: { 'content-type': guessMime(candidate) } });
        }
      }
      return new globalThis.Response(new Uint8Array(0), { status: 404, statusText: 'Not Found' });
    });
  }
})();)JS"
};

}  // namespace

bool InitializeV8Process(bool jitless) {
  bool ok = true;
  std::call_once(g_v8_init_once, [&]() {
#if defined(_WIN32)
    if (timeBeginPeriod(1) == TIMERR_NOERROR) {
      g_win_timer_period_set.store(true, std::memory_order_release);
    }
#endif
    if (jitless) {
      v8::V8::SetFlagsFromString("--jitless");
    }
    g_v8_platform = CreateV8Platform();
    v8::V8::InitializePlatform(g_v8_platform.get());
    ok = v8::V8::Initialize();
    if (ok) {
      g_array_buffer_allocator = v8::ArrayBuffer::Allocator::NewDefaultAllocator();
    }
    g_v8_initialized.store(ok, std::memory_order_release);
  });
  return g_v8_initialized.load(std::memory_order_acquire) && ok;
}

void ShutdownV8Process() {
  bool expected = false;
  if (!g_v8_disposed.compare_exchange_strong(expected, true)) return;
  GetCodecThreadPool().Shutdown();
  GetIoThreadPool().Shutdown();
  if (g_v8_initialized.load(std::memory_order_acquire)) {
    v8::V8::Dispose();
    v8::V8::DisposePlatform();
    g_v8_platform.reset();
    delete g_array_buffer_allocator;
    g_array_buffer_allocator = nullptr;
  }
#if defined(_WIN32)
  if (g_win_timer_period_set.exchange(false, std::memory_order_acq_rel)) {
    timeEndPeriod(1);
  }
#endif
}

v8::Platform* GetV8Platform() {
  return g_v8_platform.get();
}

double MonotonicNowMs() {
  auto now = std::chrono::steady_clock::now();
  return std::chrono::duration<double, std::milli>(now - g_process_epoch).count();
}

bool FillRandomBytes(uint8_t* dst, size_t len) {
  if (!dst || len == 0) return true;
#if defined(__APPLE__) || defined(__ANDROID__)
  arc4random_buf(dst, len);
  return true;
#elif defined(_WIN32)
  return BCryptGenRandom(nullptr,
                         dst,
                         static_cast<ULONG>(len),
                         BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0;
#else
  size_t offset = 0;
  while (offset < len) {
    ssize_t n = getrandom(dst + offset, len - offset, 0);
    if (n > 0) {
      offset += static_cast<size_t>(n);
      continue;
    }
    std::ifstream urandom("/dev/urandom", std::ios::binary);
    if (!urandom.is_open()) return false;
    urandom.read(reinterpret_cast<char*>(dst + offset), static_cast<std::streamsize>(len - offset));
    return urandom.good();
  }
  return true;
#endif
}

std::string FormatV8Exception(v8::Isolate* isolate,
                              v8::Local<v8::Context> context,
                              const v8::TryCatch& try_catch) {
  v8::HandleScope scope(isolate);
  std::ostringstream oss;
  v8::Local<v8::Value> exc = try_catch.Exception();
  v8::Local<v8::Message> msg = try_catch.Message();

  if (msg.IsEmpty()) {
    oss << ToUtf8(isolate, exc);
  } else {
    std::string filename = ToUtf8(isolate, msg->GetScriptOrigin().ResourceName());
    int line = msg->GetLineNumber(context).FromMaybe(-1);
    int col = msg->GetStartColumn(context).FromMaybe(-1);
    if (!filename.empty()) {
      oss << filename;
      if (line >= 0) oss << ":" << line;
      if (col >= 0) oss << ":" << (col + 1);
      oss << " - ";
    }
    oss << ToUtf8(isolate, msg->Get());
  }

  v8::Local<v8::Value> stack;
  if (try_catch.StackTrace(context).ToLocal(&stack) && stack->IsString()) {
    std::string stack_str = ToUtf8(isolate, stack);
    if (!stack_str.empty()) {
      oss << "\n" << stack_str;
    }
  }
  return oss.str();
}

namespace {

class ForgeaxSerializerDelegate final : public v8::ValueSerializer::Delegate {
 public:
  explicit ForgeaxSerializerDelegate(SerializedPayload* out) : out_(out) {}

  void ThrowDataCloneError(v8::Local<v8::String> message) override {
    v8::Isolate::GetCurrent()->ThrowException(v8::Exception::Error(message));
  }

  v8::Maybe<uint32_t> GetSharedArrayBufferId(
      v8::Isolate* /*isolate*/,
      v8::Local<v8::SharedArrayBuffer> shared_array_buffer) override {
    auto backing = shared_array_buffer->GetBackingStore();
    for (uint32_t i = 0; i < static_cast<uint32_t>(out_->shared_buffers.size()); ++i) {
      if (out_->shared_buffers[i].get() == backing.get()) {
        return v8::Just<uint32_t>(i);
      }
    }
    uint32_t id = static_cast<uint32_t>(out_->shared_buffers.size());
    out_->shared_buffers.push_back(std::move(backing));
    return v8::Just<uint32_t>(id);
  }

#ifdef FORGEAX_V8_ENABLE_WEBASSEMBLY
  v8::Maybe<uint32_t> GetWasmModuleTransferId(
      v8::Isolate* /*isolate*/,
      v8::Local<v8::WasmModuleObject> module) override {
    uint32_t id = static_cast<uint32_t>(out_->wasm_modules.size());
    out_->wasm_modules.push_back(module->GetCompiledModule());
    return v8::Just<uint32_t>(id);
  }
#endif

 private:
  SerializedPayload* out_;
};

class ForgeaxDeserializerDelegate final : public v8::ValueDeserializer::Delegate {
 public:
  explicit ForgeaxDeserializerDelegate(SerializedPayload* payload) : payload_(payload) {}

  v8::MaybeLocal<v8::SharedArrayBuffer> GetSharedArrayBufferFromId(
      v8::Isolate* isolate,
      uint32_t clone_id) override {
    if (clone_id >= payload_->shared_buffers.size()) {
      return v8::MaybeLocal<v8::SharedArrayBuffer>();
    }
    return v8::SharedArrayBuffer::New(isolate, payload_->shared_buffers[clone_id]);
  }

#ifdef FORGEAX_V8_ENABLE_WEBASSEMBLY
  v8::MaybeLocal<v8::WasmModuleObject> GetWasmModuleFromId(
      v8::Isolate* isolate,
      uint32_t transfer_id) override {
    if (transfer_id >= payload_->wasm_modules.size()) {
      return v8::MaybeLocal<v8::WasmModuleObject>();
    }
    return v8::WasmModuleObject::FromCompiledModule(isolate, payload_->wasm_modules[transfer_id]);
  }
#endif

 private:
  SerializedPayload* payload_;
};

}  // namespace

bool SerializeV8Payload(v8::Isolate* isolate,
                        v8::Local<v8::Context> context,
                        v8::Local<v8::Value> value,
                        v8::Local<v8::Value> transfer_list,
                        SerializedPayload* out) {
  out->bytes.clear();
  out->transferred_buffers.clear();
  out->shared_buffers.clear();
#ifdef FORGEAX_V8_ENABLE_WEBASSEMBLY
  out->wasm_modules.clear();
#endif

  ForgeaxSerializerDelegate delegate(out);
  v8::ValueSerializer serializer(isolate, &delegate);
  serializer.WriteHeader();

  std::vector<v8::Local<v8::ArrayBuffer>> to_detach;
  if (!transfer_list.IsEmpty() && transfer_list->IsArray()) {
    v8::Local<v8::Array> arr = transfer_list.As<v8::Array>();
    const uint32_t len = arr->Length();
    for (uint32_t i = 0; i < len; ++i) {
      v8::Local<v8::Value> item;
      if (!arr->Get(context, i).ToLocal(&item)) return false;
      if (item->IsArrayBuffer()) {
        v8::Local<v8::ArrayBuffer> ab = item.As<v8::ArrayBuffer>();
        if (!ab->IsDetachable()) {
          isolate->ThrowException(v8::Exception::TypeError(
              v8::String::NewFromUtf8Literal(isolate, "ArrayBuffer in transfer list is not detachable")));
          return false;
        }
        uint32_t id = static_cast<uint32_t>(out->transferred_buffers.size());
        serializer.TransferArrayBuffer(id, ab);
        out->transferred_buffers.push_back(ab->GetBackingStore());
        to_detach.push_back(ab);
      }
    }
  }

  if (!serializer.WriteValue(context, value).FromMaybe(false)) {
    out->transferred_buffers.clear();
    out->shared_buffers.clear();
    return false;
  }

  for (auto& ab : to_detach) {
    (void)ab->Detach(v8::Local<v8::Value>());
  }

  auto released = serializer.Release();
  if (released.first && released.second > 0) {
    out->bytes.assign(released.first, released.first + released.second);
  }
  if (released.first) std::free(released.first);
  return true;
}

v8::MaybeLocal<v8::Value> DeserializeV8Payload(v8::Isolate* isolate,
                                               v8::Local<v8::Context> context,
                                               SerializedPayload* payload) {
  ForgeaxDeserializerDelegate delegate(payload);
  v8::ValueDeserializer deserializer(isolate, payload->bytes.data(), payload->bytes.size(), &delegate);
  if (!deserializer.ReadHeader(context).FromMaybe(false)) {
    return v8::MaybeLocal<v8::Value>();
  }
  for (uint32_t i = 0; i < static_cast<uint32_t>(payload->transferred_buffers.size()); ++i) {
    v8::Local<v8::ArrayBuffer> ab =
        v8::ArrayBuffer::New(isolate, std::move(payload->transferred_buffers[i]));
    deserializer.TransferArrayBuffer(i, ab);
  }
  return deserializer.ReadValue(context);
}

bool SerializeV8Value(v8::Isolate* isolate,
                      v8::Local<v8::Context> context,
                      v8::Local<v8::Value> value,
                      std::vector<uint8_t>* out_bytes) {
  SerializedPayload payload;
  if (!SerializeV8Payload(isolate, context, value, v8::Local<v8::Value>(), &payload)) {
    return false;
  }
  *out_bytes = std::move(payload.bytes);
  return true;
}

v8::MaybeLocal<v8::Value> DeserializeV8Value(v8::Isolate* isolate,
                                             v8::Local<v8::Context> context,
                                             const uint8_t* data,
                                             size_t len) {
  v8::ValueDeserializer deserializer(isolate, data, len);
  if (!deserializer.ReadHeader(context).FromMaybe(false)) {
    return v8::MaybeLocal<v8::Value>();
  }
  return deserializer.ReadValue(context);
}

V8Host* V8Host::FromIsolate(v8::Isolate* isolate) {
  if (!isolate) return nullptr;
  return static_cast<V8Host*>(isolate->GetData(kHostDataSlot));
}

std::unique_ptr<V8Host> V8Host::Create(const HostConfig& config, std::string* out_error) {
  if (!InitializeV8Process(config.jitless)) {
    if (out_error) *out_error = "v8::V8::Initialize() failed (check V8 SDK ABI macros)";
    return nullptr;
  }
  std::unique_ptr<V8Host> host(new V8Host(config));
  if (!host->Initialize(out_error)) {
    return nullptr;
  }
  return host;
}

V8Host::V8Host(HostConfig config)
    : config_(std::move(config)), post_gate_(std::make_shared<HostPostGate>()) {
  post_gate_->host = this;
}

V8Host::~V8Host() {
  stop_requested_.store(true, std::memory_order_release);
  if (post_gate_) {
    std::lock_guard<std::mutex> lock(post_gate_->mu);
    post_gate_->host = nullptr;
  }
  if (worker_pool_) {
    worker_pool_->TerminateAll();
    worker_pool_.reset();
  }
  if (isolate_) {
    {
      v8::Isolate::Scope iso_scope(isolate_);
      v8::HandleScope hs(isolate_);
      if (gc_callbacks_installed_) {
        isolate_->RemoveGCPrologueCallback(&V8Host::OnGcPrologue);
        isolate_->RemoveGCEpilogueCallback(&V8Host::OnGcEpilogue);
        gc_callbacks_installed_ = false;
      }
      profiler_bridge_.Dispose(isolate_);
      if (inspector_ && !context_.IsEmpty()) {
        inspector_->ContextDestroyed(context_.Get(isolate_));
      }
      inspector_.reset();
      if (esm_loader_) {
        esm_loader_->ClearCache();
      }
      active_timers_.clear();
      raf_callbacks_.clear();
      pending_rejections_.clear();
      pending_bridge_calls_.clear();
      bridge_subscribers_.clear();
      pending_codec_calls_.clear();
      // Drain remaining V8 platform foreground tasks (e.g. incremental GC cleanup) before
      // disposing the Isolate so explicit shutdown always leaves a clean queue.
      FlushV8PlatformTasks();
      context_.Reset();
    }
    isolate_->Dispose();
    isolate_ = nullptr;
  }
  // Shared process-wide allocator lives until ShutdownV8Process() so transferred
  // ArrayBuffers and SharedArrayBuffers safely outlive their originating Worker Isolate.
  allocator_ = nullptr;
}

bool V8Host::Initialize(std::string* out_error) {
  // Mount VFS roots on main Isolate when explicitly configured.
  if (!config_.is_worker) {
    if (!config_.asset_root.empty()) {
      ForgeaxByteSlice s{
          reinterpret_cast<const uint8_t*>(config_.asset_root.data()),
          config_.asset_root.size(),
      };
      if (forgeax_io_mount_asset_root(s) != 0) {
        ForgeaxByteSlice err = forgeax_native_last_error();
        if (out_error) {
          *out_error = "forgeax_io_mount_asset_root failed: " +
                       std::string(reinterpret_cast<const char*>(err.ptr), err.len);
        }
        return false;
      }
    }
    if (!config_.data_root.empty()) {
      ForgeaxByteSlice s{
          reinterpret_cast<const uint8_t*>(config_.data_root.data()),
          config_.data_root.size(),
      };
      if (forgeax_io_mount_data_root(s) != 0) {
        ForgeaxByteSlice err = forgeax_native_last_error();
        if (out_error) {
          *out_error = "forgeax_io_mount_data_root failed: " +
                       std::string(reinterpret_cast<const char*>(err.ptr), err.len);
        }
        return false;
      }
    }
  }

  allocator_ = g_array_buffer_allocator;
  v8::Isolate::CreateParams params;
  params.array_buffer_allocator = allocator_;
#if defined(__APPLE__) && defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE
  // Pace V8's GC against a 1.5 GiB iOS budget (4 GB iPhones have ~2.05 GiB Jetsam limits)
  // so dead external ArrayBuffers from scene loads are reclaimed promptly before Jetsam.
  params.constraints.ConfigureDefaults(1536ULL * 1024 * 1024, 0);
#elif defined(__ANDROID__)
  // Pace V8's GC against a 3 GiB mobile footprint budget so dead external ArrayBuffers
  // from scene loads are reclaimed promptly instead of accumulating toward OS LMK limits.
  params.constraints.ConfigureDefaults(3ULL * 1024 * 1024 * 1024, 0);
#endif
  isolate_ = v8::Isolate::New(params);
  if (!isolate_) {
    if (out_error) *out_error = "v8::Isolate::New failed";
    return false;
  }

  isolate_->SetData(kHostDataSlot, this);
  isolate_->SetMicrotasksPolicy(v8::MicrotasksPolicy::kExplicit);
  isolate_->SetPromiseRejectCallback(&V8Host::OnPromiseReject);
  if (!config_.is_worker) {
    if (config_.pump_trace_threshold_ms > 0.0 && std::isfinite(config_.pump_trace_threshold_ms)) {
      SetPumpTraceThresholdMs(config_.pump_trace_threshold_ms);
    }
  }

  esm_loader_ = std::make_unique<EsmLoader>(this);
  esm_loader_->InstallHooks();

  if (!config_.is_worker) {
#if defined(__APPLE__)
    // Elevate main JS game thread QoS so macOS does not coalesce sub-2ms timers into 5ms
    // bursts or downclock Apple Silicon P-cores during short inter-frame waits.
    (void)pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
#endif
    worker_pool_ = std::make_unique<WorkerPool>(this, config_.max_workers);
  }

  v8::Isolate::Scope iso_scope(isolate_);
  v8::HandleScope hs(isolate_);
  v8::Local<v8::Context> ctx = v8::Context::New(isolate_);
  if (ctx.IsEmpty()) {
    if (out_error) *out_error = "v8::Context::New failed";
    return false;
  }
  context_.Reset(isolate_, ctx);
  v8::Context::Scope ctx_scope(ctx);

  // 1. Verify ABI_HASH and install generated Layer 1 C-ABI bindings on `globalThis.__forgeaxNative`.
  v8::Local<v8::Object> native_obj = v8::Object::New(isolate_);
  if (!InstallGeneratedBindings(isolate_, ctx, native_obj, config_.is_worker)) {
    const uint64_t runtime_hash = forgeax_native_abi_hash();
    char buf[256];
    std::snprintf(buf,
                  sizeof(buf),
                  "Layer 1 ABI_HASH mismatch: header=0x%016llx runtime=0x%016llx",
                  static_cast<unsigned long long>(FORGEAX_NATIVE_ABI_HASH),
                  static_cast<unsigned long long>(runtime_hash));
    if (out_error) *out_error = buf;
    return false;
  }
  InstallAsyncCodecBindings(ctx, native_obj);
  ctx->Global()
      ->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "__forgeaxNative"), native_obj)
      .Check();

  // 2. Install minimal Web/V8 Host primitives and `__forgeaxHost`.
  if (!InstallCoreGlobals(ctx) || !InstallHostObject(ctx) || !InstallBootstrapHelpers(ctx)) {
    if (out_error) *out_error = "Failed to install V8 Host globals";
    return false;
  }

  // 3. Optional V8 Inspector initialization.
  if (config_.enable_inspector && !config_.is_worker) {
    inspector_ = InspectorSession::Create(this, isolate_, ctx, config_.inspector_port);
  }

  return true;
}

void V8Host::InstallAsyncCodecBindings(v8::Local<v8::Context> ctx,
                                       v8::Local<v8::Object> native_obj) {
  auto set_fn = [&](const char* name, v8::FunctionCallback cb) {
    v8::Local<v8::Function> fn = v8::Function::New(ctx, cb).ToLocalChecked();
    native_obj->Set(ctx, v8::String::NewFromUtf8(isolate_, name).ToLocalChecked(), fn).Check();
  };
  set_fn("codecTranscodeKtx2Async", V8_CodecTranscodeKtx2Async);
  set_fn("codecUnpackNativeKtx2Async", V8_CodecUnpackNativeKtx2Async);
  set_fn("codecZstdDecompressAsync", V8_CodecZstdDecompressAsync);
  set_fn("codecDecodeMeshoptAsync", V8_CodecDecodeMeshoptAsync);
  set_fn("codecDecodeImageRgbaAsync", V8_CodecDecodeImageRgbaAsync);
  set_fn("codecResizeRgbaSync", V8_CodecResizeRgbaSync);
  set_fn("codecDecodeDracoAsync", V8_CodecDecodeDracoAsync);
  set_fn("ioReadAssetCandidatesAsync", V8_IoReadAssetCandidatesAsync);
}

uint64_t V8Host::RegisterPendingCodecCall(v8::Local<v8::Promise::Resolver> resolver) {
  const uint64_t id = next_codec_call_id_++;
  pending_codec_calls_[id].Reset(isolate_, resolver);
  return id;
}

bool V8Host::TakePendingCodecCall(uint64_t call_id,
                                  v8::Local<v8::Promise::Resolver>* out_resolver) {
  auto it = pending_codec_calls_.find(call_id);
  if (it == pending_codec_calls_.end()) return false;
  *out_resolver = it->second.Get(isolate_);
  pending_codec_calls_.erase(it);
  return true;
}

bool V8Host::InstallCoreGlobals(v8::Local<v8::Context> ctx) {
  v8::Local<v8::Object> global = ctx->Global();

  auto set_fn = [&](v8::Local<v8::Object> obj, const char* name, v8::FunctionCallback cb) {
    v8::Local<v8::Function> fn = v8::Function::New(ctx, cb).ToLocalChecked();
    obj->Set(ctx, v8::String::NewFromUtf8(isolate_, name).ToLocalChecked(), fn).Check();
  };

  set_fn(global, "setTimeout", V8_SetTimeout);
  set_fn(global, "clearTimeout", V8_ClearTimer);
  set_fn(global, "setInterval", V8_SetInterval);
  set_fn(global, "clearInterval", V8_ClearTimer);
  v8::Local<v8::Function> gc_fn = v8::Function::New(ctx, V8_Gc).ToLocalChecked();
  global->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "gc"), gc_fn).Check();
  global
      ->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "__forgeaxLowMemoryNotification"), gc_fn)
      .Check();
  set_fn(global, "queueMicrotask", V8_QueueMicrotask);
  set_fn(global, "requestAnimationFrame", V8_RequestAnimationFrame);
  set_fn(global, "cancelAnimationFrame", V8_CancelAnimationFrame);
  set_fn(global, "__v8Serialize", V8_Serialize);
  set_fn(global, "__v8Deserialize", V8_Deserialize);
  set_fn(global, "__forgeaxUtf8Decode", V8_Utf8Decode);
  set_fn(global, "__forgeaxUtf8Encode", V8_Utf8Encode);
  set_fn(global, "__forgeaxSetPumpTraceThresholdMs", V8_SetPumpTraceThresholdMs);
  set_fn(global, "__forgeaxGetPumpTraceSummary", V8_GetPumpTraceSummary);

  // console
  v8::Local<v8::Object> console_obj = v8::Object::New(isolate_);
  set_fn(console_obj, "log", V8_ConsoleLog);
  set_fn(console_obj, "info", V8_ConsoleLog);
  set_fn(console_obj, "debug", V8_ConsoleLog);
  set_fn(console_obj, "warn", V8_ConsoleWarn);
  set_fn(console_obj, "error", V8_ConsoleError);
  global->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "console"), console_obj).Check();

  // performance
  v8::Local<v8::Object> perf_obj = v8::Object::New(isolate_);
  set_fn(perf_obj, "now", V8_PerformanceNow);
  global->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "performance"), perf_obj).Check();

  // crypto
  v8::Local<v8::Object> crypto_obj = v8::Object::New(isolate_);
  set_fn(crypto_obj, "getRandomValues", V8_GetRandomValues);
  global->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "crypto"), crypto_obj).Check();

  return true;
}

bool V8Host::InstallHostObject(v8::Local<v8::Context> ctx) {
  v8::Local<v8::Object> host_obj = v8::Object::New(isolate_);

  auto set_fn = [&](const char* name, v8::FunctionCallback cb) {
    v8::Local<v8::Function> fn = v8::Function::New(ctx, cb).ToLocalChecked();
    host_obj->Set(ctx, v8::String::NewFromUtf8(isolate_, name).ToLocalChecked(), fn).Check();
  };

  host_obj
      ->Set(ctx,
            v8::String::NewFromUtf8Literal(isolate_, "platform"),
            v8::String::NewFromUtf8(isolate_, HostPlatformName()).ToLocalChecked())
      .Check();
  host_obj
      ->Set(ctx,
            v8::String::NewFromUtf8Literal(isolate_, "arch"),
            v8::String::NewFromUtf8(isolate_, HostArchName()).ToLocalChecked())
      .Check();
  unsigned int cores = std::thread::hardware_concurrency();
#if defined(__ANDROID__) || (defined(__APPLE__) && TARGET_OS_IPHONE)
  if (!config_.is_worker) {
    // Physical RAM is an observation, never a process allocation budget.
    double ram_bytes = 0;
#if defined(__ANDROID__)
    const long pages = sysconf(_SC_PHYS_PAGES);
    const long page_size = sysconf(_SC_PAGESIZE);
    if (pages > 0 && page_size > 0) ram_bytes = static_cast<double>(pages) * page_size;
#else
    uint64_t total = 0;
    size_t length = sizeof(total);
    if (sysctlbyname("hw.memsize", &total, &length, nullptr, 0) == 0) ram_bytes = total;
#endif
    if (ram_bytes > 0) {
      host_obj->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "memoryGiB"),
                    v8::Number::New(isolate_, ram_bytes / 1073741824.0)).Check();
    }
    host_obj->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "observedLogicalCores"),
                  v8::Integer::NewFromUnsigned(isolate_, cores)).Check();
  }
#endif
  if (cores == 0) cores = 2;
  host_obj
      ->Set(ctx,
            v8::String::NewFromUtf8Literal(isolate_, "hardwareConcurrency"),
            v8::Integer::NewFromUnsigned(isolate_, cores))
      .Check();
  host_obj
      ->Set(ctx,
            v8::String::NewFromUtf8Literal(isolate_, "isWorker"),
            v8::Boolean::New(isolate_, config_.is_worker))
      .Check();
  host_obj
      ->Set(ctx,
            v8::String::NewFromUtf8Literal(isolate_, "v8Version"),
            v8::String::NewFromUtf8(isolate_, v8::V8::GetVersion()).ToLocalChecked())
      .Check();
  std::string os_version = HostOsVersion();
  host_obj
      ->Set(ctx,
            v8::String::NewFromUtf8Literal(isolate_, "osVersion"),
            v8::String::NewFromUtf8(isolate_, os_version.c_str()).ToLocalChecked())
      .Check();
  std::string device_model = HostDeviceModel();
  if (!device_model.empty()) {
    host_obj
        ->Set(ctx,
              v8::String::NewFromUtf8Literal(isolate_, "deviceModel"),
              v8::String::NewFromUtf8(isolate_, device_model.c_str()).ToLocalChecked())
        .Check();
  }
  host_obj
      ->Set(ctx,
            v8::String::NewFromUtf8Literal(isolate_, "assetRoot"),
            v8::String::NewFromUtf8(isolate_, config_.asset_root.c_str()).ToLocalChecked())
      .Check();
  host_obj
      ->Set(ctx,
            v8::String::NewFromUtf8Literal(isolate_, "dataRoot"),
            v8::String::NewFromUtf8(isolate_, config_.data_root.c_str()).ToLocalChecked())
      .Check();
  v8::Local<v8::Array> args_arr =
      v8::Array::New(isolate_, static_cast<int>(config_.args.size()));
  for (size_t i = 0; i < config_.args.size(); ++i) {
    args_arr
        ->Set(ctx,
              static_cast<uint32_t>(i),
              v8::String::NewFromUtf8(isolate_, config_.args[i].c_str()).ToLocalChecked())
        .Check();
  }
  host_obj->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "args"), args_arr).Check();

  set_fn("nowMs", V8_PerformanceNow);
  set_fn("getRandomValues", V8_GetRandomValues);
  set_fn("requestExit", V8_RequestExit);
  set_fn("startCpuProfile", V8_StartCpuProfile);
  set_fn("stopCpuProfile", V8_StopCpuProfile);
  set_fn("startHeapProfile", V8_StartHeapProfile);
  set_fn("stopHeapProfile", V8_StopHeapProfile);
  set_fn("getHeapStatistics", V8_GetHeapStatistics);
  set_fn("getMemoryStats", V8_GetMemoryStats);
  if (!config_.is_worker) {
    set_fn("spawnWorker", V8_SpawnWorker);
    set_fn("bridgeHasPlugin", V8_BridgeHasPlugin);
    set_fn("bridgeInvoke", V8_BridgeInvoke);
    set_fn("bridgeSubscribe", V8_BridgeSubscribe);
  }

  ctx->Global()
      ->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "__forgeaxHost"), host_obj)
      .Check();
  return true;
}

bool V8Host::InstallBootstrapHelpers(v8::Local<v8::Context> ctx) {
  v8::TryCatch try_catch(isolate_);
  std::string bootstrap_src;
  for (const char* chunk : kBootstrapJsChunks) bootstrap_src += chunk;
  v8::Local<v8::String> src;
  if (!v8::String::NewFromUtf8(isolate_,
                               bootstrap_src.data(),
                               v8::NewStringType::kNormal,
                               static_cast<int>(bootstrap_src.size()))
           .ToLocal(&src)) {
    LogHostError("[forgeax-v8-host] bootstrap string alloc error",
                 FormatV8Exception(isolate_, ctx, try_catch));
    return false;
  }
  v8::Local<v8::Script> script;
  if (!v8::Script::Compile(ctx, src).ToLocal(&script)) {
    LogHostError("[forgeax-v8-host] bootstrap compile error",
                 FormatV8Exception(isolate_, ctx, try_catch));
    return false;
  }
  if (script->Run(ctx).IsEmpty()) {
    LogHostError("[forgeax-v8-host] bootstrap run error",
                 FormatV8Exception(isolate_, ctx, try_catch));
    return false;
  }

  // Install single-authority Rust Canvas2D OffscreenCanvas + Path2D + ImageData + ImageBitmap.
  v8::Local<v8::String> canvas_src;
  if (!v8::String::NewFromUtf8(isolate_,
                               reinterpret_cast<const char*>(kOffscreenCanvasBootstrapJsBytes),
                               v8::NewStringType::kNormal,
                               static_cast<int>(kOffscreenCanvasBootstrapJsLen))
           .ToLocal(&canvas_src)) {
    return false;
  }
  v8::Local<v8::Script> canvas_script;
  if (!v8::Script::Compile(ctx, canvas_src).ToLocal(&canvas_script)) {
    LogHostError("[forgeax-v8-host] offscreen canvas bootstrap compile error",
                 FormatV8Exception(isolate_, ctx, try_catch));
    return false;
  }
  if (canvas_script->Run(ctx).IsEmpty()) {
    LogHostError("[forgeax-v8-host] offscreen canvas bootstrap run error",
                 FormatV8Exception(isolate_, ctx, try_catch));
    return false;
  }
  return true;
}

bool V8Host::RunModuleFile(const std::string& specifier, std::string* out_error) {
  v8::Isolate::Scope iso_scope(isolate_);
  v8::HandleScope hs(isolate_);
  v8::Local<v8::Context> ctx = context_.Get(isolate_);
  v8::Context::Scope ctx_scope(ctx);

  v8::Local<v8::Value> eval_result;
  if (!esm_loader_->LoadAndEvaluateFile(ctx, specifier, out_error).ToLocal(&eval_result)) {
    return false;
  }

  PerformMicrotaskCheckpointAndCheckRejections();

  if (eval_result->IsPromise()) {
    v8::Local<v8::Promise> promise = eval_result.As<v8::Promise>();
    while (promise->State() == v8::Promise::kPending && !IsStopping()) {
      PumpOnce(/*wait_if_idle=*/true, /*max_wait_ms=*/20);
    }
    if (promise->State() == v8::Promise::kRejected) {
      v8::Local<v8::Value> reason = promise->Result();
      std::string msg = FormatConsoleValue(isolate_, ctx, reason);
      if (out_error) *out_error = "Module evaluation rejected: " + msg;
      return false;
    }
  }
  return true;
}

bool V8Host::RunModuleSource(const std::string& source_code,
                             const std::string& resource_name,
                             std::string* out_error) {
  v8::Isolate::Scope iso_scope(isolate_);
  v8::HandleScope hs(isolate_);
  v8::Local<v8::Context> ctx = context_.Get(isolate_);
  v8::Context::Scope ctx_scope(ctx);

  v8::Local<v8::Value> eval_result;
  if (!esm_loader_->CompileAndEvaluateSource(ctx, source_code, resource_name, out_error)
           .ToLocal(&eval_result)) {
    return false;
  }

  PerformMicrotaskCheckpointAndCheckRejections();

  if (eval_result->IsPromise()) {
    v8::Local<v8::Promise> promise = eval_result.As<v8::Promise>();
    while (promise->State() == v8::Promise::kPending && !IsStopping()) {
      PumpOnce(/*wait_if_idle=*/true, /*max_wait_ms=*/20);
    }
    if (promise->State() == v8::Promise::kRejected) {
      std::string msg = FormatConsoleValue(isolate_, ctx, promise->Result());
      if (out_error) *out_error = "Module evaluation rejected: " + msg;
      return false;
    }
  }
  return true;
}

bool V8Host::RunClassicScript(const std::string& source_code,
                              const std::string& resource_name,
                              std::string* out_error) {
  v8::Isolate::Scope iso_scope(isolate_);
  v8::HandleScope hs(isolate_);
  v8::Local<v8::Context> ctx = context_.Get(isolate_);
  v8::Context::Scope ctx_scope(ctx);
  v8::TryCatch try_catch(isolate_);

  v8::Local<v8::String> v8_src =
      v8::String::NewFromUtf8(isolate_,
                              source_code.data(),
                              v8::NewStringType::kNormal,
                              static_cast<int>(source_code.size()))
          .ToLocalChecked();
  v8::Local<v8::String> v8_name =
      v8::String::NewFromUtf8(isolate_,
                              resource_name.data(),
                              v8::NewStringType::kNormal,
                              static_cast<int>(resource_name.size()))
          .ToLocalChecked();
  v8::ScriptOrigin origin(v8_name);

  v8::Local<v8::Script> script;
  if (!v8::Script::Compile(ctx, v8_src, &origin).ToLocal(&script)) {
    if (out_error) *out_error = FormatV8Exception(isolate_, ctx, try_catch);
    return false;
  }
  if (script->Run(ctx).IsEmpty()) {
    if (out_error) *out_error = FormatV8Exception(isolate_, ctx, try_catch);
    return false;
  }
  PerformMicrotaskCheckpointAndCheckRejections();
  return true;
}

void V8Host::PostTask(std::function<void(V8Host&)> task) {
  {
    std::lock_guard<std::mutex> lock(queue_mutex_);
    pending_tasks_.push_back(PendingTask{std::move(task), -1});
  }
  queue_cv_.notify_one();
}

void V8Host::PostCoalescedTouchMove(int64_t pointer_id, std::function<void(V8Host&)> task) {
  {
    std::lock_guard<std::mutex> lock(queue_mutex_);
    for (auto it = pending_tasks_.rbegin(); it != pending_tasks_.rend(); ++it) {
      if (it->coalesced_touch_move_pointer_id < 0) {
        // Non-move tasks (down/up/cancel/lifecycle/etc.) act as ordering barriers.
        break;
      }
      if (it->coalesced_touch_move_pointer_id == pointer_id) {
        it->fn = std::move(task);
        return;
      }
    }
    pending_tasks_.push_back(PendingTask{std::move(task), pointer_id});
  }
  queue_cv_.notify_one();
}

void V8Host::NotifyVsync(int64_t frame_time_nanos) {
  has_os_vsync_.store(true, std::memory_order_release);
  last_vsync_nanos_.store(frame_time_nanos, std::memory_order_release);
  vsync_pending_.store(true, std::memory_order_release);
  queue_cv_.notify_one();
}

void V8Host::NotifyMemoryPressureCritical() {
  PostTask([](V8Host& host) {
    if (!host.isolate_) return;
    host.DrainExternalMemoryAdjustments();
    host.isolate_->MemoryPressureNotification(v8::MemoryPressureLevel::kCritical);
    host.DrainExternalMemoryAdjustments();
    PurgeNativeAllocator();
  });
}

void V8Host::DrainExternalMemoryAdjustments() {
  if (!isolate_ || !external_freed_bytes_) return;
  int64_t freed = external_freed_bytes_->exchange(0, std::memory_order_relaxed);
  if (freed > 0) {
    isolate_->AdjustAmountOfExternalAllocatedMemory(-freed);
  }
}

void V8Host::RequestStop() {
  stop_requested_.store(true, std::memory_order_release);
  queue_cv_.notify_all();
}

uint64_t V8Host::ScheduleTimer(v8::Local<v8::Function> cb,
                               double delay_ms,
                               bool is_interval,
                               std::vector<v8::Local<v8::Value>> extra_args) {
  uint64_t id = next_timer_id_++;
  TimerEntry entry;
  entry.id = id;
  entry.fire_at_ms = MonotonicNowMs() + delay_ms;
  entry.interval_ms = is_interval ? std::max(1.0, delay_ms) : 0.0;
  entry.is_interval = is_interval;
  timer_heap_.push(entry);
  TimerRecord rec;
  rec.callback.Reset(isolate_, cb);
  rec.args.reserve(extra_args.size());
  for (auto& a : extra_args) {
    rec.args.emplace_back(isolate_, a);
  }
  active_timers_.emplace(id, std::move(rec));
  return id;
}

void V8Host::CancelTimer(uint64_t id) {
  active_timers_.erase(id);
}

uint64_t V8Host::ScheduleAnimationFrame(v8::Local<v8::Function> cb) {
  uint64_t id = next_raf_id_++;
  raf_callbacks_.emplace_back(id, v8::Global<v8::Function>(isolate_, cb));
  return id;
}

void V8Host::CancelAnimationFrame(uint64_t id) {
  cancelled_rafs_.insert(id);
}

uint64_t V8Host::RegisterBridgeSubscriber(v8::Local<v8::Function> listener) {
  uint64_t id = next_bridge_sub_id_++;
  bridge_subscribers_[id].Reset(isolate_, listener);
  return id;
}

void V8Host::UnregisterBridgeSubscriber(uint64_t sub_id) {
  bridge_subscribers_.erase(sub_id);
}

v8::Local<v8::Promise> V8Host::InvokeBridgeFromJs(const std::string& plugin,
                                                  const std::string& method,
                                                  const std::string& payload_json,
                                                  std::vector<uint8_t> transfer_bytes) {
  v8::Local<v8::Context> ctx = context_.Get(isolate_);
  v8::Local<v8::Promise::Resolver> resolver = v8::Promise::Resolver::New(ctx).ToLocalChecked();
  v8::Local<v8::Promise> promise = resolver->GetPromise();

  if (!config_.bridge.invoke) {
    v8::Local<v8::Object> res = v8::Object::New(isolate_);
    res->Set(ctx, v8::String::NewFromUtf8Literal(isolate_, "ok"), v8::Boolean::New(isolate_, false))
        .Check();
    res->Set(ctx,
             v8::String::NewFromUtf8Literal(isolate_, "errorCode"),
             v8::String::NewFromUtf8Literal(isolate_, "bridge-plugin-unavailable"))
        .Check();
    res->Set(ctx,
             v8::String::NewFromUtf8Literal(isolate_, "errorMessage"),
             v8::String::NewFromUtf8Literal(isolate_, "NativeBridge transport is not attached"))
        .Check();
    resolver->Resolve(ctx, res).Check();
    return promise;
  }

  uint64_t call_id = next_bridge_call_id_++;
  pending_bridge_calls_[call_id].Reset(isolate_, resolver);
  config_.bridge.invoke(call_id, plugin, method, payload_json, std::move(transfer_bytes));
  return promise;
}

void V8Host::ResolveBridgeCall(uint64_t call_id, BridgeCallResult result) {
  PostTask([call_id, res = std::move(result)](V8Host& host) {
    auto it = host.pending_bridge_calls_.find(call_id);
    if (it == host.pending_bridge_calls_.end()) return;
    v8::Isolate* iso = host.isolate_;
    v8::HandleScope hs(iso);
    v8::Local<v8::Context> ctx = host.context_.Get(iso);
    v8::Context::Scope cs(ctx);

    v8::Local<v8::Promise::Resolver> resolver = it->second.Get(iso);
    host.pending_bridge_calls_.erase(it);

    v8::Local<v8::Object> obj = v8::Object::New(iso);
    obj->Set(ctx, v8::String::NewFromUtf8Literal(iso, "ok"), v8::Boolean::New(iso, res.ok))
        .Check();
    if (!res.value_json.empty()) {
      obj->Set(ctx,
               v8::String::NewFromUtf8Literal(iso, "valueJson"),
               v8::String::NewFromUtf8(iso,
                                       res.value_json.data(),
                                       v8::NewStringType::kNormal,
                                       static_cast<int>(res.value_json.size()))
                   .ToLocalChecked())
          .Check();
    }
    if (!res.error_code.empty()) {
      obj->Set(ctx,
               v8::String::NewFromUtf8Literal(iso, "errorCode"),
               v8::String::NewFromUtf8(iso,
                                       res.error_code.data(),
                                       v8::NewStringType::kNormal,
                                       static_cast<int>(res.error_code.size()))
                   .ToLocalChecked())
          .Check();
    }
    if (!res.error_message.empty()) {
      obj->Set(ctx,
               v8::String::NewFromUtf8Literal(iso, "errorMessage"),
               v8::String::NewFromUtf8(iso,
                                       res.error_message.data(),
                                       v8::NewStringType::kNormal,
                                       static_cast<int>(res.error_message.size()))
                   .ToLocalChecked())
          .Check();
    }
    resolver->Resolve(ctx, obj).Check();
  });
}

namespace {

int64_t ExtractCoalescableTouchMovePointerId(const std::string& plugin,
                                             const std::string& event_name,
                                             const std::string& payload_json) {
  if (plugin != "forgeax.input" || event_name != "touch" || payload_json.empty()) {
    return -1;
  }
  const size_t action_key = payload_json.find("\"action\"");
  if (action_key == std::string::npos) return -1;
  size_t pos = payload_json.find(':', action_key + 8);
  if (pos == std::string::npos) return -1;
  ++pos;
  while (pos < payload_json.size() &&
         (payload_json[pos] == ' ' || payload_json[pos] == '\t')) {
    ++pos;
  }
  if (payload_json.compare(pos, 6, "\"move\"") != 0) return -1;

  const size_t pid_key = payload_json.find("\"pointerId\"");
  if (pid_key == std::string::npos) return -1;
  pos = payload_json.find(':', pid_key + 11);
  if (pos == std::string::npos) return -1;
  ++pos;
  while (pos < payload_json.size() &&
         (payload_json[pos] == ' ' || payload_json[pos] == '\t')) {
    ++pos;
  }
  if (pos >= payload_json.size() || payload_json[pos] < '0' || payload_json[pos] > '9') {
    return -1;
  }
  char* end = nullptr;
  const long long parsed = std::strtoll(payload_json.c_str() + pos, &end, 10);
  if (end == payload_json.c_str() + pos || parsed < 0) return -1;
  return static_cast<int64_t>(parsed);
}

}  // namespace

// Snapshot listeners only on the owning thread. A callback can change the subscription set.
void V8Host::DeliverBridgeEvent(v8::Local<v8::Context> ctx, v8::Local<v8::String> plugin,
                                v8::Local<v8::String> name, v8::Local<v8::Value> payload) {
  auto* iso = isolate_;
  v8::TryCatch tc(iso);
  auto ev = v8::Object::New(iso);
  ev->Set(ctx, v8::String::NewFromUtf8Literal(iso, "plugin"), plugin).Check();
  ev->Set(ctx, v8::String::NewFromUtf8Literal(iso, "event"), name).Check();
  ev->Set(ctx, v8::String::NewFromUtf8Literal(iso, "payload"), payload).Check();

  std::vector<v8::Local<v8::Function>> listeners;
  listeners.reserve(bridge_subscribers_.size());
  for (auto& kv : bridge_subscribers_) {
    listeners.push_back(kv.second.Get(iso));
  }
  v8::Local<v8::Value> argv[1] = {ev};
  for (auto& fn : listeners) {
    (void)fn->Call(ctx, ctx->Global(), 1, argv);
    if (tc.HasCaught()) {
      LogHostError("[forgeax-bridge] subscriber exception",
                   FormatV8Exception(iso, ctx, tc));
      tc.Reset();
    }
  }
}

// Keep Android samples numeric until after coalescing. The UI thread never enters V8.
void V8Host::EmitTouch(TouchAction phase, int32_t pointer_id, float x, float y, float density) {
  auto task = [phase, pointer_id, x, y, density](V8Host& host) {
    if (host.bridge_subscribers_.empty()) return;
    auto* iso = host.isolate_;
    v8::HandleScope hs(iso);
    auto ctx = host.context_.Get(iso);
    v8::Context::Scope cs(ctx);
    v8::Local<v8::String> action;
    switch (phase) {
      case TouchAction::Down: action = v8::String::NewFromUtf8Literal(iso, "down"); break;
      case TouchAction::Up: action = v8::String::NewFromUtf8Literal(iso, "up"); break;
      case TouchAction::Move: action = v8::String::NewFromUtf8Literal(iso, "move"); break;
      case TouchAction::Cancel: action = v8::String::NewFromUtf8Literal(iso, "cancel"); break;
    }
    const double scale = density > 0 ? density : 1.0;
    auto payload = v8::Object::New(iso);
    auto set = [&](auto& key, v8::Local<v8::Value> value) {
      payload->CreateDataProperty(ctx, v8::String::NewFromUtf8Literal(iso, key), value).Check();
    };
    set("action", action);
    set("pointerId", v8::Integer::New(iso, pointer_id));
    set("x", v8::Number::New(iso, x));
    set("y", v8::Number::New(iso, y));
    set("logicalX", v8::Number::New(iso, x / scale));
    set("logicalY", v8::Number::New(iso, y / scale));
    host.DeliverBridgeEvent(ctx, v8::String::NewFromUtf8Literal(iso, "forgeax.input"),
                            v8::String::NewFromUtf8Literal(iso, "touch"), payload);
  };
  if (phase == TouchAction::Move) {
    PostCoalescedTouchMove(pointer_id, std::move(task));
  } else {
    PostTask(std::move(task));
  }
}

void V8Host::EmitBridgeEvent(const std::string& plugin,
                             const std::string& event_name,
                             const std::string& payload_json) {
  const int64_t touch_move_pid =
      ExtractCoalescableTouchMovePointerId(plugin, event_name, payload_json);
  auto task = [plugin, event_name, payload_json](V8Host& host) {
    if (host.bridge_subscribers_.empty()) return;
    v8::Isolate* iso = host.isolate_;
    v8::HandleScope hs(iso);
    v8::Local<v8::Context> ctx = host.context_.Get(iso);
    v8::Context::Scope cs(ctx);
    v8::TryCatch tc(iso);

    v8::Local<v8::Value> parsed = v8::Null(iso);
    if (!payload_json.empty()) {
      v8::Local<v8::String> jstr =
          v8::String::NewFromUtf8(iso,
                                  payload_json.data(),
                                  v8::NewStringType::kNormal,
                                  static_cast<int>(payload_json.size()))
              .ToLocalChecked();
      if (!v8::JSON::Parse(ctx, jstr).ToLocal(&parsed)) {
        tc.Reset();
        parsed = jstr;
      }
    }
    auto string = [iso](const std::string& value) {
      return v8::String::NewFromUtf8(iso, value.data(), v8::NewStringType::kNormal,
                                     static_cast<int>(value.size())).ToLocalChecked();
    };
    host.DeliverBridgeEvent(ctx, string(plugin), string(event_name), parsed);
  };
  if (touch_move_pid >= 0) {
    PostCoalescedTouchMove(touch_move_pid, std::move(task));
  } else {
    PostTask(std::move(task));
  }
}

void V8Host::OnPromiseReject(v8::PromiseRejectMessage message) {
  v8::Isolate* isolate = v8::Isolate::GetCurrent();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host) return;
  v8::HandleScope hs(isolate);
  v8::Local<v8::Context> ctx = host->context_.Get(isolate);

  if (message.GetEvent() == v8::kPromiseRejectWithNoHandler) {
    PendingRejection rec;
    rec.promise.Reset(isolate, message.GetPromise());
    rec.message = FormatConsoleValue(isolate, ctx, message.GetValue());
    host->pending_rejections_.push_back(std::move(rec));
  } else if (message.GetEvent() == v8::kPromiseHandlerAddedAfterReject) {
    v8::Local<v8::Promise> handled = message.GetPromise();
    host->pending_rejections_.erase(
        std::remove_if(host->pending_rejections_.begin(),
                       host->pending_rejections_.end(),
                       [&](const PendingRejection& r) { return r.promise.Get(isolate) == handled; }),
        host->pending_rejections_.end());
  }
}

void V8Host::SetPumpTraceThresholdMs(double threshold_ms) {
  if (!std::isfinite(threshold_ms) || threshold_ms <= 0.0) {
    pump_trace_threshold_ms_ = 0.0;
    return;
  }
  pump_trace_threshold_ms_ = threshold_ms;
  pump_trace_summary_ = PumpTraceSummary{};
  if (isolate_ && !gc_callbacks_installed_) {
    isolate_->AddGCPrologueCallback(&V8Host::OnGcPrologue);
    isolate_->AddGCEpilogueCallback(&V8Host::OnGcEpilogue);
    gc_callbacks_installed_ = true;
  }
}

std::string V8Host::GetPumpTraceSummaryJson() const {
  char buf[512];
  std::snprintf(
      buf,
      sizeof(buf),
      "{\"thresholdMs\":%.2f,\"slowPumps\":%llu,\"maxPumpMs\":%.2f,\"maxActiveMs\":%.2f,"
      "\"sumExtMemMs\":%.2f,\"sumV8PlatMs\":%.2f,\"sumXThreadMs\":%.2f,\"sumVsyncMs\":%.2f,"
      "\"sumTimersMs\":%.2f,\"sumMicroMs\":%.2f,\"sumWaitMs\":%.2f,\"sumGcMs\":%.2f,"
      "\"gcCount\":%llu}",
      pump_trace_threshold_ms_,
      static_cast<unsigned long long>(pump_trace_summary_.slow_pumps),
      pump_trace_summary_.max_pump_ms,
      pump_trace_summary_.max_active_ms,
      pump_trace_summary_.sum_ext_mem_ms,
      pump_trace_summary_.sum_v8_plat_ms,
      pump_trace_summary_.sum_xthread_ms,
      pump_trace_summary_.sum_vsync_ms,
      pump_trace_summary_.sum_timers_ms,
      pump_trace_summary_.sum_micro_ms,
      pump_trace_summary_.sum_wait_ms,
      pump_trace_summary_.sum_gc_ms,
      static_cast<unsigned long long>(pump_trace_summary_.gc_count));
  return std::string(buf);
}

void V8Host::OnGcPrologue(v8::Isolate* isolate, v8::GCType type, v8::GCCallbackFlags) {
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || host->pump_trace_threshold_ms_ <= 0.0) return;
  host->gc_in_progress_ = true;
  host->gc_start_ms_ = MonotonicNowMs();
  host->current_pump_gc_mask_ |= static_cast<uint32_t>(type);
}

void V8Host::OnGcEpilogue(v8::Isolate* isolate, v8::GCType type, v8::GCCallbackFlags) {
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || !host->gc_in_progress_) return;
  host->gc_in_progress_ = false;
  const double dt = std::max(0.0, MonotonicNowMs() - host->gc_start_ms_);
  host->current_pump_gc_ms_ += dt;
  host->current_pump_gc_count_ += 1;
  host->current_pump_gc_mask_ |= static_cast<uint32_t>(type);
}

void V8Host::DrainCrossThreadTasks(PumpTraceSample* trace) {
  std::deque<PendingTask> batch;
  {
    std::lock_guard<std::mutex> lock(queue_mutex_);
    batch.swap(pending_tasks_);
  }
  if (trace) {
    trace->xthread_n = static_cast<uint32_t>(batch.size());
  }
  for (auto& item : batch) {
    if (IsStopping()) break;
    if (trace) {
      const double t0 = MonotonicNowMs();
      item.fn(*this);
      const double dt = MonotonicNowMs() - t0;
      if (dt > trace->xthread_max_ms) trace->xthread_max_ms = dt;
    } else {
      item.fn(*this);
    }
  }
}

void V8Host::FireDueTimers(PumpTraceSample* trace) {
  if (timer_heap_.empty()) return;
  const double now = MonotonicNowMs();
  v8::HandleScope hs(isolate_);
  v8::Local<v8::Context> ctx = context_.Get(isolate_);
  v8::Context::Scope cs(ctx);

  while (!timer_heap_.empty() && timer_heap_.top().fire_at_ms <= now) {
    TimerEntry entry = timer_heap_.top();
    timer_heap_.pop();
    auto it = active_timers_.find(entry.id);
    if (it == active_timers_.end()) continue;

    v8::Local<v8::Function> fn = it->second.callback.Get(isolate_);
    std::vector<v8::Local<v8::Value>> argv;
    argv.reserve(it->second.args.size());
    for (const auto& g : it->second.args) {
      argv.push_back(g.Get(isolate_));
    }
    if (entry.is_interval) {
      entry.fire_at_ms = now + entry.interval_ms;
      timer_heap_.push(entry);
    } else {
      active_timers_.erase(it);
    }

    const double t0 = trace ? MonotonicNowMs() : 0.0;
    v8::TryCatch tc(isolate_);
    (void)fn->Call(ctx,
                   ctx->Global(),
                   static_cast<int>(argv.size()),
                   argv.empty() ? nullptr : argv.data());
    if (tc.HasCaught()) {
      LogHostError("[forgeax-v8-host] uncaught timer exception",
                   FormatV8Exception(isolate_, ctx, tc));
    }
    const double t1 = trace ? MonotonicNowMs() : 0.0;
    PerformMicrotaskCheckpointAndCheckRejections();
    if (trace) {
      const double t2 = MonotonicNowMs();
      const double cb_dt = t1 - t0;
      const double micro_dt = t2 - t1;
      const double total_dt = t2 - t0;
      trace->timers_n += 1;
      trace->timers_cb_ms += cb_dt;
      trace->timers_micro_ms += micro_dt;
      if (total_dt > trace->top_timer_ms) {
        trace->top_timer_ms = total_dt;
        std::string name = ToUtf8(isolate_, fn->GetName());
        if (name.empty()) {
          name = ToUtf8(isolate_, fn->GetInferredName());
        }
        if (name.empty()) name = "<anon>";
        std::string res = ToUtf8(isolate_, fn->GetScriptOrigin().ResourceName());
        const size_t slash = res.find_last_of("/\\");
        if (slash != std::string::npos) res = res.substr(slash + 1);
        if (res.empty()) res = "<eval>";
        const int line = fn->GetScriptLineNumber();
        char desc[192];
        if (entry.is_interval) {
          std::snprintf(desc, sizeof(desc), "%s@%s:%d[interval:%.0fms]",
                        name.c_str(), res.c_str(), line >= 0 ? line + 1 : 0, entry.interval_ms);
        } else {
          std::snprintf(desc, sizeof(desc), "%s@%s:%d[timeout]",
                        name.c_str(), res.c_str(), line >= 0 ? line + 1 : 0);
        }
        trace->top_timer_desc = desc;
      }
    }
    if (IsStopping()) break;
  }
}

void V8Host::FireVsyncCallbacks(PumpTraceSample* trace) {
  if (raf_callbacks_.empty()) {
    vsync_pending_.store(false, std::memory_order_release);
    return;
  }
  const double now = MonotonicNowMs();
  bool should_fire = vsync_pending_.exchange(false, std::memory_order_acq_rel);
  if (!should_fire && !has_os_vsync_.load(std::memory_order_acquire)) {
    // Desktop / headless fallback cadence phase-locked to 60 Hz (16.6667 ms) when no OS
    // Choreographer/CADisplayLink drives VSync, avoiding beat-frequency skips against 60fps caps.
    constexpr double kFallbackFrameIntervalMs = 1000.0 / 60.0;
    if (last_raf_fire_ms_ == 0.0 || (now - last_raf_fire_ms_) >= kFallbackFrameIntervalMs) {
      should_fire = true;
    }
  }
  if (!should_fire) return;
  last_raf_fire_ms_ = now;

  std::vector<std::pair<uint64_t, v8::Global<v8::Function>>> batch;
  batch.swap(raf_callbacks_);
  if (trace) {
    trace->vsync_n = static_cast<uint32_t>(batch.size());
  }

  v8::HandleScope hs(isolate_);
  v8::Local<v8::Context> ctx = context_.Get(isolate_);
  v8::Context::Scope cs(ctx);
  v8::Local<v8::Value> argv[1] = {v8::Number::New(isolate_, MonotonicNowMs())};

  for (auto& item : batch) {
    if (cancelled_rafs_.erase(item.first) > 0) continue;
    v8::TryCatch tc(isolate_);
    (void)item.second.Get(isolate_)->Call(ctx, ctx->Global(), 1, argv);
    if (tc.HasCaught()) {
      LogHostError("[forgeax-v8-host] uncaught rAF exception",
                   FormatV8Exception(isolate_, ctx, tc));
    }
  }
  cancelled_rafs_.clear();
  PerformMicrotaskCheckpointAndCheckRejections();
}

void V8Host::PerformMicrotaskCheckpointAndCheckRejections() {
  isolate_->PerformMicrotaskCheckpoint();
  if (!pending_rejections_.empty()) {
    std::vector<PendingRejection> unhandled;
    unhandled.swap(pending_rejections_);
    for (const auto& rej : unhandled) {
      ++unhandled_rejections_;
      LogHostError("[forgeax-v8-host] UnhandledPromiseRejection", rej.message);
    }
  }
}

bool V8Host::HasPendingWorkLocked() const {
  return !pending_tasks_.empty() || vsync_pending_.load(std::memory_order_acquire);
}

bool V8Host::HasPendingWork() {
  if (has_more_v8_platform_tasks_ || !active_timers_.empty() || !pending_bridge_calls_.empty() ||
      !pending_codec_calls_.empty() || !raf_callbacks_.empty()) {
    return true;
  }
  if (worker_pool_ && worker_pool_->ActiveCount() > 0) {
    return true;
  }
  std::lock_guard<std::mutex> lock(queue_mutex_);
  return HasPendingWorkLocked();
}

void V8Host::FlushV8PlatformTasks() {
  if (!isolate_) return;
  v8::Isolate::Scope iso_scope(isolate_);
  v8::HandleScope hs(isolate_);
  if (!context_.IsEmpty()) {
    v8::Context::Scope cs(context_.Get(isolate_));
    while (v8::platform::PumpMessageLoop(GetV8Platform(), isolate_)) {
    }
  } else {
    while (v8::platform::PumpMessageLoop(GetV8Platform(), isolate_)) {
    }
  }
  has_more_v8_platform_tasks_ = false;
}

void V8Host::PumpOnce(bool wait_if_idle, int max_wait_ms) {
  v8::Isolate::Scope iso_scope(isolate_);
  v8::HandleScope hs(isolate_);
  v8::Local<v8::Context> ctx = context_.Get(isolate_);
  v8::Context::Scope cs(ctx);

  const bool tracing = pump_trace_threshold_ms_ > 0.0;
  PumpTraceSample sample;
  PumpTraceSample* trace = tracing ? &sample : nullptr;
  if (tracing) {
    current_pump_gc_ms_ = 0.0;
    current_pump_gc_count_ = 0;
    current_pump_gc_mask_ = 0;
  }

  auto finish_trace = [&]() {
    if (!tracing) return;
    const double active_ms = sample.ext_mem_ms + sample.v8_plat_ms + sample.xthread_ms +
                             sample.vsync_ms + sample.timers_ms + sample.micro_ms;
    const double total_ms = active_ms + sample.wait_ms;
    if (active_ms < pump_trace_threshold_ms_ &&
        sample.wait_ms < pump_trace_threshold_ms_ + 20.0) {
      return;
    }
    pump_trace_summary_.slow_pumps += 1;
    if (total_ms > pump_trace_summary_.max_pump_ms) pump_trace_summary_.max_pump_ms = total_ms;
    if (active_ms > pump_trace_summary_.max_active_ms) {
      pump_trace_summary_.max_active_ms = active_ms;
    }
    pump_trace_summary_.sum_ext_mem_ms += sample.ext_mem_ms;
    pump_trace_summary_.sum_v8_plat_ms += sample.v8_plat_ms;
    pump_trace_summary_.sum_xthread_ms += sample.xthread_ms;
    pump_trace_summary_.sum_vsync_ms += sample.vsync_ms;
    pump_trace_summary_.sum_timers_ms += sample.timers_ms;
    pump_trace_summary_.sum_micro_ms += sample.micro_ms;
    pump_trace_summary_.sum_wait_ms += sample.wait_ms;
    pump_trace_summary_.sum_gc_ms += current_pump_gc_ms_;
    pump_trace_summary_.gc_count += current_pump_gc_count_;

    char line[512];
    std::snprintf(
        line,
        sizeof(line),
        "total=%.2fms active=%.2fms extMem=%.2f v8Plat=%.2f(n=%u) "
        "xThread=%.2f(n=%u,max=%.2f) vsync=%.2f(n=%u) "
        "timers=%.2f(n=%u,cb=%.2f,micro=%.2f,top=%.2f:%s) micro=%.2f wait=%.2f "
        "gc=%.2f(n=%u,mask=0x%x)",
        total_ms,
        active_ms,
        sample.ext_mem_ms,
        sample.v8_plat_ms,
        sample.v8_plat_n,
        sample.xthread_ms,
        sample.xthread_n,
        sample.xthread_max_ms,
        sample.vsync_ms,
        sample.vsync_n,
        sample.timers_ms,
        sample.timers_n,
        sample.timers_cb_ms,
        sample.timers_micro_ms,
        sample.top_timer_ms,
        sample.top_timer_desc.empty() ? "-" : sample.top_timer_desc.c_str(),
        sample.micro_ms,
        sample.wait_ms,
        current_pump_gc_ms_,
        current_pump_gc_count_,
        current_pump_gc_mask_);
    LogHostInfo("[forgeax-v8-host] PUMP_SLOW", line);
  };

  // 0. Reclaim freed external BackingStore byte accounting on the owning Isolate thread.
  double t0 = tracing ? MonotonicNowMs() : 0.0;
  DrainExternalMemoryAdjustments();
  if (tracing) {
    const double t1 = MonotonicNowMs();
    sample.ext_mem_ms = t1 - t0;
    t0 = t1;
  }

  // 1. Pump V8 platform foreground tasks (WASM compilation, incremental GC steps, etc.)
  //    with a strict per-pump time budget. On large heaps, V8's IncrementalMarkingJob
  //    executes micro-steps and immediately re-posts itself thousands of times; draining it
  //    unbounded turns cooperative incremental marking into a 60-75ms Stop-The-World freeze.
  constexpr double kV8PlatformPumpBudgetMs = 1.5;
  const double plat_start_ms = tracing ? t0 : MonotonicNowMs();
  bool plat_budget_exceeded = false;
  while (v8::platform::PumpMessageLoop(GetV8Platform(), isolate_)) {
    if (tracing) sample.v8_plat_n += 1;
    if ((MonotonicNowMs() - plat_start_ms) >= kV8PlatformPumpBudgetMs) {
      plat_budget_exceeded = true;
      break;
    }
  }
  has_more_v8_platform_tasks_ = plat_budget_exceeded;
  if (tracing) {
    const double t1 = MonotonicNowMs();
    sample.v8_plat_ms = t1 - t0;
    t0 = t1;
  }

  // 2. Drain cross-thread posted tasks (Workers, NativeBridge, OS lifecycle).
  DrainCrossThreadTasks(trace);
  if (tracing) {
    const double t1 = MonotonicNowMs();
    sample.xthread_ms = t1 - t0;
    t0 = t1;
  }

  // 3. Fire VSync rAF callbacks if signaled (or emulate 60Hz tick on desktop when rAF queued).
  FireVsyncCallbacks(trace);
  if (tracing) {
    const double t1 = MonotonicNowMs();
    sample.vsync_ms = t1 - t0;
    t0 = t1;
  }

  // 4. Fire due timers from min-heap.
  FireDueTimers(trace);
  if (tracing) {
    const double t1 = MonotonicNowMs();
    sample.timers_ms = t1 - t0;
    t0 = t1;
  }

  // 5. Run V8 microtasks & report any unhandled promise rejections.
  PerformMicrotaskCheckpointAndCheckRejections();
  if (tracing) {
    const double t1 = MonotonicNowMs();
    sample.micro_ms = t1 - t0;
    t0 = t1;
  }

  if (!wait_if_idle || IsStopping() || plat_budget_exceeded) {
    finish_trace();
    return;
  }

  // Compute sleep duration until next timer or max_wait_ms.
  double wait_exact_ms = static_cast<double>(max_wait_ms);
  if (!timer_heap_.empty()) {
    const double delta = timer_heap_.top().fire_at_ms - MonotonicNowMs();
    if (delta <= 0.0) {
      finish_trace();
      return;
    }
    wait_exact_ms = std::min(wait_exact_ms, delta);
  }
  if (!raf_callbacks_.empty() && !vsync_pending_.load(std::memory_order_acquire)) {
    // Phase-lock desktop fallback sleep to the remaining interval until next 60 Hz deadline
    // rather than sleeping a flat 16ms after frame work finishes.
    constexpr double kFallbackFrameIntervalMs = 1000.0 / 60.0;
    const double remaining = last_raf_fire_ms_ == 0.0
        ? 0.0
        : (last_raf_fire_ms_ + kFallbackFrameIntervalMs) - MonotonicNowMs();
    if (remaining <= 0.0) {
      finish_trace();
      return;
    }
    wait_exact_ms = std::min(wait_exact_ms, remaining);
  }
  if (wait_exact_ms <= 0.0) {
    finish_trace();
    return;
  }

#if defined(__APPLE__) && TARGET_OS_OSX
  // macOS kernel timer coalescing stretches pthread_cond_timedwait(1..2ms) to ~5.0ms and
  // triggers Apple Silicon P-core DVFS downclocking. Yield-wait sub-2ms deadlines precisely
  // while still breaking out immediately on cross-thread work or VSync arrival.
  if (wait_exact_ms <= 2.0) {
    const double deadline_ms = MonotonicNowMs() + wait_exact_ms;
    while (MonotonicNowMs() < deadline_ms) {
      if (stop_requested_.load(std::memory_order_acquire) ||
          vsync_pending_.load(std::memory_order_acquire)) {
        break;
      }
      {
        std::lock_guard<std::mutex> lock(queue_mutex_);
        if (HasPendingWorkLocked()) break;
      }
      std::this_thread::yield();
    }
    if (tracing) sample.wait_ms = MonotonicNowMs() - t0;
    finish_trace();
    return;
  }
#endif

  const int wait_ms = std::max(1, static_cast<int>(std::ceil(wait_exact_ms)));
  {
    std::unique_lock<std::mutex> lock(queue_mutex_);
    queue_cv_.wait_for(lock, std::chrono::milliseconds(wait_ms), [&]() {
      return stop_requested_.load(std::memory_order_acquire) || HasPendingWorkLocked();
    });
  }
  if (tracing) sample.wait_ms = MonotonicNowMs() - t0;
  finish_trace();
}

void V8Host::RunUntilIdle() {
  while (!IsStopping()) {
    PumpOnce(/*wait_if_idle=*/false, 0);
    if (!HasPendingWork()) break;
    PumpOnce(/*wait_if_idle=*/true, 25);
  }
}

void V8Host::RunEventLoop() {
  while (!IsStopping()) {
    PumpOnce(/*wait_if_idle=*/true, 16);
  }
}

}  // namespace forgeax::v8host
