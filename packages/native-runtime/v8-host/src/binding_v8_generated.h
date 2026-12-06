// AUTO-GENERATED from schema/native-abi.schema.json — DO NOT EDIT BY HAND.
// Run `node packages/native-runtime/codegen/generate.mjs` to regenerate.
// ABI_HASH: 0x495b29960caa1f3b

#ifndef FORGEAX_BINDING_V8_GENERATED_H
#define FORGEAX_BINDING_V8_GENERATED_H

#include <v8.h>

namespace forgeax::v8host {

// Verifies runtime ABI hash against FORGEAX_NATIVE_ABI_HASH and installs
// Multi-Isolate-Safe native bindings onto `target`.
// When `is_worker` is true, only worker-safe bindings (canvas2d, codec, io, info) are exposed.
bool InstallGeneratedBindings(
    v8::Isolate* isolate,
    v8::Local<v8::Context> context,
    v8::Local<v8::Object> target,
    bool is_worker);

}  // namespace forgeax::v8host

#endif  // FORGEAX_BINDING_V8_GENERATED_H
