import { TOPOLOGY_CSS, TOPOLOGY_SCRIPT } from './topology-view.js';
import type { ModularityMriReport } from './types.js';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function serializeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

const REPORT_CSS = `
:root {
  --bg: #0b0f17;
  --bg-panel: #111827;
  --bg-card: #161f31;
  --bg-deep: #0d1320;
  --bg-hover: #1e293b;
  --border: #263248;
  --border-bright: #3b4c6b;
  --text: #e6edf7;
  --text-dim: #94a3b8;
  --text-muted: #64748b;
  --blue: #38bdf8;
  --indigo: #818cf8;
  --emerald: #34d399;
  --amber: #fbbf24;
  --coral: #fb7185;
  --purple: #c084fc;
  --cyan: #22d3ee;
  --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
}
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0;
  background: var(--bg); color: var(--text);
  font-family: var(--sans); font-size: 13px; line-height: 1.5;
}
code, pre, .mono { font-family: var(--mono); }
.topbar {
  position: sticky; top: 0; z-index: 40;
  background: rgba(11, 15, 23, 0.94);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
  padding: 12px 24px;
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
}
.brand { display: flex; align-items: center; gap: 12px; }
.brand-mark {
  width: 34px; height: 34px; border-radius: 9px;
  background: linear-gradient(135deg, #0ea5e9, #6366f1 65%, #ec4899);
  display: grid; place-items: center;
  font-weight: 800; font-size: 13px; color: #fff;
  box-shadow: 0 0 18px rgba(56, 189, 248, 0.24);
}
.brand h1 { margin: 0; font-size: 16px; font-weight: 700; letter-spacing: -0.01em; }
.brand .sub { font-size: 11px; color: var(--text-dim); font-family: var(--mono); }
.meta-pills { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.tabs {
  display: flex; gap: 4px; padding: 0 24px;
  background: var(--bg-panel); border-bottom: 1px solid var(--border);
  overflow-x: auto;
}
.tab-btn {
  border: 0; background: transparent; color: var(--text-dim);
  padding: 11px 16px; font-size: 13px; font-weight: 600; cursor: pointer;
  border-bottom: 2px solid transparent; white-space: nowrap;
  transition: color .15s, border-color .15s;
}
.tab-btn:hover { color: var(--text); }
.tab-btn.active { color: var(--blue); border-bottom-color: var(--blue); }
.container { max-width: 1520px; margin: 0 auto; padding: 20px 24px 60px; }
.view { display: none; }
.view.active { display: block; }
.grid-4 { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.split-main {
  display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(320px, 1fr);
  gap: 16px; align-items: start;
}
@media (max-width: 1120px) {
  .grid-4, .grid-3, .grid-2, .split-main { grid-template-columns: 1fr; }
}
.card {
  background: var(--bg-card); border: 1px solid var(--border);
  border-radius: 12px; padding: 16px;
}
.card-title {
  margin: 0 0 10px; font-size: 14px; font-weight: 700;
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
}
.card-sub { font-size: 12px; color: var(--text-dim); margin: -6px 0 12px; }
.kpi-label {
  font-size: 11px; color: var(--text-dim);
  text-transform: uppercase; letter-spacing: 0.04em;
}
.kpi-num {
  font-size: 22px; font-weight: 800; font-family: var(--mono);
  letter-spacing: -0.02em; margin-top: 2px;
}
.kpi-note { font-size: 11.5px; color: var(--text-dim); margin-top: 4px; }
.badge {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 7px; border-radius: 999px;
  font-size: 11px; font-weight: 600; font-family: var(--mono); white-space: nowrap;
}
.b-core { background: rgba(56, 189, 248, 0.14); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.35); }
.b-used { background: rgba(52, 211, 153, 0.14); color: #6ee7b7; border: 1px solid rgba(52, 211, 153, 0.35); }
.b-leak { background: rgba(251, 113, 133, 0.16); color: #fda4af; border: 1px solid rgba(251, 113, 133, 0.45); }
.b-warn { background: rgba(251, 191, 36, 0.16); color: #fcd34d; border: 1px solid rgba(251, 191, 36, 0.4); }
.b-clean { background: rgba(100, 116, 139, 0.16); color: #94a3b8; border: 1px solid rgba(100, 116, 139, 0.35); }
.b-purple { background: rgba(192, 132, 252, 0.16); color: #d8b4fe; border: 1px solid rgba(192, 132, 252, 0.4); }
.stack-bar {
  height: 28px; border-radius: 7px; overflow: hidden; display: flex;
  background: var(--bg-deep); border: 1px solid var(--border);
}
.stack-seg {
  height: 100%; display: flex; align-items: center; justify-content: center;
  font-size: 10px; font-weight: 700; color: rgba(255, 255, 255, 0.94);
  overflow: hidden; white-space: nowrap;
  border-right: 1px solid rgba(11, 15, 23, 0.4);
}
.legend { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; font-size: 11.5px; color: var(--text-dim); }
.legend-item { display: inline-flex; align-items: center; gap: 6px; }
.swatch { width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
.callout {
  border-radius: 10px; padding: 12px 15px;
  border: 1px solid rgba(251, 113, 133, 0.45);
  background: linear-gradient(90deg, rgba(251, 113, 133, 0.12), rgba(15, 23, 42, 0.4));
}
.callout.ok {
  border-color: rgba(52, 211, 153, 0.4);
  background: linear-gradient(90deg, rgba(52, 211, 153, 0.1), rgba(15, 23, 42, 0.4));
}
.callout.info {
  border-color: rgba(56, 189, 248, 0.4);
  background: linear-gradient(90deg, rgba(56, 189, 248, 0.1), rgba(15, 23, 42, 0.4));
}
.callout h3 { margin: 0 0 4px; font-size: 13.5px; }
.callout p { margin: 0; color: var(--text-dim); font-size: 12px; }
.callout ul { margin: 6px 0 0; padding-left: 18px; font-size: 12px; color: #fecdd3; font-family: var(--mono); }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 12px; }
.seg {
  display: inline-flex; background: var(--bg-deep);
  border: 1px solid var(--border); border-radius: 8px; padding: 2px;
}
.seg button {
  border: 0; background: transparent; color: var(--text-dim);
  padding: 5px 10px; border-radius: 6px; font-size: 12px; font-weight: 600; cursor: pointer;
}
.seg button.active { background: #2563eb; color: #fff; }
.seg button:hover:not(.active) { color: var(--text); background: var(--bg-hover); }
.search-input, .select-input {
  background: var(--bg-panel); border: 1px solid var(--border); color: var(--text);
  padding: 6px 11px; border-radius: 7px; font-size: 12px;
}
.search-input { min-width: 220px; }
.search-input:focus, .select-input:focus { outline: none; border-color: var(--blue); }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th {
  text-align: left; padding: 8px 10px; color: var(--text-dim); font-weight: 600;
  border-bottom: 1px solid var(--border-bright); font-size: 11px;
  text-transform: uppercase; letter-spacing: 0.03em;
  position: sticky; top: 0; background: var(--bg-card); z-index: 2;
}
th.sortable { cursor: pointer; user-select: none; }
th.sortable:hover { color: var(--text); }
td {
  padding: 7px 10px; border-bottom: 1px solid rgba(38, 50, 72, 0.55);
  vertical-align: middle; word-break: break-word;
}
tr.clickable { cursor: pointer; transition: background .12s; }
tr.clickable:hover { background: var(--bg-hover); }
tr.selected { background: rgba(37, 99, 235, 0.24) !important; }
tr.warn-row { background: rgba(251, 113, 133, 0.09); }
.num { text-align: right; font-family: var(--mono); white-space: nowrap; }
.scroll-table {
  max-height: 540px; overflow: auto;
  border: 1px solid var(--border); border-radius: 8px;
}
.bar-inline { height: 7px; border-radius: 4px; background: #1e293b; overflow: hidden; min-width: 72px; }
.bar-inline > div { height: 100%; border-radius: 4px; }
.inspector { position: sticky; top: 72px; }
.chain-box {
  background: var(--bg-deep); border: 1px solid var(--border); border-radius: 8px;
  padding: 10px 12px; font-family: var(--mono); font-size: 11.5px;
  display: flex; flex-direction: column; gap: 6px;
}
.chain-step { display: flex; align-items: baseline; gap: 8px; word-break: break-all; }
.chain-arrow { color: var(--amber); font-weight: 700; flex-shrink: 0; }
.chip-grid { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  padding: 3px 8px; border-radius: 6px; font-family: var(--mono); font-size: 11px;
  border: 1px solid var(--border); background: var(--bg-deep); color: var(--text-dim);
  word-break: break-all;
}
.svg-frame {
  width: 100%; background: var(--bg-deep);
  border: 1px solid var(--border); border-radius: 10px; overflow: hidden;
}
.svg-frame svg { display: block; width: 100%; height: auto; }
.tm-cell { cursor: pointer; }
.tm-cell:hover rect { stroke: #fff; stroke-width: 2; }
.tm-cell.selected rect { stroke: #fff; stroke-width: 2.5; }
.pass-strip { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.pass-pill {
  padding: 4px 9px; border-radius: 6px; font-family: var(--mono); font-size: 11px; font-weight: 600;
  border: 1px solid rgba(56, 189, 248, 0.35); background: rgba(56, 189, 248, 0.12); color: #bae6fd;
}
.json-pre {
  background: var(--bg-deep); border: 1px solid var(--border); border-radius: 8px;
  padding: 12px; margin: 8px 0 0; max-height: 360px; overflow: auto;
  font-size: 11.5px; color: #cbd5e1; white-space: pre-wrap; word-break: break-word;
}
.detail-row {
  margin-top: 10px; padding: 10px 12px; border-radius: 8px;
  background: var(--bg-deep); border: 1px solid var(--border);
}
.mt-12 { margin-top: 12px; }
.mt-16 { margin-top: 16px; }
.mb-12 { margin-bottom: 12px; }
.dim { color: var(--text-dim); }
.muted { color: var(--text-muted); }
.empty-msg { padding: 20px; text-align: center; color: var(--text-dim); }
${TOPOLOGY_CSS}
`;

const REPORT_SCRIPT = `
(function () {
  var dataNode = document.getElementById('mri-data');
  var report = JSON.parse(dataNode ? dataNode.textContent : '{}');
  var CATEGORY_ORDER = ['js', 'wasm', 'asset', 'shader', 'font', 'html', 'other'];
  var CATEGORY_META = {
    js: { label: 'JS', color: '#38bdf8' },
    wasm: { label: 'WASM', color: '#818cf8' },
    asset: { label: 'Asset', color: '#34d399' },
    shader: { label: 'Shader', color: '#c084fc' },
    font: { label: 'Font', color: '#fbbf24' },
    html: { label: 'HTML', color: '#22d3ee' },
    other: { label: 'Other', color: '#64748b' }
  };
  var KIND_COLOR = {
    engine: '#38bdf8',
    npm: '#c084fc',
    project: '#34d399',
    virtual: '#94a3b8'
  };
  var SECTION_COLORS = [
    '#fb7185', '#818cf8', '#38bdf8', '#34d399', '#fbbf24', '#c084fc', '#22d3ee', '#64748b'
  ];

  var state = {
    tab: 'topology',
    topoDomain: 'all',
    topoStatus: 'all',
    topoQuery: '',
    topoShowEdges: true,
    topoShowTrace: true,
    topoSelected: null,
    topoUserFocused: false,
    topoHover: null,
    topoMatrixMode: 'diff',
    pkgUsage: 'all',
    pkgKind: 'all',
    pkgQuery: '',
    pkgSort: 'rawBytes',
    pkgDir: -1,
    selectedPkg: null,
    capStatus: 'all',
    capGroup: 'all',
    capQuery: '',
    selectedCap: null,
    treemapMode: 'files',
    selectedTm: null,
    fileCategory: 'all',
    fileQuery: '',
    fileSort: 'rawBytes',
    fileDir: -1,
    selectedFile: null
  };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
        var v = attrs[k];
        if (v === undefined || v === null || v === false) continue;
        if (k === 'className') node.className = String(v);
        else if (k === 'text') node.textContent = String(v);
        else if (k.indexOf('on') === 0 && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else node.setAttribute(k, String(v));
      }
    }
    if (children) {
      for (var i = 0; i < children.length; i++) {
        var child = children[i];
        if (child === undefined || child === null || child === false) continue;
        if (typeof child === 'string' || typeof child === 'number') node.appendChild(document.createTextNode(String(child)));
        else node.appendChild(child);
      }
    }
    return node;
  }

  function svgEl(tag, attrs, children) {
    var nsHolder = document.getElementById('svg-ns');
    var node = document.createElementNS(nsHolder.namespaceURI, tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
        var v = attrs[k];
        if (v === undefined || v === null) continue;
        node.setAttribute(k, String(v));
      }
    }
    if (children) {
      for (var i = 0; i < children.length; i++) {
        var child = children[i];
        if (child) node.appendChild(child);
      }
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n === 0) return '0 B';
    if (Math.abs(n) < 1024) return n + ' B';
    if (Math.abs(n) < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function fmtPct(part, total) {
    if (!total) return '0.0%';
    return ((part / total) * 100).toFixed(1) + '%';
  }

  function fmtNum(n) {
    return (Number(n) || 0).toLocaleString('en-US');
  }

  function makeKpi(label, value, note, color) {
    return el('div', { className: 'card' }, [
      el('div', { className: 'kpi-label', text: label }),
      el('div', { className: 'kpi-num', style: color ? 'color:' + color : undefined, text: value }),
      el('div', { className: 'kpi-note', text: note })
    ]);
  }

  function renderPullChain(container, title, subtitle, statusBadge, pullChain, emptyMessage, extraNodes) {
    clear(container);
    container.appendChild(el('div', { className: 'card-title' }, [
      el('span', { className: 'mono', text: title }),
      statusBadge
    ]));
    if (subtitle) container.appendChild(el('div', { className: 'card-sub', text: subtitle }));
    if (pullChain && Array.isArray(pullChain.hops) && pullChain.hops.length > 0) {
      var box = el('div', { className: 'chain-box' });
      box.appendChild(el('div', { style: 'display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:4px' }, [
        el('span', { className: 'dim', text: 'BFS Shortest Pull-in Chain' }),
        el('span', { className: 'badge ' + (pullChain.dynamic ? 'b-warn' : 'b-core'), text: pullChain.dynamic ? 'dynamic import' : 'static import' })
      ]));
      var hops = pullChain.hops;
      for (var i = 0; i < hops.length; i++) {
        box.appendChild(el('div', { className: 'chain-step' }, [
          el('span', { className: 'chain-arrow', text: i === 0 ? 'ENTRY' : '->' }),
          el('span', { text: hops[i] })
        ]));
      }
      if (hops[hops.length - 1] !== pullChain.target) {
        box.appendChild(el('div', { className: 'chain-step' }, [
          el('span', { className: 'chain-arrow', text: '->' }),
          el('span', { style: 'color:#6ee7b7;font-weight:700', text: pullChain.target })
        ]));
      }
      container.appendChild(box);
    } else if (pullChain) {
      container.appendChild(el('div', { className: 'chain-box' }, [
        el('div', { className: 'dim', text: 'Entry: ' + pullChain.entry }),
        el('div', { className: 'chain-step' }, [
          el('span', { className: 'chain-arrow', text: '->' }),
          el('span', { text: pullChain.target })
        ])
      ]));
    } else {
      container.appendChild(el('div', { className: 'detail-row dim', text: emptyMessage }));
    }
    if (extraNodes) {
      for (var j = 0; j < extraNodes.length; j++) container.appendChild(extraNodes[j]);
    }
  }

  function renderHeader() {
    var root = document.getElementById('header-meta');
    clear(root);
    root.appendChild(el('span', { className: 'badge b-core', text: 'target: ' + report.target }));
    root.appendChild(el('span', { className: 'badge b-purple', text: report.schemaVersion }));
    if (report.runtime) {
      root.appendChild(el('span', { className: 'badge b-used', text: 'runtime captured' }));
    } else {
      root.appendChild(el('span', { className: 'badge b-clean', text: 'static only' }));
    }
    document.getElementById('project-heading').textContent = 'ForgeAX Modularity MRI — ' + report.project.name;
    document.getElementById('project-sub').textContent = report.project.id + ' · ' + report.project.root + ' · ' + report.generatedAt;
  }

  function renderOverview() {
    var view = document.getElementById('view-overview');
    clear(view);
    var s = report.summary;
    var cat = s.byCategory;
    var assetsRaw = (cat.asset ? cat.asset.rawBytes : 0) + (cat.shader ? cat.shader.rawBytes : 0) + (cat.font ? cat.font.rawBytes : 0) + (cat.html ? cat.html.rawBytes : 0) + (cat.other ? cat.other.rawBytes : 0);
    var assetsGz = (cat.asset ? cat.asset.gzipBytes : 0) + (cat.shader ? cat.shader.gzipBytes : 0) + (cat.font ? cat.font.gzipBytes : 0) + (cat.html ? cat.html.gzipBytes : 0) + (cat.other ? cat.other.gzipBytes : 0);
    var assetsFiles = (cat.asset ? cat.asset.files : 0) + (cat.shader ? cat.shader.files : 0) + (cat.font ? cat.font.files : 0) + (cat.html ? cat.html.files : 0) + (cat.other ? cat.other.files : 0);

    var kpis1 = el('div', { className: 'grid-4' }, [
      makeKpi('Total Emitted', fmtBytes(s.totalRawBytes), fmtBytes(s.totalGzipBytes) + ' gzip · ' + fmtNum(s.totalFiles) + ' files', '#38bdf8'),
      makeKpi('JavaScript', fmtBytes(cat.js ? cat.js.rawBytes : 0), fmtBytes(cat.js ? cat.js.gzipBytes : 0) + ' gzip · ' + fmtNum(cat.js ? cat.js.files : 0) + ' files', '#7dd3fc'),
      makeKpi('WebAssembly', fmtBytes(cat.wasm ? cat.wasm.rawBytes : 0), fmtBytes(cat.wasm ? cat.wasm.gzipBytes : 0) + ' gzip · ' + fmtNum(cat.wasm ? cat.wasm.files : 0) + ' files', '#a5b4fc'),
      makeKpi('Assets & Other', fmtBytes(assetsRaw), fmtBytes(assetsGz) + ' gzip · ' + fmtNum(assetsFiles) + ' files', '#6ee7b7')
    ]);
    var kpis2 = el('div', { className: 'grid-4 mt-12' }, [
      makeKpi('Engine Packages', s.enginePackagesUsed + ' / ' + s.enginePackagesTotal, s.enginePackagesUnused + ' unused installed packages', '#38bdf8'),
      makeKpi('Fine Capabilities', s.capabilitiesBundled + ' bundled', s.capabilitiesPruned + ' pruned (0 B)', '#34d399'),
      makeKpi('Duplicate Warnings', String(s.duplicateModuleWarnings.length), s.duplicateModuleWarnings.length === 0 ? 'No duplicate heavy module groups' : 'Click Packages / Files to inspect', s.duplicateModuleWarnings.length === 0 ? '#34d399' : '#fb7185'),
      report.runtime
        ? makeKpi('Boot Wire', fmtBytes(report.runtime.bootWireRawBytes), fmtBytes(report.runtime.bootWireGzipBytes) + ' gzip · ' + fmtNum(report.runtime.requestCount) + ' requests', '#fbbf24')
        : makeKpi('Boot Wire', 'N/A', 'Not captured (re-run with --runtime)', '#94a3b8')
    ]);
    view.appendChild(kpis1);
    view.appendChild(kpis2);

    var warnCard = el('div', { className: 'callout mt-16 ' + (s.duplicateModuleWarnings.length === 0 ? 'ok' : '') });
    if (s.duplicateModuleWarnings.length === 0) {
      warnCard.appendChild(el('h3', { text: 'Duplicate Module Check: Clean' }));
      warnCard.appendChild(el('p', { text: 'Zero duplicate heavy module groups detected across emitted chunks.' }));
    } else {
      warnCard.appendChild(el('h3', { text: 'Duplicate Module Warnings (' + s.duplicateModuleWarnings.length + ')' }));
      var ul = el('ul');
      for (var w = 0; w < s.duplicateModuleWarnings.length; w++) {
        ul.appendChild(el('li', { text: s.duplicateModuleWarnings[w] }));
      }
      warnCard.appendChild(ul);
    }
    view.appendChild(warnCard);

    var catCard = el('div', { className: 'card mt-16' }, [
      el('div', { className: 'card-title', text: 'Artifact Category Breakdown (Raw Bytes)' }),
      el('div', { className: 'card-sub', text: 'Proportional share of every emitted file category in ' + report.target + ' output.' })
    ]);
    var bar = el('div', { className: 'stack-bar' });
    var legend = el('div', { className: 'legend' });
    var tbody = el('tbody');
    for (var i = 0; i < CATEGORY_ORDER.length; i++) {
      var key = CATEGORY_ORDER[i];
      var entry = cat[key] || { files: 0, rawBytes: 0, gzipBytes: 0 };
      var meta = CATEGORY_META[key];
      var share = s.totalRawBytes > 0 ? (entry.rawBytes / s.totalRawBytes) * 100 : 0;
      if (entry.rawBytes > 0) {
        bar.appendChild(el('div', {
          className: 'stack-seg',
          style: 'width:' + share.toFixed(3) + '%;background:' + meta.color,
          title: meta.label + ': ' + fmtBytes(entry.rawBytes) + ' (' + share.toFixed(1) + '%)',
          text: share >= 6 ? meta.label + ' ' + share.toFixed(0) + '%' : ''
        }));
      }
      legend.appendChild(el('span', { className: 'legend-item' }, [
        el('span', { className: 'swatch', style: 'background:' + meta.color }),
        document.createTextNode(meta.label + ' · ' + fmtBytes(entry.rawBytes))
      ]));
      tbody.appendChild(el('tr', null, [
        el('td', null, [
          el('span', { className: 'swatch', style: 'background:' + meta.color + ';margin-right:8px;vertical-align:middle' }),
          document.createTextNode(meta.label)
        ]),
        el('td', { className: 'num', text: fmtNum(entry.files) }),
        el('td', { className: 'num', text: fmtBytes(entry.rawBytes) }),
        el('td', { className: 'num', text: fmtBytes(entry.gzipBytes) }),
        el('td', { className: 'num', text: fmtPct(entry.rawBytes, s.totalRawBytes) })
      ]));
    }
    catCard.appendChild(bar);
    catCard.appendChild(legend);
    catCard.appendChild(el('div', { className: 'mt-12' }, [
      el('table', null, [
        el('thead', null, [el('tr', null, [
          el('th', { text: 'Category' }),
          el('th', { className: 'num', text: 'Files' }),
          el('th', { className: 'num', text: 'Raw' }),
          el('th', { className: 'num', text: 'Gzip' }),
          el('th', { className: 'num', text: 'Raw Share' })
        ])]),
        tbody
      ])
    ]));
    view.appendChild(catCard);

    var topRow = el('div', { className: 'grid-2 mt-16' });
    var topPkgCard = el('div', { className: 'card' }, [
      el('div', { className: 'card-title', text: 'Largest Attributed Packages' })
    ]);
    var topPkgs = report.packages.filter(function (p) { return p.used; }).slice().sort(function (a, b) { return b.rawBytes - a.rawBytes; }).slice(0, 8);
    if (topPkgs.length === 0) {
      topPkgCard.appendChild(el('div', { className: 'empty-msg', text: 'No bundled packages recorded.' }));
    } else {
      var pt = el('tbody');
      var maxPkg = topPkgs[0].rawBytes || 1;
      for (var p = 0; p < topPkgs.length; p++) {
        (function (pkg) {
          pt.appendChild(el('tr', {
            className: 'clickable',
            onClick: function () {
              state.selectedPkg = pkg.name;
              switchTab('packages');
            }
          }, [
            el('td', { className: 'mono', text: pkg.name }),
            el('td', { style: 'width:110px' }, [
              el('div', { className: 'bar-inline' }, [
                el('div', { style: 'width:' + Math.max(2, (pkg.rawBytes / maxPkg) * 100).toFixed(1) + '%;background:' + (KIND_COLOR[pkg.kind] || '#38bdf8') })
              ])
            ]),
            el('td', { className: 'num', text: fmtBytes(pkg.rawBytes) })
          ]));
        })(topPkgs[p]);
      }
      topPkgCard.appendChild(el('table', null, [pt]));
    }
    var topFileCard = el('div', { className: 'card' }, [
      el('div', { className: 'card-title', text: 'Largest Emitted Files' })
    ]);
    var topFiles = report.files.slice().sort(function (a, b) { return b.rawBytes - a.rawBytes; }).slice(0, 8);
    if (topFiles.length === 0) {
      topFileCard.appendChild(el('div', { className: 'empty-msg', text: 'No emitted files recorded.' }));
    } else {
      var ft = el('tbody');
      var maxFile = topFiles[0].rawBytes || 1;
      for (var f = 0; f < topFiles.length; f++) {
        (function (file) {
          var meta = CATEGORY_META[file.category] || CATEGORY_META.other;
          ft.appendChild(el('tr', {
            className: 'clickable',
            onClick: function () {
              state.selectedFile = file.path;
              switchTab('files');
            }
          }, [
            el('td', { className: 'mono', text: file.path }),
            el('td', { style: 'width:110px' }, [
              el('div', { className: 'bar-inline' }, [
                el('div', { style: 'width:' + Math.max(2, (file.rawBytes / maxFile) * 100).toFixed(1) + '%;background:' + meta.color })
              ])
            ]),
            el('td', { className: 'num', text: fmtBytes(file.rawBytes) })
          ]));
        })(topFiles[f]);
      }
      topFileCard.appendChild(el('table', null, [ft]));
    }
    topRow.appendChild(topPkgCard);
    topRow.appendChild(topFileCard);
    view.appendChild(topRow);
  }

  function renderPackages() {
    var view = document.getElementById('view-packages');
    clear(view);
    var toolbar = el('div', { className: 'toolbar' });
    var usageSeg = el('div', { className: 'seg' });
    [['all', 'All'], ['used', 'Used'], ['unused', 'Unused']].forEach(function (pair) {
      usageSeg.appendChild(el('button', {
        className: state.pkgUsage === pair[0] ? 'active' : '',
        text: pair[1],
        onClick: function () { state.pkgUsage = pair[0]; renderPackages(); }
      }));
    });
    var kindSeg = el('div', { className: 'seg' });
    [['all', 'All Kinds'], ['engine', 'Engine'], ['npm', 'npm'], ['project', 'Project'], ['virtual', 'Virtual']].forEach(function (pair) {
      kindSeg.appendChild(el('button', {
        className: state.pkgKind === pair[0] ? 'active' : '',
        text: pair[1],
        onClick: function () { state.pkgKind = pair[0]; renderPackages(); }
      }));
    });
    var search = el('input', {
      className: 'search-input',
      type: 'search',
      placeholder: 'Search package name...',
      value: state.pkgQuery,
      onInput: function (e) { state.pkgQuery = e.target.value; renderPackagesTableOnly(); }
    });
    toolbar.appendChild(usageSeg);
    toolbar.appendChild(kindSeg);
    toolbar.appendChild(search);
    view.appendChild(toolbar);

    var split = el('div', { className: 'split-main' });
    var listCard = el('div', { className: 'card', id: 'pkg-list-card' });
    var inspector = el('div', { className: 'card inspector', id: 'pkg-inspector' });
    split.appendChild(listCard);
    split.appendChild(inspector);
    view.appendChild(split);
    renderPackagesTableOnly();
  }

  function renderPackagesTableOnly() {
    var listCard = document.getElementById('pkg-list-card');
    var inspector = document.getElementById('pkg-inspector');
    if (!listCard || !inspector) return;
    clear(listCard);
    var q = state.pkgQuery.trim().toLowerCase();
    var filtered = report.packages.filter(function (p) {
      if (state.pkgUsage === 'used' && !p.used) return false;
      if (state.pkgUsage === 'unused' && p.used) return false;
      if (state.pkgKind !== 'all' && p.kind !== state.pkgKind) return false;
      if (q && p.name.toLowerCase().indexOf(q) === -1) return false;
      return true;
    }).slice().sort(function (a, b) {
      var k = state.pkgSort;
      if (k === 'name') return a.name.localeCompare(b.name) * state.pkgDir;
      return ((a[k] || 0) - (b[k] || 0)) * state.pkgDir || a.name.localeCompare(b.name);
    });
    var maxBytes = 1;
    for (var i = 0; i < filtered.length; i++) if (filtered[i].rawBytes > maxBytes) maxBytes = filtered[i].rawBytes;

    listCard.appendChild(el('div', { className: 'card-title' }, [
      el('span', { text: 'Packages (' + filtered.length + ' / ' + report.packages.length + ')' }),
      el('span', { className: 'dim', style: 'font-size:11.5px;font-weight:400', text: 'Click a row to inspect its pull-in chain' })
    ]));

    function sortHeader(label, key, isNum) {
      var arrow = state.pkgSort === key ? (state.pkgDir < 0 ? ' v' : ' ^') : '';
      return el('th', {
        className: 'sortable' + (isNum ? ' num' : ''),
        text: label + arrow,
        onClick: function () {
          if (state.pkgSort === key) state.pkgDir = -state.pkgDir;
          else { state.pkgSort = key; state.pkgDir = key === 'name' ? 1 : -1; }
          renderPackagesTableOnly();
        }
      });
    }

    var tbody = el('tbody');
    if (filtered.length === 0) {
      tbody.appendChild(el('tr', null, [el('td', { colSpan: 7, className: 'empty-msg', text: 'No packages match the current filter.' })]));
    } else {
      for (var j = 0; j < filtered.length; j++) {
        (function (pkg) {
          var selected = state.selectedPkg === pkg.name;
          tbody.appendChild(el('tr', {
            className: 'clickable' + (selected ? ' selected' : ''),
            onClick: function () { state.selectedPkg = pkg.name; renderPackagesTableOnly(); }
          }, [
            el('td', { className: 'mono', text: pkg.name }),
            el('td', null, [el('span', { className: 'badge ' + (pkg.kind === 'engine' ? 'b-core' : pkg.kind === 'npm' ? 'b-purple' : pkg.kind === 'project' ? 'b-used' : 'b-clean'), text: pkg.kind })]),
            el('td', null, [el('span', { className: 'badge ' + (pkg.used ? 'b-used' : 'b-clean'), text: pkg.used ? 'Used' : 'Unused' })]),
            el('td', { className: 'num', text: fmtNum(pkg.moduleCount) }),
            el('td', { style: 'width:110px' }, [
              el('div', { className: 'bar-inline' }, [
                el('div', { style: 'width:' + (pkg.rawBytes > 0 ? Math.max(2, (pkg.rawBytes / maxBytes) * 100) : 0).toFixed(1) + '%;background:' + (KIND_COLOR[pkg.kind] || '#38bdf8') })
              ])
            ]),
            el('td', { className: 'num', text: fmtBytes(pkg.rawBytes) }),
            el('td', { className: 'num', text: fmtBytes(pkg.gzipBytesEst) })
          ]));
        })(filtered[j]);
      }
    }
    listCard.appendChild(el('div', { className: 'scroll-table' }, [
      el('table', null, [
        el('thead', null, [el('tr', null, [
          sortHeader('Package', 'name', false),
          el('th', { text: 'Kind' }),
          el('th', { text: 'Status' }),
          sortHeader('Mods', 'moduleCount', true),
          el('th', { text: 'Size' }),
          sortHeader('Raw', 'rawBytes', true),
          sortHeader('Gzip Est', 'gzipBytesEst', true)
        ])]),
        tbody
      ])
    ]));

    var active = null;
    for (var k = 0; k < report.packages.length; k++) {
      if (report.packages[k].name === state.selectedPkg) { active = report.packages[k]; break; }
    }
    if (!active && filtered.length > 0) active = filtered[0];
    if (!active) {
      clear(inspector);
      inspector.appendChild(el('div', { className: 'empty-msg', text: 'Select a package to inspect.' }));
      return;
    }
    var extras = [];
    if (active.chunks && active.chunks.length > 0) {
      var chipGrid = el('div', { className: 'chip-grid' });
      for (var c = 0; c < active.chunks.length; c++) chipGrid.appendChild(el('span', { className: 'chip', text: active.chunks[c] }));
      extras.push(el('div', { className: 'mt-12' }, [
        el('div', { className: 'kpi-label mb-12', style: 'margin-bottom:6px', text: 'Emitted Chunks (' + active.chunks.length + ')' }),
        chipGrid
      ]));
    }
    renderPullChain(
      inspector,
      active.name,
      active.kind + ' · ' + fmtNum(active.moduleCount) + ' modules · ' + fmtBytes(active.rawBytes) + ' raw / ' + fmtBytes(active.gzipBytesEst) + ' gzip est',
      el('span', { className: 'badge ' + (active.used ? 'b-used' : 'b-clean'), text: active.used ? 'Used' : 'Unused (0 B)' }),
      active.pullChain,
      active.used ? 'No import chain captured for this package.' : 'Not bundled in this target output (0 B emitted).',
      extras
    );
  }

  function renderCapabilities() {
    var view = document.getElementById('view-capabilities');
    clear(view);
    var groupSet = {};
    for (var i = 0; i < report.capabilities.length; i++) groupSet[report.capabilities[i].group] = true;
    var groups = Object.keys(groupSet).sort();

    var toolbar = el('div', { className: 'toolbar' });
    var statusSeg = el('div', { className: 'seg' });
    [['all', 'All'], ['bundled', 'Bundled'], ['pruned', '0 B Pruned']].forEach(function (pair) {
      statusSeg.appendChild(el('button', {
        className: state.capStatus === pair[0] ? 'active' : '',
        text: pair[1],
        onClick: function () { state.capStatus = pair[0]; renderCapabilities(); }
      }));
    });
    var groupSel = el('select', {
      className: 'select-input',
      onChange: function (e) { state.capGroup = e.target.value; renderCapabilitiesTableOnly(); }
    });
    groupSel.appendChild(el('option', { value: 'all', selected: state.capGroup === 'all', text: 'All groups' }));
    for (var g = 0; g < groups.length; g++) {
      groupSel.appendChild(el('option', { value: groups[g], selected: state.capGroup === groups[g], text: groups[g] }));
    }
    var search = el('input', {
      className: 'search-input',
      type: 'search',
      placeholder: 'Search capability...',
      value: state.capQuery,
      onInput: function (e) { state.capQuery = e.target.value; renderCapabilitiesTableOnly(); }
    });
    toolbar.appendChild(statusSeg);
    toolbar.appendChild(groupSel);
    toolbar.appendChild(search);
    view.appendChild(toolbar);

    var split = el('div', { className: 'split-main' });
    split.appendChild(el('div', { className: 'card', id: 'cap-list-card' }));
    split.appendChild(el('div', { className: 'card inspector', id: 'cap-inspector' }));
    view.appendChild(split);
    renderCapabilitiesTableOnly();
  }

  function renderCapabilitiesTableOnly() {
    var listCard = document.getElementById('cap-list-card');
    var inspector = document.getElementById('cap-inspector');
    if (!listCard || !inspector) return;
    clear(listCard);
    var q = state.capQuery.trim().toLowerCase();
    var filtered = report.capabilities.filter(function (c) {
      if (state.capStatus !== 'all' && c.status !== state.capStatus) return false;
      if (state.capGroup !== 'all' && c.group !== state.capGroup) return false;
      if (q && (c.id + ' ' + c.displayName + ' ' + c.group).toLowerCase().indexOf(q) === -1) return false;
      return true;
    }).slice().sort(function (a, b) {
      return (b.rawBytes - a.rawBytes) || (a.status === b.status ? a.displayName.localeCompare(b.displayName) : (a.status === 'bundled' ? -1 : 1));
    });
    var maxBytes = 1;
    for (var i = 0; i < filtered.length; i++) if (filtered[i].rawBytes > maxBytes) maxBytes = filtered[i].rawBytes;

    listCard.appendChild(el('div', { className: 'card-title' }, [
      el('span', { text: 'Fine Capabilities (' + filtered.length + ' / ' + report.capabilities.length + ')' }),
      el('span', { className: 'dim', style: 'font-size:11.5px;font-weight:400', text: 'Click a row to inspect why it was bundled' })
    ]));
    var tbody = el('tbody');
    if (filtered.length === 0) {
      tbody.appendChild(el('tr', null, [el('td', { colSpan: 6, className: 'empty-msg', text: 'No capabilities match the current filter.' })]));
    } else {
      for (var j = 0; j < filtered.length; j++) {
        (function (cap) {
          var selected = state.selectedCap === cap.id;
          tbody.appendChild(el('tr', {
            className: 'clickable' + (selected ? ' selected' : ''),
            onClick: function () { state.selectedCap = cap.id; renderCapabilitiesTableOnly(); }
          }, [
            el('td', null, [
              el('div', { style: 'font-weight:600', text: cap.displayName }),
              el('div', { className: 'mono muted', style: 'font-size:11px', text: cap.id })
            ]),
            el('td', null, [el('span', { className: 'badge b-core', text: cap.group })]),
            el('td', null, [el('span', { className: 'badge ' + (cap.status === 'bundled' ? 'b-used' : 'b-clean'), text: cap.status === 'bundled' ? 'Bundled' : '0 B Pruned' })]),
            el('td', { className: 'num', text: fmtNum(cap.fileCount) }),
            el('td', { style: 'width:110px' }, [
              el('div', { className: 'bar-inline' }, [
                el('div', { style: 'width:' + (cap.rawBytes > 0 ? Math.max(2, (cap.rawBytes / maxBytes) * 100) : 0).toFixed(1) + '%;background:' + (cap.status === 'bundled' ? '#34d399' : '#64748b') })
              ])
            ]),
            el('td', { className: 'num', text: fmtBytes(cap.rawBytes) })
          ]));
        })(filtered[j]);
      }
    }
    listCard.appendChild(el('div', { className: 'scroll-table' }, [
      el('table', null, [
        el('thead', null, [el('tr', null, [
          el('th', { text: 'Capability' }),
          el('th', { text: 'Group' }),
          el('th', { text: 'Status' }),
          el('th', { className: 'num', text: 'Files' }),
          el('th', { text: 'Size' }),
          el('th', { className: 'num', text: 'Raw' })
        ])]),
        tbody
      ])
    ]));

    var active = null;
    for (var k = 0; k < report.capabilities.length; k++) {
      if (report.capabilities[k].id === state.selectedCap) { active = report.capabilities[k]; break; }
    }
    if (!active && filtered.length > 0) active = filtered[0];
    if (!active) {
      clear(inspector);
      inspector.appendChild(el('div', { className: 'empty-msg', text: 'Select a capability to inspect.' }));
      return;
    }
    renderPullChain(
      inspector,
      active.displayName,
      active.id + ' · group: ' + active.group + ' · ' + fmtNum(active.fileCount) + ' files · ' + fmtBytes(active.rawBytes),
      el('span', { className: 'badge ' + (active.status === 'bundled' ? 'b-used' : 'b-clean'), text: active.status === 'bundled' ? 'Bundled' : '0 B Pruned' }),
      active.pullChain,
      active.status === 'bundled' ? 'No import chain captured for this capability.' : 'Pruned cleanly from this build (0 B emitted).'
    );
  }

  function layoutTreemap(items, x, y, w, h, out) {
    if (items.length === 0 || w <= 0 || h <= 0) return;
    if (items.length === 1) {
      out.push({ item: items[0], x: x, y: y, w: w, h: h });
      return;
    }
    var total = 0;
    for (var i = 0; i < items.length; i++) total += items[i].value;
    if (total <= 0) return;
    var acc = 0;
    var splitIdx = 1;
    var half = total / 2;
    for (var j = 0; j < items.length - 1; j++) {
      acc += items[j].value;
      splitIdx = j + 1;
      if (acc >= half) break;
    }
    var left = items.slice(0, splitIdx);
    var right = items.slice(splitIdx);
    var ratio = acc / total;
    if (w >= h) {
      var lw = w * ratio;
      layoutTreemap(left, x, y, lw, h, out);
      layoutTreemap(right, x + lw, y, w - lw, h, out);
    } else {
      var lh = h * ratio;
      layoutTreemap(left, x, y, w, lh, out);
      layoutTreemap(right, x, y + lh, w, h - lh, out);
    }
  }

  function buildTreemapItems() {
    if (state.treemapMode === 'packages') {
      return report.packages
        .filter(function (p) { return p.used && p.rawBytes > 0; })
        .map(function (p) {
          return {
            id: 'pkg:' + p.name,
            label: p.name,
            value: p.rawBytes,
            color: KIND_COLOR[p.kind] || '#38bdf8',
            detail: p.kind + ' · ' + fmtNum(p.moduleCount) + ' modules · ' + fmtBytes(p.rawBytes) + ' raw / ' + fmtBytes(p.gzipBytesEst) + ' gzip est',
            pullChain: p.pullChain
          };
        })
        .sort(function (a, b) { return b.value - a.value; })
        .slice(0, 64);
    }
    return report.files
      .filter(function (f) { return f.rawBytes > 0; })
      .map(function (f) {
        var meta = CATEGORY_META[f.category] || CATEGORY_META.other;
        return {
          id: 'file:' + f.path,
          label: f.path,
          value: f.rawBytes,
          color: meta.color,
          detail: meta.label + ' · ' + fmtBytes(f.rawBytes) + ' raw / ' + fmtBytes(f.gzipBytes) + ' gzip',
          pullChain: null
        };
      })
      .sort(function (a, b) { return b.value - a.value; })
      .slice(0, 64);
  }

  function renderTreemap() {
    var view = document.getElementById('view-treemap');
    clear(view);

    var tmCard = el('div', { className: 'card' });
    var header = el('div', { className: 'card-title' }, [
      el('span', { text: 'Proportional Byte Treemap (Inline SVG)' })
    ]);
    var modeSeg = el('div', { className: 'seg' });
    [['files', 'Emitted Files'], ['packages', 'Packages']].forEach(function (pair) {
      modeSeg.appendChild(el('button', {
        className: state.treemapMode === pair[0] ? 'active' : '',
        text: pair[1],
        onClick: function () { state.treemapMode = pair[0]; state.selectedTm = null; renderTreemap(); }
      }));
    });
    header.appendChild(modeSeg);
    tmCard.appendChild(header);
    tmCard.appendChild(el('div', { className: 'card-sub', text: 'Top 64 positive-byte items rendered strictly offline as proportional SVG rectangles. Click any rectangle for details.' }));

    var items = buildTreemapItems();
    var svgW = 1000;
    var svgH = 380;
    var svg = svgEl('svg', { viewBox: '0 0 ' + svgW + ' ' + svgH, role: 'img', 'aria-label': 'Byte treemap' });
    var rects = [];
    layoutTreemap(items, 0, 0, svgW, svgH, rects);
    var totalTm = 0;
    for (var ti = 0; ti < items.length; ti++) totalTm += items[ti].value;
    var detailBox = el('div', { className: 'detail-row mt-12', id: 'tm-detail' });

    function updateTmDetail(item) {
      clear(detailBox);
      if (!item) {
        detailBox.appendChild(el('span', { className: 'dim', text: 'Click a treemap rectangle to inspect its exact byte share.' }));
        return;
      }
      detailBox.appendChild(el('div', { style: 'display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap' }, [
        el('strong', { className: 'mono', text: item.label }),
        el('span', { className: 'badge b-core', text: fmtBytes(item.value) + ' (' + fmtPct(item.value, totalTm) + ' of top 64)' })
      ]));
      detailBox.appendChild(el('div', { className: 'dim', style: 'margin-top:4px', text: item.detail }));
      if (item.pullChain && item.pullChain.hops && item.pullChain.hops.length > 0) {
        detailBox.appendChild(el('div', { className: 'mono muted', style: 'margin-top:4px;font-size:11px', text: 'Pull-in: ' + item.pullChain.hops.join(' -> ') + (item.pullChain.hops[item.pullChain.hops.length - 1] !== item.pullChain.target ? ' -> ' + item.pullChain.target : '') }));
      }
    }

    if (rects.length === 0) {
      svg.appendChild(svgEl('rect', { x: 0, y: 0, width: svgW, height: svgH, fill: '#0d1320' }));
      var emptyTxt = svgEl('text', { x: svgW / 2, y: svgH / 2, fill: '#94a3b8', 'font-size': 15, 'text-anchor': 'middle' });
      emptyTxt.textContent = 'No items with positive bytes in this view.';
      svg.appendChild(emptyTxt);
    } else {
      var defs = svgEl('defs');
      svg.appendChild(defs);
      for (var r = 0; r < rects.length; r++) {
        (function (node, idx) {
          var clipId = 'tm-clip-' + idx;
          var clip = svgEl('clipPath', { id: clipId });
          clip.appendChild(svgEl('rect', { x: node.x + 2, y: node.y + 2, width: Math.max(0, node.w - 4), height: Math.max(0, node.h - 4) }));
          defs.appendChild(clip);
          var g = svgEl('g', { class: 'tm-cell' + (state.selectedTm === node.item.id ? ' selected' : '') });
          var title = svgEl('title');
          title.textContent = node.item.label + ' — ' + fmtBytes(node.item.value) + ' (' + fmtPct(node.item.value, totalTm) + ')';
          g.appendChild(title);
          g.appendChild(svgEl('rect', {
            x: node.x, y: node.y, width: node.w, height: node.h,
            fill: node.item.color, 'fill-opacity': 0.86,
            stroke: '#0b0f17', 'stroke-width': 1.2
          }));
          if (node.w >= 64 && node.h >= 24) {
            var labelText = svgEl('text', {
              x: node.x + 6, y: node.y + 16,
              fill: '#0b0f17', 'font-size': 11, 'font-weight': 700,
              'font-family': 'ui-monospace, Menlo, monospace',
              'clip-path': 'url(#' + clipId + ')'
            });
            var baseName = node.item.label.split('/').pop() || node.item.label;
            labelText.textContent = baseName;
            g.appendChild(labelText);
          }
          if (node.w >= 64 && node.h >= 40) {
            var valText = svgEl('text', {
              x: node.x + 6, y: node.y + 31,
              fill: 'rgba(11,15,23,0.88)', 'font-size': 10, 'font-weight': 600,
              'font-family': 'ui-monospace, Menlo, monospace',
              'clip-path': 'url(#' + clipId + ')'
            });
            valText.textContent = fmtBytes(node.item.value);
            g.appendChild(valText);
          }
          g.addEventListener('click', function () {
            state.selectedTm = node.item.id;
            updateTmDetail(node.item);
            var prev = svg.querySelectorAll('.tm-cell.selected');
            for (var p = 0; p < prev.length; p++) prev[p].classList.remove('selected');
            g.classList.add('selected');
          });
          svg.appendChild(g);
        })(rects[r], r);
      }
    }
    var selectedItem = null;
    for (var si = 0; si < items.length; si++) if (items[si].id === state.selectedTm) selectedItem = items[si];
    updateTmDetail(selectedItem);
    tmCard.appendChild(el('div', { className: 'svg-frame' }, [svg]));
    tmCard.appendChild(detailBox);
    view.appendChild(tmCard);

    var wasmCard = el('div', { className: 'card mt-16' }, [
      el('div', { className: 'card-title', text: 'WebAssembly Binary Section Breakdown (' + report.wasm.length + ')' }),
      el('div', { className: 'card-sub', text: 'Sorted descending by section size. Debug name custom sections (custom (name)) are highlighted.' })
    ]);
    if (report.wasm.length === 0) {
      wasmCard.appendChild(el('div', { className: 'empty-msg', text: 'No WebAssembly files emitted in this build.' }));
    } else {
      for (var wf = 0; wf < report.wasm.length; wf++) {
        var wasm = report.wasm[wf];
        var sortedSections = wasm.sections.slice().sort(function (a, b) { return b.rawBytes - a.rawBytes; });
        var wBlock = el('div', { className: 'detail-row mt-12' });
        wBlock.appendChild(el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px' }, [
          el('strong', { className: 'mono', text: wasm.path }),
          el('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, [
            el('span', { className: 'badge b-core', text: fmtBytes(wasm.rawBytes) + ' raw / ' + fmtBytes(wasm.gzipBytes) + ' gzip' }),
            el('span', {
              className: 'badge ' + (wasm.debugNameBytes > 0 ? 'b-leak' : 'b-used'),
              text: wasm.debugNameBytes > 0 ? 'debug name: ' + fmtBytes(wasm.debugNameBytes) : 'debug name: 0 B (stripped)'
            })
          ])
        ]));
        var wSvg = svgEl('svg', { viewBox: '0 0 1000 26', role: 'img', 'aria-label': 'WASM sections bar' });
        var wx = 0;
        for (var ws = 0; ws < sortedSections.length; ws++) {
          var sec = sortedSections[ws];
          var isDebug = sec.name === 'custom (name)';
          var sw = wasm.rawBytes > 0 ? (sec.rawBytes / wasm.rawBytes) * 1000 : 0;
          if (sw <= 0) continue;
          var sg = svgEl('g');
          var st = svgEl('title');
          st.textContent = sec.name + ': ' + fmtBytes(sec.rawBytes) + ' (' + sec.sharePct.toFixed(1) + '%)';
          sg.appendChild(st);
          sg.appendChild(svgEl('rect', {
            x: wx, y: 0, width: sw, height: 26,
            fill: isDebug ? '#fb7185' : SECTION_COLORS[(ws + 1) % SECTION_COLORS.length],
            stroke: '#0b0f17', 'stroke-width': 0.8
          }));
          if (sw > 90) {
            var sl = svgEl('text', {
              x: wx + sw / 2, y: 17, fill: '#0b0f17',
              'font-size': 10.5, 'font-weight': 700, 'text-anchor': 'middle',
              'font-family': 'ui-monospace, Menlo, monospace'
            });
            sl.textContent = sec.name;
            sg.appendChild(sl);
          }
          wSvg.appendChild(sg);
          wx += sw;
        }
        wBlock.appendChild(el('div', { className: 'svg-frame', style: 'margin-bottom:10px' }, [wSvg]));
        var wBody = el('tbody');
        for (var rs = 0; rs < sortedSections.length; rs++) {
          var sEntry = sortedSections[rs];
          var debugRow = sEntry.name === 'custom (name)';
          wBody.appendChild(el('tr', { className: debugRow ? 'warn-row' : '' }, [
            el('td', { className: 'num', text: String(sEntry.id) }),
            el('td', { className: 'mono' }, [
              document.createTextNode(sEntry.name),
              debugRow ? el('span', { className: 'badge b-leak', style: 'margin-left:8px', text: 'debug symbols' }) : null
            ]),
            el('td', { className: 'num', text: fmtBytes(sEntry.rawBytes) }),
            el('td', { className: 'num', text: sEntry.sharePct.toFixed(1) + '%' })
          ]));
        }
        wBlock.appendChild(el('table', null, [
          el('thead', null, [el('tr', null, [
            el('th', { className: 'num', text: 'ID' }),
            el('th', { text: 'Section' }),
            el('th', { className: 'num', text: 'Raw Bytes' }),
            el('th', { className: 'num', text: 'Share' })
          ])]),
          wBody
        ]));
        wasmCard.appendChild(wBlock);
      }
    }
    view.appendChild(wasmCard);
  }

  function renderFilesAndRuntime() {
    var view = document.getElementById('view-files');
    clear(view);

    var rtCard = el('div', { className: 'card' });
    rtCard.appendChild(el('div', { className: 'card-title' }, [
      el('span', { text: 'Runtime Telemetry' }),
      el('span', { className: 'badge ' + (report.runtime ? 'b-used' : 'b-clean'), text: report.runtime ? 'captured' : 'not captured' })
    ]));
    if (!report.runtime) {
      rtCard.appendChild(el('div', { className: 'callout info' }, [
        el('h3', { text: 'Static Analysis Only' }),
        el('p', { text: 'Runtime boot wire bytes, console/page errors, plugin tree, and GPU render passes were omitted. Re-run with forgeax project analyze --runtime to capture them.' })
      ]));
    } else {
      var rt = report.runtime;
      rtCard.appendChild(el('div', { className: 'grid-4' }, [
        makeKpi('Boot Wire Raw', fmtBytes(rt.bootWireRawBytes), fmtNum(rt.requestCount) + ' HTTP requests', '#38bdf8'),
        makeKpi('Boot Wire Gzip', fmtBytes(rt.bootWireGzipBytes), fmtPct(rt.bootWireGzipBytes, rt.bootWireRawBytes) + ' of raw wire', '#818cf8'),
        makeKpi('Console Errors', String(rt.consoleErrors.length), rt.consoleErrors.length === 0 ? 'Clean boot' : 'See details below', rt.consoleErrors.length === 0 ? '#34d399' : '#fb7185'),
        makeKpi('Page Errors', String(rt.pageErrors.length), rt.pageErrors.length === 0 ? 'No uncaught errors' : 'See details below', rt.pageErrors.length === 0 ? '#34d399' : '#fb7185')
      ]));
      if (rt.consoleErrors.length > 0 || rt.pageErrors.length > 0) {
        var errList = el('ul');
        rt.consoleErrors.forEach(function (msg) { errList.appendChild(el('li', { text: '[console] ' + msg })); });
        rt.pageErrors.forEach(function (msg) { errList.appendChild(el('li', { text: '[page] ' + msg })); });
        rtCard.appendChild(el('div', { className: 'callout mt-12' }, [
          el('h3', { text: 'Runtime Errors' }),
          errList
        ]));
      }
      if (Array.isArray(rt.repeatedUrls) && rt.repeatedUrls.length > 0) {
        var repBody = el('tbody');
        rt.repeatedUrls.forEach(function (row) {
          repBody.appendChild(el('tr', null, [
            el('td', { className: 'mono', text: row.url }),
            el('td', { className: 'num', text: fmtNum(row.count) + 'x' }),
            el('td', { className: 'num', text: fmtBytes(row.unitBytes) }),
            el('td', { className: 'num', text: fmtBytes(row.totalRawBytes) }),
            el('td', { className: 'num', text: fmtBytes(row.repeatedRawBytes) })
          ]));
        });
        rtCard.appendChild(el('div', { className: 'mt-12' }, [
          el('div', { className: 'kpi-label', style: 'margin-bottom:6px', text: 'Repeated URLs (' + rt.repeatedUrls.length + ')' }),
          el('div', { className: 'scroll-table' }, [
            el('table', null, [
              el('thead', null, [el('tr', null, [
                el('th', { text: 'URL' }),
                el('th', { className: 'num', text: 'Requests' }),
                el('th', { className: 'num', text: 'File Size' }),
                el('th', { className: 'num', text: 'Total Wire' }),
                el('th', { className: 'num', text: 'Repeated' })
              ])]),
              repBody
            ])
          ])
        ]));
      }
      if (Array.isArray(rt.renderPasses) && rt.renderPasses.length > 0) {
        var strip = el('div', { className: 'pass-strip' });
        rt.renderPasses.forEach(function (pass) { strip.appendChild(el('span', { className: 'pass-pill', text: pass })); });
        rtCard.appendChild(el('div', { className: 'mt-12' }, [
          el('div', { className: 'kpi-label', style: 'margin-bottom:6px', text: 'Render Passes (' + rt.renderPasses.length + ')' }),
          strip
        ]));
      }
      if (rt.pluginTree !== undefined) {
        rtCard.appendChild(el('details', { className: 'mt-12', open: false }, [
          el('summary', { style: 'cursor:pointer;font-weight:600;color:#7dd3fc', text: 'Inspect Plugin Tree Snapshot (JSON)' }),
          el('pre', { className: 'json-pre', text: JSON.stringify(rt.pluginTree, null, 2) })
        ]));
      }
    }
    view.appendChild(rtCard);

    var filesCard = el('div', { className: 'card mt-16' });
    var toolbar = el('div', { className: 'toolbar' });
    var catSeg = el('div', { className: 'seg' });
    ['all'].concat(CATEGORY_ORDER).forEach(function (catKey) {
      catSeg.appendChild(el('button', {
        className: state.fileCategory === catKey ? 'active' : '',
        text: catKey === 'all' ? 'All' : (CATEGORY_META[catKey] ? CATEGORY_META[catKey].label : catKey),
        onClick: function () { state.fileCategory = catKey; renderFilesAndRuntime(); }
      }));
    });
    var search = el('input', {
      className: 'search-input',
      type: 'search',
      placeholder: 'Search emitted file path...',
      value: state.fileQuery,
      onInput: function (e) { state.fileQuery = e.target.value; renderFilesTableOnly(); }
    });
    toolbar.appendChild(catSeg);
    toolbar.appendChild(search);
    filesCard.appendChild(el('div', { className: 'card-title', text: 'Emitted Files' }));
    filesCard.appendChild(toolbar);
    filesCard.appendChild(el('div', { id: 'files-table-wrap' }));
    filesCard.appendChild(el('div', { id: 'file-detail-wrap' }));
    view.appendChild(filesCard);
    renderFilesTableOnly();
  }

  function renderFilesTableOnly() {
    var wrap = document.getElementById('files-table-wrap');
    var detailWrap = document.getElementById('file-detail-wrap');
    if (!wrap || !detailWrap) return;
    clear(wrap);
    clear(detailWrap);
    var q = state.fileQuery.trim().toLowerCase();
    var filtered = report.files.filter(function (f) {
      if (state.fileCategory !== 'all' && f.category !== state.fileCategory) return false;
      if (q && f.path.toLowerCase().indexOf(q) === -1) return false;
      return true;
    }).slice().sort(function (a, b) {
      var k = state.fileSort;
      if (k === 'path' || k === 'category') return String(a[k]).localeCompare(String(b[k])) * state.fileDir;
      return ((a[k] || 0) - (b[k] || 0)) * state.fileDir || a.path.localeCompare(b.path);
    });

    function sortHeader(label, key, isNum) {
      var arrow = state.fileSort === key ? (state.fileDir < 0 ? ' v' : ' ^') : '';
      return el('th', {
        className: 'sortable' + (isNum ? ' num' : ''),
        text: label + arrow,
        onClick: function () {
          if (state.fileSort === key) state.fileDir = -state.fileDir;
          else { state.fileSort = key; state.fileDir = key === 'path' || key === 'category' ? 1 : -1; }
          renderFilesTableOnly();
        }
      });
    }

    var totalRaw = report.summary.totalRawBytes || 1;
    var tbody = el('tbody');
    if (filtered.length === 0) {
      tbody.appendChild(el('tr', null, [el('td', { colSpan: 5, className: 'empty-msg', text: 'No emitted files match the current filter.' })]));
    } else {
      for (var i = 0; i < filtered.length; i++) {
        (function (file) {
          var meta = CATEGORY_META[file.category] || CATEGORY_META.other;
          var isSelected = state.selectedFile === file.path;
          tbody.appendChild(el('tr', {
            className: 'clickable' + (isSelected ? ' selected' : ''),
            onClick: function () { state.selectedFile = file.path; renderFilesTableOnly(); }
          }, [
            el('td', { className: 'mono' }, [
              document.createTextNode(file.path),
              file.isEntry ? el('span', { className: 'badge b-warn', style: 'margin-left:8px', text: 'entry' }) : null
            ]),
            el('td', null, [el('span', { className: 'badge b-core', style: 'border-color:' + meta.color, text: meta.label })]),
            el('td', { className: 'num', text: fmtBytes(file.rawBytes) }),
            el('td', { className: 'num', text: fmtBytes(file.gzipBytes) }),
            el('td', { className: 'num', text: fmtPct(file.rawBytes, totalRaw) })
          ]));
        })(filtered[i]);
      }
    }
    wrap.appendChild(el('div', { className: 'scroll-table' }, [
      el('table', null, [
        el('thead', null, [el('tr', null, [
          sortHeader('Path', 'path', false),
          sortHeader('Category', 'category', false),
          sortHeader('Raw', 'rawBytes', true),
          sortHeader('Gzip', 'gzipBytes', true),
          el('th', { className: 'num', text: 'Share' })
        ])]),
        tbody
      ])
    ]));

    if (state.selectedFile) {
      var found = null;
      for (var fi = 0; fi < report.files.length; fi++) {
        if (report.files[fi].path === state.selectedFile) { found = report.files[fi]; break; }
      }
      if (found && found.topModules && found.topModules.length > 0) {
        var modBody = el('tbody');
        found.topModules.forEach(function (m) {
          modBody.appendChild(el('tr', null, [
            el('td', { className: 'mono', text: m.id }),
            el('td', { className: 'num', text: fmtBytes(m.rawBytes) })
          ]));
        });
        detailWrap.appendChild(el('div', { className: 'detail-row mt-12' }, [
          el('div', { className: 'card-title', text: 'Top Modules in ' + found.path }),
          el('table', null, [
            el('thead', null, [el('tr', null, [el('th', { text: 'Module ID' }), el('th', { className: 'num', text: 'Raw Bytes' })])]),
            modBody
          ])
        ]));
      }
    }
  }

  ${TOPOLOGY_SCRIPT}

  function switchTab(next) {
    state.tab = next;
    var btns = document.querySelectorAll('.tab-btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].getAttribute('data-tab') === next);
    }
    var views = document.querySelectorAll('.view');
    for (var j = 0; j < views.length; j++) {
      views[j].classList.toggle('active', views[j].id === 'view-' + next);
    }
    if (next === 'topology') renderTopology();
    else if (next === 'overview') renderOverview();
    else if (next === 'packages') renderPackages();
    else if (next === 'capabilities') renderCapabilities();
    else if (next === 'treemap') renderTreemap();
    else if (next === 'files') renderFilesAndRuntime();
  }

  var tabBtns = document.querySelectorAll('.tab-btn');
  for (var t = 0; t < tabBtns.length; t++) {
    (function (btn) {
      btn.addEventListener('click', function () { switchTab(btn.getAttribute('data-tab')); });
    })(tabBtns[t]);
  }
  renderHeader();
  switchTab('topology');
})();
`;

/** Render a self-contained offline interactive HTML report from a `forgeax-modularity-mri/1` JSON report. */
export function renderModularityMriHtml(report: ModularityMriReport): string {
  const title = escapeHtml(`ForgeAX Modularity MRI — ${report.project.name}`);
  const payload = serializeJsonForScript(report);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <div class="brand-mark">FX</div>
    <div>
      <h1 id="project-heading">${title}</h1>
      <div class="sub" id="project-sub">${escapeHtml(report.project.id)} · ${escapeHtml(report.project.root)}</div>
    </div>
  </div>
  <div class="meta-pills" id="header-meta"></div>
</header>
<nav class="tabs" aria-label="MRI report views">
  <button class="tab-btn active" data-tab="topology" type="button">Engine Topology</button>
  <button class="tab-btn" data-tab="overview" type="button">Overview</button>
  <button class="tab-btn" data-tab="packages" type="button">Packages</button>
  <button class="tab-btn" data-tab="capabilities" type="button">Capabilities</button>
  <button class="tab-btn" data-tab="treemap" type="button">Treemap &amp; WASM</button>
  <button class="tab-btn" data-tab="files" type="button">Files &amp; Runtime</button>
</nav>
<main class="container">
  <section class="view active" id="view-topology"></section>
  <section class="view" id="view-overview"></section>
  <section class="view" id="view-packages"></section>
  <section class="view" id="view-capabilities"></section>
  <section class="view" id="view-treemap"></section>
  <section class="view" id="view-files"></section>
</main>
<svg id="svg-ns" aria-hidden="true" width="0" height="0" style="position:absolute;pointer-events:none"></svg>
<script id="mri-data" type="application/json">${payload}</script>
<script>${REPORT_SCRIPT}</script>
</body>
</html>
`;
}
