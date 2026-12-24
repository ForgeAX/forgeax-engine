// Exercise the actual V8 bridge across move coalescing and ordering barriers.
#include "v8_host.h"

#include <cstdio>
#include <string>

namespace {

bool CheckEvents(std::string* error) {
  using Host = forgeax::v8host::V8Host;
  using Phase = Host::TouchAction;
  forgeax::v8host::HostConfig config;
  config.max_workers = 0;
  auto host = Host::Create(config, error);
  if (!host || !host->RunClassicScript(R"js(
    globalThis.events = [];
    globalThis.unsubscribe = __forgeaxHost.bridgeSubscribe(e => events.push(e));
  )js", "listen.js", error)) return false;

  host->EmitTouch(Phase::Down, 1, 2, 4, 2);
  host->EmitTouch(Phase::Down, 2, 3, 5, 2);
  host->EmitTouch(Phase::Move, 1, 4, 6, 2);
  host->EmitTouch(Phase::Move, 2, 5, 7, 2);
  host->EmitTouch(Phase::Move, 1, 7.5f, 9, 3);
  host->EmitBridgeEvent("forgeax.lifecycle", "pause", "{}");
  host->EmitTouch(Phase::Move, 1, 10, -4, 0);
  host->EmitTouch(Phase::Up, 1, 12, 9, 3);
  host->EmitTouch(Phase::Cancel, 2, 5, 7, 2);
  host->EmitBridgeEvent("other", "message", "raw");
  host->PumpOnce(false, 0);
  if (!host->RunClassicScript(R"js(
    const order = events.map(({plugin, event, payload}) => {
      if (plugin !== 'forgeax.input' || event !== 'touch') return event;
      return payload.action + payload.pointerId;
    });
    if (order.join(',') !== 'down1,down2,move1,move2,pause,move1,up1,cancel2,message')
      throw Error(JSON.stringify(events));
    const a = events[2].payload, b = events[5].payload;
    if (a.x !== 7.5 || a.y !== 9 || a.logicalX !== 2.5 || a.logicalY !== 3 ||
        b.logicalX !== 10 || b.logicalY !== -4 || events[8].payload !== 'raw')
      throw Error('Invalid numeric coordinates or generic payload');
    unsubscribe();
  )js", "check.js", error)) return false;
  host->EmitTouch(Phase::Down, 1, 1, 1, 1);
  host->PumpOnce(false, 0);
  return host->RunClassicScript("if (events.length !== 9) throw Error('stale listener')",
                                "unsubscribed.js", error);
}

}  // namespace

int main() {
  if (!forgeax::v8host::InitializeV8Process(false)) return 1;
  std::string error;
  const bool ok = CheckEvents(&error);
  if (!ok) std::fprintf(stderr, "Touch bridge: %s\\n", error.c_str());
  forgeax::v8host::ShutdownV8Process();
  return ok ? 0 : 1;
}
