import Foundation
import UIKit

/// Standard completion callback signature for in-process JS <-> iOS NativeBridge invocations.
/// Mirrors `ForgeaxNativeBridge.kt` and `@forgeax/engine-platform-native` `V8HostGlobals.bridgeInvoke`.
public typealias ForgeaxBridgeCompletion = (
    _ ok: Bool,
    _ valueJson: String?,
    _ errorCode: String?,
    _ errorMessage: String?
) -> Void

/// Standard in-process NativeBridge plugin contract for iOS.
/// Integrating any commercial SDK (Sign in with Apple, StoreKit 2 IAP, Ads, Push, Analytics)
/// only requires implementing this protocol in Swift and calling `ForgeaxNativeBridge.shared.register(_:)`
/// — zero C++, Rust, or Objective-C++ runtime modifications.
public protocol ForgeaxBridgePlugin: AnyObject {
    /// Primary plugin identifier (for example, `"forgeax.http"`, `"com.game.iap"`).
    var pluginId: String { get }

    /// Optional additional plugin identifiers served by the same plugin instance.
    var additionalPluginIds: [String] { get }

    func invoke(
        viewController: UIViewController,
        method: String,
        payloadJson: String,
        transferBytes: Data?,
        completion: @escaping ForgeaxBridgeCompletion
    )
}

public extension ForgeaxBridgePlugin {
    var additionalPluginIds: [String] { [] }
}

/// C-ABI callback hooks supplied by Layer 2 V8 Host (`ForgeaxRuntime.xcframework`) to route
/// bridge responses and OS -> JS events back into the dedicated JS Game Thread Isolate.
public struct ForgeaxNativeBridgeHooks {
    public typealias ResolveCallFn = (
        _ callId: UInt64,
        _ ok: Bool,
        _ valueJson: String?,
        _ errorCode: String?,
        _ errorMessage: String?
    ) -> Void

    public typealias EmitEventFn = (
        _ pluginId: String,
        _ event: String,
        _ payloadJson: String
    ) -> Void

    public let resolveCall: ResolveCallFn
    public let emitEvent: EmitEventFn

    public init(resolveCall: @escaping ResolveCallFn, emitEvent: @escaping EmitEventFn) {
        self.resolveCall = resolveCall
        self.emitEvent = emitEvent
    }
}

/// Thread-safe in-process JS <-> iOS NativeBridge dispatcher.
/// Routes UI-sensitive SDK work to the OS Main Thread (`runOnMainThread`) and network/IO work
/// to a concurrent background queue (`runOnIoThread`), delivering results asynchronously back
/// to the JS Game Thread without blocking UI rendering or input.
public final class ForgeaxNativeBridge {
    public static let shared = ForgeaxNativeBridge()

    private let lock = NSLock()
    private var plugins: [String: ForgeaxBridgePlugin] = [:]
    private weak var currentViewController: UIViewController?
    private var nativeHooks: ForgeaxNativeBridgeHooks?
    private let ioQueue = DispatchQueue(
        label: "com.forgeax.nativebridge.io",
        qos: .userInitiated,
        attributes: .concurrent
    )

    private init() {}

    public func bindNativeHooks(_ hooks: ForgeaxNativeBridgeHooks) {
        lock.lock()
        nativeHooks = hooks
        lock.unlock()
    }

    public func attach(viewController: UIViewController) {
        lock.lock()
        currentViewController = viewController
        lock.unlock()
    }

    public func detach(viewController: UIViewController) {
        lock.lock()
        if currentViewController === viewController {
            currentViewController = nil
        }
        lock.unlock()
    }

    public func register(_ plugin: ForgeaxBridgePlugin) {
        lock.lock()
        plugins[plugin.pluginId] = plugin
        for alias in plugin.additionalPluginIds {
            plugins[alias] = plugin
        }
        lock.unlock()
    }

    public func unregister(pluginId: String) {
        lock.lock()
        plugins.removeValue(forKey: pluginId)
        lock.unlock()
    }

    public func hasPlugin(_ pluginId: String) -> Bool {
        lock.lock()
        let exists = plugins[pluginId] != nil
        lock.unlock()
        return exists
    }

    /// Invoked from Layer 2 V8 Host (JS Game Thread) to execute an iOS plugin method.
    public func invokeFromNative(
        callId: UInt64,
        pluginId: String,
        method: String,
        payloadJson: String,
        transferBytes: Data?
    ) {
        lock.lock()
        let plugin = plugins[pluginId]
        let viewController = currentViewController
        lock.unlock()

        guard let plugin, let viewController else {
            resolveNativeCall(
                callId: callId,
                ok: false,
                valueJson: nil,
                errorCode: "bridge-plugin-unavailable",
                errorMessage: "Plugin '\(pluginId)' is unavailable or ViewController is detached"
            )
            return
        }

        plugin.invoke(
            viewController: viewController,
            method: method,
            payloadJson: payloadJson,
            transferBytes: transferBytes
        ) { [weak self] ok, valueJson, errorCode, errorMessage in
            self?.resolveNativeCall(
                callId: callId,
                ok: ok,
                valueJson: valueJson,
                errorCode: errorCode,
                errorMessage: errorMessage
            )
        }
    }

    /// Pushes an asynchronous OS -> JS event (touch, safe area, WebSocket message, IAP callback).
    public func emitToJs(pluginId: String, event: String, payloadJson: String) {
        lock.lock()
        let hooks = nativeHooks
        lock.unlock()
        hooks?.emitEvent(pluginId, event, payloadJson)
    }

    public func runOnMainThread(_ block: @escaping () -> Void) {
        if Thread.isMainThread {
            block()
        } else {
            DispatchQueue.main.async(execute: block)
        }
    }

    public func runOnIoThread(_ block: @escaping () -> Void) {
        ioQueue.async(execute: block)
    }

    private func resolveNativeCall(
        callId: UInt64,
        ok: Bool,
        valueJson: String?,
        errorCode: String?,
        errorMessage: String?
    ) {
        lock.lock()
        let hooks = nativeHooks
        lock.unlock()
        hooks?.resolveCall(callId, ok, valueJson, errorCode, errorMessage)
    }
}

// MARK: - C-ABI Entry Points for Layer 2 V8 Host (ObjC++/C++)

@_cdecl("forgeax_ios_bridge_has_plugin")
public func forgeax_ios_bridge_has_plugin(_ pluginIdPtr: UnsafePointer<CChar>?) -> UInt8 {
    guard let pluginIdPtr else { return 0 }
    let pluginId = String(cString: pluginIdPtr)
    return ForgeaxNativeBridge.shared.hasPlugin(pluginId) ? 1 : 0
}

@_cdecl("forgeax_ios_bridge_invoke")
public func forgeax_ios_bridge_invoke(
    _ callId: UInt64,
    _ pluginIdPtr: UnsafePointer<CChar>?,
    _ methodPtr: UnsafePointer<CChar>?,
    _ payloadPtr: UnsafePointer<CChar>?,
    _ transferPtr: UnsafePointer<UInt8>?,
    _ transferLen: Int
) {
    guard let pluginIdPtr, let methodPtr else { return }
    let pluginId = String(cString: pluginIdPtr)
    let method = String(cString: methodPtr)
    let payloadJson = payloadPtr.map { String(cString: $0) } ?? "{}"
    let transferBytes: Data? = (transferPtr != nil && transferLen > 0)
        ? Data(bytes: transferPtr!, count: transferLen)
        : nil

    ForgeaxNativeBridge.shared.invokeFromNative(
        callId: callId,
        pluginId: pluginId,
        method: method,
        payloadJson: payloadJson,
        transferBytes: transferBytes
    )
}

// MARK: - Built-in iOS Native Network Plugin (HTTPS + WebSocket via URLSession)

/// Built-in iOS native HTTPS and WebSocket plugin backed by `URLSession`.
/// Uses Apple platform TLS (Network.framework / ATS / system trust store / IPv6 NAT64 / proxy)
/// with zero bundled OpenSSL/BoringSSL static library bloat.
///
/// Registered under:
/// - `"forgeax.http"`: method `"request"` (HTTP/HTTPS request/response)
/// - `"forgeax.ws"`: methods `"connect"`, `"send"`, `"close"` (WebSocket client emitting
///   `"open"`, `"message"`, `"close"`, `"error"` events on `"forgeax.ws"`).
public final class URLSessionNetworkPlugin: NSObject, ForgeaxBridgePlugin, URLSessionWebSocketDelegate {
    public let pluginId: String = "forgeax.http"
    public let additionalPluginIds: [String] = ["forgeax.ws"]

    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 60
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    private let socketLock = NSLock()
    private var sockets: [String: URLSessionWebSocketTask] = [:]
    private var nextSocketId: UInt64 = 1

    public func invoke(
        viewController: UIViewController,
        method: String,
        payloadJson: String,
        transferBytes: Data?,
        completion: @escaping ForgeaxBridgeCompletion
    ) {
        switch method {
        case "request":
            handleHttpRequest(payloadJson: payloadJson, transferBytes: transferBytes, completion: completion)
        case "connect":
            handleWebSocketConnect(payloadJson: payloadJson, completion: completion)
        case "send":
            handleWebSocketSend(payloadJson: payloadJson, transferBytes: transferBytes, completion: completion)
        case "close":
            handleWebSocketClose(payloadJson: payloadJson, completion: completion)
        default:
            completion(false, nil, "bridge-method-failed", "Unknown URLSessionNetworkPlugin method: \(method)")
        }
    }

    // MARK: HTTPS

    private func handleHttpRequest(
        payloadJson: String,
        transferBytes: Data?,
        completion: @escaping ForgeaxBridgeCompletion
    ) {
        guard let reqObj = parseJsonObject(payloadJson),
              let urlStr = reqObj["url"] as? String,
              let url = URL(string: urlStr)
        else {
            completion(false, nil, "bridge-invalid-payload", "HTTP request requires a valid 'url' field")
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = (reqObj["method"] as? String) ?? "GET"
        if let timeoutMs = reqObj["timeoutMs"] as? Double, timeoutMs > 0 {
            request.timeoutInterval = timeoutMs / 1000.0
        }
        if let headers = reqObj["headers"] as? [String: String] {
            for (key, value) in headers {
                request.setValue(value, forHTTPHeaderField: key)
            }
        }
        if let body = transferBytes, !body.isEmpty {
            request.httpBody = body
        } else if let bodyText = reqObj["body"] as? String {
            request.httpBody = bodyText.data(using: .utf8)
        }

        let task = session.dataTask(with: request) { data, response, error in
            if let error {
                completion(false, nil, "bridge-method-failed", error.localizedDescription)
                return
            }
            guard let http = response as? HTTPURLResponse else {
                completion(false, nil, "bridge-method-failed", "Non-HTTP response received")
                return
            }
            var responseHeaders: [String: String] = [:]
            for (k, v) in http.allHeaderFields {
                responseHeaders[String(describing: k).lowercased()] = String(describing: v)
            }
            let bodyData = data ?? Data()
            let resultDict: [String: Any] = [
                "status": http.statusCode,
                "statusText": HTTPURLResponse.localizedString(forStatusCode: http.statusCode),
                "headers": responseHeaders,
                "bodyBase64": bodyData.base64EncodedString(),
                "url": http.url?.absoluteString ?? urlStr,
            ]
            guard let json = encodeJsonObject(resultDict) else {
                completion(false, nil, "bridge-method-failed", "Failed to serialize HTTP response JSON")
                return
            }
            completion(true, json, nil, nil)
        }
        task.resume()
    }

    // MARK: WebSocket

    private func handleWebSocketConnect(
        payloadJson: String,
        completion: @escaping ForgeaxBridgeCompletion
    ) {
        guard let reqObj = parseJsonObject(payloadJson),
              let urlStr = reqObj["url"] as? String,
              let url = URL(string: urlStr)
        else {
            completion(false, nil, "bridge-invalid-payload", "WebSocket connect requires a valid 'url' field")
            return
        }

        var request = URLRequest(url: url)
        if let headers = reqObj["headers"] as? [String: String] {
            for (key, value) in headers {
                request.setValue(value, forHTTPHeaderField: key)
            }
        }
        if let protocols = reqObj["protocols"] as? [String], !protocols.isEmpty {
            request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
        }

        let task = session.webSocketTask(with: request)
        socketLock.lock()
        let socketId = String(nextSocketId)
        nextSocketId += 1
        sockets[socketId] = task
        socketLock.unlock()

        task.taskDescription = socketId
        task.resume()
        receiveNextMessage(socketId: socketId, task: task)

        let res = encodeJsonObject(["socketId": socketId]) ?? "{\"socketId\":\"\(socketId)\"}"
        completion(true, res, nil, nil)
    }

    private func handleWebSocketSend(
        payloadJson: String,
        transferBytes: Data?,
        completion: @escaping ForgeaxBridgeCompletion
    ) {
        guard let reqObj = parseJsonObject(payloadJson),
              let socketId = reqObj["socketId"] as? String
        else {
            completion(false, nil, "bridge-invalid-payload", "WebSocket send requires 'socketId'")
            return
        }
        socketLock.lock()
        let task = sockets[socketId]
        socketLock.unlock()

        guard let task else {
            completion(false, nil, "bridge-method-failed", "WebSocket '\(socketId)' is not open")
            return
        }

        let message: URLSessionWebSocketTask.Message
        if let binary = transferBytes {
            message = .data(binary)
        } else if let text = reqObj["text"] as? String {
            message = .string(text)
        } else if let base64 = reqObj["dataBase64"] as? String, let decoded = Data(base64Encoded: base64) {
            message = .data(decoded)
        } else {
            completion(false, nil, "bridge-invalid-payload", "WebSocket send requires text or binary data")
            return
        }

        task.send(message) { error in
            if let error {
                completion(false, nil, "bridge-method-failed", error.localizedDescription)
            } else {
                completion(true, "{\"sent\":true}", nil, nil)
            }
        }
    }

    private func handleWebSocketClose(
        payloadJson: String,
        completion: @escaping ForgeaxBridgeCompletion
    ) {
        guard let reqObj = parseJsonObject(payloadJson),
              let socketId = reqObj["socketId"] as? String
        else {
            completion(false, nil, "bridge-invalid-payload", "WebSocket close requires 'socketId'")
            return
        }
        let codeRaw = (reqObj["code"] as? Int) ?? 1000
        let reason = (reqObj["reason"] as? String)?.data(using: .utf8)

        socketLock.lock()
        let task = sockets.removeValue(forKey: socketId)
        socketLock.unlock()

        let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: codeRaw) ?? .normalClosure
        task?.cancel(with: closeCode, reason: reason)
        completion(true, "{\"closed\":true}", nil, nil)
    }

    private func receiveNextMessage(socketId: String, task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let message):
                var payload: [String: Any] = ["socketId": socketId]
                switch message {
                case .string(let text):
                    payload["kind"] = "text"
                    payload["text"] = text
                case .data(let data):
                    payload["kind"] = "binary"
                    payload["dataBase64"] = data.base64EncodedString()
                @unknown default:
                    break
                }
                if let json = encodeJsonObject(payload) {
                    ForgeaxNativeBridge.shared.emitToJs(pluginId: "forgeax.ws", event: "message", payloadJson: json)
                }
                self.receiveNextMessage(socketId: socketId, task: task)
            case .failure(let error):
                self.socketLock.lock()
                let wasTracked = self.sockets.removeValue(forKey: socketId) != nil
                self.socketLock.unlock()
                if wasTracked, let json = encodeJsonObject([
                    "socketId": socketId,
                    "message": error.localizedDescription,
                ]) {
                    ForgeaxNativeBridge.shared.emitToJs(pluginId: "forgeax.ws", event: "error", payloadJson: json)
                }
            }
        }
    }

    public func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocolName: String?
    ) {
        guard let socketId = webSocketTask.taskDescription else { return }
        if let json = encodeJsonObject([
            "socketId": socketId,
            "protocol": protocolName ?? "",
        ]) {
            ForgeaxNativeBridge.shared.emitToJs(pluginId: "forgeax.ws", event: "open", payloadJson: json)
        }
    }

    public func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        guard let socketId = webSocketTask.taskDescription else { return }
        socketLock.lock()
        sockets.removeValue(forKey: socketId)
        socketLock.unlock()

        let reasonText = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        if let json = encodeJsonObject([
            "socketId": socketId,
            "code": closeCode.rawValue,
            "reason": reasonText,
        ]) {
            ForgeaxNativeBridge.shared.emitToJs(pluginId: "forgeax.ws", event: "close", payloadJson: json)
        }
    }
}

// MARK: - Commercial SDK Plugin Reference Interface

/// Reference commercial SDK plugin showing how game teams integrate StoreKit 2 / Sign in with Apple /
/// Ads / Analytics via `ForgeaxBridgePlugin` without modifying engine runtime binaries.
///
/// Register in your `ForgeaxGameViewController` subclass inside `registerPlugins()`:
/// ```swift
/// ForgeaxNativeBridge.shared.register(ExampleCommercialSdkPlugin())
/// ```
public final class ExampleCommercialSdkPlugin: ForgeaxBridgePlugin {
    public let pluginId: String = "com.game.commerce"

    public init() {}

    public func invoke(
        viewController: UIViewController,
        method: String,
        payloadJson: String,
        transferBytes: Data?,
        completion: @escaping ForgeaxBridgeCompletion
    ) {
        switch method {
        case "purchase":
            guard let payload = parseJsonObject(payloadJson),
                  let productId = payload["productId"] as? String
            else {
                completion(false, nil, "bridge-invalid-payload", "purchase requires 'productId'")
                return
            }
            // Commercial SDK UI sheets (StoreKit 2, ASAuthorizationController, Rewarded Ads)
            // MUST run on the OS UI Main Thread so they never block the JS Game Thread or Render Thread.
            ForgeaxNativeBridge.shared.runOnMainThread {
                _ = viewController // Present StoreKit / SDK UI on top of the game view controller.
                let receiptJson = encodeJsonObject([
                    "productId": productId,
                    "status": "pending-sdk-integration",
                ]) ?? "{}"
                completion(true, receiptJson, nil, nil)
            }
        case "restorePurchases":
            ForgeaxNativeBridge.shared.runOnIoThread {
                completion(true, "{\"restored\":[]}", nil, nil)
            }
        default:
            completion(false, nil, "bridge-method-failed", "Unsupported commerce method: \(method)")
        }
    }
}

// MARK: - Internal JSON Helpers

private func parseJsonObject(_ json: String) -> [String: Any]? {
    guard let data = json.data(using: .utf8),
          let raw = try? JSONSerialization.jsonObject(with: data),
          let dict = raw as? [String: Any]
    else {
        return nil
    }
    return dict
}

private func encodeJsonObject(_ dict: [String: Any]) -> String? {
    guard JSONSerialization.isValidJSONObject(dict),
          let data = try? JSONSerialization.data(withJSONObject: dict)
    else {
        return nil
    }
    return String(data: data, encoding: .utf8)
}
