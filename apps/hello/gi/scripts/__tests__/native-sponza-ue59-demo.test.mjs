import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeSponzaKernelUi } from '../native-sponza-kernel-ui.mjs';
import {
  cycleListValue,
  initialFarField,
  initialIndirectIntensity,
  initialLightingMode,
  initialOrbMode,
  initialRenderPath,
  initialScAtlasSize,
  initialScMaxCaptures,
  SPONZA_ORB_SPECS,
  UE59_INDIRECT_STEPS,
  UE59_LIGHTING_MODES,
  UE59_ORB_MODES,
  UE59_SC_BUDGET_STEPS,
  ue59CommandForKey,
} from '../native-sponza-ue59-orbs.mjs';

test('UE 5.9.0 CLI option parsers validate closed domains and cycle deterministically', () => {
  assert.equal(initialLightingMode(), 'surface-cache');
  assert.equal(initialLightingMode('hit-lighting-for-reflections'), 'hit-lighting-for-reflections');
  assert.equal(initialLightingMode('hit-lighting'), 'hit-lighting');
  assert.throws(() => initialLightingMode('software'), /--lighting-mode/);

  assert.equal(initialRenderPath(), 'deferred');
  assert.equal(initialRenderPath('forward'), 'forward');
  assert.throws(() => initialRenderPath('raytraced'), /--render-path/);

  assert.equal(initialOrbMode(), 'off');
  assert.equal(initialOrbMode('moving'), 'moving');
  assert.equal(initialOrbMode('paused'), 'paused');
  assert.throws(() => initialOrbMode('orbit'), /--orbs/);

  assert.equal(initialScAtlasSize(), 4096);
  assert.equal(initialScAtlasSize('2048'), 2048);
  assert.equal(initialScAtlasSize('1024'), 1024);
  assert.throws(() => initialScAtlasSize('512'), /--sc-atlas/);

  assert.equal(initialScMaxCaptures(), 300);
  assert.equal(initialScMaxCaptures('16'), 16);
  assert.throws(() => initialScMaxCaptures('0'), /--sc-captures/);

  assert.equal(initialFarField(), true);
  assert.equal(initialFarField('off'), false);
  assert.throws(() => initialFarField('maybe'), /--far-field/);

  assert.equal(initialIndirectIntensity(), 1.0);
  assert.equal(initialIndirectIntensity('2.5'), 2.5);
  assert.throws(() => initialIndirectIntensity('-1'), /--indirect-intensity/);

  assert.equal(cycleListValue(UE59_LIGHTING_MODES, 'surface-cache'), 'hit-lighting-for-reflections');
  assert.equal(cycleListValue(UE59_LIGHTING_MODES, 'hit-lighting'), 'surface-cache');
  assert.equal(cycleListValue(UE59_ORB_MODES, 'off'), 'moving');
  assert.equal(cycleListValue(UE59_ORB_MODES, 'paused'), 'off');
  assert.equal(cycleListValue(UE59_INDIRECT_STEPS, 1.0), 2.0);
  assert.equal(cycleListValue(UE59_INDIRECT_STEPS, 0.5), 1.0);
  assert.equal(cycleListValue(UE59_SC_BUDGET_STEPS, 300), 16);
  assert.equal(cycleListValue(UE59_SC_BUDGET_STEPS, 16), 300);
});

test('UE 5.9.0 hotkeys and orb trajectories stay bounded and distinct', () => {
  assert.equal(ue59CommandForKey('KeyH'), 'cycle-lighting-mode');
  assert.equal(ue59CommandForKey('KeyG'), 'toggle-render-path');
  assert.equal(ue59CommandForKey('KeyO'), 'cycle-orbs');
  assert.equal(ue59CommandForKey('KeyX'), 'toggle-light-shadows');
  assert.equal(ue59CommandForKey('KeyI'), 'cycle-indirect-intensity');
  assert.equal(ue59CommandForKey('KeyB'), 'toggle-sc-budget');
  assert.equal(ue59CommandForKey('KeyK'), 'toggle-far-field');
  assert.equal(ue59CommandForKey('KeyZ'), undefined);

  assert.equal(SPONZA_ORB_SPECS.length, 3);
  for (const spec of SPONZA_ORB_SPECS) {
    const p0 = spec.posAt(0);
    const p1 = spec.posAt(Math.PI / 2);
    assert.equal(p0.length, 3);
    assert.ok(p0.every((v) => Number.isFinite(v)));
    assert.ok(p0[1] > 1.0 && p0[1] < 6.0, `${spec.name} stays inside Sponza courtyard height`);
    assert.notDeepEqual(p0, p1);
  }
});

test('Sponza kernel HUD renders UE 5.9.0 HWRT controls and reflects state changes', async () => {
  const commands = [];
  const errors = [];
  const hud = await createNativeSponzaKernelUi(
    { width: 1920, height: 1080, scaleFactor: 1 },
    (cmd, source) => commands.push({ cmd, source }),
    (err) => errors.push(err),
    false,
  );
  try {
    hud.setExpanded(true);
    const baseState = {
      mode: 'screen-probe',
      lightingMode: 'surface-cache',
      renderPath: 'deferred',
      orbMode: 'off',
      lightShadows: true,
      indirectIntensity: 1.0,
      scMaxCaptures: 300,
      farFieldEnabled: true,
      debugView: 'lit',
      rhiCaptureBusy: false,
      rhiCaptureStatus: '',
      rayQuerySupported: true,
      reflections: true,
      automaticExposure: true,
      exposureEv: 0,
      exposureState: 'auto (+0.0 EV)',
      fullscreen: false,
      autoOrbit: false,
      sunCycle: false,
      sunElevDeg: 63.8,
      sunLabel: 'Noon',
      tsrPercent: 75,
      fps: 60.0,
      maxGapMs: 16.7,
      width: 1920,
      height: 1080,
      poseText: 'Cam (0, 2, 0) -> (1, 2, 0)',
    };
    hud.update(baseState, 0);
    assert.ok(hud.paint(0), 'initial HUD paint produces RGBA overlay');

    const byId = (id) => hud.ui.document.getElementById(id);
    assert.match(byId('sp-lighting-mode').textContent, /Surface Cache/);
    assert.match(byId('sp-render-path').textContent, /Deferred/);
    assert.match(byId('sp-orbs').textContent, /OFF/);
    assert.match(byId('sp-shadows').textContent, /ON/);
    assert.match(byId('sp-indirect').textContent, /1\.0x/);
    assert.match(byId('sp-sc-budget').textContent, /300\/f/);
    assert.match(byId('sp-far-field').textContent, /ON/);

    hud.update(
      {
        ...baseState,
        lightingMode: 'hit-lighting',
        renderPath: 'forward',
        orbMode: 'moving',
        lightShadows: false,
        indirectIntensity: 2.0,
        scMaxCaptures: 16,
        farFieldEnabled: false,
      },
      1000,
    );
    assert.ok(hud.paint(1000), 'updated UE 5.9.0 state triggers repaint');
    assert.match(byId('sp-lighting-mode').textContent, /Hit Light WLG/);
    assert.equal(byId('sp-lighting-mode').getAttribute('aria-pressed'), 'true');
    assert.match(byId('sp-render-path').textContent, /Forward/);
    assert.match(byId('sp-orbs').textContent, /Moving/);
    assert.match(byId('sp-shadows').textContent, /OFF/);
    assert.match(byId('sp-indirect').textContent, /2\.0x/);
    assert.match(byId('sp-sc-budget').textContent, /16\/f/);
    assert.match(byId('sp-far-field').textContent, /OFF/);
    assert.match(byId('sponza-hud-status').textContent, /Hit Light WLG/);
    assert.match(byId('sponza-hud-status').textContent, /Forward/);
    assert.match(byId('sponza-hud-status').textContent, /Orbs moving/);
    assert.deepEqual(errors, []);
  } finally {
    hud.dispose();
  }
});
