import type { BenchCase } from '../harness/types.ts';
import { ZONE_A_SCENARIOS } from './zone-a-scroll-hit.ts';
import { ZONE_B_SCENARIOS } from './zone-b-compositor-gpu.ts';
import { ZONE_C_SCENARIOS } from './zone-c-forms-input-i18n.ts';
import { ZONE_D_SCENARIOS } from './zone-d-layout-shadow-chaos.ts';
import { ZONE_E_SCENARIOS } from './zone-e-crossplatform-game.ts';

export { ZONE_A_SCENARIOS, ZONE_B_SCENARIOS, ZONE_C_SCENARIOS, ZONE_D_SCENARIOS, ZONE_E_SCENARIOS };

export const SCENARIO_CASES: readonly BenchCase[] = [
  ...ZONE_A_SCENARIOS,
  ...ZONE_B_SCENARIOS,
  ...ZONE_C_SCENARIOS,
  ...ZONE_D_SCENARIOS,
  ...ZONE_E_SCENARIOS,
];
