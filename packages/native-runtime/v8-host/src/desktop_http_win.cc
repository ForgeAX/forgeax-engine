// Windows OS-native `forgeax.http` bridge plugin backed by WinHTTP (system TLS/cert store/proxy).
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <winhttp.h>

#include "desktop_http.h"

#include <cctype>
#include <mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace forgeax::v8host {

namespace {

std::wstring Utf8ToWide(const std::string& s) {
  if (s.empty()) return {};
  int needed = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
  if (needed <= 0) return {};
  std::wstring out(static_cast<size_t>(needed), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), needed);
  return out;
}

std::string WideToUtf8(const std::wstring& s) {
  if (s.empty()) return {};
  int needed =
      WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0, nullptr, nullptr);
  if (needed <= 0) return {};
  std::string out(static_cast<size_t>(needed), '\0');
  WideCharToMultiByte(
      CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), needed, nullptr, nullptr);
  return out;
}

std::string EscapeJson(const std::string& in) {
  std::string out;
  out.reserve(in.size() + 8);
  for (unsigned char c : in) {
    if (c == '\\') out += "\\\\";
    else if (c == '"') out += "\\\"";
    else if (c == '\n') out += "\\n";
    else if (c == '\r') out += "\\r";
    else if (c == '\t') out += "\\t";
    else if (c >= 0x20) out.push_back(static_cast<char>(c));
  }
  return out;
}

std::string Base64Encode(const uint8_t* data, size_t len) {
  static constexpr char kTable[] =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((len + 2) / 3) * 4);
  for (size_t i = 0; i < len; i += 3) {
    uint32_t v = static_cast<uint32_t>(data[i]) << 16;
    if (i + 1 < len) v |= static_cast<uint32_t>(data[i + 1]) << 8;
    if (i + 2 < len) v |= static_cast<uint32_t>(data[i + 2]);
    out.push_back(kTable[(v >> 18) & 0x3F]);
    out.push_back(kTable[(v >> 12) & 0x3F]);
    out.push_back(i + 1 < len ? kTable[(v >> 6) & 0x3F] : '=');
    out.push_back(i + 2 < len ? kTable[v & 0x3F] : '=');
  }
  return out;
}

// Minimal JSON string field extractor for flat request objects `{ "url": "...", "method": "..." }`.
bool ExtractJsonStringField(const std::string& json, const char* key, std::string* out) {
  std::string needle = std::string("\"") + key + "\"";
  size_t pos = json.find(needle);
  if (pos == std::string::npos) return false;
  pos = json.find(':', pos + needle.size());
  if (pos == std::string::npos) return false;
  ++pos;
  while (pos < json.size() && std::isspace(static_cast<unsigned char>(json[pos]))) ++pos;
  if (pos >= json.size() || json[pos] != '"') return false;
  ++pos;
  std::string val;
  while (pos < json.size()) {
    char c = json[pos++];
    if (c == '"') {
      *out = std::move(val);
      return true;
    }
    if (c == '\\' && pos < json.size()) {
      char esc = json[pos++];
      if (esc == '"' || esc == '\\' || esc == '/') val.push_back(esc);
      else if (esc == 'n') val.push_back('\n');
      else if (esc == 'r') val.push_back('\r');
      else if (esc == 't') val.push_back('\t');
      else val.push_back(esc);
    } else {
      val.push_back(c);
    }
  }
  return false;
}

void ResolveSafely(const std::shared_ptr<V8Host::HostPostGate>& gate,
                   uint64_t call_id,
                   BridgeCallResult result) {
  if (!gate) return;
  std::lock_guard<std::mutex> lock(gate->mu);
  if (gate->host) {
    gate->host->ResolveBridgeCall(call_id, std::move(result));
  }
}

void RunWinHttpRequest(std::shared_ptr<V8Host::HostPostGate> gate,
                       uint64_t call_id,
                       std::string payload_json,
                       std::vector<uint8_t> transfer_bytes) {
  BridgeCallResult res;
  std::string url_utf8;
  if (!ExtractJsonStringField(payload_json, "url", &url_utf8) || url_utf8.empty()) {
    res.error_code = "bridge-invalid-payload";
    res.error_message = "HTTP request requires a valid 'url' field";
    ResolveSafely(gate, call_id, std::move(res));
    return;
  }
  std::string method_utf8 = "GET";
  ExtractJsonStringField(payload_json, "method", &method_utf8);

  std::wstring url_w = Utf8ToWide(url_utf8);
  URL_COMPONENTS uc{};
  uc.dwStructSize = sizeof(uc);
  uc.dwSchemeLength = static_cast<DWORD>(-1);
  uc.dwHostNameLength = static_cast<DWORD>(-1);
  uc.dwUrlPathLength = static_cast<DWORD>(-1);
  uc.dwExtraInfoLength = static_cast<DWORD>(-1);
  if (!WinHttpCrackUrl(url_w.c_str(), static_cast<DWORD>(url_w.size()), 0, &uc)) {
    res.error_code = "bridge-invalid-payload";
    res.error_message = "Failed to parse HTTP request URL";
    ResolveSafely(gate, call_id, std::move(res));
    return;
  }

  std::wstring host_w(uc.lpszHostName, uc.dwHostNameLength);
  std::wstring path_w(uc.lpszUrlPath, uc.dwUrlPathLength);
  if (uc.dwExtraInfoLength > 0) {
    path_w.append(uc.lpszExtraInfo, uc.dwExtraInfoLength);
  }
  if (path_w.empty()) path_w = L"/";
  bool is_https = (uc.nScheme == INTERNET_SCHEME_HTTPS);

  HINTERNET h_session = WinHttpOpen(
      L"ForgeaX-Native/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME,
      WINHTTP_NO_PROXY_BYPASS, 0);
  HINTERNET h_connect = h_session ? WinHttpConnect(h_session, host_w.c_str(), uc.nPort, 0) : nullptr;
  std::wstring method_w = Utf8ToWide(method_utf8);
  HINTERNET h_request = h_connect
                            ? WinHttpOpenRequest(h_connect,
                                                 method_w.c_str(),
                                                 path_w.c_str(),
                                                 nullptr,
                                                 WINHTTP_NO_REFERER,
                                                 WINHTTP_DEFAULT_ACCEPT_TYPES,
                                                 is_https ? WINHTTP_FLAG_SECURE : 0)
                            : nullptr;
  if (!h_request) {
    if (h_connect) WinHttpCloseHandle(h_connect);
    if (h_session) WinHttpCloseHandle(h_session);
    res.error_code = "bridge-method-failed";
    res.error_message = "WinHTTP failed to open request";
    ResolveSafely(gate, call_id, std::move(res));
    return;
  }

  WinHttpSetTimeouts(h_request, 15000, 15000, 15000, 60000);
  LPVOID body_ptr = transfer_bytes.empty() ? WINHTTP_NO_REQUEST_DATA : transfer_bytes.data();
  DWORD body_len = static_cast<DWORD>(transfer_bytes.size());
  BOOL ok = WinHttpSendRequest(
                h_request, WINHTTP_NO_ADDITIONAL_HEADERS, 0, body_ptr, body_len, body_len, 0) &&
            WinHttpReceiveResponse(h_request, nullptr);
  if (!ok) {
    WinHttpCloseHandle(h_request);
    WinHttpCloseHandle(h_connect);
    WinHttpCloseHandle(h_session);
    res.error_code = "bridge-method-failed";
    res.error_message = "WinHTTP request failed";
    ResolveSafely(gate, call_id, std::move(res));
    return;
  }

  DWORD status_code = 0;
  DWORD status_size = sizeof(status_code);
  WinHttpQueryHeaders(h_request,
                      WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                      WINHTTP_HEADER_NAME_BY_INDEX,
                      &status_code,
                      &status_size,
                      WINHTTP_NO_HEADER_INDEX);

  std::string final_url = url_utf8;
  DWORD url_buf_bytes = 0;
  WinHttpQueryOption(h_request, WINHTTP_OPTION_URL, nullptr, &url_buf_bytes);
  if (url_buf_bytes > sizeof(wchar_t)) {
    std::wstring final_w(url_buf_bytes / sizeof(wchar_t), L'\0');
    if (WinHttpQueryOption(h_request, WINHTTP_OPTION_URL, final_w.data(), &url_buf_bytes)) {
      while (!final_w.empty() && final_w.back() == L'\0') final_w.pop_back();
      final_url = WideToUtf8(final_w);
    }
  }

  std::vector<uint8_t> body;
  for (;;) {
    DWORD avail = 0;
    if (!WinHttpQueryDataAvailable(h_request, &avail) || avail == 0) break;
    size_t old_size = body.size();
    body.resize(old_size + avail);
    DWORD read_bytes = 0;
    if (!WinHttpReadData(h_request, body.data() + old_size, avail, &read_bytes)) {
      body.resize(old_size);
      break;
    }
    body.resize(old_size + read_bytes);
    if (read_bytes == 0) break;
  }

  WinHttpCloseHandle(h_request);
  WinHttpCloseHandle(h_connect);
  WinHttpCloseHandle(h_session);

  res.ok = true;
  res.value_json = "{\"status\":" + std::to_string(status_code) +
                   ",\"statusText\":\"\",\"headers\":{},\"bodyBase64\":\"" +
                   Base64Encode(body.data(), body.size()) + "\",\"url\":\"" +
                   EscapeJson(final_url) + "\"}";
  ResolveSafely(gate, call_id, std::move(res));
}

}  // namespace

void AttachDesktopHttpBridge(
    HostConfig* config,
    std::function<std::shared_ptr<V8Host::HostPostGate>()> get_post_gate) {
  if (!config) return;
  config->bridge.has_plugin = [](const std::string& plugin) {
    return plugin == "forgeax.http";
  };
  config->bridge.invoke = [get_post_gate = std::move(get_post_gate)](
                              uint64_t call_id,
                              const std::string& plugin,
                              const std::string& method,
                              const std::string& payload_json,
                              std::vector<uint8_t> transfer_bytes) {
    auto gate = get_post_gate ? get_post_gate() : nullptr;
    if (plugin != "forgeax.http" || method != "request") {
      BridgeCallResult err;
      err.ok = false;
      err.error_code = "bridge-method-failed";
      err.error_message = "Unsupported desktop bridge call: " + plugin + "." + method;
      ResolveSafely(gate, call_id, std::move(err));
      return;
    }
    std::thread(&RunWinHttpRequest,
                std::move(gate),
                call_id,
                payload_json,
                std::move(transfer_bytes))
        .detach();
  };
}

}  // namespace forgeax::v8host
