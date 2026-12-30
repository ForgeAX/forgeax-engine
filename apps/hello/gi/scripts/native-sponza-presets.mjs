// Curated scene presets, camera viewpoints, and shadow mode helpers for `native-sponza-kernel.mjs`.

export const SHADOW_MODES = ['off', 'csm', 'vsm'];

export function recommendedUpscalerScaleForHeight(physicalHeight, physicalWidth = 0) {
  const h = Number(physicalHeight) || 0;
  const w = Number(physicalWidth) || 0;
  if (h >= 1800 || w >= 3200) return 0.5;
  if (h >= 1350 || w >= 2400) return 0.75;
  return 1.0;
}

export function initialShadowMode(shadowModeArg, legacyLightShadowsArg = 'on') {
  if (shadowModeArg !== undefined && shadowModeArg !== '') {
    if (SHADOW_MODES.includes(shadowModeArg)) return shadowModeArg;
    throw new TypeError(`--shadows must be one of: ${SHADOW_MODES.join(', ')}`);
  }
  return legacyLightShadowsArg === 'off' ? 'off' : 'csm';
}

export const SPONZA_VSM_OPTIONS = Object.freeze({
  enabled: true,
  firstLevelExtent: 48,
  maxPhysicalPages: 1024,
  maxRasterWindows: 32,
});

export const SPONZA_CAMERA_VIEWPOINTS = [
  {
    id: 'courtyard',
    label: 'Courtyard',
    pose: { origin: [-8.0, 1.85, -0.38], target: [2.0, 1.85, -0.38], up: [0, 1, 0], verticalFov: 1.05 },
  },
  {
    id: 'pool',
    label: 'Pool',
    pose: { origin: [-6.6, 2.5, -0.45], target: [-0.8, 0.3, -0.38], up: [0, 1, 0], verticalFov: 1.05 },
  },
  {
    id: 'caustics',
    label: 'Caustics',
    pose: { origin: [-1.1, 2.5, -1.55], target: [0.35, 0.12, -0.32], up: [0, 1, 0], verticalFov: 1.05 },
  },
  {
    id: 'waterline',
    label: 'Reflect',
    pose: { origin: [-5.6, 1.52, 0.25], target: [2.4, 1.35, -0.38], up: [0, 1, 0], verticalFov: 1.05 },
  },
];

export const SPONZA_SCENE_PRESETS = {
  classic: {
    id: 'classic',
    label: 'Classic',
    description: 'Unmodified Sponza · Dynamic GI & Reflections',
    water: false,
    glass: false,
    clearcoat: false,
    fog: false,
    iesLight: false,
    orbMode: 'off',
    sunPresetIdx: 0,
  },
  water: {
    id: 'water',
    label: 'Water',
    description: 'Clear Venetian Pool · Underwater Props & Seabed Caustics',
    water: true,
    glass: false,
    clearcoat: false,
    fog: false,
    iesLight: false,
    orbMode: 'off',
    sunPresetIdx: 0,
  },
  showcase: {
    id: 'showcase',
    label: 'Showcase',
    description: 'All Features · Water, Caustics, Glass, ClearCoat, 3D Fog & IES',
    water: true,
    glass: true,
    clearcoat: true,
    fog: true,
    iesLight: true,
    orbMode: 'off',
    sunPresetIdx: 0,
  },
  dynamic: {
    id: 'dynamic',
    label: 'Dynamic',
    description: 'Moving Colored Shadowed Point Lights · Real-Time Dynamic GI',
    water: false,
    glass: false,
    clearcoat: false,
    fog: false,
    iesLight: false,
    orbMode: 'moving',
    sunPresetIdx: 2,
  },
};

function matchesScenePreset(state, preset) {
  const orbsActive = (state.orbMode ?? 'off') !== 'off';
  const presetOrbsActive = preset.orbMode !== 'off';
  return (
    (state.r1Water === true) === preset.water &&
    (state.r1Glass === true) === preset.glass &&
    (state.r1Clearcoat === true) === preset.clearcoat &&
    (state.r1Fog === true) === preset.fog &&
    (state.r1IesLight === true) === preset.iesLight &&
    orbsActive === presetOrbsActive
  );
}

export function inferActiveScenePreset(state) {
  for (const preset of Object.values(SPONZA_SCENE_PRESETS)) {
    if (matchesScenePreset(state, preset)) return preset.id;
  }
  return 'custom';
}

export function cameraViewpointById(id) {
  return SPONZA_CAMERA_VIEWPOINTS.find((v) => v.id === id) ?? SPONZA_CAMERA_VIEWPOINTS[0];
}

export function nextCameraViewpoint(currentId) {
  const idx = SPONZA_CAMERA_VIEWPOINTS.findIndex((v) => v.id === currentId);
  return SPONZA_CAMERA_VIEWPOINTS[(idx + 1) % SPONZA_CAMERA_VIEWPOINTS.length];
}
