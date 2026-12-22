package com.forgeax.nativehost

import android.app.Activity
import android.content.res.AssetManager
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.util.Log
import android.view.Choreographer
import android.view.MotionEvent
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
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
    private var hasSurface = false
    private var isResumed = false
    private var vsyncPosted = false

    companion object {
        const val DEFAULT_ENTRY_ASSET_PATH: String = "game.mjs"

        init {
            System.loadLibrary("c++_shared")
            System.loadLibrary("forgeax_v8_host")
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val launchArgsRaw = intent?.getStringExtra("forgeax_args")
        if (launchArgsRaw?.contains("--mobile-lab") == true) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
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
        surfaceView.setOnApplyWindowInsetsListener { _: View, insets: WindowInsets ->
            syncSafeAreaFromInsets(insets)
            insets
        }
        window.attributes = window.attributes.apply {
            layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            } else {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) window.setDecorFitsSystemWindows(false)
        setContentView(surfaceView)
        enterImmersiveMode()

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

    private fun maybeStartRuntime(width: Int, height: Int) {
        if (runtimeStarted || !hasSurface || width <= 0 || height <= 0) return
        runtimeStarted = true
        val entryPath = intent?.getStringExtra("forgeax_entry")?.takeIf { it.isNotBlank() }
            ?: DEFAULT_ENTRY_ASSET_PATH
        Thread({
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_DISPLAY)
            nativeStartGameLoop(entryPath)
        }, "ForgeaxJSGameThread").start()
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        val w = surfaceView.width
        val h = surfaceView.height
        hasSurface = w > 0 && h > 0
        val density = resources.displayMetrics.density.toDouble()
        surfaceView.rootWindowInsets?.let { syncSafeAreaFromInsets(it) }
        if (hasSurface) {
            nativeOnSurfaceChanged(holder.surface, w, h, density)
            maybeStartRuntime(w, h)
        }
        scheduleVsyncIfActive()
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        hasSurface = width > 0 && height > 0
        val density = resources.displayMetrics.density.toDouble()
        surfaceView.rootWindowInsets?.let { syncSafeAreaFromInsets(it) }
        val loc = IntArray(2)
        surfaceView.getLocationOnScreen(loc)
        Log.i("ForgeaxNative", "[forgeax.surface-origin] {\"screenX\":${loc[0]},\"screenY\":${loc[1]},\"width\":$width,\"height\":$height}")
        if (hasSurface) {
            nativeOnSurfaceChanged(holder.surface, width, height, density)
            maybeStartRuntime(width, height)
        }
        scheduleVsyncIfActive()
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        hasSurface = false
        cancelVsync()
        nativeOnSurfaceDestroyed()
    }

    override fun doFrame(frameTimeNanos: Long) {
        vsyncPosted = false
        if (!runtimeStarted || !hasSurface || !isResumed) return
        nativeOnVsync(frameTimeNanos)
        scheduleVsyncIfActive()
    }

    override fun onResume() {
        super.onResume()
        isResumed = true
        nativeOnVisibilityChanged(true)
        scheduleVsyncIfActive()
    }

    override fun onPause() {
        isResumed = false
        cancelVsync()
        nativeOnVisibilityChanged(false)
        super.onPause()
    }

    override fun onDestroy() {
        hasSurface = false
        isResumed = false
        cancelVsync()
        ForgeaxNativeBridge.detachActivity(this)
        nativeShutdown()
        super.onDestroy()
    }

    private fun scheduleVsyncIfActive() {
        if (runtimeStarted && hasSurface && isResumed && !vsyncPosted) {
            vsyncPosted = true
            Choreographer.getInstance().postFrameCallback(this)
        }
    }

    private fun cancelVsync() {
        if (vsyncPosted) {
            Choreographer.getInstance().removeFrameCallback(this)
            vsyncPosted = false
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) enterImmersiveMode()
    }

    // Keep the entire surface drawable. Only UI placement consumes the safe area.
    @Suppress("DEPRECATION")
    private fun enterImmersiveMode() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.insetsController?.apply {
                systemBarsBehavior = android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                hide(WindowInsets.Type.systemBars())
            }
        } else {
            window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
        }
    }

    private fun syncSafeAreaFromInsets(insets: WindowInsets) {
        val density = resources.displayMetrics.density.toDouble().let { if (it > 0.0) it else 1.0 }
        val topPx: Int
        val rightPx: Int
        val bottomPx: Int
        val leftPx: Int
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val mask = WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or
                WindowInsets.Type.mandatorySystemGestures()
            val rect = insets.getInsets(mask)
            topPx = rect.top
            rightPx = rect.right
            bottomPx = rect.bottom
            leftPx = rect.left
        } else {
            val cutout = insets.displayCutout
            val gestures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                insets.mandatorySystemGestureInsets
            } else null
            @Suppress("DEPRECATION")
            topPx = maxOf(insets.systemWindowInsetTop, cutout?.safeInsetTop ?: 0, gestures?.top ?: 0)
            @Suppress("DEPRECATION")
            rightPx = maxOf(insets.systemWindowInsetRight, cutout?.safeInsetRight ?: 0, gestures?.right ?: 0)
            @Suppress("DEPRECATION")
            bottomPx = maxOf(insets.systemWindowInsetBottom, cutout?.safeInsetBottom ?: 0, gestures?.bottom ?: 0)
            @Suppress("DEPRECATION")
            leftPx = maxOf(insets.systemWindowInsetLeft, cutout?.safeInsetLeft ?: 0, gestures?.left ?: 0)
        }
        nativeSetSafeArea(
            topPx / density,
            rightPx / density,
            bottomPx / density,
            leftPx / density,
        )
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
    private external fun nativeSetSafeArea(top: Double, right: Double, bottom: Double, left: Double)
    private external fun nativeOnSurfaceChanged(surface: Surface, width: Int, height: Int, density: Double)
    private external fun nativeOnSurfaceDestroyed()
    private external fun nativeOnVsync(frameTimeNanos: Long)
    private external fun nativeOnVisibilityChanged(visible: Boolean)
    private external fun nativeStartGameLoop(entryAssetPath: String)
    private external fun nativeShutdown()
}
