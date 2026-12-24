// Android 3-Thread JNI entry points for `com.forgeax.nativehost.ForgeaxGameActivity`
// and `com.forgeax.nativehost.ForgeaxNativeBridge`.
//
// Thread 1 (OS UI Main Thread): SurfaceHolder, Choreographer VSync, MotionEvent, SDK UI.
// Thread 2 (Dedicated High-Priority JS Game Thread): owns V8Host, woken by atomic VSync.
// Thread 3 (Layer 1 Rust Render Thread): owns wgpu Vulkan/GLES swapchain & submission queue.
#if defined(__ANDROID__)

#include "forgeax_native.h"
#include "v8_host.h"

#include <android/asset_manager.h>
#include <android/asset_manager_jni.h>
#include <android/input.h>
#include <android/log.h>
#include <android/native_window.h>
#include <android/native_window_jni.h>
#include <jni.h>

#include <atomic>
#include <cstdint>
#include <cstdlib>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <vector>

#define FORGEAX_LOGI(...) __android_log_print(ANDROID_LOG_INFO, "ForgeaxV8Host", __VA_ARGS__)
#define FORGEAX_LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "ForgeaxV8Host", __VA_ARGS__)

extern "C" {
void forgeax_mobile_set_probe_cache_dir(const char* path);
void forgeax_mobile_set_surface(void* native_handle,
                                uint32_t width,
                                uint32_t height,
                                double scale_factor);
void forgeax_mobile_set_safe_area(double top, double right, double bottom, double left);
void forgeax_xr_set_android_context(void* java_vm, void* activity_global_ref);
void forgeax_xr_clear_android_context();
void forgeax_xr_set_lifecycle_resumed(uint8_t resumed);
}

namespace {

JavaVM* g_jvm = nullptr;
jclass g_bridge_class = nullptr;
jmethodID g_bridge_has_plugin_mid = nullptr;
jmethodID g_bridge_invoke_mid = nullptr;
jobject g_asset_manager_global = nullptr;
jobject g_xr_activity_global = nullptr;

std::mutex g_state_mutex;
ANativeWindow* g_native_window = nullptr;
int32_t g_surface_width = 0;
int32_t g_surface_height = 0;
double g_surface_density = 1.0;
std::string g_data_dir;
std::string g_cache_dir;
std::string g_asset_dir;
std::vector<std::string> g_launch_args;
uint32_t g_max_workers = 8;
bool g_max_workers_explicit = false;
std::atomic<bool> g_visible{true};
std::atomic<bool> g_shutdown_requested{false};

std::mutex g_host_mutex;
forgeax::v8host::V8Host* g_game_host = nullptr;

JNIEnv* GetJniEnv(bool* out_attached) {
  *out_attached = false;
  if (!g_jvm) return nullptr;
  JNIEnv* env = nullptr;
  jint status = g_jvm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6);
  if (status == JNI_OK) return env;
  if (status == JNI_EDETACHED) {
    if (g_jvm->AttachCurrentThread(&env, nullptr) == JNI_OK) {
      *out_attached = true;
      return env;
    }
  }
  return nullptr;
}

std::string JStringToUtf8(JNIEnv* env, jstring jstr) {
  if (!env || !jstr) return {};
  const char* chars = env->GetStringUTFChars(jstr, nullptr);
  if (!chars) return {};
  jsize len = env->GetStringUTFLength(jstr);
  std::string out(chars, static_cast<size_t>(len));
  env->ReleaseStringUTFChars(jstr, chars);
  return out;
}

void EmitSurfaceEventToHost(bool attached,
                            ANativeWindow* window,
                            int32_t width,
                            int32_t height,
                            double density) {
  std::lock_guard<std::mutex> lock(g_host_mutex);
  if (!g_game_host) return;
  std::ostringstream oss;
  oss << "{\"attached\":" << (attached ? "true" : "false")
      << ",\"nativeWindowPtr\":" << reinterpret_cast<uintptr_t>(window)
      << ",\"width\":" << width
      << ",\"height\":" << height
      << ",\"density\":" << density << "}";
  g_game_host->EmitBridgeEvent("forgeax.surface", attached ? "changed" : "destroyed", oss.str());
}

forgeax::v8host::BridgeCallbacks MakeAndroidBridgeCallbacks() {
  forgeax::v8host::BridgeCallbacks cb;
  cb.has_plugin = [](const std::string& plugin) -> bool {
    if (!g_bridge_class || !g_bridge_has_plugin_mid) return false;
    bool attached = false;
    JNIEnv* env = GetJniEnv(&attached);
    if (!env) return false;
    jstring jplugin = env->NewStringUTF(plugin.c_str());
    jboolean result = env->CallStaticBooleanMethod(g_bridge_class, g_bridge_has_plugin_mid, jplugin);
    env->DeleteLocalRef(jplugin);
    if (env->ExceptionCheck()) {
      env->ExceptionClear();
      result = JNI_FALSE;
    }
    if (attached) g_jvm->DetachCurrentThread();
    return result == JNI_TRUE;
  };

  cb.invoke = [](uint64_t call_id,
                 const std::string& plugin,
                 const std::string& method,
                 const std::string& payload_json,
                 std::vector<uint8_t> transfer_bytes) {
    if (!g_bridge_class || !g_bridge_invoke_mid) {
      std::lock_guard<std::mutex> lock(g_host_mutex);
      if (g_game_host) {
        g_game_host->ResolveBridgeCall(
            call_id, {false, {}, "bridge-plugin-unavailable", "JNI bridge not initialized"});
      }
      return;
    }
    bool attached = false;
    JNIEnv* env = GetJniEnv(&attached);
    if (!env) return;

    jstring jplugin = env->NewStringUTF(plugin.c_str());
    jstring jmethod = env->NewStringUTF(method.c_str());
    jstring jpayload = env->NewStringUTF(payload_json.c_str());
    jbyteArray jtransfer = nullptr;
    if (!transfer_bytes.empty()) {
      jtransfer = env->NewByteArray(static_cast<jsize>(transfer_bytes.size()));
      env->SetByteArrayRegion(jtransfer,
                              0,
                              static_cast<jsize>(transfer_bytes.size()),
                              reinterpret_cast<const jbyte*>(transfer_bytes.data()));
    }

    env->CallStaticVoidMethod(g_bridge_class,
                              g_bridge_invoke_mid,
                              static_cast<jlong>(call_id),
                              jplugin,
                              jmethod,
                              jpayload,
                              jtransfer);
    if (env->ExceptionCheck()) {
      env->ExceptionClear();
    }
    env->DeleteLocalRef(jplugin);
    env->DeleteLocalRef(jmethod);
    env->DeleteLocalRef(jpayload);
    if (jtransfer) env->DeleteLocalRef(jtransfer);
    if (attached) g_jvm->DetachCurrentThread();
  };

  return cb;
}

}  // namespace

extern "C" {

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void* /*reserved*/) {
  g_jvm = vm;
  JNIEnv* env = nullptr;
  if (vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) != JNI_OK || !env) {
    return JNI_ERR;
  }
  jclass local_bridge = env->FindClass("com/forgeax/nativehost/ForgeaxNativeBridge");
  if (local_bridge) {
    g_bridge_class = static_cast<jclass>(env->NewGlobalRef(local_bridge));
    g_bridge_has_plugin_mid =
        env->GetStaticMethodID(g_bridge_class, "hasPlugin", "(Ljava/lang/String;)Z");
    if (env->ExceptionCheck()) {
      env->ExceptionClear();
      g_bridge_has_plugin_mid = nullptr;
    }
    g_bridge_invoke_mid = env->GetStaticMethodID(
        g_bridge_class,
        "invokeFromNative",
        "(JLjava/lang/String;Ljava/lang/String;Ljava/lang/String;[B)V");
    if (env->ExceptionCheck()) {
      env->ExceptionClear();
      g_bridge_invoke_mid = nullptr;
    }
    env->DeleteLocalRef(local_bridge);
  } else if (env->ExceptionCheck()) {
    env->ExceptionClear();
  }
  return JNI_VERSION_1_6;
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeRegisterAssetManager(
    JNIEnv* env, jobject /*thiz*/, jobject asset_manager) {
  if (g_asset_manager_global) {
    env->DeleteGlobalRef(g_asset_manager_global);
    g_asset_manager_global = nullptr;
  }
  if (asset_manager) {
    g_asset_manager_global = env->NewGlobalRef(asset_manager);
    AAssetManager* mgr = AAssetManager_fromJava(env, g_asset_manager_global);
    forgeax_vfs_set_android_asset_manager(static_cast<void*>(mgr));
    FORGEAX_LOGI("Registered Android AAssetManager for zero-unpack VFS");
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeSetDirectories(
    JNIEnv* env, jobject /*thiz*/, jstring data_dir, jstring cache_dir) {
  std::lock_guard<std::mutex> lock(g_state_mutex);
  g_data_dir = JStringToUtf8(env, data_dir);
  g_cache_dir = JStringToUtf8(env, cache_dir);
  if (!g_data_dir.empty()) {
    ForgeaxByteSlice slice{
        reinterpret_cast<const uint8_t*>(g_data_dir.data()),
        g_data_dir.size(),
    };
    forgeax_io_mount_data_root(slice);
  }
  if (!g_cache_dir.empty()) {
    forgeax_mobile_set_probe_cache_dir(g_cache_dir.c_str());
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeOnSurfaceChanged(
    JNIEnv* env, jobject /*thiz*/, jobject surface, jint width, jint height, jdouble density) {
  ANativeWindow* window = surface ? ANativeWindow_fromSurface(env, surface) : nullptr;
  {
    std::lock_guard<std::mutex> lock(g_state_mutex);
    if (g_native_window) {
      ANativeWindow_release(g_native_window);
    }
    g_native_window = window;
    g_surface_width = width;
    g_surface_height = height;
    g_surface_density = density;
  }
  forgeax_mobile_set_surface(
      window,
      width > 0 ? static_cast<uint32_t>(width) : 0u,
      height > 0 ? static_cast<uint32_t>(height) : 0u,
      density);
  EmitSurfaceEventToHost(window != nullptr, window, width, height, density);
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeOnSurfaceDestroyed(
    JNIEnv* /*env*/, jobject /*thiz*/) {
  {
    std::lock_guard<std::mutex> lock(g_state_mutex);
    if (g_native_window) {
      ANativeWindow_release(g_native_window);
      g_native_window = nullptr;
    }
    g_surface_width = 0;
    g_surface_height = 0;
  }
  forgeax_mobile_set_surface(nullptr, 0u, 0u, g_surface_density);
  EmitSurfaceEventToHost(false, nullptr, 0, 0, g_surface_density);
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeOnVsync(
    JNIEnv* /*env*/, jobject /*thiz*/, jlong frame_time_nanos) {
  // Fast non-blocking VSync handoff from Choreographer (UI Thread) to JS Game Thread.
  std::lock_guard<std::mutex> lock(g_host_mutex);
  if (g_game_host) {
    g_game_host->NotifyVsync(static_cast<int64_t>(frame_time_nanos));
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeOnVisibilityChanged(
    JNIEnv* /*env*/, jobject /*thiz*/, jboolean visible) {
  g_visible.store(visible == JNI_TRUE, std::memory_order_release);
  std::lock_guard<std::mutex> lock(g_host_mutex);
  if (g_game_host) {
    g_game_host->EmitBridgeEvent(
        "forgeax.lifecycle",
        "visibility",
        visible == JNI_TRUE ? "{\"visible\":true}" : "{\"visible\":false}");
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeSetAssetRoot(
    JNIEnv* env, jobject /*thiz*/, jstring asset_dir) {
  std::lock_guard<std::mutex> lock(g_state_mutex);
  g_asset_dir = JStringToUtf8(env, asset_dir);
  if (!g_asset_dir.empty()) {
    ForgeaxByteSlice slice{
        reinterpret_cast<const uint8_t*>(g_asset_dir.data()),
        g_asset_dir.size(),
    };
    forgeax_io_mount_asset_root(slice);
    FORGEAX_LOGI("Mounted external Android asset root: %s", g_asset_dir.c_str());
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeSetLaunchArgs(
    JNIEnv* env, jobject /*thiz*/, jobjectArray args_arr) {
  std::lock_guard<std::mutex> lock(g_state_mutex);
  g_launch_args.clear();
  if (!args_arr) return;
  jsize count = env->GetArrayLength(args_arr);
  for (jsize i = 0; i < count; ++i) {
    jstring jarg = static_cast<jstring>(env->GetObjectArrayElement(args_arr, i));
    if (jarg) {
      g_launch_args.push_back(JStringToUtf8(env, jarg));
      env->DeleteLocalRef(jarg);
    }
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeSetSafeArea(
    JNIEnv* /*env*/,
    jobject /*thiz*/,
    jdouble top,
    jdouble right,
    jdouble bottom,
    jdouble left) {
  forgeax_mobile_set_safe_area(top, right, bottom, left);
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeSetMaxWorkers(
    JNIEnv* /*env*/, jobject /*thiz*/, jint max_workers) {
  std::lock_guard<std::mutex> lock(g_state_mutex);
  g_max_workers = max_workers > 0 ? static_cast<uint32_t>(max_workers) : 0u;
  g_max_workers_explicit = true;
}

JNIEXPORT jstring JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeLoadExtension(
    JNIEnv* env, jobject /*thiz*/, jstring lib_path) {
  std::string path = JStringToUtf8(env, lib_path);
  if (path.empty()) return nullptr;
  ForgeaxByteSlice slice{
      reinterpret_cast<const uint8_t*>(path.data()),
      path.size(),
  };
  ForgeaxOwnedBytes out_name{nullptr, 0, nullptr};
  int32_t rc = forgeax_ext_load_library(slice, &out_name);
  if (rc != 0) {
    ForgeaxByteSlice err = forgeax_native_last_error();
    std::string msg =
        (err.ptr && err.len > 0) ? std::string(reinterpret_cast<const char*>(err.ptr), err.len) : "unknown error";
    FORGEAX_LOGE("nativeLoadExtension(%s) failed: %s", path.c_str(), msg.c_str());
    if (out_name.release_ctx) forgeax_native_bytes_release(out_name.release_ctx);
    return nullptr;
  }
  std::string name;
  if (out_name.ptr && out_name.len > 0) {
    name.assign(reinterpret_cast<const char*>(out_name.ptr), out_name.len);
  }
  if (out_name.release_ctx) forgeax_native_bytes_release(out_name.release_ctx);
  FORGEAX_LOGI("Loaded native game extension '%s' from %s", name.c_str(), path.c_str());
  return env->NewStringUTF(name.c_str());
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeStartGameLoop(
    JNIEnv* env, jobject /*thiz*/, jstring entry_asset_path) {
  std::string entry = JStringToUtf8(env, entry_asset_path);
  g_shutdown_requested.store(false, std::memory_order_release);

  forgeax::v8host::HostConfig config;
  config.is_worker = false;
  config.jitless = false;
  config.max_workers = 8;
  {
    std::lock_guard<std::mutex> lock(g_state_mutex);
    config.asset_root = g_asset_dir;
    config.data_root = g_data_dir;
    config.args = g_launch_args;
    if (g_max_workers_explicit) {
      config.max_workers = g_max_workers;
    }
  }
  // Honor CLI-style --max-workers=<N>, --jitless, and --ext=<path> flags passed via forgeax_args.
  for (const std::string& arg : config.args) {
    if (arg == "--jitless") {
      config.jitless = true;
    } else if (arg.rfind("--max-workers=", 0) == 0) {
      int parsed = std::atoi(arg.c_str() + 14);
      config.max_workers = parsed > 0 ? static_cast<uint32_t>(parsed) : 0u;
    } else if (arg.rfind("--ext=", 0) == 0 && arg.size() > 6) {
      std::string ext_path = arg.substr(6);
      ForgeaxByteSlice slice{
          reinterpret_cast<const uint8_t*>(ext_path.data()),
          ext_path.size(),
      };
      ForgeaxOwnedBytes out_name{nullptr, 0, nullptr};
      if (forgeax_ext_load_library(slice, &out_name) == 0) {
        std::string name = (out_name.ptr && out_name.len > 0)
            ? std::string(reinterpret_cast<const char*>(out_name.ptr), out_name.len)
            : ext_path;
        FORGEAX_LOGI("Auto-loaded native game extension '%s' from --ext=%s", name.c_str(), ext_path.c_str());
      } else {
        ForgeaxByteSlice err = forgeax_native_last_error();
        std::string msg = (err.ptr && err.len > 0)
            ? std::string(reinterpret_cast<const char*>(err.ptr), err.len)
            : "unknown error";
        FORGEAX_LOGE("Auto-load --ext=%s failed: %s", ext_path.c_str(), msg.c_str());
      }
      if (out_name.release_ctx) forgeax_native_bytes_release(out_name.release_ctx);
    }
  }
  config.bridge = MakeAndroidBridgeCallbacks();

  std::string err;
  auto host = forgeax::v8host::V8Host::Create(config, &err);
  if (!host) {
    FORGEAX_LOGE("V8Host::Create failed: %s", err.c_str());
    return;
  }

  {
    std::lock_guard<std::mutex> lock(g_host_mutex);
    g_game_host = host.get();
  }

  // Forward initial surface facts if already created.
  {
    std::lock_guard<std::mutex> lock(g_state_mutex);
    if (g_native_window) {
      EmitSurfaceEventToHost(
          true, g_native_window, g_surface_width, g_surface_height, g_surface_density);
    }
  }

  if (!host->RunModuleFile(entry, &err)) {
    FORGEAX_LOGE("Entry module '%s' failed: %s", entry.c_str(), err.c_str());
  } else {
    FORGEAX_LOGI("Entry module '%s' running on dedicated JS Game Thread", entry.c_str());
    host->RunEventLoop();
  }

  {
    std::lock_guard<std::mutex> lock(g_host_mutex);
    g_game_host = nullptr;
  }
  host.reset();
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeOnMemoryWarning(
    JNIEnv* /*env*/, jobject /*thiz*/) {
  std::lock_guard<std::mutex> lock(g_host_mutex);
  if (g_game_host) {
    g_game_host->NotifyMemoryPressureCritical();
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeShutdown(
    JNIEnv* /*env*/, jobject /*thiz*/) {
  g_shutdown_requested.store(true, std::memory_order_release);
  std::lock_guard<std::mutex> lock(g_host_mutex);
  if (g_game_host) {
    g_game_host->RequestStop();
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxNativeBridge_nativeResolveCall(
    JNIEnv* env,
    jclass /*clazz*/,
    jlong call_id,
    jboolean ok,
    jstring value_json,
    jstring error_code,
    jstring error_message) {
  forgeax::v8host::BridgeCallResult res;
  res.ok = (ok == JNI_TRUE);
  res.value_json = JStringToUtf8(env, value_json);
  res.error_code = JStringToUtf8(env, error_code);
  res.error_message = JStringToUtf8(env, error_message);

  std::lock_guard<std::mutex> lock(g_host_mutex);
  if (g_game_host) {
    g_game_host->ResolveBridgeCall(static_cast<uint64_t>(call_id), std::move(res));
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeTouch(
    JNIEnv*, jobject, jint action, jint pointer_id, jfloat x, jfloat y, jfloat density) {
  using Touch = forgeax::v8host::V8Host::TouchAction;
  Touch phase;
  switch (action) {
    case AMOTION_EVENT_ACTION_DOWN:
    case AMOTION_EVENT_ACTION_POINTER_DOWN: phase = Touch::Down; break;
    case AMOTION_EVENT_ACTION_UP:
    case AMOTION_EVENT_ACTION_POINTER_UP: phase = Touch::Up; break;
    case AMOTION_EVENT_ACTION_MOVE: phase = Touch::Move; break;
    case AMOTION_EVENT_ACTION_CANCEL: phase = Touch::Cancel; break;
    default: return;
  }
  std::lock_guard<std::mutex> lock(g_host_mutex);
  if (g_game_host) g_game_host->EmitTouch(phase, pointer_id, x, y, density);
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxNativeBridge_nativeEmitEvent(
    JNIEnv* env,
    jclass /*clazz*/,
    jstring plugin_id,
    jstring event_name,
    jstring payload_json) {
  std::string plugin = JStringToUtf8(env, plugin_id);
  std::string ev = JStringToUtf8(env, event_name);
  std::string payload = JStringToUtf8(env, payload_json);

  std::lock_guard<std::mutex> lock(g_host_mutex);
  if (g_game_host) {
    g_game_host->EmitBridgeEvent(plugin, ev, payload);
  }
}

// ---------------------------------------------------------------------------
// Vendor-neutral OpenXR 1.1 Full-Space Activity JNI (`ForgeaxXrActivity.kt`)
// ---------------------------------------------------------------------------

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxXrActivity_nativeRegisterAssetManager(
    JNIEnv* env, jobject thiz, jobject asset_manager) {
  Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeRegisterAssetManager(
      env, thiz, asset_manager);
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxXrActivity_nativeSetDirectories(
    JNIEnv* env, jobject thiz, jstring data_dir, jstring cache_dir) {
  Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeSetDirectories(
      env, thiz, data_dir, cache_dir);
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxXrActivity_nativeInitializeOpenXrLoader(
    JNIEnv* env, jobject /*thiz*/, jobject activity) {
  std::lock_guard<std::mutex> lock(g_state_mutex);
  if (g_xr_activity_global) {
    env->DeleteGlobalRef(g_xr_activity_global);
    g_xr_activity_global = nullptr;
  }
  if (activity && g_jvm) {
    g_xr_activity_global = env->NewGlobalRef(activity);
    forgeax_xr_set_android_context(
        static_cast<void*>(g_jvm), static_cast<void*>(g_xr_activity_global));
    FORGEAX_LOGI("Registered Android JavaVM + Activity context for OpenXR 1.1 loader");
  }
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxXrActivity_nativeStartXrGameLoop(
    JNIEnv* env, jobject thiz, jstring entry_asset_path) {
  // Reuse the dedicated JS Game Thread V8Host bootstrap without SurfaceView / Choreographer;
  // OpenXR frame pacing is owned by Layer 1 `xrWaitFrame` / `xrEndFrame`.
  Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeStartGameLoop(
      env, thiz, entry_asset_path);
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxXrActivity_nativeOnXrLifecycleState(
    JNIEnv* env, jobject thiz, jboolean resumed) {
  forgeax_xr_set_lifecycle_resumed(resumed == JNI_TRUE ? 1u : 0u);
  Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeOnVisibilityChanged(
      env, thiz, resumed);
}

JNIEXPORT void JNICALL
Java_com_forgeax_nativehost_ForgeaxXrActivity_nativeShutdownXr(
    JNIEnv* env, jobject thiz) {
  Java_com_forgeax_nativehost_ForgeaxGameActivity_nativeShutdown(env, thiz);
  forgeax_xr_clear_android_context();
  std::lock_guard<std::mutex> lock(g_state_mutex);
  if (g_xr_activity_global) {
    env->DeleteGlobalRef(g_xr_activity_global);
    g_xr_activity_global = nullptr;
  }
}

}  // extern "C"

#endif  // defined(__ANDROID__)
