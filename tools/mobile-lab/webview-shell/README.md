# ForgeAX Mobile Lab -- Tauri 2 Minimal WebView Shell

Independent minimal Tauri 2 host (`com.forgeax.mobilelab.webview`) for Android System WebView (`aarch64-linux-android`) and iOS `WKWebView` (`aarch64-apple-ios`) Phase-1 real-device verification.

## Security & Host Contract

1. **Identical Origin & Headers as Mobile Chrome**: Opens the exact same external HTTPS `game-3d` URL and response headers (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: cross-origin`) published in `/tmp/forgeax-mobile-phase1/builds/web-contract.json`.
2. **Zero Remote Native Command Permissions**: `src-tauri/capabilities/default.json` defines no `remote` URLs and registers zero custom Tauri commands. External HTTPS pages loaded inside the WebView have zero access to Tauri native IPC.
3. **Host-Scoped Local-Lab TLS Trust Only**:
   - **Android**: `res/xml/network_security_config.xml` restricts `<certificates src="@raw/mobile_lab_ca" />` strictly to explicit local lab hosts (`localhost`, `127.0.0.1`, and wired/LAN lab addresses), with `cleartextTrafficPermitted="false"`. `build-mobile.mjs` stages the unversioned local lab public CA PEM at build time, and `RustWebViewClient.onReceivedSslError` enforces an additional `(allow_tls_host, allow_tls_sha256)` leaf certificate SHA-256 pin before proceeding.
   - **iOS**: `src/ios_host.rs` attaches `webView:didReceiveAuthenticationChallenge:completionHandler:` to `WryNavigationDelegate` prior to external navigation and grants `NSURLCredential` only when `protectionSpace.host` matches `allow_tls_host` (within local lab hosts) and the leaf certificate DER SHA-256 matches `allow_tls_sha256`. All non-matching hosts fall back to `PerformDefaultHandling`.
4. **Host Telemetry & Lifecycle Observation**:
   - Captures real WebView provider metadata (`WebView.getCurrentWebViewPackage()` on Android; `com.apple.WebKit.WKWebView` + `UIDevice` + `navigator.userAgent` on iOS), safe-area insets (`WindowInsetsCompat` / `UIWindow.safeAreaInsets`), and foreground/background lifecycle transitions (`[FORGEAX_WEBVIEW_HOST]` JSON records).

## Launch Parameters

### Android (`adb shell am start`)

```bash
adb -s "$ADB_SERIAL" shell am start -W -n com.forgeax.mobilelab.webview/.MainActivity \
  --es target_url 'https://localhost:18444/?mobileLabRun=<runId>&mobileLabIngest=%2F__mobile-lab%2Fingest' \
  --es run_id '<runId>' \
  --es ingest_url 'https://localhost:18444/__mobile-lab/ingest' \
  --es allow_tls_host 'localhost' \
  --es allow_tls_sha256 '<64-hex-leaf-sha256>'
```

### iOS (`xcrun devicectl device process launch`)

```bash
xcrun devicectl device process launch --device "$IOS_DEVICE_ID" --terminate-existing \
  com.forgeax.mobilelab.webview \
  --target-url 'https://<lab-host>:18444/?mobileLabRun=<runId>&mobileLabIngest=%2F__mobile-lab%2Fingest' \
  --run-id '<runId>' \
  --ingest-url 'https://<lab-host>:18444/__mobile-lab/ingest' \
  --allow-tls-host '<lab-host>' \
  --allow-tls-sha256 '<64-hex-leaf-sha256>'
```

## Commands

```bash
# Build & archive signed Android APK + iOS .app/.ipa under /tmp/forgeax-mobile-phase1/builds/webview-shell/
node tools/mobile-lab/webview-shell/scripts/build-mobile.mjs all

# Verify authorized Phase-1 devices (serialized via ~/.local/bin/usb-device-lock)
node tools/mobile-lab/webview-shell/scripts/verify-webview.mjs android-redmi-12
node tools/mobile-lab/webview-shell/scripts/verify-webview.mjs android-pgz110
node tools/mobile-lab/webview-shell/scripts/verify-webview.mjs android-oce-an10
node tools/mobile-lab/webview-shell/scripts/verify-webview.mjs ios-iphone-13-pro

# Merge M2 WebView cell results into /tmp/forgeax-mobile-phase1/reports/phase1-matrix.{json,html}
node tools/mobile-lab/webview-shell/scripts/sync-matrix-report.mjs
```
