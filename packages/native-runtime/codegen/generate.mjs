#!/usr/bin/env node
// Single-source code generator for ForgeAX Native Runtime C-ABI, C header,
// Layer 2 Multi-Isolate-Safe C++ V8 bindings, and TypeScript contracts.
// Run with `--check` to verify zero drift across all generated artifacts.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const schemaPath = join(pkgRoot, 'schema', 'native-abi.schema.json');
const checkOnly = process.argv.includes('--check');

const schemaRaw = readFileSync(schemaPath, 'utf8');
const schema = JSON.parse(schemaRaw);

// Canonical 64-bit ABI hash derived from the normalized schema JSON.
const canonicalJson = JSON.stringify(schema);
const digest = createHash('sha256').update(canonicalJson).digest();
const abiHashBigInt = digest.readBigUInt64LE(0);
const abiHashHex = `0x${abiHashBigInt.toString(16).padStart(16, '0')}`;

const HEADER_BANNER = `// AUTO-GENERATED from schema/native-abi.schema.json — DO NOT EDIT BY HAND.\n// Run \`node packages/native-runtime/codegen/generate.mjs\` to regenerate.\n// ABI_HASH: ${abiHashHex}\n`;

function cParamDecl(p) {
  switch (p.type) {
    case 'u32':
      return `uint32_t ${p.name}`;
    case 'i32':
      return `int32_t ${p.name}`;
    case 'u64':
      return `uint64_t ${p.name}`;
    case 'f64':
      return `double ${p.name}`;
    case 'bool':
      return `uint8_t ${p.name}`;
    case 'str':
    case 'bytes':
      return `ForgeaxByteSlice ${p.name}`;
    default:
      throw new Error(`Unsupported schema param type: ${p.type}`);
  }
}

function cOutParamDecl(ret) {
  switch (ret) {
    case 'void':
      return null;
    case 'u32':
      return 'uint32_t* out_value';
    case 'i32':
      return 'int32_t* out_value';
    case 'u64':
      return 'uint64_t* out_value';
    case 'f64':
      return 'double* out_value';
    case 'bool':
      return 'uint8_t* out_value';
    case 'str':
    case 'bytes':
    case 'owned_bytes':
      return 'ForgeaxOwnedBytes* out_value';
    default:
      throw new Error(`Unsupported schema return type: ${ret}`);
  }
}

function rustParamDecl(p) {
  switch (p.type) {
    case 'u32':
      return `${p.name}: u32`;
    case 'i32':
      return `${p.name}: i32`;
    case 'u64':
      return `${p.name}: u64`;
    case 'f64':
      return `${p.name}: f64`;
    case 'bool':
      return `${p.name}: u8`;
    case 'str':
    case 'bytes':
      return `${p.name}: ForgeaxByteSlice`;
    default:
      throw new Error(`Unsupported schema param type: ${p.type}`);
  }
}

function rustOutParamDecl(ret) {
  switch (ret) {
    case 'void':
      return null;
    case 'u32':
      return 'out_value: *mut u32';
    case 'i32':
      return 'out_value: *mut i32';
    case 'u64':
      return 'out_value: *mut u64';
    case 'f64':
      return 'out_value: *mut f64';
    case 'bool':
      return 'out_value: *mut u8';
    case 'str':
    case 'bytes':
    case 'owned_bytes':
      return 'out_value: *mut ForgeaxOwnedBytes';
    default:
      throw new Error(`Unsupported schema return type: ${ret}`);
  }
}

function rustCallArg(p) {
  switch (p.type) {
    case 'u32':
    case 'i32':
    case 'u64':
    case 'f64':
      return p.name;
    case 'bool':
      return `${p.name} != 0`;
    case 'str':
      return `unsafe { ${p.name}.as_str()? }`;
    case 'bytes':
      return `unsafe { ${p.name}.as_slice() }`;
    default:
      throw new Error(`Unsupported schema param type: ${p.type}`);
  }
}

function toCamel(snake) {
  return snake.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

function tsParamType(t) {
  switch (t) {
    case 'u32':
    case 'i32':
    case 'f64':
      return 'number';
    case 'u64':
      return 'bigint';
    case 'bool':
      return 'boolean';
    case 'str':
      return 'string';
    case 'bytes':
    case 'owned_bytes':
      return 'Uint8Array';
    default:
      throw new Error(`Unsupported schema type: ${t}`);
  }
}

function tsReturnType(t) {
  return t === 'void' ? 'void' : tsParamType(t);
}

function generateCHeader() {
  const lines = [
    HEADER_BANNER,
    '#ifndef FORGEAX_NATIVE_H',
    '#define FORGEAX_NATIVE_H',
    '',
    '#include <stddef.h>',
    '#include <stdint.h>',
    '',
    '#ifdef __cplusplus',
    'extern "C" {',
    '#endif',
    '',
    `#define FORGEAX_NATIVE_ABI_VERSION ${schema.abiVersion}u`,
    `#define FORGEAX_NATIVE_ABI_HASH UINT64_C(${abiHashHex})`,
    '',
    'typedef struct ForgeaxByteSlice {',
    '  const uint8_t* ptr;',
    '  size_t len;',
    '} ForgeaxByteSlice;',
    '',
    'typedef struct ForgeaxOwnedBytes {',
    '  uint8_t* ptr;',
    '  size_t len;',
    '  void* release_ctx;',
    '} ForgeaxOwnedBytes;',
    '',
    'uint32_t forgeax_native_abi_version(void);',
    'uint64_t forgeax_native_abi_hash(void);',
    'ForgeaxByteSlice forgeax_native_last_error(void);',
    'void forgeax_native_bytes_release(void* release_ctx);',
    '',
    '// Android zero-unpack APK AssetManager registration (AAssetManager* as void*).',
    'void forgeax_vfs_set_android_asset_manager(void* asset_manager);',
    '',
  ];

  for (const fn of schema.functions) {
    const params = fn.params.map(cParamDecl);
    const out = cOutParamDecl(fn.returns);
    if (out) params.push(out);
    const sig = params.length > 0 ? params.join(', ') : 'void';
    lines.push(`int32_t forgeax_${fn.name}(${sig});`);
  }

  lines.push('', '#ifdef __cplusplus', '}', '#endif', '', '#endif  // FORGEAX_NATIVE_H', '');
  return lines.join('\n');
}

function generateRustAbi() {
  const lines = [
    HEADER_BANNER,
    '#![allow(clippy::too_many_arguments, clippy::missing_safety_doc)]',
    '',
    'use crate::abi_impl;',
    'use crate::abi_types::{clear_last_error, set_last_error, ForgeaxByteSlice, ForgeaxOwnedBytes, FORGEAX_ERR, FORGEAX_OK};',
    'use std::panic::{catch_unwind, AssertUnwindSafe};',
    '',
    `pub const FORGEAX_NATIVE_ABI_VERSION: u32 = ${schema.abiVersion};`,
    `pub const FORGEAX_NATIVE_ABI_HASH: u64 = ${abiHashHex};`,
    '',
  ];

  for (const hk of schema.handleKinds) {
    lines.push(`pub const HANDLE_TAG_${hk.name.toUpperCase()}: u8 = ${hk.tag};`);
  }
  lines.push('');

  const c2d = schema.batchProtocols.canvas2d;
  lines.push(`pub const CANVAS2D_BATCH_MAGIC: [u8; 4] = *b"${c2d.magic}";`);
  lines.push(`pub const CANVAS2D_BATCH_VERSION: u8 = ${c2d.version};`);
  for (const [k, v] of Object.entries(c2d.opcodes)) {
    lines.push(`pub const CANVAS2D_OP_${k}: u8 = ${v};`);
  }
  lines.push('');

  const ui = schema.batchProtocols.ui;
  lines.push(`pub const UI_BATCH_MAGIC: [u8; 4] = *b"${ui.magic}";`);
  lines.push(`pub const UI_BATCH_VERSION: u8 = ${ui.version};`);
  for (const [k, v] of Object.entries(ui.opcodes)) {
    lines.push(`pub const UI_OP_${k}: u8 = ${v};`);
  }
  lines.push('');

  const phys = schema.batchProtocols.physics;
  if (phys) {
    lines.push(`pub const PHYSICS_BATCH_MAGIC: [u8; 4] = *b"${phys.magic}";`);
    lines.push(`pub const PHYSICS_BATCH_VERSION: u16 = ${phys.version};`);
    for (const [k, v] of Object.entries(phys.opcodes)) {
      lines.push(`pub const PHYSICS_OP_${k}: u16 = ${v};`);
    }
    lines.push('');
  }

  const ev = schema.batchProtocols.events;
  lines.push(`pub const EVENT_BATCH_MAGIC: [u8; 4] = *b"${ev.magic}";`);
  lines.push(`pub const EVENT_BATCH_VERSION: u8 = ${ev.version};`);
  for (const [k, v] of Object.entries(ev.opcodes)) {
    lines.push(`pub const EVENT_KIND_${k}: u8 = ${v};`);
  }
  ev.fields.forEach((field, bit) => {
    lines.push(`pub const EVENT_FIELD_${field.name.toUpperCase()}: u32 = 1 << ${bit};`);
  });
  lines.push(
    '',
    '/// Wire opcode of a window event kind; unknown kinds travel as `EVENT_KIND_OTHER` with their name.',
    'pub fn event_kind_opcode(kind: &str) -> u8 {',
    '    match kind {',
    ...Object.entries(ev.opcodes)
      .filter(([k]) => k !== 'OTHER')
      .map(([k, v]) => `        "${eventKindName(k)}" => ${v},`),
    '        _ => EVENT_KIND_OTHER,',
    '    }',
    '}',
    '',
  );

  lines.push(
    '#[no_mangle]',
    'pub extern "C" fn forgeax_native_abi_version() -> u32 {',
    '    FORGEAX_NATIVE_ABI_VERSION',
    '}',
    '',
    '#[no_mangle]',
    'pub extern "C" fn forgeax_native_abi_hash() -> u64 {',
    '    FORGEAX_NATIVE_ABI_HASH',
    '}',
    '',
  );

  for (const fn of schema.functions) {
    const params = fn.params.map(rustParamDecl);
    const out = rustOutParamDecl(fn.returns);
    if (out) params.push(out);
    lines.push('#[no_mangle]');
    lines.push(`pub unsafe extern "C" fn forgeax_${fn.name}(${params.join(', ')}) -> i32 {`);
    lines.push('    clear_last_error();');
    lines.push('    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {');
    const args = fn.params.map(rustCallArg).join(', ');
    if (fn.returns === 'void') {
      lines.push(`        abi_impl::${fn.name}(${args})?;`);
    } else {
      lines.push('        if out_value.is_null() {');
      lines.push('            return Err("out_value pointer must not be null".to_owned());');
      lines.push('        }');
      lines.push(`        let value = abi_impl::${fn.name}(${args})?;`);
      if (fn.returns === 'bool') {
        lines.push('        unsafe { *out_value = u8::from(value); }');
      } else if (fn.returns === 'str') {
        lines.push('        unsafe { *out_value = ForgeaxOwnedBytes::from_string(value); }');
      } else if (fn.returns === 'bytes') {
        lines.push('        unsafe { *out_value = ForgeaxOwnedBytes::from_vec(value); }');
      } else if (fn.returns === 'owned_bytes') {
        lines.push('        unsafe { *out_value = value; }');
      } else {
        lines.push('        unsafe { *out_value = value; }');
      }
    }
    lines.push('        Ok(())');
    lines.push('    }));');
    lines.push('    match result {');
    lines.push('        Ok(Ok(())) => FORGEAX_OK,');
    lines.push('        Ok(Err(msg)) => { set_last_error(msg); FORGEAX_ERR }');
    lines.push('        Err(_) => { set_last_error("Rust panic across C-ABI boundary".to_owned()); FORGEAX_ERR }');
    lines.push('    }');
    lines.push('}');
    lines.push('');
  }

  return lines.join('\n');
}

function generateCppV8Header() {
  return `${HEADER_BANNER}
#ifndef FORGEAX_BINDING_V8_GENERATED_H
#define FORGEAX_BINDING_V8_GENERATED_H

#include <v8.h>

namespace forgeax::v8host {

// Verifies runtime ABI hash against FORGEAX_NATIVE_ABI_HASH and installs
// Multi-Isolate-Safe native bindings onto \`target\`.
// When \`is_worker\` is true, only worker-safe bindings (canvas2d, codec, io, info) are exposed.
bool InstallGeneratedBindings(
    v8::Isolate* isolate,
    v8::Local<v8::Context> context,
    v8::Local<v8::Object> target,
    bool is_worker);

}  // namespace forgeax::v8host

#endif  // FORGEAX_BINDING_V8_GENERATED_H
`;
}

function generateCppV8Source() {
  const lines = [
    HEADER_BANNER,
    '#include "binding_v8_generated.h"',
    '#include "forgeax_native.h"',
    '#include "v8_host.h"',
    '',
    '#include <atomic>',
    '#include <cstdint>',
    '#include <cstring>',
    '#include <memory>',
    '#include <string>',
    '',
    'namespace forgeax::v8host {',
    'namespace {',
    '',
    'struct OwnedBytesDeleterState {',
    '  void* release_ctx;',
    '  size_t byte_length;',
    '  std::weak_ptr<std::atomic<int64_t>> freed_counter;',
    '};',
    '',
    'void ThrowLastNativeError(v8::Isolate* isolate, const char* fn_name) {',
    '  ForgeaxByteSlice err = forgeax_native_last_error();',
    '  std::string msg = std::string(fn_name) + ": ";',
    '  if (err.ptr && err.len > 0) {',
    '    msg.append(reinterpret_cast<const char*>(err.ptr), err.len);',
    '  } else {',
    '    msg.append("native call failed");',
    '  }',
    '  isolate->ThrowException(v8::Exception::Error(',
    '      v8::String::NewFromUtf8(isolate, msg.data(), v8::NewStringType::kNormal, static_cast<int>(msg.size())).ToLocalChecked()));',
    '}',
    '',
    'struct ByteSliceArg {',
    '  static constexpr size_t kStackCap = 256;',
    '  uint8_t stack_buf[kStackCap];',
    '  ForgeaxByteSlice slice{nullptr, 0};',
    '',
    '  bool Extract(v8::Isolate* isolate, v8::Local<v8::Value> val) {',
    '    if (val.IsEmpty() || val->IsNullOrUndefined()) {',
    '      slice = {nullptr, 0};',
    '      return true;',
    '    }',
    '    if (val->IsArrayBufferView()) {',
    '      auto view = val.As<v8::ArrayBufferView>();',
    '      const size_t len = view->ByteLength();',
    '      if (len == 0) {',
    '        slice = {nullptr, 0};',
    '        return true;',
    '      }',
    '      if (!view->HasBuffer() && len <= kStackCap) {',
    '        const size_t copied = view->CopyContents(stack_buf, len);',
    '        slice = {stack_buf, copied};',
    '        return true;',
    '      }',
    '      const auto* base = static_cast<const uint8_t*>(view->Buffer()->Data());',
    '      slice = {base ? base + view->ByteOffset() : nullptr, base ? len : 0};',
    '      return true;',
    '    }',
    '    if (val->IsArrayBuffer()) {',
    '      auto ab = val.As<v8::ArrayBuffer>();',
    '      const size_t len = ab->ByteLength();',
    '      const auto* base = static_cast<const uint8_t*>(ab->Data());',
    '      slice = {base, base ? len : 0};',
    '      return true;',
    '    }',
    '    isolate->ThrowException(v8::Exception::TypeError(',
    '        v8::String::NewFromUtf8Literal(isolate, "Expected Uint8Array or ArrayBuffer")));',
    '    return false;',
    '  }',
    '};',
    '',
    'struct Utf8SliceArg {',
    '  static constexpr size_t kStackCap = 512;',
    '  char stack_buf[kStackCap];',
    '  std::string heap_buf;',
    '  ForgeaxByteSlice slice{nullptr, 0};',
    '',
    '  bool Extract(v8::Isolate* isolate, v8::Local<v8::Context> ctx, v8::Local<v8::Value> val) {',
    '    if (val.IsEmpty() || val->IsNullOrUndefined()) {',
    '      slice = {nullptr, 0};',
    '      return true;',
    '    }',
    '    v8::Local<v8::String> str;',
    '    if (val->IsString()) {',
    '      str = val.As<v8::String>();',
    '    } else if (!val->ToString(ctx).ToLocal(&str)) {',
    '      return false;',
    '    }',
    '    const size_t len = str->Utf8LengthV2(isolate);',
    '    if (len == 0) {',
    '      slice = {nullptr, 0};',
    '      return true;',
    '    }',
    '    char* dst = nullptr;',
    '    if (len <= kStackCap) {',
    '      dst = stack_buf;',
    '    } else {',
    '      heap_buf.resize(len);',
    '      dst = heap_buf.data();',
    '    }',
    '    str->WriteUtf8V2(isolate, dst, len, v8::String::WriteFlags::kReplaceInvalidUtf8);',
    '    slice = {reinterpret_cast<const uint8_t*>(dst), len};',
    '    return true;',
    '  }',
    '};',
    '',
    'inline uint32_t FastToU32(v8::Local<v8::Context> ctx, v8::Local<v8::Value> val) {',
    '  if (val->IsUint32()) return val.As<v8::Uint32>()->Value();',
    '  return val->Uint32Value(ctx).FromMaybe(0);',
    '}',
    '',
    'inline int32_t FastToI32(v8::Local<v8::Context> ctx, v8::Local<v8::Value> val) {',
    '  if (val->IsInt32()) return val.As<v8::Int32>()->Value();',
    '  return val->Int32Value(ctx).FromMaybe(0);',
    '}',
    '',
    'inline double FastToF64(v8::Local<v8::Context> ctx, v8::Local<v8::Value> val) {',
    '  if (val->IsNumber()) return val.As<v8::Number>()->Value();',
    '  return val->NumberValue(ctx).FromMaybe(0.0);',
    '}',
    '',
    'bool ExtractU64(v8::Isolate* isolate, v8::Local<v8::Context> /*ctx*/, v8::Local<v8::Value> val, uint64_t* out) {',
    '  if (val->IsBigInt()) {',
    '    bool lossless = false;',
    '    *out = val.As<v8::BigInt>()->Uint64Value(&lossless);',
    '    return true;',
    '  }',
    '  if (val->IsNumber()) {',
    '    double d = val.As<v8::Number>()->Value();',
    '    *out = d >= 0.0 ? static_cast<uint64_t>(d) : 0;',
    '    return true;',
    '  }',
    '  isolate->ThrowException(v8::Exception::TypeError(',
    '      v8::String::NewFromUtf8Literal(isolate, "Expected BigInt or number handle")));',
    '  return false;',
    '}',
    '',
    '// Zero-copy External BackingStore backed by Rust Arc<Vec<u8>> with symmetric external memory accounting.',
    'v8::Local<v8::Uint8Array> WrapOwnedBytesZeroCopy(v8::Isolate* isolate, ForgeaxOwnedBytes owned) {',
    '  V8Host* host = V8Host::FromIsolate(isolate);',
    '  if (host) host->DrainExternalMemoryAdjustments();',
    '  if (!owned.ptr || owned.len == 0) {',
    '    if (owned.release_ctx) forgeax_native_bytes_release(owned.release_ctx);',
    '    auto ab = v8::ArrayBuffer::New(isolate, 0);',
    '    return v8::Uint8Array::New(ab, 0, 0);',
    '  }',
    '  const size_t len = owned.len;',
    '  isolate->AdjustAmountOfExternalAllocatedMemory(static_cast<int64_t>(len));',
    '  std::weak_ptr<std::atomic<int64_t>> counter;',
    '  if (host) counter = host->external_freed_bytes();',
    '  auto* state = new OwnedBytesDeleterState{owned.release_ctx, len, std::move(counter)};',
    '  std::unique_ptr<v8::BackingStore> backing = v8::ArrayBuffer::NewBackingStore(',
    '      owned.ptr,',
    '      len,',
    '      [](void* /*data*/, size_t /*length*/, void* deleter_data) {',
    '        auto* st = static_cast<OwnedBytesDeleterState*>(deleter_data);',
    '        if (auto c = st->freed_counter.lock()) {',
    '          c->fetch_add(static_cast<int64_t>(st->byte_length), std::memory_order_relaxed);',
    '        }',
    '        if (st->release_ctx) {',
    '          forgeax_native_bytes_release(st->release_ctx);',
    '        }',
    '        // Safe on background GC threads: never touches v8::Isolate directly.',
    '        delete st;',
    '      },',
    '      state);',
    '  auto ab = v8::ArrayBuffer::New(isolate, std::move(backing));',
    '  return v8::Uint8Array::New(ab, 0, len);',
    '}',
    '',
  ];

  for (const fn of schema.functions) {
    lines.push(`void V8_${fn.name}(const v8::FunctionCallbackInfo<v8::Value>& args) {`);
    lines.push('  v8::Isolate* isolate = args.GetIsolate();');
    lines.push('  v8::HandleScope scope(isolate);');
    lines.push('  v8::Local<v8::Context> ctx = isolate->GetCurrentContext();');
    lines.push('  (void)ctx;');
    const cArgs = [];
    fn.params.forEach((p, idx) => {
      switch (p.type) {
        case 'u32':
          lines.push(`  uint32_t a_${p.name} = FastToU32(ctx, args[${idx}]);`);
          cArgs.push(`a_${p.name}`);
          break;
        case 'i32':
          lines.push(`  int32_t a_${p.name} = FastToI32(ctx, args[${idx}]);`);
          cArgs.push(`a_${p.name}`);
          break;
        case 'u64':
          lines.push(`  uint64_t a_${p.name} = 0;`);
          lines.push(`  if (!ExtractU64(isolate, ctx, args[${idx}], &a_${p.name})) return;`);
          cArgs.push(`a_${p.name}`);
          break;
        case 'f64':
          lines.push(`  double a_${p.name} = FastToF64(ctx, args[${idx}]);`);
          cArgs.push(`a_${p.name}`);
          break;
        case 'bool':
          lines.push(`  uint8_t a_${p.name} = args[${idx}]->BooleanValue(isolate) ? 1u : 0u;`);
          cArgs.push(`a_${p.name}`);
          break;
        case 'str':
          lines.push(`  Utf8SliceArg s_${p.name};`);
          lines.push(`  if (!s_${p.name}.Extract(isolate, ctx, args[${idx}])) return;`);
          cArgs.push(`s_${p.name}.slice`);
          break;
        case 'bytes':
          lines.push(`  ByteSliceArg b_${p.name};`);
          lines.push(`  if (!b_${p.name}.Extract(isolate, args[${idx}])) return;`);
          cArgs.push(`b_${p.name}.slice`);
          break;
      }
    });

    if (fn.returns === 'void') {
      lines.push(`  int32_t rc = forgeax_${fn.name}(${cArgs.join(', ')});`);
      lines.push(`  if (rc != 0) { ThrowLastNativeError(isolate, "${fn.name}"); return; }`);
    } else {
      const cppRetTypes = {
        u32: 'uint32_t out_val = 0;',
        i32: 'int32_t out_val = 0;',
        u64: 'uint64_t out_val = 0;',
        f64: 'double out_val = 0.0;',
        bool: 'uint8_t out_val = 0;',
        str: 'ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};',
        bytes: 'ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};',
        owned_bytes: 'ForgeaxOwnedBytes out_val{nullptr, 0, nullptr};',
      };
      lines.push(`  ${cppRetTypes[fn.returns]}`);
      cArgs.push('&out_val');
      lines.push(`  int32_t rc = forgeax_${fn.name}(${cArgs.join(', ')});`);
      lines.push(`  if (rc != 0) { ThrowLastNativeError(isolate, "${fn.name}"); return; }`);
      switch (fn.returns) {
        case 'u32':
          lines.push('  args.GetReturnValue().Set(v8::Integer::NewFromUnsigned(isolate, out_val));');
          break;
        case 'i32':
          lines.push('  args.GetReturnValue().Set(v8::Integer::New(isolate, out_val));');
          break;
        case 'u64':
          lines.push('  args.GetReturnValue().Set(v8::BigInt::NewFromUnsigned(isolate, out_val));');
          break;
        case 'f64':
          lines.push('  args.GetReturnValue().Set(v8::Number::New(isolate, out_val));');
          break;
        case 'bool':
          lines.push('  args.GetReturnValue().Set(v8::Boolean::New(isolate, out_val != 0));');
          break;
        case 'str':
          lines.push('  v8::Local<v8::String> js_str = v8::String::Empty(isolate);');
          lines.push('  if (out_val.ptr && out_val.len > 0) {');
          lines.push(
            '    js_str = v8::String::NewFromUtf8(isolate, reinterpret_cast<const char*>(out_val.ptr), v8::NewStringType::kNormal, static_cast<int>(out_val.len)).ToLocalChecked();',
          );
          lines.push('  }');
          lines.push('  if (out_val.release_ctx) forgeax_native_bytes_release(out_val.release_ctx);');
          lines.push('  args.GetReturnValue().Set(js_str);');
          break;
        case 'bytes':
        case 'owned_bytes':
          lines.push('  args.GetReturnValue().Set(WrapOwnedBytesZeroCopy(isolate, out_val));');
          break;
      }
    }
    lines.push('}');
    lines.push('');
  }

  lines.push('}  // namespace');
  lines.push('');
  lines.push(
    'bool InstallGeneratedBindings(v8::Isolate* isolate, v8::Local<v8::Context> context, v8::Local<v8::Object> target, bool is_worker) {',
  );
  lines.push('  if (forgeax_native_abi_hash() != FORGEAX_NATIVE_ABI_HASH) {');
  lines.push('    return false;');
  lines.push('  }');
  lines.push('  auto bind = [&](const char* name, v8::FunctionCallback cb) -> bool {');
  lines.push('    v8::Local<v8::FunctionTemplate> tmpl = v8::FunctionTemplate::New(isolate, cb);');
  lines.push('    v8::Local<v8::Function> fn;');
  lines.push('    if (!tmpl->GetFunction(context).ToLocal(&fn)) return false;');
  lines.push('    v8::Local<v8::String> key = v8::String::NewFromUtf8(isolate, name).ToLocalChecked();');
  lines.push('    return target->Set(context, key, fn).FromMaybe(false);');
  lines.push('  };');
  lines.push(
    '  target->Set(context, v8::String::NewFromUtf8Literal(isolate, "abiHash"), v8::BigInt::NewFromUnsigned(isolate, FORGEAX_NATIVE_ABI_HASH)).Check();',
  );
  lines.push(
    '  target->Set(context, v8::String::NewFromUtf8Literal(isolate, "abiVersion"), v8::Integer::NewFromUnsigned(isolate, FORGEAX_NATIVE_ABI_VERSION)).Check();',
  );

  for (const fn of schema.functions) {
    const jsName = toCamel(fn.name);
    if (fn.workerSafe) {
      lines.push(`  if (!bind("${jsName}", V8_${fn.name})) return false;`);
    } else {
      lines.push(`  if (!is_worker && !bind("${jsName}", V8_${fn.name})) return false;`);
    }
  }

  lines.push('  return true;');
  lines.push('}');
  lines.push('');
  lines.push('}  // namespace forgeax::v8host');
  lines.push('');
  return lines.join('\n');
}

function eventKindName(opcodeKey) {
  return opcodeKey.toLowerCase().replaceAll('_', '-');
}

function generateTsMeta() {
  const c2d = schema.batchProtocols.canvas2d;
  const ui = schema.batchProtocols.ui;
  const ev = schema.batchProtocols.events;
  const eventKinds = Object.entries(ev.opcodes).sort((a, b) => a[1] - b[1]);
  eventKinds.forEach(([key, opcode], index) => {
    if (opcode !== index) throw new Error(`events opcode ${key} must be ${index}`);
  });
  const lines = [
    HEADER_BANNER,
    `export const FORGEAX_NATIVE_ABI_VERSION = ${schema.abiVersion} as const;`,
    `export const FORGEAX_NATIVE_ABI_HASH = ${abiHashHex}n as const;`,
    `export const FORGEAX_NATIVE_ABI_HASH_HEX = '${abiHashHex}' as const;`,
    '',
    'export const HANDLE_TAG = {',
    ...schema.handleKinds.map((h) => `  ${h.name}: ${h.tag},`),
    '} as const;',
    '',
    `export const CANVAS2D_BATCH_MAGIC = '${c2d.magic}' as const;`,
    `export const CANVAS2D_BATCH_VERSION = ${c2d.version} as const;`,
    'export const CANVAS2D_OP = {',
    ...Object.entries(c2d.opcodes).map(([k, v]) => `  ${k}: ${v},`),
    '} as const;',
    '',
    `export const UI_BATCH_MAGIC = '${ui.magic}' as const;`,
    `export const UI_BATCH_VERSION = ${ui.version} as const;`,
    'export const UI_OP = {',
    ...Object.entries(ui.opcodes).map(([k, v]) => `  ${k}: ${v},`),
    '} as const;',
    '',
    ...(schema.batchProtocols.physics
      ? [
          `export const PHYSICS_BATCH_MAGIC = '${schema.batchProtocols.physics.magic}' as const;`,
          `export const PHYSICS_BATCH_VERSION = ${schema.batchProtocols.physics.version} as const;`,
          'export const PHYSICS_OP = {',
          ...Object.entries(schema.batchProtocols.physics.opcodes).map(([k, v]) => `  ${k}: ${v},`),
          '} as const;',
          '',
        ]
      : []),
    `export const EVENT_BATCH_MAGIC = '${ev.magic}' as const;`,
    `export const EVENT_BATCH_VERSION = ${ev.version} as const;`,
    '/** Event kind names indexed by wire opcode; opcode 0 carries its own name. */',
    'export const EVENT_KIND_NAMES = [',
    ...eventKinds.map(([k]) => `  '${k === 'OTHER' ? '' : eventKindName(k)}',`),
    '] as const;',
    '/** Optional event fields in presence-mask bit order. */',
    'export const EVENT_FIELDS = [',
    ...ev.fields.map((field) => `  ['${toCamel(field.name)}', '${field.type}'],`),
    '] as const;',
    '',
  ];
  return lines.join('\n');
}

function generateTsDts() {
  const lines = [
    HEADER_BANNER,
    'export interface ForgeaxNativeCAbiHost {',
    '  readonly abiVersion: number;',
    '  readonly abiHash: bigint;',
  ];
  for (const fn of schema.functions) {
    const paramList = fn.params.map((p) => `${toCamel(p.name)}: ${tsParamType(p.type)}`);
    const opt = fn.workerSafe ? '' : '?';
    const single = `  readonly ${toCamel(fn.name)}${opt}: (${paramList.join(', ')}) => ${tsReturnType(fn.returns)};`;
    if (single.length <= 100) {
      lines.push(single);
    } else {
      lines.push(`  readonly ${toCamel(fn.name)}${opt}: (`);
      for (const p of paramList) lines.push(`    ${p},`);
      lines.push(`  ) => ${tsReturnType(fn.returns)};`);
    }
  }
  lines.push('}', '');
  return lines.join('\n');
}

const outputs = [
  { path: join(pkgRoot, 'include', 'forgeax_native.h'), content: generateCHeader() },
  { path: join(pkgRoot, 'rust', 'src', 'abi_generated.rs'), content: generateRustAbi() },
  { path: join(pkgRoot, 'v8-host', 'src', 'binding_v8_generated.h'), content: generateCppV8Header() },
  { path: join(pkgRoot, 'v8-host', 'src', 'binding_v8_generated.cc'), content: generateCppV8Source() },
  { path: join(pkgRoot, 'src', 'abi-meta.generated.ts'), content: generateTsMeta() },
  { path: join(pkgRoot, 'src', 'abi.generated.d.ts'), content: generateTsDts() },
];

let drifted = false;
for (const out of outputs) {
  if (checkOnly) {
    const current = existsSync(out.path) ? readFileSync(out.path, 'utf8') : null;
    if (current !== out.content) {
      console.error(`[native-runtime codegen] DRIFT detected in ${out.path}`);
      drifted = true;
    }
  } else {
    mkdirSync(dirname(out.path), { recursive: true });
    writeFileSync(out.path, out.content, 'utf8');
  }
}

if (checkOnly) {
  if (drifted) {
    console.error('[native-runtime codegen] Schema drift detected. Run `pnpm --filter @forgeax/engine-native-runtime codegen`.');
    process.exit(1);
  }
  console.log(`[native-runtime codegen] OK (${outputs.length} files in sync, ABI_HASH=${abiHashHex})`);
} else {
  console.log(`[native-runtime codegen] Generated ${outputs.length} files (ABI_HASH=${abiHashHex})`);
}
