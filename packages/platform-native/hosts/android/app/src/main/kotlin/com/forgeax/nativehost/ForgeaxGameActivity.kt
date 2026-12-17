package com.forgeax.nativehost

import android.app.Activity
import android.content.res.AssetManager
import android.os.Bundle
import android.os.Process
import android.view.Choreographer
import android.view.MotionEvent
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import org.json.JSONObject

/**
 * ForgeAX standard Android Game Activity enforcing the Mobile 3-Thread Model:
 * 1. OS UI Main Thread: Activity lifecycle, SurfaceHolder, MotionEvent, IME, commercial SDK UI.
 * 2. Dedicated High-Priority JS Game Thread: owns main v8::Isolate, driven by Choreographer VSync.
 * 3. Dedicated Rust Render Thread: owns wgpu swapchain and submission queue.
 *
 * Registers Android `AssetManager` directly into Layer 1 VFS for zero-unpack APK asset reads.
 */
open class ForgeaxGameActivity : Activity(), SurfaceHolder.Callback, Choreographer.FrameCallback {
    private lateinit var surfaceView: SurfaceView
    private var runtimeStarted = false

    companion object {
        init {
            System.loadLibrary("c++_shared")
            System.loadLibrary("forgeax_v8_host")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ForgeaxNativeBridge.attachActivity(this)
        ForgeaxNativeBridge.register(AndroidHttpBridgePlugin())
        ForgeaxNativeBridge.register(AndroidImeBridgePlugin())
        onRegisterPlugins()

        surfaceView = SurfaceView(this)
        surfaceView.holder.addCallback(this)
        surfaceView.setOnTouchListener { _: View, ev: MotionEvent ->
            dispatchTouchEventToNative(ev)
            true
        }
        setContentView(surfaceView)

        nativeRegisterAssetManager(assets)
        nativeSetDirectories(filesDir.absolutePath, cacheDir.absolutePath)
        val extAssetRoot = intent?.getStringExtra("forgeax_asset_root")
        if (!extAssetRoot.isNullOrBlank()) {
            nativeSetAssetRoot(extAssetRoot)
        }
        val extraArgs = intent?.getStringExtra("forgeax_args")
        if (!extraArgs.isNullOrBlank()) {
            val tokens = extraArgs.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
            if (tokens.isNotEmpty()) {
                nativeSetLaunchArgs(tokens.toTypedArray())
            }
        }
    }

    /** Override in game subclass to register commercial SDK plugins (Login, IAP, Ads, Analytics). */
    protected open fun onRegisterPlugins() {}

    override fun surfaceCreated(holder: SurfaceHolder) {
        val density = resources.displayMetrics.density.toDouble()
        nativeOnSurfaceChanged(holder.surface, surfaceView.width, surfaceView.height, density)
        if (!runtimeStarted) {
            runtimeStarted = true
            val entryPath = intent?.getStringExtra("forgeax_entry")?.takeIf { it.isNotBlank() }
                ?: "bundle/real-native.mjs"
            Thread({
                Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_DISPLAY)
                nativeStartGameLoop(entryPath)
            }, "ForgeaxJSGameThread").start()
        }
        Choreographer.getInstance().postFrameCallback(this)
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        val density = resources.displayMetrics.density.toDouble()
        nativeOnSurfaceChanged(holder.surface, width, height, density)
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        Choreographer.getInstance().removeFrameCallback(this)
        nativeOnSurfaceDestroyed()
    }

    override fun doFrame(frameTimeNanos: Long) {
        nativeOnVsync(frameTimeNanos)
        if (runtimeStarted) {
            Choreographer.getInstance().postFrameCallback(this)
        }
    }

    override fun onResume() {
        super.onResume()
        nativeOnVisibilityChanged(true)
    }

    override fun onPause() {
        nativeOnVisibilityChanged(false)
        super.onPause()
    }

    override fun onDestroy() {
        Choreographer.getInstance().removeFrameCallback(this)
        ForgeaxNativeBridge.detachActivity(this)
        nativeShutdown()
        super.onDestroy()
    }

    private fun emitTouchPointer(action: String, pointerId: Int, px: Double, py: Double, density: Double) {
        val scale = if (density > 0.0) density else 1.0
        val payload = JSONObject().apply {
            put("action", action)
            put("pointerId", pointerId)
            put("x", px)
            put("y", py)
            put("logicalX", px / scale)
            put("logicalY", py / scale)
        }
        ForgeaxNativeBridge.emitToJs("forgeax.input", "touch", payload.toString())
    }

    private fun dispatchTouchEventToNative(ev: MotionEvent) {
        val density = resources.displayMetrics.density.toDouble()
        when (ev.actionMasked) {
            MotionEvent.ACTION_MOVE, MotionEvent.ACTION_CANCEL -> {
                val action = if (ev.actionMasked == MotionEvent.ACTION_MOVE) "move" else "cancel"
                for (i in 0 until ev.pointerCount) {
                    emitTouchPointer(
                        action,
                        ev.getPointerId(i) + 1,
                        ev.getX(i).toDouble(),
                        ev.getY(i).toDouble(),
                        density,
                    )
                }
            }
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
                val idx = ev.actionIndex
                emitTouchPointer(
                    "down",
                    ev.getPointerId(idx) + 1,
                    ev.getX(idx).toDouble(),
                    ev.getY(idx).toDouble(),
                    density,
                )
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> {
                val idx = ev.actionIndex
                emitTouchPointer(
                    "up",
                    ev.getPointerId(idx) + 1,
                    ev.getX(idx).toDouble(),
                    ev.getY(idx).toDouble(),
                    density,
                )
            }
        }
    }

    private external fun nativeRegisterAssetManager(assetManager: AssetManager)
    private external fun nativeSetDirectories(dataDir: String, cacheDir: String)
    private external fun nativeSetAssetRoot(assetDir: String)
    private external fun nativeSetLaunchArgs(args: Array<String>)
    private external fun nativeOnSurfaceChanged(surface: Surface, width: Int, height: Int, density: Double)
    private external fun nativeOnSurfaceDestroyed()
    private external fun nativeOnVsync(frameTimeNanos: Long)
    private external fun nativeOnVisibilityChanged(visible: Boolean)
    private external fun nativeStartGameLoop(entryAssetPath: String)
    private external fun nativeShutdown()
}
