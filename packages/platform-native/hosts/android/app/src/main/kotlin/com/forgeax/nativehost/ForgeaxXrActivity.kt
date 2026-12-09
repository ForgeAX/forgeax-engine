package com.forgeax.nativehost

import android.app.Activity
import android.content.res.AssetManager
import android.os.Bundle
import android.os.Process

/**
 * Vendor-neutral OpenXR 1.1 Full-Space Android Activity for ForgeAX native games.
 *
 * Key architectural differences from flat-screen `ForgeaxGameActivity`:
 * - Does NOT create a `SurfaceView` or run a `Choreographer` VSync loop.
 * - Passes the Activity reference (JNI) to Layer 1 so `xrInitializeLoaderKHR` can
 *   bind the packaged OpenXR loader (`libopenxr_loader.so`) supplied by the outer
 *   distribution flavor (e.g. `openxr-generic`, `openxr-pico`, `openxr-quest`).
 * - Frame pacing is owned exclusively by the OpenXR `xrWaitFrame` / `xrBeginFrame` /
 *   `xrEndFrame` loop on the dedicated native XR thread (`max_in_flight = 1`).
 * - Retains zero-unpack `AAssetManager` VFS and `ForgeaxNativeBridge` for game-side
 *   commercial SDK plugins (account, IAP, achievements) outside the engine core.
 */
open class ForgeaxXrActivity : Activity() {
    private var runtimeStarted = false

    companion object {
        init {
            System.loadLibrary("c++_shared")
            System.loadLibrary("openxr_loader")
            System.loadLibrary("forgeax_v8_host")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ForgeaxNativeBridge.attachActivity(this)
        onRegisterPlugins()

        nativeRegisterAssetManager(assets)
        nativeSetDirectories(filesDir.absolutePath, cacheDir.absolutePath)
        nativeInitializeOpenXrLoader(this)

        if (!runtimeStarted) {
            runtimeStarted = true
            val entryPath = intent?.getStringExtra("forgeax_entry")?.takeIf { it.isNotBlank() }
                ?: "bundle/xr-native.mjs"
            Thread({
                Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_DISPLAY)
                nativeStartXrGameLoop(entryPath)
            }, "ForgeaxXrJsThread").start()
        }
    }

    /** Override in game subclass to register store/commercial SDK plugins (Login, IAP, etc.). */
    protected open fun onRegisterPlugins() {}

    override fun onResume() {
        super.onResume()
        nativeOnXrLifecycleState(true)
    }

    override fun onPause() {
        nativeOnXrLifecycleState(false)
        super.onPause()
    }

    override fun onDestroy() {
        ForgeaxNativeBridge.detachActivity(this)
        nativeShutdownXr()
        super.onDestroy()
    }

    private external fun nativeRegisterAssetManager(assetManager: AssetManager)
    private external fun nativeSetDirectories(filesDir: String, cacheDir: String)
    private external fun nativeInitializeOpenXrLoader(activity: Activity)
    private external fun nativeStartXrGameLoop(entryPath: String)
    private external fun nativeOnXrLifecycleState(resumed: Boolean)
    private external fun nativeShutdownXr()
}
