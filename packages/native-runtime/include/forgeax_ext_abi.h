// ForgeAX Game Native Extension Registry SPI (Layer 1/2 Extension Boundary).
// Keeps ForgeAX engine core free of game business logic while allowing games to mount
// custom native modules (e.g. skeletal animation kernels, procedural mesh generators,
// batched physics) via static registration (iOS/Android/Desktop) or dynamic libraries
// (Desktop .dylib/.so/.dll, Android .so) with zero-copy binary TypedArray/ArrayBuffer I/O.

#ifndef FORGEAX_EXT_ABI_H
#define FORGEAX_EXT_ABI_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FORGEAX_EXT_ABI_VERSION 1u

// Custom deleter for binary output buffers returned by a game native extension.
// Must be thread-safe: V8's ArrayBuffer BackingStore deleter may run on any GC thread.
typedef void (*ForgeaxExtFreeFn)(uint8_t* ptr, size_t len, void* free_ctx);

// Stateless or extension-owned binary invocation entrypoint.
// - Input (`input_ptr`, `input_len`) is a borrowed zero-copy view valid for the duration of the call.
// - On success (return 0): set `*out_ptr`, `*out_len`, and optionally `*out_free` / `*out_free_ctx`.
//   If `*out_len > 0` and `*out_free == NULL`, the engine copies `*out_ptr[0..*out_len]` before returning.
//   If `*out_free != NULL`, ownership transfers zero-copy to the host ArrayBuffer until GC invokes `*out_free`.
// - On failure (return non-zero): optionally write a UTF-8 diagnostic into `err_buf[0..err_cap]`.
typedef int32_t (*ForgeaxExtInvokeFn)(
    const char* method_utf8,
    size_t method_len,
    const uint8_t* input_ptr,
    size_t input_len,
    uint8_t** out_ptr,
    size_t* out_len,
    ForgeaxExtFreeFn* out_free,
    void** out_free_ctx,
    char* err_buf,
    size_t err_cap);

typedef struct ForgeaxExtDescriptor {
  uint32_t abi_version;
  const char* name;            // Null-terminated ASCII/UTF-8 extension ID (e.g. "ue_hero_anim")
  ForgeaxExtInvokeFn invoke;   // Required invocation callback
  void (*on_unload)(void);     // Optional teardown callback invoked on unregister
} ForgeaxExtDescriptor;

// Dynamic libraries loaded via `forgeax_ext_load_library` must export:
//   const ForgeaxExtDescriptor* forgeax_ext_init(void);
typedef const ForgeaxExtDescriptor* (*ForgeaxExtInitFn)(void);

// Statically register a native game extension (iOS static libraries, Android JNI_OnLoad, Desktop).
// Returns 0 on success, non-zero on invalid descriptor or ABI mismatch.
int32_t forgeax_ext_register(const ForgeaxExtDescriptor* desc);

// Unregister an extension by name and invoke its optional `on_unload` hook.
// Returns 1 if removed, 0 if not found.
int32_t forgeax_ext_unregister_c(const char* name_utf8);

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // FORGEAX_EXT_ABI_H
