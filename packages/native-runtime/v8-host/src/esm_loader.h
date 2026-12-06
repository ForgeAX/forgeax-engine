// Native V8 ES Module loader supporting local filesystem and Layer 1 VFS (`forgeax_io_read_asset`).
#ifndef FORGEAX_ESM_LOADER_H
#define FORGEAX_ESM_LOADER_H

#include <v8.h>

#include <string>
#include <unordered_map>
#include <vector>

namespace forgeax::v8host {

class V8Host;

class EsmLoader {
 public:
  explicit EsmLoader(V8Host* host);
  ~EsmLoader();

  // Register V8 dynamic import and import.meta callbacks on the host Isolate.
  void InstallHooks();

  // Resolve `specifier` relative to `referrer` (or base_dir if empty).
  std::string ResolveSpecifier(const std::string& referrer, const std::string& specifier) const;

  // Read module source text from filesystem or Layer 1 VFS.
  bool ReadSourceBytes(const std::string& resolved_specifier,
                       std::string* out_source,
                       std::string* out_error) const;

  // Compile, cache, instantiate, and evaluate a module from disk/VFS.
  v8::MaybeLocal<v8::Value> LoadAndEvaluateFile(v8::Local<v8::Context> context,
                                                const std::string& specifier,
                                                std::string* out_error);

  // Compile, instantiate, and evaluate inline ES module source (for blob workers / inline tests).
  v8::MaybeLocal<v8::Value> CompileAndEvaluateSource(v8::Local<v8::Context> context,
                                                     const std::string& source_code,
                                                     const std::string& resource_name,
                                                     std::string* out_error);

  void ClearCache();

 private:
  v8::MaybeLocal<v8::Module> LoadOrGetModule(v8::Local<v8::Context> context,
                                             const std::string& resolved_specifier);
  std::string FindReferrerSpecifier(v8::Local<v8::Module> referrer) const;

  static v8::MaybeLocal<v8::Module> ResolveModuleCallback(
      v8::Local<v8::Context> context,
      v8::Local<v8::String> specifier,
      v8::Local<v8::FixedArray> import_attributes,
      v8::Local<v8::Module> referrer);

  static v8::MaybeLocal<v8::Promise> HostImportModuleDynamically(
      v8::Local<v8::Context> context,
      v8::Local<v8::Data> host_defined_options,
      v8::Local<v8::Value> resource_name,
      v8::Local<v8::String> specifier,
      v8::Local<v8::FixedArray> import_attributes);

  static void HostInitializeImportMeta(v8::Local<v8::Context> context,
                                       v8::Local<v8::Module> module,
                                       v8::Local<v8::Object> meta);

  struct ModuleRecord {
    std::string specifier;
    int identity_hash = 0;
    v8::Global<v8::Module> module;
  };

  V8Host* host_ = nullptr;
  std::unordered_map<std::string, size_t> specifier_to_index_;
  std::vector<ModuleRecord> modules_;
};

}  // namespace forgeax::v8host

#endif  // FORGEAX_ESM_LOADER_H
