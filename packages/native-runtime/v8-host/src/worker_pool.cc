#include "worker_pool.h"

#include "v8_host.h"

#include <algorithm>
#include <atomic>
#include <cstdio>
#include <deque>
#include <mutex>
#include <thread>
#include <vector>

namespace forgeax::v8host {

struct WorkerRecord : std::enable_shared_from_this<WorkerRecord> {
  uint64_t id = 0;
  WorkerPool* pool = nullptr;
  V8Host* parent = nullptr;
  std::string script_or_source;
  bool is_blob = false;
  bool is_module = true;
  std::string name;
  std::string base_dir;

  std::atomic<bool> terminated{false};
  std::atomic<bool> ready{false};
  std::atomic<bool> exited{false};

  std::mutex state_mutex;
  V8Host* worker_host = nullptr;
  std::deque<SerializedPayload> early_messages;
  std::thread thread;

  // Parent-thread-only JS listener state (never touched from worker thread).
  std::vector<v8::Global<v8::Function>> parent_message_listeners;
  std::vector<v8::Global<v8::Function>> parent_error_listeners;
  v8::Global<v8::Value> parent_onmessage;
  v8::Global<v8::Value> parent_onerror;
};

namespace {

// Per-worker-isolate state stored inside worker global callbacks.
struct WorkerSelfState {
  std::weak_ptr<WorkerRecord> record;
  std::vector<v8::Global<v8::Function>> message_listeners;
  std::vector<v8::Global<v8::Function>> error_listeners;
};

struct HandleCallbackData {
  WorkerPool* pool;
  uint64_t worker_id;
  v8::Global<v8::Object> self_weak;
};

std::string ToUtf8(v8::Isolate* isolate, v8::Local<v8::Value> val) {
  if (val.IsEmpty() || val->IsNullOrUndefined()) return {};
  v8::String::Utf8Value utf8(isolate, val);
  if (!*utf8) return {};
  return std::string(*utf8, static_cast<size_t>(utf8.length()));
}

void DispatchMessageInsideWorker(V8Host& host,
                                 WorkerSelfState* self_state,
                                 SerializedPayload& payload) {
  v8::Isolate* isolate = host.isolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = host.context();
  v8::Context::Scope ctx_scope(ctx);
  v8::TryCatch try_catch(isolate);

  v8::Local<v8::Value> decoded;
  if (!DeserializeV8Payload(isolate, ctx, &payload).ToLocal(&decoded)) {
    std::string err = FormatV8Exception(isolate, ctx, try_catch);
    if (auto rec = self_state->record.lock()) {
      rec->parent->PostTask([pool = rec->pool, id = rec->id, err](V8Host&) {
        // Error callback delivered safely on parent Isolate thread.
        (void)pool;
        (void)id;
        std::fprintf(stderr, "[forgeax-worker] deserialize error: %s\n", err.c_str());
      });
    }
    return;
  }

  v8::Local<v8::Object> event = v8::Object::New(isolate);
  event->Set(ctx, v8::String::NewFromUtf8Literal(isolate, "data"), decoded).Check();
  v8::Local<v8::Value> argv[1] = {event};

  // Call `self.onmessage(event)` if defined.
  v8::Local<v8::Object> global = ctx->Global();
  v8::Local<v8::Value> onmsg;
  if (global->Get(ctx, v8::String::NewFromUtf8Literal(isolate, "onmessage")).ToLocal(&onmsg) &&
      onmsg->IsFunction()) {
    (void)onmsg.As<v8::Function>()->Call(ctx, global, 1, argv);
    if (try_catch.HasCaught()) {
      std::string err = FormatV8Exception(isolate, ctx, try_catch);
      try_catch.Reset();
      if (auto rec = self_state->record.lock()) {
        std::weak_ptr<WorkerRecord> weak = rec;
        rec->parent->PostTask([weak, err](V8Host&) {
          if (auto locked = weak.lock()) {
            // Re-enter via WorkerPool helper on parent thread.
            (void)locked;
          }
          std::fprintf(stderr, "[forgeax-worker] uncaught in onmessage: %s\n", err.c_str());
        });
      }
    }
  }

  // Snapshot listener handles so listeners can add/remove during dispatch.
  std::vector<v8::Local<v8::Function>> listeners;
  listeners.reserve(self_state->message_listeners.size());
  for (auto& g : self_state->message_listeners) {
    listeners.push_back(g.Get(isolate));
  }
  for (auto& fn : listeners) {
    (void)fn->Call(ctx, global, 1, argv);
    if (try_catch.HasCaught()) {
      std::string err = FormatV8Exception(isolate, ctx, try_catch);
      try_catch.Reset();
      std::fprintf(stderr, "[forgeax-worker] uncaught in message listener: %s\n", err.c_str());
    }
  }
}

void WorkerSelfPostMessage(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  auto* self_state = static_cast<WorkerSelfState*>(args.Data().As<v8::External>()->Value());
  auto rec = self_state->record.lock();
  if (!rec || rec->terminated.load(std::memory_order_acquire)) return;

  v8::Local<v8::Value> payload =
      args.Length() > 0 ? args[0] : v8::Undefined(isolate).As<v8::Value>();
  v8::Local<v8::Value> transfer =
      args.Length() > 1 ? args[1] : v8::Local<v8::Value>();
  auto serialized = std::make_shared<SerializedPayload>();
  if (!SerializeV8Payload(isolate, ctx, payload, transfer, serialized.get())) {
    return;
  }

  std::weak_ptr<WorkerRecord> weak = rec;
  rec->parent->PostTask([weak, data = std::move(serialized)](V8Host&) mutable {
    auto locked = weak.lock();
    if (!locked || locked->terminated.load(std::memory_order_acquire)) return;
    // Dispatch directly via parent Isolate context.
    V8Host* parent = locked->parent;
    v8::Isolate* p_iso = parent->isolate();
    v8::HandleScope p_scope(p_iso);
    v8::Local<v8::Context> p_ctx = parent->context();
    v8::Context::Scope p_ctx_scope(p_ctx);
    v8::TryCatch tc(p_iso);

    v8::Local<v8::Value> decoded;
    if (!DeserializeV8Payload(p_iso, p_ctx, data.get()).ToLocal(&decoded)) {
      std::fprintf(stderr,
                   "[forgeax-worker] parent deserialize error: %s\n",
                   FormatV8Exception(p_iso, p_ctx, tc).c_str());
      return;
    }

    v8::Local<v8::Object> event = v8::Object::New(p_iso);
    event->Set(p_ctx, v8::String::NewFromUtf8Literal(p_iso, "data"), decoded).Check();
    v8::Local<v8::Value> argv[1] = {event};

    if (!locked->parent_onmessage.IsEmpty()) {
      v8::Local<v8::Value> handler = locked->parent_onmessage.Get(p_iso);
      if (handler->IsFunction()) {
        (void)handler.As<v8::Function>()->Call(p_ctx, p_ctx->Global(), 1, argv);
        if (tc.HasCaught()) {
          std::fprintf(stderr,
                       "[forgeax-worker] parent onmessage exception: %s\n",
                       FormatV8Exception(p_iso, p_ctx, tc).c_str());
          tc.Reset();
        }
      }
    }

    std::vector<v8::Local<v8::Function>> listeners;
    listeners.reserve(locked->parent_message_listeners.size());
    for (auto& g : locked->parent_message_listeners) {
      listeners.push_back(g.Get(p_iso));
    }
    for (auto& fn : listeners) {
      (void)fn->Call(p_ctx, p_ctx->Global(), 1, argv);
      if (tc.HasCaught()) {
        std::fprintf(stderr,
                     "[forgeax-worker] parent listener exception: %s\n",
                     FormatV8Exception(p_iso, p_ctx, tc).c_str());
        tc.Reset();
      }
    }
  });
}

void WorkerSelfAddEventListener(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 2 || !args[1]->IsFunction()) return;
  auto* self_state = static_cast<WorkerSelfState*>(args.Data().As<v8::External>()->Value());
  std::string type = ToUtf8(isolate, args[0]);
  v8::Local<v8::Function> fn = args[1].As<v8::Function>();
  auto& vec = (type == "error") ? self_state->error_listeners : self_state->message_listeners;
  if (type != "message" && type != "error") return;
  for (auto& existing : vec) {
    if (existing.Get(isolate) == fn) return;
  }
  vec.emplace_back(isolate, fn);
}

void WorkerSelfRemoveEventListener(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 2 || !args[1]->IsFunction()) return;
  auto* self_state = static_cast<WorkerSelfState*>(args.Data().As<v8::External>()->Value());
  std::string type = ToUtf8(isolate, args[0]);
  v8::Local<v8::Function> fn = args[1].As<v8::Function>();
  auto& vec = (type == "error") ? self_state->error_listeners : self_state->message_listeners;
  if (type != "message" && type != "error") return;
  vec.erase(std::remove_if(vec.begin(),
                           vec.end(),
                           [&](const v8::Global<v8::Function>& g) {
                             return g.Get(isolate) == fn;
                           }),
            vec.end());
}

void WorkerSelfDispatchMessageListeners(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  auto* self_state = static_cast<WorkerSelfState*>(args.Data().As<v8::External>()->Value());
  v8::Local<v8::Value> argv[1] = {
      args.Length() > 0 ? args[0] : v8::Undefined(isolate).As<v8::Value>()};
  std::vector<v8::Local<v8::Function>> listeners;
  listeners.reserve(self_state->message_listeners.size());
  for (auto& g : self_state->message_listeners) {
    listeners.push_back(g.Get(isolate));
  }
  v8::Local<v8::Object> global = ctx->Global();
  for (auto& fn : listeners) {
    (void)fn->Call(ctx, global, 1, argv);
  }
}

void WorkerSelfClose(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  auto* self_state = static_cast<WorkerSelfState*>(args.Data().As<v8::External>()->Value());
  if (auto rec = self_state->record.lock()) {
    rec->terminated.store(true, std::memory_order_release);
  }
  if (V8Host* host = V8Host::FromIsolate(isolate)) {
    host->RequestStop();
  }
}

bool LooksLikeEsModule(const std::string& src) {
  return src.find("import ") != std::string::npos || src.find("export ") != std::string::npos ||
         src.find("import(") != std::string::npos;
}

void WorkerThreadMain(std::shared_ptr<WorkerRecord> rec) {
  HostConfig cfg;
  cfg.is_worker = true;
  cfg.base_dir = rec->base_dir;
  cfg.jitless = rec->parent->config().jitless;

  std::string create_err;
  std::unique_ptr<V8Host> host = V8Host::Create(cfg, &create_err);
  if (!host) {
    rec->exited.store(true, std::memory_order_release);
    std::weak_ptr<WorkerRecord> weak = rec;
    rec->parent->PostTask([weak, msg = create_err](V8Host&) {
      if (auto locked = weak.lock()) {
        V8Host* parent = locked->parent;
        v8::Isolate* iso = parent->isolate();
        v8::HandleScope hs(iso);
        v8::Local<v8::Context> ctx = parent->context();
        v8::Context::Scope cs(ctx);
        v8::Local<v8::Object> ev = v8::Object::New(iso);
        ev->Set(ctx,
                v8::String::NewFromUtf8Literal(iso, "message"),
                v8::String::NewFromUtf8(iso, msg.data(), v8::NewStringType::kNormal, static_cast<int>(msg.size()))
                    .ToLocalChecked())
            .Check();
        v8::Local<v8::Value> argv[1] = {ev};
        for (auto& g : locked->parent_error_listeners) {
          (void)g.Get(iso)->Call(ctx, ctx->Global(), 1, argv);
        }
      }
    });
    return;
  }

  auto self_state = std::make_unique<WorkerSelfState>();
  self_state->record = rec;

  // Install Worker-scope globals: self, postMessage, addEventListener, removeEventListener, close, name.
  {
    v8::Isolate* iso = host->isolate();
    v8::Isolate::Scope iso_scope(iso);
    v8::HandleScope hs(iso);
    v8::Local<v8::Context> ctx = host->context();
    v8::Context::Scope cs(ctx);
    v8::Local<v8::Object> global = ctx->Global();
    v8::Local<v8::External> ext = v8::External::New(iso, self_state.get());

    global->Set(ctx, v8::String::NewFromUtf8Literal(iso, "self"), global).Check();
    global
        ->Set(ctx,
              v8::String::NewFromUtf8Literal(iso, "name"),
              v8::String::NewFromUtf8(iso,
                                      rec->name.data(),
                                      v8::NewStringType::kNormal,
                                      static_cast<int>(rec->name.size()))
                  .ToLocalChecked())
        .Check();
    global
        ->Set(ctx,
              v8::String::NewFromUtf8Literal(iso, "postMessage"),
              v8::Function::New(ctx, &WorkerSelfPostMessage, ext).ToLocalChecked())
        .Check();
    global
        ->Set(ctx,
              v8::String::NewFromUtf8Literal(iso, "addEventListener"),
              v8::Function::New(ctx, &WorkerSelfAddEventListener, ext).ToLocalChecked())
        .Check();
    global
        ->Set(ctx,
              v8::String::NewFromUtf8Literal(iso, "removeEventListener"),
              v8::Function::New(ctx, &WorkerSelfRemoveEventListener, ext).ToLocalChecked())
        .Check();
    global
        ->Set(ctx,
              v8::String::NewFromUtf8Literal(iso, "close"),
              v8::Function::New(ctx, &WorkerSelfClose, ext).ToLocalChecked())
        .Check();
    global
        ->Set(ctx,
              v8::String::NewFromUtf8Literal(iso, "__forgeaxWorkerDispatchMessage"),
              v8::Function::New(ctx, &WorkerSelfDispatchMessageListeners, ext).ToLocalChecked())
        .Check();
    global->Set(ctx, v8::String::NewFromUtf8Literal(iso, "onmessage"), v8::Null(iso)).Check();
    global->Set(ctx, v8::String::NewFromUtf8Literal(iso, "onerror"), v8::Null(iso)).Check();
  }

  // Publish host pointer so TerminateWorker() can interrupt/wake this worker.
  {
    std::lock_guard<std::mutex> lock(rec->state_mutex);
    rec->worker_host = host.get();
  }

  // Execute the worker entry script or module.
  std::string run_err;
  bool ok = false;
  if (!rec->terminated.load(std::memory_order_acquire)) {
    if (rec->is_blob) {
      std::string res_name = "blob:forgeax-worker/" + std::to_string(rec->id);
      if (rec->is_module || LooksLikeEsModule(rec->script_or_source)) {
        ok = host->RunModuleSource(rec->script_or_source, res_name, &run_err);
      } else {
        ok = host->RunClassicScript(rec->script_or_source, res_name, &run_err);
      }
    } else {
      ok = host->RunModuleFile(rec->script_or_source, &run_err);
    }
  }

  if (!ok && !rec->terminated.load(std::memory_order_acquire)) {
    std::weak_ptr<WorkerRecord> weak = rec;
    rec->parent->PostTask([weak, msg = run_err](V8Host&) {
      if (auto locked = weak.lock()) {
        if (locked->terminated.load(std::memory_order_acquire)) return;
        V8Host* parent = locked->parent;
        v8::Isolate* iso = parent->isolate();
        v8::HandleScope hs(iso);
        v8::Local<v8::Context> ctx = parent->context();
        v8::Context::Scope cs(ctx);
        v8::Local<v8::Object> ev = v8::Object::New(iso);
        ev->Set(ctx,
                v8::String::NewFromUtf8Literal(iso, "message"),
                v8::String::NewFromUtf8(iso,
                                        msg.data(),
                                        v8::NewStringType::kNormal,
                                        static_cast<int>(msg.size()))
                    .ToLocalChecked())
            .Check();
        v8::Local<v8::Value> argv[1] = {ev};
        if (!locked->parent_onerror.IsEmpty() && locked->parent_onerror.Get(iso)->IsFunction()) {
          (void)locked->parent_onerror.Get(iso).As<v8::Function>()->Call(
              ctx, ctx->Global(), 1, argv);
        }
        for (auto& g : locked->parent_error_listeners) {
          (void)g.Get(iso)->Call(ctx, ctx->Global(), 1, argv);
        }
      }
    });
  }

  // Mark ready and flush any messages that arrived before the worker script finished loading.
  std::deque<SerializedPayload> queued;
  {
    std::lock_guard<std::mutex> lock(rec->state_mutex);
    rec->ready.store(true, std::memory_order_release);
    queued.swap(rec->early_messages);
  }
  WorkerSelfState* raw_self = self_state.get();
  for (auto& msg : queued) {
    auto shared_payload = std::make_shared<SerializedPayload>(std::move(msg));
    host->PostTask([raw_self, payload = std::move(shared_payload)](V8Host& h) {
      DispatchMessageInsideWorker(h, raw_self, *payload);
    });
  }

  // Keep worker Isolate alive pumping posted messages and timers until close() or terminate().
  while (!rec->terminated.load(std::memory_order_acquire) && !host->IsStopping()) {
    host->PumpOnce(/*wait_if_idle=*/true, /*max_wait_ms=*/50);
  }

  // Clear host pointer before destroying V8Host and Persistent handles.
  {
    std::lock_guard<std::mutex> lock(rec->state_mutex);
    rec->worker_host = nullptr;
  }
  self_state->message_listeners.clear();
  self_state->error_listeners.clear();
  host.reset();
  rec->exited.store(true, std::memory_order_release);
}

// JS callbacks installed on each NativeWorkerHandle object returned to parent Isolate.
void HandlePostMessage(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  auto* data = static_cast<HandleCallbackData*>(args.Data().As<v8::External>()->Value());
  v8::Local<v8::Value> msg = args.Length() > 0 ? args[0] : v8::Undefined(isolate).As<v8::Value>();
  v8::Local<v8::Value> transfer = args.Length() > 1 ? args[1] : v8::Local<v8::Value>();
  SerializedPayload payload;
  if (!SerializeV8Payload(isolate, ctx, msg, transfer, &payload)) return;
  data->pool->PostMessageToWorker(data->worker_id, std::move(payload));
}

void HandleAddEventListener(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 2 || !args[1]->IsFunction()) return;
  auto* data = static_cast<HandleCallbackData*>(args.Data().As<v8::External>()->Value());
  data->pool->AddParentListener(
      data->worker_id, ToUtf8(isolate, args[0]), args[1].As<v8::Function>());
}

void HandleRemoveEventListener(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  if (args.Length() < 2 || !args[1]->IsFunction()) return;
  auto* data = static_cast<HandleCallbackData*>(args.Data().As<v8::External>()->Value());
  data->pool->RemoveParentListener(
      data->worker_id, ToUtf8(isolate, args[0]), args[1].As<v8::Function>());
}

void HandleTerminate(const v8::FunctionCallbackInfo<v8::Value>& args) {
  auto* data = static_cast<HandleCallbackData*>(args.Data().As<v8::External>()->Value());
  data->pool->TerminateWorker(data->worker_id);
}

void HandleDataWeakCallback(const v8::WeakCallbackInfo<HandleCallbackData>& info) {
  auto* data = info.GetParameter();
  data->self_weak.Reset();
  delete data;
}

}  // namespace

WorkerPool::WorkerPool(V8Host* parent, uint32_t max_workers)
    : parent_(parent), max_workers_(std::max<uint32_t>(1, max_workers)) {}

WorkerPool::~WorkerPool() {
  TerminateAll();
}

size_t WorkerPool::ActiveCount() const {
  std::lock_guard<std::mutex> lock(mutex_);
  size_t count = 0;
  for (const auto& kv : workers_) {
    if (!kv.second->terminated.load(std::memory_order_acquire) &&
        !kv.second->exited.load(std::memory_order_acquire)) {
      ++count;
    }
  }
  return count;
}

v8::MaybeLocal<v8::Object> WorkerPool::SpawnWorkerHandle(v8::Local<v8::Context> context,
                                                         const std::string& script_or_source,
                                                         bool is_blob,
                                                         bool is_module,
                                                         const std::string& name) {
  v8::Isolate* isolate = parent_->isolate();
  v8::EscapableHandleScope scope(isolate);

  std::shared_ptr<WorkerRecord> rec;
  uint64_t worker_id = 0;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    // Reclaim any workers that already self-closed.
    for (auto it = workers_.begin(); it != workers_.end();) {
      if (it->second->exited.load(std::memory_order_acquire)) {
        if (it->second->thread.joinable()) it->second->thread.join();
        it = workers_.erase(it);
      } else {
        ++it;
      }
    }
    if (workers_.size() >= max_workers_) {
      std::string msg = "WorkerPool capacity reached (" + std::to_string(max_workers_) +
                        " concurrent Isolates). Terminate an idle Worker before spawning another.";
      isolate->ThrowException(v8::Exception::Error(
          v8::String::NewFromUtf8(
              isolate, msg.data(), v8::NewStringType::kNormal, static_cast<int>(msg.size()))
              .ToLocalChecked()));
      return v8::MaybeLocal<v8::Object>();
    }
    worker_id = next_worker_id_++;
    rec = std::make_shared<WorkerRecord>();
    rec->id = worker_id;
    rec->pool = this;
    rec->parent = parent_;
    rec->script_or_source = script_or_source;
    rec->is_blob = is_blob;
    rec->is_module = is_module;
    rec->name = name;
    rec->base_dir = parent_->config().base_dir;
    workers_.emplace(worker_id, rec);
  }

  rec->thread = std::thread(&WorkerThreadMain, rec);

  // Build JS NativeWorkerHandle object.
  v8::Local<v8::Object> handle = v8::Object::New(isolate);
  auto* cb_data = new HandleCallbackData{this, worker_id, {}};
  v8::Local<v8::External> ext = v8::External::New(isolate, cb_data);

  // Tie HandleCallbackData lifetime to the JS handle object (zero leak).
  cb_data->self_weak.Reset(isolate, handle);
  cb_data->self_weak.SetWeak(
      cb_data,
      &HandleDataWeakCallback,
      v8::WeakCallbackType::kParameter);

  handle
      ->Set(context,
            v8::String::NewFromUtf8Literal(isolate, "postMessage"),
            v8::Function::New(context, &HandlePostMessage, ext).ToLocalChecked())
      .Check();
  handle
      ->Set(context,
            v8::String::NewFromUtf8Literal(isolate, "addEventListener"),
            v8::Function::New(context, &HandleAddEventListener, ext).ToLocalChecked())
      .Check();
  handle
      ->Set(context,
            v8::String::NewFromUtf8Literal(isolate, "removeEventListener"),
            v8::Function::New(context, &HandleRemoveEventListener, ext).ToLocalChecked())
      .Check();
  handle
      ->Set(context,
            v8::String::NewFromUtf8Literal(isolate, "terminate"),
            v8::Function::New(context, &HandleTerminate, ext).ToLocalChecked())
      .Check();

  return scope.Escape(handle);
}

void WorkerPool::PostMessageToWorker(uint64_t worker_id, SerializedPayload serialized_payload) {
  std::shared_ptr<WorkerRecord> rec;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = workers_.find(worker_id);
    if (it == workers_.end()) return;
    rec = it->second;
  }
  if (rec->terminated.load(std::memory_order_acquire)) return;

  std::lock_guard<std::mutex> lock(rec->state_mutex);
  if (!rec->ready.load(std::memory_order_acquire) || !rec->worker_host) {
    rec->early_messages.push_back(std::move(serialized_payload));
    return;
  }

  V8Host* host = rec->worker_host;
  auto shared_payload = std::make_shared<SerializedPayload>(std::move(serialized_payload));
  host->PostTask([payload = std::move(shared_payload)](V8Host& h) {
    v8::Isolate* iso = h.isolate();
    v8::HandleScope hs(iso);
    v8::Local<v8::Context> ctx = h.context();
    v8::Context::Scope cs(ctx);
    v8::TryCatch tc(iso);

    v8::Local<v8::Value> decoded;
    if (!DeserializeV8Payload(iso, ctx, payload.get()).ToLocal(&decoded)) {
      std::fprintf(stderr,
                   "[forgeax-worker] deserialize error: %s\n",
                   FormatV8Exception(iso, ctx, tc).c_str());
      return;
    }

    v8::Local<v8::Object> event = v8::Object::New(iso);
    event->Set(ctx, v8::String::NewFromUtf8Literal(iso, "data"), decoded).Check();
    v8::Local<v8::Value> argv[1] = {event};

    v8::Local<v8::Object> global = ctx->Global();
    // Retrieve WorkerSelfState via the postMessage function's hidden data? Simpler: invoke
    // self.onmessage + dispatch via internal helper stored on global or directly check onmessage.
    v8::Local<v8::Value> onmsg;
    if (global->Get(ctx, v8::String::NewFromUtf8Literal(iso, "onmessage")).ToLocal(&onmsg) &&
        onmsg->IsFunction()) {
      (void)onmsg.As<v8::Function>()->Call(ctx, global, 1, argv);
      if (tc.HasCaught()) {
        std::fprintf(stderr,
                     "[forgeax-worker] uncaught in onmessage: %s\n",
                     FormatV8Exception(iso, ctx, tc).c_str());
        tc.Reset();
      }
    }
    v8::Local<v8::Value> dispatch_fn;
    if (global
            ->Get(ctx, v8::String::NewFromUtf8Literal(iso, "__forgeaxWorkerDispatchMessage"))
            .ToLocal(&dispatch_fn) &&
        dispatch_fn->IsFunction()) {
      (void)dispatch_fn.As<v8::Function>()->Call(ctx, global, 1, argv);
      if (tc.HasCaught()) {
        std::fprintf(stderr,
                     "[forgeax-worker] uncaught in message listener: %s\n",
                     FormatV8Exception(iso, ctx, tc).c_str());
        tc.Reset();
      }
    }
  });
}

void WorkerPool::AddParentListener(uint64_t worker_id,
                                   const std::string& type,
                                   v8::Local<v8::Function> listener) {
  std::shared_ptr<WorkerRecord> rec;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = workers_.find(worker_id);
    if (it == workers_.end()) return;
    rec = it->second;
  }
  v8::Isolate* isolate = parent_->isolate();
  auto& vec = (type == "error") ? rec->parent_error_listeners : rec->parent_message_listeners;
  if (type != "message" && type != "error") return;
  for (const auto& existing : vec) {
    if (existing.Get(isolate) == listener) return;
  }
  vec.emplace_back(isolate, listener);
}

void WorkerPool::RemoveParentListener(uint64_t worker_id,
                                      const std::string& type,
                                      v8::Local<v8::Function> listener) {
  std::shared_ptr<WorkerRecord> rec;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = workers_.find(worker_id);
    if (it == workers_.end()) return;
    rec = it->second;
  }
  v8::Isolate* isolate = parent_->isolate();
  auto& vec = (type == "error") ? rec->parent_error_listeners : rec->parent_message_listeners;
  if (type != "message" && type != "error") return;
  vec.erase(std::remove_if(vec.begin(),
                           vec.end(),
                           [&](const v8::Global<v8::Function>& g) {
                             return g.Get(isolate) == listener;
                           }),
            vec.end());
}

void WorkerPool::SetParentOnHandler(uint64_t worker_id,
                                    const std::string& type,
                                    v8::Local<v8::Value> handler) {
  std::shared_ptr<WorkerRecord> rec;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = workers_.find(worker_id);
    if (it == workers_.end()) return;
    rec = it->second;
  }
  v8::Isolate* isolate = parent_->isolate();
  if (type == "message") {
    rec->parent_onmessage.Reset(isolate, handler);
  } else if (type == "error") {
    rec->parent_onerror.Reset(isolate, handler);
  }
}

v8::Local<v8::Value> WorkerPool::GetParentOnHandler(uint64_t worker_id, const std::string& type) {
  v8::Isolate* isolate = parent_->isolate();
  std::shared_ptr<WorkerRecord> rec;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = workers_.find(worker_id);
    if (it == workers_.end()) return v8::Null(isolate);
    rec = it->second;
  }
  if (type == "message" && !rec->parent_onmessage.IsEmpty()) {
    return rec->parent_onmessage.Get(isolate);
  }
  if (type == "error" && !rec->parent_onerror.IsEmpty()) {
    return rec->parent_onerror.Get(isolate);
  }
  return v8::Null(isolate);
}

void WorkerPool::TerminateWorker(uint64_t worker_id) {
  std::shared_ptr<WorkerRecord> rec;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = workers_.find(worker_id);
    if (it == workers_.end()) return;
    rec = std::move(it->second);
    workers_.erase(it);
  }

  rec->terminated.store(true, std::memory_order_release);
  {
    std::lock_guard<std::mutex> lock(rec->state_mutex);
    if (rec->worker_host) {
      rec->worker_host->RequestStop();
      rec->worker_host->isolate()->TerminateExecution();
    }
  }
  if (rec->thread.joinable()) {
    rec->thread.join();
  }
  rec->parent_message_listeners.clear();
  rec->parent_error_listeners.clear();
  rec->parent_onmessage.Reset();
  rec->parent_onerror.Reset();
}

void WorkerPool::TerminateAll() {
  std::vector<std::shared_ptr<WorkerRecord>> all;
  {
    std::lock_guard<std::mutex> lock(mutex_);
    all.reserve(workers_.size());
    for (auto& kv : workers_) {
      all.push_back(std::move(kv.second));
    }
    workers_.clear();
  }
  for (auto& rec : all) {
    rec->terminated.store(true, std::memory_order_release);
    std::lock_guard<std::mutex> lock(rec->state_mutex);
    if (rec->worker_host) {
      rec->worker_host->RequestStop();
      rec->worker_host->isolate()->TerminateExecution();
    }
  }
  for (auto& rec : all) {
    if (rec->thread.joinable()) {
      rec->thread.join();
    }
    rec->parent_message_listeners.clear();
    rec->parent_error_listeners.clear();
    rec->parent_onmessage.Reset();
    rec->parent_onerror.Reset();
  }
}

}  // namespace forgeax::v8host
