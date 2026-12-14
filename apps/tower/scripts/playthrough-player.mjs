// Run: pnpm exec forgeax project play scripts/playthrough-player.mjs --json
// End-to-end playthrough of the Clocktower player through the sanctuary projections:
//   1. Default startup stays in Viewer mode (zero regression), then `?mode=play&dummy=on`
//      spawns the protagonist grounded at `[0, 0, 13.5]` with Practice Dummy active.
//   2. Locomotion (`KeyW`), roll (`Space` tap), and sprint (`KeyW + Space` hold).
//   3. `KeyQ` / `MMB` toggles lock-on <-> free camera on the single `torso` socket;
//      horizontal mouse movement does not switch target, while mouse wheel switches primary <-> secondary.
//   4. Melee R1 (`LMB`) and R2 (`KeyF`) attacks damaging the primary Practice Dummy.
//   5. Practice Dummy timed swing (`KeyG`) -> 2H greatsword Guard (`RMB`) -> guard impact /
//      guard-break -> Estus flask heal (`KeyR`).
//   6. `Tab` return to Viewer mode with full 8-camera preset & cutaway recovery.

const VIEWER_READ_ID = 'sanctuary.viewer';
const PLAYER_READ_ID = 'sanctuary.player';

function distXZ(a, b) {
  return Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[2] ?? 0) - (b[2] ?? 0));
}

/** @param {import('@forgeax/engine/devkit').PlayContext} play */
export default async function playthroughPlayer(play) {
  const pageErrors = [];
  const consoleErrors = [];
  play.page.on('pageerror', (err) => {
    pageErrors.push(String(err?.message ?? err));
  });
  play.page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });

  // 1. Verify clean Viewer default, then enter `?mode=play&dummy=on` and verify grounded spawn.
  const spawnState = await play.step('play-mode-spawn', async () => {
    const initialViewer = await play.waitFor(
      (s) => s?.viewId === 'master' && s?.clockwork?.resolvedEntities === 7,
      { read: VIEWER_READ_ID, timeoutMs: 20_000 },
    );
    const initialPlayer = await play.state(PLAYER_READ_ID);
    if (initialPlayer?.active !== false) {
      throw new Error(`Expected player inactive on default startup, got ${JSON.stringify(initialPlayer)}`);
    }

    // Apply `?mode=play&dummy=on` through the same URL query bridge used on page load.
    await play.page.evaluate(() => {
      window.__astralClocktower?.applyQuery('?mode=play&dummy=on');
    });

    const active = await play.waitFor(
      (s) =>
        s?.active === true &&
        s?.dummy?.enabled === true &&
        s?.grounded === true &&
        s?.hunter?.state === 'ready' && s.hunter.bones === 61 && s.hunter.meshes === 5 &&
        s.hunter.mainGripErrorM < .002 && s.hunter.supportGripErrorM < .002 &&
        Array.isArray(s?.pos) &&
        s.pos.length === 3,
      { read: PLAYER_READ_ID, timeoutMs: 45_000 },
    );

    const [x, y, z] = active.pos;
    if (Math.abs(x) > 0.35 || Math.abs(y) > 0.25 || Math.abs(z - 13.5) > 0.35) {
      throw new Error(
        `Unexpected spawn pos [${x}, ${y}, ${z}], expected grounded near [0, 0, 13.5]`,
      );
    }

    await play.screenshot('01-play-spawn');
    return {
      initialView: initialViewer.viewId,
      hunter: active.hunter,
      pos: active.pos,
      grounded: active.grounded,
      hp: active.hp,
      stamina: active.stamina,
      estusCount: active.estusCount,
      dummyEnabled: active.dummy.enabled,
    };
  });

  // 2. Locomotion (jog forward), roll (Space tap), and sprint (KeyW + Space hold).
  const locomotion = await play.step('locomotion-roll-sprint', async () => {
    const beforeMove = await play.state(PLAYER_READ_ID);
    const startZ = beforeMove.pos[2];

    // Keep real input held until the rendered game has processed the movement.
    const afterJog = await play.keyboard.hold(
      'KeyW',
      (state) => state?.pos?.[2] < startZ - 0.8,
      { read: PLAYER_READ_ID, timeoutMs: 8_000 },
    );

    // Tap Space while holding W to trigger a medium roll (consumes stamina).
    const preRollStamina = afterJog.stamina;
    await play.page.keyboard.down('KeyW');
    await play.page.keyboard.down('Space');
    await play.wait(70);
    await play.page.keyboard.up('Space');
    const rollSample = await play.waitFor(
      (s) => s?.actionState === 'roll' || s?.stamina < preRollStamina - 5,
      { read: PLAYER_READ_ID, timeoutMs: 5_000 },
    );
    await play.page.keyboard.up('KeyW');
    await play.wait(650);

    // Hold W + Space (> 250 ms) to enter sprint.
    await play.page.keyboard.down('KeyW');
    await play.page.keyboard.down('Space');
    const sprintSample = await play.waitFor(
      (s) => s?.actionState === 'sprint',
      { read: PLAYER_READ_ID, timeoutMs: 5_000 },
    );
    await play.wait(300);
    await play.page.keyboard.up('Space');
    await play.page.keyboard.up('KeyW');

    const afterSprint = await play.state(PLAYER_READ_ID);
    if (!afterSprint.grounded) {
      throw new Error(`Expected grounded after locomotion/roll/sprint, got pos=${JSON.stringify(afterSprint.pos)}`);
    }

    return {
      startZ,
      afterJogZ: afterJog.pos[2],
      rollStateSeen: rollSample.actionState,
      sprintStateSeen: sprintSample.actionState,
      afterSprintPos: afterSprint.pos,
    };
  });

  // 3. Verify Q/MMB lock-on toggle, ignored mouse flick, and mouse wheel target switching on single torso socket.
  const lockOn = await play.step('lockon-sockets-and-targets', async () => {
    const vp = play.page.viewportSize() ?? { width: 1280, height: 720 };
    const x = vp.width * 0.5;
    const y = vp.height * 0.5;
    await play.page.mouse.move(x, y);

    const lockedTo = (s, targetId) =>
      s?.lockOn?.active === true && s.lockOn.targetId === targetId && s.lockOn.socketId === 'torso';
    const primaryId = 'practice_dummy_primary';
    const secondaryId = 'practice_dummy_secondary';
    const checkPrimaryLock = async (input) => {
      await play.wait(150);
      const state = await play.state(PLAYER_READ_ID);
      if (!lockedTo(state, primaryId)) {
        throw new Error(`Expected primary torso lock after ${input}, got ${JSON.stringify(state?.lockOn)}`);
      }
    };

    await play.keyboard.press('KeyQ');
    const acquired = await play.waitFor(
      (s) => lockedTo(s, primaryId),
      { read: PLAYER_READ_ID, timeoutMs: 8_000 },
    );

    // Horizontal mouse movement must NOT switch locked target.
    await play.page.mouse.move(x + vp.width * 0.2, y);
    await checkPrimaryLock('horizontal mouse movement');

    // Mouse wheel switches to secondary dummy (`torso`).
    await play.page.mouse.move(x, y);
    await play.page.mouse.wheel(0, -120);
    const switchedTarget = await play.waitFor(
      (s) => lockedTo(s, secondaryId),
      { read: PLAYER_READ_ID, timeoutMs: 6_000 },
    );

    // Wait past 220ms cooldown, then mouse wheel switches back to primary dummy (`torso`).
    await play.wait(280);
    await play.page.mouse.wheel(0, 120);
    const returnedPrimary = await play.waitFor(
      (s) => lockedTo(s, primaryId),
      { read: PLAYER_READ_ID, timeoutMs: 6_000 },
    );

    // Let camera settle onto primary, then middle-click while locked MUST unlock back to free camera.
    await play.wait(350);
    await play.page.mouse.click(x, y, { button: 'middle' });
    await play.waitFor(
      (s) => s?.lockOn?.active === false,
      { read: PLAYER_READ_ID, timeoutMs: 6_000 },
    );

    // Middle mouse click while unlocked re-acquires primary dummy (`torso`) for melee combat.
    await play.page.mouse.click(x, y, { button: 'middle' });
    const reacquired = await play.waitFor(
      (s) => lockedTo(s, primaryId),
      { read: PLAYER_READ_ID, timeoutMs: 6_000 },
    );

    return {
      firstTarget: acquired.lockOn.targetId,
      firstSocket: acquired.lockOn.socketId,
      secondaryTarget: switchedTarget.lockOn.targetId,
      returnedTarget: returnedPrimary.lockOn.targetId,
      reacquiredTarget: reacquired.lockOn.targetId,
    };
  });

  // 4. Close into greatsword melee range and hit the primary dummy with R1 (`LMB`) and R2 (`KeyF`).
  const combat = await play.step('r1-r2-combat-hits', async () => {
    const dummyPos = [0, 0, 2.0];
    const current = await play.state(PLAYER_READ_ID);
    if (distXZ(current.pos, dummyPos) > 2.2) {
      await play.keyboard.hold(
        'KeyW',
        (s) => Array.isArray(s?.pos) && distXZ(s.pos, dummyPos) <= 2.15,
        { read: PLAYER_READ_ID, timeoutMs: 8_000 },
      );
    }

    // Let stamina recover and settle into idle before swinging.
    await play.wait(450);
    const preHit = await play.state(PLAYER_READ_ID);
    const initialDummyHp = preHit.dummy.hp;

    // R1 light attack via left mouse button press/release on canvas.
    await play.page.mouse.down({ button: 'left' });
    await play.wait(80);
    await play.page.mouse.up({ button: 'left' });

    const afterR1 = await play.waitFor(
      (s) => (s?.dummy?.hp ?? initialDummyHp) < initialDummyHp,
      { read: PLAYER_READ_ID, timeoutMs: 6_000 },
    );
    const hpAfterR1 = afterR1.dummy.hp;

    await play.screenshot('02-lockon-combat');

    // Wait for recovery before R2 heavy thrust (`KeyF`).
    await play.waitFor(
      (s) => s?.actionState === 'idle' || s?.actionState === 'walk' || s?.actionState === 'jog',
      { read: PLAYER_READ_ID, timeoutMs: 6_000 },
    );

    // R2 heavy attack (`KeyF` short hold + release).
    await play.page.keyboard.down('KeyF');
    await play.wait(220);
    await play.page.keyboard.up('KeyF');

    const afterR2 = await play.waitFor(
      (s) => (s?.dummy?.hp ?? hpAfterR1) < hpAfterR1,
      { read: PLAYER_READ_ID, timeoutMs: 6_000 },
    );

    return {
      initialDummyHp,
      hpAfterR1,
      hpAfterR2: afterR2.dummy.hp,
      meleePos: afterR2.pos,
    };
  });

  // 5. Dummy timed swing (`KeyG`) -> 2H Greatsword Guard (`RMB`) -> guard impact / Estus heal (`KeyR`).
  const guardAndEstus = await play.step('dummy-swing-guard-and-estus', async () => {
    // Ensure we are well inside the dummy's 2.55 m swing reach.
    const dummyPos = [0, 0, 2.0];
    const preGuard = await play.state(PLAYER_READ_ID);
    if (distXZ(preGuard.pos, dummyPos) > 2.0) {
      await play.keyboard.hold(
        'KeyW',
        (s) => Array.isArray(s?.pos) && distXZ(s.pos, dummyPos) <= 1.95,
        { read: PLAYER_READ_ID, timeoutMs: 6_000 },
      );
    }

    await play.waitFor(
      (s) => s?.actionState === 'idle' || s?.actionState === 'walk' || s?.actionState === 'jog',
      { read: PLAYER_READ_ID, timeoutMs: 5_000 },
    );

    const hpBeforeGuard = (await play.state(PLAYER_READ_ID)).hp;
    const estusBefore = (await play.state(PLAYER_READ_ID)).estusCount;

    // Enable primary dummy timed swings (`G`) and immediately hold 2H Greatsword Guard (`RMB`).
    await play.keyboard.press('KeyG');
    await play.waitFor((s) => s?.dummy?.attacking === true, {
      read: PLAYER_READ_ID,
      timeoutMs: 5_000,
    });

    await play.page.mouse.down({ button: 'right' });
    await play.waitFor(
      (s) =>
        s?.actionState === 'guard_hold' ||
        s?.actionState === 'guard_raise' ||
        s?.actionState === 'guard_impact' ||
        s?.actionState === 'guard_break',
      { read: PLAYER_READ_ID, timeoutMs: 4_000 },
    );

    // Wait for dummy's timed swing (0.7s telegraph + 0.18s active) to land on our 2H guard.
    // 70% physical block leaves 30% chip damage (54 dmg) and drains guard stamina.
    const afterGuardImpact = await play.waitFor(
      (s) => (s?.hp ?? hpBeforeGuard) < hpBeforeGuard,
      { read: PLAYER_READ_ID, timeoutMs: 8_000 },
    );

    const hpAfterGuard = afterGuardImpact.hp;
    const staminaAfterGuard = afterGuardImpact.stamina;

    // Release RMB and turn off dummy attacking (`G`) before drinking Estus.
    await play.page.mouse.up({ button: 'right' });
    await play.keyboard.press('KeyG');
    await play.waitFor((s) => s?.dummy?.attacking === false, {
      read: PLAYER_READ_ID,
      timeoutMs: 5_000,
    });

    await play.waitFor(
      (s) => s?.actionState === 'idle' || s?.actionState === 'walk' || s?.actionState === 'jog',
      { read: PLAYER_READ_ID, timeoutMs: 6_000 },
    );

    // Drink Estus flask (`KeyR`) and verify heal + flask count decrement.
    await play.keyboard.press('KeyR');
    const afterEstus = await play.waitFor(
      (s) => (s?.estusCount ?? estusBefore) < estusBefore && (s?.hp ?? 0) > hpAfterGuard,
      { read: PLAYER_READ_ID, timeoutMs: 8_000 },
    );

    await play.screenshot('03-guard-estus');

    return {
      hpBeforeGuard,
      hpAfterGuard,
      staminaAfterGuard,
      hpAfterEstus: afterEstus.hp,
      estusBefore,
      estusAfter: afterEstus.estusCount,
    };
  });

  // 6. Press `Tab` to return to Viewer mode and verify full 8-camera recovery.
  const viewerRecovery = await play.step('tab-viewer-recovery', async () => {
    await play.keyboard.press('Tab');
    await play.waitFor((s) => s?.active === false, {
      read: PLAYER_READ_ID,
      timeoutMs: 8_000,
    });
    const backToMaster = await play.waitFor((s) => s?.viewId === 'master', {
      read: VIEWER_READ_ID,
      timeoutMs: 8_000,
    });

    const checkedViews = [];
    for (const check of [
      { key: 'Digit2', expected: 'overhead', hideRoof: true, hideEastUpper: false },
      { key: 'Digit4', expected: 'cutaway', hideRoof: true, hideEastUpper: true },
      { key: 'Digit8', expected: 'water-reflection', hideRoof: false, hideEastUpper: false },
      { key: 'Digit1', expected: 'master', hideRoof: false, hideEastUpper: false },
    ]) {
      await play.keyboard.press(check.key);
      const v = await play.waitFor((s) => s?.viewId === check.expected, {
        read: VIEWER_READ_ID,
        timeoutMs: 8_000,
      });
      if (
        v.cutaway?.hideRoof !== check.hideRoof ||
        v.cutaway?.hideEastUpper !== check.hideEastUpper
      ) {
        throw new Error(
          `Viewer recovery cutaway mismatch on ${check.expected}: got ${JSON.stringify(v.cutaway)}`,
        );
      }
      checkedViews.push(v.viewId);
    }

    await play.screenshot('04-viewer-recovery');
    return {
      restoredView: backToMaster.viewId,
      checkedViews,
    };
  });

  if (pageErrors.length > 0 || consoleErrors.length > 0) {
    throw new Error(
      `Runtime errors detected: pageErrors=${JSON.stringify(pageErrors)} consoleErrors=${JSON.stringify(consoleErrors)}`,
    );
  }

  return {
    spawnState,
    locomotion,
    lockOn,
    combat,
    guardAndEstus,
    viewerRecovery,
    pageErrorCount: pageErrors.length,
    consoleErrorCount: consoleErrors.length,
  };
}
