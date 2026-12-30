#ifndef FORGEAX_V8_HOST_OWNED_BYTES_H
#define FORGEAX_V8_HOST_OWNED_BYTES_H

#include "forgeax_native.h"

#include <v8.h>

#include <cstddef>
#include <utility>

namespace forgeax::v8host {

// Consumes one native release context. V8 accounts for this non-shared backing
// store when it is attached to an ArrayBuffer, including after a transfer.
// The last reader can release it on a GC thread after the host has gone away.
inline v8::Local<v8::Uint8Array> WrapOwnedBytesZeroCopy(v8::Isolate* isolate,
                                                        ForgeaxOwnedBytes owned) {
  if (!owned.ptr || owned.len == 0) {
    if (owned.release_ctx) forgeax_native_bytes_release(owned.release_ctx);
    return v8::Uint8Array::New(v8::ArrayBuffer::New(isolate, 0), 0, 0);
  }
  auto backing = v8::ArrayBuffer::NewBackingStore(
      owned.ptr, owned.len,
      [](void*, std::size_t, void* context) { forgeax_native_bytes_release(context); },
      owned.release_ctx);
  auto buffer = v8::ArrayBuffer::New(isolate, std::move(backing));
  return v8::Uint8Array::New(buffer, 0, owned.len);
}

}  // namespace forgeax::v8host

#endif  // FORGEAX_V8_HOST_OWNED_BYTES_H
