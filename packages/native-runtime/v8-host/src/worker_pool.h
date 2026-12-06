// Bounded Multi-Isolate Web Worker pool (1 OS thread + 1 isolated v8::Isolate per Worker).
// Uses v8::ValueSerializer / v8::ValueDeserializer for lossless cross-Isolate message passing.
#ifndef FORGEAX_WORKER_POOL_H
#define FORGEAX_WORKER_POOL_H

#include <v8.h>

#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>

namespace forgeax::v8host {

class V8Host;
struct WorkerRecord;
struct SerializedPayload;

class WorkerPool {
 public:
  WorkerPool(V8Host* parent, uint32_t max_workers);
  ~WorkerPool();

  WorkerPool(const WorkerPool&) = delete;
  WorkerPool& operator=(const WorkerPool&) = delete;

  uint32_t max_workers() const { return max_workers_; }
  size_t ActiveCount() const;

  // Spawns a worker Isolate and returns a JS NativeWorkerHandle object:
  // { postMessage, addEventListener, removeEventListener, terminate }
  v8::MaybeLocal<v8::Object> SpawnWorkerHandle(v8::Local<v8::Context> context,
                                               const std::string& script_or_source,
                                               bool is_blob,
                                               bool is_module,
                                               const std::string& name);

  void TerminateWorker(uint64_t worker_id);
  void TerminateAll();

  // Internal callbacks used by JS Worker handle methods and worker threads.
  void PostMessageToWorker(uint64_t worker_id, SerializedPayload payload);
  void AddParentListener(uint64_t worker_id,
                         const std::string& type,
                         v8::Local<v8::Function> listener);
  void RemoveParentListener(uint64_t worker_id,
                            const std::string& type,
                            v8::Local<v8::Function> listener);
  void SetParentOnHandler(uint64_t worker_id,
                          const std::string& type,
                          v8::Local<v8::Value> handler);
  v8::Local<v8::Value> GetParentOnHandler(uint64_t worker_id, const std::string& type);

 private:
  void DispatchMessageOnParent(uint64_t worker_id, std::vector<uint8_t> serialized_bytes);
  void DispatchErrorOnParent(uint64_t worker_id, const std::string& message);

  V8Host* parent_ = nullptr;
  uint32_t max_workers_ = 4;
  uint64_t next_worker_id_ = 1;
  mutable std::mutex mutex_;
  std::unordered_map<uint64_t, std::shared_ptr<WorkerRecord>> workers_;
};

}  // namespace forgeax::v8host

#endif  // FORGEAX_WORKER_POOL_H
