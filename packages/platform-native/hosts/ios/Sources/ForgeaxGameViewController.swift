import Darwin
import Foundation
import Metal
import QuartzCore
import UIKit
#if canImport(ForgeaxRuntime)
import ForgeaxRuntime
#endif

/// Lock-free single-producer / single-consumer VSync signal bridging `CADisplayLink` on the
/// OS UI Main Thread to the dedicated `.userInteractive` JS Game Thread.
///
/// The UI Main Thread stores the latest frame timestamp with release semantics and signals a
/// Mach semaphore only on a `0 -> 1` pending transition, guaranteeing the Main Thread never
/// blocks even if the JS Game Thread is mid-frame.
public final class ForgeaxLockFreeVsyncSignal {
    private let latestNanosPtr: UnsafeMutablePointer<Int64>
    private let pendingPtr: UnsafeMutablePointer<Int32>
    private let stoppedPtr: UnsafeMutablePointer<Int32>
    private let wakeSemaphore = DispatchSemaphore(value: 0)

    public init() {
        latestNanosPtr = UnsafeMutablePointer<Int64>.allocate(capacity: 1)
        latestNanosPtr.initialize(to: 0)
        pendingPtr = UnsafeMutablePointer<Int32>.allocate(capacity: 1)
        pendingPtr.initialize(to: 0)
        stoppedPtr = UnsafeMutablePointer<Int32>.allocate(capacity: 1)
        stoppedPtr.initialize(to: 0)
    }

    deinit {
        latestNanosPtr.deinitialize(count: 1)
        latestNanosPtr.deallocate()
        pendingPtr.deinitialize(count: 1)
        pendingPtr.deallocate()
        stoppedPtr.deinitialize(count: 1)
        stoppedPtr.deallocate()
    }

    /// Called on OS UI Main Thread from `CADisplayLink` — completely non-blocking.
    public func post(frameTimeNanos: Int64) {
        // Coalesce timestamp atomically without locking.
        while true {
            let prev = OSAtomicAdd64Barrier(0, latestNanosPtr)
            if OSAtomicCompareAndSwap64Barrier(prev, frameTimeNanos, latestNanosPtr) {
                break
            }
        }
        // Only signal semaphore on 0 -> 1 transition so semaphore count stays bounded at 1.
        if OSAtomicCompareAndSwap32Barrier(0, 1, pendingPtr) {
            wakeSemaphore.signal()
        }
    }

    /// Called on the dedicated `.userInteractive` JS Game Thread to wait for the next VSync tick.
    /// Returns `nil` once `stop()` has been signaled.
    public func waitForNextTick() -> Int64? {
        while OSAtomicAdd32Barrier(0, stoppedPtr) == 0 {
            if OSAtomicCompareAndSwap32Barrier(1, 0, pendingPtr) {
                return OSAtomicAdd64Barrier(0, latestNanosPtr)
            }
            wakeSemaphore.wait()
        }
        return nil
    }

    public func stop() {
        OSAtomicCompareAndSwap32Barrier(0, 1, stoppedPtr)
        wakeSemaphore.signal()
    }
}

/// Layer 2 V8 Host runtime callbacks bound by `ForgeaxRuntime.xcframework`.
/// Keeping this boundary explicit allows the Xcode project to link against either a static
/// `ForgeaxRuntime.xcframework` or a standalone test harness.
public struct ForgeaxIosRuntimeHooks {
    public let setDirectories: (_ assetRoot: String, _ dataDir: String, _ cacheDir: String) -> Void
    public let setSafeAreaInsets: (_ top: Double, _ right: Double, _ bottom: Double, _ left: Double) -> Void
    public let onSurfaceChanged: (
        _ metalLayer: UnsafeMutableRawPointer,
        _ drawingWidth: UInt32,
        _ drawingHeight: UInt32,
        _ pixelRatio: Double
    ) -> Void
    public let onSurfaceDestroyed: () -> Void
    public let onVsync: (_ frameTimeNanos: Int64) -> Void
    public let onVisibilityChanged: (_ visible: Bool) -> Void
    public let onMemoryPressure: (_ level: String) -> Void
    public let startGameLoop: (_ entryAssetPath: String, _ vsyncSignal: ForgeaxLockFreeVsyncSignal) -> Void
    public let shutdown: () -> Void

    public init(
        setDirectories: @escaping (_ assetRoot: String, _ dataDir: String, _ cacheDir: String) -> Void,
        setSafeAreaInsets: @escaping (_ top: Double, _ right: Double, _ bottom: Double, _ left: Double) -> Void = { _, _, _, _ in },
        onSurfaceChanged: @escaping (
            _ metalLayer: UnsafeMutableRawPointer,
            _ drawingWidth: UInt32,
            _ drawingHeight: UInt32,
            _ pixelRatio: Double
        ) -> Void,
        onSurfaceDestroyed: @escaping () -> Void,
        onVsync: @escaping (_ frameTimeNanos: Int64) -> Void,
        onVisibilityChanged: @escaping (_ visible: Bool) -> Void,
        onMemoryPressure: @escaping (_ level: String) -> Void,
        startGameLoop: @escaping (_ entryAssetPath: String, _ vsyncSignal: ForgeaxLockFreeVsyncSignal) -> Void,
        shutdown: @escaping () -> Void
    ) {
        self.setDirectories = setDirectories
        self.setSafeAreaInsets = setSafeAreaInsets
        self.onSurfaceChanged = onSurfaceChanged
        self.onSurfaceDestroyed = onSurfaceDestroyed
        self.onVsync = onVsync
        self.onVisibilityChanged = onVisibilityChanged
        self.onMemoryPressure = onMemoryPressure
        self.startGameLoop = startGameLoop
        self.shutdown = shutdown
    }
}

/// UIView owning a dedicated standalone `CAMetalLayer` sublayer (`delegate == nil`) so Layer 1
/// `wgpu` Metal surface configuration on the JS/Render threads never mutates a UIKit `UIView`-backed
/// root layer off the main thread.
public final class ForgeaxMetalHostView: UIView {
    public let metalLayer = CAMetalLayer()

    public override init(frame: CGRect) {
        super.init(frame: frame)
        configureLayer()
    }

    public required init?(coder: NSCoder) {
        super.init(coder: coder)
        configureLayer()
    }

    private func configureLayer() {
        isMultipleTouchEnabled = true
        isOpaque = true
        backgroundColor = .black
        let scale = UIScreen.main.nativeScale
        contentScaleFactor = scale
        metalLayer.frame = bounds
        metalLayer.contentsScale = scale
        metalLayer.pixelFormat = .bgra8Unorm
        metalLayer.framebufferOnly = false
        metalLayer.isOpaque = true
        layer.addSublayer(metalLayer)
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        metalLayer.frame = bounds
        CATransaction.commit()
    }

    public func updateDrawableSize() -> (drawingWidth: UInt32, drawingHeight: UInt32, scale: Double) {
        let scale = Double(window?.screen.nativeScale ?? UIScreen.main.nativeScale)
        contentScaleFactor = CGFloat(scale)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        metalLayer.frame = bounds
        metalLayer.contentsScale = CGFloat(scale)
        let widthPx = max(1, UInt32((Double(bounds.width) * scale).rounded()))
        let heightPx = max(1, UInt32((Double(bounds.height) * scale).rounded()))
        metalLayer.drawableSize = CGSize(width: CGFloat(widthPx), height: CGFloat(heightPx))
        CATransaction.commit()
        return (widthPx, heightPx, scale)
    }
}

/// Minimal OS UI Main Thread IME bridge plugin (`forgeax.ime`) managing a hidden `UITextField`
/// so games can open the native iOS keyboard without leaving the Metal surface.
public final class ForgeaxImeBridgePlugin: NSObject, ForgeaxBridgePlugin, UITextFieldDelegate {
    public let pluginId: String = "forgeax.ime"

    private weak var hostView: UIView?
    private lazy var hiddenField: UITextField = {
        let field = UITextField(frame: CGRect(x: -1000, y: -1000, width: 1, height: 1))
        field.autocorrectionType = .no
        field.autocapitalizationType = .none
        field.spellCheckingType = .no
        field.delegate = self
        field.addTarget(self, action: #selector(editingChanged(_:)), for: .editingChanged)
        return field
    }()

    public init(hostView: UIView) {
        self.hostView = hostView
        super.init()
    }

    public func invoke(
        viewController: UIViewController,
        method: String,
        payloadJson: String,
        transferBytes: Data?,
        completion: @escaping ForgeaxBridgeCompletion
    ) {
        ForgeaxNativeBridge.shared.runOnMainThread { [weak self] in
            guard let self, let hostView = self.hostView else {
                completion(false, nil, "bridge-plugin-unavailable", "IME host view is detached")
                return
            }
            if self.hiddenField.superview == nil {
                hostView.addSubview(self.hiddenField)
            }
            switch method {
            case "show":
                if let data = payloadJson.data(using: .utf8),
                   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let initial = obj["text"] as? String {
                    self.hiddenField.text = initial
                }
                self.hiddenField.becomeFirstResponder()
                completion(true, "{\"visible\":true}", nil, nil)
            case "hide":
                self.hiddenField.resignFirstResponder()
                completion(true, "{\"visible\":false}", nil, nil)
            default:
                completion(false, nil, "bridge-method-failed", "Unknown IME method: \(method)")
            }
        }
    }

    @objc private func editingChanged(_ sender: UITextField) {
        let text = sender.text ?? ""
        if let data = try? JSONSerialization.data(withJSONObject: ["text": text]),
           let json = String(data: data, encoding: .utf8) {
            ForgeaxNativeBridge.shared.emitToJs(pluginId: "forgeax.ime", event: "input", payloadJson: json)
        }
    }

    public func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        textField.resignFirstResponder()
        ForgeaxNativeBridge.shared.emitToJs(pluginId: "forgeax.ime", event: "done", payloadJson: "{}")
        return true
    }
}

/// ForgeAX standard iOS Game ViewController strictly enforcing the Mobile 3-Thread Model:
/// 1. **OS UI Main Thread**: owns `ForgeaxMetalHostView` (`CAMetalLayer`), `UITouch`, IME,
///    Safe Area / rotation updates, foreground/background transitions, and commercial SDK UI.
/// 2. **Dedicated `.userInteractive` JS Game Thread**: owns the main `v8::Isolate` (`--jitless`),
///    woken from `CADisplayLink` via `ForgeaxLockFreeVsyncSignal` without blocking the Main Thread.
/// 3. **Dedicated Rust Render Thread**: owned internally by Layer 1 `libforgeax_native.a` (wgpu Metal).
open class ForgeaxGameViewController: UIViewController {
    public private(set) var metalHostView: ForgeaxMetalHostView!
    public var runtimeHooks: ForgeaxIosRuntimeHooks?
    public static let defaultEntryAssetPath: String = "game.mjs"
    public var entryAssetPath: String = ForgeaxGameViewController.defaultEntryAssetPath

    private let vsyncSignal = ForgeaxLockFreeVsyncSignal()
    private var displayLink: CADisplayLink?
    private var jsGameThread: Thread?
    private var runtimeStarted = false
    private var isForeground = true
    private var activeTouchIds: [ObjectIdentifier: Int] = [:]
    private var nextPointerId: Int = 1
    private var lastSyncedBounds: CGRect = .zero
    private var lastSyncedSafeArea: UIEdgeInsets = .zero
#if canImport(ForgeaxRuntime)
    private var defaultHostAdapter: ForgeaxRuntimeBridgeAdapter?
#endif

    public override var prefersStatusBarHidden: Bool { true }
    public override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { .all }
    public override var prefersHomeIndicatorAutoHidden: Bool { true }

    open override func loadView() {
        metalHostView = ForgeaxMetalHostView(frame: UIScreen.main.bounds)
        view = metalHostView
    }

    open override func viewDidLoad() {
        super.viewDidLoad()
        UIApplication.shared.isIdleTimerDisabled = true
        if let envEntry = ProcessInfo.processInfo.environment["FORGEAX_ENTRY"], !envEntry.isEmpty {
            entryAssetPath = envEntry
        }
        for arg in ProcessInfo.processInfo.arguments.dropFirst() {
            if arg.hasPrefix("--entry=") {
                let candidate = String(arg.dropFirst("--entry=".count))
                if !candidate.isEmpty {
                    entryAssetPath = candidate
                }
            }
        }

        ForgeaxNativeBridge.shared.attach(viewController: self)
        ForgeaxNativeBridge.shared.register(URLSessionNetworkPlugin())
        ForgeaxNativeBridge.shared.register(ForgeaxImeBridgePlugin(hostView: metalHostView))
        registerPlugins()

        configureDirectories()
        installDefaultRuntimeHooksIfNeeded()
        installLifecycleObservers()
    }

    /// Override in a game subclass to register commercial SDK plugins (StoreKit 2, Login, Ads, Analytics).
    open func registerPlugins() {}

    open override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        syncSurfaceAndSafeArea(force: true)
        startRuntimeIfNeeded()
        resumeDisplayLink()
    }

    open override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        syncSurfaceAndSafeArea(force: false)
    }

    open override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        syncSurfaceAndSafeArea(force: true)
    }

    open override func viewWillTransition(
        to size: CGSize,
        with coordinator: UIViewControllerTransitionCoordinator
    ) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: nil) { [weak self] _ in
            self?.syncSurfaceAndSafeArea(force: true)
        }
    }

    open override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        runtimeHooks?.onMemoryPressure("critical")
        ForgeaxNativeBridge.shared.emitToJs(
            pluginId: "forgeax.lifecycle",
            event: "memory-pressure",
            payloadJson: "{\"level\":\"critical\"}"
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        pauseDisplayLink()
        vsyncSignal.stop()
        ForgeaxNativeBridge.shared.detach(viewController: self)
        runtimeHooks?.onSurfaceDestroyed()
        runtimeHooks?.shutdown()
    }

    // MARK: - Dedicated JS Game Thread & Lock-Free VSync

    private func startRuntimeIfNeeded() {
        guard !runtimeStarted else { return }
        runtimeStarted = true

        let entry = entryAssetPath
        let hooks = runtimeHooks
        let signal = vsyncSignal

        let thread = Thread {
            hooks?.startGameLoop(entry, signal)
        }
        thread.name = "ForgeaxJSGameThread"
        thread.qualityOfService = .userInteractive
        // Generous stack size for deep JS/WASM-free game frames on arm64.
        thread.stackSize = 4 * 1024 * 1024
        jsGameThread = thread
        thread.start()
    }

    private func resumeDisplayLink() {
        guard isForeground, displayLink == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(handleDisplayLinkTick(_:)))
        if #available(iOS 15.0, *) {
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 120, preferred: 60)
        }
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func pauseDisplayLink() {
        displayLink?.invalidate()
        displayLink = nil
    }

    @objc private func handleDisplayLinkTick(_ link: CADisplayLink) {
        let frameTimeNanos = Int64((link.timestamp * 1_000_000_000.0).rounded())
        // 1. Lock-free wakeup for any Swift-hosted loop waiting on `ForgeaxLockFreeVsyncSignal`.
        vsyncSignal.post(frameTimeNanos: frameTimeNanos)
        // 2. Non-blocking VSync tick notification into Layer 2 C++ V8 Host (atomic store + wake).
        runtimeHooks?.onVsync(frameTimeNanos)
    }

    // MARK: - Surface & Safe Area Synchronization

    private func configureDirectories() {
        let bundleGameDir = Bundle.main.resourceURL?.appendingPathComponent("game").path
            ?? Bundle.main.bundlePath
        let fm = FileManager.default
        let appSupport = (try? fm.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        ).path) ?? NSTemporaryDirectory()
        let caches = (try? fm.url(
            for: .cachesDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        ).path) ?? NSTemporaryDirectory()

#if canImport(ForgeaxRuntime)
        if runtimeHooks == nil && defaultHostAdapter == nil {
            let adapter = ForgeaxRuntimeBridgeAdapter(assetRoot: bundleGameDir, dataRoot: appSupport)
            defaultHostAdapter = adapter
            runtimeHooks = adapter.makeHooks()
        }
#endif
        runtimeHooks?.setDirectories(bundleGameDir, appSupport, caches)
    }

    private func installDefaultRuntimeHooksIfNeeded() {
        // Default runtime hooks are initialized in `configureDirectories()` when `ForgeaxRuntime`
        // is linked, so directories, surface attachment, VSync, and NativeBridge are bound before
        // `viewDidAppear(_:)` starts the dedicated JS Game Thread.
    }

    private func syncSurfaceAndSafeArea(force: Bool) {
        guard isViewLoaded, metalHostView.bounds.width > 0, metalHostView.bounds.height > 0 else {
            return
        }
        let bounds = metalHostView.bounds
        let safeInsets = metalHostView.safeAreaInsets
        if !force && bounds == lastSyncedBounds && safeInsets == lastSyncedSafeArea {
            return
        }
        lastSyncedBounds = bounds
        lastSyncedSafeArea = safeInsets

        runtimeHooks?.setSafeAreaInsets(
            Double(safeInsets.top),
            Double(safeInsets.right),
            Double(safeInsets.bottom),
            Double(safeInsets.left)
        )
        let (drawingWidth, drawingHeight, scale) = metalHostView.updateDrawableSize()
        let layerPtr = Unmanaged.passUnretained(metalHostView.metalLayer).toOpaque()
        runtimeHooks?.onSurfaceChanged(layerPtr, drawingWidth, drawingHeight, scale)

        let logicalWidth = Double(bounds.width)
        let logicalHeight = Double(bounds.height)
        let safeX = Double(safeInsets.left)
        let safeY = Double(safeInsets.top)
        let safeW = max(0.0, logicalWidth - Double(safeInsets.left + safeInsets.right))
        let safeH = max(0.0, logicalHeight - Double(safeInsets.top + safeInsets.bottom))

        let displayFacts: [String: Any] = [
            "width": logicalWidth,
            "height": logicalHeight,
            "pixelRatio": scale,
            "drawingWidth": Int(drawingWidth),
            "drawingHeight": Int(drawingHeight),
            "safeArea": [
                "x": safeX,
                "y": safeY,
                "width": safeW,
                "height": safeH,
            ],
        ]
        if let data = try? JSONSerialization.data(withJSONObject: displayFacts),
           let json = String(data: data, encoding: .utf8) {
            ForgeaxNativeBridge.shared.emitToJs(
                pluginId: "forgeax.display",
                event: "display",
                payloadJson: json
            )
        }
    }

    // MARK: - Foreground / Background Lifecycle

    private func installLifecycleObservers() {
        let nc = NotificationCenter.default
        nc.addObserver(
            self,
            selector: #selector(handleWillResignActive),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleWillEnterForeground),
            name: UIApplication.willEnterForegroundNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleDidBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleWillResignActive),
            name: UIScene.willDeactivateNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleDidEnterBackground),
            name: UIScene.didEnterBackgroundNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleWillEnterForeground),
            name: UIScene.willEnterForegroundNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleDidBecomeActive),
            name: UIScene.didActivateNotification,
            object: nil
        )
    }

    @objc private func handleWillResignActive() {
        pauseDisplayLink()
    }

    @objc private func handleDidEnterBackground() {
        UIApplication.shared.isIdleTimerDisabled = false
        var bgTask: UIBackgroundTaskIdentifier = .invalid
        bgTask = UIApplication.shared.beginBackgroundTask(withName: "ForgeaxMetalSurfaceDrain") {
            if bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(bgTask)
                bgTask = .invalid
            }
        }
        transitionVisibility(visible: false)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
            if bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(bgTask)
                bgTask = .invalid
            }
        }
    }

    @objc private func handleWillEnterForeground() {
        UIApplication.shared.isIdleTimerDisabled = true
    }

    @objc private func handleDidBecomeActive() {
        UIApplication.shared.isIdleTimerDisabled = true
        transitionVisibility(visible: true)
    }

    private func transitionVisibility(visible: Bool) {
        if isForeground == visible { return }
        isForeground = visible
        if visible {
            syncSurfaceAndSafeArea(force: true)
            runtimeHooks?.onVisibilityChanged(true)
            resumeDisplayLink()
        } else {
            // Pause CADisplayLink and detach Metal surface BEFORE background suspension so Layer 1
            // drains in-flight command buffers and ceases Metal submission while backgrounded.
            pauseDisplayLink()
            lastSyncedBounds = .zero
            runtimeHooks?.onSurfaceDestroyed()
            runtimeHooks?.onVisibilityChanged(false)
        }
        ForgeaxNativeBridge.shared.emitToJs(
            pluginId: "forgeax.lifecycle",
            event: "visibility",
            payloadJson: "{\"visible\":\(visible ? "true" : "false")}"
        )
    }

    // MARK: - UITouch -> NativeBridge Input Events

    open override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        dispatchTouches(touches, action: "down")
    }

    open override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        dispatchTouches(touches, action: "move")
    }

    open override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        dispatchTouches(touches, action: "up")
    }

    open override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        dispatchTouches(touches, action: "cancel")
    }

    private func dispatchTouches(_ touches: Set<UITouch>, action: String) {
        let scale = Double(metalHostView.contentScaleFactor)
        for touch in touches {
            let key = ObjectIdentifier(touch)
            let pointerId: Int
            if let existing = activeTouchIds[key] {
                pointerId = existing
            } else {
                pointerId = nextPointerId
                nextPointerId += 1
                activeTouchIds[key] = pointerId
            }

            let pt = touch.location(in: metalHostView)
            let payload: [String: Any] = [
                "action": action,
                "pointerId": pointerId,
                "x": Double(pt.x) * scale,
                "y": Double(pt.y) * scale,
                "logicalX": Double(pt.x),
                "logicalY": Double(pt.y),
            ]
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let json = String(data: data, encoding: .utf8) {
                ForgeaxNativeBridge.shared.emitToJs(
                    pluginId: "forgeax.input",
                    event: "touch",
                    payloadJson: json
                )
            }

            if action == "up" || action == "cancel" {
                activeTouchIds.removeValue(forKey: key)
            }
        }
    }
}

#if canImport(ForgeaxRuntime)
/// Default Layer 2 adapter automatically binding `ForgeaxIosHostBridge` (V8 13.6 `--jitless` +
/// Layer 1 Rust wgpu Metal) to `ForgeaxGameViewController` and `ForgeaxNativeBridge.shared`
/// whenever `ForgeaxRuntime.xcframework` is linked into the Xcode target.
private final class ForgeaxRuntimeBridgeAdapter: NSObject, ForgeaxIosBridgeDelegate {
    private let bridge: ForgeaxIosHostBridge

    init(assetRoot: String, dataRoot: String) {
        self.bridge = ForgeaxIosHostBridge(assetRoot: assetRoot, dataRoot: dataRoot)
        let cliArgs = ProcessInfo.processInfo.arguments.dropFirst().filter { $0.hasPrefix("--") && $0 != "--" }
        if !cliArgs.isEmpty {
            self.bridge.setLaunchArgs(Array(cliArgs))
        }
        super.init()
        self.bridge.bridgeDelegate = self
        ForgeaxNativeBridge.shared.bindNativeHooks(
            ForgeaxNativeBridgeHooks(
                resolveCall: { [weak bridge] callId, ok, valueJson, errorCode, errorMessage in
                    bridge?.resolveCall(
                        callId,
                        ok: ok,
                        valueJson: valueJson,
                        errorCode: errorCode,
                        errorMessage: errorMessage
                    )
                },
                emitEvent: { [weak bridge] pluginId, event, payloadJson in
                    bridge?.emitBridgeEvent(withPlugin: pluginId, event: event, payloadJson: payloadJson)
                }
            )
        )
    }

    func forgeaxHasPlugin(_ pluginId: String) -> Bool {
        ForgeaxNativeBridge.shared.hasPlugin(pluginId)
    }

    func forgeaxInvokePlugin(
        _ pluginId: String,
        method: String,
        payloadJson: String,
        transferData: Data?,
        callId: UInt64
    ) {
        ForgeaxNativeBridge.shared.invokeFromNative(
            callId: callId,
            pluginId: pluginId,
            method: method,
            payloadJson: payloadJson,
            transferBytes: transferData
        )
    }

    func makeHooks() -> ForgeaxIosRuntimeHooks {
        ForgeaxIosRuntimeHooks(
            setDirectories: { _, _, _ in },
            setSafeAreaInsets: { [weak bridge] top, right, bottom, left in
                bridge?.setSafeAreaInsetsTop(top, right: right, bottom: bottom, left: left)
            },
            onSurfaceChanged: { [weak bridge] metalLayerPtr, width, height, scale in
                let layer = Unmanaged<CAMetalLayer>.fromOpaque(metalLayerPtr).takeUnretainedValue()
                bridge?.attach(layer, width: width, height: height, scale: scale)
            },
            onSurfaceDestroyed: { [weak bridge] in
                bridge?.detachMetalLayer()
            },
            onVsync: { [weak bridge] frameTimeNanos in
                bridge?.onVsync(withTimestampNanos: frameTimeNanos)
            },
            onVisibilityChanged: { [weak bridge] visible in
                bridge?.onVisibilityChanged(visible)
            },
            onMemoryPressure: { [weak bridge] _ in
                bridge?.onMemoryWarning()
            },
            startGameLoop: { [weak bridge] entryAssetPath, _ in
                bridge?.startGameLoop(withEntry: entryAssetPath)
            },
            shutdown: { [weak bridge] in
                bridge?.shutdown()
            }
        )
    }
}
#endif
