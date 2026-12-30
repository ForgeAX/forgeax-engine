import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { AuthoredRuntimePack, EngineConfigurationDefinition } from '@forgeax/engine-app';
import { resolveLoadProgressLabels } from '@forgeax/engine-types';
import type { Plugin } from 'vite';
import {
  engineConfigurationForAppOptions,
  nativeConfigurationControlSource,
} from '../host/engine-configuration.js';
import { gameProjectionSource } from '../host/game-projection-source.js';
import {
  hostStartupScript,
  nativeStartupDocument,
  STARTUP_PROGRESS_IMPORTS,
  startupProgressSource,
} from '../host/startup-source.js';
import { type HostVersions, hostVersions } from '../host/versions.js';
import type { DevKitAppOptions } from '../plugin-build.js';
import type { ProjectFacts } from '../types.js';
import { resolveProjectBuildClosure } from './closure.js';
import { preflightDesktopStartup } from './desktop-configuration.js';
import {
  emitNativeUiFonts,
  nativeGameSource,
  nativeHostSource,
  nativeWasmPackages,
  releaseNativePlayerSource,
} from './native-game-source.js';
import {
  PLAYER_CONFIG_FILE,
  PLAYER_CONFIG_SCHEMA,
  PLAYER_RECEIPT_SCHEMA,
} from './native-layout.js';
import { nativeGamePhysicsDimensions, type PluginSourceInventory } from './plugin-assets.js';
import { staticPackProgramsSource } from './static-pack-programs.js';

/** What the Player needs to open a game's window and locate its data. */
export interface PlayerConfig {
  readonly schemaVersion: typeof PLAYER_CONFIG_SCHEMA;
  readonly projectId: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly fullscreen: boolean;
  readonly presentMode?: string;
}

export function playerConfig(facts: ProjectFacts, options: DevKitAppOptions): PlayerConfig {
  const presentMode = options.desktop?.presentMode;
  return {
    schemaVersion: PLAYER_CONFIG_SCHEMA,
    projectId: facts.id,
    title: facts.name,
    width: options.desktop?.width ?? 1280,
    height: options.desktop?.height ?? 720,
    fullscreen: options.desktop?.fullscreen === true,
    ...(presentMode === undefined ? {} : { presentMode }),
  };
}

/**
 * The game directory for the ForgeaX Player: one OS-independent entry with no
 * Node imports and no native binary. The Player supplies window, GPU and storage.
 */
export async function preparePlayerBuild(
  facts: ProjectFacts,
  generated: string,
  inventory: PluginSourceInventory,
  options: DevKitAppOptions,
  destination: { readonly authoredPacks: readonly AuthoredRuntimePack[] },
): Promise<{ readonly plugin: Plugin; readonly entry: string }> {
  const dimensions = nativeGamePhysicsDimensions(inventory, facts.roots.engine);
  const definition = engineConfigurationForAppOptions(options, 'browser');
  // The directory serves every OS, so its configuration must start on each of them.
  for (const platform of ['win32', 'darwin', 'linux']) {
    const preflight = preflightDesktopStartup(definition, platform);
    if (!preflight.ok) throw preflight.error;
  }
  const config = playerConfig(facts, options);
  const versions = await hostVersions(facts);
  const entry = resolve(generated, 'player-main.ts');
  await Promise.all([
    writeFile(entry, playerSource(facts, options, definition, config, versions)),
    writeFile(
      resolve(generated, 'player-game.ts'),
      nativeGameSource(
        'player',
        dimensions,
        facts,
        resolveProjectBuildClosure({
          projectRoot: facts.root,
          target: 'player',
          serving: false,
          appOptions: options,
          facts,
          sourceInventory: inventory,
          authoredPacks: destination.authoredPacks,
        }),
      ),
    ),
    writeFile(
      resolve(generated, 'player-programs.ts'),
      await staticPackProgramsSource(facts, inventory, {
        packs: destination.authoredPacks,
        generatedRoot: generated,
      }),
    ),
  ]);
  return {
    entry,
    plugin: {
      name: 'forgeax:player',
      enforce: 'pre',
      async buildStart() {
        this.emitFile({
          type: 'asset',
          fileName: PLAYER_CONFIG_FILE,
          source: `${JSON.stringify(config, null, 2)}\n`,
        });
        const engine = await this.resolve(
          '@forgeax/engine/package.json',
          resolve(facts.root, 'package.json'),
        );
        if (engine === null || engine.external)
          this.error('The project must resolve @forgeax/engine');
        for (const {
          module: pkg,
          wasm: [path, fileName],
        } of nativeWasmPackages(dimensions, 'player')) {
          const selected = await this.resolve(`${pkg}/package.json`, engine.id);
          if (selected === null || selected.external) this.error(`The Player requires ${pkg}`);
          this.emitFile({
            type: 'asset',
            fileName,
            source: await readFile(resolve(dirname(selected.id), path)),
          });
        }
        await emitNativeUiFonts((fileName, source) => {
          this.emitFile({ type: 'asset', fileName, source });
        });
      },
    },
  };
}

const mobileLabHelperSource = `
function createMobileLabObserver({ enabled, touchScript, captureFrames, spi, projectId, deviceFacts, plan, platform, kernel, renderer, ui, input, gameProjection }) {
  if (!enabled) return null;
  const bootAtMs = spi.nowMs(), deltas = [], checkpoints = {}, capturedFrames = [], captureErrors = [], pendingCaptures = [];
  const bootBytes = spi.getRandomValues(new Uint8Array(4));
  const bootId = Array.from(bootBytes, b => b.toString(16).padStart(2, '0')).join('');
  let firstSceneFrameMs = null, inputOpenMs = null, lastCompletedAtMs = null, totalSceneFrames = 0, pauseCount = 0, resumeCount = 0, touchCount = 0, scriptStarted = false, resumeCaptureTarget = 0;
  const enc = new TextEncoder();
  const summarizeIntervals = list => {
    if (!list.length) return null;
    const sorted = [...list].sort((a, b) => a - b);
    const sum = list.reduce((a, b) => a + b, 0);
    let worstSum = 0, winSum = 0, winStart = 0;
    const winLen = Math.min(list.length, 120);
    for (let i = 0; i < list.length; i++) {
      winSum += list[i];
      if (i >= winLen) winSum -= list[i - winLen];
      if (i >= winLen - 1 && winSum > worstSum) { worstSum = winSum; winStart = i - winLen + 1; }
    }
    return {
      samples: list.length,
      meanMs: Number((sum / list.length).toFixed(3)),
      p50Ms: Number(sorted[Math.floor((sorted.length - 1) * 0.5)].toFixed(3)),
      p95Ms: Number(sorted[Math.floor((sorted.length - 1) * 0.95)].toFixed(3)),
      p99Ms: Number(sorted[Math.floor((sorted.length - 1) * 0.99)].toFixed(3)),
      maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
      over16_7Ms: list.filter(v => v > 16.67).length,
      over33_3Ms: list.filter(v => v > 33.34).length,
      worstWindowFrames: winLen,
      worstWindowStartFrame: winStart,
      worstWindowDurationMs: Number(worstSum.toFixed(3)),
      worstWindowMeanMs: winLen > 0 ? Number((worstSum / winLen).toFixed(3)) : 0,
    };
  };
  const readUiControls = () => {
    try {
      const hostEl = ui.document.querySelector('#game-ui')?.firstElementChild;
      const root = hostEl?.shadowRoot ?? ui.document;
      const disp = platform.display().unwrap();
      const ratio = disp.pixelRatio || 1;
      const parts = {};
      for (const name of ['move-stick', 'look-pad', 'jump', 'run', 'transform', 'save-checkpoint', 'checkpoint-status']) {
        const el = root.querySelector('[data-ui-part="' + name + '"]');
        if (!el) continue;
        const r = el.getBoundingClientRect();
        parts[name] = {
          logical: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height), cx: Math.round(r.x + r.width / 2), cy: Math.round(r.y + r.height / 2) },
          physical: { cx: Math.round((r.x + r.width / 2) * ratio), cy: Math.round((r.y + r.height / 2) * ratio), width: Math.round(r.width * ratio), height: Math.round(r.height * ratio) },
          text: name === 'checkpoint-status' ? (el.textContent ?? '') : undefined,
        };
      }
      return { inputState: ui.document.documentElement?.getAttribute('data-forgeax-input') ?? null, hostClasses: hostEl?.className ?? '', parts };
    } catch { return null; }
  };
  const readPlayer = () => {
    try {
      const entry = gameProjectionDefinitions.get('game-3d.player');
      return entry?.kind === 'read' ? (entry.definition.read() ?? null) : null;
    } catch { return null; }
  };
  const snapshot = reason => {
    const now = spi.nowMs();
    const statsRes = kernel.getThreadStats();
    const stats = statsRes.ok ? statsRes.value : null;
    const dispRes = platform.display();
    const disp = dispRes.ok ? dispRes.value : null;
    const mem = globalThis.__forgeaxHost?.getMemoryStats?.() ?? null;
    return {
      schemaVersion: 'forgeax-mobile-lab-telemetry/1',
      bootId,
      reason,
      projectId,
      platform: deviceFacts.platform,
      arch: spi.arch,
      hardwareConcurrency: spi.hardwareConcurrency,
      deviceFacts,
      profileId: plan.profileId,
      quality: plan.preset,
      effectiveGroups: plan.effectiveGroups,
      qualityBudgets: plan.rendering.profile.quality,
      inputSource: touchScript ? 'host-bridge-injected' : 'os-touch',
      nowMs: Number((now - bootAtMs).toFixed(2)),
      firstSceneFrameMs,
      inputOpenMs,
      totalSceneFrames,
      visible: platform.visible(),
      pauseCount,
      resumeCount,
      touchCount,
      display: disp,
      nativeBackend: stats?.backendName ?? null,
      nativeAdapter: stats?.adapterName ?? null,
      surfaceFormat: stats?.surfaceFormat ?? null,
      kernelStats: stats ? {
        submittedFrames: stats.submittedFrames,
        completedFrames: stats.completedFrames,
        surfacePresents: stats.surfacePresents,
        lastPlanUs: stats.lastPlanUs,
        lastEncodeSubmitUs: stats.lastEncodeSubmitUs,
        lastEncodeUs: stats.lastEncodeUs ?? null,
        lastAcquireUs: stats.lastAcquireUs ?? null,
        lastHalEncodeUs: stats.lastHalEncodeUs ?? null,
        lastSubmitUs: stats.lastSubmitUs ?? null,
        lastPresentUs: stats.lastPresentUs ?? null,
        lastGpuWaitUs: stats.lastGpuWaitUs ?? null,
        lastPassCount: stats.lastPassCount ?? null,
        lastDrawCount: stats.lastDrawCount ?? null,
        lastTriangleCount: stats.lastTriangleCount ?? null,
        gpuMemoryBytes: stats.gpuMemoryBytes,
        poolMemoryBytes: stats.poolMemoryBytes,
        textureCompressionAstc: stats.textureCompressionAstc ?? null,
        textureCompressionEtc2: stats.textureCompressionEtc2 ?? null,
        rayQuery: stats.rayQuery ?? null,
      } : null,
      memoryStats: mem,
      framePacing: summarizeIntervals(deltas),
      uiControls: readUiControls(),
      player: readPlayer(),
      checkpoints,
      capturedFrames,
      captureErrors,
    };
  };
  let chunkSeq = 0;
  const flush = (reason, logLine = false) => {
    try {
      const data = snapshot(reason);
      const json = JSON.stringify(data);
      spi.writeDataAtomic('mobile-lab-telemetry.json', enc.encode(json));
      if (logLine) {
        if (json.length <= 750) {
          console.info('[forgeax.mobile-lab]', json);
        } else {
          const seq = ++chunkSeq;
          const total = Math.ceil(json.length / 750);
          for (let i = 0; i < total; i++) {
            console.info('[forgeax.mobile-lab-chunk]', seq + ':' + i + ':' + total + ' ' + json.slice(i * 750, (i + 1) * 750));
          }
        }
      }
    } catch {}
  };
  const armNextCapture = () => {
    while (pendingCaptures.length && !pendingCaptures[0].armed) {
      const head = pendingCaptures[0];
      const req = renderer.requestObservation(['final-display']);
      if (req && req.ok === false) {
        pendingCaptures.shift();
        captureErrors.push({ name: head.name, stage: 'request', error: String(req.error?.message ?? req.error) });
        flush('capture-error-' + head.name, true);
        head.resolve();
        continue;
      }
      head.armed = true;
      break;
    }
  };
  const captureFrame = name => new Promise(resolve => {
    if (!captureFrames || typeof renderer?.requestObservation !== 'function' || typeof renderer?.observe !== 'function') {
      resolve();
      return;
    }
    pendingCaptures.push({ name, resolve, armed: false });
    armNextCapture();
  });
  const onFrameSubmitted = receipt => {
    if (!pendingCaptures.length || !pendingCaptures[0].armed || !receipt) return;
    if (receipt.presentation !== 'ready') {
      pendingCaptures[0].armed = false;
      armNextCapture();
      return;
    }
    const item = pendingCaptures.shift();
    void Promise.resolve().then(() => renderer.observe(receipt, { include: ['final-display'] })).then(cap => {
      if (!cap?.ok) {
        captureErrors.push({ name: item.name, stage: 'observe', error: String(cap?.error?.message ?? cap?.error) });
        flush('capture-error-' + item.name, true);
        return;
      }
      const img = cap.value?.observations?.find(o => o.domain === 'final-display');
      if (!img?.bytes) {
        captureErrors.push({ name: item.name, stage: 'find', error: 'missing final-display buffer' });
        flush('capture-error-' + item.name, true);
        return;
      }
      const w = img.metadata.width | 0, h = img.metadata.height | 0;
      const fmt = String(img.metadata.format || '');
      const isBgra = fmt.startsWith('bgra') ? 1 : 0;
      const out = new Uint8Array(16 + img.bytes.byteLength);
      const dv = new DataView(out.buffer);
      out[0] = 0x46; out[1] = 0x58; out[2] = 0x46; out[3] = 0x42;
      dv.setUint32(4, w, true);
      dv.setUint32(8, h, true);
      dv.setUint32(12, isBgra, true);
      out.set(img.bytes, 16);
      spi.writeDataAtomic('screenshots/' + item.name + '.fb', out);
      capturedFrames.push({ name: item.name, width: w, height: h, format: fmt, byteLength: img.bytes.byteLength, frame: totalSceneFrames });
      flush('captured-' + item.name, true);
    }).catch(err => {
      captureErrors.push({ name: item.name, stage: 'exception', error: String(err?.message ?? err) });
      flush('capture-error-' + item.name, true);
    }).finally(() => {
      item.resolve();
      armNextCapture();
    });
  };
  const emitTouch = (phase, pointerId, lx, ly) => {
    const ratio = platform.display().unwrap().pixelRatio || 1;
    touchCount++;
    input.accept({ kind: 'touch', phase, pointerId, x: lx * ratio, y: ly * ratio }, ratio);
  };
  const frameWaiters = [];
  const waitFrames = count => new Promise(resolve => {
    frameWaiters.push({ target: totalSceneFrames + Math.max(1, count), resolve });
  });
  const runTouchScript = async () => {
    await waitFrames(2);
    const spawnPlayer = readPlayer();
    const spawnY = spawnPlayer?.position?.[1] ?? 0;
    let peakY = spawnY;
    checkpoints.spawn = { frame: totalSceneFrames, player: spawnPlayer };
    flush('script-spawn', true);
    const ctrls = readUiControls()?.parts;
    if (!ctrls?.['move-stick'] || !ctrls?.['look-pad'] || !ctrls?.jump) return;
    const ms = ctrls['move-stick'].logical, lp = ctrls['look-pad'].logical, jp = ctrls.jump.logical;
    // Simultaneous 3-pointer multi-touch Move (pointer 1) + Look drag (pointer 2) + Jump (pointer 3)
    const moveY = ms.cy - Math.max(24, ms.height * 0.42);
    emitTouch('down', 1, ms.cx, ms.cy);
    emitTouch('move', 1, ms.cx, moveY);
    emitTouch('down', 2, lp.cx - 48, lp.cy);
    for (let step = 1; step <= 24; step++) {
      await waitFrames(1);
      peakY = Math.max(peakY, readPlayer()?.position?.[1] ?? peakY);
      emitTouch('move', 2, lp.cx - 48 + step * 4, lp.cy);
      if (step === 3) emitTouch('down', 3, jp.cx, jp.cy);
      if (step === 9) emitTouch('up', 3, jp.cx, jp.cy);
      if (step === 12) await captureFrame('02a-jump-midair');
    }
    emitTouch('up', 1, ms.cx, moveY);
    emitTouch('up', 2, lp.cx + 48, lp.cy);
    for (let w = 0; w < 60; w++) {
      await waitFrames(1);
      const cur = readPlayer();
      peakY = Math.max(peakY, cur?.position?.[1] ?? peakY);
      if (w >= 8 && cur?.grounded === true) break;
    }
    await waitFrames(2);
    await captureFrame('02b-after-move-look-jump');
    checkpoints.afterMoveLookJump = {
      frame: totalSceneFrames,
      peakY: Number(peakY.toFixed(4)),
      jumpDeltaY: Number((peakY - spawnY).toFixed(4)),
      player: readPlayer(),
    };
    flush('script-after-move-look-jump', true);
    const tf = readUiControls()?.parts?.transform?.logical;
    if (tf) {
      emitTouch('down', 1, tf.cx, tf.cy);
      await waitFrames(2);
      emitTouch('up', 1, tf.cx, tf.cy);
      // Transform takes 4.0s simulated time (up to ~480 frames at 120Hz or ~40 frames at 10Hz)
      for (let w = 0; w < 540 && readPlayer()?.mode !== 'truck'; w++) await waitFrames(1);
      await waitFrames(2);
      await captureFrame('03a-transformed-truck');
      emitTouch('down', 1, ms.cx, ms.cy);
      for (let step = 1; step <= 36; step++) {
        emitTouch('move', 1, ms.cx + (step > 10 ? Math.max(18, ms.width * 0.3) : 0), moveY);
        await waitFrames(1);
      }
      emitTouch('up', 1, ms.cx, ms.cy);
      await waitFrames(4);
      let savedAtPosition = null;
      const sv = readUiControls()?.parts?.['save-checkpoint']?.logical;
      if (sv) {
        emitTouch('down', 1, sv.cx, sv.cy);
        await waitFrames(2);
        emitTouch('up', 1, sv.cx, sv.cy);
        savedAtPosition = readPlayer()?.position ?? null;
        for (let w = 0; w < 90 && readUiControls()?.parts?.['checkpoint-status']?.text !== 'Checkpoint saved'; w++) {
          await waitFrames(1);
        }
        await waitFrames(3);
      }
      await captureFrame('03b-driven-checkpoint-saved');
      const finalPlayer = readPlayer();
      checkpoints.afterTransformDrive = { frame: totalSceneFrames, player: finalPlayer };
      checkpoints.afterTransformDriveSave = {
        frame: totalSceneFrames,
        checkpointStatus: readUiControls()?.parts?.['checkpoint-status']?.text ?? null,
        savedAtPosition,
        player: finalPlayer,
      };
      flush('script-after-transform-drive-save', true);
    }
  };
  return {
    onFrameSubmitted,
    onTouch(phase) { touchCount++; if (phase === 'up' || phase === 'cancel') flush('touch-' + phase, true); },
    onVisibility(vis) {
      if (vis) {
        resumeCount++;
        if (captureFrames) resumeCaptureTarget = totalSceneFrames + 12;
      } else {
        pauseCount++;
      }
      lastCompletedAtMs = null;
      flush(vis ? 'visibility-resume' : 'visibility-pause', true);
    },
    onSceneFrameCompleted() {
      const now = spi.nowMs();
      totalSceneFrames++;
      if (firstSceneFrameMs === null) firstSceneFrameMs = Number((now - bootAtMs).toFixed(2));
      if (inputOpenMs === null && ui.document.documentElement?.getAttribute('data-forgeax-input') === 'open') {
        inputOpenMs = Number((now - bootAtMs).toFixed(2));
      }
      if (lastCompletedAtMs !== null) {
        const dt = now - lastCompletedAtMs;
        if (dt > 0 && dt < 5000) {
          if (deltas.length >= 3600) deltas.shift();
          deltas.push(dt);
        }
      }
      lastCompletedAtMs = now;
      for (let i = frameWaiters.length - 1; i >= 0; i--) {
        if (totalSceneFrames >= frameWaiters[i].target) {
          const w = frameWaiters.splice(i, 1)[0];
          w.resolve();
        }
      }
      if (totalSceneFrames === 1 || totalSceneFrames === 60 || totalSceneFrames % 10 === 0) {
        flush('frame-' + totalSceneFrames, true);
      }
      if (resumeCaptureTarget > 0 && totalSceneFrames >= resumeCaptureTarget && platform.visible()) {
        resumeCaptureTarget = 0;
        checkpoints.foregroundResumed = { frame: totalSceneFrames, pauseCount, resumeCount, player: readPlayer() };
        void captureFrame('04-foreground-resumed');
      }
      if (totalSceneFrames >= 60 && inputOpenMs !== null && !scriptStarted) {
        const cpText = readUiControls()?.parts?.['checkpoint-status']?.text ?? '';
        if (cpText === 'Checkpoint restored') {
          scriptStarted = true;
          checkpoints.coldRestartRestored = { frame: totalSceneFrames, checkpointStatus: cpText, player: readPlayer() };
          flush('cold-restart-restored', true);
          void captureFrame('05-cold-restart-restored');
        } else if (touchScript || captureFrames) {
          scriptStarted = true;
          checkpoints.coldLaunch = { frame: totalSceneFrames, checkpointStatus: cpText, player: readPlayer() };
          flush('cold-launch-60', true);
          void (async () => {
            await captureFrame('01-cold-launch');
            if (touchScript) await runTouchScript();
          })();
        }
      }
    },
    flush,
  };
}
`;

function playerSource(
  facts: ProjectFacts,
  options: DevKitAppOptions,
  definition: EngineConfigurationDefinition,
  config: PlayerConfig,
  versions: HostVersions,
): string {
  const assembly = nativeHostSource(options, { target: 'player' }, facts.root);
  const loadingLabels = resolveLoadProgressLabels(options.loadingLabels);
  const windowOptions = JSON.stringify({
    title: config.title,
    width: config.width,
    height: config.height,
    ...(config.fullscreen ? { fullscreen: true } : {}),
    ...(config.presentMode === undefined ? {} : { presentMode: config.presentMode }),
  });
  return `import { decodeDocumentText } from '@forgeax/engine/codec';
import { createNativeRenderKernel, loadNativeCanvas2DBinding, loadNativeUiDocumentBinding } from '@forgeax/engine/render-kernel/native-cabi';
import { createNativeFileStore, createNativeFramePump, createNativeInput, createNativePackageFetcher, createNativePlatform, createNativePreferenceStorage, createNativeRecordStore, createNativeWindowRouter, createV8HostSpi, nativePackageUrl, nativeWindowDisplay } from '@forgeax/engine/platform-native';
import { ${STARTUP_PROGRESS_IMPORTS} } from '@forgeax/engine/types';
import { activate } from './player-game.ts';
${assembly.imports}

const spi = createV8HostSpi();
const hostArgs = Array.isArray(globalThis.__forgeaxHost?.args) ? globalThis.__forgeaxHost.args : [];
const mobileLabEnabled = hostArgs.includes('--mobile-lab');
const mobileLabTouchScript = hostArgs.includes('--mobile-lab-touch-script');
const mobileLabCaptureFrames = hostArgs.includes('--mobile-lab-capture-frames') || mobileLabTouchScript;
if (mobileLabEnabled) {
  try { spi.deleteData('mobile-lab-telemetry.json'); } catch {}
  if (hostArgs.includes('--mobile-lab-reset-saves')) {
    try { spi.deleteData('saves/slot-checkpoint.json'); } catch {}
    try { for (const f of spi.listData('screenshots')) spi.deleteData('screenshots/' + f); } catch {}
  }
  if (hostArgs.includes('--mobile-lab-reset-cache')) {
    try { for (const f of spi.listData('cache/runtime-packs-v1')) spi.deleteData('cache/runtime-packs-v1/' + f); } catch {}
  }
}
const hostExit = () => globalThis.__forgeaxHost?.requestExit?.();
const fetcher = createNativePackageFetcher(spi);
const wasm = name => ({ now: () => spi.nowMs(), readWasm: async () => spi.readAsset('wasm/' + name + '.wasm'), instantiate: async imports => WebAssembly.instantiate(spi.readAsset('wasm/' + name + '.wasm'), imports) });
const releases = [], lifetime = new AbortController();
let stop, activation, app, ready = false, appStarted = false, input, startup, initialStats = null, completedFrames = 0, configuration, exitCode = 0, lab = null;
const platforms = { win32: 'windows', darwin: 'macos', linux: 'linux', android: 'android', ios: 'ios' };
const deviceFacts = { platform: platforms[spi.platform] ?? 'unknown', runtime: 'native' };
const formatNativeDriver = s => { const g = typeof s?.adapterName === 'string' ? s.adapterName.trim() : '', d = typeof s?.adapterDriver === 'string' ? s.adapterDriver.trim() : '', i = typeof s?.adapterDriverInfo === 'string' ? s.adapterDriverInfo.trim() : '', base = d && g && d.toLowerCase() === g.toLowerCase() ? '' : d; if (!base) return i; if (!i || base.toLowerCase().includes(i.toLowerCase())) return base; if (i.toLowerCase().includes(base.toLowerCase())) return i; return base + ' (' + i + ')'; };
const receipt = fields => console.info(JSON.stringify({ schemaVersion: ${JSON.stringify(PLAYER_RECEIPT_SCHEMA)}, projectId: ${JSON.stringify(facts.id)}, platform: deviceFacts.platform, arch: spi.arch, ...fields }));
const preferences = createNativePreferenceStorage(spi, 'quality.json');
const cacheRecords = createNativeRecordStore(spi, 'cache/runtime-packs-v1', { maxBytes: 32 * 1024 * 1024 });
const runtimePackCache = { async read(key, signal) { return (await cacheRecords.read(key, signal)).unwrap(); }, async write(key, bytes, signal) { if (bytes.byteLength <= 32 * 1024 * 1024) (await cacheRecords.replace(key, bytes, signal)).unwrap(); } };
const saves = createRecordGameSaves(createNativeRecordStore(spi, 'saves', { fileName: slot => 'slot-' + slot + '.json' }));
const files = createNativeFileStore(spi, 'files-v1');
const store = createEngineConfigurationStore(preferences), definition = ${JSON.stringify(definition)};
function close() {
  if (stop) return stop;
  lab?.flush('exit', true);
  lifetime.abort(); app?.stop();
  return (stop = releaseNativePlayer(releases, 'Player cleanup failed').then(() => { receipt({ event: 'exit', exitCode, completedFrames }); }, error => { receipt({ event: 'exit', exitCode: 1, completedFrames }); throw error; }).finally(hostExit));
}
function fail(error) {
  console.error('ForgeaX Player game failed', error);
  exitCode = 1;
  if (appStarted && startup !== undefined && !mobileLabEnabled && !hostArgs.includes('--exit-on-error') && initialStats?.adapterName !== 'mock') {
    ready = false;
    startup.fail(error);
    return;
  }
  void close().catch(cleanup => console.error(cleanup));
}
// The native Host does not construct Engine workers or a second render backend.
function validatePlayerStartup(plan) {
  const { execution, rendering } = plan.settings, backend = rendering?.renderBackend;
  const path = execution?.taskWorkers !== undefined ? 'execution.taskWorkers' : Object.values(execution?.workers ?? {}).includes(true) ? 'execution.workers' : backend !== undefined && backend !== 'auto' && backend !== 'webgpu' ? 'rendering.renderBackend' : undefined;
  return path === undefined ? ok(plan) : err(new EngineConfigurationError('configuration-domain-unavailable', { path, reason: 'The Player does not construct this service or backend for ' + plan.facts.platform + '. Select compatible settings in the target device profile.' }));
}
${releaseNativePlayerSource}${gameProjectionSource}${mobileLabHelperSource}
try {
  const kernel = value(createNativeRenderKernel({ window: ${windowOptions}, queueDisplaySubmission: deviceFacts.platform === 'android' }));
  releases.push(() => kernel.dispose());
  initialStats = value(kernel.getThreadStats());
  const isTouchDevice = deviceFacts.platform === 'android' || deviceFacts.platform === 'ios';
  if (isTouchDevice) {
    const gpu = initialStats;
    if (gpu?.adapterName) deviceFacts.gpuFamily = gpu.adapterName;
    const backend = { Gl: 'gles', Vulkan: 'vulkan', Metal: 'metal' }[gpu?.backendName];
    if (backend) deviceFacts.graphicsBackend = backend;
    if (Number.isSafeInteger(spi.observedLogicalCores) && spi.observedLogicalCores > 0) deviceFacts.logicalCores = spi.observedLogicalCores;
    if (Number.isFinite(spi.memoryGiB) && spi.memoryGiB > 0) deviceFacts.memoryGiB = spi.memoryGiB;
  }
  const plan = value(validatePlayerStartup(value(await prepareEngineStartup(definition, { readDeviceFacts: () => deviceFacts, store }))));
  const configured = projectEngineStartup(plan);
  const windowFacts = () => {
    const facts = value(kernel.getWindowFacts());
    return {
      width: facts.width,
      height: facts.height,
      scaleFactor: facts.scaleFactor,
      visible: facts.visible,
      ...(facts.fullscreen === undefined ? {} : { fullscreen: facts.fullscreen }),
      ...(typeof facts.safeAreaTop === 'number' ? { safeAreaTop: facts.safeAreaTop } : {}),
      ...(typeof facts.safeAreaRight === 'number' ? { safeAreaRight: facts.safeAreaRight } : {}),
      ...(typeof facts.safeAreaBottom === 'number' ? { safeAreaBottom: facts.safeAreaBottom } : {}),
      ...(typeof facts.safeAreaLeft === 'number' ? { safeAreaLeft: facts.safeAreaLeft } : {}),
    };
  };
  const pump = createNativeFramePump({
    poll: () => value(kernel.pollWindowEvents()),
    displayClock: spi.displayClock,
    ...(isTouchDevice ? {} : { requestRedraw: () => value(kernel.requestRedraw()) }),
    now: () => spi.nowMs(), fail,
  });
  const platform = createNativePlatform({ spi, initialDisplay: nativeWindowDisplay(windowFacts()), requestHostFrame: pump.requestHostFrame });
  releases.push(() => platform.dispose());
  const canFullscreen = windowFacts().fullscreen !== undefined;
  const router = createNativeWindowRouter({ platform, facts: windowFacts, input: (event, pixelRatio) => input?.accept(event, pixelRatio), close: () => void close().catch(fail), ...(canFullscreen ? { setFullscreen: next => value(kernel.setFullscreen(next)) } : {}) });
  releases.push(pump.start(router));
  const display = value(platform.display());
  const canvas = { width: display.drawingWidth, height: display.drawingHeight };
  const useNativeUi = typeof WebAssembly === 'undefined' || !spi.assetExists('wasm/ui.wasm') || initialStats.adapterName !== 'mock';
  const ui = await createBlitzUi({ ...(useNativeUi ? { native: value(loadNativeUiDocumentBinding()), nativeCanvas: value(loadNativeCanvas2DBinding()) } : { wasm: wasm('ui') }), html: ${JSON.stringify(nativeStartupDocument(facts.name, loadingLabels, versions, options.startupUi))}, font: spi.readAsset('ui-fonts/files/noto-sans-sc-latin-wght-normal.woff2'), fontFamily: 'Noto Sans SC Variable', width: display.drawingWidth, height: display.drawingHeight, pixelRatio: display.pixelRatio, resources: { baseUrl: nativePackageUrl, read: async (url, signal) => { const response = await fetcher(url, { signal }); if (!response.ok) throw new Error('Cannot read UI resource: ' + url); return new Uint8Array(await response.arrayBuffer()); } } });
  if (lifetime.signal.aborted) { ui.dispose(); throw lifetime.signal.reason; }
  releases.push(() => ui.dispose());
  const syncUiSafeArea = d => ui.setSafeAreaInsets({ top: d.safeArea.y, left: d.safeArea.x, right: Math.max(0, d.width - d.safeArea.x - d.safeArea.width), bottom: Math.max(0, d.height - d.safeArea.y - d.safeArea.height) });
  syncUiSafeArea(display);
  const readNativeEnvironment = () => {
    const liveStatsRes = kernel.getThreadStats();
    const s = liveStatsRes.ok ? liveStatsRes.value : initialStats;
    const os = spi.osVersion || deviceFacts.platform;
    const runtime = spi.v8Version ? 'Native (V8 ' + spi.v8Version + ')' : 'Native';
    return { os, device: spi.deviceModel || '', arch: spi.arch || '', runtime, backend: s?.backendName || 'Native', gpu: s?.adapterName || '', driver: formatNativeDriver(s) };
  };
  const host = { document: ui.document, events: ui.document, surface: () => canvas, now: () => platform.now().unwrap(), visible: () => platform.visible(), reducedMotion: false, reload: () => void close().catch(fail), environment: readNativeEnvironment };
  startup = ${hostStartupScript(true, 'host', loadingLabels, undefined, options.startupUi, versions)};
  const startupCover = ${options.startupUi?.loading === 'none' ? 'undefined' : 'startup'};
  ${startupProgressSource(options.loadingLabels)}
  releases.push(() => { startupProgress?.dispose(); startup.destroy(); });
  input = createNativeInput(ui.input, locked => value(kernel.setPointerLock(locked)), { setImeArea: area => value(kernel.setImeArea(area)), touchCapable: isTouchDevice });
  startup.bindInput(enabled => input.setInputAllowed(enabled));
  releases.push(() => input.detach());
  releases.push(spi.bridge.subscribe(ev => {
    if (ev.plugin !== 'forgeax.input' || ev.event !== 'touch' || !ev.payload || typeof ev.payload !== 'object') return;
    const p = ev.payload;
    const phase = p.action;
    if (phase !== 'down' && phase !== 'move' && phase !== 'up' && phase !== 'cancel') return;
    const pointerId = typeof p.pointerId === 'number' && Number.isFinite(p.pointerId) ? p.pointerId : 1;
    const curScale = value(platform.display()).pixelRatio || 1;
    const px = typeof p.x === 'number' && Number.isFinite(p.x) ? p.x : (typeof p.logicalX === 'number' && Number.isFinite(p.logicalX) ? p.logicalX * curScale : NaN);
    const py = typeof p.y === 'number' && Number.isFinite(p.y) ? p.y : (typeof p.logicalY === 'number' && Number.isFinite(p.logicalY) ? p.logicalY * curScale : NaN);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return;
    input?.accept({ kind: 'touch', phase, pointerId, x: px, y: py }, curScale);
    lab?.onTouch(phase);
  }));
  releases.push(value(platform.subscribe(event => {
    if (event.kind === 'surface-lost') void close().catch(fail);
    if (event.kind === 'display') { canvas.width = event.display.drawingWidth; canvas.height = event.display.drawingHeight; ui.resize(event.display.drawingWidth, event.display.drawingHeight, event.display.pixelRatio); syncUiSafeArea(event.display); input.refreshImeArea(); }
    if (event.kind === 'visibility') { if (!event.visible) input.clear(); startup.visibilityChanged(); lab?.onVisibility(event.visible); }
  })));
  const outputFormat = initialStats.surfaceFormat ?? 'rgba8unorm';
  ${assembly.graphics}
  if (lifetime.signal.aborted) { graphics.renderer.dispose(); throw lifetime.signal.reason; }
  releases.push(() => graphics.renderer.dispose());
  releases.push(graphics.renderer.subscribe(event => {
    if (event.kind !== 'state-changed' || event.current !== 'device-lost' || lifetime.signal.aborted) return;
    input.clear();
    void Promise.resolve().then(() => graphics.renderer.recover()).then(result => { if (!lifetime.signal.aborted && !result.ok) fail(result.error); }).catch(fail);
  }));
  ${assembly.catalog}
  ${assembly.world}
  lab = createMobileLabObserver({ enabled: mobileLabEnabled, touchScript: mobileLabTouchScript, captureFrames: mobileLabCaptureFrames, spi, projectId: ${JSON.stringify(facts.id)}, deviceFacts, plan, platform, kernel, renderer: graphics.renderer, ui, input, gameProjection });
  app = value(await createApp({
    ${assembly.app}
    sceneAdmission: () => ready ? 'scene' : 'ui-only',
    onFrameSubmitted: detail => { configuration?.observe('submitted', { ...detail, presentation: detail.receipt?.presentation }); startup.submitted(detail); lab?.onFrameSubmitted?.(detail.receipt); },
    onFrameCompleted: detail => {
      configuration?.observe('completed', detail);
      startup.enter(detail);
      if (ready && detail.presentation === 'ready') {
        lab?.onSceneFrameCompleted();
        if (completedFrames < 60 && ++completedFrames === 60) {
          const { capabilities, deviceInfo } = graphics.renderer.inspect({ fields: ['capabilities', 'deviceInfo'] });
          const stats = value(kernel.getThreadStats());
          const curDisplay = value(platform.display());
          receipt({
            event: 'completed',
            profile: plan.profileId,
            completedFrames: 60,
            frame: detail,
            backend: capabilities.backendKind,
            nativeBackend: stats.backendName ?? null,
            adapter: deviceInfo?.adapterInfo ?? (stats.adapterName ? { description: stats.adapterName } : null),
            surfaceFormat: stats.surfaceFormat ?? outputFormat,
            drawingBuffer: { width: curDisplay.drawingWidth, height: curDisplay.drawingHeight, pixelRatio: curDisplay.pixelRatio, safeArea: curDisplay.safeArea },
            quality: plan.preset,
            effectiveGroups: plan.effectiveGroups,
            qualityBudgets: plan.rendering.profile.quality,
            gameManifestSha256: null,
          });
        }
      }
    },
  }));
  if (lifetime.signal.aborted) { await app.dispose(); throw lifetime.signal.reason; }
  releases.push(async () => value(await app.dispose()));
  configuration = ${nativeConfigurationControlSource('definition', 'store')};
  Object.assign(app, { configuration });
  releases.push(async () => { configuration.dispose(); await preferences.flush(); });
  startup.bindSession(app.world.identity);
  releases.push(app.onError(error => { const fault = app.execution.report().fault; if (fault !== undefined && fault !== null) fail(error); }));
  releases.push(async () => (await activation?.catch(() => undefined))?.dispose());
  value(app.start()); appStarted = true; value(await graphics.initialization);
  lifetime.signal.throwIfAborted();
  const fullscreen = canFullscreen ? { read: () => Boolean(windowFacts().fullscreen), set: next => value(kernel.setFullscreen(Boolean(next))) } : undefined;
  activation = activate({ app, graphics, canvas, ui, input, wasm, gameProjection, saves, files, fullscreen, generation: 1, signal: lifetime.signal, active: () => !lifetime.signal.aborted });
  await activation; lifetime.signal.throwIfAborted();
  ready = true; startup.prepare(); startupProgress?.firstFrame();
} catch (error) { if (!lifetime.signal.aborted) fail(error); }
`;
}
