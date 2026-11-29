import type { App } from '@forgeax/engine-app';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { createSphereGeometry } from '@forgeax/engine-geometry';
import { halfFloat } from '@forgeax/engine-math';
import {
  Camera,
  DirectionalLight,
  MeshFilter,
  MeshRenderer,
  PointLight,
  perspective,
  Skylight,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { prepareEyeStudy } from './eye-study';
import { prepareGlassCabinet } from './glass-cabinet';
import { prepareHairStudio } from './hair-studio';
import { prepareScannedHead } from './head-study';
import { studioSpecimen } from './studio-specimens';
import { specimenParts } from './subsurface-specimens';
import { studioMaterialGuid } from './surface-standard-evidence-identity';
import { prepareWavyStudy } from './wavy-study';

const samples = [
  'eye-study',
  'eye-study-base',
  'eye-study-zero',
  'hair-study',
  'hair-study-base',
  'hair-study-no-backlit',
  'hair',
  'hair-base',
  'hair-no-backlit',
  'hair-blond',
  'hair-blond-base',
  'head-off',
  'head-preintegrated',
  'head-zero',
  'head-profile',
  'glass-thin',
  'glass-alpha',
  'glass-volume',
  'glass-open',
  'wax',
  'wax-base',
  'jade',
  'jade-base',
  'unlit',
  'default-lit',
  'clear-coat',
  'clear-coat-zero',
  'striped-coat',
  'leaf-base',
  'two-sided-foliage',
  'cloth-base',
  'cloth-zero',
  'cloth-black',
  'physical-sheen',
  'physical-sheen-black',
  'cloth-half',
  'cloth',
] as const;

/** Lat-long studio panorama. A wide card and a narrow card give the coat a recognizable reflection. */
function studioPanorama() {
  const width = 512;
  const height = 256;
  const texels = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const phase = (((x + 0.5) * 2) / width) % 1;
      const v = (y + 0.5) / height;
      const cards =
        v > 0.25 &&
        v < 0.57 &&
        ((phase > 0.16 && phase < 0.245) || (phase > 0.27 && phase < 0.288));
      const strip = phase > 0.46 && phase < 0.83 && v > 0.23 && v < 0.285;
      const fill = phase > 0.68 && phase < 0.81 && v > 0.42 && v < 0.64;
      const level = halfFloat.f32ToF16(cards ? 20 : strip ? 12 : fill ? 5 : 0.0625);
      texels.set([level, level, level, 0x3c00], (y * width + x) * 4);
    }
  }
  return {
    kind: 'equirect',
    width,
    height,
    format: 'rgba16float',
    colorSpace: 'linear',
    data: new Uint8Array(texels.buffer),
  } as const;
}

const specimenControls: Readonly<Record<string, string>> = {
  'eye-study': 'eye-study-base',
  'eye-study-base': 'eye-study',
  'eye-study-zero': 'eye-study',
  'hair-study': 'hair-study-base',
  'hair-study-base': 'hair-study',
  'hair-study-no-backlit': 'hair-study',
  hair: 'hair-base',
  'hair-base': 'hair',
  'hair-no-backlit': 'hair',
  'hair-blond': 'hair-blond-base',
  'hair-blond-base': 'hair-blond',
  'head-off': 'head-profile',
  'head-profile': 'head-off',
  wax: 'wax-base',
  'wax-base': 'wax',
  jade: 'jade-base',
  'jade-base': 'jade',
  'leaf-base': 'two-sided-foliage',
  'two-sided-foliage': 'leaf-base',
  'cloth-base': 'cloth',
  cloth: 'cloth-base',
  'cloth-zero': 'cloth-base',
  'cloth-black': 'cloth-base',
  'physical-sheen': 'cloth-base',
  'physical-sheen-black': 'cloth-base',
  'cloth-half': 'cloth-base',
};

export async function showShadingModelStudio(
  app: App,
  assets: AssetRegistry,
  sample: string,
  lighting: string,
  reverse: boolean,
) {
  if (sample.startsWith('head-')) {
    try {
      const head = await prepareScannedHead(app, assets, sample, lighting);
      const benchmark = new URLSearchParams(location.search).has('benchmark');
      await presentStudio(app, 'automatic', head.advance, benchmark ? 120 : 60, benchmark);
      mountHeadControls(sample, async (name) => {
        await head.select(name);
        await presentStudio(app, 'automatic', head.advance, benchmark ? 120 : 6, benchmark);
      });
    } catch (cause) {
      document.body.dataset.scanError =
        cause instanceof Error ? cause.message : JSON.stringify(cause);
      const alert = document.createElement('p');
      alert.id = 'scan-error';
      alert.setAttribute('role', 'alert');
      alert.textContent = document.body.dataset.scanError;
      document.body.append(alert);
      throw cause;
    }
    return;
  }
  if (!samples.some((candidate) => candidate === sample))
    throw new Error(`Unknown shading model studio sample: ${sample}`);
  if (sample.startsWith('eye-study')) {
    const eyeLight = lighting === 'grazing' || lighting === 'front' ? lighting : 'side';
    const changeEye = await prepareEyeStudy(app, assets, sample, eyeLight);
    const benchmark = new URLSearchParams(location.search).has('benchmark');
    await presentStudio(app, 'direct', undefined, benchmark ? 120 : 60, benchmark);
    mountStudioControls(sample, eyeLight, false, false, false, async (name) => {
      await changeEye(name);
      await presentStudio(app, 'direct', undefined, 3);
    });
    return;
  }
  if (sample.startsWith('hair-study')) {
    await prepareWavyStudy(app, assets, sample, lighting);
    await presentStudio(app, 'direct');
    mountStudioControls(sample, lighting, false, false, false);
    return;
  }
  if (sample.startsWith('hair')) {
    if (new URLSearchParams(location.search).has('path')) setSolidRenderPath(app);
    const advance = await prepareHairStudio(app, assets, sample, lighting);
    await presentStudio(
      app,
      'direct',
      advance,
      new URLSearchParams(location.search).has('benchmark') ? 120 : 60,
    );
    mountStudioControls(sample, lighting, false, false, false);
    return;
  }
  if (sample.startsWith('glass-')) {
    await prepareGlassCabinet(app, assets, sample, lighting);
    await presentStudio(app, 'direct');
    mountStudioControls(sample, lighting, false, false, false);
    return;
  }
  return showStudioSpecimen(app, assets, sample, lighting, reverse);
}

function studioLightMode(lighting: string, backlit: boolean, swatch: boolean) {
  if (lighting !== 'on') return lighting;
  if (backlit) return 'back';
  return swatch ? 'left' : 'on';
}

function setSolidRenderPath(app: App) {
  const path =
    new URLSearchParams(location.search).get('path') === 'forward' ? 'forward' : 'deferred';
  const { gbufferFormat: _gbuffer, ...base } = app.renderer.inspect().profile;
  const profile = app.renderer.setProfile({
    ...base,
    renderPath: path,
    ...(path === 'deferred' ? { gbufferFormat: 'default' as const } : {}),
  });
  if (!profile.ok) throw new Error(JSON.stringify(profile.error));
  document.body.dataset.renderPath = path;
}

async function showStudioSpecimen(
  app: App,
  assets: AssetRegistry,
  sample: string,
  lighting: string,
  reverse: boolean,
) {
  const material = await assets.load(studioMaterialGuid(sample), 'material');
  if (!material.ok) throw new Error(JSON.stringify(material.error));
  const { world } = app;
  const leaf = sample === 'leaf-base' || sample === 'two-sided-foliage';
  const swatch = sample.startsWith('cloth') || sample.startsWith('physical-sheen');
  const solid = /^(wax|jade)(-base)?$/.test(sample);
  const wax = sample.startsWith('wax');
  const scale = solid ? (wax ? 0.065 : 0.034) : 1;
  if (solid) setSolidRenderPath(app);
  const specimen = leaf || swatch || solid;
  const mode = studioLightMode(lighting, leaf || solid, swatch);
  const parts: ReturnType<typeof specimenParts> = solid
    ? specimenParts(sample.startsWith('wax'))
    : [{ mesh: specimen ? studioSpecimen(leaf) : createSphereGeometry(1.2, 144, 96).unwrap() }];
  for (const part of parts) {
    const finish = part.finish
      ? await assets.load(studioMaterialGuid(part.finish), 'material')
      : material;
    if (!finish.ok) throw new Error(JSON.stringify(finish.error));
    world
      .spawn(
        {
          component: Transform,
          data: solid
            ? { scale: [scale, scale, scale] }
            : reverse && leaf
              ? { quat: [0, 1, 0, 0] }
              : {},
        },
        { component: MeshFilter, data: { assetHandle: assets.create(part.mesh).unwrap() } },
        { component: MeshRenderer, data: { materials: [finish.value] } },
      )
      .unwrap();
  }
  if (solid) lightSubsurfaceSpecimen(world, wax, mode, scale);
  else lightStudio(world, assets, specimen, swatch, mode);
  placeStudioCamera(world, scale, solid);
  await presentStudio(app, solid ? 'automatic' : 'direct');
  mountStudioControls(sample, mode, specimen, leaf, reverse);
}

function placeStudioCamera(world: App['world'], scale: number, solid: boolean) {
  world
    .spawn(
      { component: Transform, data: { pos: [0, 0, 4 * scale] } },
      {
        component: Camera,
        data: {
          ...perspective({
            fov: Math.PI / 4,
            aspect: innerWidth / innerHeight,
            near: 0.1 * scale,
            far: 20 * scale,
          }),
          clearColor: solid ? [0.023, 0.029, 0.039, 1] : [0, 0, 0, 1],
        },
      },
    )
    .unwrap();
}

function lightSubsurfaceSpecimen(world: App['world'], wax: boolean, mode: string, scale: number) {
  if (mode === 'off') return;
  const z = mode === 'back' ? -1 : mode === 'front' ? 1 : 0.35;
  const x = mode === 'right' ? 1 : mode === 'left' ? -1 : -0.26;
  if (wax) {
    // A small white lamp behind the lip falls off before reaching the plinth.
    world
      .spawn(
        { component: Transform, data: { pos: [x * scale, 0.98 * scale, z * 1.24 * scale] } },
        {
          component: PointLight,
          data: { color: [1, 1, 1], intensity: 1.55 * scale * scale, range: 5 * scale },
        },
      )
      .unwrap();
  } else {
    world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [-x, -0.23, -z],
          intensity: 0.79,
          color: [1, 1, 1],
          castShadow: true,
          mapSize: 1024,
          shadowDistance: 7 * scale,
          cascadeCount: 1,
        },
      })
      .unwrap();
  }
  world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [0.65, -0.7, -0.56],
        color: [1, 0.98, 0.96],
        intensity: 0.5,
        castShadow: false,
      },
    })
    .unwrap();
  world
    .spawn({
      component: Skylight,
      data: {
        color: [0.08, 0.095, 0.11],
        intensity: 0.14,
        ambientIrradiance: [0.055, 0.06, 0.065],
      },
    })
    .unwrap();
}

function lightStudio(
  world: App['world'],
  assets: AssetRegistry,
  specimen: boolean,
  swatch: boolean,
  mode: string,
) {
  if (specimen && mode !== 'off') {
    const direction: [number, number, number] =
      mode === 'back'
        ? [0.22, -0.15, 1]
        : mode === 'front'
          ? [0.22, -0.15, -1]
          : [mode === 'right' ? -1 : 1, -0.18, -0.48];
    world
      .spawn({
        component: DirectionalLight,
        data: { direction, color: [1, 1, 1], intensity: 2.3, castShadow: false },
      })
      .unwrap();
    if (swatch)
      world
        .spawn({
          component: Skylight,
          data: { intensity: 1, color: [1, 1, 1], ambientIrradiance: [0.16, 0.16, 0.16] },
        })
        .unwrap();
  } else if (!specimen && mode !== 'off') {
    const sky = assets.create(studioPanorama()).unwrap();
    world
      .spawn({
        component: Skylight,
        data: {
          equirect: sky,
          intensity: 1,
          color: [1, 1, 1],
          ambientIrradiance: [0.22, 0.22, 0.22],
        },
      })
      .unwrap();
  }
}

function mountHeadControls(sample: string, change: (name: string) => Promise<void>) {
  const controls = document.createElement('nav');
  controls.setAttribute('aria-label', 'Scan comparison');
  controls.style.cssText =
    'position:fixed;bottom:12px;left:12px;display:flex;gap:8px;font:14px system-ui';
  const current = new URL(location.href);
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Head shading model');
  for (const [value, label] of [
    ['head-off', 'Default Lit'],
    ['head-preintegrated', 'Preintegrated Skin'],
    ['head-zero', 'Preintegrated Skin (zero scattering)'],
    ['head-profile', 'Subsurface Profile'],
  ] as const) {
    if (value === 'head-profile' && document.body.dataset.renderPath === 'forward') continue;
    select.add(new Option(label, value, false, value === sample));
  }
  select.onchange = async () => {
    select.disabled = true;
    try {
      await change(select.value);
      current.searchParams.set('shadingModel', select.value);
      history.replaceState(null, '', current);
      for (const link of controls.querySelectorAll('a')) {
        const next = new URL(link.href);
        next.searchParams.set('shadingModel', select.value);
        link.href = next.href;
      }
      document.body.dataset.shadingModel = select.value;
    } finally {
      select.disabled = false;
    }
  };
  controls.append(select);
  for (const [key, value, label] of [
    [
      'distance',
      current.searchParams.get('distance') === 'far'
        ? 'portrait'
        : current.searchParams.get('distance') === 'portrait'
          ? 'near'
          : 'far',
      'Change distance',
    ],
    [
      'lights',
      current.searchParams.get('lights') === 'rim'
        ? 'shadow-band'
        : current.searchParams.get('lights') === 'shadow-band'
          ? 'side'
          : 'rim',
      'Change light',
    ],
  ] as const) {
    const link = document.createElement('a');
    const target = new URL(current);
    target.searchParams.set(key, value);
    link.href = target.href;
    link.textContent = label;
    link.style.cssText = 'background:#24272b;color:white;padding:5px 9px';
    controls.append(link);
  }
  document.body.append(controls);
  document.body.dataset.shadingModel = sample;
}

function studioLightingModes(sample: string, specimen: boolean): string[] {
  if (sample.startsWith('eye-study')) return ['side', 'front', 'grazing'];
  if (sample.startsWith('hair-study')) return ['side', 'front', 'back'];
  if (sample.startsWith('hair')) return ['side', 'front', 'back', 'point', 'orbit'];
  if (sample.startsWith('glass-')) return ['on', 'off', 'angle', 'reverse'];
  return specimen ? ['front', 'back', 'left', 'right', 'off'] : ['on', 'off'];
}

function mountStudioControls(
  sample: string,
  mode: string,
  specimen: boolean,
  leaf: boolean,
  reverse: boolean,
  switchEye?: (name: string) => Promise<void>,
) {
  const controls = document.createElement('form');
  controls.setAttribute('aria-label', 'Studio controls');
  if (document.body.dataset.renderPath === 'forward') {
    const path = document.createElement('input');
    path.type = 'hidden';
    path.name = 'path';
    path.value = 'forward';
    controls.append(path);
  }
  controls.style.cssText = 'position:fixed;bottom:12px;left:12px;color:white;font:14px system-ui';
  if (sample.startsWith('hair-study')) {
    const view = document.createElement('select');
    view.name = 'portrait';
    view.setAttribute('aria-label', 'Portrait view');
    const rear = new URLSearchParams(location.search).get('portrait') === 'rear';
    view.add(new Option('Face', 'front', false, !rear));
    view.add(new Option('Back of head', 'rear', false, rear));
    controls.append(view);
  }
  if (sample.startsWith('eye-study')) {
    const angle = document.createElement('select');
    angle.name = 'angle';
    angle.setAttribute('aria-label', 'Camera angle');
    const view = new URLSearchParams(location.search).get('angle') ?? 'profile';
    angle.add(new Option('Front', 'front', false, view === 'front'));
    angle.add(new Option('Oblique (32°)', 'oblique', false, view === 'oblique'));
    angle.add(new Option('Oblique (52°)', 'profile', false, view === 'profile'));
    controls.append(angle);
  }
  const select = document.createElement('select');
  select.name = 'shadingModel';
  select.setAttribute('aria-label', 'Material sample');
  const eyeLabels: Partial<Record<(typeof samples)[number], string>> = {
    'eye-study': 'Eye',
    'eye-study-base': 'Default Lit (eye)',
    'eye-study-zero': 'Eye (zero iris depth)',
  };
  for (const name of samples) {
    if (name.startsWith('eye-study') && !import.meta.env.FORGEAX_EYE_STUDY) continue;
    if (name.startsWith('hair-study') && !import.meta.env.FORGEAX_WAVY_STUDY) continue;
    select.add(new Option(eyeLabels[name] ?? name, name, false, name === sample));
  }
  const light = document.createElement('select');
  light.name = 'lights';
  light.setAttribute('aria-label', 'Studio lights');
  const modes = studioLightingModes(sample, specimen);
  for (const value of modes) light.add(new Option(value, value, false, mode === value));
  const other = specimenControls[sample];
  select.onchange = () => {
    light.disabled =
      !select.value.startsWith('glass-') &&
      !select.value.startsWith('eye-study') &&
      !select.value.startsWith('hair') &&
      select.value !== other;
  };
  controls.append(select, light);
  if (leaf) {
    const side = document.createElement('select');
    side.name = 'side';
    side.setAttribute('aria-label', 'Leaf side');
    side.add(new Option('Front face', 'front', false, !reverse));
    side.add(new Option('Reverse face', 'reverse', false, reverse));
    controls.append(side);
  }
  if (switchEye) {
    const flip = document.createElement('button');
    flip.type = 'button';
    const updateLabel = () => {
      flip.textContent = select.value === 'eye-study' ? 'Show Default Lit' : 'Show Eye';
    };
    updateLabel();
    flip.onclick = async () => {
      const next = select.value === 'eye-study' ? 'eye-study-base' : 'eye-study';
      flip.disabled = true;
      try {
        await switchEye(next);
        select.value = next;
        const url = new URL(location.href);
        url.searchParams.set('shadingModel', next);
        history.replaceState(null, '', url);
        document.body.dataset.shadingModel = next;
        updateLabel();
      } finally {
        flip.disabled = false;
      }
    };
    controls.append(flip);
  } else if (other !== undefined) {
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.textContent = sample.endsWith('-no-backlit')
      ? 'Enable backlighting'
      : sample.endsWith('-base')
        ? `Show ${other}`
        : 'Compare with Default Lit';
    toggle.onclick = () => {
      select.value = other;
      controls.requestSubmit();
    };
    controls.append(toggle);
  }
  controls.onchange = () => controls.requestSubmit();
  document.body.append(controls);
  document.body.dataset.shadingModel = sample;
}

async function presentStudio(
  { world, renderer }: App,
  geometryLane: 'automatic' | 'direct',
  advance?: (frame: number) => void,
  targetFrames = 60,
  benchmark = false,
) {
  const attached = renderer.attach(world);
  if (!attached.ok) throw new Error(JSON.stringify(attached.error));
  const lease = attached.value;
  try {
    const intervals: number[] = [];
    let completed = 0;
    let lastPending: unknown;
    for (let frame = 0; completed < targetFrames && frame < targetFrames + 240; frame++) {
      const start = benchmark ? performance.now() : 0;
      advance?.(completed);
      world.update(1 / 60).unwrap();
      const draw = renderer.draw({ source: lease, geometryLane });
      if (!draw.ok) throw new Error(JSON.stringify(draw.error));
      const receipt = draw.value;
      const completion = await receipt.completed;
      if (!completion.ok) throw new Error(JSON.stringify(completion.error));
      if (receipt.presentation === 'ready') {
        if (benchmark && completed >= 60) intervals.push(performance.now() - start);
        completed++;
      } else {
        lastPending = receipt.presentationPendingReason;
        if (receipt.preparationCompleted) {
          const prepared = await receipt.preparationCompleted;
          if (!prepared.ok) throw new Error(JSON.stringify(prepared.error));
        }
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
    }
    if (benchmark) document.body.dataset.completedFrameMs = JSON.stringify(intervals);
    if (completed !== targetFrames)
      throw new Error(
        `Studio presented ${completed}/${targetFrames} frames: ${JSON.stringify({ pending: lastPending, bindings: renderer.inspect().meshMaterialBindings })}`,
      );
  } finally {
    lease.dispose();
  }
}
