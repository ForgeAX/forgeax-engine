// AUTO-GENERATED from schema/native-abi.schema.json — DO NOT EDIT BY HAND.
// Run `node packages/native-runtime/codegen/generate.mjs` to regenerate.
// ABI_HASH: 0x31bb05006a874002

#include "binding_v8_generated.h"
#include "forgeax_native.h"
#include "v8_host.h"

#include <atomic>
#include <cstdint>
#include <cstring>
#include <memory>
#include <string>

namespace forgeax::v8host {
namespace {

struct OwnedBytesDeleterState {
  void* release_ctx;
  size_t byte_length;
  std::weak_ptr<std::atomic<int64_t>> freed_counter;
};

void ThrowLastNativeError(v8::Isolate* isolate, const char* fn_name) {
  ForgeaxByteSlice err = forgeax_native_last_error();
  std::string msg = std::string(fn_name) + ": ";
  if (err.ptr && err.len > 0) {
    msg.append(reinterpret_cast<const char*>(err.ptr), err.len);
  } else {
    msg.append("native call failed");
  }
  isolate->ThrowException(v8::Exception::Error(
      v8::String::NewFromUtf8(isolate, msg.data(), v8::NewStringType::kNormal, static_cast<int>(msg.size())).ToLocalChecked()));
}

struct ByteSliceArg {
  static constexpr size_t kStackCap = 256;
  uint8_t stack_buf[kStackCap];
  ForgeaxByteSlice slice{nullptr, 0};

  bool Extract(v8::Isolate* isolate, v8::Local<v8::Value> val) {
    if (val.IsEmpty() || val->IsNullOrUndefined()) {
      slice = {nullptr, 0};
      return true;
    }
    if (val->IsArrayBufferView()) {
      auto view = val.As<v8::ArrayBufferView>();
      const size_t len = view->ByteLength();
      if (len == 0) {
        slice = {nullptr, 0};
        return true;
      }
      if (!view->HasBuffer() && len <= kStackCap) {
        const size_t copied = view->CopyContents(stack_buf, len);
        slice = {stack_buf, copied};
        return true;
      }
      const auto* base = static_cast<const uint8_t*>(view->Buffer()->Data());
      slice = {base ? base + view->ByteOffset() : nullptr, base ? len : 0};
      return true;
    }
    if (val->IsArrayBuffer()) {
      auto ab = val.As<v8::ArrayBuffer>();
      const size_t len = ab->ByteLength();
      const auto* base = static_cast<const uint8_t*>(ab->Data());
      slice = {base, base ? len : 0};
      return true;
    }
    isolate->ThrowException(v8::Exception::TypeError(
        v8::String::NewFromUtf8Literal(isolate, "Expected Uint8Array or ArrayBuffer")));
    return false;
  }
};

struct Utf8SliceArg {
  static constexpr size_t kStackCap = 512;
  char stack_buf[kStackCap];
  std::string heap_buf;
  ForgeaxByteSlice slice{nullptr, 0};

  bool Extract(v8::Isolate* isolate, v8::Local<v8::Context> ctx, v8::Local<v8::Value> val) {
    if (val.IsEmpty() || val->IsNullOrUndefined()) {
      slice = {nullptr, 0};
      return true;
    }
    v8::Local<v8::String> str;
    if (val->IsString()) {
      str = val.As<v8::String>();
    } else if (!val->ToString(ctx).ToLocal(&str)) {
      return false;
    }
    const size_t len = str->Utf8LengthV2(isolate);
    if (len == 0) {
      slice = {nullptr, 0};
      return true;
    }
    char* dst = nullptr;
    if (len <= kStackCap) {
      dst = stack_buf;
    } else {
      heap_buf.resize(len);
      dst = heap_buf.data();
    }
    str->WriteUtf8V2(isolate, dst, len, v8::String::WriteFlags::kReplaceInvalidUtf8);
    slice = {reinterpret_cast<const uint8_t*>(dst), len};
    return true;
  }
};

inline uint32_t FastToU32(v8::Local<v8::Context> ctx, v8::Local<v8::Value> val) {
  if (val->IsUint32()) return val.As<v8::Uint32>()->Value();
  return val->Uint32Value(ctx).FromMaybe(0);
}

inline int32_t FastToI32(v8::Local<v8::Context> ctx, v8::Local<v8::Value> val) {
  if (val->IsInt32()) return val.As<v8::Int32>()->Value();
  return val->Int32Value(ctx).FromMaybe(0);
}

inline double FastToF64(v8::Local<v8::Context> ctx, v8::Local<v8::Value> val) {
  if (val->IsNumber()) return val.As<v8::Number>()->Value();
  return val->NumberValue(ctx).FromMaybe(0.0);
}

bool ExtractU64(v8::Isolate* isolate, v8::Local<v8::Context> /*ctx*/, v8::Local<v8::Value> val, uint64_t* out) {
  if (val->IsBigInt()) {
    bool lossless = false;
    *out = val.As<v8::BigInt>()->Uint64Value(&lossless);
    return true;
  }
  if (val->IsNumber()) {
    double d = val.As<v8::Number>()->Value();
    *out = d >= 0.0 ? static_cast<uint64_t>(d) : 0;
    return true;
  }
  isolate->ThrowException(v8::Exception::TypeError(
      v8::String::NewFromUtf8Literal(isolate, "Expected BigInt or number handle")));
  return false;
}

// Zero-copy External BackingStore backed by Rust Arc<Vec<u8>> with symmetric external memory accounting.
v8::Local<v8::Uint8Array> WrapOwnedBytesZeroCopy(v8::Isolate* isolate, ForgeaxOwnedBytes owned) {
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
  auto* state = new OwnedBytesDeleterState{owned.release_ctx, len, std::move(counter)};
  std::unique_ptr<v8::BackingStore> backing = v8::ArrayBuffer::NewBackingStore(
      owned.ptr,
      len,
      [](void* /*data*/, size_t /*length*/, void* deleter_data) {
        auto* st = static_cast<OwnedBytesDeleterState*>(deleter_data);
        if (auto c = st->freed_counter.lock()) {
          c->fetch_add(static_cast<int64_t>(st->byte_length), std::memory_order_relaxed);
        }
        if (st->release_ctx) {
          forgeax_native_bytes_release(st->release_ctx);
        }
        // Safe on background GC threads: never touches v8::Isolate directly.
        delete st;
      },
      state);
  auto ab = v8::ArrayBuffer::New(isolate, std::move(backing));
  return v8::Uint8Array::New(ab, 0, len);
}

void V8_runtime_version(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_runtime_version(&out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "runtime_version"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_runtime_features_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_runtime_features_json(&out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "runtime_features_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_runtime_configure(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_config_json;
  if (!s_config_json.Extract(isolate, ctx, args[0])) return;
  int32_t rc = forgeax_runtime_configure(s_config_json.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "runtime_configure"); return; }
}

void V8_kernel_create(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint32_t a_max_in_flight = FastToU32(ctx, args[0]);
  Utf8SliceArg s_window_options_json;
  if (!s_window_options_json.Extract(isolate, ctx, args[1])) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_kernel_create(a_max_in_flight, s_window_options_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_create"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_create_offscreen(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_kernel_create_offscreen(a_kernel, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_create_offscreen"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_import_offscreen_texture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint64_t a_source = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_source)) return;
  uint32_t a_texture = FastToU32(ctx, args[2]);
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_import_offscreen_texture(a_kernel, a_source, a_texture, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_import_offscreen_texture"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_dispose(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  int32_t rc = forgeax_kernel_dispose(a_kernel);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_dispose"); return; }
}

void V8_kernel_poll_window_events(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_poll_window_events(a_kernel, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_poll_window_events"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_kernel_resize_window(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_width = FastToU32(ctx, args[1]);
  uint32_t a_height = FastToU32(ctx, args[2]);
  int32_t rc = forgeax_kernel_resize_window(a_kernel, a_width, a_height);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_resize_window"); return; }
}

void V8_kernel_window_facts_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_window_facts_json(a_kernel, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_window_facts_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_kernel_set_window_fullscreen(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint8_t a_enabled = args[1]->BooleanValue(isolate) ? 1u : 0u;
  uint8_t out_val = 0;
  int32_t rc = forgeax_kernel_set_window_fullscreen(a_kernel, a_enabled, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_set_window_fullscreen"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_kernel_request_redraw(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  int32_t rc = forgeax_kernel_request_redraw(a_kernel);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_request_redraw"); return; }
}

void V8_kernel_set_pointer_lock(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint8_t a_locked = args[1]->BooleanValue(isolate) ? 1u : 0u;
  uint8_t out_val = 0;
  int32_t rc = forgeax_kernel_set_pointer_lock(a_kernel, a_locked, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_set_pointer_lock"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_kernel_set_ime_area(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint8_t a_has_area = args[1]->BooleanValue(isolate) ? 1u : 0u;
  double a_x = FastToF64(ctx, args[2]);
  double a_y = FastToF64(ctx, args[3]);
  double a_w = FastToF64(ctx, args[4]);
  double a_h = FastToF64(ctx, args[5]);
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_set_ime_area(a_kernel, a_has_area, a_x, a_y, a_w, a_h, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_set_ime_area"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_create_mesh(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  Utf8SliceArg s_desc_json;
  if (!s_desc_json.Extract(isolate, ctx, args[1])) return;
  ByteSliceArg b_vertex_bytes;
  if (!b_vertex_bytes.Extract(isolate, args[2])) return;
  ByteSliceArg b_index_bytes;
  if (!b_index_bytes.Extract(isolate, args[3])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_mesh(a_kernel, s_desc_json.slice, b_vertex_bytes.slice, b_index_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_create_mesh"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_set_mesh_external_vertex_buffer(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  uint32_t a_buffer_id = FastToU32(ctx, args[2]);
  int32_t rc = forgeax_kernel_set_mesh_external_vertex_buffer(a_kernel, a_id, a_buffer_id);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_set_mesh_external_vertex_buffer"); return; }
}

void V8_kernel_update_mesh_vertices(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[2])) return;
  int32_t rc = forgeax_kernel_update_mesh_vertices(a_kernel, a_id, b_bytes.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_update_mesh_vertices"); return; }
}

void V8_kernel_update_mesh_indices(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[2])) return;
  uint32_t a_byte_offset = FastToU32(ctx, args[3]);
  int32_t rc = forgeax_kernel_update_mesh_indices(a_kernel, a_id, b_bytes.slice, a_byte_offset);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_update_mesh_indices"); return; }
}

void V8_kernel_update_mesh_submeshes(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  Utf8SliceArg s_submeshes_json;
  if (!s_submeshes_json.Extract(isolate, ctx, args[2])) return;
  int32_t rc = forgeax_kernel_update_mesh_submeshes(a_kernel, a_id, s_submeshes_json.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_update_mesh_submeshes"); return; }
}

void V8_kernel_destroy_mesh(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  int32_t rc = forgeax_kernel_destroy_mesh(a_kernel, a_id);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_destroy_mesh"); return; }
}

void V8_kernel_create_texture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  Utf8SliceArg s_desc_json;
  if (!s_desc_json.Extract(isolate, ctx, args[1])) return;
  ByteSliceArg b_initial_bytes;
  if (!b_initial_bytes.Extract(isolate, args[2])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_texture(a_kernel, s_desc_json.slice, b_initial_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_create_texture"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_destroy_texture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  int32_t rc = forgeax_kernel_destroy_texture(a_kernel, a_id);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_destroy_texture"); return; }
}

void V8_kernel_create_dynamic_texture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_width = FastToU32(ctx, args[1]);
  uint32_t a_height = FastToU32(ctx, args[2]);
  uint32_t a_format_code = FastToU32(ctx, args[3]);
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_dynamic_texture(a_kernel, a_width, a_height, a_format_code, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_create_dynamic_texture"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_upload_dynamic_texture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  uint32_t a_revision = FastToU32(ctx, args[2]);
  uint32_t a_width = FastToU32(ctx, args[3]);
  uint32_t a_height = FastToU32(ctx, args[4]);
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[5])) return;
  uint8_t a_async_upload = args[6]->BooleanValue(isolate) ? 1u : 0u;
  uint8_t out_val = 0;
  int32_t rc = forgeax_kernel_upload_dynamic_texture(a_kernel, a_id, a_revision, a_width, a_height, b_bytes.slice, a_async_upload, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_upload_dynamic_texture"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_kernel_destroy_dynamic_texture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  int32_t rc = forgeax_kernel_destroy_dynamic_texture(a_kernel, a_id);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_destroy_dynamic_texture"); return; }
}

void V8_kernel_create_buffer(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  Utf8SliceArg s_desc_json;
  if (!s_desc_json.Extract(isolate, ctx, args[1])) return;
  ByteSliceArg b_initial_bytes;
  if (!b_initial_bytes.Extract(isolate, args[2])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_buffer(a_kernel, s_desc_json.slice, b_initial_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_create_buffer"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_write_buffer(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  uint32_t a_offset = FastToU32(ctx, args[2]);
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[3])) return;
  int32_t rc = forgeax_kernel_write_buffer(a_kernel, a_id, a_offset, b_bytes.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_write_buffer"); return; }
}

void V8_kernel_destroy_buffer(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  int32_t rc = forgeax_kernel_destroy_buffer(a_kernel, a_id);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_destroy_buffer"); return; }
}

void V8_kernel_create_sampler(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  Utf8SliceArg s_desc_json;
  if (!s_desc_json.Extract(isolate, ctx, args[1])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_sampler(a_kernel, s_desc_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_create_sampler"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_destroy_sampler(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  int32_t rc = forgeax_kernel_destroy_sampler(a_kernel, a_id);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_destroy_sampler"); return; }
}

void V8_kernel_register_shader_program(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  Utf8SliceArg s_desc_json;
  if (!s_desc_json.Extract(isolate, ctx, args[1])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_register_shader_program(a_kernel, s_desc_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_register_shader_program"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_destroy_shader_program(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  int32_t rc = forgeax_kernel_destroy_shader_program(a_kernel, a_id);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_destroy_shader_program"); return; }
}

void V8_kernel_create_material(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  Utf8SliceArg s_desc_json;
  if (!s_desc_json.Extract(isolate, ctx, args[1])) return;
  ByteSliceArg b_param_bytes;
  if (!b_param_bytes.Extract(isolate, args[2])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_material(a_kernel, s_desc_json.slice, b_param_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_create_material"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_update_material_params(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  ByteSliceArg b_param_bytes;
  if (!b_param_bytes.Extract(isolate, args[2])) return;
  int32_t rc = forgeax_kernel_update_material_params(a_kernel, a_id, b_param_bytes.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_update_material_params"); return; }
}

void V8_kernel_destroy_material(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  int32_t rc = forgeax_kernel_destroy_material(a_kernel, a_id);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_destroy_material"); return; }
}

void V8_kernel_set_skin_joints(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_slot_offset = FastToU32(ctx, args[1]);
  ByteSliceArg b_joint_bytes;
  if (!b_joint_bytes.Extract(isolate, args[2])) return;
  int32_t rc = forgeax_kernel_set_skin_joints(a_kernel, a_slot_offset, b_joint_bytes.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_set_skin_joints"); return; }
}

void V8_kernel_supports_scene_4bgl(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_kernel_supports_scene_4bgl(a_kernel, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_supports_scene_4bgl"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_kernel_commit_scene_delta(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[1])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_commit_scene_delta(a_kernel, b_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_commit_scene_delta"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_begin_frame(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint64_t a_frame_id = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_frame_id)) return;
  uint32_t a_width = FastToU32(ctx, args[2]);
  uint32_t a_height = FastToU32(ctx, args[3]);
  int32_t rc = forgeax_kernel_begin_frame(a_kernel, a_frame_id, a_width, a_height);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_begin_frame"); return; }
}

void V8_kernel_cull_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  ByteSliceArg b_view_proj_bytes;
  if (!b_view_proj_bytes.Extract(isolate, args[1])) return;
  double a_cam_x = FastToF64(ctx, args[2]);
  double a_cam_y = FastToF64(ctx, args[3]);
  double a_cam_z = FastToF64(ctx, args[4]);
  uint32_t a_layer_mask = FastToU32(ctx, args[5]);
  uint32_t a_flags = FastToU32(ctx, args[6]);
  double a_lod_bias = FastToF64(ctx, args[7]);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_cull_json(a_kernel, b_view_proj_bytes.slice, a_cam_x, a_cam_y, a_cam_z, a_layer_mask, a_flags, a_lod_bias, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_cull_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_kernel_submit_frame_sync_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  ByteSliceArg b_cmd_bytes;
  if (!b_cmd_bytes.Extract(isolate, args[1])) return;
  ByteSliceArg b_uniform_bytes;
  if (!b_uniform_bytes.Extract(isolate, args[2])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_submit_frame_sync_json(a_kernel, b_cmd_bytes.slice, b_uniform_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_submit_frame_sync_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_kernel_enqueue_frame(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint64_t a_frame_id = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_frame_id)) return;
  uint32_t a_width = FastToU32(ctx, args[2]);
  uint32_t a_height = FastToU32(ctx, args[3]);
  ByteSliceArg b_culls_bytes;
  if (!b_culls_bytes.Extract(isolate, args[4])) return;
  ByteSliceArg b_cmd_bytes;
  if (!b_cmd_bytes.Extract(isolate, args[5])) return;
  ByteSliceArg b_uniform_bytes;
  if (!b_uniform_bytes.Extract(isolate, args[6])) return;
  ByteSliceArg b_delta_bytes;
  if (!b_delta_bytes.Extract(isolate, args[7])) return;
  int32_t rc = forgeax_kernel_enqueue_frame(a_kernel, a_frame_id, a_width, a_height, b_culls_bytes.slice, b_cmd_bytes.slice, b_uniform_bytes.slice, b_delta_bytes.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_enqueue_frame"); return; }
}

void V8_kernel_finish_frame_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint8_t a_wait = args[1]->BooleanValue(isolate) ? 1u : 0u;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_finish_frame_json(a_kernel, a_wait, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_finish_frame_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_kernel_submit_pipelined_frame_async(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint64_t a_frame_id = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_frame_id)) return;
  uint32_t a_width = FastToU32(ctx, args[2]);
  uint32_t a_height = FastToU32(ctx, args[3]);
  ByteSliceArg b_delta_bytes;
  if (!b_delta_bytes.Extract(isolate, args[4])) return;
  ByteSliceArg b_culls_bytes;
  if (!b_culls_bytes.Extract(isolate, args[5])) return;
  ByteSliceArg b_cmd_bytes;
  if (!b_cmd_bytes.Extract(isolate, args[6])) return;
  ByteSliceArg b_uniform_bytes;
  if (!b_uniform_bytes.Extract(isolate, args[7])) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_kernel_submit_pipelined_frame_async(a_kernel, a_frame_id, a_width, a_height, b_delta_bytes.slice, b_culls_bytes.slice, b_cmd_bytes.slice, b_uniform_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_submit_pipelined_frame_async"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_readback_pool_texture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_slot_id = FastToU32(ctx, args[1]);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_readback_pool_texture(a_kernel, a_slot_id, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_readback_pool_texture"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_kernel_readback_buffer(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_buf_id = FastToU32(ctx, args[1]);
  uint32_t a_offset = FastToU32(ctx, args[2]);
  uint32_t a_size = FastToU32(ctx, args[3]);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_readback_buffer(a_kernel, a_buf_id, a_offset, a_size, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_readback_buffer"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_kernel_begin_read_buffer(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_buf_id = FastToU32(ctx, args[1]);
  uint32_t a_size = FastToU32(ctx, args[2]);
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_begin_read_buffer(a_kernel, a_buf_id, a_size, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_begin_read_buffer"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_poll_read_buffer(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_ticket_id = FastToU32(ctx, args[1]);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_poll_read_buffer(a_kernel, a_ticket_id, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_poll_read_buffer"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_kernel_readback_ticket(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_ticket_id = FastToU32(ctx, args[1]);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_readback_ticket(a_kernel, a_ticket_id, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_readback_ticket"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_kernel_flush(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  int32_t rc = forgeax_kernel_flush(a_kernel);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_flush"); return; }
}

void V8_kernel_trim_pool_textures(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_kernel_trim_pool_textures(a_kernel, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_trim_pool_textures"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_recover_device(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_kernel_recover_device(a_kernel, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_recover_device"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_stats_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_stats_json(a_kernel, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_stats_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_kernel_set_pass_labels(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  Utf8SliceArg s_labels_json;
  if (!s_labels_json.Extract(isolate, ctx, args[1])) return;
  int32_t rc = forgeax_kernel_set_pass_labels(a_kernel, s_labels_json.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_set_pass_labels"); return; }
}

void V8_kernel_enable_pass_timing(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_max_passes = FastToU32(ctx, args[1]);
  uint32_t a_max_frames = FastToU32(ctx, args[2]);
  uint8_t out_val = 0;
  int32_t rc = forgeax_kernel_enable_pass_timing(a_kernel, a_max_passes, a_max_frames, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_enable_pass_timing"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_kernel_take_pass_timing_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_take_pass_timing_json(a_kernel, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_take_pass_timing_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_kernel_arm_rhi_capture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  Utf8SliceArg s_options_json;
  if (!s_options_json.Extract(isolate, ctx, args[1])) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_kernel_arm_rhi_capture(a_kernel, s_options_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_arm_rhi_capture"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_take_rhi_capture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint64_t a_capture_id = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_capture_id)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_take_rhi_capture(a_kernel, a_capture_id, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_take_rhi_capture"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_rhi_replay_open(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ByteSliceArg b_tape_bytes;
  if (!b_tape_bytes.Extract(isolate, args[0])) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_rhi_replay_open(b_tape_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "rhi_replay_open"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_rhi_replay_info_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_rhi_replay_info_json(a_session, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "rhi_replay_info_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_rhi_replay_read_resources(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  Utf8SliceArg s_request_json;
  if (!s_request_json.Extract(isolate, ctx, args[1])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_rhi_replay_read_resources(a_session, s_request_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "rhi_replay_read_resources"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_rhi_replay_time_frame(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  Utf8SliceArg s_options_json;
  if (!s_options_json.Extract(isolate, ctx, args[1])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_rhi_replay_time_frame(a_session, s_options_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "rhi_replay_time_frame"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_rhi_replay_close(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  int32_t rc = forgeax_rhi_replay_close(a_session);
  if (rc != 0) { ThrowLastNativeError(isolate, "rhi_replay_close"); return; }
}

void V8_canvas2d_create(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint32_t a_width = FastToU32(ctx, args[0]);
  uint32_t a_height = FastToU32(ctx, args[1]);
  uint64_t out_val = 0;
  int32_t rc = forgeax_canvas2d_create(a_width, a_height, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "canvas2d_create"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_canvas2d_dispose(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_canvas = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_canvas)) return;
  int32_t rc = forgeax_canvas2d_dispose(a_canvas);
  if (rc != 0) { ThrowLastNativeError(isolate, "canvas2d_dispose"); return; }
}

void V8_canvas2d_flush_commands(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_canvas = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_canvas)) return;
  ByteSliceArg b_cmd_bytes;
  if (!b_cmd_bytes.Extract(isolate, args[1])) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_canvas2d_flush_commands(a_canvas, b_cmd_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "canvas2d_flush_commands"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_canvas2d_measure_text(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_canvas = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_canvas)) return;
  Utf8SliceArg s_text;
  if (!s_text.Extract(isolate, ctx, args[1])) return;
  double out_val = 0.0;
  int32_t rc = forgeax_canvas2d_measure_text(a_canvas, s_text.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "canvas2d_measure_text"); return; }
  args.GetReturnValue().Set(v8::Number::New(isolate, out_val));
}

void V8_canvas2d_get_image_data(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_canvas = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_canvas)) return;
  int32_t a_sx = FastToI32(ctx, args[1]);
  int32_t a_sy = FastToI32(ctx, args[2]);
  uint32_t a_sw = FastToU32(ctx, args[3]);
  uint32_t a_sh = FastToU32(ctx, args[4]);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_canvas2d_get_image_data(a_canvas, a_sx, a_sy, a_sw, a_sh, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "canvas2d_get_image_data"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_canvas2d_put_image_data(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_canvas = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_canvas)) return;
  ByteSliceArg b_rgba;
  if (!b_rgba.Extract(isolate, args[1])) return;
  uint32_t a_w = FastToU32(ctx, args[2]);
  uint32_t a_h = FastToU32(ctx, args[3]);
  int32_t a_dx = FastToI32(ctx, args[4]);
  int32_t a_dy = FastToI32(ctx, args[5]);
  int32_t rc = forgeax_canvas2d_put_image_data(a_canvas, b_rgba.slice, a_w, a_h, a_dx, a_dy);
  if (rc != 0) { ThrowLastNativeError(isolate, "canvas2d_put_image_data"); return; }
}

void V8_canvas2d_encode_png_data_url(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_canvas = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_canvas)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_canvas2d_encode_png_data_url(a_canvas, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "canvas2d_encode_png_data_url"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_canvas2d_upload_to_kernel(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_canvas = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_canvas)) return;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_kernel)) return;
  uint32_t a_tex_id = FastToU32(ctx, args[2]);
  uint32_t a_revision = FastToU32(ctx, args[3]);
  uint64_t a_last_uploaded_rev = 0;
  if (!ExtractU64(isolate, ctx, args[4], &a_last_uploaded_rev)) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_canvas2d_upload_to_kernel(a_canvas, a_kernel, a_tex_id, a_revision, a_last_uploaded_rev, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "canvas2d_upload_to_kernel"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_ui_create(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_html;
  if (!s_html.Extract(isolate, ctx, args[0])) return;
  uint32_t a_width = FastToU32(ctx, args[1]);
  uint32_t a_height = FastToU32(ctx, args[2]);
  double a_scale = FastToF64(ctx, args[3]);
  ByteSliceArg b_font_bytes;
  if (!b_font_bytes.Extract(isolate, args[4])) return;
  Utf8SliceArg s_font_family;
  if (!s_font_family.Extract(isolate, ctx, args[5])) return;
  Utf8SliceArg s_base_url;
  if (!s_base_url.Extract(isolate, ctx, args[6])) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_ui_create(s_html.slice, a_width, a_height, a_scale, b_font_bytes.slice, s_font_family.slice, s_base_url.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_create"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_ui_dispose(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  int32_t rc = forgeax_ui_dispose(a_doc);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_dispose"); return; }
}

void V8_ui_add_font(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  ByteSliceArg b_font_bytes;
  if (!b_font_bytes.Extract(isolate, args[1])) return;
  Utf8SliceArg s_family_name;
  if (!s_family_name.Extract(isolate, ctx, args[2])) return;
  int32_t rc = forgeax_ui_add_font(a_doc, b_font_bytes.slice, s_family_name.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_add_font"); return; }
}

void V8_ui_resource_response(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint32_t a_id = FastToU32(ctx, args[1]);
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[2])) return;
  int32_t rc = forgeax_ui_resource_response(a_doc, a_id, b_bytes.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_resource_response"); return; }
}

void V8_ui_batch_geometry(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  ByteSliceArg b_node_ids_bytes;
  if (!b_node_ids_bytes.Extract(isolate, args[1])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ui_batch_geometry(a_doc, b_node_ids_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_batch_geometry"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_ui_layout_version(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  double out_val = 0.0;
  int32_t rc = forgeax_ui_layout_version(a_doc, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_layout_version"); return; }
  args.GetReturnValue().Set(v8::Number::New(isolate, out_val));
}

void V8_ui_rect(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint64_t a_id = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_id)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ui_rect(a_doc, a_id, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_rect"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_ui_scroll_metrics(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint64_t a_id = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_id)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ui_scroll_metrics(a_doc, a_id, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_scroll_metrics"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_ui_hit(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  double a_x = FastToF64(ctx, args[1]);
  double a_y = FastToF64(ctx, args[2]);
  uint64_t out_val = 0;
  int32_t rc = forgeax_ui_hit(a_doc, a_x, a_y, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_hit"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_ui_focused(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_ui_focused(a_doc, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_focused"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_ui_active_modal(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_ui_active_modal(a_doc, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_active_modal"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_ui_can_focus(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint64_t a_id = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_id)) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_ui_can_focus(a_doc, a_id, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_can_focus"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_ui_touch_pan_axes(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint64_t a_id = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_id)) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_ui_touch_pan_axes(a_doc, a_id, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_touch_pan_axes"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_ui_has_detached_candidates(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_ui_has_detached_candidates(a_doc, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_has_detached_candidates"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_ui_collect_detached(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  ByteSliceArg b_retained_ids_bytes;
  if (!b_retained_ids_bytes.Extract(isolate, args[1])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_ui_collect_detached(a_doc, b_retained_ids_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_collect_detached"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_ui_query_selector_all(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint64_t a_scope = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_scope)) return;
  Utf8SliceArg s_selector;
  if (!s_selector.Extract(isolate, ctx, args[2])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ui_query_selector_all(a_doc, a_scope, s_selector.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_query_selector_all"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_ui_matches_selector(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint64_t a_id = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_id)) return;
  Utf8SliceArg s_selector;
  if (!s_selector.Extract(isolate, ctx, args[2])) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_ui_matches_selector(a_doc, a_id, s_selector.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_matches_selector"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_ui_needs_clock_tick(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_ui_needs_clock_tick(a_doc, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_needs_clock_tick"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_ui_next_animation_wake_ms(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  double out_val = 0.0;
  int32_t rc = forgeax_ui_next_animation_wake_ms(a_doc, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_next_animation_wake_ms"); return; }
  args.GetReturnValue().Set(v8::Number::New(isolate, out_val));
}

void V8_ui_apply_mutations(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  ByteSliceArg b_mutation_bytes;
  if (!b_mutation_bytes.Extract(isolate, args[1])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_ui_apply_mutations(a_doc, b_mutation_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_apply_mutations"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_ui_query_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  Utf8SliceArg s_op;
  if (!s_op.Extract(isolate, ctx, args[1])) return;
  Utf8SliceArg s_args_json;
  if (!s_args_json.Extract(isolate, ctx, args[2])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ui_query_json(a_doc, s_op.slice, s_args_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_query_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_ui_paint_rgba(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ui_paint_rgba(a_doc, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_paint_rgba"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_ui_paint_into_kernel(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_kernel)) return;
  uint32_t a_tex_id = FastToU32(ctx, args[2]);
  uint32_t a_revision = FastToU32(ctx, args[3]);
  uint8_t a_backdrop = args[4]->BooleanValue(isolate) ? 1u : 0u;
  uint8_t out_val = 0;
  int32_t rc = forgeax_ui_paint_into_kernel(a_doc, a_kernel, a_tex_id, a_revision, a_backdrop, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_paint_into_kernel"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_ui_paint_profile_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ui_paint_profile_json(a_doc, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_paint_profile_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_ui_reset_gpu_image_cache(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  int32_t rc = forgeax_ui_reset_gpu_image_cache(a_doc);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_reset_gpu_image_cache"); return; }
}

void V8_codec_decode_image_rgba(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_decode_image_rgba(b_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_decode_image_rgba"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_transcode_ktx2_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[0])) return;
  Utf8SliceArg s_target_format;
  if (!s_target_format.Extract(isolate, ctx, args[1])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_transcode_ktx2_sync(b_bytes.slice, s_target_format.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_transcode_ktx2_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_unpack_native_ktx2_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_unpack_native_ktx2_sync(b_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_unpack_native_ktx2_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_zstd_decompress_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_zstd_decompress_sync(b_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_zstd_decompress_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_decode_meshopt_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint32_t a_count = FastToU32(ctx, args[0]);
  uint32_t a_stride = FastToU32(ctx, args[1]);
  ByteSliceArg b_source;
  if (!b_source.Extract(isolate, args[2])) return;
  Utf8SliceArg s_mode;
  if (!s_mode.Extract(isolate, ctx, args[3])) return;
  Utf8SliceArg s_filter;
  if (!s_filter.Extract(isolate, ctx, args[4])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_decode_meshopt_sync(a_count, a_stride, b_source.slice, s_mode.slice, s_filter.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_decode_meshopt_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_decode_draco_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[0])) return;
  Utf8SliceArg s_config_json;
  if (!s_config_json.Extract(isolate, ctx, args[1])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_decode_draco_sync(b_bytes.slice, s_config_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_decode_draco_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_video_open(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_path;
  if (!s_path.Extract(isolate, ctx, args[0])) return;
  uint8_t a_looping = args[1]->BooleanValue(isolate) ? 1u : 0u;
  uint64_t out_val = 0;
  int32_t rc = forgeax_video_open(s_path.slice, a_looping, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "video_open"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_video_poll(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_video = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_video)) return;
  double a_time_ms = FastToF64(ctx, args[1]);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_video_poll(a_video, a_time_ms, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "video_poll"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_video_poll_into_texture(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_video = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_video)) return;
  double a_time_ms = FastToF64(ctx, args[1]);
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[2], &a_kernel)) return;
  uint32_t a_tex_id = FastToU32(ctx, args[3]);
  uint32_t a_revision = FastToU32(ctx, args[4]);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_video_poll_into_texture(a_video, a_time_ms, a_kernel, a_tex_id, a_revision, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "video_poll_into_texture"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_video_close(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_video = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_video)) return;
  int32_t rc = forgeax_video_close(a_video);
  if (rc != 0) { ThrowLastNativeError(isolate, "video_close"); return; }
}

void V8_io_mount_asset_root(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_path;
  if (!s_path.Extract(isolate, ctx, args[0])) return;
  int32_t rc = forgeax_io_mount_asset_root(s_path.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_mount_asset_root"); return; }
}

void V8_io_mount_data_root(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_path;
  if (!s_path.Extract(isolate, ctx, args[0])) return;
  int32_t rc = forgeax_io_mount_data_root(s_path.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_mount_data_root"); return; }
}

void V8_io_read_asset(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_rel_path;
  if (!s_rel_path.Extract(isolate, ctx, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_read_asset(s_rel_path.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_read_asset"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_io_asset_exists(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_rel_path;
  if (!s_rel_path.Extract(isolate, ctx, args[0])) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_io_asset_exists(s_rel_path.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_asset_exists"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_io_read_data(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_rel_path;
  if (!s_rel_path.Extract(isolate, ctx, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_read_data(s_rel_path.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_read_data"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_io_write_data_atomic(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_rel_path;
  if (!s_rel_path.Extract(isolate, ctx, args[0])) return;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[1])) return;
  int32_t rc = forgeax_io_write_data_atomic(s_rel_path.slice, b_bytes.slice);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_write_data_atomic"); return; }
}

void V8_io_delete_data(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_rel_path;
  if (!s_rel_path.Extract(isolate, ctx, args[0])) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_io_delete_data(s_rel_path.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_delete_data"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_io_list_data_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_rel_dir;
  if (!s_rel_dir.Extract(isolate, ctx, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_list_data_json(s_rel_dir.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_list_data_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_io_gzip_compress(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_gzip_compress(b_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_gzip_compress"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_io_gzip_decompress(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_gzip_decompress(b_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_gzip_decompress"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_ext_load_library(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_path;
  if (!s_path.Extract(isolate, ctx, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ext_load_library(s_path.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ext_load_library"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_ext_list_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ext_list_json(&out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ext_list_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_ext_has(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_name;
  if (!s_name.Extract(isolate, ctx, args[0])) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_ext_has(s_name.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ext_has"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_ext_invoke(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_name;
  if (!s_name.Extract(isolate, ctx, args[0])) return;
  Utf8SliceArg s_method;
  if (!s_method.Extract(isolate, ctx, args[1])) return;
  ByteSliceArg b_payload;
  if (!b_payload.Extract(isolate, args[2])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ext_invoke(s_name.slice, s_method.slice, b_payload.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ext_invoke"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_ext_unregister(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_name;
  if (!s_name.Extract(isolate, ctx, args[0])) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_ext_unregister(s_name.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ext_unregister"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_xr_probe_capabilities_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_xr_probe_capabilities_json(&out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_probe_capabilities_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_xr_session_create(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_config_json;
  if (!s_config_json.Extract(isolate, ctx, args[0])) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_xr_session_create(s_config_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_session_create"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_xr_session_dispose(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  int32_t rc = forgeax_xr_session_dispose(a_session);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_session_dispose"); return; }
}

void V8_xr_wait_and_poll_frame_fxr1(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_xr_wait_and_poll_frame_fxr1(a_session, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_wait_and_poll_frame_fxr1"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_xr_submit_frame_fxs1(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  ByteSliceArg b_submit_bytes;
  if (!b_submit_bytes.Extract(isolate, args[1])) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_xr_submit_frame_fxs1(a_session, b_submit_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_submit_frame_fxs1"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_xr_set_reference_space(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  uint32_t a_space_kind = FastToU32(ctx, args[1]);
  uint32_t out_val = 0;
  int32_t rc = forgeax_xr_set_reference_space(a_session, a_space_kind, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_set_reference_space"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_xr_set_passthrough(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  uint8_t a_enabled = args[1]->BooleanValue(isolate) ? 1u : 0u;
  uint32_t out_val = 0;
  int32_t rc = forgeax_xr_set_passthrough(a_session, a_enabled, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_set_passthrough"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_xr_trigger_haptics(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  uint32_t a_hand = FastToU32(ctx, args[1]);
  double a_amplitude = FastToF64(ctx, args[2]);
  uint64_t a_duration_ns = 0;
  if (!ExtractU64(isolate, ctx, args[3], &a_duration_ns)) return;
  double a_frequency_hz = FastToF64(ctx, args[4]);
  uint32_t out_val = 0;
  int32_t rc = forgeax_xr_trigger_haptics(a_session, a_hand, a_amplitude, a_duration_ns, a_frequency_hz, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_trigger_haptics"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_xr_ui_layer_create(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  uint32_t a_width = FastToU32(ctx, args[1]);
  uint32_t a_height = FastToU32(ctx, args[2]);
  uint64_t out_val = 0;
  int32_t rc = forgeax_xr_ui_layer_create(a_session, a_width, a_height, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_ui_layer_create"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_xr_ui_layer_destroy(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_session = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_session)) return;
  uint64_t a_layer = 0;
  if (!ExtractU64(isolate, ctx, args[1], &a_layer)) return;
  int32_t rc = forgeax_xr_ui_layer_destroy(a_session, a_layer);
  if (rc != 0) { ThrowLastNativeError(isolate, "xr_ui_layer_destroy"); return; }
}

void V8_physics_create_world(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint32_t a_dim = FastToU32(ctx, args[0]);
  Utf8SliceArg s_config_json;
  if (!s_config_json.Extract(isolate, ctx, args[1])) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_physics_create_world(a_dim, s_config_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "physics_create_world"); return; }
  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));
}

void V8_physics_dispose_world(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_world = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_world)) return;
  int32_t rc = forgeax_physics_dispose_world(a_world);
  if (rc != 0) { ThrowLastNativeError(isolate, "physics_dispose_world"); return; }
}

void V8_physics_exec_batch_fxp1(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_world = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_world)) return;
  ByteSliceArg b_cmd_bytes;
  if (!b_cmd_bytes.Extract(isolate, args[1])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_physics_exec_batch_fxp1(a_world, b_cmd_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "physics_exec_batch_fxp1"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_physics_query_fxp1(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_world = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_world)) return;
  ByteSliceArg b_query_bytes;
  if (!b_query_bytes.Extract(isolate, args[1])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_physics_query_fxp1(a_world, b_query_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "physics_query_fxp1"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_physics_snapshot(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_world = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_world)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_physics_snapshot(a_world, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "physics_snapshot"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_physics_restore(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_world = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_world)) return;
  ByteSliceArg b_bytes;
  if (!b_bytes.Extract(isolate, args[1])) return;
  uint8_t out_val = 0;
  int32_t rc = forgeax_physics_restore(a_world, b_bytes.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "physics_restore"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_physics_capabilities_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_world = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_world)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_physics_capabilities_json(a_world, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "physics_capabilities_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

void V8_naga_call_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  Utf8SliceArg s_request_json;
  if (!s_request_json.Extract(isolate, ctx, args[0])) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_naga_call_json(s_request_json.slice, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "naga_call_json"); return; }
  v8::Local<v8::String> js_str = v8::String::Empty(isolate);
  if (out_val.ptr && out_val.len > 0) {
    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();
  }
  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);
  args.GetReturnValue().Set(js_str);
}

}  // namespace

bool InstallGeneratedBindings(v8::Isolate* isolate, v8::Local<v8::Context> context, v8::Local<v8::Object> target, bool is_worker) {
  if (forgeax_native_abi_hash() != FORGEAX_NATIVE_ABI_HASH) {
    return false;
  }
  auto bind = [&](const char* name, v8::FunctionCallback cb) -> bool {
    v8::Local<v8::FunctionTemplate> tmpl = v8::FunctionTemplate::New(isolate, cb);
    v8::Local<v8::Function> fn;
    if (!tmpl->GetFunction(context).ToLocal(&fn)) return false;
    v8::Local<v8::String> key = v8::String::NewFromUtf8(isolate, name).ToLocalChecked();
    return target->Set(context, key, fn).FromMaybe(false);
  };
  target->Set(context, v8::String::NewFromUtf8Literal(isolate, "abiHash"), v8::BigInt::NewFromUnsigned(isolate, FORGEAX_NATIVE_ABI_HASH)).Check();
  target->Set(context, v8::String::NewFromUtf8Literal(isolate, "abiVersion"), v8::Integer::NewFromUnsigned(isolate, FORGEAX_NATIVE_ABI_VERSION)).Check();
  if (!bind("runtimeVersion", V8_runtime_version)) return false;
  if (!bind("runtimeFeaturesJson", V8_runtime_features_json)) return false;
  if (!is_worker && !bind("runtimeConfigure", V8_runtime_configure)) return false;
  if (!is_worker && !bind("kernelCreate", V8_kernel_create)) return false;
  if (!is_worker && !bind("kernelCreateOffscreen", V8_kernel_create_offscreen)) return false;
  if (!is_worker && !bind("kernelImportOffscreenTexture", V8_kernel_import_offscreen_texture)) return false;
  if (!is_worker && !bind("kernelDispose", V8_kernel_dispose)) return false;
  if (!is_worker && !bind("kernelPollWindowEvents", V8_kernel_poll_window_events)) return false;
  if (!is_worker && !bind("kernelResizeWindow", V8_kernel_resize_window)) return false;
  if (!is_worker && !bind("kernelWindowFactsJson", V8_kernel_window_facts_json)) return false;
  if (!is_worker && !bind("kernelSetWindowFullscreen", V8_kernel_set_window_fullscreen)) return false;
  if (!is_worker && !bind("kernelRequestRedraw", V8_kernel_request_redraw)) return false;
  if (!is_worker && !bind("kernelSetPointerLock", V8_kernel_set_pointer_lock)) return false;
  if (!is_worker && !bind("kernelSetImeArea", V8_kernel_set_ime_area)) return false;
  if (!is_worker && !bind("kernelCreateMesh", V8_kernel_create_mesh)) return false;
  if (!is_worker && !bind("kernelSetMeshExternalVertexBuffer", V8_kernel_set_mesh_external_vertex_buffer)) return false;
  if (!is_worker && !bind("kernelUpdateMeshVertices", V8_kernel_update_mesh_vertices)) return false;
  if (!is_worker && !bind("kernelUpdateMeshIndices", V8_kernel_update_mesh_indices)) return false;
  if (!is_worker && !bind("kernelUpdateMeshSubmeshes", V8_kernel_update_mesh_submeshes)) return false;
  if (!is_worker && !bind("kernelDestroyMesh", V8_kernel_destroy_mesh)) return false;
  if (!is_worker && !bind("kernelCreateTexture", V8_kernel_create_texture)) return false;
  if (!is_worker && !bind("kernelDestroyTexture", V8_kernel_destroy_texture)) return false;
  if (!is_worker && !bind("kernelCreateDynamicTexture", V8_kernel_create_dynamic_texture)) return false;
  if (!is_worker && !bind("kernelUploadDynamicTexture", V8_kernel_upload_dynamic_texture)) return false;
  if (!is_worker && !bind("kernelDestroyDynamicTexture", V8_kernel_destroy_dynamic_texture)) return false;
  if (!is_worker && !bind("kernelCreateBuffer", V8_kernel_create_buffer)) return false;
  if (!is_worker && !bind("kernelWriteBuffer", V8_kernel_write_buffer)) return false;
  if (!is_worker && !bind("kernelDestroyBuffer", V8_kernel_destroy_buffer)) return false;
  if (!is_worker && !bind("kernelCreateSampler", V8_kernel_create_sampler)) return false;
  if (!is_worker && !bind("kernelDestroySampler", V8_kernel_destroy_sampler)) return false;
  if (!is_worker && !bind("kernelRegisterShaderProgram", V8_kernel_register_shader_program)) return false;
  if (!is_worker && !bind("kernelDestroyShaderProgram", V8_kernel_destroy_shader_program)) return false;
  if (!is_worker && !bind("kernelCreateMaterial", V8_kernel_create_material)) return false;
  if (!is_worker && !bind("kernelUpdateMaterialParams", V8_kernel_update_material_params)) return false;
  if (!is_worker && !bind("kernelDestroyMaterial", V8_kernel_destroy_material)) return false;
  if (!is_worker && !bind("kernelSetSkinJoints", V8_kernel_set_skin_joints)) return false;
  if (!is_worker && !bind("kernelSupportsScene4bgl", V8_kernel_supports_scene_4bgl)) return false;
  if (!is_worker && !bind("kernelCommitSceneDelta", V8_kernel_commit_scene_delta)) return false;
  if (!is_worker && !bind("kernelBeginFrame", V8_kernel_begin_frame)) return false;
  if (!is_worker && !bind("kernelCullJson", V8_kernel_cull_json)) return false;
  if (!is_worker && !bind("kernelSubmitFrameSyncJson", V8_kernel_submit_frame_sync_json)) return false;
  if (!is_worker && !bind("kernelEnqueueFrame", V8_kernel_enqueue_frame)) return false;
  if (!is_worker && !bind("kernelFinishFrameJson", V8_kernel_finish_frame_json)) return false;
  if (!is_worker && !bind("kernelSubmitPipelinedFrameAsync", V8_kernel_submit_pipelined_frame_async)) return false;
  if (!is_worker && !bind("kernelReadbackPoolTexture", V8_kernel_readback_pool_texture)) return false;
  if (!is_worker && !bind("kernelReadbackBuffer", V8_kernel_readback_buffer)) return false;
  if (!is_worker && !bind("kernelBeginReadBuffer", V8_kernel_begin_read_buffer)) return false;
  if (!is_worker && !bind("kernelPollReadBuffer", V8_kernel_poll_read_buffer)) return false;
  if (!is_worker && !bind("kernelReadbackTicket", V8_kernel_readback_ticket)) return false;
  if (!is_worker && !bind("kernelFlush", V8_kernel_flush)) return false;
  if (!is_worker && !bind("kernelTrimPoolTextures", V8_kernel_trim_pool_textures)) return false;
  if (!is_worker && !bind("kernelRecoverDevice", V8_kernel_recover_device)) return false;
  if (!is_worker && !bind("kernelStatsJson", V8_kernel_stats_json)) return false;
  if (!is_worker && !bind("kernelSetPassLabels", V8_kernel_set_pass_labels)) return false;
  if (!is_worker && !bind("kernelEnablePassTiming", V8_kernel_enable_pass_timing)) return false;
  if (!is_worker && !bind("kernelTakePassTimingJson", V8_kernel_take_pass_timing_json)) return false;
  if (!is_worker && !bind("kernelArmRhiCapture", V8_kernel_arm_rhi_capture)) return false;
  if (!is_worker && !bind("kernelTakeRhiCapture", V8_kernel_take_rhi_capture)) return false;
  if (!is_worker && !bind("rhiReplayOpen", V8_rhi_replay_open)) return false;
  if (!is_worker && !bind("rhiReplayInfoJson", V8_rhi_replay_info_json)) return false;
  if (!is_worker && !bind("rhiReplayReadResources", V8_rhi_replay_read_resources)) return false;
  if (!is_worker && !bind("rhiReplayTimeFrame", V8_rhi_replay_time_frame)) return false;
  if (!is_worker && !bind("rhiReplayClose", V8_rhi_replay_close)) return false;
  if (!bind("canvas2dCreate", V8_canvas2d_create)) return false;
  if (!bind("canvas2dDispose", V8_canvas2d_dispose)) return false;
  if (!bind("canvas2dFlushCommands", V8_canvas2d_flush_commands)) return false;
  if (!bind("canvas2dMeasureText", V8_canvas2d_measure_text)) return false;
  if (!bind("canvas2dGetImageData", V8_canvas2d_get_image_data)) return false;
  if (!bind("canvas2dPutImageData", V8_canvas2d_put_image_data)) return false;
  if (!bind("canvas2dEncodePngDataUrl", V8_canvas2d_encode_png_data_url)) return false;
  if (!is_worker && !bind("canvas2dUploadToKernel", V8_canvas2d_upload_to_kernel)) return false;
  if (!is_worker && !bind("uiCreate", V8_ui_create)) return false;
  if (!is_worker && !bind("uiDispose", V8_ui_dispose)) return false;
  if (!is_worker && !bind("uiAddFont", V8_ui_add_font)) return false;
  if (!is_worker && !bind("uiResourceResponse", V8_ui_resource_response)) return false;
  if (!is_worker && !bind("uiBatchGeometry", V8_ui_batch_geometry)) return false;
  if (!is_worker && !bind("uiLayoutVersion", V8_ui_layout_version)) return false;
  if (!is_worker && !bind("uiRect", V8_ui_rect)) return false;
  if (!is_worker && !bind("uiScrollMetrics", V8_ui_scroll_metrics)) return false;
  if (!is_worker && !bind("uiHit", V8_ui_hit)) return false;
  if (!is_worker && !bind("uiFocused", V8_ui_focused)) return false;
  if (!is_worker && !bind("uiActiveModal", V8_ui_active_modal)) return false;
  if (!is_worker && !bind("uiCanFocus", V8_ui_can_focus)) return false;
  if (!is_worker && !bind("uiTouchPanAxes", V8_ui_touch_pan_axes)) return false;
  if (!is_worker && !bind("uiHasDetachedCandidates", V8_ui_has_detached_candidates)) return false;
  if (!is_worker && !bind("uiCollectDetached", V8_ui_collect_detached)) return false;
  if (!is_worker && !bind("uiQuerySelectorAll", V8_ui_query_selector_all)) return false;
  if (!is_worker && !bind("uiMatchesSelector", V8_ui_matches_selector)) return false;
  if (!is_worker && !bind("uiNeedsClockTick", V8_ui_needs_clock_tick)) return false;
  if (!is_worker && !bind("uiNextAnimationWakeMs", V8_ui_next_animation_wake_ms)) return false;
  if (!is_worker && !bind("uiApplyMutations", V8_ui_apply_mutations)) return false;
  if (!is_worker && !bind("uiQueryJson", V8_ui_query_json)) return false;
  if (!is_worker && !bind("uiPaintRgba", V8_ui_paint_rgba)) return false;
  if (!is_worker && !bind("uiPaintIntoKernel", V8_ui_paint_into_kernel)) return false;
  if (!is_worker && !bind("uiPaintProfileJson", V8_ui_paint_profile_json)) return false;
  if (!is_worker && !bind("uiResetGpuImageCache", V8_ui_reset_gpu_image_cache)) return false;
  if (!bind("codecDecodeImageRgba", V8_codec_decode_image_rgba)) return false;
  if (!bind("codecTranscodeKtx2Sync", V8_codec_transcode_ktx2_sync)) return false;
  if (!bind("codecUnpackNativeKtx2Sync", V8_codec_unpack_native_ktx2_sync)) return false;
  if (!bind("codecZstdDecompressSync", V8_codec_zstd_decompress_sync)) return false;
  if (!bind("codecDecodeMeshoptSync", V8_codec_decode_meshopt_sync)) return false;
  if (!bind("codecDecodeDracoSync", V8_codec_decode_draco_sync)) return false;
  if (!is_worker && !bind("videoOpen", V8_video_open)) return false;
  if (!is_worker && !bind("videoPoll", V8_video_poll)) return false;
  if (!is_worker && !bind("videoPollIntoTexture", V8_video_poll_into_texture)) return false;
  if (!is_worker && !bind("videoClose", V8_video_close)) return false;
  if (!is_worker && !bind("ioMountAssetRoot", V8_io_mount_asset_root)) return false;
  if (!is_worker && !bind("ioMountDataRoot", V8_io_mount_data_root)) return false;
  if (!bind("ioReadAsset", V8_io_read_asset)) return false;
  if (!bind("ioAssetExists", V8_io_asset_exists)) return false;
  if (!bind("ioReadData", V8_io_read_data)) return false;
  if (!bind("ioWriteDataAtomic", V8_io_write_data_atomic)) return false;
  if (!bind("ioDeleteData", V8_io_delete_data)) return false;
  if (!bind("ioListDataJson", V8_io_list_data_json)) return false;
  if (!bind("ioGzipCompress", V8_io_gzip_compress)) return false;
  if (!bind("ioGzipDecompress", V8_io_gzip_decompress)) return false;
  if (!is_worker && !bind("extLoadLibrary", V8_ext_load_library)) return false;
  if (!bind("extListJson", V8_ext_list_json)) return false;
  if (!bind("extHas", V8_ext_has)) return false;
  if (!bind("extInvoke", V8_ext_invoke)) return false;
  if (!is_worker && !bind("extUnregister", V8_ext_unregister)) return false;
  if (!is_worker && !bind("xrProbeCapabilitiesJson", V8_xr_probe_capabilities_json)) return false;
  if (!is_worker && !bind("xrSessionCreate", V8_xr_session_create)) return false;
  if (!is_worker && !bind("xrSessionDispose", V8_xr_session_dispose)) return false;
  if (!is_worker && !bind("xrWaitAndPollFrameFxr1", V8_xr_wait_and_poll_frame_fxr1)) return false;
  if (!is_worker && !bind("xrSubmitFrameFxs1", V8_xr_submit_frame_fxs1)) return false;
  if (!is_worker && !bind("xrSetReferenceSpace", V8_xr_set_reference_space)) return false;
  if (!is_worker && !bind("xrSetPassthrough", V8_xr_set_passthrough)) return false;
  if (!is_worker && !bind("xrTriggerHaptics", V8_xr_trigger_haptics)) return false;
  if (!is_worker && !bind("xrUiLayerCreate", V8_xr_ui_layer_create)) return false;
  if (!is_worker && !bind("xrUiLayerDestroy", V8_xr_ui_layer_destroy)) return false;
  if (!bind("physicsCreateWorld", V8_physics_create_world)) return false;
  if (!bind("physicsDisposeWorld", V8_physics_dispose_world)) return false;
  if (!bind("physicsExecBatchFxp1", V8_physics_exec_batch_fxp1)) return false;
  if (!bind("physicsQueryFxp1", V8_physics_query_fxp1)) return false;
  if (!bind("physicsSnapshot", V8_physics_snapshot)) return false;
  if (!bind("physicsRestore", V8_physics_restore)) return false;
  if (!bind("physicsCapabilitiesJson", V8_physics_capabilities_json)) return false;
  if (!bind("nagaCallJson", V8_naga_call_json)) return false;
  return true;
}

}  // namespace forgeax::v8host
