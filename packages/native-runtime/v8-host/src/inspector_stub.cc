#include "inspector_stub.h"

#include "v8_host.h"

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#if defined(FORGEAX_ENABLE_INSPECTOR) && FORGEAX_ENABLE_INSPECTOR
#include <v8-inspector.h>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
using SocketFd = SOCKET;
constexpr SocketFd kInvalidSocket = INVALID_SOCKET;
inline void CloseSocket(SocketFd s) {
  if (s != INVALID_SOCKET) closesocket(s);
}
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <unistd.h>
using SocketFd = int;
constexpr SocketFd kInvalidSocket = -1;
inline void CloseSocket(SocketFd s) {
  if (s >= 0) ::close(s);
}
#endif
#endif

namespace forgeax::v8host {

#if defined(FORGEAX_ENABLE_INSPECTOR) && FORGEAX_ENABLE_INSPECTOR

namespace {

std::string StringViewToUtf8(const v8_inspector::StringView& view) {
  if (view.length() == 0) return {};
  if (view.is8Bit()) {
    return std::string(reinterpret_cast<const char*>(view.characters8()), view.length());
  }
  std::string out;
  out.reserve(view.length());
  const uint16_t* src = view.characters16();
  for (size_t i = 0; i < view.length(); ++i) {
    uint32_t cp = src[i];
    if (cp < 0x80) {
      out.push_back(static_cast<char>(cp));
    } else if (cp < 0x800) {
      out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else {
      out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
      out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
      out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    }
  }
  return out;
}

// Compact RFC 3174 SHA-1 for RFC 6455 Sec-WebSocket-Accept handshake (zero external crypto deps).
void Sha1Digest(const uint8_t* data, size_t len, uint8_t out[20]) {
  auto rol = [](uint32_t v, int bits) -> uint32_t { return (v << bits) | (v >> (32 - bits)); };
  uint32_t h0 = 0x67452301u;
  uint32_t h1 = 0xEFCDAB89u;
  uint32_t h2 = 0x98BADCFEu;
  uint32_t h3 = 0x10325476u;
  uint32_t h4 = 0xC3D2E1F0u;

  std::vector<uint8_t> msg(data, data + len);
  msg.push_back(0x80);
  while ((msg.size() % 64) != 56) msg.push_back(0x00);
  uint64_t bit_len = static_cast<uint64_t>(len) * 8ULL;
  for (int i = 7; i >= 0; --i) msg.push_back(static_cast<uint8_t>((bit_len >> (i * 8)) & 0xFF));

  for (size_t chunk = 0; chunk < msg.size(); chunk += 64) {
    uint32_t w[80];
    for (int i = 0; i < 16; ++i) {
      w[i] = (static_cast<uint32_t>(msg[chunk + i * 4]) << 24) |
             (static_cast<uint32_t>(msg[chunk + i * 4 + 1]) << 16) |
             (static_cast<uint32_t>(msg[chunk + i * 4 + 2]) << 8) |
             static_cast<uint32_t>(msg[chunk + i * 4 + 3]);
    }
    for (int i = 16; i < 80; ++i) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    uint32_t a = h0, b = h1, c = h2, d = h3, e = h4;
    for (int i = 0; i < 80; ++i) {
      uint32_t f = 0, k = 0;
      if (i < 20) {
        f = (b & c) | ((~b) & d);
        k = 0x5A827999u;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ED9EBA1u;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8F1BBCDCu;
      } else {
        f = b ^ c ^ d;
        k = 0xCA62C1D6u;
      }
      uint32_t temp = rol(a, 5) + f + e + k + w[i];
      e = d;
      d = c;
      c = rol(b, 30);
      b = a;
      a = temp;
    }
    h0 += a;
    h1 += b;
    h2 += c;
    h3 += d;
    h4 += e;
  }
  uint32_t hs[5] = {h0, h1, h2, h3, h4};
  for (int i = 0; i < 5; ++i) {
    out[i * 4] = static_cast<uint8_t>((hs[i] >> 24) & 0xFF);
    out[i * 4 + 1] = static_cast<uint8_t>((hs[i] >> 16) & 0xFF);
    out[i * 4 + 2] = static_cast<uint8_t>((hs[i] >> 8) & 0xFF);
    out[i * 4 + 3] = static_cast<uint8_t>(hs[i] & 0xFF);
  }
}

std::string Base64Encode(const uint8_t* data, size_t len) {
  static constexpr char kAlpha[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((len + 2) / 3) * 4);
  for (size_t i = 0; i < len; i += 3) {
    uint32_t n = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < len) n |= static_cast<uint32_t>(data[i + 1]) << 8;
    if (i + 2 < len) n |= static_cast<uint32_t>(data[i + 2]);
    out.push_back(kAlpha[(n >> 18) & 63]);
    out.push_back(kAlpha[(n >> 12) & 63]);
    out.push_back(i + 1 < len ? kAlpha[(n >> 6) & 63] : '=');
    out.push_back(i + 2 < len ? kAlpha[n & 63] : '=');
  }
  return out;
}

bool SendAll(SocketFd fd, const void* buf, size_t len) {
  const auto* p = static_cast<const uint8_t*>(buf);
  size_t sent = 0;
  while (sent < len) {
    auto n = ::send(fd, reinterpret_cast<const char*>(p + sent), len - sent, 0);
    if (n <= 0) return false;
    sent += static_cast<size_t>(n);
  }
  return true;
}

bool RecvExact(SocketFd fd, uint8_t* dst, size_t len, const std::atomic<bool>& stop) {
  size_t got = 0;
  while (got < len && !stop.load(std::memory_order_acquire)) {
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(fd, &rfds);
    timeval tv{0, 50000};  // 50ms timeout so shutdown is responsive.
    int ready = ::select(static_cast<int>(fd) + 1, &rfds, nullptr, nullptr, &tv);
    if (ready == 0) continue;
    if (ready < 0) return false;
    auto n = ::recv(fd, reinterpret_cast<char*>(dst + got), len - got, 0);
    if (n <= 0) return false;
    got += static_cast<size_t>(n);
  }
  return got == len;
}

bool SendWsFrame(SocketFd fd, uint8_t opcode, const std::string& payload) {
  std::vector<uint8_t> header;
  header.push_back(static_cast<uint8_t>(0x80u | (opcode & 0x0Fu)));
  size_t len = payload.size();
  if (len <= 125) {
    header.push_back(static_cast<uint8_t>(len));
  } else if (len <= 65535) {
    header.push_back(126);
    header.push_back(static_cast<uint8_t>((len >> 8) & 0xFF));
    header.push_back(static_cast<uint8_t>(len & 0xFF));
  } else {
    header.push_back(127);
    for (int i = 7; i >= 0; --i) {
      header.push_back(static_cast<uint8_t>((static_cast<uint64_t>(len) >> (i * 8)) & 0xFF));
    }
  }
  if (!SendAll(fd, header.data(), header.size())) return false;
  if (!payload.empty() && !SendAll(fd, payload.data(), payload.size())) return false;
  return true;
}

std::string FindHttpHeader(const std::string& req, const std::string& name_lower) {
  size_t pos = 0;
  while (pos < req.size()) {
    size_t eol = req.find("\r\n", pos);
    if (eol == std::string::npos) eol = req.size();
    std::string line = req.substr(pos, eol - pos);
    size_t colon = line.find(':');
    if (colon != std::string::npos) {
      std::string key = line.substr(0, colon);
      std::transform(key.begin(), key.end(), key.begin(), [](unsigned char c) {
        return static_cast<char>(std::tolower(c));
      });
      if (key == name_lower) {
        size_t vs = colon + 1;
        while (vs < line.size() && (line[vs] == ' ' || line[vs] == '\t')) ++vs;
        return line.substr(vs);
      }
    }
    if (eol == req.size()) break;
    pos = eol + 2;
  }
  return {};
}

class ForgeaxInspectorChannel final : public v8_inspector::V8Inspector::Channel {
 public:
  void SetSender(InspectorSession::MessageSender sender) {
    std::lock_guard<std::mutex> lock(mu_);
    sender_ = std::move(sender);
  }

  void SetClientSocket(SocketFd fd) {
    std::lock_guard<std::mutex> lock(mu_);
    client_fd_ = fd;
  }

  void SendMessage(const std::string& msg) {
    std::lock_guard<std::mutex> lock(mu_);
    if (sender_) sender_(msg);
    if (client_fd_ != kInvalidSocket) {
      SendWsFrame(client_fd_, 0x1, msg);
    }
  }

  void sendResponse(int /*call_id*/,
                    std::unique_ptr<v8_inspector::StringBuffer> message) override {
    if (message) SendMessage(StringViewToUtf8(message->string()));
  }

  void sendNotification(std::unique_ptr<v8_inspector::StringBuffer> message) override {
    if (message) SendMessage(StringViewToUtf8(message->string()));
  }

  void flushProtocolNotifications() override {}

 private:
  std::mutex mu_;
  InspectorSession::MessageSender sender_;
  SocketFd client_fd_ = kInvalidSocket;
};

struct PauseLoopState {
  std::mutex mu;
  std::condition_variable cv;
  bool paused = false;
  std::deque<std::string> pause_messages;
  v8_inspector::V8InspectorSession* session = nullptr;
};

class ForgeaxInspectorClient final : public v8_inspector::V8InspectorClient {
 public:
  ForgeaxInspectorClient(v8::Isolate* isolate,
                         v8::Local<v8::Context> context,
                         PauseLoopState* pause_state)
      : isolate_(isolate), context_(isolate, context), pause_state_(pause_state) {}

  v8::Local<v8::Context> ensureDefaultContextInGroup(int /*contextGroupId*/) override {
    return context_.Get(isolate_);
  }

  void runMessageLoopOnPause(int /*contextGroupId*/) override {
    if (!pause_state_) return;
    std::unique_lock<std::mutex> lock(pause_state_->mu);
    pause_state_->paused = true;
    while (pause_state_->paused) {
      pause_state_->cv.wait(lock, [&]() {
        return !pause_state_->paused || !pause_state_->pause_messages.empty();
      });
      while (!pause_state_->pause_messages.empty()) {
        std::string msg = std::move(pause_state_->pause_messages.front());
        pause_state_->pause_messages.pop_front();
        lock.unlock();
        if (pause_state_->session) {
          v8_inspector::StringView view(
              reinterpret_cast<const uint8_t*>(msg.data()), msg.size());
          pause_state_->session->dispatchProtocolMessage(view);
        }
        lock.lock();
      }
    }
  }

  void quitMessageLoopOnPause() override {
    if (!pause_state_) return;
    {
      std::lock_guard<std::mutex> lock(pause_state_->mu);
      pause_state_->paused = false;
    }
    pause_state_->cv.notify_all();
  }

 private:
  v8::Isolate* isolate_ = nullptr;
  v8::Global<v8::Context> context_;
  PauseLoopState* pause_state_ = nullptr;
};

}  // namespace

struct InspectorSession::Impl {
  static constexpr int kContextGroupId = 1;
  V8Host* host = nullptr;
  std::string context_name;
  uint16_t bound_port = 0;
  std::unique_ptr<PauseLoopState> pause_state;
  std::unique_ptr<ForgeaxInspectorClient> client;
  std::unique_ptr<ForgeaxInspectorChannel> channel;
  std::unique_ptr<v8_inspector::V8Inspector> inspector;
  std::unique_ptr<v8_inspector::V8InspectorSession> session;

  std::atomic<bool> stop_server{false};
  SocketFd listen_fd = kInvalidSocket;
  std::thread server_thread;

  void EnqueueProtocolMessage(std::string json_msg) {
    if (pause_state) {
      std::lock_guard<std::mutex> lock(pause_state->mu);
      if (pause_state->paused) {
        pause_state->pause_messages.push_back(std::move(json_msg));
        pause_state->cv.notify_one();
        return;
      }
    }
    if (host) {
      v8_inspector::V8InspectorSession* sess = session.get();
      host->PostTask([sess, msg = std::move(json_msg)](V8Host&) {
        if (!sess) return;
        v8_inspector::StringView view(
            reinterpret_cast<const uint8_t*>(msg.data()), msg.size());
        sess->dispatchProtocolMessage(view);
      });
    }
  }

  void HandleHttpOrWsClient(SocketFd client_fd) {
    // Read HTTP request header (up to 16 KiB).
    std::string req;
    req.reserve(1024);
    uint8_t ch = 0;
    while (req.size() < 16384 && req.find("\r\n\r\n") == std::string::npos) {
      if (!RecvExact(client_fd, &ch, 1, stop_server)) {
        CloseSocket(client_fd);
        return;
      }
      req.push_back(static_cast<char>(ch));
    }

    size_t sp1 = req.find(' ');
    size_t sp2 = (sp1 != std::string::npos) ? req.find(' ', sp1 + 1) : std::string::npos;
    std::string path = (sp1 != std::string::npos && sp2 != std::string::npos)
                           ? req.substr(sp1 + 1, sp2 - sp1 - 1)
                           : "/";

    std::string ws_key = FindHttpHeader(req, "sec-websocket-key");
    if (!ws_key.empty()) {
      // RFC 6455 WebSocket upgrade handshake.
      std::string accept_src = ws_key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
      uint8_t sha[20];
      Sha1Digest(reinterpret_cast<const uint8_t*>(accept_src.data()), accept_src.size(), sha);
      std::string accept = Base64Encode(sha, 20);
      std::string resp =
          "HTTP/1.1 101 Switching Protocols\r\n"
          "Upgrade: websocket\r\n"
          "Connection: Upgrade\r\n"
          "Sec-WebSocket-Accept: " +
          accept + "\r\n\r\n";
      if (!SendAll(client_fd, resp.data(), resp.size())) {
        CloseSocket(client_fd);
        return;
      }

      channel->SetClientSocket(client_fd);
      std::string fragmented;
      while (!stop_server.load(std::memory_order_acquire)) {
        uint8_t hdr[2];
        if (!RecvExact(client_fd, hdr, 2, stop_server)) break;
        bool fin = (hdr[0] & 0x80u) != 0;
        uint8_t opcode = hdr[0] & 0x0Fu;
        bool masked = (hdr[1] & 0x80u) != 0;
        uint64_t payload_len = hdr[1] & 0x7Fu;
        if (payload_len == 126) {
          uint8_t ext[2];
          if (!RecvExact(client_fd, ext, 2, stop_server)) break;
          payload_len = (static_cast<uint64_t>(ext[0]) << 8) | ext[1];
        } else if (payload_len == 127) {
          uint8_t ext[8];
          if (!RecvExact(client_fd, ext, 8, stop_server)) break;
          payload_len = 0;
          for (int i = 0; i < 8; ++i) payload_len = (payload_len << 8) | ext[i];
        }
        uint8_t mask[4] = {0, 0, 0, 0};
        if (masked && !RecvExact(client_fd, mask, 4, stop_server)) break;
        if (payload_len > 16 * 1024 * 1024) break;

        std::string payload(static_cast<size_t>(payload_len), '\0');
        if (payload_len > 0 &&
            !RecvExact(client_fd, reinterpret_cast<uint8_t*>(&payload[0]), payload.size(), stop_server)) {
          break;
        }
        if (masked) {
          for (size_t i = 0; i < payload.size(); ++i) {
            payload[i] = static_cast<char>(static_cast<uint8_t>(payload[i]) ^ mask[i & 3]);
          }
        }
        if (opcode == 0x8) {
          // Close frame.
          SendWsFrame(client_fd, 0x8, "");
          break;
        } else if (opcode == 0x9) {
          // Ping -> Pong.
          SendWsFrame(client_fd, 0xA, payload);
        } else if (opcode == 0x1 || opcode == 0x0) {
          fragmented.append(payload);
          if (fin) {
            EnqueueProtocolMessage(std::move(fragmented));
            fragmented.clear();
          }
        }
      }
      channel->SetClientSocket(kInvalidSocket);
      CloseSocket(client_fd);
      return;
    }

    // Standard DevTools HTTP discovery endpoints (/json, /json/list, /json/version).
    std::string body;
    std::string ws_url = "ws://127.0.0.1:" + std::to_string(bound_port) + "/forgeax";
    if (path == "/json/version") {
      body = std::string("{\"Browser\":\"ForgeAX V8 Host/") + v8::V8::GetVersion() +
             "\",\"Protocol-Version\":\"1.3\",\"V8-Version\":\"" + v8::V8::GetVersion() + "\"}";
    } else {
      body = "[{\"description\":\"ForgeAX V8 Host\",\"devtoolsFrontendUrl\":\"devtools://devtools/bundled/js_app.html?experiments=true&v8only=true&ws=127.0.0.1:" +
             std::to_string(bound_port) +
             "/forgeax\",\"id\":\"forgeax-main\",\"title\":\"" + context_name +
             "\",\"type\":\"node\",\"url\":\"file://forgeax\",\"webSocketDebuggerUrl\":\"" +
             ws_url + "\"}]";
    }
    std::string http_resp =
        "HTTP/1.1 200 OK\r\n"
        "Content-Type: application/json; charset=UTF-8\r\n"
        "Cache-Control: no-cache\r\n"
        "Content-Length: " +
        std::to_string(body.size()) +
        "\r\nConnection: close\r\n\r\n" + body;
    SendAll(client_fd, http_resp.data(), http_resp.size());
    CloseSocket(client_fd);
  }

  void ServerLoop() {
    while (!stop_server.load(std::memory_order_acquire)) {
      fd_set rfds;
      FD_ZERO(&rfds);
      FD_SET(listen_fd, &rfds);
      timeval tv{0, 50000};
      int ready = ::select(static_cast<int>(listen_fd) + 1, &rfds, nullptr, nullptr, &tv);
      if (ready <= 0) continue;
      sockaddr_in peer{};
      socklen_t peer_len = sizeof(peer);
      SocketFd client = ::accept(listen_fd, reinterpret_cast<sockaddr*>(&peer), &peer_len);
      if (client == kInvalidSocket) continue;
      HandleHttpOrWsClient(client);
    }
  }

  bool StartTcpServer(uint16_t requested_port) {
    SocketFd fd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (fd == kInvalidSocket) return false;
    int yes = 1;
    ::setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&yes), sizeof(yes));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(requested_port);
    if (::bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
      CloseSocket(fd);
      return false;
    }
    if (::listen(fd, 4) != 0) {
      CloseSocket(fd);
      return false;
    }
    sockaddr_in actual{};
    socklen_t actual_len = sizeof(actual);
    if (::getsockname(fd, reinterpret_cast<sockaddr*>(&actual), &actual_len) == 0) {
      bound_port = ntohs(actual.sin_port);
    } else {
      bound_port = requested_port;
    }
    listen_fd = fd;
    server_thread = std::thread(&Impl::ServerLoop, this);
    return true;
  }

  ~Impl() {
    stop_server.store(true, std::memory_order_release);
    if (pause_state) {
      {
        std::lock_guard<std::mutex> lock(pause_state->mu);
        pause_state->paused = false;
      }
      pause_state->cv.notify_all();
    }
    if (listen_fd != kInvalidSocket) {
      CloseSocket(listen_fd);
      listen_fd = kInvalidSocket;
    }
    if (server_thread.joinable()) {
      server_thread.join();
    }
  }
};

std::unique_ptr<InspectorSession> InspectorSession::Create(V8Host* host,
                                                           v8::Isolate* isolate,
                                                           v8::Local<v8::Context> context,
                                                           uint16_t port,
                                                           const std::string& context_name) {
  auto impl = std::make_unique<Impl>();
  impl->host = host;
  impl->context_name = context_name;
  impl->pause_state = std::make_unique<PauseLoopState>();
  impl->client = std::make_unique<ForgeaxInspectorClient>(isolate, context, impl->pause_state.get());
  impl->channel = std::make_unique<ForgeaxInspectorChannel>();
  impl->inspector = v8_inspector::V8Inspector::create(isolate, impl->client.get());
  impl->session = impl->inspector->connect(
      Impl::kContextGroupId,
      impl->channel.get(),
      v8_inspector::StringView(),
      v8_inspector::V8Inspector::kFullyTrusted);
  impl->pause_state->session = impl->session.get();

  v8_inspector::StringView name_view(
      reinterpret_cast<const uint8_t*>(context_name.data()), context_name.size());
  impl->inspector->contextCreated(
      v8_inspector::V8ContextInfo(context, Impl::kContextGroupId, name_view));

  uint16_t effective_port = port;
  if (impl->StartTcpServer(port)) {
    effective_port = impl->bound_port;
    std::fprintf(stderr,
                 "[forgeax-v8-host] Debugger listening on ws://127.0.0.1:%u/forgeax (context=\"%s\")\n",
                 static_cast<unsigned>(effective_port),
                 context_name.c_str());
  } else {
    std::fprintf(stderr,
                 "[forgeax-v8-host] V8 Inspector in-process ready (TCP bind on port %u unavailable)\n",
                 static_cast<unsigned>(port));
  }

  return std::unique_ptr<InspectorSession>(new InspectorSession(effective_port, std::move(impl)));
}

InspectorSession::InspectorSession(uint16_t port, std::unique_ptr<Impl> impl)
    : port_(port), impl_(std::move(impl)) {}

InspectorSession::~InspectorSession() = default;

bool InspectorSession::is_enabled() const {
  return impl_ != nullptr && impl_->session != nullptr;
}

std::string InspectorSession::ws_url() const {
  if (!is_enabled() || port_ == 0) return {};
  return "ws://127.0.0.1:" + std::to_string(port_) + "/forgeax";
}

void InspectorSession::SetMessageSender(MessageSender sender) {
  if (impl_ && impl_->channel) {
    impl_->channel->SetSender(std::move(sender));
  }
}

void InspectorSession::DispatchProtocolMessage(const std::string& json_message) {
  if (!impl_ || !impl_->session) return;
  v8_inspector::StringView view(
      reinterpret_cast<const uint8_t*>(json_message.data()), json_message.size());
  impl_->session->dispatchProtocolMessage(view);
}

void InspectorSession::SchedulePauseOnNextStatement(const std::string& reason) {
  if (!impl_ || !impl_->session) return;
  v8_inspector::StringView reason_view(
      reinterpret_cast<const uint8_t*>(reason.data()), reason.size());
  impl_->session->schedulePauseOnNextStatement(reason_view, v8_inspector::StringView());
}

void InspectorSession::ContextDestroyed(v8::Local<v8::Context> context) {
  if (impl_ && impl_->inspector) {
    impl_->inspector->contextDestroyed(context);
  }
}

#else

struct InspectorSession::Impl {};

std::unique_ptr<InspectorSession> InspectorSession::Create(V8Host* /*host*/,
                                                           v8::Isolate* /*isolate*/,
                                                           v8::Local<v8::Context> /*context*/,
                                                           uint16_t port,
                                                           const std::string& /*context_name*/) {
  std::fprintf(stderr,
               "[forgeax-v8-host] V8 Inspector disabled in this build (port=%u ignored; rebuild with -DFORGEAX_ENABLE_INSPECTOR=ON)\n",
               static_cast<unsigned>(port));
  return std::unique_ptr<InspectorSession>(new InspectorSession(port, nullptr));
}

InspectorSession::InspectorSession(uint16_t port, std::unique_ptr<Impl> impl)
    : port_(port), impl_(std::move(impl)) {}

InspectorSession::~InspectorSession() = default;

bool InspectorSession::is_enabled() const {
  return false;
}

std::string InspectorSession::ws_url() const {
  return {};
}

void InspectorSession::SetMessageSender(MessageSender /*sender*/) {}
void InspectorSession::DispatchProtocolMessage(const std::string& /*json_message*/) {}
void InspectorSession::SchedulePauseOnNextStatement(const std::string& /*reason*/) {}
void InspectorSession::ContextDestroyed(v8::Local<v8::Context> /*context*/) {}

#endif

}  // namespace forgeax::v8host
