// Fallback desktop HTTP bridge stub for platforms without a built-in OS HTTP stack.
#include "desktop_http.h"

namespace forgeax::v8host {

void AttachDesktopHttpBridge(
    HostConfig* /*config*/,
    std::function<std::shared_ptr<V8Host::HostPostGate>()> /*get_post_gate*/) {}

}  // namespace forgeax::v8host
