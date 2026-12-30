/** Inline CSS and offline client renderer for the Architecture & Plugin Topology tab. */
export const TOPOLOGY_CSS = `
.grid-6 { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; }
@media (max-width: 1280px) { .grid-6 { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (max-width: 760px) { .grid-6 { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.topo-kpi {
  background: linear-gradient(180deg, rgba(22,31,49,0.98), rgba(13,19,32,0.96));
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 11px 13px;
}
.topo-kpi .kpi-num { font-size: 19px; margin-top: 3px; }
.topo-kpi .kpi-note { font-size: 11px; margin-top: 2px; }
.topo-split {
  display: grid;
  grid-template-columns: minmax(0, 1.8fr) minmax(320px, 390px);
  gap: 14px;
  align-items: start;
}
@media (max-width: 1180px) { .topo-split { grid-template-columns: 1fr; } }
.topo-stage {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: 12px;
  background: radial-gradient(circle at 20% 0%, rgba(56,189,248,0.06), transparent 45%), var(--bg-deep);
  border: 1px solid var(--border);
}
.topo-edges-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 4;
  overflow: visible;
}
.topo-band {
  position: relative;
  z-index: 2;
  background: rgba(17,24,39,0.88);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 12px;
}
.topo-band.l0-band {
  border-color: rgba(129,140,248,0.45);
  background: linear-gradient(180deg, rgba(99,102,241,0.10), rgba(17,24,39,0.92));
}
.topo-band.kernel-band {
  border-color: rgba(56,189,248,0.45);
  background: linear-gradient(180deg, rgba(14,165,233,0.10), rgba(17,24,39,0.92));
}
.topo-band-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.topo-band-title {
  font-size: 12.5px;
  font-weight: 700;
  letter-spacing: 0.01em;
  display: flex;
  align-items: center;
  gap: 8px;
}
.topo-dot {
  width: 9px;
  height: 9px;
  border-radius: 999px;
  display: inline-block;
  flex-shrink: 0;
}
.kernel-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
@media (max-width: 760px) { .kernel-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.domain-grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  position: relative;
  z-index: 2;
}
@media (max-width: 900px) { .domain-grid-2 { grid-template-columns: 1fr; } }
.plugin-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(186px, 1fr));
  gap: 8px;
}
.pkg-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.pnode {
  position: relative;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-top: 2px solid var(--border-bright);
  border-radius: 8px;
  padding: 8px 9px;
  text-align: left;
  cursor: pointer;
  color: var(--text);
  transition: transform 0.1s ease, border-color 0.12s ease, box-shadow 0.12s ease, opacity 0.12s ease;
  font-family: inherit;
  min-width: 0;
}
.pnode:hover {
  border-color: var(--blue);
  transform: translateY(-1px);
  z-index: 5;
}
.pnode.st-kernel { border-top-color: #38bdf8; background: rgba(14,165,233,0.10); }
.pnode.st-bundled-eager { border-top-color: #34d399; background: rgba(52,211,153,0.10); }
.pnode.st-bundled-lazy { border-top-color: #fbbf24; background: rgba(251,191,36,0.10); }
.pnode.st-pruned { border-top-color: #475569; background: rgba(15,23,42,0.75); }
.pnode.st-unsupported { border-top-color: #fb7185; background: rgba(251,113,133,0.10); border-color: rgba(251,113,133,0.35); }
.pnode.pkg-node {
  border-style: dashed;
  padding: 5px 8px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-family: var(--mono);
  background: rgba(15,23,42,0.72);
}
.pnode.pkg-node.pkg-used { border-style: solid; border-color: rgba(52,211,153,0.5); background: rgba(52,211,153,0.10); }
.pnode.pkg-node.pkg-kernel-used { border-style: solid; border-color: rgba(56,189,248,0.65); background: rgba(56,189,248,0.12); }
.pnode.is-selected {
  border-color: #fff !important;
  box-shadow: 0 0 0 2px rgba(56,189,248,0.55), 0 4px 16px rgba(0,0,0,0.4);
  z-index: 6;
}
.pnode.is-dep {
  border-color: #fbbf24 !important;
  box-shadow: 0 0 0 1px rgba(251,191,36,0.65);
  z-index: 5;
}
.pnode.is-rev {
  border-color: #38bdf8 !important;
  box-shadow: 0 0 0 1px rgba(56,189,248,0.65);
  z-index: 5;
}
.pnode.is-child {
  border-color: #34d399 !important;
  box-shadow: 0 0 0 1px rgba(52,211,153,0.6);
  z-index: 5;
}
.pnode.is-sibling {
  border-color: #c084fc !important;
  box-shadow: 0 0 0 1px rgba(192,132,252,0.75);
  z-index: 5;
}
.pnode.is-dimmed { opacity: 0.58; }
.pnode-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 6px;
}
.pnode-name {
  font-size: 11.5px;
  font-weight: 700;
  line-height: 1.25;
  word-break: break-word;
}
.pnode-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 3px;
  font-family: var(--mono);
  font-size: 10px;
  color: var(--text-dim);
}
.pnode-meta > span:last-child {
  white-space: nowrap;
  flex-shrink: 0;
}
.pnode-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  margin-top: 6px;
}
.cap-pill {
  padding: 1px 5px;
  border-radius: 4px;
  font-family: var(--mono);
  font-size: 9.5px;
  border: 1px solid rgba(100,116,139,0.4);
  background: rgba(15,23,42,0.85);
  color: #cbd5e1;
  white-space: nowrap;
}
.cap-pill.cap-missing {
  border-color: rgba(251,113,133,0.65);
  background: rgba(251,113,133,0.18);
  color: #fda4af;
}
.cap-pill.cap-group {
  border-color: rgba(192,132,252,0.55);
  background: rgba(192,132,252,0.16);
  color: #e9d5ff;
}
.cap-pill.cap-dep {
  border-color: rgba(251,191,36,0.5);
  background: rgba(251,191,36,0.14);
  color: #fde68a;
}
.badge-mini {
  padding: 1px 5px;
  border-radius: 999px;
  font-family: var(--mono);
  font-size: 9.5px;
  font-weight: 700;
  white-space: nowrap;
  flex-shrink: 0;
}
.st-b-kernel { background: rgba(56,189,248,0.18); color: #7dd3fc; border: 1px solid rgba(56,189,248,0.4); }
.st-b-bundled-eager { background: rgba(52,211,153,0.18); color: #6ee7b7; border: 1px solid rgba(52,211,153,0.42); }
.st-b-bundled-lazy { background: rgba(251,191,36,0.18); color: #fcd34d; border: 1px solid rgba(251,191,36,0.42); }
.st-b-pruned { background: rgba(100,116,139,0.16); color: #94a3b8; border: 1px solid rgba(100,116,139,0.35); }
.st-b-unsupported { background: rgba(251,113,133,0.2); color: #fda4af; border: 1px solid rgba(251,113,133,0.5); }
.topo-chip-btn {
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--border-bright);
  background: var(--bg-deep);
  color: #cbd5e1;
  font-family: var(--mono);
  font-size: 10.5px;
  cursor: pointer;
}
.topo-chip-btn:hover { border-color: var(--blue); color: #fff; }
.topo-chip-btn.warn { border-color: rgba(251,191,36,0.55); color: #fde68a; }
.topo-chip-btn.grp { border-color: rgba(192,132,252,0.55); color: #e9d5ff; }
.topo-chip-btn.kid { border-color: rgba(52,211,153,0.5); color: #6ee7b7; }
.topo-chip-btn.miss { border-color: rgba(251,113,133,0.5); color: #fda4af; }
.topo-kv {
  display: grid;
  grid-template-columns: 92px minmax(0, 1fr);
  gap: 4px 8px;
  font-size: 11.5px;
  margin-top: 8px;
}
.topo-kv .k { color: var(--text-muted); font-family: var(--mono); }
.topo-kv .v { overflow-wrap: anywhere; word-break: normal; font-family: var(--mono); color: #e2e8f0; }
.matrix-cards {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 10px;
}
@media (max-width: 1180px) { .matrix-cards { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (max-width: 720px) { .matrix-cards { grid-template-columns: 1fr; } }
.matrix-col {
  background: var(--bg-deep);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 11px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.matrix-col.active-target {
  border-color: rgba(56,189,248,0.75);
  box-shadow: inset 0 0 0 1px rgba(56,189,248,0.28);
}
.matrix-meter {
  height: 8px;
  border-radius: 999px;
  overflow: hidden;
  display: flex;
  background: #1e293b;
}
.matrix-cell-ok {
  color: #6ee7b7;
  font-family: var(--mono);
  font-weight: 700;
  text-align: center;
}
.matrix-cell-drop {
  color: #fda4af;
  font-family: var(--mono);
  font-size: 11px;
  text-align: center;
  background: rgba(251,113,133,0.10);
}
.toggle-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-deep);
  color: var(--text-dim);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.toggle-pill.active {
  border-color: var(--blue);
  color: #bae6fd;
  background: rgba(56,189,248,0.14);
}
.trace-btn {
  width: 100%;
  margin-top: 10px;
  padding: 7px 11px;
  border-radius: 7px;
  border: 1px solid rgba(56,189,248,0.5);
  background: rgba(56,189,248,0.14);
  color: #bae6fd;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.trace-btn:hover { background: rgba(56,189,248,0.24); }
.topo-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 14px;
  align-items: center;
  font-size: 11px;
  color: var(--text-dim);
  margin-bottom: 10px;
}
.topo-edge-line {
  width: 18px;
  height: 3px;
  border-radius: 2px;
  display: inline-block;
}
`;

/** Inline JS helper appended inside the self-contained HTML report IIFE. */
export const TOPOLOGY_SCRIPT = `
  var DOMAIN_ORDER = ['render', 'simulation', 'assets', 'app', 'platform', 'diagnostics'];
  var DOMAIN_META = {
    kernel: { label: 'Microkernel Core', color: '#38bdf8' },
    l0: { label: 'L0 Kernel-Level Plugins', color: '#818cf8' },
    render: { label: 'Render', color: '#818cf8' },
    simulation: { label: 'Simulation & Gameplay', color: '#34d399' },
    assets: { label: 'Assets & Codecs', color: '#fbbf24' },
    app: { label: 'App & Services', color: '#60a5fa' },
    platform: { label: 'Platform, Compat & XR', color: '#22d3ee' },
    diagnostics: { label: 'Dev & Diagnostics', color: '#c084fc' }
  };
  var STATUS_LABEL = {
    kernel: 'Kernel',
    'bundled-eager': 'Eager',
    'bundled-lazy': 'Lazy',
    pruned: '0 B Pruned',
    unsupported: 'Unsupported'
  };
  var MICROKERNEL_ROLES = {
    '@forgeax/engine-plugin': 'Cordis IoC + definePlugin',
    '@forgeax/engine-types': 'stateless closed unions',
    '@forgeax/engine-math': 'stateless numeric kernels'
  };
  var L0_PLUGIN_PACKAGES = [
    '@forgeax/engine-ecs',
    '@forgeax/engine-scene',
    '@forgeax/engine-assets-runtime',
    '@forgeax/engine-runtime',
    '@forgeax/engine-render-wasm',
    '@forgeax/engine-shader',
    '@forgeax/engine-render-kernel',
    '@forgeax/engine-render',
    '@forgeax/engine-app'
  ];
  var L0_PACKAGE_ROLES = {
    '@forgeax/engine-ecs': 'archetype ECS',
    '@forgeax/engine-scene': 'scene graph',
    '@forgeax/engine-assets-runtime': 'asset loader',
    '@forgeax/engine-runtime': 'world runtime',
    '@forgeax/engine-render-wasm': 'WASM backend',
    '@forgeax/engine-shader': 'WGSL library',
    '@forgeax/engine-render-kernel': 'slot host',
    '@forgeax/engine-render': 'render facade',
    '@forgeax/engine-app': 'app bootstrap'
  };
  var DOMAIN_PACKAGES = {
    render: ['@forgeax/engine-shader-compiler', '@forgeax/engine-ui', '@forgeax/engine-ui-blitz', '@forgeax/engine-vfx', '@forgeax/engine-vfx-compiler', '@forgeax/engine-font'],
    simulation: ['@forgeax/engine-animation', '@forgeax/engine-audio', '@forgeax/engine-geometry', '@forgeax/engine-input', '@forgeax/engine-modeling', '@forgeax/modeling-kernel', '@forgeax/engine-physics', '@forgeax/engine-physics-rapier3d', '@forgeax/engine-terrain', '@forgeax/engine-water'],
    assets: ['@forgeax/engine-codec', '@forgeax/engine-fbx', '@forgeax/engine-gltf', '@forgeax/engine-image', '@forgeax/engine-import', '@forgeax/engine-mesh-io', '@forgeax/engine-pack', '@forgeax/engine-vite-plugin-pack', '@forgeax/engine-vite-plugin-shader'],
    app: [],
    platform: ['@forgeax/engine-native-runtime', '@forgeax/engine-platform', '@forgeax/engine-platform-native', '@forgeax/engine-platform-wechat', '@forgeax/engine-three', '@forgeax/engine-xr'],
    diagnostics: ['@forgeax/engine', '@forgeax/engine-devkit', '@forgeax/engine-profiler', '@forgeax/engine-remote', '@forgeax/engine-rhi-debug', '@forgeax/engine-tool-runtime']
  };
  var KERNEL_ROLES = MICROKERNEL_ROLES;

  function pluginLane(p) {
    if (p.domain === 'kernel') return 'app';
    return p.domain;
  }

  var topoResizeBound = false;

  function shortPkgName(full) {
    if (full === '@forgeax/engine') return 'engine';
    if (full === '@forgeax/modeling-kernel') return 'modeling-kernel';
    return full.replace(/^@forgeax\\/engine-/, '');
  }

  function shortPluginSlug(id) {
    return id.replace(/^forgeax(?:\\.render\\.|[.:])/, '');
  }

  function getPkgMap() {
    var map = {};
    var pkgs = report.packages || [];
    for (var i = 0; i < pkgs.length; i++) map[pkgs[i].name] = pkgs[i];
    return map;
  }

  function activeTargetProfileId() {
    if (report.target === 'wechat') return 'wechat';
    if (report.target === 'native') return 'native-desktop';
    return 'browser-webgpu';
  }

  function getPluginIndex(arch) {
    var byId = {};
    var dependents = {};
    var byGroup = {};
    var plugins = arch.plugins || [];
    for (var i = 0; i < plugins.length; i++) {
      var p = plugins[i];
      byId[p.id] = p;
      dependents[p.id] = [];
      if (p.fallbackGroup) {
        if (!byGroup[p.fallbackGroup]) byGroup[p.fallbackGroup] = [];
        byGroup[p.fallbackGroup].push(p);
      }
    }
    for (var j = 0; j < plugins.length; j++) {
      var src = plugins[j];
      var deps = src.dependsOn || [];
      for (var d = 0; d < deps.length; d++) {
        if (dependents[deps[d]]) dependents[deps[d]].push(src.id);
      }
    }
    return { byId: byId, dependents: dependents, byGroup: byGroup };
  }

  function getRelatedSets(focusKey, idx) {
    var result = { deps: {}, revs: {}, kids: {}, sibs: {}, any: false };
    if (!focusKey || focusKey.indexOf('plugin:') !== 0) return result;
    var p = idx.byId[focusKey.slice(7)];
    if (!p) return result;
    (p.dependsOn || []).forEach(function (id) { result.deps[id] = true; result.any = true; });
    (idx.dependents[p.id] || []).forEach(function (id) { result.revs[id] = true; result.any = true; });
    if (p.isBundle || (p.children && p.children.length > 0)) {
      (p.children || []).forEach(function (id) { result.kids[id] = true; result.any = true; });
    }
    if (p.fallbackGroup && idx.byGroup[p.fallbackGroup]) {
      idx.byGroup[p.fallbackGroup].forEach(function (sib) {
        if (sib.id !== p.id) { result.sibs[sib.id] = true; result.any = true; }
      });
    }
    return result;
  }

  function makeTopoKpi(label, value, note, color) {
    return el('div', { className: 'topo-kpi' }, [
      el('div', { className: 'kpi-label', text: label }),
      el('div', { className: 'kpi-num', style: color ? 'color:' + color : undefined, text: value }),
      el('div', { className: 'kpi-note', text: note })
    ]);
  }

  function applyTopoHighlights(idx) {
    var focus = state.topoHover || (state.topoUserFocused ? state.topoSelected : null);
    var rel = getRelatedSets(focus, idx);
    var nodes = document.querySelectorAll('#topo-stage [data-topo-key]');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var key = node.getAttribute('data-topo-key');
      node.classList.remove('is-selected', 'is-dep', 'is-rev', 'is-child', 'is-sibling', 'is-dimmed');
      if (state.topoSelected === key) node.classList.add('is-selected');
      if (focus && focus.indexOf('plugin:') === 0 && key.indexOf('plugin:') === 0) {
        var pid = key.slice(7);
        var isFocus = key === focus;
        if (rel.deps[pid]) node.classList.add('is-dep');
        else if (rel.revs[pid]) node.classList.add('is-rev');
        else if (rel.kids[pid]) node.classList.add('is-child');
        else if (rel.sibs[pid]) node.classList.add('is-sibling');
        else if (!isFocus && rel.any) node.classList.add('is-dimmed');
      }
    }
    drawTopoEdges(focus, idx);
  }

  function createEdgeMarker(defs, id, color) {
    var marker = svgEl('marker', {
      id: id, viewBox: '0 0 10 10', refX: 8, refY: 5,
      markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse'
    });
    marker.appendChild(svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: color }));
    defs.appendChild(marker);
  }

  function appendCurve(svg, stageRect, fromEl, toEl, color, markerId, opacity, width, dash) {
    var a = fromEl.getBoundingClientRect();
    var b = toEl.getBoundingClientRect();
    var x1 = a.left - stageRect.left + a.width / 2;
    var y1 = a.top - stageRect.top + a.height / 2;
    var x2 = b.left - stageRect.left + b.width / 2;
    var y2 = b.top - stageRect.top + b.height / 2;
    var dx = x2 - x1;
    var dy = y2 - y1;
    var cx1 = x1 + dx * 0.25;
    var cy1 = y1 + (Math.abs(dy) < 28 ? -38 : dy * 0.15);
    var cx2 = x2 - dx * 0.25;
    var cy2 = y2 - (Math.abs(dy) < 28 ? 38 : dy * 0.15);
    svg.appendChild(svgEl('path', {
      d: 'M ' + x1.toFixed(1) + ' ' + y1.toFixed(1) + ' C ' + cx1.toFixed(1) + ' ' + cy1.toFixed(1) + ', ' + cx2.toFixed(1) + ' ' + cy2.toFixed(1) + ', ' + x2.toFixed(1) + ' ' + y2.toFixed(1),
      fill: 'none', stroke: color, 'stroke-width': width,
      'stroke-opacity': opacity,
      'stroke-dasharray': dash || undefined,
      'marker-end': markerId ? 'url(#' + markerId + ')' : undefined
    }));
  }

  function drawTopoEdges(focus, idx) {
    var svg = document.getElementById('topo-edges-svg');
    var stage = document.getElementById('topo-stage');
    if (!svg || !stage) return;
    clear(svg);
    if (!state.topoShowEdges) return;
    var stageRect = stage.getBoundingClientRect();
    if (stageRect.width === 0 || stageRect.height === 0) return;
    svg.setAttribute('viewBox', '0 0 ' + stageRect.width.toFixed(0) + ' ' + stageRect.height.toFixed(0));
    var defs = svgEl('defs');
    createEdgeMarker(defs, 'topo-arrow-dep', '#fbbf24');
    createEdgeMarker(defs, 'topo-arrow-rev', '#38bdf8');
    createEdgeMarker(defs, 'topo-arrow-kid', '#34d399');
    svg.appendChild(defs);

    var nodeEls = {};
    var domNodes = stage.querySelectorAll('[data-topo-key^="plugin:"]');
    for (var i = 0; i < domNodes.length; i++) {
      nodeEls[domNodes[i].getAttribute('data-topo-key').slice(7)] = domNodes[i];
    }

    var focusId = focus && focus.indexOf('plugin:') === 0 ? focus.slice(7) : null;
    if (focusId && nodeEls[focusId]) {
      var fp = idx.byId[focusId];
      if (!fp) return;
      (fp.dependsOn || []).forEach(function (depId) {
        if (nodeEls[depId]) appendCurve(svg, stageRect, nodeEls[focusId], nodeEls[depId], '#fbbf24', 'topo-arrow-dep', 0.95, 2.2);
      });
      (idx.dependents[focusId] || []).forEach(function (revId) {
        if (nodeEls[revId]) appendCurve(svg, stageRect, nodeEls[revId], nodeEls[focusId], '#38bdf8', 'topo-arrow-rev', 0.9, 1.9);
      });
      if ((fp.children || []).length > 0) {
        fp.children.forEach(function (kidId) {
          if (nodeEls[kidId]) appendCurve(svg, stageRect, nodeEls[focusId], nodeEls[kidId], '#34d399', 'topo-arrow-kid', 0.45, 1.3, '4 3');
        });
      }
      return;
    }

    var allPlugins = report.architecture ? report.architecture.plugins : [];
    for (var k = 0; k < allPlugins.length; k++) {
      var p = allPlugins[k];
      if (!nodeEls[p.id]) continue;
      var deps = p.dependsOn || [];
      for (var d = 0; d < deps.length; d++) {
        if (nodeEls[deps[d]]) {
          appendCurve(svg, stageRect, nodeEls[p.id], nodeEls[deps[d]], '#fbbf24', 'topo-arrow-dep', 0.28, 1.3);
        }
      }
    }
  }

  function makePluginNode(p, idx) {
    var missSet = {};
    (p.unsupportedCapabilities || []).forEach(function (c) { missSet[c] = true; });
    var pills = el('div', { className: 'pnode-pills' });
    (p.capabilities || []).forEach(function (cap) {
      pills.appendChild(el('span', { className: 'cap-pill' + (missSet[cap] ? ' cap-missing' : ''), text: cap }));
    });
    if (p.fallbackGroup) {
      pills.appendChild(el('span', { className: 'cap-pill cap-group', text: p.fallbackGroup + (p.priority !== undefined ? ' p' + p.priority : '') }));
    }
    if ((p.dependsOn || []).length > 0) {
      pills.appendChild(el('span', { className: 'cap-pill cap-dep', text: 'deps:' + p.dependsOn.length }));
    }
    if (p.tier === 'kernel') {
      pills.appendChild(el('span', { className: 'cap-pill', style: 'border-color:rgba(129,140,248,0.6);color:#c7d2fe', text: 'L0 kernel' }));
    }
    if (p.isBundle) {
      pills.appendChild(el('span', { className: 'cap-pill', text: 'bundle:' + ((p.children || []).length) }));
    }
    var btn = el('button', {
      type: 'button',
      className: 'pnode st-' + p.status,
      'data-topo-key': 'plugin:' + p.id,
      onClick: function () {
        state.topoSelected = 'plugin:' + p.id;
        state.topoUserFocused = true;
        state.topoShowTrace = true;
        applyTopoHighlights(idx);
        renderTopoInspector(idx);
      },
      onMouseenter: function () {
        state.topoHover = 'plugin:' + p.id;
        applyTopoHighlights(idx);
      },
      onMouseleave: function () {
        state.topoHover = null;
        applyTopoHighlights(idx);
      }
    }, [
      el('div', { className: 'pnode-top' }, [
        el('div', { className: 'pnode-name', text: p.displayName }),
        el('span', { className: 'badge-mini st-b-' + p.status, text: STATUS_LABEL[p.status] || p.status })
      ]),
      el('div', { className: 'pnode-meta' }, [
        el('span', { text: shortPluginSlug(p.id) }),
        el('span', { text: p.rawBytes > 0 ? fmtBytes(p.rawBytes) : '0 B' })
      ]),
      pills
    ]);
    return btn;
  }

  function makePkgChipNode(pkgName, pkgMap, roleLabel, badgeLabel, idx) {
    var info = pkgMap[pkgName];
    var used = Boolean(info && info.used);
    var bytes = info ? info.rawBytes : 0;
    if (roleLabel) {
      return el('button', {
        type: 'button',
        className: 'pnode ' + (used ? 'st-kernel' : 'st-pruned'),
        'data-topo-key': 'pkg:' + pkgName,
        onClick: function () {
          state.topoSelected = 'pkg:' + pkgName;
          state.topoShowTrace = true;
          applyTopoHighlights(idx);
          renderTopoInspector(idx);
        }
      }, [
        el('div', { className: 'pnode-top' }, [
          el('div', { className: 'pnode-name mono', text: shortPkgName(pkgName) }),
          el('span', { className: 'badge-mini ' + (used ? 'st-b-kernel' : 'st-b-pruned'), text: used ? badgeLabel : '0 B' })
        ]),
        el('div', { className: 'pnode-meta' }, [
          el('span', { text: roleLabel }),
          el('span', { text: fmtBytes(bytes) })
        ])
      ]);
    }
    return el('button', {
      type: 'button',
      className: 'pnode pkg-node ' + (used ? 'pkg-used' : ''),
      'data-topo-key': 'pkg:' + pkgName,
      title: pkgName + ' (package module, no formal plugin descriptor yet)',
      onClick: function () {
        state.topoSelected = 'pkg:' + pkgName;
        state.topoShowTrace = true;
        applyTopoHighlights(idx);
        renderTopoInspector(idx);
      }
    }, [
      el('span', { text: shortPkgName(pkgName) }),
      el('span', { className: used ? 'badge-mini st-b-bundled-eager' : 'badge-mini st-b-pruned', text: used ? fmtBytes(bytes) : '0 B' })
    ]);
  }

  function renderTopoChipRow(title, ids, cls, idx, labelFn) {
    if (!ids || ids.length === 0) return null;
    var row = el('div', { className: 'chip-grid' });
    ids.forEach(function (id) {
      row.appendChild(el('button', {
        type: 'button',
        className: 'topo-chip-btn ' + cls,
        text: labelFn ? labelFn(id) : shortPluginSlug(id),
        onClick: function () {
          state.topoSelected = 'plugin:' + id;
          state.topoShowTrace = true;
          applyTopoHighlights(idx);
          renderTopoInspector(idx);
        }
      }));
    });
    return el('div', { className: 'mt-12' }, [
      el('div', { className: 'kpi-label', style: 'margin-bottom:5px', text: title + ' (' + ids.length + ')' }),
      row
    ]);
  }

  function renderTopoInspector(idx) {
    var box = document.getElementById('topo-inspector');
    if (!box) return;
    clear(box);
    var arch = report.architecture;
    if (!arch) return;
    var pkgMap = getPkgMap();
    var sel = state.topoSelected;
    if (!sel) {
      box.appendChild(el('div', { className: 'card-title', text: 'Plugin & Kernel Inspector' }));
      box.appendChild(el('div', { className: 'empty-msg', text: 'Hover or click any plugin card, kernel core module, or package chip to highlight dependencies, fallback siblings, and BFS pull-in chains.' }));
      return;
    }

    if (sel.indexOf('pkg:') === 0) {
      var pkgName = sel.slice(4);
      var pkg = pkgMap[pkgName] || { name: pkgName, kind: 'engine', used: false, moduleCount: 0, rawBytes: 0, gzipBytesEst: 0, chunks: [] };
      var isK = (arch.kernelPackages || []).indexOf(pkgName) >= 0;
      var isL0 = L0_PLUGIN_PACKAGES.indexOf(pkgName) >= 0;
      renderPullChain(
        box,
        pkgName,
        (isK ? 'Microkernel Core' : isL0 ? 'L0 Kernel-Level Plugin Package' : 'L1 Package module (dashed = no formal descriptor yet)') + ' · ' + fmtNum(pkg.moduleCount) + ' modules · ' + fmtBytes(pkg.rawBytes) + ' raw',
        el('span', { className: 'badge-mini ' + (pkg.used ? (isK || isL0 ? 'st-b-kernel' : 'st-b-bundled-eager') : 'st-b-pruned'), text: pkg.used ? (isK ? 'Core' : isL0 ? 'L0' : 'Bundled') : '0 B Pruned' }),
        state.topoShowTrace ? pkg.pullChain : null,
        pkg.used ? 'No import chain captured for this package.' : 'Zero bytes emitted in this build target.',
        pkg.chunks && pkg.chunks.length > 0 ? [
          el('div', { className: 'mt-12' }, [
            el('div', { className: 'kpi-label', style: 'margin-bottom:5px', text: 'Chunks (' + pkg.chunks.length + ')' }),
            el('div', { className: 'chip-grid' }, pkg.chunks.map(function (c) { return el('span', { className: 'chip', text: c }); }))
          ])
        ] : []
      );
      return;
    }

    var p = idx.byId[sel.slice(7)];
    if (!p) {
      box.appendChild(el('div', { className: 'empty-msg', text: 'Selected plugin is outside the current catalog.' }));
      return;
    }
    var missSet = {};
    (p.unsupportedCapabilities || []).forEach(function (c) { missSet[c] = true; });
    var extras = [
      el('div', { className: 'topo-kv' }, [
        el('span', { className: 'k', text: 'id' }), el('span', { className: 'v', text: p.id }),
        el('span', { className: 'k', text: 'package' }), el('span', { className: 'v', text: p.packageName }),
        el('span', { className: 'k', text: 'domain' }), el('span', { className: 'v', text: p.domain + ' · realm: ' + p.realm + ' · tier: ' + (p.tier || 'domain') }),
        el('span', { className: 'k', text: 'source' }), el('span', { className: 'v', text: p.sourcePath }),
        el('span', { className: 'k', text: 'bytes' }), el('span', { className: 'v', text: fmtBytes(p.rawBytes) + (p.chunks.length > 0 ? ' (' + p.chunks.length + ' chunk)' : '') })
      ])
    ];
    if (p.summary) extras.push(el('div', { className: 'detail-row dim', style: 'margin-top:8px;font-size:11.5px', text: p.summary }));

    var capRow = el('div', { className: 'chip-grid' });
    (p.capabilities || []).forEach(function (cap) {
      capRow.appendChild(el('span', {
        className: 'topo-chip-btn ' + (missSet[cap] ? 'miss' : ''),
        text: missSet[cap] ? cap + ' (missing)' : cap
      }));
    });
    extras.push(el('div', { className: 'mt-12' }, [
      el('div', { className: 'kpi-label', style: 'margin-bottom:5px', text: 'Required Capabilities' }),
      (p.capabilities || []).length > 0 ? capRow : el('span', { className: 'dim', text: 'None (platform-agnostic)' })
    ]));

    if (p.fallbackGroup) {
      var sibIds = (idx.byGroup[p.fallbackGroup] || []).filter(function (s) { return s.id !== p.id; }).map(function (s) { return s.id; });
      extras.push(el('div', { className: 'mt-12' }, [
        el('div', { className: 'kpi-label', style: 'margin-bottom:4px', text: 'Fallback Group: ' + p.fallbackGroup + (p.priority !== undefined ? ' (priority ' + p.priority + ')' : '') }),
        sibIds.length > 0 ? el('div', { className: 'chip-grid' }, sibIds.map(function (sid) {
          return el('button', {
            type: 'button', className: 'topo-chip-btn grp',
            text: shortPluginSlug(sid) + ' (p' + (idx.byId[sid].priority !== undefined ? idx.byId[sid].priority : 0) + ')',
            onClick: function () { state.topoSelected = 'plugin:' + sid; applyTopoHighlights(idx); renderTopoInspector(idx); }
          });
        })) : el('span', { className: 'dim', text: 'Sole member of group.' })
      ]));
    }
    var depsBlock = renderTopoChipRow('Depends On', p.dependsOn, 'warn', idx);
    if (depsBlock) extras.push(depsBlock);
    var revBlock = renderTopoChipRow('Depended On By', idx.dependents[p.id], '', idx);
    if (revBlock) extras.push(revBlock);
    var kidsBlock = renderTopoChipRow('Bundle Children', p.children, 'kid', idx);
    if (kidsBlock) extras.push(kidsBlock);
    if (p.chunks && p.chunks.length > 0) {
      extras.push(el('div', { className: 'mt-12' }, [
        el('div', { className: 'kpi-label', style: 'margin-bottom:5px', text: 'Emitted Chunks' }),
        el('div', { className: 'chip-grid' }, p.chunks.map(function (c) { return el('span', { className: 'chip', text: c }); }))
      ]));
    }
    extras.unshift(el('button', {
      type: 'button',
      className: 'trace-btn',
      text: state.topoShowTrace ? 'Hide BFS Import Chain Trace' : 'Trace BFS Pull-in Import Chain',
      onClick: function () { state.topoShowTrace = !state.topoShowTrace; renderTopoInspector(idx); }
    }));

    var emptyMsg = p.status === 'unsupported'
      ? 'Statically unsupported on ' + report.target + ' — missing capability: ' + (p.unsupportedCapabilities || []).join(', ') + ' (0 B emitted).'
      : p.status === 'pruned'
        ? 'Tree-shaken / omitted from this build (0 B emitted).'
        : 'Bundled without a recorded BFS import chain.';
    renderPullChain(
      box,
      p.displayName,
      shortPluginSlug(p.id) + ' · ' + p.packageName,
      el('span', { className: 'badge-mini st-b-' + p.status, text: STATUS_LABEL[p.status] || p.status }),
      state.topoShowTrace ? p.pullChain : null,
      state.topoShowTrace ? emptyMsg : 'Click "Trace BFS Pull-in Import Chain" above to inspect import provenance.',
      extras
    );
  }

  function renderTargetMatrix(arch, idx) {
    var matrixCard = el('div', { className: 'card mt-16' }, [
      el('div', { className: 'card-title' }, [
        el('span', { text: 'Target Platform Capability Matrix (5 Profiles)' }),
        el('span', { className: 'badge b-core', text: 'active: ' + report.target })
      ]),
      el('div', { className: 'card-sub', text: 'Static eligibility vs 0 B capability pruning across all discovered plugins for each target profile.' })
    ]);
    var activeId = activeTargetProfileId();
    var cards = el('div', { className: 'matrix-cards' });
    (arch.targetMatrix || []).forEach(function (row) {
      var pct = row.totalPlugins > 0 ? (row.eligibleCount / row.totalPlugins) * 100 : 0;
      var prunedChips = el('div', { className: 'chip-grid' });
      row.notablePruned.forEach(function (slug, slugIdx) {
        var fullId = (row.prunedPluginIds && row.prunedPluginIds[slugIdx]) ? row.prunedPluginIds[slugIdx] : ('forgeax.render.' + slug);
        prunedChips.appendChild(el('button', {
          type: 'button',
          className: 'topo-chip-btn miss',
          text: slug,
          onClick: function () {
            if (idx.byId[fullId]) {
              state.topoSelected = 'plugin:' + fullId;
              state.topoUserFocused = true;
              state.topoShowTrace = true;
              applyTopoHighlights(idx);
              renderTopoInspector(idx);
            }
          }
        }));
      });
      cards.appendChild(el('div', { className: 'matrix-col' + (row.target === activeId ? ' active-target' : '') }, [
        el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:6px' }, [
          el('strong', { text: row.label }),
          row.target === activeId ? el('span', { className: 'badge-mini st-b-kernel', text: 'active' }) : null
        ]),
        el('div', { className: 'chip-grid' }, row.capabilities.map(function (c) { return el('span', { className: 'cap-pill', text: c }); })),
        el('div', { style: 'display:flex;justify-content:space-between;font-family:var(--mono);font-size:11px' }, [
          el('span', { style: 'color:#6ee7b7', text: row.eligibleCount + ' / ' + row.totalPlugins + ' eligible' }),
          el('span', { style: row.prunedCount > 0 ? 'color:#fda4af' : 'color:#94a3b8', text: row.prunedCount + ' pruned' })
        ]),
        el('div', { className: 'matrix-meter' }, [
          el('div', { style: 'width:' + pct.toFixed(1) + '%;background:#34d399' }),
          el('div', { style: 'width:' + (100 - pct).toFixed(1) + '%;background:#fb7185' })
        ]),
        row.prunedCount > 0
          ? el('div', null, [
              el('div', { className: 'muted', style: 'font-size:10px;margin-bottom:4px', text: 'Notable 0 B pruned:' }),
              prunedChips
            ])
          : el('div', { className: 'dim', style: 'font-size:11px', text: 'All discovered plugins eligible.' })
      ]));
    });
    matrixCard.appendChild(cards);

    var matrixToolbar = el('div', { className: 'toolbar mt-12' });
    var diffSeg = el('div', { className: 'seg' });
    [['diff', 'Differing Across Targets'], ['all', 'All Plugins']].forEach(function (pair) {
      diffSeg.appendChild(el('button', {
        className: state.topoMatrixMode === pair[0] ? 'active' : '',
        text: pair[1],
        onClick: function () { state.topoMatrixMode = pair[0]; renderTopology(); }
      }));
    });
    matrixToolbar.appendChild(diffSeg);
    matrixCard.appendChild(matrixToolbar);

    var rows = (arch.plugins || []).filter(function (p) {
      if (state.topoMatrixMode === 'all') return true;
      var supportedCount = 0;
      (arch.targetMatrix || []).forEach(function (m) {
        if ((m.prunedPluginIds || []).indexOf(p.id) === -1) supportedCount += 1;
      });
      return supportedCount > 0 && supportedCount < (arch.targetMatrix || []).length;
    });
    var tbody = el('tbody');
    if (rows.length === 0) {
      tbody.appendChild(el('tr', null, [el('td', { colSpan: 7, className: 'empty-msg', text: 'No plugins match this matrix filter.' })]));
    } else {
      rows.forEach(function (p) {
        var cells = [
          el('td', null, [
            el('div', { style: 'font-weight:600', text: p.displayName }),
            el('div', { className: 'mono muted', style: 'font-size:10px', text: shortPluginSlug(p.id) })
          ]),
          el('td', null, [el('div', { className: 'chip-grid' }, (p.capabilities || []).map(function (c) { return el('span', { className: 'cap-pill', text: c }); }))])
        ];
        (arch.targetMatrix || []).forEach(function (m) {
          var pruned = (m.prunedPluginIds || []).indexOf(p.id) >= 0;
          var capSet = {};
          m.capabilities.forEach(function (c) { capSet[c] = true; });
          var miss = (p.capabilities || []).filter(function (c) { return !capSet[c]; });
          cells.push(el('td', {
            className: pruned ? 'matrix-cell-drop' : 'matrix-cell-ok',
            title: pruned ? 'Missing: ' + miss.join(', ') : 'Eligible on ' + m.label,
            text: pruned ? '0 B (' + miss[0] + ')' : 'ship'
          }));
        });
        tbody.appendChild(el('tr', {
          className: 'clickable',
          onClick: function () { state.topoSelected = 'plugin:' + p.id; state.topoShowTrace = true; applyTopoHighlights(idx); renderTopoInspector(idx); }
        }, cells));
      });
    }
    matrixCard.appendChild(el('div', { className: 'scroll-table', style: 'max-height:360px' }, [
      el('table', null, [
        el('thead', null, [el('tr', null, [
          el('th', { text: 'Plugin' }),
          el('th', { text: 'Capabilities' })
        ].concat((arch.targetMatrix || []).map(function (m) {
          return el('th', { style: 'text-align:center', text: m.label });
        })))]),
        tbody
      ])
    ]));
    return matrixCard;
  }

  function renderTopology() {
    var view = document.getElementById('view-topology');
    clear(view);
    var arch = report.architecture;
    if (!arch) {
      view.appendChild(el('div', { className: 'callout info' }, [
        el('h3', { text: 'Architecture Topology Unavailable' }),
        el('p', { text: 'This MRI JSON predates plugin topology discovery. Re-run forgeax project analyze to populate architecture.plugins and targetMatrix.' })
      ]));
      return;
    }

    var cov = arch.coverage;
    var ribbon = el('div', { className: 'grid-6' }, [
      makeTopoKpi('sideEffects: false', cov.sideEffectsFalseCount + ' / ' + cov.totalPackages, (cov.totalPackages - cov.sideEffectsFalseCount) + ' w/ side effects', '#34d399'),
      makeTopoKpi('addonDependencies', String(cov.addonDependencyEdges), 'edges in api-tiers.json', '#818cf8'),
      makeTopoKpi('Total Plugins', String(cov.totalPlugins), cov.packagesWithDescriptors + ' / ' + cov.totalPackages + ' pkgs w/ descriptors', '#38bdf8'),
      makeTopoKpi('Bundled Plugins', String(cov.bundledEagerCount + cov.bundledLazyCount), cov.bundledEagerCount + ' eager · ' + cov.bundledLazyCount + ' lazy', '#34d399'),
      makeTopoKpi('0 B Pruned / Unsup', cov.prunedCount + ' / ' + cov.unsupportedCount, cov.unsupportedCount + ' pruned by target caps', '#fb7185'),
      makeTopoKpi('Microkernel B', fmtBytes(cov.kernelBytes), 'L0+L1 descriptors: ' + fmtBytes(cov.pluginBytes), '#22d3ee')
    ]);
    view.appendChild(ribbon);

    var toolbar = el('div', { className: 'toolbar mt-12' });
    var domSeg = el('div', { className: 'seg' });
    [['all', 'All'], ['kernel', 'Core / L0'], ['render', 'Render'], ['simulation', 'Simulation'], ['assets', 'Assets'], ['app', 'App / Svc'], ['platform', 'Platform'], ['diagnostics', 'Diagnostics']].forEach(function (pair) {
      domSeg.appendChild(el('button', {
        className: state.topoDomain === pair[0] ? 'active' : '',
        text: pair[1],
        onClick: function () { state.topoDomain = pair[0]; renderTopology(); }
      }));
    });
    var stSeg = el('div', { className: 'seg' });
    [['all', 'All Status'], ['kernel', 'Kernel'], ['bundled-eager', 'Eager'], ['bundled-lazy', 'Lazy'], ['pruned', '0 B Pruned'], ['unsupported', 'Unsupported']].forEach(function (pair) {
      stSeg.appendChild(el('button', {
        className: state.topoStatus === pair[0] ? 'active' : '',
        text: pair[1],
        onClick: function () { state.topoStatus = pair[0]; renderTopology(); }
      }));
    });
    var search = el('input', {
      className: 'search-input',
      type: 'search',
      placeholder: 'Search plugin, id, cap...',
      value: state.topoQuery,
      onInput: function (e) { state.topoQuery = e.target.value; renderTopologyContent(); }
    });
    var edgeBtn = el('button', {
      type: 'button',
      className: 'toggle-pill' + (state.topoShowEdges ? ' active' : ''),
      text: state.topoShowEdges ? 'Edges: ON' : 'Edges: OFF',
      onClick: function () { state.topoShowEdges = !state.topoShowEdges; renderTopology(); }
    });
    toolbar.appendChild(domSeg);
    toolbar.appendChild(stSeg);
    toolbar.appendChild(search);
    toolbar.appendChild(edgeBtn);
    view.appendChild(toolbar);

    var legend = el('div', { className: 'topo-legend' }, [
      el('span', { className: 'legend-item' }, [el('span', { className: 'swatch', style: 'background:#38bdf8' }), document.createTextNode('Kernel')]),
      el('span', { className: 'legend-item' }, [el('span', { className: 'swatch', style: 'background:#34d399' }), document.createTextNode('Bundled Eager')]),
      el('span', { className: 'legend-item' }, [el('span', { className: 'swatch', style: 'background:#fbbf24' }), document.createTextNode('Bundled Lazy')]),
      el('span', { className: 'legend-item' }, [el('span', { className: 'swatch', style: 'background:#64748b' }), document.createTextNode('0 B Pruned')]),
      el('span', { className: 'legend-item' }, [el('span', { className: 'swatch', style: 'background:#fb7185' }), document.createTextNode('Unsupported on Target')]),
      el('span', { className: 'legend-item' }, [el('span', { className: 'topo-edge-line', style: 'background:#fbbf24' }), document.createTextNode('dependsOn')]),
      el('span', { className: 'legend-item' }, [el('span', { className: 'topo-edge-line', style: 'background:#c084fc' }), document.createTextNode('fallbackGroup sibling')])
    ]);
    view.appendChild(legend);
    view.appendChild(el('div', { id: 'topo-body' }));
    renderTopologyContent();
  }

  function renderTopologyContent() {
    var body = document.getElementById('topo-body');
    var arch = report.architecture;
    if (!body || !arch) return;
    clear(body);
    var cov = arch.coverage;

    var idx = getPluginIndex(arch);
    var pkgMap = getPkgMap();
    var q = state.topoQuery.trim().toLowerCase();

    var filteredPlugins = (arch.plugins || []).filter(function (p) {
      if (state.topoDomain === 'kernel') {
        if (p.tier !== 'kernel' && p.domain !== 'kernel') return false;
      } else if (state.topoDomain !== 'all' && pluginLane(p) !== state.topoDomain) {
        return false;
      }
      if (state.topoStatus !== 'all' && p.status !== state.topoStatus) return false;
      if (q) {
        var hay = (p.id + ' ' + p.displayName + ' ' + p.packageName + ' ' + (p.tier || 'domain') + ' ' + (p.capabilities || []).join(' ') + ' ' + (p.fallbackGroup || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    if (!state.topoSelected && filteredPlugins.length > 0) {
      state.topoSelected = 'plugin:' + (idx.byId['forgeax.render.dynamic-gi'] ? 'forgeax.render.dynamic-gi' : filteredPlugins[0].id);
    }

    var split = el('div', { className: 'topo-split' });
    var stage = el('div', { className: 'topo-stage', id: 'topo-stage' });
    stage.appendChild(svgEl('svg', { class: 'topo-edges-svg', id: 'topo-edges-svg', 'aria-hidden': 'true' }));

    var l0Plugins = filteredPlugins.filter(function (p) { return p.tier === 'kernel'; });
    var l1Plugins = filteredPlugins.filter(function (p) { return p.tier !== 'kernel'; });

    if (state.topoDomain === 'all' || state.topoDomain === 'kernel') {
      var microPkgs = arch.kernelPackages || Object.keys(MICROKERNEL_ROLES);
      var kGrid = el('div', { className: 'kernel-grid' });
      microPkgs.forEach(function (pkgName) {
        var role = MICROKERNEL_ROLES[pkgName] || 'kernel primitive';
        if (q && pkgName.toLowerCase().indexOf(q) === -1 && role.toLowerCase().indexOf(q) === -1) return;
        kGrid.appendChild(makePkgChipNode(pkgName, pkgMap, role, 'core', idx));
      });
      stage.appendChild(el('div', { className: 'topo-band kernel-band' }, [
        el('div', { className: 'topo-band-head' }, [
          el('div', { className: 'topo-band-title' }, [
            el('span', { className: 'topo-dot', style: 'background:#38bdf8' }),
            el('span', { text: 'Microkernel Core (' + microPkgs.length + ' packages)' })
          ]),
          el('span', { className: 'badge b-core', text: fmtBytes(cov.kernelBytes) + ' raw in build' })
        ]),
        kGrid
      ]));

      var l0Grid = el('div', { className: 'kernel-grid' });
      var l0Bytes = 0;
      L0_PLUGIN_PACKAGES.forEach(function (pkgName) {
        var info = pkgMap[pkgName];
        if (info) l0Bytes += info.rawBytes;
        var role = L0_PACKAGE_ROLES[pkgName] || 'L0 plugin';
        if (q && pkgName.toLowerCase().indexOf(q) === -1 && role.toLowerCase().indexOf(q) === -1) return;
        l0Grid.appendChild(makePkgChipNode(pkgName, pkgMap, role, 'L0', idx));
      });
      var l0BandChildren = [
        el('div', { className: 'topo-band-head' }, [
          el('div', { className: 'topo-band-title' }, [
            el('span', { className: 'topo-dot', style: 'background:#818cf8' }),
            el('span', { text: 'L0 Kernel-Level Plugins (' + L0_PLUGIN_PACKAGES.length + ' core subsystems · ' + l0Plugins.length + ' tier:kernel descriptors)' })
          ]),
          el('span', { className: 'badge b-purple', text: fmtBytes(l0Bytes) + ' raw in build' })
        ]),
        l0Grid
      ];
      if (l0Plugins.length > 0) {
        var l0PGrid = el('div', { className: 'plugin-grid mt-12' });
        l0Plugins.forEach(function (p) { l0PGrid.appendChild(makePluginNode(p, idx)); });
        l0BandChildren.push(l0PGrid);
      }
      stage.appendChild(el('div', { className: 'topo-band l0-band' }, l0BandChildren));
    }

    function buildDomainBand(dom) {
      var meta = DOMAIN_META[dom];
      var domPlugins = l1Plugins.filter(function (p) { return pluginLane(p) === dom; });
      var domPkgs = (DOMAIN_PACKAGES[dom] || []).filter(function (name) {
        return !q || name.toLowerCase().indexOf(q) !== -1;
      });
      var band = el('div', { className: 'topo-band' }, [
        el('div', { className: 'topo-band-head' }, [
          el('div', { className: 'topo-band-title' }, [
            el('span', { className: 'topo-dot', style: 'background:' + meta.color }),
            el('span', { text: 'L1 ' + meta.label })
          ]),
          el('span', { className: 'badge b-clean', text: domPlugins.length + ' plugin' + (domPlugins.length === 1 ? '' : 's') + ' · ' + (DOMAIN_PACKAGES[dom] || []).length + ' pkgs' })
        ])
      ]);
      if (domPlugins.length > 0) {
        var pGrid = el('div', { className: 'plugin-grid' });
        domPlugins.forEach(function (p) { pGrid.appendChild(makePluginNode(p, idx)); });
        band.appendChild(pGrid);
      } else if (state.topoStatus !== 'all' || q) {
        band.appendChild(el('div', { className: 'muted', style: 'font-size:11px', text: 'No matching L1 plugin descriptors in this lane.' }));
      }
      if (domPkgs.length > 0) {
        var strip = el('div', { className: 'pkg-strip' });
        domPkgs.forEach(function (pkgName) { strip.appendChild(makePkgChipNode(pkgName, pkgMap, null, null, idx)); });
        band.appendChild(el('div', { className: 'muted', style: 'font-size:10px;margin-top:' + (domPlugins.length > 0 ? '8px' : '0'), text: 'Domain packages (dashed = no formal definePlugin descriptor yet):' }));
        band.appendChild(strip);
      }
      return band;
    }

    var activeL1Domains = DOMAIN_ORDER.filter(function (d) {
      return state.topoDomain === 'all' || state.topoDomain === d;
    });
    if (activeL1Domains.length > 0) {
      var l1Wrap = el('div', { className: 'topo-band' }, [
        el('div', { className: 'topo-band-head' }, [
          el('div', { className: 'topo-band-title' }, [
            el('span', { className: 'topo-dot', style: 'background:#34d399' }),
            el('span', { text: 'L1 Domain Plugins (' + l1Plugins.length + ' across ' + activeL1Domains.length + ' swimlanes)' })
          ]),
          el('span', { className: 'badge b-clean', text: 'tier: domain' })
        ])
      ]);
      if (activeL1Domains.indexOf('render') >= 0) {
        l1Wrap.appendChild(buildDomainBand('render'));
      }
      var otherL1 = activeL1Domains.filter(function (d) { return d !== 'render'; });
      if (otherL1.length > 0) {
        var grid2 = el('div', { className: 'domain-grid-2 mt-12' });
        otherL1.forEach(function (d) { grid2.appendChild(buildDomainBand(d)); });
        l1Wrap.appendChild(grid2);
      }
      stage.appendChild(l1Wrap);
    }

    var inspector = el('div', { className: 'card inspector', id: 'topo-inspector' });
    split.appendChild(stage);
    split.appendChild(inspector);
    body.appendChild(split);
    body.appendChild(renderTargetMatrix(arch, idx));

    renderTopoInspector(idx);
    requestAnimationFrame(function () { applyTopoHighlights(idx); });
    if (!topoResizeBound) {
      topoResizeBound = true;
      window.addEventListener('resize', function () {
        if (state.tab === 'topology' && report.architecture) {
          applyTopoHighlights(getPluginIndex(report.architecture));
        }
      });
    }
  }
`;
