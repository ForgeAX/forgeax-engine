import {
  beginLoadSession,
  beginLoadWork,
  describeLoadProgress,
  endLoadSession,
  readLoadProgress,
  resolveLoadProgressLabels,
} from '@forgeax/engine-app';

const escapeHtml = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

export const SPONZA_STARTUP_COVER_STYLES = `
      #forgeax-loading{position:absolute;inset:0;z-index:2147483646;display:grid;place-items:center;overflow:auto;padding:24px;box-sizing:border-box;background:#07090d;color:#e6e6e6;font:15px/1.6 system-ui,sans-serif;text-align:center;opacity:1;transition:opacity 150ms ease}
      #forgeax-loading[aria-hidden="true"]{opacity:0;pointer-events:none}
      #forgeax-loading-content{position:absolute;inset:0}
      #forgeax-loading-brand{display:flex;align-items:center;gap:9px;min-width:0;white-space:nowrap}
      #forgeax-loading-brand-name{color:rgb(245 247 250 / 82%);font-size:16px;font-weight:600;letter-spacing:.02em;line-height:1}
      #forgeax-loading-title{position:absolute;top:50%;right:24px;left:24px;margin:0;color:#f5f7fa;font-size:clamp(26px,4vw,38px);font-weight:600;letter-spacing:.01em;line-height:1.2;overflow-wrap:anywhere;transform:translateY(-50%)}
      #forgeax-loading-progress-content{position:absolute;right:clamp(16px,4vw,64px);bottom:clamp(22px,6vh,52px);left:clamp(16px,4vw,64px);display:grid;gap:12px;text-align:left}
      #forgeax-loading-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,3fr);align-items:center;column-gap:16px}
      #forgeax-loading-summary{display:flex;align-items:baseline;justify-content:flex-end;gap:10px;min-width:0;white-space:nowrap;font-size:13px;line-height:1.6}
      #forgeax-loading-status,#forgeax-loading-meta{flex:0 0 auto;margin:0;color:rgb(230 235 245 / 62%)}
      #forgeax-loading-meta{font-variant-numeric:tabular-nums}
      #forgeax-loading-detail{flex:0 1 auto;min-width:1em;margin:0;overflow:hidden;color:rgb(230 235 245 / 42%)}
      #forgeax-loading-detail:empty,#forgeax-loading-slow,#forgeax-loading-reload{display:none}
      #forgeax-loading-progress{width:100%;height:3px;border-radius:2px;overflow:hidden;background:rgb(230 235 245 / 11%)}
      #forgeax-loading-fill{width:0;height:100%;background:#c6764f;transition:width 200ms linear}
`;

export function renderSponzaStartupCover(title, status = 'Preparing graphics') {
  return `<div id="forgeax-loading" role="status" aria-live="polite" aria-atomic="true"><div id="forgeax-loading-content"><h1 id="forgeax-loading-title">${escapeHtml(title)}</h1><div id="forgeax-loading-progress-content"><div id="forgeax-loading-row"><div id="forgeax-loading-brand"><span id="forgeax-loading-brand-name">ForgeAX</span></div><div id="forgeax-loading-summary"><p id="forgeax-loading-status">${escapeHtml(status)}</p><p id="forgeax-loading-detail"></p><p id="forgeax-loading-meta">0% · 0s</p></div></div><div id="forgeax-loading-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-labelledby="forgeax-loading-status"><div id="forgeax-loading-fill"></div></div><p id="forgeax-loading-slow"></p><button id="forgeax-loading-reload" type="button">Reload</button></div></div></div>\n`;
}

const stages = [
  { id: 'catalog', label: 'Read asset catalog', weight: 5 },
  { id: 'renderer', label: 'Initialize graphics and UI', weight: 10 },
  { id: 'scene-assets', label: 'Load Sponza assets', weight: 15 },
  { id: 'scene-setup', label: 'Set up the scene', weight: 5 },
  { id: 'scene-frame', label: 'Present first scene frame', weight: 15 },
  { id: 'field', label: 'Prepare Irradiance Field', weight: 25 },
  { id: 'screen-probe', label: 'Prepare Screen Probe', weight: 20 },
  { id: 'gi-frame', label: 'Complete first GI frame', weight: 5 },
];

export function createNativeSponzaStartup(mode, startedAt, now = () => performance.now()) {
  const selected = stages.filter(({ id }) =>
    mode === 'off' ? !['field', 'screen-probe', 'gi-frame'].includes(id) :
      mode !== 'screen-probe' ? id !== 'screen-probe' : true);
  const labels = resolveLoadProgressLabels({
    phases: Object.fromEntries(selected.map(({ id, label }) => [id, label])),
  });
  const timing = new Map();
  let outcome = 'loading';
  let finishedAt;
  beginLoadSession('startup', selected.map(({ id, weight }) => ({ id, weight, bounded: true })), { startedAt });

  function begin(id, at = now()) {
    if (timing.has(id) || !selected.some((stage) => stage.id === id)) return;
    timing.set(id, { start: at, complete: beginLoadWork(id), end: undefined });
  }

  function finish(id, at = now()) {
    const stage = timing.get(id);
    if (!stage || stage.end !== undefined) return;
    stage.end = at;
    stage.complete();
  }

  function snapshot() {
    const at = finishedAt ?? now();
    const elapsedMs = at - startedAt;
    return {
      outcome,
      elapsedMs,
      progress: describeLoadProgress({ ...readLoadProgress(), elapsedMs }, labels),
      stages: selected.map(({ id, label }) => {
        const stage = timing.get(id);
        return {
          id,
          label,
          state: stage === undefined ? 'pending' : stage.end !== undefined ? 'done' :
            outcome === 'loading' ? 'active' : 'interrupted',
          elapsedMs: stage === undefined ? undefined : (stage.end ?? at) - stage.start,
        };
      }),
    };
  }

  return {
    begin,
    finish,
    snapshot,
    get loading() { return outcome === 'loading'; },
    beginSceneFrames() {
      begin('scene-frame');
      begin('field');
      begin('screen-probe');
    },
    observeFrame({ presentationReady, qualified, gi }, drawStarted, at) {
      if (outcome !== 'loading') return;
      if (presentationReady) finish('scene-frame', at);
      if (gi?.active || gi?.state === 'ready') {
        finish('field', at);
        finish('screen-probe', at);
      }
      if (!qualified) return;
      finish('field', at);
      finish('screen-probe', at);
      begin('gi-frame', drawStarted);
      finish('gi-frame', at);
      outcome = 'ready';
      finishedAt = at;
      endLoadSession('startup');
    },
    stop(reason) {
      if (outcome !== 'loading') return;
      outcome = reason;
      finishedAt = now();
    },
    dispose() {
      endLoadSession('startup');
    },
  };
}
