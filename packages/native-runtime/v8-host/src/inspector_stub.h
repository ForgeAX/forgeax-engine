// Optional V8 Inspector Chrome DevTools Protocol (HTTP /json + RFC 6455 WebSocket) server.
// Compiled in when FORGEAX_ENABLE_INSPECTOR=1 (Debug/Dev builds); compiled out in Release.
#ifndef FORGEAX_INSPECTOR_STUB_H
#define FORGEAX_INSPECTOR_STUB_H

#include <v8.h>

#include <cstdint>
#include <functional>
#include <memory>
#include <string>

namespace forgeax::v8host {

class V8Host;

class InspectorSession {
 public:
  using MessageSender = std::function<void(const std::string& json_message)>;

  static std::unique_ptr<InspectorSession> Create(V8Host* host,
                                                  v8::Isolate* isolate,
                                                  v8::Local<v8::Context> context,
                                                  uint16_t port,
                                                  const std::string& context_name = "ForgeAX Main");
  ~InspectorSession();

  InspectorSession(const InspectorSession&) = delete;
  InspectorSession& operator=(const InspectorSession&) = delete;

  bool is_enabled() const;
  uint16_t port() const { return port_; }
  std::string ws_url() const;

  void SetMessageSender(MessageSender sender);
  void DispatchProtocolMessage(const std::string& json_message);
  void SchedulePauseOnNextStatement(const std::string& reason);
  void ContextDestroyed(v8::Local<v8::Context> context);

 private:
  struct Impl;
  InspectorSession(uint16_t port, std::unique_ptr<Impl> impl);

  uint16_t port_ = 0;
  std::unique_ptr<Impl> impl_;
};

}  // namespace forgeax::v8host

#endif  // FORGEAX_INSPECTOR_STUB_H
