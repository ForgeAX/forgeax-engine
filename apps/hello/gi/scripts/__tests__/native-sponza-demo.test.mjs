import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeCachedCookRecord,
  encodeCachedCookRecord,
} from '../native-sponza-cook-cache.mjs';
import { createNativeSponzaKernelUi } from '../native-sponza-kernel-ui.mjs';
import {
  cameraViewpointById,
  inferActiveScenePreset,
  initialShadowMode,
  nextCameraViewpoint,
  recommendedUpscalerScaleForHeight,
  SPONZA_CAMERA_VIEWPOINTS,
  SPONZA_SCENE_PRESETS,
} from '../native-sponza-presets.mjs';
import {
  initialOnOff,
  ROUND1_SWITCH_KEYS,
  round1CommandForKey,
} from '../native-sponza-round1.mjs';
import {
  cycleListValue,
  GI_INDIRECT_STEPS,
  GI_LIGHTING_MODES,
  GI_ORB_MODES,
  GI_SC_BUDGET_STEPS,
  giCommandForKey,
  initialFarField,
  initialIndirectIntensity,
  initialLightingMode,
  initialOrbMode,
  initialRenderPath,
  initialScAtlasSize,
  initialScMaxCaptures,
  SPONZA_ORB_SPECS,
} from '../native-sponza-orbs.mjs';

test('Dynamic GI CLI option parsers validate closed domains and cycle deterministically', () => {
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

  assert.equal(initialShadowMode(undefined, 'on'), 'csm');
  assert.equal(initialShadowMode(undefined, 'off'), 'off');
  assert.equal(initialShadowMode('vsm', 'on'), 'vsm');
  assert.equal(initialShadowMode('csm', 'off'), 'csm');
  assert.throws(() => initialShadowMode('rt-only', 'on'), /--shadows/);

  assert.equal(cycleListValue(GI_LIGHTING_MODES, 'surface-cache'), 'hit-lighting-for-reflections');
  assert.equal(cycleListValue(GI_LIGHTING_MODES, 'hit-lighting'), 'surface-cache');
  assert.equal(cycleListValue(GI_ORB_MODES, 'off'), 'moving');
  assert.equal(cycleListValue(GI_ORB_MODES, 'paused'), 'off');
  assert.equal(cycleListValue(GI_INDIRECT_STEPS, 1.0), 2.0);
  assert.equal(cycleListValue(GI_INDIRECT_STEPS, 0.5), 1.0);
  assert.equal(cycleListValue(GI_SC_BUDGET_STEPS, 300), 16);
  assert.equal(cycleListValue(GI_SC_BUDGET_STEPS, 16), 300);
});

test('Scene presets and camera viewpoints resolve deterministically', () => {
  assert.deepEqual(Object.keys(SPONZA_SCENE_PRESETS), ['classic', 'water', 'showcase', 'dynamic']);
  assert.equal(SPONZA_CAMERA_VIEWPOINTS.length, 4);
  assert.equal(cameraViewpointById('pool').id, 'pool');
  assert.equal(cameraViewpointById('unknown').id, 'courtyard');
  assert.equal(nextCameraViewpoint('courtyard').id, 'pool');
  assert.equal(nextCameraViewpoint('waterline').id, 'courtyard');

  assert.equal(inferActiveScenePreset({}), 'classic');
  assert.equal(inferActiveScenePreset({ r1Water: true }), 'water');
  assert.equal(
    inferActiveScenePreset({
      r1Water: true,
      r1Glass: true,
      r1Clearcoat: true,
      r1Fog: true,
      r1IesLight: true,
    }),
    'showcase',
  );
  assert.equal(inferActiveScenePreset({ orbMode: 'moving' }), 'dynamic');
  assert.equal(inferActiveScenePreset({ r1Water: true, r1Glass: true }), 'custom');

  assert.equal(recommendedUpscalerScaleForHeight(2160), 0.5);
  assert.equal(recommendedUpscalerScaleForHeight(2019, 3840), 0.5);
  assert.equal(recommendedUpscalerScaleForHeight(1440), 0.75);
  assert.equal(recommendedUpscalerScaleForHeight(1080), 1.0);

  const sample = {
    payload: { cooked: { programs: [{ artifact: { bytes: new Uint8Array([1, 2, 3, 255]) } }] } },
    refs: [{ guid: 'g1' }],
    artifacts: { a0: new Uint8Array([9, 8, 7]) },
  };
  const decoded = decodeCachedCookRecord(encodeCachedCookRecord(sample));
  assert.ok(decoded.payload.cooked.programs[0].artifact.bytes instanceof Uint8Array);
  assert.deepEqual([...decoded.payload.cooked.programs[0].artifact.bytes], [1, 2, 3, 255]);
  assert.ok(decoded.artifacts.a0 instanceof Uint8Array);
  assert.deepEqual([...decoded.artifacts.a0], [9, 8, 7]);
});

test('Dynamic GI hotkeys and orb trajectories stay bounded and distinct', () => {
  assert.equal(giCommandForKey('KeyH'), 'cycle-lighting-mode');
  assert.equal(giCommandForKey('KeyG'), 'toggle-render-path');
  assert.equal(giCommandForKey('KeyO'), 'cycle-orbs');
  assert.equal(giCommandForKey('KeyX'), 'toggle-light-shadows');
  assert.equal(giCommandForKey('KeyI'), 'cycle-indirect-intensity');
  assert.equal(giCommandForKey('KeyB'), 'toggle-sc-budget');
  assert.equal(giCommandForKey('KeyK'), 'toggle-far-field');
  assert.equal(giCommandForKey('KeyZ'), undefined);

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

test('Sponza tabbed HUD renders presets, tabs, VSM/CSM shadows, and state updates cleanly', async () => {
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
      shadowMode: 'csm',
      lightShadows: true,
      indirectIntensity: 1.0,
      scMaxCaptures: 300,
      farFieldEnabled: true,
      r1Water: false,
      r1Glass: false,
      r1Clearcoat: false,
      r1Fog: false,
      r1IesLight: false,
      cameraViewId: 'courtyard',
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
      upscalePercent: 75,
      fps: 60.0,
      maxGapMs: 16.7,
      width: 1920,
      height: 1080,
      poseText: 'Cam (0, 2, 0) -> (1, 2, 0)',
    };
    hud.update(baseState, 0);
    assert.ok(hud.paint(0), 'initial HUD paint produces RGBA overlay');

    const byId = (id) => hud.ui.document.getElementById(id);
    assert.equal(hud.getActiveTab(), 'scene');
    assert.equal(byId('sp-preset-classic').getAttribute('aria-pressed'), 'true');
    assert.equal(byId('sp-lm-sc').getAttribute('aria-pressed'), 'true');
    assert.equal(byId('sp-path-deferred').getAttribute('aria-pressed'), 'true');
    assert.equal(byId('sp-shadow-csm').getAttribute('aria-pressed'), 'true');
    assert.equal(byId('sp-upscale-75').getAttribute('aria-pressed'), 'true');
    assert.match(byId('sp-orbs').textContent, /OFF/);
    assert.match(byId('sp-indirect').textContent, /1\.0x/);
    assert.match(byId('sp-sc-budget').textContent, /300\/f/);
    assert.match(byId('sp-far-field').textContent, /ON/);

    hud.setActiveTab('quality');
    assert.equal(hud.getActiveTab(), 'quality');
    assert.equal(byId('sp-pane-quality').getAttribute('data-active'), 'true');
    assert.equal(byId('sp-pane-scene').getAttribute('data-active'), 'false');

    hud.update(
      {
        ...baseState,
        lightingMode: 'hit-lighting',
        renderPath: 'forward',
        shadowMode: 'vsm',
        orbMode: 'moving',
        indirectIntensity: 2.0,
        scMaxCaptures: 16,
        farFieldEnabled: false,
        cameraViewId: 'caustics',
        upscalePercent: 50,
      },
      1000,
    );
    assert.ok(hud.paint(1000), 'updated Dynamic GI state triggers repaint');
    assert.equal(byId('sp-preset-dynamic').getAttribute('aria-pressed'), 'true');
    assert.equal(byId('sp-lm-full').getAttribute('aria-pressed'), 'true');
    assert.equal(byId('sp-path-forward').getAttribute('aria-pressed'), 'true');
    assert.equal(byId('sp-shadow-vsm').getAttribute('aria-pressed'), 'true');
    assert.equal(byId('sp-upscale-50').getAttribute('aria-pressed'), 'true');
    assert.match(byId('sp-cam-cycle').textContent, /Caustics/);
    assert.match(byId('sp-orbs').textContent, /Moving/);
    assert.match(byId('sp-indirect').textContent, /2\.0x/);
    assert.match(byId('sp-sc-budget').textContent, /16\/f/);
    assert.match(byId('sp-far-field').textContent, /OFF/);
    assert.match(byId('sponza-hud-status').textContent, /Forward/);
    assert.match(byId('sponza-hud-status').textContent, /VSM/);
    assert.match(byId('sponza-hud-status').textContent, /Upscale 50%/);
    assert.deepEqual(errors, []);
  } finally {
    hud.dispose();
  }
});

test('Round-1 CLI toggles, hotkeys, and HUD buttons work cleanly with default OFF', async () => {
  assert.deepEqual(ROUND1_SWITCH_KEYS, ['water', 'glass', 'clearcoat', 'fog', 'iesLight']);
  assert.equal(initialOnOff('water'), false);
  assert.equal(initialOnOff('water', 'on'), true);
  assert.equal(initialOnOff('water', 'off'), false);
  assert.throws(() => initialOnOff('water', 'maybe'), /--water/);
  assert.equal(round1CommandForKey('Digit4'), 'toggle-r1-all');
  assert.equal(round1CommandForKey('Digit5'), 'toggle-r1-water');
  assert.equal(round1CommandForKey('Digit6'), 'toggle-r1-glass');
  assert.equal(round1CommandForKey('Digit7'), 'toggle-r1-clearcoat');
  assert.equal(round1CommandForKey('Digit8'), 'toggle-r1-fog');
  assert.equal(round1CommandForKey('Digit9'), 'toggle-r1-ies-light');
  assert.equal(round1CommandForKey('Digit1'), undefined);
});
