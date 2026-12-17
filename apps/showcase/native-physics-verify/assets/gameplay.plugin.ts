import type { Plugin } from '@forgeax/engine-plugin';
import { createDefaultVerification3DSession } from '../src/backend/backend-adapter.ts';
import { getVerificationCase } from '../src/cases/index.ts';
import type { VerificationCaseId } from '../src/types.ts';

export const gameplay: Plugin = {
  name: 'game-native-physics-verify',
  inject: ['world', 'renderer'],
  async apply(ctx) {
    const query =
      typeof window === 'undefined' ? undefined : new URLSearchParams(window.location.search);
    const requested = (query?.get('case') ?? 'V1').toUpperCase() as VerificationCaseId;
    const caseId: VerificationCaseId = ['V1', 'V2', 'V3', 'V4', 'V5', 'V6'].includes(requested)
      ? requested
      : 'V1';
    const session = await createDefaultVerification3DSession();
    const active = await getVerificationCase(caseId).create(session);
    let tick = 0;
    const timer = setInterval(() => {
      if (tick < active.totalFrames) {
        active.stepFrame(tick++);
      }
    }, 16);

    ctx.effect(function* () {
      yield () => {
        clearInterval(timer);
        active.dispose();
        session.dispose();
      };
    }, 'game-native-physics-verify/cleanup');
  },
};

export default gameplay;
