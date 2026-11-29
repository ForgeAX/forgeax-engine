import { it } from 'vitest';
import { runChannelDawnCase } from './lighting-channels-dawn.fixture';

// Dawn verifies published receivers on both profiles. The physical receiver
// also owns fresh-device replay and channel predicate falsification.
it.each([
  'sections',
  'instances',
  'transparent',
  'physical',
] as const)('matches published %s lighting channels on Dawn', {
  timeout: 300_000,
}, async (receiver) => {
  await runChannelDawnCase('publication', receiver, 'both');
});
