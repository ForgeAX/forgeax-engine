// Use the pinned suite's scheduler and command line with one live subcase.
// The fixture releases tracked resources when the subcase finishes.
import { globalTestConfig } from "../cts/out/common/framework/test_config.js";

globalTestConfig.maxSubcasesInFlight = 1;
await import("../cts/out/common/runtime/cmdline.js");
