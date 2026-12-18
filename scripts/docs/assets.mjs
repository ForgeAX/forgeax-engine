export const STYLE_CSS = `:root {
  color-scheme: light dark;
  --bg: #0b1220;
  --bg-elev: #111b2e;
  --bg-code: #080e1a;
  --border: rgba(148, 179, 214, 0.16);
  --border-strong: rgba(148, 179, 214, 0.32);
  --text: #e8f0fb;
  --muted: #93a7c2;
  --accent: #5eead4;
  --accent-bg: rgba(94, 234, 212, 0.1);
  --warn-bg: rgba(251, 191, 36, 0.12);
  --warn-border: rgba(251, 191, 36, 0.42);
  --warn-text: #fde68a;
  --info-bg: rgba(56, 189, 248, 0.1);
  --info-border: rgba(56, 189, 248, 0.35);
  --badge-bg: rgba(148, 179, 214, 0.12);
  --shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
  --font-sans: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
}

@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) {
    --bg: #f8fafc;
    --bg-elev: #ffffff;
    --bg-code: #f1f5f9;
    --border: rgba(15, 23, 42, 0.11);
    --border-strong: rgba(15, 23, 42, 0.24);
    --text: #0f172a;
    --muted: #475569;
    --accent: #0f766e;
    --accent-bg: rgba(15, 118, 110, 0.08);
    --warn-bg: rgba(245, 158, 11, 0.11);
    --warn-border: rgba(217, 119, 6, 0.42);
    --warn-text: #92400e;
    --info-bg: rgba(2, 132, 199, 0.08);
    --info-border: rgba(2, 132, 199, 0.3);
    --badge-bg: rgba(15, 23, 42, 0.06);
    --shadow: 0 8px 24px rgba(15, 23, 42, 0.12);
  }
}

:root[data-theme="light"] {
  --bg: #f8fafc;
  --bg-elev: #ffffff;
  --bg-code: #f1f5f9;
  --border: rgba(15, 23, 42, 0.11);
  --border-strong: rgba(15, 23, 42, 0.24);
  --text: #0f172a;
  --muted: #475569;
  --accent: #0f766e;
  --accent-bg: rgba(15, 118, 110, 0.08);
  --warn-bg: rgba(245, 158, 11, 0.11);
  --warn-border: rgba(217, 119, 6, 0.42);
  --warn-text: #92400e;
  --info-bg: rgba(2, 132, 199, 0.08);
  --info-border: rgba(2, 132, 199, 0.3);
  --badge-bg: rgba(15, 23, 42, 0.06);
  --shadow: 0 8px 24px rgba(15, 23, 42, 0.12);
}

* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  background: var(--bg);
  color: var(--text);
  font: 15px/1.65 var(--font-sans);
  -webkit-font-smoothing: antialiased;
}
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
code, pre { font-family: var(--font-mono); }
code {
  font-size: 0.88em;
  background: var(--bg-code);
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 0.12em 0.38em;
}
pre {
  background: var(--bg-code);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  overflow-x: auto;
  font-size: 13px;
  line-height: 1.55;
}
pre code { background: none; border: 0; padding: 0; font-size: inherit; }

.skip {
  position: absolute;
  left: -9999px;
}
.skip:focus {
  left: 12px;
  top: 12px;
  z-index: 100;
  padding: 8px 12px;
  background: var(--bg-elev);
  border: 1px solid var(--accent);
  border-radius: 8px;
}

.topbar {
  position: sticky;
  top: 0;
  z-index: 40;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 20px;
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
  backdrop-filter: blur(8px);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--text);
  font-weight: 700;
  font-size: 15px;
  white-space: nowrap;
}
.brand:hover { text-decoration: none; }
.brand-mark {
  display: inline-grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 7px;
  border: 1px solid var(--accent);
  color: var(--accent);
  background: var(--accent-bg);
  font-size: 13px;
  font-weight: 800;
}
.brand span.sub { color: var(--muted); font-weight: 500; }

.version-picker select {
  background: var(--bg-code);
  color: var(--text);
  border: 1px solid var(--border-strong);
  border-radius: 7px;
  padding: 5px 10px;
  font: 13px var(--font-mono);
  cursor: pointer;
}

.search {
  position: relative;
  flex: 1;
  max-width: 440px;
  margin-left: auto;
}
.search input {
  width: 100%;
  background: var(--bg-code);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 6px 12px;
  font: 13.5px var(--font-sans);
}
.search input:focus { outline: none; border-color: var(--accent); }
.search-results {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  max-height: 420px;
  overflow-y: auto;
  background: var(--bg-elev);
  border: 1px solid var(--border-strong);
  border-radius: 10px;
  box-shadow: var(--shadow);
  z-index: 60;
}
.search-results a {
  display: block;
  padding: 9px 12px;
  border-bottom: 1px solid var(--border);
  color: var(--text);
}
.search-results a:last-child { border-bottom: 0; }
.search-results a:hover, .search-results a.active {
  background: var(--accent-bg);
  text-decoration: none;
}
.search-results .sr-title { font-weight: 600; font-size: 13.5px; }
.search-results .sr-meta { color: var(--muted); font-size: 11.5px; margin-top: 2px; }
.search-results .sr-empty { padding: 12px; color: var(--muted); font-size: 13px; }

.top-links {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.pill-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg-code);
  color: var(--text);
  font-size: 12.5px;
  cursor: pointer;
  white-space: nowrap;
}
.pill-btn:hover { border-color: var(--accent); color: var(--accent); text-decoration: none; }
.pill-btn.primary { border-color: var(--accent); background: var(--accent-bg); color: var(--accent); }

.layout {
  display: grid;
  grid-template-columns: 272px minmax(0, 1fr);
  max-width: 1420px;
  margin: 0 auto;
  min-height: calc(100vh - 54px);
}
.sidebar {
  border-right: 1px solid var(--border);
  padding: 18px 14px 32px;
  position: sticky;
  top: 52px;
  max-height: calc(100vh - 52px);
  overflow-y: auto;
}
.sidebar-toggle summary {
  cursor: pointer;
  font-weight: 600;
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  margin-bottom: 10px;
}
.area-list { list-style: none; padding: 0; margin: 0 0 16px; }
.area-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-radius: 7px;
}
.area-list li a {
  flex: 1;
  padding: 5px 9px;
  color: var(--text);
  font-size: 13.5px;
  border-radius: 7px;
}
.area-list li a:hover { background: var(--badge-bg); text-decoration: none; }
.area-list li.current a { background: var(--accent-bg); color: var(--accent); font-weight: 600; }
.area-list li.extra { margin-top: 2px; }
.area-list .count {
  font: 11px var(--font-mono);
  color: var(--muted);
  padding-right: 8px;
}
.tree {
  border-top: 1px solid var(--border);
  padding-top: 12px;
}
.tree-heading {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  padding: 0 8px 6px;
}
.tree ul { list-style: none; padding: 0; margin: 0; }
.tree li a {
  display: block;
  padding: 4px 8px;
  border-radius: 6px;
  color: var(--muted);
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tree li a:hover { color: var(--text); background: var(--badge-bg); text-decoration: none; }
.tree li a.current { color: var(--accent); background: var(--accent-bg); font-weight: 600; }

.content {
  padding: 26px 40px 64px;
  max-width: 960px;
}
.banner {
  margin-bottom: 18px;
  padding: 10px 14px;
  border-radius: 9px;
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  color: var(--warn-text);
  font-size: 13.5px;
}
.banner a { color: inherit; font-weight: 600; text-decoration: underline; }
.banner.prerelease { background: var(--info-bg); border-color: var(--info-border); color: var(--text); }

.crumbs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12.5px;
  color: var(--muted);
  margin-bottom: 8px;
}
.crumbs span.sep { opacity: 0.5; }
.page h1 {
  margin: 0 0 8px;
  font-size: clamp(24px, 3vw, 34px);
  line-height: 1.2;
  letter-spacing: -0.02em;
}
.summary {
  margin: 0 0 14px;
  color: var(--muted);
  font-size: 15.5px;
}
.page-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 22px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--border);
}
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--badge-bg);
  border: 1px solid var(--border);
  font: 11px var(--font-mono);
  color: var(--muted);
}
.badge.stable { color: var(--accent); border-color: var(--accent); background: var(--accent-bg); }
.badge.dev, .badge.rc { color: var(--warn-text); border-color: var(--warn-border); background: var(--warn-bg); }

.body h2 {
  margin: 28px 0 10px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border);
  font-size: 20px;
  letter-spacing: -0.015em;
}
.body h3 { margin: 22px 0 8px; font-size: 16px; }
.body h4 { margin: 16px 0 6px; font-size: 14.5px; color: var(--muted); }
.body ul, .body ol { padding-left: 22px; }
.body li { margin: 4px 0; }
.body blockquote {
  margin: 14px 0;
  padding: 8px 14px;
  border-left: 3px solid var(--accent);
  background: var(--bg-elev);
  border-radius: 0 8px 8px 0;
  color: var(--muted);
}
.callout {
  margin: 14px 0;
  padding: 10px 14px;
  border-radius: 9px;
  border: 1px solid var(--info-border);
  background: var(--info-bg);
}
.callout-warning, .callout-caution { border-color: var(--warn-border); background: var(--warn-bg); }
.callout-title { font: 700 11.5px var(--font-mono); letter-spacing: 0.06em; margin-bottom: 4px; }

.table-wrap { overflow-x: auto; margin: 14px 0; }
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
}
th, td {
  text-align: left;
  vertical-align: top;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
}
th {
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  background: var(--bg-elev);
}
tr:hover td { background: rgba(148, 179, 214, 0.04); }

.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
  gap: 12px;
  margin: 16px 0 24px;
}
.card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text);
}
.card:hover { border-color: var(--accent); text-decoration: none; }
.card-title { font-weight: 650; font-size: 14.5px; display: flex; justify-content: space-between; gap: 8px; }
.card-desc { font-size: 12.5px; color: var(--muted); line-height: 1.5; }

.symbol-entry {
  padding: 12px 0;
  border-bottom: 1px solid var(--border);
}
.symbol-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
}
.symbol-name { font: 650 15px var(--font-mono); }
.symbol-sig {
  margin: 6px 0 4px;
  font: 12.5px/1.5 var(--font-mono);
  background: var(--bg-code);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 8px 10px;
  overflow-x: auto;
}

.site-footer {
  border-top: 1px solid var(--border);
  padding: 18px 24px;
  color: var(--muted);
  font-size: 12.5px;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 12px;
}

@media (max-width: 860px) {
  .layout { grid-template-columns: 1fr; }
  .sidebar { position: static; max-height: none; border-right: 0; border-bottom: 1px solid var(--border); }
  .content { padding: 20px 18px 48px; }
  .topbar { flex-wrap: wrap; }
  .search { order: 3; max-width: none; width: 100%; margin-left: 0; }
}
`;

export const SITE_JS = `(() => {
  const body = document.body;
  const root = body.dataset.root || '';
  const verRoot = body.dataset.verRoot || root;
  const langPrefix = body.dataset.langPrefix || '';
  const series = body.dataset.series || '';
  const channel = body.dataset.channel || 'dev';
  const currentArea = body.dataset.area || '';
  const currentPath = body.dataset.path || 'index.html';
  const product = body.dataset.product || 'ForgeAX Engine';

  const ui = {
    overview: 'Overview',
    whatChanged: 'What changed',
    copyForAi: 'Copy for AI',
    copying: 'Copying…',
    copied: 'Copied!',
    copyFailed: 'Copy failed',
    latestSuffix: ' (latest)',
    outdatedBanner: 'You are viewing {product} {version}. Latest is {latest}. ',
    openInLatest: 'Open in {latest}',
    prereleaseBanner: 'Pre-release documentation ({channel} channel: {version}). Generated directly from engine source.',
    returnToPage: 'Return to this page in {from}',
    browseHome: 'Browse {product} {version} home',
  };
  const fmt = (tpl, vars) => String(tpl).replace(/\\{([a-zA-Z0-9_]+)\\}/g, (_, k) => (vars[k] ?? ''));

  const fetchJson = (url) => fetch(url).then((r) => {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  });

  // Theme toggle
  const themeBtn = document.getElementById('theme-toggle');
  const savedTheme = localStorage.getItem('forgeax-docs-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }
  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
      const effective = current || (prefersLight ? 'light' : 'dark');
      const next = effective === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('forgeax-docs-theme', next);
    });
  }

  // Copy Markdown / Copy for AI buttons
  for (const btn of document.querySelectorAll('.copy-md')) {
    btn.addEventListener('click', async () => {
      const mdPath = btn.getAttribute('data-md');
      if (!mdPath) return;
      const orig = btn.textContent;
      btn.textContent = ui.copying;
      try {
        const res = await fetch(mdPath);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const text = await res.text();
        await navigator.clipboard.writeText(text);
        btn.textContent = ui.copied;
      } catch {
        btn.textContent = ui.copyFailed;
      }
      setTimeout(() => { btn.textContent = orig; }, 1800);
    });
  }

  // Resolve whether a target version has the current page (preserving language if available)
  const resolveTargetPath = async (targetSeries, fromSeries) => {
    const cleanPath = currentPath === 'not-in-version.html'
      ? (new URLSearchParams(location.search).get('path') || 'index.html')
      : currentPath;
    const prefixes = langPrefix ? [langPrefix, ''] : [''];
    for (const pref of prefixes) {
      try {
        const nav = await fetchJson(verRoot + '../' + targetSeries + '/' + pref + 'nav.json');
        if (cleanPath === 'index.html') return pref + 'index.html';
        const known = new Set(['index.html', 'whats-changed/index.html', 'for-ai/index.html']);
        for (const a of nav.areas || []) {
          known.add(a.index);
          for (const p of a.pages || []) known.add(p[1]);
        }
        if (known.has(cleanPath)) return pref + cleanPath + location.hash;
        return pref + 'not-in-version.html?from=' + encodeURIComponent(fromSeries) + '&path=' + encodeURIComponent(cleanPath);
      } catch {}
    }
    return 'not-in-version.html?from=' + encodeURIComponent(fromSeries) + '&path=' + encodeURIComponent(cleanPath);
  };

  // Populate sidebar areas and active area tree from nav.json first (loads localized UI strings too)
  const navReady = fetchJson(root + 'nav.json').then((nav) => {
    if (nav && nav.ui) Object.assign(ui, nav.ui);
    const areasEl = document.querySelector('.area-list');
    const treeEl = document.getElementById('tree');
    if (!areasEl) return;
    areasEl.textContent = '';

    const addArea = (id, title, href, count, extra) => {
      const li = document.createElement('li');
      li.className = 'area' + (extra ? ' extra' : '') + (id === currentArea ? ' current' : '');
      const a = document.createElement('a');
      a.href = root + href;
      a.textContent = title;
      li.appendChild(a);
      if (count !== undefined) {
        const span = document.createElement('span');
        span.className = 'count';
        span.textContent = String(count);
        li.appendChild(span);
      }
      areasEl.appendChild(li);
    };

    addArea('', ui.overview, 'index.html', undefined, false);
    for (const area of nav.areas || []) {
      addArea(area.id, area.title, area.index, area.count, false);
    }
    addArea('whats-changed', ui.whatChanged, 'whats-changed/index.html', undefined, true);
    addArea('for-ai', ui.copyForAi, 'for-ai/index.html', undefined, true);
    addArea('llms', 'llms.txt', 'llms.txt', undefined, true);

    const active = (nav.areas || []).find((a) => a.id === currentArea);
    if (treeEl && active && Array.isArray(active.pages) && active.pages.length > 0) {
      const h = document.createElement('div');
      h.className = 'tree-heading';
      h.textContent = active.title;
      treeEl.appendChild(h);
      const ul = document.createElement('ul');
      for (const [title, href] of active.pages) {
        const li = document.createElement('li');
        const a = document.createElement('a');
        a.href = root + href;
        a.textContent = title;
        if (href === currentPath) a.className = 'current';
        li.appendChild(a);
        ul.appendChild(li);
      }
      treeEl.appendChild(ul);
    }
  }).catch(() => {});

  // Populate version picker & outdated/prerelease banner from ../versions.json
  const picker = document.getElementById('version-picker');
  const banner = document.getElementById('version-banner');
  Promise.all([navReady, fetchJson(verRoot + '../versions.json').catch(() => [])]).then(([, versions]) => {
    if (!Array.isArray(versions) || versions.length === 0) return;
    if (picker) {
      picker.textContent = '';
      for (const v of versions) {
        const opt = document.createElement('option');
        opt.value = v.series;
        const suffix = v.latest ? ui.latestSuffix : (v.channel && v.channel !== 'stable' ? ' (' + v.channel + ')' : '');
        opt.textContent = v.version + suffix;
        opt.selected = v.series === series;
        picker.appendChild(opt);
      }
      picker.addEventListener('change', () => {
        const target = picker.value;
        resolveTargetPath(target, series).then((dest) => {
          location.href = verRoot + '../' + target + '/' + dest;
        });
      });
    }

    const latest = versions.find((v) => v.latest === true) || versions[0];
    if (banner && latest && latest.series !== series && currentPath !== 'not-in-version.html') {
      banner.textContent = fmt(ui.outdatedBanner, { product, version: body.dataset.version || series, latest: latest.version });
      const link = document.createElement('a');
      link.href = verRoot + '../' + latest.series + '/' + langPrefix + currentPath + location.hash;
      link.textContent = fmt(ui.openInLatest, { latest: latest.version });
      banner.appendChild(link);
      banner.hidden = false;
      resolveTargetPath(latest.series, series).then((dest) => {
        link.href = verRoot + '../' + latest.series + '/' + dest;
      });
    } else if (banner && (channel === 'dev' || channel === 'rc')) {
      banner.classList.add('prerelease');
      banner.textContent = fmt(ui.prereleaseBanner, { channel, version: body.dataset.version || series });
      banner.hidden = false;
    }
  }).catch(() => {});

  // not-in-version.html recovery links
  if (currentPath === 'not-in-version.html') {
    navReady.then(() => {
      const q = new URLSearchParams(location.search);
      const from = q.get('from') || '';
      const was = q.get('path') || '';
      const list = document.getElementById('niv-links');
      if (list) {
        const add = (href, text) => {
          const li = document.createElement('li');
          const a = document.createElement('a');
          a.href = href;
          a.textContent = text;
          li.appendChild(a);
          list.appendChild(li);
        };
        if (/^[a-zA-Z0-9._-]+$/.test(from) && /^[a-zA-Z0-9._/#-]+$/.test(was) && !was.includes('..')) {
          add(verRoot + '../' + from + '/' + langPrefix + was, fmt(ui.returnToPage, { from }));
        }
        add(root + 'index.html', fmt(ui.browseHome, { product, version: body.dataset.version || series }));
      }
    });
  }

  // Collapse sidebar on narrow viewports
  const fold = document.querySelector('.sidebar-toggle');
  if (fold && window.matchMedia) {
    const narrow = window.matchMedia('(max-width: 860px)');
    const sync = () => { fold.open = !narrow.matches; };
    sync();
    if (narrow.addEventListener) narrow.addEventListener('change', sync);
  }
})();
`;

export const SEARCH_JS = `(() => {
  const input = document.getElementById('search-input');
  const results = document.getElementById('search-results');
  if (!input || !results) return;
  const root = document.body.dataset.root || '';
  const emptyLabel = input.dataset.empty || 'No matching pages or symbols.';

  let indexPromise = null;
  const loadIndex = () => {
    if (!indexPromise) {
      indexPromise = fetch(root + 'search-index.json')
        .then((r) => (r.ok ? r.json() : []))
        .catch(() => []);
    }
    return indexPromise;
  };

  const scoreItem = (item, terms) => {
    const title = (item.t || '').toLowerCase();
    const area = (item.a || '').toLowerCase();
    const summary = (item.s || '').toLowerCase();
    const keywords = (item.k || '').toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (title === term) score += 100;
      else if (title.startsWith(term)) score += 60;
      else if (title.includes(term)) score += 35;
      else if (keywords.includes(term)) score += 20;
      else if (area.includes(term)) score += 12;
      else if (summary.includes(term)) score += 8;
      else return 0;
    }
    return score;
  };

  const render = (items) => {
    results.textContent = '';
    if (items.length === 0) {
      const div = document.createElement('div');
      div.className = 'sr-empty';
      div.textContent = emptyLabel;
      results.appendChild(div);
      results.hidden = false;
      return;
    }
    for (const item of items.slice(0, 14)) {
      const a = document.createElement('a');
      a.href = root + item.h;
      const t = document.createElement('div');
      t.className = 'sr-title';
      t.textContent = item.t;
      const m = document.createElement('div');
      m.className = 'sr-meta';
      m.textContent = item.a + (item.s ? ' · ' + item.s : '');
      a.appendChild(t);
      a.appendChild(m);
      results.appendChild(a);
    }
    results.hidden = false;
  };

  input.addEventListener('focus', () => { void loadIndex(); });
  input.addEventListener('input', async () => {
    const query = input.value.trim().toLowerCase();
    if (!query) {
      results.hidden = true;
      return;
    }
    const terms = query.split(/\\s+/).filter(Boolean);
    const index = await loadIndex();
    const ranked = [];
    for (const item of index) {
      const s = scoreItem(item, terms);
      if (s > 0) ranked.push([s, item]);
    }
    ranked.sort((a, b) => b[0] - a[0] || a[1].t.localeCompare(b[1].t));
    render(ranked.map((r) => r[1]));
  });

  document.addEventListener('click', (ev) => {
    if (!results.contains(ev.target) && ev.target !== input) results.hidden = true;
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === '/' && document.activeElement !== input && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName || '')) {
      ev.preventDefault();
      input.focus();
    } else if (ev.key === 'Escape') {
      results.hidden = true;
      input.blur();
    }
  });
})();
`;
