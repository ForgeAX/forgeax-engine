#include "esm_loader.h"

#include "forgeax_native.h"
#include "v8_host.h"

#include <cstdio>
#include <filesystem>
#include <fstream>
#include <sstream>

namespace forgeax::v8host {
namespace {

namespace fs = std::filesystem;

std::string ToUtf8(v8::Isolate* isolate, v8::Local<v8::Value> value) {
  if (value.IsEmpty() || value->IsNullOrUndefined()) return {};
  v8::String::Utf8Value utf8(isolate, value);
  if (!*utf8) return {};
  return std::string(*utf8, static_cast<size_t>(utf8.length()));
}

std::string StripFileScheme(const std::string& s) {
  constexpr const char kPrefix[] = "file://";
  if (s.rfind(kPrefix, 0) == 0) {
    return s.substr(sizeof(kPrefix) - 1);
  }
  return s;
}

std::string NormalizeSlashes(const fs::path& p) {
  return p.lexically_normal().generic_string();
}

bool TryReadLocalFile(const std::string& path, std::string* out_source) {
  std::error_code ec;
  if (!fs::is_regular_file(path, ec)) return false;
  std::ifstream ifs(path, std::ios::binary);
  if (!ifs.is_open()) return false;
  std::ostringstream oss;
  oss << ifs.rdbuf();
  *out_source = oss.str();
  return true;
}

bool TryReadVfsAsset(const std::string& rel_path, std::string* out_source) {
  std::string cleaned = rel_path;
  while (!cleaned.empty() && cleaned[0] == '/') {
    cleaned.erase(cleaned.begin());
  }
  if (cleaned.empty()) return false;
  ForgeaxByteSlice slice{
      reinterpret_cast<const uint8_t*>(cleaned.data()),
      cleaned.size(),
  };
  uint8_t exists = 0;
  if (forgeax_io_asset_exists(slice, &exists) != 0 || exists == 0) {
    return false;
  }
  ForgeaxOwnedBytes owned{nullptr, 0, nullptr};
  if (forgeax_io_read_asset(slice, &owned) != 0) {
    return false;
  }
  if (owned.ptr && owned.len > 0) {
    out_source->assign(reinterpret_cast<const char*>(owned.ptr), owned.len);
  } else {
    out_source->clear();
  }
  if (owned.release_ctx) {
    forgeax_native_bytes_release(owned.release_ctx);
  }
  return true;
}

struct DynamicImportState {
  v8::Global<v8::Promise::Resolver> resolver;
  v8::Global<v8::Module> module;
};

void DynamicImportOnFulfilled(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  auto* state = static_cast<DynamicImportState*>(args.Data().As<v8::External>()->Value());
  v8::Local<v8::Promise::Resolver> resolver = state->resolver.Get(isolate);
  v8::Local<v8::Module> mod = state->module.Get(isolate);
  resolver->Resolve(ctx, mod->GetModuleNamespace()).Check();
  delete state;
}

void DynamicImportOnRejected(const v8::FunctionCallbackInfo<v8::Value>& args) {
  v8::Isolate* isolate = args.GetIsolate();
  v8::HandleScope scope(isolate);
  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();
  auto* state = static_cast<DynamicImportState*>(args.Data().As<v8::External>()->Value());
  v8::Local<v8::Promise::Resolver> resolver = state->resolver.Get(isolate);
  v8::Local<v8::Value> reason =
      args.Length() > 0 ? args[0] : v8::Undefined(isolate).As<v8::Value>();
  resolver->Reject(ctx, reason).Check();
  delete state;
}

}  // namespace

EsmLoader::EsmLoader(V8Host* host) : host_(host) {}

EsmLoader::~EsmLoader() {
  ClearCache();
}

void EsmLoader::ClearCache() {
  specifier_to_index_.clear();
  modules_.clear();
}

void EsmLoader::InstallHooks() {
  v8::Isolate* isolate = host_->isolate();
  isolate->SetHostImportModuleDynamicallyCallback(&EsmLoader::HostImportModuleDynamically);
  isolate->SetHostInitializeImportMetaObjectCallback(&EsmLoader::HostInitializeImportMeta);
}

std::string EsmLoader::ResolveSpecifier(const std::string& referrer,
                                        const std::string& specifier) const {
  std::string clean_spec = StripFileScheme(specifier);
  if (clean_spec.empty()) return clean_spec;

  // Relative import (`./...` or `../...`)
  if (clean_spec.rfind("./", 0) == 0 || clean_spec.rfind("../", 0) == 0) {
    fs::path base_dir;
    if (!referrer.empty()) {
      base_dir = fs::path(StripFileScheme(referrer)).parent_path();
    } else if (!host_->config().base_dir.empty()) {
      base_dir = fs::path(host_->config().base_dir);
    }
    return NormalizeSlashes(base_dir / clean_spec);
  }

  // Absolute filesystem path
  fs::path p(clean_spec);
  if (p.is_absolute()) {
    return NormalizeSlashes(p);
  }

  // Bare relative path: prefer base_dir if file exists on disk, else preserve as VFS relative path
  if (!host_->config().base_dir.empty()) {
    fs::path candidate = (fs::path(host_->config().base_dir) / clean_spec).lexically_normal();
    std::error_code ec;
    if (fs::is_regular_file(candidate, ec)) {
      return candidate.generic_string();
    }
  }
  return NormalizeSlashes(p);
}

bool EsmLoader::ReadSourceBytes(const std::string& resolved_specifier,
                                std::string* out_source,
                                std::string* out_error) const {
  // 1. Local filesystem direct read.
  if (TryReadLocalFile(resolved_specifier, out_source)) {
    return true;
  }

  // 2. If base_dir is set and specifier is relative, try base_dir / specifier.
  if (!host_->config().base_dir.empty()) {
    fs::path p(resolved_specifier);
    if (!p.is_absolute()) {
      fs::path joined = (fs::path(host_->config().base_dir) / p).lexically_normal();
      if (TryReadLocalFile(joined.generic_string(), out_source)) {
        return true;
      }
    }
  }

  // 3. Layer 1 VFS read (zero-unpack Android APK AAssetManager / iOS Bundle / mounted asset root).
  if (TryReadVfsAsset(resolved_specifier, out_source)) {
    return true;
  }

  // 3b. Web root-relative specifiers (e.g. "/assets/worker.js") against base_dir and VFS
  //     (including bundle/ and leading "assets/" strip fallbacks, matching script loading).
  if (!resolved_specifier.empty() && resolved_specifier[0] == '/') {
    size_t pos = 0;
    while (pos < resolved_specifier.size() && resolved_specifier[pos] == '/') ++pos;
    size_t end = resolved_specifier.find_first_of("?#", pos);
    std::string raw_rel = end == std::string::npos ? resolved_specifier.substr(pos)
                                                   : resolved_specifier.substr(pos, end - pos);
    std::string rel = fs::path(raw_rel).lexically_normal().generic_string();
    if (!rel.empty() && rel != "." && rel.rfind("..", 0) != 0) {
      auto try_rel = [&](const std::string& candidate) -> bool {
        if (!host_->config().base_dir.empty()) {
          fs::path joined = (fs::path(host_->config().base_dir) / candidate).lexically_normal();
          if (TryReadLocalFile(joined.generic_string(), out_source)) return true;
        }
        if (TryReadVfsAsset(candidate, out_source)) return true;
        if (TryReadVfsAsset("bundle/" + candidate, out_source)) return true;
        return false;
      };
      if (try_rel(rel)) {
        return true;
      }
      constexpr const char kAssetsPrefix[] = "assets/";
      if (rel.rfind(kAssetsPrefix, 0) == 0 && rel.size() > sizeof(kAssetsPrefix) - 1) {
        if (try_rel(rel.substr(sizeof(kAssetsPrefix) - 1))) {
          return true;
        }
      }
    }
  }

  // 4. If resolved_specifier lies inside asset_root, try relative VFS path.
  if (!host_->config().asset_root.empty()) {
    std::error_code ec;
    fs::path rel = fs::relative(fs::path(resolved_specifier), fs::path(host_->config().asset_root), ec);
    if (!ec && !rel.empty() && rel.generic_string().rfind("..", 0) != 0) {
      if (TryReadVfsAsset(rel.generic_string(), out_source)) {
        return true;
      }
    }
  }

  if (out_error) {
    *out_error = "Failed to load ES module '" + resolved_specifier + "' from filesystem or VFS";
  }
  return false;
}

std::string EsmLoader::FindReferrerSpecifier(v8::Local<v8::Module> referrer) const {
  v8::Isolate* isolate = host_->isolate();
  const int hash = referrer->GetIdentityHash();
  for (const auto& rec : modules_) {
    if (rec.identity_hash == hash && rec.module.Get(isolate) == referrer) {
      return rec.specifier;
    }
  }
  return {};
}

v8::MaybeLocal<v8::Module> EsmLoader::LoadOrGetModule(v8::Local<v8::Context> context,
                                                      const std::string& resolved_specifier) {
  v8::Isolate* isolate = host_->isolate();
  auto it = specifier_to_index_.find(resolved_specifier);
  if (it != specifier_to_index_.end()) {
    return modules_[it->second].module.Get(isolate);
  }

  std::string source_text;
  std::string read_error;
  if (!ReadSourceBytes(resolved_specifier, &source_text, &read_error)) {
    isolate->ThrowException(v8::Exception::Error(
        v8::String::NewFromUtf8(isolate,
                                read_error.data(),
                                v8::NewStringType::kNormal,
                                static_cast<int>(read_error.size()))
            .ToLocalChecked()));
    return v8::MaybeLocal<v8::Module>();
  }

  v8::Local<v8::String> v8_source;
  if (!v8::String::NewFromUtf8(isolate,
                               source_text.data(),
                               v8::NewStringType::kNormal,
                               static_cast<int>(source_text.size()))
           .ToLocal(&v8_source)) {
    return v8::MaybeLocal<v8::Module>();
  }

  v8::Local<v8::String> resource_name =
      v8::String::NewFromUtf8(isolate,
                              resolved_specifier.data(),
                              v8::NewStringType::kNormal,
                              static_cast<int>(resolved_specifier.size()))
          .ToLocalChecked();

  v8::ScriptOrigin origin(resource_name,
                          /*resource_line_offset=*/0,
                          /*resource_column_offset=*/0,
                          /*resource_is_shared_cross_origin=*/false,
                          /*script_id=*/-1,
                          /*source_map_url=*/v8::Local<v8::Value>(),
                          /*resource_is_opaque=*/false,
                          /*is_wasm=*/false,
                          /*is_module=*/true);

  v8::ScriptCompiler::Source compile_source(v8_source, origin);
  v8::Local<v8::Module> mod;
  if (!v8::ScriptCompiler::CompileModule(isolate, &compile_source).ToLocal(&mod)) {
    return v8::MaybeLocal<v8::Module>();
  }

  ModuleRecord rec;
  rec.specifier = resolved_specifier;
  rec.identity_hash = mod->GetIdentityHash();
  rec.module.Reset(isolate, mod);
  size_t idx = modules_.size();
  modules_.push_back(std::move(rec));
  specifier_to_index_.emplace(resolved_specifier, idx);
  return mod;
}

v8::MaybeLocal<v8::Value> EsmLoader::LoadAndEvaluateFile(v8::Local<v8::Context> context,
                                                         const std::string& specifier,
                                                         std::string* out_error) {
  v8::Isolate* isolate = host_->isolate();
  v8::TryCatch try_catch(isolate);

  std::string resolved = ResolveSpecifier({}, specifier);
  v8::Local<v8::Module> mod;
  if (!LoadOrGetModule(context, resolved).ToLocal(&mod)) {
    if (out_error) *out_error = FormatV8Exception(isolate, context, try_catch);
    return v8::MaybeLocal<v8::Value>();
  }

  if (mod->GetStatus() == v8::Module::kUninstantiated) {
    if (mod->InstantiateModule(context, &EsmLoader::ResolveModuleCallback).IsNothing()) {
      if (out_error) *out_error = FormatV8Exception(isolate, context, try_catch);
      return v8::MaybeLocal<v8::Value>();
    }
  }

  v8::Local<v8::Value> result;
  if (!mod->Evaluate(context).ToLocal(&result)) {
    if (out_error) *out_error = FormatV8Exception(isolate, context, try_catch);
    return v8::MaybeLocal<v8::Value>();
  }
  return result;
}

v8::MaybeLocal<v8::Value> EsmLoader::CompileAndEvaluateSource(v8::Local<v8::Context> context,
                                                              const std::string& source_code,
                                                              const std::string& resource_name,
                                                              std::string* out_error) {
  v8::Isolate* isolate = host_->isolate();
  v8::TryCatch try_catch(isolate);

  v8::Local<v8::String> v8_source;
  if (!v8::String::NewFromUtf8(isolate,
                               source_code.data(),
                               v8::NewStringType::kNormal,
                               static_cast<int>(source_code.size()))
           .ToLocal(&v8_source)) {
    if (out_error) *out_error = "Failed to convert inline module source to V8 string";
    return v8::MaybeLocal<v8::Value>();
  }

  v8::Local<v8::String> v8_name =
      v8::String::NewFromUtf8(isolate,
                              resource_name.data(),
                              v8::NewStringType::kNormal,
                              static_cast<int>(resource_name.size()))
          .ToLocalChecked();

  v8::ScriptOrigin origin(v8_name,
                          0,
                          0,
                          false,
                          -1,
                          v8::Local<v8::Value>(),
                          false,
                          false,
                          /*is_module=*/true);

  v8::ScriptCompiler::Source compile_source(v8_source, origin);
  v8::Local<v8::Module> mod;
  if (!v8::ScriptCompiler::CompileModule(isolate, &compile_source).ToLocal(&mod)) {
    if (out_error) *out_error = FormatV8Exception(isolate, context, try_catch);
    return v8::MaybeLocal<v8::Value>();
  }

  ModuleRecord rec;
  rec.specifier = resource_name;
  rec.identity_hash = mod->GetIdentityHash();
  rec.module.Reset(isolate, mod);
  size_t idx = modules_.size();
  modules_.push_back(std::move(rec));
  specifier_to_index_[resource_name] = idx;

  if (mod->InstantiateModule(context, &EsmLoader::ResolveModuleCallback).IsNothing()) {
    if (out_error) *out_error = FormatV8Exception(isolate, context, try_catch);
    return v8::MaybeLocal<v8::Value>();
  }

  v8::Local<v8::Value> result;
  if (!mod->Evaluate(context).ToLocal(&result)) {
    if (out_error) *out_error = FormatV8Exception(isolate, context, try_catch);
    return v8::MaybeLocal<v8::Value>();
  }
  return result;
}

v8::MaybeLocal<v8::Module> EsmLoader::ResolveModuleCallback(
    v8::Local<v8::Context> context,
    v8::Local<v8::String> specifier,
    v8::Local<v8::FixedArray> /*import_attributes*/,
    v8::Local<v8::Module> referrer) {
  v8::Isolate* isolate = context->GetIsolate();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || !host->esm_loader()) {
    return v8::MaybeLocal<v8::Module>();
  }
  EsmLoader* loader = host->esm_loader();
  std::string referrer_spec = loader->FindReferrerSpecifier(referrer);
  std::string raw_spec = ToUtf8(isolate, specifier);
  std::string resolved = loader->ResolveSpecifier(referrer_spec, raw_spec);
  return loader->LoadOrGetModule(context, resolved);
}

v8::MaybeLocal<v8::Promise> EsmLoader::HostImportModuleDynamically(
    v8::Local<v8::Context> context,
    v8::Local<v8::Data> /*host_defined_options*/,
    v8::Local<v8::Value> resource_name,
    v8::Local<v8::String> specifier,
    v8::Local<v8::FixedArray> /*import_attributes*/) {
  v8::Isolate* isolate = context->GetIsolate();
  v8::EscapableHandleScope scope(isolate);
  v8::Local<v8::Promise::Resolver> resolver;
  if (!v8::Promise::Resolver::New(context).ToLocal(&resolver)) {
    return v8::MaybeLocal<v8::Promise>();
  }

  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || !host->esm_loader()) {
    resolver
        ->Reject(context,
                 v8::Exception::Error(
                     v8::String::NewFromUtf8Literal(isolate, "ESM loader is unavailable")))
        .Check();
    return scope.Escape(resolver->GetPromise());
  }

  v8::TryCatch try_catch(isolate);
  EsmLoader* loader = host->esm_loader();
  std::string referrer_spec = ToUtf8(isolate, resource_name);
  std::string raw_spec = ToUtf8(isolate, specifier);
  std::string resolved = loader->ResolveSpecifier(referrer_spec, raw_spec);

  v8::Local<v8::Module> mod;
  if (!loader->LoadOrGetModule(context, resolved).ToLocal(&mod)) {
    v8::Local<v8::Value> err = try_catch.HasCaught()
                                   ? try_catch.Exception()
                                   : v8::Exception::Error(v8::String::NewFromUtf8Literal(
                                         isolate, "Dynamic module load failed"));
    resolver->Reject(context, err).Check();
    return scope.Escape(resolver->GetPromise());
  }

  if (mod->GetStatus() == v8::Module::kUninstantiated) {
    if (mod->InstantiateModule(context, &EsmLoader::ResolveModuleCallback).IsNothing()) {
      v8::Local<v8::Value> err = try_catch.HasCaught()
                                     ? try_catch.Exception()
                                     : v8::Exception::Error(v8::String::NewFromUtf8Literal(
                                           isolate, "Dynamic module instantiation failed"));
      resolver->Reject(context, err).Check();
      return scope.Escape(resolver->GetPromise());
    }
  }

  v8::Local<v8::Value> eval_val;
  if (!mod->Evaluate(context).ToLocal(&eval_val)) {
    v8::Local<v8::Value> err = try_catch.HasCaught()
                                   ? try_catch.Exception()
                                   : v8::Exception::Error(v8::String::NewFromUtf8Literal(
                                         isolate, "Dynamic module evaluation failed"));
    resolver->Reject(context, err).Check();
    return scope.Escape(resolver->GetPromise());
  }

  if (eval_val->IsPromise()) {
    v8::Local<v8::Promise> eval_promise = eval_val.As<v8::Promise>();
    if (eval_promise->State() == v8::Promise::kFulfilled) {
      resolver->Resolve(context, mod->GetModuleNamespace()).Check();
    } else if (eval_promise->State() == v8::Promise::kRejected) {
      resolver->Reject(context, eval_promise->Result()).Check();
    } else {
      auto* state = new DynamicImportState();
      state->resolver.Reset(isolate, resolver);
      state->module.Reset(isolate, mod);
      v8::Local<v8::External> ext = v8::External::New(isolate, state);
      v8::Local<v8::Function> on_ok =
          v8::Function::New(context, &DynamicImportOnFulfilled, ext).ToLocalChecked();
      v8::Local<v8::Function> on_err =
          v8::Function::New(context, &DynamicImportOnRejected, ext).ToLocalChecked();
      eval_promise->Then(context, on_ok, on_err).ToLocalChecked();
    }
  } else {
    resolver->Resolve(context, mod->GetModuleNamespace()).Check();
  }

  return scope.Escape(resolver->GetPromise());
}

void EsmLoader::HostInitializeImportMeta(v8::Local<v8::Context> context,
                                         v8::Local<v8::Module> module,
                                         v8::Local<v8::Object> meta) {
  v8::Isolate* isolate = context->GetIsolate();
  V8Host* host = V8Host::FromIsolate(isolate);
  if (!host || !host->esm_loader()) return;
  std::string spec = host->esm_loader()->FindReferrerSpecifier(module);
  if (spec.empty()) return;
  std::string url = spec;
  if (!url.empty() && url[0] == '/') {
    url = "file://" + url;
  } else if (!url.empty() && url.find("://") == std::string::npos) {
    url = "file:///" + url;
  }
  meta->CreateDataProperty(
          context,
          v8::String::NewFromUtf8Literal(isolate, "url"),
          v8::String::NewFromUtf8(isolate, url.data(), v8::NewStringType::kNormal, static_cast<int>(url.size()))
              .ToLocalChecked())
      .Check();
}

}  // namespace forgeax::v8host
