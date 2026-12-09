export const RECOVERY_PHASES = [
  'quiesce',
  'acquire-adapter',
  'acquire-device',
  'rehydrate',
  'compile-graph',
  'publish',
  'cleanup',
] as const;

export type RecoveryPhase = (typeof RECOVERY_PHASES)[number];
export type RecoveryGuidance = 'retry' | 'repair-owner' | 'rebuild-renderer';
