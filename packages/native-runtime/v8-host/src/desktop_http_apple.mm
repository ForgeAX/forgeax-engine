// macOS OS-native `forgeax.http` bridge plugin backed by NSURLSession (system TLS/trust store/proxy).
#import <Foundation/Foundation.h>

#include "desktop_http.h"

#include <mutex>
#include <string>
#include <utility>
#include <vector>

namespace forgeax::v8host {

namespace {

NSURLSession* SharedDesktopHttpSession() {
  static NSURLSession* session = nil;
  static dispatch_once_t once_token;
  dispatch_once(&once_token, ^{
    NSURLSessionConfiguration* cfg = [NSURLSessionConfiguration defaultSessionConfiguration];
    cfg.waitsForConnectivity = NO;
    cfg.timeoutIntervalForRequest = 15.0;
    cfg.timeoutIntervalForResource = 60.0;
    session = [NSURLSession sessionWithConfiguration:cfg];
  });
  return session;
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

void HandleHttpRequest(std::shared_ptr<V8Host::HostPostGate> gate,
                       uint64_t call_id,
                       const std::string& payload_json,
                       std::vector<uint8_t> transfer_bytes) {
  @autoreleasepool {
    NSData* json_data = [NSData dataWithBytes:payload_json.data() length:payload_json.size()];
    NSError* parse_error = nil;
    id parsed = [NSJSONSerialization JSONObjectWithData:json_data options:0 error:&parse_error];
    if (parse_error || ![parsed isKindOfClass:[NSDictionary class]]) {
      BridgeCallResult err;
      err.ok = false;
      err.error_code = "bridge-invalid-payload";
      err.error_message = "HTTP request payload must be a valid JSON object";
      ResolveSafely(gate, call_id, std::move(err));
      return;
    }

    NSDictionary* dict = (NSDictionary*)parsed;
    NSString* url_str = [dict[@"url"] isKindOfClass:[NSString class]] ? dict[@"url"] : nil;
    NSURL* url = url_str ? [NSURL URLWithString:url_str] : nil;
    if (!url || !url.scheme.length) {
      BridgeCallResult err;
      err.ok = false;
      err.error_code = "bridge-invalid-payload";
      err.error_message = "HTTP request requires a valid 'url' field";
      ResolveSafely(gate, call_id, std::move(err));
      return;
    }

    NSMutableURLRequest* request = [NSMutableURLRequest requestWithURL:url];
    NSString* method = [dict[@"method"] isKindOfClass:[NSString class]] ? dict[@"method"] : @"GET";
    request.HTTPMethod = method;

    NSNumber* timeout_ms = [dict[@"timeoutMs"] isKindOfClass:[NSNumber class]] ? dict[@"timeoutMs"] : nil;
    if (timeout_ms && timeout_ms.doubleValue > 0.0) {
      request.timeoutInterval = timeout_ms.doubleValue / 1000.0;
    }

    NSDictionary* headers = [dict[@"headers"] isKindOfClass:[NSDictionary class]] ? dict[@"headers"] : nil;
    if (headers) {
      for (id key in headers) {
        id val = headers[key];
        if ([key isKindOfClass:[NSString class]] && [val isKindOfClass:[NSString class]]) {
          [request setValue:(NSString*)val forHTTPHeaderField:(NSString*)key];
        }
      }
    }

    if (!transfer_bytes.empty()) {
      request.HTTPBody = [NSData dataWithBytes:transfer_bytes.data() length:transfer_bytes.size()];
    } else if ([dict[@"body"] isKindOfClass:[NSString class]]) {
      request.HTTPBody = [(NSString*)dict[@"body"] dataUsingEncoding:NSUTF8StringEncoding];
    }

    NSString* original_url = [url_str copy];
    NSURLSessionDataTask* task = [SharedDesktopHttpSession()
        dataTaskWithRequest:request
          completionHandler:^(NSData* data, NSURLResponse* response, NSError* error) {
            @autoreleasepool {
              BridgeCallResult res;
              if (error) {
                res.ok = false;
                res.error_code = "bridge-method-failed";
                res.error_message = error.localizedDescription
                                        ? error.localizedDescription.UTF8String
                                        : "HTTP request failed";
                ResolveSafely(gate, call_id, std::move(res));
                return;
              }
              if (![response isKindOfClass:[NSHTTPURLResponse class]]) {
                res.ok = false;
                res.error_code = "bridge-method-failed";
                res.error_message = "Non-HTTP response received";
                ResolveSafely(gate, call_id, std::move(res));
                return;
              }

              NSHTTPURLResponse* http = (NSHTTPURLResponse*)response;
              NSMutableDictionary* resp_headers = [NSMutableDictionary dictionary];
              [http.allHeaderFields enumerateKeysAndObjectsUsingBlock:^(id k, id v, BOOL* /*stop*/) {
                NSString* ks = [[NSString stringWithFormat:@"%@", k] lowercaseString];
                NSString* vs = [NSString stringWithFormat:@"%@", v];
                resp_headers[ks] = vs;
              }];
              NSString* body_b64 = data ? [data base64EncodedStringWithOptions:0] : @"";
              NSString* final_url = http.URL.absoluteString ?: original_url;
              NSDictionary* out_dict = @{
                @"status" : @(http.statusCode),
                @"statusText" : [NSHTTPURLResponse localizedStringForStatusCode:http.statusCode] ?: @"",
                @"headers" : resp_headers,
                @"bodyBase64" : body_b64,
                @"url" : final_url,
              };
              NSError* ser_err = nil;
              NSData* out_json = [NSJSONSerialization dataWithJSONObject:out_dict options:0 error:&ser_err];
              if (ser_err || !out_json) {
                res.ok = false;
                res.error_code = "bridge-method-failed";
                res.error_message = "Failed to serialize HTTP response JSON";
                ResolveSafely(gate, call_id, std::move(res));
                return;
              }
              res.ok = true;
              res.value_json.assign(reinterpret_cast<const char*>(out_json.bytes), out_json.length);
              ResolveSafely(gate, call_id, std::move(res));
            }
          }];
    [task resume];
  }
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
    HandleHttpRequest(std::move(gate), call_id, payload_json, std::move(transfer_bytes));
  };
}

}  // namespace forgeax::v8host
