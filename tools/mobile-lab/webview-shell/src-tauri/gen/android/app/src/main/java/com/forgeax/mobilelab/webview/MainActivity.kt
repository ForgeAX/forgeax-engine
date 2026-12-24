package com.forgeax.mobilelab.webview

import android.content.ComponentCallbacks2
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MainActivity : TauriActivity() {
  private val logTag = "ForgeaxWebViewHost"
  private val ioExecutor = Executors.newSingleThreadExecutor()
  private var activeWebView: WebView? = null
  @Volatile private var currentRunId: String? = null
  @Volatile private var currentIngestUrl: String? = null
  @Volatile private var webviewPackageName: String = "unknown"
  @Volatile private var webviewVersionName: String = "unknown"

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    captureLaunchIntent(intent, isInitialCreate = true)
    super.onCreate(savedInstanceState)
    window.attributes = window.attributes.apply {
      layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
      } else {
        android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }
    enterImmersiveMode()
    emitHostEvent(
      "android_activity_created",
      JSONObject()
        .put("savedInstanceRestored", savedInstanceState != null)
        .put("webviewPackage", webviewPackageName)
        .put("webviewVersion", webviewVersionName)
        .put("manufacturer", Build.MANUFACTURER)
        .put("model", Build.MODEL)
        .put("osRelease", Build.VERSION.RELEASE)
        .put("sdkInt", Build.VERSION.SDK_INT)
        .put("buildDisplay", Build.DISPLAY)
    )
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    activeWebView = webView
    webView.settings.mediaPlaybackRequiresUserGesture = false
    val ua = webView.settings.userAgentString ?: ""
    val dm = resources.displayMetrics

    ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.mandatorySystemGestures()
      )
      val density = resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
      val safePx = JSONObject()
        .put("top", bars.top)
        .put("right", bars.right)
        .put("bottom", bars.bottom)
        .put("left", bars.left)
      val safeDp = JSONObject()
        .put("top", (bars.top / density).toDouble())
        .put("right", (bars.right / density).toDouble())
        .put("bottom", (bars.bottom / density).toDouble())
        .put("left", (bars.left / density).toDouble())
      emitHostEvent(
        "android_safe_area",
        JSONObject()
          .put("safeAreaInsetsPx", safePx)
          .put("safeAreaInsetsDp", safeDp)
          .put("density", density.toDouble())
          .put("viewWidthPx", v.width)
          .put("viewHeightPx", v.height)
      )
      insets
    }

    emitHostEvent(
      "host_metadata",
      JSONObject()
        .put("webviewPackage", webviewPackageName)
        .put("webviewVersion", webviewVersionName)
        .put("userAgent", ua)
        .put("manufacturer", Build.MANUFACTURER)
        .put("model", Build.MODEL)
        .put("device", Build.DEVICE)
        .put("hardware", Build.HARDWARE)
        .put("osRelease", Build.VERSION.RELEASE)
        .put("sdkInt", Build.VERSION.SDK_INT)
        .put("buildDisplay", Build.DISPLAY)
        .put("screenWidthPx", dm.widthPixels)
        .put("screenHeightPx", dm.heightPixels)
        .put("density", dm.density.toDouble())
    )
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    val hostAction = intent.getStringExtra("host_action")?.trim().orEmpty()
    if (hostAction.isNotEmpty()) {
      handleHostAction(hostAction, intent)
      return
    }
    val nextUrl = extractTargetUrl(intent)
    if (!nextUrl.isNullOrEmpty()) {
      captureLaunchIntent(intent, isInitialCreate = false)
      activeWebView?.loadUrl(nextUrl)
      emitHostEvent("android_new_intent_navigate", JSONObject().put("targetUrl", nextUrl))
    }
  }

  override fun onStart() {
    super.onStart()
    emitHostEvent("android_lifecycle", JSONObject().put("transition", "on_start"))
  }

  override fun onResume() {
    super.onResume()
    emitHostEvent("android_lifecycle", JSONObject().put("transition", "on_resume"))
  }

  override fun onPause() {
    emitHostEvent("android_lifecycle", JSONObject().put("transition", "on_pause"))
    super.onPause()
  }

  override fun onStop() {
    emitHostEvent("android_lifecycle", JSONObject().put("transition", "on_stop"))
    super.onStop()
  }

  private fun enterImmersiveMode() {
    WindowCompat.getInsetsController(window, window.decorView).apply {
      systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      hide(WindowInsetsCompat.Type.systemBars())
    }
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) enterImmersiveMode()
    emitHostEvent("android_window_focus", JSONObject().put("hasFocus", hasFocus))
  }

  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    if (level >= ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN) {
      emitHostEvent("android_trim_memory", JSONObject().put("level", level))
    }
  }

  override fun onDestroy() {
    emitHostEvent("android_lifecycle", JSONObject().put("transition", "on_destroy"))
    activeWebView = null
    super.onDestroy()
  }

  private fun sanitizeToken(raw: String?): String {
    return (raw ?: "").replace(Regex("[^A-Za-z0-9._:-]"), "_").take(96)
  }

  private fun handleHostAction(action: String, intent: Intent) {
    val wv = activeWebView ?: return
    when (action) {
      "flush" -> {
        val reason = sanitizeToken(intent.getStringExtra("reason") ?: "host-flush")
        wv.evaluateJavascript(
          "(function(){ return globalThis.__forgeaxMobileLab && globalThis.__forgeaxMobileLab.flush('$reason'); })()",
          null
        )
        emitHostEvent("host_action_executed", JSONObject().put("action", "flush").put("reason", reason))
      }
      "perf_begin" -> {
        val label = sanitizeToken(intent.getStringExtra("label") ?: "perf")
        wv.evaluateJavascript(
          "(function(){ return globalThis.__forgeaxMobileLab && globalThis.__forgeaxMobileLab.beginPerfWindow('$label'); })()",
          null
        )
        emitHostEvent("host_action_executed", JSONObject().put("action", "perf_begin").put("label", label))
      }
      "perf_end" -> {
        wv.evaluateJavascript(
          "(function(){ return globalThis.__forgeaxMobileLab && globalThis.__forgeaxMobileLab.endPerfWindow(); })()",
          null
        )
        emitHostEvent("host_action_executed", JSONObject().put("action", "perf_end"))
      }
    }
  }

  private fun extractTargetUrl(srcIntent: Intent?): String? {
    if (srcIntent == null) return null
    val extraUrl = srcIntent.getStringExtra("target_url")?.trim()
    if (!extraUrl.isNullOrEmpty()) return extraUrl
    val dataUrl = srcIntent.dataString?.trim()
    if (!dataUrl.isNullOrEmpty() && (dataUrl.startsWith("https://") || dataUrl.startsWith("http://"))) {
      return dataUrl
    }
    return null
  }

  private fun captureLaunchIntent(srcIntent: Intent?, isInitialCreate: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val pkg = WebView.getCurrentWebViewPackage()
      webviewPackageName = pkg?.packageName ?: "unknown"
      webviewVersionName = pkg?.versionName ?: "unknown"
    }
    val targetUrl = extractTargetUrl(srcIntent)
    val runId = srcIntent?.getStringExtra("run_id")?.trim()?.takeIf { it.isNotEmpty() }
    val ingestUrl = srcIntent?.getStringExtra("ingest_url")?.trim()?.takeIf { it.isNotEmpty() }
    val allowTlsHost = srcIntent?.getStringExtra("allow_tls_host")?.trim()?.takeIf { it.isNotEmpty() }
    val allowTlsSha256 = srcIntent?.getStringExtra("allow_tls_sha256")?.trim()?.takeIf { it.isNotEmpty() }

    if (runId != null || isInitialCreate) currentRunId = runId
    if (ingestUrl != null || isInitialCreate) currentIngestUrl = ingestUrl

    if (!allowTlsHost.isNullOrEmpty()) {
      System.setProperty("forgeax.mobilelab.allow_tls_host", allowTlsHost)
    }
    if (!allowTlsSha256.isNullOrEmpty()) {
      System.setProperty(
        "forgeax.mobilelab.allow_tls_sha256",
        allowTlsSha256.replace(":", "").lowercase()
      )
    }

    val launchJson = JSONObject()
      .put("targetUrl", targetUrl ?: JSONObject.NULL)
      .put("runId", runId ?: JSONObject.NULL)
      .put("ingestUrl", ingestUrl ?: JSONObject.NULL)
      .put("allowTlsHost", allowTlsHost ?: JSONObject.NULL)
      .put("allowTlsSha256", allowTlsSha256 ?: JSONObject.NULL)
      .put("webviewPackage", webviewPackageName)
      .put("webviewVersion", webviewVersionName)
      .put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
      .put("osVersion", "Android ${Build.VERSION.RELEASE} (SDK ${Build.VERSION.SDK_INT}; ${Build.DISPLAY})")

    try {
      File(filesDir, "mobile-lab-launch.json").writeText(launchJson.toString())
    } catch (err: Exception) {
      Log.w(logTag, "Failed to write mobile-lab-launch.json: ${err.message}")
    }
  }

  private fun emitHostEvent(eventName: String, payload: JSONObject) {
    val envelope = JSONObject()
      .put("tsMs", System.currentTimeMillis())
      .put("runId", currentRunId ?: "webview-host")
      .put("event", "webview_host:$eventName")
      .put("shellPackage", packageName)
      .put("webviewPackage", webviewPackageName)
      .put("webviewVersion", webviewVersionName)
      .put("hostPayload", payload)
    val line = envelope.toString()
    Log.i(logTag, "[FORGEAX_WEBVIEW_HOST] $line")

    val ingest = currentIngestUrl ?: return
    ioExecutor.execute {
      try {
        val conn = (URL(ingest).openConnection() as HttpURLConnection).apply {
          requestMethod = "POST"
          connectTimeout = 3000
          readTimeout = 3000
          doOutput = true
          setRequestProperty("Content-Type", "application/json")
        }
        conn.outputStream.use { out ->
          out.write(line.toByteArray(Charsets.UTF_8))
        }
        conn.responseCode
        conn.disconnect()
      } catch (_: Exception) {
        // Logcat remains authoritative if local ingest server already closed.
      }
    }
  }
}
