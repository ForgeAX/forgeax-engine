import type { BenchCase } from '../harness/types.ts';
import { wrapBenchHtml } from './shared-styles.ts';

export const C7_MEDIA_SHADOW: BenchCase = {
  id: 'C7-media-shadow',
  title: 'C7: Images, <template> Cloning & ShadowRoot',
  summary:
    'Exercises img (object-fit variants), template cloning, and open ShadowRoot style encapsulation.',
  category: 'catalog',
  group: 'C7',
  tags: ['img', 'template'],
  attributes: ['src', 'alt', 'width', 'height', 'data-ui-template', 'data-ui-slot'],
  portableCheck: true,
  width: 640,
  height: 360,
  html: wrapBenchHtml(
    'C7 Media, Template & ShadowRoot',
    `
      .media-row { display: flex; gap: 12px; align-items: flex-start; }
      .img-frame {
        width: 140px;
        height: 90px;
        border: 1px solid #58a6ff;
        border-radius: 6px;
        overflow: hidden;
        background: #0b0f17;
      }
      #c7-img { width: 100%; height: 100%; object-fit: cover; display: block; }
      #c7-img.contain { object-fit: contain; }
      .clone-list { display: flex; gap: 8px; flex-wrap: wrap; }
      .clone-chip {
        padding: 4px 8px;
        background: #1f6feb;
        color: #ffffff;
        border-radius: 999px;
        font-size: 11px;
      }
      #c7-shadow-host { padding: 8px; border: 1px dashed #3fb950; border-radius: 6px; }
    `,
    `<div class="bench-shell" id="c7-root">
      <div class="bench-card media-row" id="c7-media-card" data-ui-part="media-card">
        <div class="img-frame" id="c7-img-frame" data-ui-part="img-frame">
          <img id="c7-img" src="https://blitz-bench.local/crest-alpha.png" alt="Guild Crest">
        </div>
        <div>
          <div><strong>Streaming &lt;img&gt; + object-fit</strong></div>
          <div class="muted" id="c7-fit-label">object-fit: cover</div>
        </div>
      </div>

      <div class="bench-card" id="c7-template-card" data-ui-part="template-card">
        <template id="c7-chip-template" data-ui-template="chip">
          <span class="clone-chip" data-ui-part="cloned-chip">Cloned Buff</span>
        </template>
        <div class="clone-list" id="c7-clone-target" data-ui-slot="chips"></div>
      </div>

      <div id="c7-shadow-host" data-ui-part="shadow-host"></div>
    </div>`,
  ),
  setup(doc) {
    appendTemplateChip(doc, 'Haste +15%');
    const host = doc.getElementById('c7-shadow-host');
    if (host !== null && host.shadowRoot === null && typeof host.attachShadow === 'function') {
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML =
        '<style>.badge { background: #238636; color: #fff; padding: 6px 10px; border-radius: 6px; font-weight: 700; }</style><div class="badge" id="c7-shadow-badge">Open ShadowRoot Encapsulated Badge</div>';
    }
  },
  toggles: [
    {
      id: 'c7-contain',
      label: 'object-fit: contain',
      apply(doc, active) {
        doc.getElementById('c7-img')?.classList.toggle('contain', active);
        const label = doc.getElementById('c7-fit-label');
        if (label !== null)
          label.textContent = active ? 'object-fit: contain' : 'object-fit: cover';
      },
    },
    {
      id: 'c7-clone-more',
      label: 'Clone 3 Extra <template> Chips',
      apply(doc, active) {
        const target = doc.getElementById('c7-clone-target');
        if (target === null) return;
        target.innerHTML = '';
        appendTemplateChip(doc, 'Haste +15%');
        if (active) {
          appendTemplateChip(doc, 'Crit +8%');
          appendTemplateChip(doc, 'Armor +220');
          appendTemplateChip(doc, 'Shield +500');
        }
      },
    },
  ],
  verify(ctx) {
    const target = ctx.document.getElementById('c7-clone-target');
    const host = ctx.document.getElementById('c7-shadow-host');
    const shadowBadge = host?.shadowRoot?.getElementById('c7-shadow-badge') ?? null;
    return [
      {
        id: 'c7-template-cloned',
        label: '<template> content clones into live DOM',
        passed: (target?.children.length ?? 0) >= 1,
        severity: 'high',
        detail: `clonedChildren=${target?.children.length ?? 0}`,
      },
      {
        id: 'c7-shadow-root',
        label: 'Open ShadowRoot attaches and renders encapsulated child',
        passed: shadowBadge !== null && shadowBadge.getBoundingClientRect().height > 10,
        severity: 'high',
        detail: `shadowBadge=${shadowBadge !== null}, h=${shadowBadge?.getBoundingClientRect().height ?? 0}`,
      },
    ];
  },
};

function appendTemplateChip(doc: Document, label: string): void {
  const tpl = doc.getElementById('c7-chip-template') as HTMLTemplateElement | null;
  const target = doc.getElementById('c7-clone-target');
  if (tpl === null || target === null) return;
  const frag = tpl.content.cloneNode(true) as DocumentFragment;
  const chip = frag.querySelector('.clone-chip');
  if (chip !== null) chip.textContent = label;
  target.appendChild(frag);
}
