import {
  DEFAULT_LOAD_PROGRESS_LABELS,
  encodeBase64,
  type LoadProgressLabels,
} from '@forgeax/engine-types';

/** Embedded copy of packages/app/src/forgeax-logo.svg for data-URL and neutral host bundling. */
const FORGEAX_LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 323 313.539" role="img" aria-label="ForgeAX Engine logo">\n' +
  '  <title>ForgeAX Engine logo</title>\n' +
  '  <path fill="#e8692c" d="M323 313.539H0V0H323V313.539ZM274.162 214.046L262.889 202.772L251.968 213.692L263.241 224.967L258.291 229.918L228.788 229.927L228.791 253.206H172.164V268.649H228.791V282.859L220.092 276.371H209.809V291.815H214.968L220.587 296.005L220.815 296.174C230.564 303.177 244.234 296.223 244.234 284.141V268.649H303.435V253.206H244.234V245.365L264.69 245.358L274.162 235.887L285.43 247.154L296.35 236.233L285.082 224.967L296.678 213.371L285.757 202.451L274.162 214.046ZM136.1 172.771V298.25H151.543V172.771H136.1ZM20.2725 244.841V260.284H100.708V273.798C100.708 278.062 97.2499 281.52 92.9854 281.52H20.2725V296.963H92.9854C105.779 296.963 116.151 286.592 116.151 273.798V244.841H20.2725ZM172.164 276.371V291.815H203.052V276.371H172.164ZM250.669 276.371V291.815H303.435V276.371H250.669ZM172.164 230.041V245.484H222.034V230.041H172.164ZM20.2725 172.771V188.214H100.708V202.371C100.708 206.636 97.2499 210.093 92.9854 210.093H20.2725V225.536H92.9854C105.779 225.536 116.151 215.165 116.151 202.371V172.771H20.2725ZM172.164 206.231V221.676H236.513V206.231H172.164ZM182.46 172.771V177.919H172.164V193.362H182.46V199.153H197.903V193.362H210.773V199.153H226.217V193.362H236.513V177.919H226.217V172.771H210.773V177.919H197.903V172.771H182.46ZM243.591 172.771V199.153H259.034V193.362H303.435V177.919H259.034V172.771H243.591ZM172.164 19.5635V35.0078H226.821L214.627 76.5645C212.693 83.1571 217.636 89.7587 224.507 89.7588H244.218L232.528 129.6H172.164V145.043H303.435V129.6H248.623L260.972 87.5098C262.906 80.9171 257.963 74.3156 251.093 74.3154H231.383L242.845 35.251L242.015 35.0078H303.435V19.5635H172.164ZM151.543 124.438C111.742 96.2565 60.0733 96.2566 20.2725 124.438V144.698C57.2307 110.61 114.585 110.61 151.543 144.698V124.438ZM20.2725 56.8857V72.0078H151.543V56.8857H20.2725ZM20.2725 18.9199V35.6514H151.543V18.9199H20.2725Z"/>\n' +
  '</svg>\n';

const FORGEAX_LOGO_SOURCE = `data:image/svg+xml;base64,${encodeBase64(
  new TextEncoder().encode(FORGEAX_LOGO_SVG),
)}`;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Default Engine startup cover shared by browser, native, and WeChat hosts. */
export const STARTUP_COVER_STYLES =
  '#forgeax-loading{position:absolute;inset:0;z-index:2147483646;display:grid;overflow:auto;box-sizing:border-box;background:#07090d;color:#e6e6e6;font:15px/1.6 system-ui,sans-serif;text-align:center;opacity:1;transition:opacity 150ms ease}' +
  '#forgeax-loading[aria-hidden="true"],#forgeax-loading[data-fading="true"]{opacity:0;pointer-events:none}' +
  '#forgeax-loading-content{display:grid;grid-template-rows:minmax(12px,1fr) auto 1fr;align-items:start;justify-items:center;width:100%;min-height:100%;box-sizing:border-box;padding:0 clamp(16px,4vw,64px)}' +
  '#forgeax-loading-title{margin:0;max-width:100%;color:#f5f7fa;font-size:clamp(26px,4vw,38px);font-weight:600;letter-spacing:.01em;line-height:1.2;overflow-wrap:anywhere}' +
  '#forgeax-loading-footer{display:grid;grid-template-rows:1fr auto;justify-items:center;align-self:stretch;width:100%;padding-bottom:clamp(14px,6vh,52px)}' +
  '#forgeax-loading-recovery{display:flex;flex-direction:column;align-items:center;justify-content:flex-start;max-width:min(460px,100%)}' +
  '#forgeax-loading-slow{display:none;margin:16px 0 0;color:rgb(230 235 245 / 68%);font-size:13px;line-height:1.5}' +
  '#forgeax-loading-reload{display:none;margin:12px 0 12px}' +
  '#forgeax-loading-progress-content{width:100%;display:grid;gap:12px;text-align:left}' +
  '#forgeax-loading-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,3fr);align-items:center;column-gap:16px}' +
  '#forgeax-loading-brand{display:flex;align-items:center;gap:9px;min-width:0;white-space:nowrap}' +
  '#forgeax-loading-logo{display:block;flex:0 0 auto;width:28px;height:auto}' +
  '#forgeax-loading-brand-name{color:rgb(245 247 250 / 82%);font-size:16px;font-weight:600;letter-spacing:.02em;line-height:1}' +
  '#forgeax-loading-summary{display:flex;align-items:baseline;justify-content:flex-end;gap:10px;min-width:0;white-space:nowrap;font-size:13px;line-height:1.6}' +
  '#forgeax-loading-status,#forgeax-loading-meta{flex:0 0 auto;margin:0;color:rgb(230 235 245 / 62%)}' +
  '#forgeax-loading-meta{font-variant-numeric:tabular-nums}' +
  '#forgeax-loading-detail{flex:0 1 auto;min-width:1em;margin:0;overflow:hidden;color:rgb(230 235 245 / 42%)}' +
  '#forgeax-loading-detail:empty{display:none}' +
  '#forgeax-loading-progress{width:100%;height:3px;border-radius:2px;overflow:hidden;background:rgb(230 235 245 / 11%)}' +
  '#forgeax-loading-fill{width:0;height:100%;background:#c6764f;transition:width 200ms linear}' +
  '@media (max-width:600px){#forgeax-loading-row{column-gap:10px}#forgeax-loading-brand{gap:5px}#forgeax-loading-logo{width:18px}#forgeax-loading-brand-name{font-size:12px}#forgeax-loading-summary{gap:3px;font-size:clamp(8px,2.6vw,13px)}}' +
  '@media (max-width:360px){#forgeax-loading-brand{gap:4px}#forgeax-loading-logo{width:16px}#forgeax-loading-brand-name{font-size:10px}}' +
  '@media (prefers-reduced-motion:reduce){#forgeax-loading,#forgeax-loading-fill{transition:none}}';

/** Render the default startup cover with centered title, slow recovery below title, and bottom progress bar. */
export function renderStartupCover(
  title: string,
  labels: LoadProgressLabels = DEFAULT_LOAD_PROGRESS_LABELS,
  status = labels.phases['engine-code'] ?? labels.loading,
): string {
  return `    <div id="forgeax-loading" role="status" aria-live="polite" aria-atomic="true"><div id="forgeax-loading-content"><div aria-hidden="true"></div><h1 id="forgeax-loading-title">${escapeHtml(title)}</h1><div id="forgeax-loading-footer"><div id="forgeax-loading-recovery"><p id="forgeax-loading-slow">${escapeHtml(labels.slow)}</p><button id="forgeax-loading-reload" type="button">${escapeHtml(labels.reload)}</button></div><div id="forgeax-loading-progress-content"><div id="forgeax-loading-row"><div id="forgeax-loading-brand"><img id="forgeax-loading-logo" src="${escapeHtml(FORGEAX_LOGO_SOURCE)}" alt="" aria-hidden="true" /><span id="forgeax-loading-brand-name">ForgeAX</span></div><div id="forgeax-loading-summary"><p id="forgeax-loading-status">${escapeHtml(status)}</p><p id="forgeax-loading-detail"></p><p id="forgeax-loading-meta">0% · ${escapeHtml(labels.elapsed.replace('{seconds}', '0'))}</p></div></div><div id="forgeax-loading-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-labelledby="forgeax-loading-status"><div id="forgeax-loading-fill"></div></div></div></div></div></div>\n`;
}
