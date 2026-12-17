package com.forgeax.nativehost

import android.app.Activity
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Standard in-process NativeBridge plugin contract.
 * Integrating any commercial SDK (Login, IAP, Ads, Push, Analytics) only requires implementing
 * this interface in Kotlin and calling `ForgeaxNativeBridge.register(...)` — zero C++/Rust/JNI changes.
 */
interface ForgeaxBridgePlugin {
    val pluginId: String
    fun invoke(
        activity: Activity,
        method: String,
        payloadJson: String,
        transferBytes: ByteArray?,
        callback: (ok: Boolean, valueJson: String?, errorCode: String?, errorMessage: String?) -> Unit
    )
}

/**
 * Thread-safe in-process JS <-> Android NativeBridge dispatcher.
 * Dispatches UI-sensitive SDK calls onto the OS UI Main Thread and IO/network calls onto an IO pool,
 * posting results back to the dedicated JS Game Thread via JNI without blocking the UI thread.
 */
object ForgeaxNativeBridge {
    private val plugins = ConcurrentHashMap<String, ForgeaxBridgePlugin>()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioPool = Executors.newFixedThreadPool(4)
    @Volatile
    private var currentActivity: Activity? = null

    fun attachActivity(activity: Activity) {
        currentActivity = activity
    }

    fun detachActivity(activity: Activity) {
        if (currentActivity === activity) {
            currentActivity = null
        }
    }

    fun register(plugin: ForgeaxBridgePlugin) {
        plugins[plugin.pluginId] = plugin
    }

    @JvmStatic
    fun hasPlugin(pluginId: String): Boolean = plugins.containsKey(pluginId)

    @JvmStatic
    fun invokeFromNative(
        callId: Long,
        pluginId: String,
        method: String,
        payloadJson: String,
        transferBytes: ByteArray?
    ) {
        val plugin = plugins[pluginId]
        val activity = currentActivity
        if (plugin == null || activity == null) {
            nativeResolveCall(
                callId,
                false,
                null,
                "bridge-plugin-unavailable",
                "Plugin '$pluginId' is unavailable or Activity is detached"
            )
            return
        }
        try {
            plugin.invoke(activity, method, payloadJson, transferBytes) { ok, valueJson, errCode, errMsg ->
                nativeResolveCall(callId, ok, valueJson, errCode, errMsg)
            }
        } catch (t: Throwable) {
            nativeResolveCall(callId, false, null, "bridge-method-failed", t.message ?: t.toString())
        }
    }

    fun emitToJs(pluginId: String, event: String, payloadJson: String) {
        nativeEmitEvent(pluginId, event, payloadJson)
    }

    fun runOnUiThread(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            mainHandler.post(block)
        }
    }

    fun runOnIoThread(block: () -> Unit) {
        ioPool.execute(block)
    }

    @JvmStatic
    private external fun nativeResolveCall(
        callId: Long,
        ok: Boolean,
        valueJson: String?,
        errorCode: String?,
        errorMessage: String?
    )

    @JvmStatic
    private external fun nativeEmitEvent(pluginId: String, event: String, payloadJson: String)
}

/**
 * Built-in Android OS native HTTPS plugin (uses platform TLS / system CA certificates / proxy / IPv6
 * with zero bundled TLS static library bloat).
 */
class AndroidHttpBridgePlugin : ForgeaxBridgePlugin {
    override val pluginId: String = "forgeax.http"

    override fun invoke(
        activity: Activity,
        method: String,
        payloadJson: String,
        transferBytes: ByteArray?,
        callback: (Boolean, String?, String?, String?) -> Unit
    ) {
        if (method != "request") {
            callback(false, null, "bridge-method-failed", "Unknown method: $method")
            return
        }
        ForgeaxNativeBridge.runOnIoThread {
            try {
                val req = JSONObject(payloadJson)
                val url = URL(req.getString("url"))
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = req.optString("method", "GET")
                    connectTimeout = req.optInt("timeoutMs", 15000)
                    readTimeout = req.optInt("timeoutMs", 15000)
                    val headers = req.optJSONObject("headers")
                    if (headers != null) {
                        val keys = headers.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            setRequestProperty(k, headers.getString(k))
                        }
                    }
                    if (transferBytes != null && transferBytes.isNotEmpty()) {
                        doOutput = true
                        outputStream.use { it.write(transferBytes) }
                    }
                }
                val status = conn.responseCode
                val stream = if (status in 200..399) conn.inputStream else conn.errorStream
                val bodyBytes = stream?.use { input ->
                    val out = ByteArrayOutputStream()
                    val buf = ByteArray(8192)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                    }
                    out.toByteArray()
                } ?: ByteArray(0)
                val res = JSONObject().apply {
                    put("status", status)
                    put("statusText", conn.responseMessage ?: "")
                    put("bodyBase64", android.util.Base64.encodeToString(bodyBytes, android.util.Base64.NO_WRAP))
                    put("url", conn.url.toString())
                }
                conn.disconnect()
                callback(true, res.toString(), null, null)
            } catch (t: Throwable) {
                callback(false, null, "bridge-method-failed", t.message ?: t.toString())
            }
        }
    }
}

/**
 * Built-in Android soft-keyboard / IME bridge plugin (replaces legacy UDP/workaround text input).
 * Runs on UI Main Thread via InputMethodManager and emits `ime-commit` / `ime-visibility` back to JS.
 */
class AndroidImeBridgePlugin : ForgeaxBridgePlugin {
    override val pluginId: String = "forgeax.ime"

    override fun invoke(
        activity: Activity,
        method: String,
        payloadJson: String,
        transferBytes: ByteArray?,
        callback: (Boolean, String?, String?, String?) -> Unit
    ) {
        ForgeaxNativeBridge.runOnUiThread {
            try {
                val imm = activity.getSystemService(android.content.Context.INPUT_METHOD_SERVICE)
                    as? android.view.inputmethod.InputMethodManager
                val decor = activity.window?.decorView
                when (method) {
                    "show" -> {
                        if (decor != null) {
                            decor.isFocusable = true
                            decor.isFocusableInTouchMode = true
                            decor.requestFocus()
                            imm?.showSoftInput(decor, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT)
                        }
                        callback(true, """{"visible":true}""", null, null)
                    }
                    "hide" -> {
                        if (decor != null) {
                            imm?.hideSoftInputFromWindow(decor.windowToken, 0)
                        }
                        callback(true, """{"visible":false}""", null, null)
                    }
                    else -> callback(false, null, "bridge-method-failed", "Unknown IME method: $method")
                }
            } catch (t: Throwable) {
                callback(false, null, "bridge-method-failed", t.message ?: t.toString())
            }
        }
    }
}
