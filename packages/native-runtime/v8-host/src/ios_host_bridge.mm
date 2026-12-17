// ForgeAX iOS 3-Thread Host Bridge implementation (Objective-C++ with ARC).
#if defined(__APPLE__)
#include <TargetConditionals.h>
#endif

#if defined(__APPLE__) && defined(TARGET_OS_IPHONE) && TARGET_OS_IPHONE

#import "ios_host_bridge.h"

#include "v8_host.h"

#include <pthread/qos.h>

#include <atomic>
#include <cstdio>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

extern "C" {
void forgeax_mobile_set_surface(void* native_handle,
                                uint32_t width,
                                uint32_t height,
                                double scale_factor);
void forgeax_mobile_set_safe_area(double top, double right, double bottom, double left);
}

@implementation ForgeaxIosHostBridge {
  std::string _assetRoot;
  std::string _dataRoot;
  std::vector<std::string> _launchArgs;
  uint32_t _maxWorkers;

  std::mutex _hostMutex;
  forgeax::v8host::V8Host* _gameHost;
  std::thread _gameThread;
  std::atomic<bool> _started;

  __weak CAMetalLayer* _metalLayer;
  uint32_t _width;
  uint32_t _height;
  double _scale;
}

- (instancetype)initWithAssetRoot:(nullable NSString *)assetRoot
                         dataRoot:(nullable NSString *)dataRoot {
  self = [super init];
  if (self) {
    _gameHost = nullptr;
    _started.store(false);
    _width = 0;
    _height = 0;
    _scale = 1.0;
    _maxWorkers = 2;

    if (assetRoot != nil) {
      _assetRoot = [assetRoot UTF8String];
    } else if (NSBundle.mainBundle.resourcePath != nil) {
      _assetRoot = [NSBundle.mainBundle.resourcePath UTF8String];
    }

    if (dataRoot != nil) {
      _dataRoot = [dataRoot UTF8String];
    } else {
      NSArray<NSString *> *paths = NSSearchPathForDirectoriesInDomains(
          NSApplicationSupportDirectory, NSUserDomainMask, YES);
      if (paths.count > 0) {
        _dataRoot = [paths.firstObject UTF8String];
      }
    }
  }
  return self;
}

- (void)dealloc {
  [self shutdown];
}

- (void)emitSurfaceStateAttached:(BOOL)attached {
  std::lock_guard<std::mutex> lock(_hostMutex);
  if (!_gameHost) return;
  CAMetalLayer *layer = _metalLayer;
  std::ostringstream oss;
  oss << "{\"attached\":" << (attached ? "true" : "false")
      << ",\"metalLayerPtr\":" << reinterpret_cast<uintptr_t>((__bridge void *)layer)
      << ",\"width\":" << _width
      << ",\"height\":" << _height
      << ",\"scale\":" << _scale << "}";
  _gameHost->EmitBridgeEvent("forgeax.surface", attached ? "changed" : "destroyed", oss.str());
}

- (void)attachMetalLayer:(CAMetalLayer *)metalLayer
                   width:(uint32_t)width
                  height:(uint32_t)height
                   scale:(double)scale {
  _metalLayer = metalLayer;
  _width = width;
  _height = height;
  _scale = scale > 0.0 ? scale : 1.0;
  forgeax_mobile_set_surface((__bridge void *)metalLayer, _width, _height, _scale);
  [self emitSurfaceStateAttached:YES];
}

- (void)detachMetalLayer {
  _metalLayer = nil;
  _width = 0;
  _height = 0;
  forgeax_mobile_set_surface(nullptr, 0, 0, 1.0);
  [self emitSurfaceStateAttached:NO];
}

- (void)setSafeAreaInsetsTop:(double)top
                       right:(double)right
                      bottom:(double)bottom
                        left:(double)left {
  forgeax_mobile_set_safe_area(top, right, bottom, left);
}

- (void)setLaunchArgs:(NSArray<NSString *> *)args {
  std::lock_guard<std::mutex> lock(_hostMutex);
  _launchArgs.clear();
  for (NSString *arg in args) {
    if (arg != nil) _launchArgs.emplace_back([arg UTF8String]);
  }
}

- (void)setMaxWorkers:(uint32_t)maxWorkers {
  std::lock_guard<std::mutex> lock(_hostMutex);
  _maxWorkers = maxWorkers;
}

- (void)startGameLoopWithEntry:(NSString *)entryAssetPath {
  [self startGameLoopWithEntry:entryAssetPath args:nil maxWorkers:-1];
}

- (void)startGameLoopWithEntry:(NSString *)entryAssetPath
                          args:(nullable NSArray<NSString *> *)args
                    maxWorkers:(int32_t)maxWorkers {
  bool expected = false;
  if (!_started.compare_exchange_strong(expected, true)) return;

  std::vector<std::string> launchArgs;
  uint32_t resolvedMaxWorkers = 2;
  {
    std::lock_guard<std::mutex> lock(_hostMutex);
    if (args != nil) {
      for (NSString *arg in args) {
        if (arg != nil) launchArgs.emplace_back([arg UTF8String]);
      }
    } else {
      launchArgs = _launchArgs;
    }
    resolvedMaxWorkers = maxWorkers >= 0 ? static_cast<uint32_t>(maxWorkers) : _maxWorkers;
  }

  std::string entry = entryAssetPath ? std::string([entryAssetPath UTF8String]) : std::string();
  __weak ForgeaxIosHostBridge *weakSelf = self;

  _gameThread = std::thread([weakSelf, entry, launchArgs = std::move(launchArgs), resolvedMaxWorkers]() {
    pthread_setname_np("ForgeaxJSGameThread");
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);

    ForgeaxIosHostBridge *strongSelf = weakSelf;
    if (!strongSelf) return;

    forgeax::v8host::HostConfig config;
    config.is_worker = false;
    // Mandatory on iOS App Store W^X environments (no RWX JIT pages).
    config.jitless = true;
    // Configurable mobile Worker Isolate cap (default 2; 0 minimizes iOS Jetsam footprint).
    config.max_workers = resolvedMaxWorkers;
    config.args = launchArgs;
    config.asset_root = strongSelf->_assetRoot;
    config.data_root = strongSelf->_dataRoot;
    config.base_dir = strongSelf->_assetRoot;

    config.bridge.has_plugin = [weakSelf](const std::string& plugin) -> bool {
      @autoreleasepool {
        ForgeaxIosHostBridge *s = weakSelf;
        id<ForgeaxIosBridgeDelegate> delegate = s.bridgeDelegate;
        if (!delegate) return false;
        NSString *nsPlugin = [NSString stringWithUTF8String:plugin.c_str()];
        return [delegate forgeaxHasPlugin:nsPlugin] ? true : false;
      }
    };

    config.bridge.invoke = [weakSelf](uint64_t call_id,
                                       const std::string& plugin,
                                       const std::string& method,
                                       const std::string& payload_json,
                                       std::vector<uint8_t> transfer_bytes) {
      @autoreleasepool {
        ForgeaxIosHostBridge *s = weakSelf;
        id<ForgeaxIosBridgeDelegate> delegate = s.bridgeDelegate;
        if (!delegate) {
          [s resolveBridgeCall:call_id
                            ok:NO
                     valueJson:nil
                     errorCode:@"bridge-plugin-unavailable"
                  errorMessage:@"iOS bridgeDelegate is not attached"];
          return;
        }
        NSString *nsPlugin = [NSString stringWithUTF8String:plugin.c_str()];
        NSString *nsMethod = [NSString stringWithUTF8String:method.c_str()];
        NSString *nsPayload = [NSString stringWithUTF8String:payload_json.c_str()];
        NSData *nsTransfer =
            transfer_bytes.empty()
                ? nil
                : [NSData dataWithBytes:transfer_bytes.data() length:transfer_bytes.size()];
        dispatch_async(dispatch_get_main_queue(), ^{
          [delegate forgeaxInvokePlugin:nsPlugin
                                 method:nsMethod
                            payloadJson:nsPayload
                           transferData:nsTransfer
                                 callId:call_id];
        });
      }
    };

    std::string err;
    auto host = forgeax::v8host::V8Host::Create(config, &err);
    if (!host) {
      std::fprintf(stderr, "[ForgeaxIosHostBridge] V8Host::Create failed: %s\n", err.c_str());
      return;
    }

    {
      std::lock_guard<std::mutex> lock(strongSelf->_hostMutex);
      strongSelf->_gameHost = host.get();
    }

    if (strongSelf->_metalLayer != nil) {
      [strongSelf emitSurfaceStateAttached:YES];
    }

    if (!host->RunModuleFile(entry, &err)) {
      std::fprintf(stderr, "[ForgeaxIosHostBridge] Entry '%s' failed: %s\n", entry.c_str(), err.c_str());
    } else {
      host->RunEventLoop();
    }

    {
      std::lock_guard<std::mutex> lock(strongSelf->_hostMutex);
      strongSelf->_gameHost = nullptr;
    }
    host.reset();
  });
}

- (void)onVsyncWithTimestampNanos:(int64_t)frameTimeNanos {
  std::lock_guard<std::mutex> lock(_hostMutex);
  if (_gameHost) {
    _gameHost->NotifyVsync(frameTimeNanos);
  }
}

- (void)onVisibilityChanged:(BOOL)visible {
  std::lock_guard<std::mutex> lock(_hostMutex);
  if (_gameHost) {
    _gameHost->EmitBridgeEvent(
        "forgeax.lifecycle", "visibility", visible ? "{\"visible\":true}" : "{\"visible\":false}");
  }
}

- (void)onMemoryWarning {
  std::lock_guard<std::mutex> lock(_hostMutex);
  if (_gameHost) {
    _gameHost->NotifyMemoryPressureCritical();
    _gameHost->EmitBridgeEvent("forgeax.lifecycle", "memoryPressure", "{\"level\":\"critical\"}");
  }
}

- (void)dispatchTouchAction:(NSString *)action
                  pointerId:(int64_t)pointerId
                          x:(double)x
                          y:(double)y {
  std::lock_guard<std::mutex> lock(_hostMutex);
  if (!_gameHost) return;
  std::ostringstream oss;
  oss << "{\"action\":\"" << (action ? [action UTF8String] : "unknown")
      << "\",\"pointerId\":" << pointerId
      << ",\"x\":" << x
      << ",\"y\":" << y << "}";
  _gameHost->EmitBridgeEvent("forgeax.input", "touch", oss.str());
}

- (void)resolveBridgeCall:(uint64_t)callId
                       ok:(BOOL)ok
                valueJson:(nullable NSString *)valueJson
                errorCode:(nullable NSString *)errorCode
             errorMessage:(nullable NSString *)errorMessage {
  forgeax::v8host::BridgeCallResult res;
  res.ok = ok ? true : false;
  if (valueJson) res.value_json = [valueJson UTF8String];
  if (errorCode) res.error_code = [errorCode UTF8String];
  if (errorMessage) res.error_message = [errorMessage UTF8String];

  std::lock_guard<std::mutex> lock(_hostMutex);
  if (_gameHost) {
    _gameHost->ResolveBridgeCall(callId, std::move(res));
  }
}

- (void)emitBridgeEventWithPlugin:(NSString *)pluginId
                            event:(NSString *)eventName
                      payloadJson:(NSString *)payloadJson {
  std::string plugin = pluginId ? [pluginId UTF8String] : "";
  std::string ev = eventName ? [eventName UTF8String] : "";
  std::string payload = payloadJson ? [payloadJson UTF8String] : "";
  std::lock_guard<std::mutex> lock(_hostMutex);
  if (_gameHost) {
    _gameHost->EmitBridgeEvent(plugin, ev, payload);
  }
}

- (void)shutdown {
  {
    std::lock_guard<std::mutex> lock(_hostMutex);
    if (_gameHost) {
      _gameHost->RequestStop();
    }
  }
  if (_gameThread.joinable()) {
    _gameThread.join();
  }
  _started.store(false);
}

@end

#endif  // defined(__APPLE__) && TARGET_OS_IPHONE
