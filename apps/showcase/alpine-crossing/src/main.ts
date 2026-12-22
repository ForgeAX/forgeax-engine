import {
  type FreeCameraPose,
  type FreeDriveStepInput,
  poseFromLookAt,
  readKeyboardAxes,
  stepFreeCamera,
} from './drive';
import { createStage, type Display, type Options } from './stage';
import { checkpointChapter, checkpointNodes, checkpoints, duration, tour } from './tour';
import strings from './zh-CN.json';
import { createWorkerStage } from './worker-stage';

const item = (id: string) => {
  const el = document.getElementById(id);
  if (!el) throw Error(`Missing control ${id}`);
  return el;
};
const input = (id: string) => item(id) as HTMLInputElement;
const canvas = item('world') as HTMLCanvasElement;
const reference = item('ref') as HTMLCanvasElement;
const query = new URLSearchParams(location.search);
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const value = (key: string, defaultValue: number) => {
  const n = Number(query.get(key) ?? defaultValue);
  return Number.isFinite(n) ? n : defaultValue;
};
const viewBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-view]'));
const shots = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-t]'));
const view = (viewBtns.find((b) => b.dataset.view === query.get('view'))?.dataset.view ??
  (query.has('wire') ? 'visibility-triangles' : 'lit')) as Display;
const state: Options = {
  t: clamp(value('t', 8), 0, 39.99),
  px: clamp(value('px', 1.5), 0.5, 16),
  enabled: !query.has('full'),
  vb: query.has('vb') && !query.has('hw'),
  display: view,
};
const splitAvailable = (s: Options) =>
  !s.display.startsWith('cluster-lod') && s.display !== 'geometry-routing';
if (!splitAvailable(state)) state.enabled = true;
let litVB = state.vb;
if (view === 'visibility-triangles') state.vb = true;
let compare = query.get('split') === '1' && splitAvailable(state);
if (compare) state.enabled = true;
let playing = false;
let direction: 1 | -1 = query.get('dir') === '-1' ? -1 : 1;
let animation = 0;
let freeDrive = false;
const pressedKeys = new Set<string>();

const pressed = (el: Element, on: boolean) => el.setAttribute('aria-pressed', String(on));
const number = (v: number | undefined) => (v === undefined ? '—' : v.toLocaleString('en-US'));

function progress(key: string, f: number) {
  item('status').textContent =
    `${strings.load[key as keyof typeof strings.load] ?? key}　${Math.round(100 * f)}%`;
  item('fill').style.width = `${f * 100}%`;
}

const resolution = item('resolution') as HTMLSelectElement;
const preset = query.get('quality');
if (preset === 'sharp' || preset === 'lean') resolution.value = preset;

let transferred = false;
let drawSize = { width: 0, height: 0 };
const size = () => {
  const scale = Math.min(
    resolution.value === 'lean'
      ? 1
      : resolution.value === 'sharp'
        ? 2
        : Math.min(2, devicePixelRatio),
    3840 / innerWidth,
    2880 / innerHeight,
    Math.sqrt((resolution.value === 'lean' ? 2073600 : 8294400) / (innerWidth * innerHeight)),
  );
  const w = Math.max(1, Math.round(scale * innerWidth)),
    h = Math.max(1, Math.round(scale * innerHeight));
  drawSize = { width: w, height: h };
  if (!transferred && (canvas.width !== w || canvas.height !== h)) {
    canvas.width = w;
    canvas.height = h;
  }
};

const visible = (id: string, on: boolean) => {
  item(id).hidden = !on;
};

const live = {
  ready: false,
  busy: false,
  failure: '',
  checkpoints,
  checkpointNodes,
};
Object.assign(window, { alpine: live });

function stopWithError(error: unknown) {
  console.error('Alpine Crossing', error instanceof Error ? error.stack : JSON.stringify(error));
  playing = false;
  live.ready = false;
  live.busy = false;
  live.failure = error instanceof Error ? error.message : JSON.stringify(error);
  visible('busy', false);
  visible('splash', true);
  visible('retry', true);
  item('status').textContent = `${strings.failed} ${live.failure.slice(0, 156)}`;
}

item('retry').onclick = () => location.reload();

function wrapTourTime(nextT: number): number {
  const wrapped = nextT % duration;
  return wrapped < 0 ? wrapped + duration : wrapped;
}

async function boot() {
  size();
  progress('Engine', 0.025);
  const worker = query.get('worker') === '1';
  const stage = worker
    ? await createWorkerStage(canvas, state, progress, stopWithError, () => drawSize)
    : await createStage(canvas, state, progress, query.has('record'));
  transferred = worker;
  progress('Pipeline', 0.92);
  let previous = '',
    desired = 0,
    finished = 0,
    work: Promise<void> | undefined;
  let clockStart = 0,
    completeCount = 0,
    lastStats = 0;

  function onComplete(id: number, t: number) {
    if (!playing && !freeDrive) return;
    const now = performance.now();
    if (!clockStart) {
      clockStart = now;
      completeCount = 0;
    } else completeCount++;
    item('frame').textContent = String(id);
    if (now - clockStart >= 500) {
      item('count').textContent =
        `${drawSize.width} × ${drawSize.height}　·　${((completeCount * 1000) / (now - clockStart)).toFixed(1)} FPS`;
      completeCount = 0;
      clockStart = now;
    }
    input('time').value = String(t);
    if (now - lastStats > 180) {
      lastStats = now;
      timeline(t);
    }
  }

  function timeline(t: number) {
    const activeChapter = checkpointChapter(t);
    for (const [i, b] of shots.entries()) {
      b.setAttribute('aria-current', String(!freeDrive && i === activeChapter));
    }
    input('time').value = String(t);
    item('clock').textContent =
      `0:${String(Math.floor(t)).padStart(2, '0')}${innerWidth >= 596 ? ' / 0:40' : ''}`;
  }

  function updateComparisonLabels(streaming: boolean) {
    item('full').textContent = streaming ? strings.resident : strings.fullLabel;
    const splitLabel = item('split').querySelector('span');
    if (splitLabel) splitLabel.textContent = item('full').textContent;
    input('wipe').setAttribute('aria-label', streaming ? strings.wipeResident : strings.wipeFull);
  }

  function update() {
    const info = stage.summary(),
      cl = info.clusterLod,
      primary = cl?.views.find((v) => !v.isShadow);
    const active = cl?.active === true && primary?.active;
    const curr = info.settings;
    if (info.errors.length) throw Error(info.errors.join(', '));
    if (curr.enabled && !active) throw Error(strings.noSelection);
    if (curr.vb && !curr.allowVbFallback && !info.visibilityBuffer?.active)
      throw Error(strings.noVB + JSON.stringify(info.visibilityBuffer).slice(0, 280));
    if (curr.display !== info.viewport?.effectiveMode) throw Error(strings.wrongMode);
    item('size').textContent = `${drawSize.width} × ${drawSize.height}`;
    item('frame').textContent = number(info.frameId);
    updateComparisonLabels(!!info.streaming);
    item('clusters').textContent = number(primary?.selectedClusters);
    item('instances').textContent = number(primary?.admittedInstances);
    item('batches').textContent = number(primary?.batchCount);
    item('fallbacks').textContent = number(primary?.overflowFallbacks);
    item('count').textContent = active
      ? `${strings.count} ${number(primary?.submittedTriangles)}　·　${curr.px.toFixed(1)} px`
      : info.streaming
        ? strings.resident
        : strings.full;
    input('vb').checked = curr.vb;
    input('error').disabled = !curr.enabled;
    input('error').value = String(curr.px);
    item('target').textContent = `${curr.px.toFixed(1)} px`;
    for (const b of viewBtns) pressed(b, b.dataset.view === curr.display);
    pressed(item('full'), !curr.enabled);
    pressed(item('auto'), curr.enabled);
    pressed(item('compare'), compare);
    pressed(item('drive'), freeDrive);
    pressed(item('reverse'), direction === -1);
    const showLegend = item('details').hidden && (curr.display !== 'lit' || freeDrive);
    visible('legend', showLegend);
    item('legend').innerHTML =
      curr.display !== 'lit'
        ? (strings.legend[curr.display as keyof typeof strings.legend] ?? curr.display)
        : strings.driveHint;
    item('path').textContent = info.visibilityBuffer?.active ? strings.vb : strings.deferred;
    item('water').textContent = info.ssr?.status === 'admitted' ? strings.ssr : strings.environment;
    item('aa').textContent = info.temporal?.mode === 'taa' ? 'TAA' : 'FXAA';
    timeline(curr.t);
  }

  async function renderSplitReference(s: Options, key: string) {
    if (key === previous && !stage.summary()?.streaming) return;
    visible('split', false);
    const pixels = await stage.render({ ...s, enabled: false }, true);
    if (!pixels || stage.summary().clusterLod?.active) throw Error(strings.reference);
    reference.width = pixels.width;
    reference.height = pixels.height;
    const context = reference.getContext('2d');
    if (!context) throw Error('Cannot display reference frame');
    context.putImageData(pixels, 0, 0);
    previous = key;
  }

  let redrawTimer = 0;
  let followUps = 0;
  function refreshStill() {
    if (!stage.summary().refineStill || playing || document.hidden || followUps >= 24) return;
    redrawTimer = window.setTimeout(() => {
      if (playing || document.hidden || work) return;
      followUps++;
      void schedule(true);
    }, 65);
  }

  async function flush() {
    live.busy = true;
    const timer = playing ? 0 : window.setTimeout(() => visible('busy', true), 450);
    try {
      while (finished < desired) {
        const ticket = desired,
          s = { ...state },
          dual = compare;
        const moving = playing && !dual;
        if (!moving) {
          await stage.drain();
          size();
        }
        const poseSig = s.freePose
          ? `${s.freePose.eye.join(',')}:${s.freePose.yaw.toFixed(4)}:${s.freePose.pitch.toFixed(4)}`
          : '';
        const key = [drawSize.width, drawSize.height, s.t, s.display, s.vb, poseSig].join(':');
        if (dual) await renderSplitReference(s, key);
        await stage.render(s, false, moving ? onComplete : undefined);
        finished = ticket;
        if (finished === desired && !moving) {
          update();
          visible('split', dual);
          refreshStill();
        }
      }
    } finally {
      clearTimeout(timer);
      visible('busy', false);
      live.busy = false;
      work = undefined;
    }
  }

  function schedule(followUp = false) {
    window.clearTimeout(redrawTimer);
    if (!followUp) followUps = 0;
    desired++;
    if (!work) work = flush().catch(stopWithError);
    return work;
  }

  let last = 0;
  function play(isPlaying: boolean, dir: 1 | -1 = direction) {
    cancelAnimationFrame(animation);
    direction = dir;
    pressed(item('reverse'), direction === -1);
    playing = isPlaying;
    item('play').setAttribute('aria-label', playing ? strings.pause : strings.play);
    item('play')
      .querySelector('use')
      ?.setAttribute('href', playing ? '#i-pause' : '#i-play');
    if (playing) {
      freeDrive = false;
      state.freePose = undefined;
      pressed(item('drive'), false);
      compare = false;
      visible('split', false);
      pressed(item('compare'), false);
      clockStart = 0;
      visible('details', false);
      pressed(item('tune'), false);
      visible('legend', state.display !== 'lit');
      item('count').textContent = `${drawSize.width} × ${drawSize.height}`;
      last = performance.now();
      animation = requestAnimationFrame(step);
    }
  }

  function applySelectionState(s: Partial<Options>, dual: boolean) {
    if (s.t !== undefined) {
      freeDrive = false;
      state.freePose = undefined;
    }
    Object.assign(state, s);
    if (s.vb !== undefined && s.display !== 'visibility-triangles') litVB = s.vb;
    if (s.vb === false && s.display === undefined && state.display === 'visibility-triangles')
      state.display = 'lit';
    state.vb = litVB;
    if (state.display === 'visibility-triangles') state.vb = true;
    if (!splitAvailable(state)) {
      if (s.enabled === false || (dual && s.display === undefined)) state.display = 'lit';
      else state.enabled = true;
    }
    compare = dual && splitAvailable(state) && state.enabled;
  }

  function choose(s: Partial<Options>, dual = compare) {
    play(false);
    applySelectionState(s, dual);
    return schedule();
  }

  function step(now: number) {
    if (!playing || document.hidden) return;
    const dt = clamp((now - last) / 1000, 0.001, 0.22);
    state.t = wrapTourTime(state.t + direction * dt);
    last = now;
    // Request the next refresh before waiting for a GPU receipt. The single flush
    // coalesces ticks into the latest camera pose while the draw queue is full.
    animation = requestAnimationFrame(step);
    void schedule();
  }

  function validateFreePose(pose: FreeCameraPose): FreeCameraPose {
    if (
      !Number.isFinite(pose.eye[0]) ||
      !Number.isFinite(pose.eye[1]) ||
      !Number.isFinite(pose.eye[2]) ||
      !Number.isFinite(pose.yaw) ||
      !Number.isFinite(pose.pitch) ||
      !Number.isFinite(pose.fov) ||
      pose.fov <= 1 ||
      pose.fov >= 179
    ) {
      throw new RangeError(
        `Invalid FreeCameraPose: eye=${JSON.stringify(pose.eye)}, yaw=${pose.yaw}, pitch=${pose.pitch}, fov=${pose.fov}`,
      );
    }
    return pose;
  }

  function enterDrive(customPose?: FreeCameraPose) {
    play(false);
    freeDrive = true;
    const currentTour = tour(state.t).pose;
    const nextPose =
      customPose ??
      state.freePose ??
      poseFromLookAt(currentTour.eye, currentTour.to, currentTour.fov);
    state.freePose = validateFreePose(nextPose);
    return schedule();
  }

  function exitDrive() {
    freeDrive = false;
    state.freePose = undefined;
    pressedKeys.clear();
    return schedule();
  }

  function stepDrive(stepInput: FreeDriveStepInput) {
    if (!freeDrive || !state.freePose) {
      const currentTour = tour(state.t).pose;
      freeDrive = true;
      state.freePose = poseFromLookAt(currentTour.eye, currentTour.to, currentTour.fov);
    }
    play(false);
    state.freePose = stepFreeCamera(state.freePose, stepInput);
    return schedule();
  }

  let driveLoop = 0;
  let lastDriveTick = 0;
  function pumpKeyboardDrive(now: number) {
    if (!freeDrive) {
      driveLoop = 0;
      return;
    }
    const axes = readKeyboardAxes(pressedKeys);
    if (!axes.active) {
      driveLoop = 0;
      return;
    }
    const dt = clamp((now - lastDriveTick) / 1000, 0.001, 0.1);
    lastDriveTick = now;
    void stepDrive({ ...axes, dt });
    driveLoop = requestAnimationFrame(pumpKeyboardDrive);
  }

  function bindPointerLook() {
    let dragging = false;
    let prevX = 0;
    let prevY = 0;
    canvas.style.pointerEvents = 'auto';
    canvas.addEventListener('pointerdown', (e) => {
      if (!freeDrive) return;
      dragging = true;
      prevX = e.clientX;
      prevY = e.clientY;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!dragging || !freeDrive) return;
      const dx = e.clientX - prevX;
      const dy = e.clientY - prevY;
      prevX = e.clientX;
      prevY = e.clientY;
      void stepDrive({ yawDelta: -dx * 0.0032, pitchDelta: -dy * 0.0028, dt: 0 });
    });
    const endDrag = () => {
      dragging = false;
    };
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);
  }

  bindPointerLook();

  for (const btn of viewBtns)
    btn.onclick = () => void choose({ display: btn.dataset.view as Display });
  for (const btn of shots) btn.onclick = () => void choose({ t: Number(btn.dataset.t) });
  input('time').oninput = () => void choose({ t: input('time').valueAsNumber });
  input('error').oninput = () => {
    item('target').textContent = `${input('error').valueAsNumber.toFixed(1)} px`;
  };
  input('error').onchange = () => void choose({ px: input('error').valueAsNumber });
  resolution.onchange = () => void choose({});
  input('vb').onchange = () => void choose({ vb: input('vb').checked });
  item('full').onclick = () => void choose({ enabled: false }, false);
  item('auto').onclick = () => void choose({ enabled: true }, false);
  item('compare').onclick = () => void choose({ enabled: true }, !compare);
  item('drive').onclick = () => void (freeDrive ? exitDrive() : enterDrive());
  item('reverse').onclick = () => {
    direction = direction === 1 ? -1 : 1;
    pressed(item('reverse'), direction === -1);
    if (!playing) void schedule();
  };
  input('wipe').oninput = () =>
    document.documentElement.style.setProperty('--wipe', `${input('wipe').value}%`);

  const togglePlayback = () => {
    if (playing) void choose({});
    else play(true, direction);
  };
  item('play').onclick = togglePlayback;

  const panel = (show: boolean) => {
    if (show && playing) void choose({});
    visible('details', show);
    pressed(item('tune'), show);
    visible('legend', !show && (state.display !== 'lit' || freeDrive));
  };
  item('tune').onclick = () => panel(item('details').hidden === true);
  item('close').onclick = () => panel(false);

  const hud = (on: boolean) => {
    visible('hud', on);
    visible('show', !on);
  };
  item('hide').onclick = () => hud(false);
  item('show').onclick = () => hud(true);

  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'h' || e.key === 'H') hud(item('hud').hidden === true);
    if (e.key === 'Escape') {
      panel(false);
      hud(true);
    }
    if (e.code === 'Space' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault();
      togglePlayback();
      return;
    }
    if (e.code === 'KeyB') {
      direction = direction === 1 ? -1 : 1;
      pressed(item('reverse'), direction === -1);
      return;
    }
    if (e.code === 'KeyR' && freeDrive) {
      void exitDrive();
      return;
    }
    if (
      [
        'KeyW',
        'KeyA',
        'KeyS',
        'KeyD',
        'KeyQ',
        'KeyE',
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
        'ShiftLeft',
        'ShiftRight',
      ].includes(e.code)
    ) {
      if (!freeDrive) void enterDrive();
      pressedKeys.add(e.code);
      if (!driveLoop) {
        lastDriveTick = performance.now();
        driveLoop = requestAnimationFrame(pumpKeyboardDrive);
      }
    }
  });

  window.addEventListener('keyup', (e) => {
    pressedKeys.delete(e.code);
  });

  let resize = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resize);
    resize = window.setTimeout(() => void choose({}), 160);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && playing) void choose({});
    if (!document.hidden && live.ready && !playing && !work) refreshStill();
  });

  await schedule();
  if (live.failure) return;
  Object.assign(live, {
    summary: stage.summary,
    summaryAsync: async () => ('summaryAsync' in stage ? stage.summaryAsync() : stage.summary()),
    executionThread: worker ? 'worker' : 'main',
    inventory: stage.inventory,
    benchWindow: stage.benchWindow,
    s02Streaming: stage.s02Streaming,
    s04Multimaterial: stage.s04Multimaterial,
    s05FullScene: stage.s05FullScene,
    choose,
    play,
    setDirection: (dir: 1 | -1) => {
      direction = dir;
      pressed(item('reverse'), direction === -1);
    },
    getDirection: () => direction,
    enterDrive,
    stepDrive,
    exitDrive,
    isDriving: () => freeDrive,
    capture: stage.capture,
  });
  live.ready = true;
  visible('splash', false);
  hud(!query.has('clean'));
  if (query.has('clean')) visible('show', false);
  if (query.get('drive') === '1') await enterDrive();
  else if (query.get('play') === '1' && !compare) play(true, direction);
}

boot().catch(stopWithError);
