// AUTO-GENERATED from schema/native-abi.schema.json — DO NOT EDIT BY HAND.
// Run `node packages/native-runtime/codegen/generate.mjs` to regenerate.
// ABI_HASH: 0x715a2ef0f2885d66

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

bool ExtractByteSlice(v8::Isolate* isolate, v8::Local<v8::Value> val, ForgeaxByteSlice* out) {
  if (val->IsNullOrUndefined()) {
    out->ptr = nullptr;
    out->len = 0;
    return true;
  }
  if (val->IsArrayBufferView()) {
    auto view = val.As<v8::ArrayBufferView>();
    auto backing = view->Buffer()->GetBackingStore();
    const auto* base = static_cast<const uint8_t*>(backing->Data());
    out->ptr = base ? base + view->ByteOffset() : nullptr;
    out->len = view->ByteLength();
    return true;
  }
  if (val->IsArrayBuffer()) {
    auto ab = val.As<v8::ArrayBuffer>();
    auto backing = ab->GetBackingStore();
    out->ptr = static_cast<const uint8_t*>(backing->Data());
    out->len = ab->ByteLength();
    return true;
  }
  isolate->ThrowException(v8::Exception::TypeError(
      v8::String::NewFromUtf8Literal(isolate, "Expected Uint8Array or ArrayBuffer")));
  return false;
}

bool ExtractU64(v8::Isolate* isolate, v8::Local<v8::Context> ctx, v8::Local<v8::Value> val, uint64_t* out) {
  if (val->IsBigInt()) {
    bool lossless = false;
    *out = val.As<v8::BigInt>()->Uint64Value(&lossless);
    return true;
  }
  if (val->IsNumber()) {
    double d = val->NumberValue(ctx).FromMaybe(0.0);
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
  std::string s_config_json;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_config_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_config_json{reinterpret_cast<const uint8_t*>(s_config_json.data()), s_config_json.size()};
  int32_t rc = forgeax_runtime_configure(a_config_json);
  if (rc != 0) { ThrowLastNativeError(isolate, "runtime_configure"); return; }
}

void V8_kernel_create(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint32_t a_max_in_flight = args[0]->Uint32Value(ctx).FromMaybe(0);
  std::string s_window_options_json;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_window_options_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_window_options_json{reinterpret_cast<const uint8_t*>(s_window_options_json.data()), s_window_options_json.size()};
  uint64_t out_val = 0;
  int32_t rc = forgeax_kernel_create(a_max_in_flight, a_window_options_json, &out_val);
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
  uint32_t a_texture = args[2]->Uint32Value(ctx).FromMaybe(0);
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
  uint32_t a_width = args[1]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_height = args[2]->Uint32Value(ctx).FromMaybe(0);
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
  double a_x = args[2]->NumberValue(ctx).FromMaybe(0.0);
  double a_y = args[3]->NumberValue(ctx).FromMaybe(0.0);
  double a_w = args[4]->NumberValue(ctx).FromMaybe(0.0);
  double a_h = args[5]->NumberValue(ctx).FromMaybe(0.0);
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
  std::string s_desc_json;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_desc_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_desc_json{reinterpret_cast<const uint8_t*>(s_desc_json.data()), s_desc_json.size()};
  ForgeaxByteSlice a_vertex_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_vertex_bytes)) return;
  ForgeaxByteSlice a_index_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[3], &a_index_bytes)) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_mesh(a_kernel, a_desc_json, a_vertex_bytes, a_index_bytes, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_create_mesh"); return; }
  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));
}

void V8_kernel_update_mesh_vertices(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_bytes)) return;
  int32_t rc = forgeax_kernel_update_mesh_vertices(a_kernel, a_id, a_bytes);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_update_mesh_vertices"); return; }
}

void V8_kernel_update_mesh_indices(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_bytes)) return;
  uint32_t a_byte_offset = args[3]->Uint32Value(ctx).FromMaybe(0);
  int32_t rc = forgeax_kernel_update_mesh_indices(a_kernel, a_id, a_bytes, a_byte_offset);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_update_mesh_indices"); return; }
}

void V8_kernel_update_mesh_submeshes(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
  std::string s_submeshes_json;
  if (!args[2]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[2]);
    if (*utf8) s_submeshes_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_submeshes_json{reinterpret_cast<const uint8_t*>(s_submeshes_json.data()), s_submeshes_json.size()};
  int32_t rc = forgeax_kernel_update_mesh_submeshes(a_kernel, a_id, a_submeshes_json);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_update_mesh_submeshes"); return; }
}

void V8_kernel_destroy_mesh(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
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
  std::string s_desc_json;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_desc_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_desc_json{reinterpret_cast<const uint8_t*>(s_desc_json.data()), s_desc_json.size()};
  ForgeaxByteSlice a_initial_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_initial_bytes)) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_texture(a_kernel, a_desc_json, a_initial_bytes, &out_val);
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
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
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
  uint32_t a_width = args[1]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_height = args[2]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_format_code = args[3]->Uint32Value(ctx).FromMaybe(0);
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
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_revision = args[2]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_width = args[3]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_height = args[4]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[5], &a_bytes)) return;
  uint8_t a_async_upload = args[6]->BooleanValue(isolate) ? 1u : 0u;
  uint8_t out_val = 0;
  int32_t rc = forgeax_kernel_upload_dynamic_texture(a_kernel, a_id, a_revision, a_width, a_height, a_bytes, a_async_upload, &out_val);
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
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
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
  std::string s_desc_json;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_desc_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_desc_json{reinterpret_cast<const uint8_t*>(s_desc_json.data()), s_desc_json.size()};
  ForgeaxByteSlice a_initial_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_initial_bytes)) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_buffer(a_kernel, a_desc_json, a_initial_bytes, &out_val);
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
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_offset = args[2]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[3], &a_bytes)) return;
  int32_t rc = forgeax_kernel_write_buffer(a_kernel, a_id, a_offset, a_bytes);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_write_buffer"); return; }
}

void V8_kernel_destroy_buffer(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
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
  std::string s_desc_json;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_desc_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_desc_json{reinterpret_cast<const uint8_t*>(s_desc_json.data()), s_desc_json.size()};
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_sampler(a_kernel, a_desc_json, &out_val);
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
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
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
  std::string s_desc_json;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_desc_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_desc_json{reinterpret_cast<const uint8_t*>(s_desc_json.data()), s_desc_json.size()};
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_register_shader_program(a_kernel, a_desc_json, &out_val);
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
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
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
  std::string s_desc_json;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_desc_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_desc_json{reinterpret_cast<const uint8_t*>(s_desc_json.data()), s_desc_json.size()};
  ForgeaxByteSlice a_param_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_param_bytes)) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_create_material(a_kernel, a_desc_json, a_param_bytes, &out_val);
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
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxByteSlice a_param_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_param_bytes)) return;
  int32_t rc = forgeax_kernel_update_material_params(a_kernel, a_id, a_param_bytes);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_update_material_params"); return; }
}

void V8_kernel_destroy_material(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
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
  uint32_t a_slot_offset = args[1]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxByteSlice a_joint_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_joint_bytes)) return;
  int32_t rc = forgeax_kernel_set_skin_joints(a_kernel, a_slot_offset, a_joint_bytes);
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
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[1], &a_bytes)) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_kernel_commit_scene_delta(a_kernel, a_bytes, &out_val);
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
  uint32_t a_width = args[2]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_height = args[3]->Uint32Value(ctx).FromMaybe(0);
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
  ForgeaxByteSlice a_view_proj_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[1], &a_view_proj_bytes)) return;
  double a_cam_x = args[2]->NumberValue(ctx).FromMaybe(0.0);
  double a_cam_y = args[3]->NumberValue(ctx).FromMaybe(0.0);
  double a_cam_z = args[4]->NumberValue(ctx).FromMaybe(0.0);
  uint32_t a_layer_mask = args[5]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_flags = args[6]->Uint32Value(ctx).FromMaybe(0);
  double a_lod_bias = args[7]->NumberValue(ctx).FromMaybe(0.0);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_cull_json(a_kernel, a_view_proj_bytes, a_cam_x, a_cam_y, a_cam_z, a_layer_mask, a_flags, a_lod_bias, &out_val);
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
  ForgeaxByteSlice a_cmd_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[1], &a_cmd_bytes)) return;
  ForgeaxByteSlice a_uniform_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_uniform_bytes)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_submit_frame_sync_json(a_kernel, a_cmd_bytes, a_uniform_bytes, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_submit_frame_sync_json"); return; }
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
  uint32_t a_width = args[2]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_height = args[3]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxByteSlice a_delta_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[4], &a_delta_bytes)) return;
  std::string s_culls_json;
  if (!args[5]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[5]);
    if (*utf8) s_culls_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_culls_json{reinterpret_cast<const uint8_t*>(s_culls_json.data()), s_culls_json.size()};
  ForgeaxByteSlice a_cmd_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[6], &a_cmd_bytes)) return;
  ForgeaxByteSlice a_uniform_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[7], &a_uniform_bytes)) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_kernel_submit_pipelined_frame_async(a_kernel, a_frame_id, a_width, a_height, a_delta_bytes, a_culls_json, a_cmd_bytes, a_uniform_bytes, &out_val);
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
  uint32_t a_slot_id = args[1]->Uint32Value(ctx).FromMaybe(0);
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
  uint32_t a_buf_id = args[1]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_offset = args[2]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_size = args[3]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_kernel_readback_buffer(a_kernel, a_buf_id, a_offset, a_size, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "kernel_readback_buffer"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_kernel_readback_ticket(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_kernel)) return;
  uint32_t a_ticket_id = args[1]->Uint32Value(ctx).FromMaybe(0);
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

void V8_canvas2d_create(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint32_t a_width = args[0]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_height = args[1]->Uint32Value(ctx).FromMaybe(0);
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
  ForgeaxByteSlice a_cmd_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[1], &a_cmd_bytes)) return;
  uint64_t out_val = 0;
  int32_t rc = forgeax_canvas2d_flush_commands(a_canvas, a_cmd_bytes, &out_val);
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
  std::string s_text;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_text.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_text{reinterpret_cast<const uint8_t*>(s_text.data()), s_text.size()};
  double out_val = 0.0;
  int32_t rc = forgeax_canvas2d_measure_text(a_canvas, a_text, &out_val);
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
  int32_t a_sx = args[1]->Int32Value(ctx).FromMaybe(0);
  int32_t a_sy = args[2]->Int32Value(ctx).FromMaybe(0);
  uint32_t a_sw = args[3]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_sh = args[4]->Uint32Value(ctx).FromMaybe(0);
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
  ForgeaxByteSlice a_rgba{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[1], &a_rgba)) return;
  uint32_t a_w = args[2]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_h = args[3]->Uint32Value(ctx).FromMaybe(0);
  int32_t a_dx = args[4]->Int32Value(ctx).FromMaybe(0);
  int32_t a_dy = args[5]->Int32Value(ctx).FromMaybe(0);
  int32_t rc = forgeax_canvas2d_put_image_data(a_canvas, a_rgba, a_w, a_h, a_dx, a_dy);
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
  uint32_t a_tex_id = args[2]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_revision = args[3]->Uint32Value(ctx).FromMaybe(0);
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
  std::string s_html;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_html.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_html{reinterpret_cast<const uint8_t*>(s_html.data()), s_html.size()};
  uint32_t a_width = args[1]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_height = args[2]->Uint32Value(ctx).FromMaybe(0);
  double a_scale = args[3]->NumberValue(ctx).FromMaybe(0.0);
  ForgeaxByteSlice a_font_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[4], &a_font_bytes)) return;
  std::string s_font_family;
  if (!args[5]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[5]);
    if (*utf8) s_font_family.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_font_family{reinterpret_cast<const uint8_t*>(s_font_family.data()), s_font_family.size()};
  std::string s_base_url;
  if (!args[6]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[6]);
    if (*utf8) s_base_url.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_base_url{reinterpret_cast<const uint8_t*>(s_base_url.data()), s_base_url.size()};
  uint64_t out_val = 0;
  int32_t rc = forgeax_ui_create(a_html, a_width, a_height, a_scale, a_font_bytes, a_font_family, a_base_url, &out_val);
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
  ForgeaxByteSlice a_font_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[1], &a_font_bytes)) return;
  std::string s_family_name;
  if (!args[2]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[2]);
    if (*utf8) s_family_name.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_family_name{reinterpret_cast<const uint8_t*>(s_family_name.data()), s_family_name.size()};
  int32_t rc = forgeax_ui_add_font(a_doc, a_font_bytes, a_family_name);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_add_font"); return; }
}

void V8_ui_resource_response(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  uint32_t a_id = args[1]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_bytes)) return;
  int32_t rc = forgeax_ui_resource_response(a_doc, a_id, a_bytes);
  if (rc != 0) { ThrowLastNativeError(isolate, "ui_resource_response"); return; }
}

void V8_ui_apply_mutations(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint64_t a_doc = 0;
  if (!ExtractU64(isolate, ctx, args[0], &a_doc)) return;
  ForgeaxByteSlice a_mutation_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[1], &a_mutation_bytes)) return;
  uint32_t out_val = 0;
  int32_t rc = forgeax_ui_apply_mutations(a_doc, a_mutation_bytes, &out_val);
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
  std::string s_op;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_op.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_op{reinterpret_cast<const uint8_t*>(s_op.data()), s_op.size()};
  std::string s_args_json;
  if (!args[2]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[2]);
    if (*utf8) s_args_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_args_json{reinterpret_cast<const uint8_t*>(s_args_json.data()), s_args_json.size()};
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ui_query_json(a_doc, a_op, a_args_json, &out_val);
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
  uint32_t a_tex_id = args[2]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_revision = args[3]->Uint32Value(ctx).FromMaybe(0);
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
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[0], &a_bytes)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_decode_image_rgba(a_bytes, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_decode_image_rgba"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_transcode_ktx2_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[0], &a_bytes)) return;
  std::string s_target_format;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_target_format.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_target_format{reinterpret_cast<const uint8_t*>(s_target_format.data()), s_target_format.size()};
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_transcode_ktx2_sync(a_bytes, a_target_format, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_transcode_ktx2_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_unpack_native_ktx2_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[0], &a_bytes)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_unpack_native_ktx2_sync(a_bytes, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_unpack_native_ktx2_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_zstd_decompress_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[0], &a_bytes)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_zstd_decompress_sync(a_bytes, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_zstd_decompress_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_decode_meshopt_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  uint32_t a_count = args[0]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_stride = args[1]->Uint32Value(ctx).FromMaybe(0);
  ForgeaxByteSlice a_source{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_source)) return;
  std::string s_mode;
  if (!args[3]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[3]);
    if (*utf8) s_mode.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_mode{reinterpret_cast<const uint8_t*>(s_mode.data()), s_mode.size()};
  std::string s_filter;
  if (!args[4]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[4]);
    if (*utf8) s_filter.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_filter{reinterpret_cast<const uint8_t*>(s_filter.data()), s_filter.size()};
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_decode_meshopt_sync(a_count, a_stride, a_source, a_mode, a_filter, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_decode_meshopt_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_codec_decode_draco_sync(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[0], &a_bytes)) return;
  std::string s_config_json;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_config_json.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_config_json{reinterpret_cast<const uint8_t*>(s_config_json.data()), s_config_json.size()};
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_codec_decode_draco_sync(a_bytes, a_config_json, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "codec_decode_draco_sync"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_video_open(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_path;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_path.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_path{reinterpret_cast<const uint8_t*>(s_path.data()), s_path.size()};
  uint8_t a_looping = args[1]->BooleanValue(isolate) ? 1u : 0u;
  uint64_t out_val = 0;
  int32_t rc = forgeax_video_open(a_path, a_looping, &out_val);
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
  double a_time_ms = args[1]->NumberValue(ctx).FromMaybe(0.0);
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
  double a_time_ms = args[1]->NumberValue(ctx).FromMaybe(0.0);
  uint64_t a_kernel = 0;
  if (!ExtractU64(isolate, ctx, args[2], &a_kernel)) return;
  uint32_t a_tex_id = args[3]->Uint32Value(ctx).FromMaybe(0);
  uint32_t a_revision = args[4]->Uint32Value(ctx).FromMaybe(0);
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
  std::string s_path;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_path.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_path{reinterpret_cast<const uint8_t*>(s_path.data()), s_path.size()};
  int32_t rc = forgeax_io_mount_asset_root(a_path);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_mount_asset_root"); return; }
}

void V8_io_mount_data_root(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_path;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_path.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_path{reinterpret_cast<const uint8_t*>(s_path.data()), s_path.size()};
  int32_t rc = forgeax_io_mount_data_root(a_path);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_mount_data_root"); return; }
}

void V8_io_read_asset(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_rel_path;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_rel_path.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_rel_path{reinterpret_cast<const uint8_t*>(s_rel_path.data()), s_rel_path.size()};
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_read_asset(a_rel_path, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_read_asset"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_io_asset_exists(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_rel_path;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_rel_path.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_rel_path{reinterpret_cast<const uint8_t*>(s_rel_path.data()), s_rel_path.size()};
  uint8_t out_val = 0;
  int32_t rc = forgeax_io_asset_exists(a_rel_path, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_asset_exists"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_io_read_data(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_rel_path;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_rel_path.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_rel_path{reinterpret_cast<const uint8_t*>(s_rel_path.data()), s_rel_path.size()};
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_read_data(a_rel_path, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_read_data"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_io_write_data_atomic(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_rel_path;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_rel_path.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_rel_path{reinterpret_cast<const uint8_t*>(s_rel_path.data()), s_rel_path.size()};
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[1], &a_bytes)) return;
  int32_t rc = forgeax_io_write_data_atomic(a_rel_path, a_bytes);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_write_data_atomic"); return; }
}

void V8_io_delete_data(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_rel_path;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_rel_path.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_rel_path{reinterpret_cast<const uint8_t*>(s_rel_path.data()), s_rel_path.size()};
  uint8_t out_val = 0;
  int32_t rc = forgeax_io_delete_data(a_rel_path, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_delete_data"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_io_list_data_json(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_rel_dir;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_rel_dir.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_rel_dir{reinterpret_cast<const uint8_t*>(s_rel_dir.data()), s_rel_dir.size()};
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_list_data_json(a_rel_dir, &out_val);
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
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[0], &a_bytes)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_gzip_compress(a_bytes, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_gzip_compress"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_io_gzip_decompress(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  ForgeaxByteSlice a_bytes{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[0], &a_bytes)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_io_gzip_decompress(a_bytes, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "io_gzip_decompress"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_ext_load_library(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_path;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_path.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_path{reinterpret_cast<const uint8_t*>(s_path.data()), s_path.size()};
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ext_load_library(a_path, &out_val);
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
  std::string s_name;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_name.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_name{reinterpret_cast<const uint8_t*>(s_name.data()), s_name.size()};
  uint8_t out_val = 0;
  int32_t rc = forgeax_ext_has(a_name, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ext_has"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
}

void V8_ext_invoke(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_name;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_name.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_name{reinterpret_cast<const uint8_t*>(s_name.data()), s_name.size()};
  std::string s_method;
  if (!args[1]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[1]);
    if (*utf8) s_method.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_method{reinterpret_cast<const uint8_t*>(s_method.data()), s_method.size()};
  ForgeaxByteSlice a_payload{nullptr, 0};
  if (!ExtractByteSlice(isolate, args[2], &a_payload)) return;
  ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};
  int32_t rc = forgeax_ext_invoke(a_name, a_method, a_payload, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ext_invoke"); return; }
  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));
}

void V8_ext_unregister(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  (void)ctx;
  std::string s_name;
  if (!args[0]->IsNullOrUndefined()) {
    v8::String::Utf8Value utf8(isolate, args[0]);
    if (*utf8) s_name.assign(*utf8, static_cast<size_t>(utf8.length()));
  }
  ForgeaxByteSlice a_name{reinterpret_cast<const uint8_t*>(s_name.data()), s_name.size()};
  uint8_t out_val = 0;
  int32_t rc = forgeax_ext_unregister(a_name, &out_val);
  if (rc != 0) { ThrowLastNativeError(isolate, "ext_unregister"); return; }
  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));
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
  if (!is_worker && !bind("kernelSubmitPipelinedFrameAsync", V8_kernel_submit_pipelined_frame_async)) return false;
  if (!is_worker && !bind("kernelReadbackPoolTexture", V8_kernel_readback_pool_texture)) return false;
  if (!is_worker && !bind("kernelReadbackBuffer", V8_kernel_readback_buffer)) return false;
  if (!is_worker && !bind("kernelReadbackTicket", V8_kernel_readback_ticket)) return false;
  if (!is_worker && !bind("kernelFlush", V8_kernel_flush)) return false;
  if (!is_worker && !bind("kernelTrimPoolTextures", V8_kernel_trim_pool_textures)) return false;
  if (!is_worker && !bind("kernelRecoverDevice", V8_kernel_recover_device)) return false;
  if (!is_worker && !bind("kernelStatsJson", V8_kernel_stats_json)) return false;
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
  return true;
}

}  // namespace forgeax::v8host
