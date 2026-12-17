#include "v8_profiler_bridge.h"

#include <v8-profiler.h>

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#if defined(__APPLE__)
#include <TargetConditionals.h>
#include <mach/mach.h>
#if defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE
#include <os/proc.h>
#endif
#elif defined(__ANDROID__) || defined(__linux__)
#include <fstream>
#elif defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <psapi.h>
#endif

namespace forgeax::v8host {
namespace {

void AppendJsonString(std::string& out, const char* data, size_t len) {
  out.push_back('"');
  if (data) {
    for (size_t i = 0; i < len; ++i) {
      const unsigned char ch = static_cast<unsigned char>(data[i]);
      switch (ch) {
        case '"':
          out.append("\\\"");
          break;
        case '\\':
          out.append("\\\\");
          break;
        case '\b':
          out.append("\\b");
          break;
        case '\f':
          out.append("\\f");
          break;
        case '\n':
          out.append("\\n");
          break;
        case '\r':
          out.append("\\r");
          break;
        case '\t':
          out.append("\\t");
          break;
        default:
          if (ch < 0x20) {
            char esc[8];
            std::snprintf(esc, sizeof(esc), "\\u%04x", static_cast<unsigned int>(ch));
            out.append(esc);
          } else {
            out.push_back(static_cast<char>(ch));
          }
          break;
      }
    }
  }
  out.push_back('"');
}

void AppendJsonCStr(std::string& out, const char* s) {
  if (!s) {
    out.append("\"\"");
    return;
  }
  AppendJsonString(out, s, std::strlen(s));
}

void AppendJsonV8Str(std::string& out, v8::Isolate* isolate, v8::Local<v8::String> s) {
  if (s.IsEmpty()) {
    out.append("\"\"");
    return;
  }
  v8::String::Utf8Value utf8(isolate, s);
  if (*utf8) {
    AppendJsonString(out, *utf8, static_cast<size_t>(utf8.length()));
  } else {
    out.append("\"\"");
  }
}

int ToZeroBasedLineOrCol(int one_based) {
  return one_based > 0 ? (one_based - 1) : -1;
}

void CollectCpuProfileNodes(const v8::CpuProfileNode* node,
                            std::vector<const v8::CpuProfileNode*>& out) {
  if (!node) return;
  out.push_back(node);
  const int count = node->GetChildrenCount();
  for (int i = 0; i < count; ++i) {
    CollectCpuProfileNodes(node->GetChild(i), out);
  }
}

std::string SerializeCpuProfileToJson(const v8::CpuProfile* profile) {
  std::string out;
  out.reserve(65536);

  std::vector<const v8::CpuProfileNode*> nodes;
  if (const v8::CpuProfileNode* root = profile->GetTopDownRoot()) {
    CollectCpuProfileNodes(root, nodes);
  }

  out.append("{\"nodes\":[");
  for (size_t i = 0; i < nodes.size(); ++i) {
    if (i > 0) out.push_back(',');
    const v8::CpuProfileNode* n = nodes[i];
    out.append("{\"id\":");
    out.append(std::to_string(n->GetNodeId()));
    out.append(",\"callFrame\":{\"functionName\":");
    AppendJsonCStr(out, n->GetFunctionNameStr());
    out.append(",\"scriptId\":\"");
    out.append(std::to_string(n->GetScriptId()));
    out.append("\",\"url\":");
    AppendJsonCStr(out, n->GetScriptResourceNameStr());
    out.append(",\"lineNumber\":");
    out.append(std::to_string(ToZeroBasedLineOrCol(n->GetLineNumber())));
    out.append(",\"columnNumber\":");
    out.append(std::to_string(ToZeroBasedLineOrCol(n->GetColumnNumber())));
    out.append("},\"hitCount\":");
    out.append(std::to_string(n->GetHitCount()));

    const int child_count = n->GetChildrenCount();
    if (child_count > 0) {
      out.append(",\"children\":[");
      for (int c = 0; c < child_count; ++c) {
        if (c > 0) out.push_back(',');
        out.append(std::to_string(n->GetChild(c)->GetNodeId()));
      }
      out.push_back(']');
    }

    const unsigned int line_count = n->GetHitLineCount();
    if (line_count > 0) {
      std::vector<v8::CpuProfileNode::LineTick> ticks(line_count);
      if (n->GetLineTicks(ticks.data(), line_count)) {
        out.append(",\"positionTicks\":[");
        for (unsigned int t = 0; t < line_count; ++t) {
          if (t > 0) out.push_back(',');
          out.append("{\"line\":");
          out.append(std::to_string(ticks[t].line));
          out.append(",\"ticks\":");
          out.append(std::to_string(ticks[t].hit_count));
          out.push_back('}');
        }
        out.push_back(']');
      }
    }
    out.push_back('}');
  }

  const int sample_count = profile->GetSamplesCount();
  int64_t start_us = profile->GetStartTime();
  int64_t end_us = profile->GetEndTime();
  for (int i = 0; i < sample_count; ++i) {
    const int64_t ts = profile->GetSampleTimestamp(i);
    if (ts > end_us) end_us = ts;
  }
  if (end_us <= start_us) {
    end_us = start_us + 1;
  }

  out.append("],\"startTime\":");
  out.append(std::to_string(start_us));
  out.append(",\"endTime\":");
  out.append(std::to_string(end_us));

  out.append(",\"samples\":[");
  for (int i = 0; i < sample_count; ++i) {
    if (i > 0) out.push_back(',');
    const v8::CpuProfileNode* sample = profile->GetSample(i);
    out.append(std::to_string(sample ? sample->GetNodeId() : 0u));
  }

  out.append("],\"timeDeltas\":[");
  int64_t prev_ts = start_us;
  for (int i = 0; i < sample_count; ++i) {
    if (i > 0) out.push_back(',');
    int64_t ts = profile->GetSampleTimestamp(i);
    if (ts < start_us) ts = start_us;
    if (ts > end_us) ts = end_us;
    const int64_t delta = ts - prev_ts;
    prev_ts = ts;
    out.append(std::to_string(delta));
  }
  out.append("]}");
  return out;
}

void SerializeAllocationNode(std::string& out,
                             v8::Isolate* isolate,
                             const v8::AllocationProfile::Node* node) {
  if (!node) {
    out.append(
        "{\"callFrame\":{\"functionName\":\"(root)\",\"scriptId\":\"0\",\"url\":\"\","
        "\"lineNumber\":-1,\"columnNumber\":-1},\"id\":1,\"selfSize\":0,\"children\":[]}");
    return;
  }
  uint64_t self_size = 0;
  for (const auto& alloc : node->allocations) {
    self_size += static_cast<uint64_t>(alloc.size) * static_cast<uint64_t>(alloc.count);
  }
  out.append("{\"callFrame\":{\"functionName\":");
  AppendJsonV8Str(out, isolate, node->name);
  out.append(",\"scriptId\":\"");
  out.append(std::to_string(node->script_id));
  out.append("\",\"url\":");
  AppendJsonV8Str(out, isolate, node->script_name);
  out.append(",\"lineNumber\":");
  out.append(std::to_string(ToZeroBasedLineOrCol(node->line_number)));
  out.append(",\"columnNumber\":");
  out.append(std::to_string(ToZeroBasedLineOrCol(node->column_number)));
  out.append("},\"id\":");
  out.append(std::to_string(node->node_id));
  out.append(",\"selfSize\":");
  out.append(std::to_string(self_size));
  out.append(",\"children\":[");
  for (size_t i = 0; i < node->children.size(); ++i) {
    if (i > 0) out.push_back(',');
    SerializeAllocationNode(out, isolate, node->children[i]);
  }
  out.append("]}");
}

std::string SerializeAllocationProfileToJson(v8::Isolate* isolate,
                                             v8::AllocationProfile* profile) {
  std::string out;
  out.reserve(32768);
  out.append("{\"head\":");
  SerializeAllocationNode(out, isolate, profile->GetRootNode());
  out.append(",\"samples\":[");
  const auto& samples = profile->GetSamples();
  for (size_t i = 0; i < samples.size(); ++i) {
    if (i > 0) out.push_back(',');
    const auto& s = samples[i];
    const uint64_t total_size = static_cast<uint64_t>(s.size) * static_cast<uint64_t>(s.count);
    out.append("{\"size\":");
    out.append(std::to_string(total_size));
    out.append(",\"nodeId\":");
    out.append(std::to_string(s.node_id));
    out.append(",\"ordinal\":");
    out.append(std::to_string(s.sample_id));
    out.push_back('}');
  }
  out.append("]}");
  return out;
}

void SetNumProp(v8::Isolate* isolate,
                v8::Local<v8::Context> ctx,
                v8::Local<v8::Object> obj,
                const char* key,
                double value) {
  obj->Set(ctx,
           v8::String::NewFromUtf8(isolate, key).ToLocalChecked(),
           v8::Number::New(isolate, value))
      .Check();
}

#if defined(__ANDROID__) || defined(__linux__)
bool ParseProcStatusKbLine(const std::string& line, const char* prefix, uint64_t* out_bytes) {
  const size_t prefix_len = std::strlen(prefix);
  if (line.size() <= prefix_len || line.compare(0, prefix_len, prefix) != 0) {
    return false;
  }
  const char* p = line.c_str() + prefix_len;
  while (*p == ' ' || *p == '\t') ++p;
  char* end = nullptr;
  const unsigned long long kb = std::strtoull(p, &end, 10);
  if (end == p) return false;
  *out_bytes = static_cast<uint64_t>(kb) * 1024ULL;
  return true;
}
#endif

}  // namespace

void V8ProfilerBridge::Dispose(v8::Isolate* isolate) {
  if (heap_profiler_active_ && isolate) {
    if (v8::HeapProfiler* hp = isolate->GetHeapProfiler()) {
      hp->StopSamplingHeapProfiler();
    }
    heap_profiler_active_ = false;
  }
  if (cpu_profiler_) {
    if (isolate) {
      for (const std::string& title : active_cpu_titles_) {
        v8::Local<v8::String> v8_title =
            v8::String::NewFromUtf8(isolate,
                                    title.data(),
                                    v8::NewStringType::kNormal,
                                    static_cast<int>(title.size()))
                .ToLocalChecked();
        if (v8::CpuProfile* p = cpu_profiler_->StopProfiling(v8_title)) {
          p->Delete();
        }
      }
    }
    active_cpu_titles_.clear();
    cpu_profiler_->Dispose();
    cpu_profiler_ = nullptr;
  }
}

bool V8ProfilerBridge::StartCpuProfile(v8::Isolate* isolate,
                                       const std::string& title,
                                       int sampling_interval_us) {
  if (!isolate) return false;
  if (!cpu_profiler_) {
    cpu_profiler_ =
        v8::CpuProfiler::New(isolate, v8::kDebugNaming, v8::kLazyLogging);
    if (!cpu_profiler_) return false;
  }
  const int clamped_us = std::clamp(sampling_interval_us > 0 ? sampling_interval_us : 1000,
                                    100,
                                    100000);
  if (active_cpu_titles_.empty()) {
    cpu_profiler_->SetSamplingInterval(clamped_us);
  }
  v8::Local<v8::String> v8_title =
      v8::String::NewFromUtf8(isolate,
                              title.data(),
                              v8::NewStringType::kNormal,
                              static_cast<int>(title.size()))
          .ToLocalChecked();
  const v8::CpuProfilingStatus status =
      cpu_profiler_->StartProfiling(v8_title, v8::kLeafNodeLineNumbers, true);
  if (status != v8::CpuProfilingStatus::kStarted) {
    return false;
  }
  active_cpu_titles_.push_back(title);
  return true;
}

std::string V8ProfilerBridge::StopCpuProfileJson(v8::Isolate* isolate,
                                                 const std::string& title) {
  if (!isolate || !cpu_profiler_) return {};
  // Ensure at least one final sample is recorded even for brief windows.
  v8::CpuProfiler::CollectSample(isolate);
  v8::Local<v8::String> v8_title =
      v8::String::NewFromUtf8(isolate,
                              title.data(),
                              v8::NewStringType::kNormal,
                              static_cast<int>(title.size()))
          .ToLocalChecked();
  v8::CpuProfile* profile = cpu_profiler_->StopProfiling(v8_title);
  if (!profile) return {};

  if (!title.empty()) {
    auto it = std::find(active_cpu_titles_.begin(), active_cpu_titles_.end(), title);
    if (it != active_cpu_titles_.end()) active_cpu_titles_.erase(it);
  } else if (!active_cpu_titles_.empty()) {
    active_cpu_titles_.pop_back();
  }

  std::string json = SerializeCpuProfileToJson(profile);
  profile->Delete();
  return json;
}

bool V8ProfilerBridge::StartHeapProfile(v8::Isolate* isolate,
                                        uint64_t sampling_interval_bytes,
                                        int stack_depth,
                                        uint32_t flags) {
  if (!isolate || heap_profiler_active_) return false;
  v8::HeapProfiler* hp = isolate->GetHeapProfiler();
  if (!hp) return false;
  const uint64_t interval =
      std::clamp<uint64_t>(sampling_interval_bytes > 0 ? sampling_interval_bytes : 32768ULL,
                           4096ULL,
                           16ULL * 1024ULL * 1024ULL);
  const int depth = std::clamp(stack_depth > 0 ? stack_depth : 32, 4, 128);
  const auto sampling_flags = static_cast<v8::HeapProfiler::SamplingFlags>(flags);
  if (!hp->StartSamplingHeapProfiler(interval, depth, sampling_flags)) {
    return false;
  }
  heap_profiler_active_ = true;
  return true;
}

std::string V8ProfilerBridge::StopHeapProfileJson(v8::Isolate* isolate) {
  if (!isolate || !heap_profiler_active_) return {};
  v8::HeapProfiler* hp = isolate->GetHeapProfiler();
  heap_profiler_active_ = false;
  if (!hp) return {};
  std::unique_ptr<v8::AllocationProfile> ap(hp->GetAllocationProfile());
  hp->StopSamplingHeapProfiler();
  if (!ap) return {};
  return SerializeAllocationProfileToJson(isolate, ap.get());
}

v8::Local<v8::Object> V8ProfilerBridge::BuildHeapStatisticsObject(v8::Isolate* isolate,
                                                                  v8::Local<v8::Context> ctx) {
  v8::HeapStatistics hs;
  isolate->GetHeapStatistics(&hs);
  v8::Local<v8::Object> obj = v8::Object::New(isolate);
  SetNumProp(isolate, ctx, obj, "usedHeapSize", static_cast<double>(hs.used_heap_size()));
  SetNumProp(isolate, ctx, obj, "totalHeapSize", static_cast<double>(hs.total_heap_size()));
  SetNumProp(isolate,
             ctx,
             obj,
             "totalHeapSizeExecutable",
             static_cast<double>(hs.total_heap_size_executable()));
  SetNumProp(isolate, ctx, obj, "totalPhysicalSize", static_cast<double>(hs.total_physical_size()));
  SetNumProp(isolate,
             ctx,
             obj,
             "totalAvailableSize",
             static_cast<double>(hs.total_available_size()));
  SetNumProp(isolate, ctx, obj, "heapSizeLimit", static_cast<double>(hs.heap_size_limit()));
  SetNumProp(isolate, ctx, obj, "mallocedMemory", static_cast<double>(hs.malloced_memory()));
  SetNumProp(isolate,
             ctx,
             obj,
             "peakMallocedMemory",
             static_cast<double>(hs.peak_malloced_memory()));
  SetNumProp(isolate, ctx, obj, "externalMemory", static_cast<double>(hs.external_memory()));
  SetNumProp(isolate,
             ctx,
             obj,
             "numberOfNativeContexts",
             static_cast<double>(hs.number_of_native_contexts()));
  SetNumProp(isolate,
             ctx,
             obj,
             "numberOfDetachedContexts",
             static_cast<double>(hs.number_of_detached_contexts()));
  return obj;
}

v8::Local<v8::Object> V8ProfilerBridge::BuildMemoryStatsObject(v8::Isolate* isolate,
                                                               v8::Local<v8::Context> ctx) {
  v8::Local<v8::Object> obj = BuildHeapStatisticsObject(isolate, ctx);

#if defined(__APPLE__)
  task_vm_info_data_t vm_info{};
  mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
  if (task_info(mach_task_self(),
                TASK_VM_INFO,
                reinterpret_cast<task_info_t>(&vm_info),
                &count) == KERN_SUCCESS) {
    SetNumProp(isolate, ctx, obj, "rssBytes", static_cast<double>(vm_info.resident_size));
    SetNumProp(
        isolate, ctx, obj, "physFootprintBytes", static_cast<double>(vm_info.phys_footprint));
    SetNumProp(isolate, ctx, obj, "internalBytes", static_cast<double>(vm_info.internal));
    SetNumProp(isolate, ctx, obj, "compressedBytes", static_cast<double>(vm_info.compressed));
    SetNumProp(isolate, ctx, obj, "reusableBytes", static_cast<double>(vm_info.reusable));
  }
#if defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE
  SetNumProp(isolate,
             ctx,
             obj,
             "osAvailableBytes",
             static_cast<double>(os_proc_available_memory()));
#endif
#elif defined(__ANDROID__) || defined(__linux__)
  std::ifstream status_file("/proc/self/status");
  if (status_file.is_open()) {
    std::string line;
    uint64_t val = 0;
    while (std::getline(status_file, line)) {
      if (ParseProcStatusKbLine(line, "VmRSS:", &val)) {
        SetNumProp(isolate, ctx, obj, "rssBytes", static_cast<double>(val));
      } else if (ParseProcStatusKbLine(line, "RssAnon:", &val)) {
        SetNumProp(isolate, ctx, obj, "rssAnonBytes", static_cast<double>(val));
      } else if (ParseProcStatusKbLine(line, "RssFile:", &val)) {
        SetNumProp(isolate, ctx, obj, "rssFileBytes", static_cast<double>(val));
      } else if (ParseProcStatusKbLine(line, "RssShmem:", &val)) {
        SetNumProp(isolate, ctx, obj, "rssShmemBytes", static_cast<double>(val));
      } else if (ParseProcStatusKbLine(line, "VmSwap:", &val)) {
        SetNumProp(isolate, ctx, obj, "swapBytes", static_cast<double>(val));
      }
    }
  }
#elif defined(_WIN32)
  PROCESS_MEMORY_COUNTERS_EX pmc{};
  pmc.cb = sizeof(pmc);
  if (GetProcessMemoryInfo(GetCurrentProcess(),
                           reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&pmc),
                           sizeof(pmc))) {
    SetNumProp(isolate, ctx, obj, "rssBytes", static_cast<double>(pmc.WorkingSetSize));
    SetNumProp(isolate, ctx, obj, "privateBytes", static_cast<double>(pmc.PrivateUsage));
  }
#endif

  return obj;
}

}  // namespace forgeax::v8host
