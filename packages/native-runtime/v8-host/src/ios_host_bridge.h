// ForgeAX iOS 3-Thread Host Bridge for Swift `ForgeaxGameViewController`.
// Thread 1 (OS UI Main Thread): CAMetalLayer, CADisplayLink VSync, UITouch, Swift SDK plugins.
// Thread 2 (Dedicated High-Priority JS Game Thread): V8Host (--jitless), woken by atomic VSync.
// Thread 3 (Layer 1 Rust Render Thread): wgpu Metal swapchain and command submission queue.
#ifndef FORGEAX_IOS_HOST_BRIDGE_H
#define FORGEAX_IOS_HOST_BRIDGE_H

#import <Foundation/Foundation.h>
#import <QuartzCore/CAMetalLayer.h>

NS_ASSUME_NONNULL_BEGIN

@protocol ForgeaxIosBridgeDelegate <NSObject>
- (BOOL)forgeaxHasPlugin:(NSString *)pluginId;
- (void)forgeaxInvokePlugin:(NSString *)pluginId
                     method:(NSString *)method
                payloadJson:(NSString *)payloadJson
               transferData:(nullable NSData *)transferData
                     callId:(uint64_t)callId;
@end

@interface ForgeaxIosHostBridge : NSObject

@property(nonatomic, weak, nullable) id<ForgeaxIosBridgeDelegate> bridgeDelegate;

- (instancetype)initWithAssetRoot:(nullable NSString *)assetRoot
                         dataRoot:(nullable NSString *)dataRoot;

// Called on UI Main Thread when CAMetalLayer attaches or resizes.
- (void)attachMetalLayer:(CAMetalLayer *)metalLayer
                   width:(uint32_t)width
                  height:(uint32_t)height
                   scale:(double)scale;

- (void)detachMetalLayer;

// Updates UIView.safeAreaInsets (logical CSS pixels) for Layer 1 Rust mobile window queries.
- (void)setSafeAreaInsetsTop:(double)top
                       right:(double)right
                      bottom:(double)bottom
                        left:(double)left;

// Configures CLI-style launch arguments (exposed on `globalThis.__forgeaxHost.args`) and
// Worker Isolate cap (`0` disables Web Workers to minimize iOS Jetsam footprint) before start.
- (void)setLaunchArgs:(NSArray<NSString *> *)args;
- (void)setMaxWorkers:(uint32_t)maxWorkers;

// Starts the dedicated high-priority JS Game Thread running `entryAssetPath` (always `--jitless`).
- (void)startGameLoopWithEntry:(NSString *)entryAssetPath;
- (void)startGameLoopWithEntry:(NSString *)entryAssetPath
                          args:(nullable NSArray<NSString *> *)args
                    maxWorkers:(int32_t)maxWorkers;

// Called from CADisplayLink on UI Main Thread (lock-free atomic signal to JS Game Thread).
- (void)onVsyncWithTimestampNanos:(int64_t)frameTimeNanos;

// Lifecycle & input forwarding from UI Main Thread.
- (void)onVisibilityChanged:(BOOL)visible;
- (void)onMemoryWarning;
- (void)dispatchTouchAction:(NSString *)action
                  pointerId:(int64_t)pointerId
                          x:(double)x
                          y:(double)y;

// NativeBridge resolution & OS -> JS event emission (safe to call from any thread).
- (void)resolveBridgeCall:(uint64_t)callId
                       ok:(BOOL)ok
                valueJson:(nullable NSString *)valueJson
                errorCode:(nullable NSString *)errorCode
             errorMessage:(nullable NSString *)errorMessage;

- (void)emitBridgeEventWithPlugin:(NSString *)pluginId
                            event:(NSString *)eventName
                      payloadJson:(NSString *)payloadJson;

// Cleanly stops the JS Game Thread and tears down the V8 Isolate.
- (void)shutdown;

@end

NS_ASSUME_NONNULL_END

#endif  // FORGEAX_IOS_HOST_BRIDGE_H
