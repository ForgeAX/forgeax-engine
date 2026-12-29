// Regression test verifying that V8Host::PumpOnce() enforces its per-pump time budget on
// self-reposting V8 platform foreground tasks (modeling V8's IncrementalMarkingJob) so frame
// timers are never starved, while FlushV8PlatformTasks() and RunUntilIdle() drain to completion.
#include "v8_host.h"

#include <v8-platform.h>

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <memory>
#include <string>
#include <thread>

namespace {

class SelfRepostingTask final : public v8::Task {
 public:
  SelfRepostingTask(std::shared_ptr<v8::TaskRunner> runner,
                    std::atomic<int>* executed,
                    int target_total,
                    double spin_ms)
      : runner_(std::move(runner)),
        executed_(executed),
        target_total_(target_total),
        spin_ms_(spin_ms) {}

  void Run() override {
    const double start = forgeax::v8host::MonotonicNowMs();
    while (forgeax::v8host::MonotonicNowMs() - start < spin_ms_) {
    }
    const int count = executed_->fetch_add(1, std::memory_order_acq_rel) + 1;
    if (count < target_total_) {
      runner_->PostTask(std::make_unique<SelfRepostingTask>(
          runner_, executed_, target_total_, spin_ms_));
    }
  }

 private:
  std::shared_ptr<v8::TaskRunner> runner_;
  std::atomic<int>* executed_;
  int target_total_;
  double spin_ms_;
};

#define CHECK(cond, msg)                                                                   \
  do {                                                                                     \
    if (!(cond)) {                                                                         \
      std::fprintf(stderr, "[test_pump_budget] FAIL (%s:%d): %s\n", __FILE__, __LINE__,    \
                   (msg));                                                                 \
      return 1;                                                                            \
    }                                                                                      \
  } while (0)

}  // namespace

int main() {
  if (!forgeax::v8host::InitializeV8Process(/*jitless=*/false)) {
    std::fprintf(stderr, "[test_pump_budget] InitializeV8Process failed\n");
    return 1;
  }

  int exit_code = 0;
  {
    forgeax::v8host::HostConfig cfg;
    cfg.max_workers = 0;
    std::string err;
    auto host = forgeax::v8host::V8Host::Create(cfg, &err);
    if (!host) {
      std::fprintf(stderr, "[test_pump_budget] V8Host::Create failed: %s\n", err.c_str());
      return 1;
    }

    auto runner = forgeax::v8host::GetV8Platform()->GetForegroundTaskRunner(host->isolate());
    CHECK(runner != nullptr, "foreground task runner must exist");

    // 1. Schedule a due JS timer alongside 2,000 self-reposting foreground tasks (~60ms total).
    CHECK(host->RunClassicScript(
              "globalThis.__timerFired = 0; setTimeout(() => { globalThis.__timerFired += 1; }, 0);",
              "test_pump_budget.js", &err),
          "RunClassicScript should succeed");

    std::atomic<int> executed{0};
    constexpr int kBatch1Total = 2000;
    runner->PostTask(std::make_unique<SelfRepostingTask>(runner, &executed, kBatch1Total, 0.03));

    const double t0 = forgeax::v8host::MonotonicNowMs();
    host->PumpOnce(/*wait_if_idle=*/false, 0);
    const double pump_ms = forgeax::v8host::MonotonicNowMs() - t0;
    const int after_one_pump = executed.load(std::memory_order_acquire);

    std::fprintf(stderr,
                 "[test_pump_budget] single PumpOnce: %.2fms, executed=%d/%d, pending=%d\n",
                 pump_ms, after_one_pump, kBatch1Total,
                 host->HasPendingV8PlatformTasks() ? 1 : 0);

    CHECK(pump_ms < 15.0,
          "single PumpOnce must yield near 1.5ms budget instead of draining ~60ms self-reposting chain");
    CHECK(after_one_pump > 0 && after_one_pump < kBatch1Total,
          "single PumpOnce must make partial progress without draining the entire 2000-task chain");
    CHECK(host->HasPendingV8PlatformTasks(),
          "host must report pending V8 platform tasks after hitting budget");

    // Verify the due JS timer fired on that very first PumpOnce (zero starvation).
    {
      v8::Isolate::Scope iso_scope(host->isolate());
      v8::HandleScope hs(host->isolate());
      v8::Local<v8::Context> ctx = host->context();
      v8::Context::Scope cs(ctx);
      v8::Local<v8::Value> val;
      CHECK(ctx->Global()
                ->Get(ctx, v8::String::NewFromUtf8Literal(host->isolate(), "__timerFired"))
                .ToLocal(&val),
            "read __timerFired");
      CHECK(val->Int32Value(ctx).FromMaybe(0) == 1,
            "due JS timer must fire in the same PumpOnce despite 2000 pending V8 platform tasks");
    }

    // 2. Explicit FlushV8PlatformTasks() must drain all remaining tasks to completion.
    host->FlushV8PlatformTasks();
    CHECK(executed.load(std::memory_order_acquire) == kBatch1Total,
          "FlushV8PlatformTasks must drain all 2000 self-reposting tasks");
    CHECK(!host->HasPendingV8PlatformTasks(),
          "HasPendingV8PlatformTasks must be false after FlushV8PlatformTasks");

    // 3. RunUntilIdle() must also drain a multi-slice self-reposting batch completely.
    std::atomic<int> executed2{0};
    constexpr int kBatch2Total = 250;
    runner->PostTask(std::make_unique<SelfRepostingTask>(runner, &executed2, kBatch2Total, 0.03));
    host->RunUntilIdle();
    CHECK(executed2.load(std::memory_order_acquire) == kBatch2Total,
          "RunUntilIdle must drain all 250 self-reposting tasks across budgeted PumpOnce slices");
    CHECK(!host->HasPendingV8PlatformTasks(),
          "HasPendingV8PlatformTasks must be false after RunUntilIdle");

    // Before the first OS tick, a desktop host can drive animation on its own.
    CHECK(host->RunClassicScript(R"js(
      globalThis.frames = 0;
      requestAnimationFrame(function step() {
        if (++frames < 3) requestAnimationFrame(step);
      });
    )js", "pace.js", &err), "schedule animation");
    host->PumpOnce(false, 0);
    CHECK(host->RunClassicScript("if (frames !== 1) throw Error('fallback')", "check.js", &err),
          "fallback dispatches the first frame");

    host->NotifyVsync(1);
    host->PumpOnce(false, 0);
    // Withhold the next tick beyond a fallback period, as on a paused surface.
    std::this_thread::sleep_for(std::chrono::milliseconds(24));
    const double wait_start = forgeax::v8host::MonotonicNowMs();
    host->PumpOnce(true, 12);
    const double idle_ms = forgeax::v8host::MonotonicNowMs() - wait_start;
    std::fprintf(stderr, "[test_pump_budget] OS tick withheld: %.3fms\n", idle_ms);
    CHECK(idle_ms >= 8.0, "expired desktop deadline must not spin an OS-paced host");
    CHECK(host->RunClassicScript("if (frames !== 2) throw Error('extra frame')", "check.js", &err),
          "an OS-paced host must not synthesize frames");
    host->NotifyVsync(2);
    host->PumpOnce(false, 0);
    CHECK(host->RunClassicScript("if (frames !== 3) throw Error('resume')", "check.js", &err),
          "next OS tick delivers the pending callback once");

    std::fprintf(stderr, "[test_pump_budget] PASS (all assertions passed)\n");
  }

  forgeax::v8host::ShutdownV8Process();
  return exit_code;
}
