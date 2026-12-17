import { describe, expect, it } from 'vitest';

import { createGameProgress } from '../resources';
import { shouldActivatePortal, shouldWin } from '../systems/portal-activate';

describe('shouldActivatePortal (activate iff every Core collected)', () => {
  it('stays inactive while score < total', () => {
    const p = createGameProgress(3);
    p.score = 2;
    expect(shouldActivatePortal(p)).toBe(false);
  });

  it('activates exactly when score reaches total', () => {
    const p = createGameProgress(3);
    p.score = 3;
    expect(shouldActivatePortal(p)).toBe(true);
  });

  it('a zero-Core level activates the Portal immediately (total=0)', () => {
    expect(shouldActivatePortal(createGameProgress(0))).toBe(true);
  });
});

describe('shouldWin (Win iff Portal active AND player has arrived)', () => {
  it('Win when the Portal is active and the player overlaps it', () => {
    expect(shouldWin(true, true)).toBe(true);
  });

  it('no Win when the player reaches an INACTIVE Portal (boundary case)', () => {
    expect(shouldWin(false, true)).toBe(false);
  });

  it('no Win when the Portal is active but the player has not arrived', () => {
    expect(shouldWin(true, false)).toBe(false);
  });

  it('no Win when neither active nor arrived', () => {
    expect(shouldWin(false, false)).toBe(false);
  });
});
