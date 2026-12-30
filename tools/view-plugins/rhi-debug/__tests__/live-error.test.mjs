import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractLiveRhiError } from '../live-error.ts';

test('strips startCommand and marks busy on live-eval-running / capture-busy conflicts', () => {
  const busy = extractLiveRhiError({
    code: 'live-eval-running',
    hint: 'RHI capture is blocked until the current evaluation completes.',
    detail: {
      activeOperation: 'profile-capture',
      startCommand: 'forgeax dev start --root "/tmp/game" --rhi-capture true',
    },
  });
  assert.equal(busy.busy, true);
  assert.equal(busy.startCommand, undefined);
  assert.match(busy.hint, /CPU profile/i);
});

test('prefixes pnpm exec on startCommand when live dev is not running', () => {
  const notRunning = extractLiveRhiError({
    code: 'live-not-running',
    hint: 'Start dev with --rhi-capture true.',
    detail: {
      startCommand: 'forgeax dev start --root "/tmp/game" --rhi-capture true',
    },
  });
  assert.equal(notRunning.busy, false);
  assert.equal(
    notRunning.startCommand,
    'pnpm exec forgeax dev start --root "/tmp/game" --rhi-capture true',
  );
});

test('extracts canArmPlayRhi and playRunning for View Play unarmed and stopped states', () => {
  const unarmed = extractLiveRhiError({
    code: 'play-rhi-capture-disabled',
    hint: 'Restart Play with RHI Capture enabled.',
    detail: {
      playRunning: true,
      canArmPlayRhi: true,
      startCommand: 'forgeax dev start --root "/tmp/game" --rhi-capture true',
    },
  });
  assert.equal(unarmed.busy, false);
  assert.equal(unarmed.canArmPlayRhi, true);
  assert.equal(unarmed.playRunning, true);
  assert.equal(
    unarmed.startCommand,
    'pnpm exec forgeax dev start --root "/tmp/game" --rhi-capture true',
  );

  const stopped = extractLiveRhiError({
    code: 'live-not-running',
    hint: 'Start dev or View Play.',
    detail: { canArmPlayRhi: true },
  });
  assert.equal(stopped.canArmPlayRhi, true);
  assert.equal(stopped.playRunning, undefined);
});
