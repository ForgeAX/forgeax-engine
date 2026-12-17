// OS-native `forgeax.http` bridge plugin for Desktop V8Host (macOS NSURLSession / Windows WinHTTP).
// Mirrors the iOS URLSessionNetworkPlugin and Android AndroidHttpBridgePlugin wire contract:
//   plugin: "forgeax.http", method: "request"
//   payload: { url: string, method?: string, headers?: Record<string,string>, timeoutMs?: number }
//   result:  { status: number, statusText: string, headers: Record<string,string>, bodyBase64: string, url: string }
#ifndef FORGEAX_DESKTOP_HTTP_H
#define FORGEAX_DESKTOP_HTTP_H

#include "v8_host.h"

#include <functional>
#include <memory>

namespace forgeax::v8host {

void AttachDesktopHttpBridge(
    HostConfig* config,
    std::function<std::shared_ptr<V8Host::HostPostGate>()> get_post_gate);

}  // namespace forgeax::v8host

#endif  // FORGEAX_DESKTOP_HTTP_H
