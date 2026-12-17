import type { BenchCase } from '../harness/types.ts';
import { wrapBenchHtml } from './shared-styles.ts';

export const C2_SEMANTIC_BLOCK: BenchCase = {
  id: 'C2-semantic-block',
  title: 'C2: Semantic Landmarks, Headings & Blocks',
  summary:
    'Exercises 19 block/landmark tags (header, nav, main, section, article, aside, footer, div, p, h1-h6, hr, figure, figcaption, pre) with RTL and hidden toggles.',
  category: 'catalog',
  group: 'C2',
  tags: [
    'header',
    'nav',
    'main',
    'section',
    'article',
    'aside',
    'footer',
    'div',
    'p',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hr',
    'figure',
    'figcaption',
    'pre',
  ],
  attributes: ['dir', 'hidden', 'role', 'aria-label', 'data-ui-part'],
  portableCheck: true,
  width: 680,
  height: 460,
  html: wrapBenchHtml(
    'C2 Semantic Blocks',
    `
      .layout { display: grid; grid-template-columns: 1fr 180px; gap: 10px; }
      header, footer { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 8px 12px; }
      nav { display: flex; gap: 12px; margin-top: 4px; color: #58a6ff; }
      main { display: flex; flex-direction: column; gap: 8px; }
      section, article, aside { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 10px; }
      h1, h2, h3, h4, h5, h6 { margin: 2px 0; }
      h1 { font-size: 20px; }
      h2 { font-size: 17px; }
      h3 { font-size: 15px; }
      h4 { font-size: 14px; }
      h5 { font-size: 12px; }
      h6 { font-size: 11px; color: #8b949e; }
      hr { border: 0; border-top: 1px solid #30363d; margin: 6px 0; }
      figure { margin: 0; padding: 8px; background: #0f1622; border-radius: 6px; }
      figcaption { font-size: 11px; color: #8b949e; margin-top: 4px; }
      pre { margin: 6px 0 0; padding: 6px 8px; background: #0b0f17; border-radius: 4px; font-size: 11px; overflow: hidden; }
      .elevated section, .elevated article, .elevated aside {
        border-radius: 14px;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
      }
    `,
    `<div class="bench-shell" id="c2-root" data-ui-part="c2-root">
      <header id="c2-header" data-ui-part="header">
        <div id="c2-brand">ForgeAX Tactical Codex</div>
        <nav id="c2-nav" aria-label="Primary" data-ui-part="nav">
          <span>Overview</span><span>Loadout</span><span>Telemetry</span>
        </nav>
      </header>
      <div class="layout" id="c2-grid">
        <main id="c2-main" data-ui-part="main">
          <section id="c2-headings" data-ui-part="headings">
            <h1 id="c2-h1">H1 Sector Alpha</h1>
            <h2 id="c2-h2">H2 Raid Briefing</h2>
            <h3 id="c2-h3">H3 Squad Formation</h3>
            <h4 id="c2-h4">H4 Shield Matrix</h4>
            <h5 id="c2-h5">H5 Sub-channel</h5>
            <h6 id="c2-h6">H6 Micro Caption</h6>
            <hr id="c2-hr">
            <p id="c2-p">Paragraph body verifies baseline rhythm and vertical margin collapse.</p>
          </section>
          <article id="c2-article" data-ui-part="article">
            <figure id="c2-figure">
              <div style="height:26px;background:#1f6feb;border-radius:4px;"></div>
              <figcaption id="c2-figcaption">Figure 1: Sector telemetry bar</figcaption>
            </figure>
            <pre id="c2-pre">FRAME  001  DRAW=12  PASS=2</pre>
          </article>
        </main>
        <aside id="c2-aside" data-ui-part="aside">
          <div>Sidebar Intel</div>
          <p class="muted">Toggle hidden or RTL to verify grid reflow.</p>
        </aside>
      </div>
      <footer id="c2-footer" data-ui-part="footer">Footer status: Ready</footer>
    </div>`,
  ),
  toggles: [
    {
      id: 'c2-rtl',
      label: 'dir="rtl"',
      apply(doc, active) {
        const root = doc.getElementById('c2-root');
        if (root !== null) {
          if (active) root.setAttribute('dir', 'rtl');
          else root.removeAttribute('dir');
        }
      },
    },
    {
      id: 'c2-hide-aside',
      label: 'hidden on <aside>',
      apply(doc, active) {
        const aside = doc.getElementById('c2-aside');
        if (aside !== null) {
          if (active) aside.setAttribute('hidden', '');
          else aside.removeAttribute('hidden');
        }
      },
    },
    {
      id: 'c2-elevated',
      label: 'Rounded + Shadow',
      apply(doc, active) {
        const root = doc.getElementById('c2-root');
        if (root !== null) root.classList.toggle('elevated', active);
      },
    },
  ],
  verify(ctx) {
    const h1 = ctx.document.getElementById('c2-h1')?.getBoundingClientRect();
    const h6 = ctx.document.getElementById('c2-h6')?.getBoundingClientRect();
    const main = ctx.document.getElementById('c2-main')?.getBoundingClientRect();
    const aside = ctx.document.getElementById('c2-aside')?.getBoundingClientRect();
    const sideBySide =
      main !== undefined &&
      aside !== undefined &&
      aside.left >= main.right - 2 &&
      aside.width > 100;
    return [
      {
        id: 'c2-heading-scale',
        label: 'H1 renders taller than H6',
        passed: h1 !== undefined && h6 !== undefined && h1.height > h6.height,
        severity: 'medium',
        detail: `h1=${h1?.height ?? 0}px, h6=${h6?.height ?? 0}px`,
      },
      {
        id: 'c2-grid-columns',
        label: 'Main and Aside sit side-by-side in 2-column grid',
        passed: sideBySide,
        severity: 'high',
        detail: `main.right=${main?.right ?? 0}, aside.left=${aside?.left ?? 0}, aside.width=${aside?.width ?? 0}`,
      },
    ];
  },
};
