import type { AtlasPage } from './atlas-types.ts';

function makeMetadataHeadTagPage(cfg: {
  readonly tag: 'head' | 'title' | 'meta' | 'link' | 'noscript';
  readonly nameZh: string;
  readonly roleEn: string;
  readonly attrsList: readonly string[];
  readonly sampleAttrs: string;
  readonly accent: string;
}): AtlasPage {
  const t = cfg.tag;
  const isSelfClosing = t === 'meta' || t === 'link';
  const rawNode = isSelfClosing
    ? `<${t} ${cfg.sampleAttrs}>`
    : `<${t} ${cfg.sampleAttrs}>Inert Metadata Payload</${t}>`;

  return {
    id: `tag-${t}`,
    dimension: 'html',
    badge: `<${t}>`,
    title: `Document ${cfg.roleEn} (<${t}>) — UA display: none, Zero Layout Footprint & CSS Reveal Probe`,
    titleZh: `<${t}> ${cfg.nameZh} — 原生默认 display: none 零布局干扰、DOM 属性读取与强制显形探针`,
    subtitle: `5 blocks dedicated specifically to <${t}>: UA display: none zero-footprint proof, Flex/Grid gap immunity, live DOM attribute reflection into HUD, CSS display: block override probe, and attribute-driven sibling theming.`,
    subtitleZh: `5 组独立专页测试：严苛验证 <${t}> 默认 display: none 零像素干扰、不占用 Flex/Grid 槽位、DOM 元数据反射读取，以及通过 CSS display: block 强制将元数据节点可视化渲染的引擎奇技！`,
    section: 'html-document-custom',
    tags: [t],
    defaultDisplay: 'none',
    attributes: [`<${t}>`, 'UA display: none', ...cfg.attrsList],
    specimens: [
      {
        id: `${t}-ua-display-none-proof`,
        propDim: 'props',
        title: `01 · UA Default display: none — Embedded <${t}> Produces Zero Visual Box`,
        titleZh: `01 · 原生默认 display: none 零像素证明 — 行内穿插 <${t}> 绝不产生可见盒或空隙`,
        description: `Verifies UA stylesheet rule ${t} { display: none } leaves surrounding inline boxes seamlessly joined.`,
        descriptionZh: `检验引擎 UA 样式表对 <${t}> 的默认隐藏规则：穿插在紧邻胶囊之间不留一丝缝隙。`,
        attrs: [`UA ${t} { display: none }`, ...cfg.attrsList],
        height: 114,
        bodyHtml: `<div class="sp-card sp-row" style="gap:0;">
          <span style="background:#2563eb;padding:5px 10px;border-radius:6px 0 0 6px;font-weight:700;">LEFT</span>${rawNode}<span style="background:#059669;padding:5px 10px;border-radius:0 6px 6px 0;font-weight:700;">RIGHT (0px seam)</span>
        </div>`,
      },
      {
        id: `${t}-flex-grid-immunity`,
        propDim: 'size-box',
        title: `02 · Flex Gap & 3-Column Grid Immunity — <${t}> Consumes Zero Tracks`,
        titleZh: `02 · Flex gap 与 3 列 Grid 轨道免疫 — 穿插 <${t}> 绝不产生双倍间距或挤占格子`,
        description: `Places <${t}> inside a 3-column grid to confirm visible cards remain aligned on row 1.`,
        descriptionZh: `在 3 列网格卡片之间穿插 <${t}>，验证可见卡片依然紧密排在同一行。`,
        attrs: ['grid-template-columns: repeat(3, 1fr)'],
        height: 118,
        bodyHtml: `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
          <div class="sp-card">Cell A</div>${rawNode}<div class="sp-card">Cell B</div>${rawNode}<div class="sp-card">Cell C</div>
        </div>`,
      },
      {
        id: `${t}-dom-reflection-readout`,
        propDim: 'states',
        title: `03 · Live DOM Query Reflection (doc.querySelector('${t}') Metadata Inspector)`,
        titleZh: `03 · DOM 树解析与属性反射校验 (运行时读取 <${t}> 元数据渲染至状态卡)`,
        description: `Queries parsed <${t}> node in setup(doc) to prove full DOM preservation in both engines.`,
        descriptionZh: `验证虽然 <${t}> 视觉隐藏，但双方 DOM 解析器均完整保留其节点与属性供运行时查询。`,
        attrs: [`querySelector('${t}')`],
        height: 120,
        bodyHtml: `<div class="sp-card" style="border-color:${cfg.accent};">
          ${rawNode}
          <div style="font-weight:700;color:${cfg.accent};">Parsed &lt;${t}&gt; Node Inspector</div>
          <div id="probe-${t}-out" class="sp-caption" style="font-family:'DejaVu Sans Mono',monospace;">Checking...</div>
        </div>`,
        setup(doc) {
          const nodes = doc.querySelectorAll(t);
          const out = doc.getElementById(`probe-${t}-out`);
          if (out) {
            out.textContent = `Found ${nodes.length} <${t}> node(s) in DOM · tagName=${nodes[0]?.tagName ?? 'N/A'}`;
          }
        },
      },
      {
        id: `${t}-css-display-block-reveal-probe`,
        propDim: 'color-surface',
        title: `04 · CSS Override Probe — Revealing <${t}> Visually via display: block & ::after attr()`,
        titleZh: `04 · 经典 CSS 极客探针 — 对 <${t}> 强制设 display: block + ::after content: attr() 可视化显形！`,
        description: `Famous CSS trick: head/title/meta/link are normal DOM elements that CAN be styled as visible cards when display: block is set (except noscript when scripting is on)!`,
        descriptionZh: `极客级 Web 标准探针：在 CSS 中将 <${t}> 设为 display: block 并用 ::after attr() 提取属性，对比浏览器与 Blitz 的元标签显形能力！`,
        attrs: [`${t} { display: block }`, 'content: attr(...)'],
        height: 126,
        css: `.rev-stage ${t} { display:block; padding:8px 12px; border-radius:8px; background:#172554; border:1.5px solid ${cfg.accent}; color:#f8fafc; font-family:'DejaVu Sans Mono',monospace; font-size:11px; }
              .rev-stage ${t}::before { content:"<${t}> revealed via CSS display:block · "; color:${cfg.accent}; font-weight:700; }`,
        bodyHtml: `<div class="rev-stage"><div class="sp-card"><span class="sp-pill">CSS display:block probe on &lt;${t}&gt;</span>${rawNode}</div></div>`,
      },
      {
        id: `${t}-has-metadata-theming`,
        propDim: 'composition',
        title: `05 · Metadata-Driven Container Theming via :has(${t}[...]) Relational Selector`,
        titleZh: `05 · 元数据驱动 UI 主题切换 — 利用 :has(${t}) 根据文档元标签自动切换卡片配色`,
        description: `Uses CSS :has(${t}) to theme a HUD container based on embedded metadata tags.`,
        descriptionZh: `利用现代 CSS :has(${t}) 检测容器内是否携带指定元标签，自动点亮对应主题色边框。`,
        attrs: [`:has(${t})`],
        height: 118,
        css: `.mhost { padding:9px 12px; border-radius:8px; border:1.5px solid #334155; background:#131b2e; }
              .mhost:has(${t}) { border-color:${cfg.accent}; background:#0f172a; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="mhost">${rawNode}<strong style="color:${cfg.accent};">Matched :has(&lt;${t}&gt;)</strong></div>
          <div class="mhost"><strong>Control (No &lt;${t}&gt;)</strong></div>
        </div>`,
      },
    ],
  };
}

export const SPEC_HTML_DOCUMENT_AND_DRAG: readonly AtlasPage[] = [
  {
    id: 'css-html-drag-drop',
    dimension: 'css',
    badge: 'draggable & drag',
    title:
      'HTML Drag-and-Drop & Pointer Drag — draggable, Grab Handles, Ghost Proxy, Dropzones & Resize',
    titleZh:
      'HTML Drag 拖拽与指针交互全集 — draggable 属性、抓取手柄、悬浮幽灵态、投放区反馈与拖拽缩放',
    subtitle:
      '6 blocks + LIVE Dual-Engine Interactive Pointer Drag: covers draggable="true|false", user-select/touch-action, lifted drag ghost + dashed origin slot, valid/rejected dropzones, CSS resize handles, and RPG inventory drag-swap!',
    subtitleZh:
      '6 组深度差分 + 双引擎实时鼠标拖拽舞台：完整覆盖 draggable="true|false"、防选字 user-select:none、拖拽悬浮幽灵卡与原位虚线占位槽、合法/拒绝投放区高亮、分栏拖拽手柄及游戏背包格子拖拽换位（第 6 块可直接用鼠标实时拖动并同步驱动 Blitz WASM 渲染）！',
    section: 'css-layout-effects',
    tags: ['div', 'span', 'button'],
    defaultDisplay: 'block',
    attributes: [
      'draggable="true"',
      'user-select: none',
      'touch-action: none',
      'cursor: grab | grabbing',
      'resize: both | horizontal',
      'transform: translate3d()',
    ],
    specimens: [
      {
        id: 'drag-attr-and-affordances',
        propDim: 'props',
        title:
          '01 · HTML draggable="true" vs "false", Grip Handle Dots, user-select: none & cursor: grab',
        titleZh:
          '01 · 原生 draggable="true" | "false" 属性选择、六点拖拽手柄、防误选 user-select: none',
        description:
          'Styles [draggable="true"] vs [draggable="false"] cards with grip handle dots, cursor: grab, and user-select: none.',
        descriptionZh:
          '对比 [draggable="true"] 可拖拽模块（带六点手柄与 user-select: none 防刷蓝选字）与 [draggable="false"] 锁定固定槽。',
        attrs: ['draggable="true"', 'draggable="false"', 'user-select: none', 'cursor: grab'],
        height: 126,
        css: `.dcard { display:flex; align-items:center; gap:9px; padding:9px 11px; border-radius:8px; background:#131b2e; border:1.5px solid #334155; user-select:none; touch-action:none; }
              .dcard[draggable="true"] { border-color:#38bdf8; cursor:grab; background:#172554; }
              .dcard[draggable="false"] { opacity:0.55; border-style:dashed; }
              .grip { display:grid; grid-template-columns:3px 3px; gap:2px; }
              .grip i { width:3px; height:3px; border-radius:999px; background:#7dd3fc; display:block; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="dcard" draggable="true">
            <span class="grip"><i></i><i></i><i></i><i></i><i></i><i></i></span>
            <div><strong>draggable="true"</strong><div class="sp-caption">cursor: grab · user-select: none</div></div>
          </div>
          <div class="dcard" draggable="false">
            <div><strong>draggable="false"</strong><div class="sp-caption">Pinned HUD Anchor (Locked)</div></div>
          </div>
        </div>`,
      },
      {
        id: 'drag-lifted-ghost-and-origin-placeholder',
        propDim: 'states',
        title:
          '02 · Active Mid-Drag Lifecycle — Dashed Origin Placeholder + Lifted Tilted Drag Ghost Proxy',
        titleZh:
          '02 · 拖拽进行中三态视觉：原位虚线幽灵占位槽 + 抬起倾斜投影跟随卡 (rotate 3deg + scale 1.04)',
        description:
          'Tests simultaneous rendering of the 35%-opacity origin placeholder slot and elevated z-index tilted floating drag proxy.',
        descriptionZh:
          '还原拖拽交互最核心的视觉层次：原位置留下半透明虚线空槽，被抓起的卡片叠加 rotate(3deg) scale(1.04) 与深层悬浮投影！',
        attrs: [
          'opacity: 0.38 dashed slot',
          'transform: translate() rotate(3deg) scale(1.04)',
          'z-index: 50',
        ],
        height: 138,
        css: `.board { position:relative; display:grid; grid-template-columns:repeat(3,1fr); gap:10px; padding:8px; background:#090d16; border:1px solid #28354f; border-radius:9px; height:102px; }
              .slot { padding:8px; border-radius:7px; background:#131b2e; border:1px solid #334155; font-size:11px; }
              .origin-ghost { border:1.5px dashed #38bdf8; background:rgba(56,189,248,0.07); color:#64748b; }
              .floating-proxy { position:absolute; left:156px; top:12px; width:146px; padding:9px 11px; border-radius:8px; background:linear-gradient(135deg,#1d4ed8,#7c3aed); border:1.5px solid #e0e7ff; color:#fff; font-weight:700; transform:rotate(3.5deg) scale(1.04); box-shadow:0 16px 28px rgba(0,0,0,0.85); z-index:50; pointer-events:none; }`,
        bodyHtml: `<div class="board">
          <div class="slot"><strong>Card #1</strong><div class="sp-caption">Static</div></div>
          <div class="slot origin-ghost"><strong>Card #2</strong><div class="sp-caption">Origin placeholder</div></div>
          <div class="slot"><strong>Card #3</strong><div class="sp-caption">Target</div></div>
          <div class="floating-proxy">⠿ Dragging Card #2<div style="font-size:10px;font-weight:400;color:#dbeafe;">+24px, +8px proxy</div></div>
        </div>`,
      },
      {
        id: 'drag-dropzone-feedback-states',
        propDim: 'color-surface',
        title:
          '03 · Drop Target States — Idle Dropzone · Valid dragover Glow · Rejected Target · Insertion Line',
        titleZh:
          '03 · 投放目标区四态反馈 (空闲虚线区 · 合法悬停翠绿发光 · 类型不符红框拒绝 · 列表插入指示线)',
        description:
          'Compares idle, valid-accept, invalid-reject dropzones, and Kanban horizontal insertion indicator line.',
        descriptionZh:
          '同屏对比文件/装备拖拽投放区的四种标准反馈：空闲等待、可投放翠绿光环、职业不符禁止红框，以及看板排序蓝色插入横线！',
        attrs: ['[data-drop="idle|valid|reject"]', 'insertion indicator bar'],
        height: 136,
        css: `.dz { padding:8px; border-radius:8px; text-align:center; font-size:10.5px; font-weight:700; display:flex; flex-direction:column; justify-content:center; height:84px; }`,
        bodyHtml: `<div class="sp-grid-4">
          <div class="dz" style="border:1.5px dashed #475569;background:#131b2e;color:#94a3b8;">Idle Dropzone<span class="sp-caption">Drop pak</span></div>
          <div class="dz" style="border:2px dashed #22c55e;background:rgba(34,197,94,0.14);color:#86efac;box-shadow:0 0 0 3px rgba(34,197,94,0.22);">✓ Valid Hover<span class="sp-caption">Release to equip</span></div>
          <div class="dz" style="border:2px solid #f43f5e;background:rgba(244,63,94,0.14);color:#fda4af;">✕ Rejected<span class="sp-caption">Heavy Class Only</span></div>
          <div class="sp-card" style="display:flex;flex-direction:column;justify-content:space-between;height:84px;">
            <div style="font-size:10px;">Item Above</div>
            <div style="height:3px;background:#38bdf8;border-radius:999px;box-shadow:0 0 8px #38bdf8;position:relative;"></div>
            <div style="font-size:10px;">Insert Line</div>
          </div>
        </div>`,
      },
      {
        id: 'drag-resize-and-split-sash',
        propDim: 'size-box',
        title: '04 · CSS resize: both / horizontal & IDE Split-Pane Draggable Sash Divider',
        titleZh: '04 · 原生 CSS resize 右下角拖拽缩放手柄与编辑器双栏拖拽分割条 (Split Sash)',
        description:
          'Tests native CSS resize corner grip (overflow: auto + resize: horizontal/both) alongside a custom split-pane drag sash.',
        descriptionZh:
          '左侧检验原生 CSS resize: both 右下角斜纹缩放三角与 Blitz 的差异，右侧检验 IDE/引擎编辑器常用的可拖拽分栏竖条！',
        attrs: ['resize: both', 'overflow: auto', 'cursor: col-resize'],
        height: 132,
        css: `.sash-wrap { display:grid; grid-template-columns:1fr 8px 1fr; height:84px; border:1px solid #334155; border-radius:8px; overflow:hidden; background:#131b2e; }
              .sash { background:#1e293b; border-left:1px solid #38bdf8; border-right:1px solid #38bdf8; display:flex; align-items:center; justify-content:center; cursor:col-resize; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div style="width:185px;height:84px;overflow:auto;resize:both;padding:8px 10px;border-radius:7px;border:1.5px solid #a855f7;background:#131b2e;font-size:11px;">
            <strong>CSS resize: both</strong>
            <div class="sp-caption">Native bottom-right corner grip</div>
          </div>
          <div class="sash-wrap">
            <div style="padding:8px;font-size:11px;"><strong>Scene Tree</strong><div class="sp-caption">48% pane</div></div>
            <div class="sash"><span style="width:2px;height:24px;background:#7dd3fc;border-radius:2px;"></span></div>
            <div style="padding:8px;font-size:11px;background:#090d16;"><strong>Viewport</strong><div class="sp-caption">52% pane</div></div>
          </div>
        </div>`,
      },
      {
        id: 'drag-rpg-inventory-grid-swap',
        propDim: 'typography',
        title:
          '05 · Practical RPG 5-Slot Hotbar Drag-Swap (Multi-Font Item Badge + Stack Count + Target Glow)',
        titleZh: '05 · 实战游戏快捷栏拖拽换位 (原槽虚化 + 悬浮传说武器卡 + 目标槽位吸附高亮)',
        description:
          'Renders a 5-slot action hotbar mid-drag with OCR-A keybind numbers, Antonio rarity tag, and swap preview.',
        descriptionZh:
          '综合演练游戏背包/技能栏拖拽换位：包含左上角按键号、右下角堆叠数、源格子半透残影与目标第 4 格吸附绿框。',
        attrs: ['game inventory drag-swap', 'Antonio + OCR-A'],
        height: 136,
        css: `.hbar { position:relative; display:grid; grid-template-columns:repeat(5,1fr); gap:8px; padding:8px; background:#070b14; border:1px solid #28354f; border-radius:10px; }
              .hslot { position:relative; height:64px; border-radius:7px; background:#131b2e; border:1.5px solid #2b3b59; padding:5px 6px; display:flex; flex-direction:column; justify-content:space-between; }
              .hk { font-family:'DejaVu Sans Mono',monospace; font-size:9px; color:#94a3b8; }`,
        bodyHtml: `<div class="hbar">
          <div class="hslot"><span class="hk">[1]</span><strong style="font-size:10px;color:#7dd3fc;">Pulse</strong></div>
          <div class="hslot" style="opacity:0.32;border-style:dashed;"><span class="hk">[2]</span><span style="font-size:10px;">Dragging...</span></div>
          <div class="hslot"><span class="hk">[3]</span><strong style="font-size:10px;color:#c084fc;">Blink</strong></div>
          <div class="hslot" style="border:2px solid #22c55e;background:#052e16;box-shadow:0 0 12px rgba(34,197,94,0.35);"><span class="hk" style="color:#86efac;">[4] DROP</span><span style="font-size:9px;color:#86efac;">Swap Slot</span></div>
          <div class="hslot"><span class="hk">[5]</span><strong style="font-size:10px;">Medkit ×3</strong></div>
          <div style="position:absolute;left:188px;top:4px;width:96px;padding:6px 8px;border-radius:8px;background:#422006;border:1.5px solid #facc15;box-shadow:0 12px 22px #000;transform:rotate(-4deg);pointer-events:none;">
            <div style="font-family:'Antonio',sans-serif;font-size:13px;font-weight:700;color:#fef08a;">SUNFIRE BLADE</div>
            <div style="font-family:'DejaVu Sans Mono',monospace;font-size:9px;color:#fde047;">MYTHIC · +420</div>
          </div>
        </div>`,
      },
      {
        id: 'live-dual-engine-pointer-drag-arena',
        propDim: 'composition',
        title:
          '06 · LIVE Interactive Dual-Engine Drag Arena — Grab & Drag Tokens Synchronously in Browser + Blitz!',
        titleZh:
          '06 · 【真交互】双引擎实时同步鼠标拖拽舞台 — 直接按住下方模块拖动，Blitz WASM 实时同步跟手重绘！',
        description:
          'Grab [DRAG ME A] or [DRAG ME B] inside the left Browser pane (or right Blitz canvas!) and drag freely — coordinates & dropzone snap sync live across BOTH Browser DOM and Blitz WASM!',
        descriptionZh:
          '直接在左侧浏览器视口或右侧 Blitz 画布上按住 [可拖拽芯片 A / B] 自由移动！指针坐标与右侧吸附投放区高亮会实时同步写入 Blitz WASM 并逐帧光栅重绘！',
        attrs: ['live pointerdown/pointermove', 'sync Blitz WASM re-render', 'dropzone hit-snap'],
        height: 148,
        css: `#drag-arena { position:relative; width:100%; height:118px; background:#080d18; border:1px solid #2b3b59; border-radius:9px; overflow:hidden; user-select:none; touch-action:none; }
              #dz-target { position:absolute; right:12px; top:12px; width:142px; height:92px; border:2px dashed #38bdf8; border-radius:8px; background:rgba(56,189,248,0.08); display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; }
              #dz-target[data-hot="1"] { border-color:#22c55e; border-style:solid; background:rgba(34,197,94,0.2); box-shadow:0 0 14px rgba(34,197,94,0.35); }
              .live-drag-node { position:absolute; width:126px; padding:7px 10px; border-radius:8px; font-weight:700; font-size:11px; cursor:grab; box-shadow:0 6px 14px rgba(0,0,0,0.65); }
              .live-drag-node[data-grabbed="1"] { transform:scale(1.04); box-shadow:0 12px 24px rgba(0,0,0,0.9); z-index:40; }`,
        bodyHtml: `<div id="drag-arena" data-interactive-drag="1">
          <div id="dz-target">
            <strong id="dz-label" style="font-size:11px;color:#7dd3fc;">SNAP DROPZONE</strong>
            <span class="sp-caption">Drag chip here -></span>
          </div>
          <div id="drag-chip-a" class="live-drag-node" draggable="true" style="left:14px;top:14px;background:linear-gradient(135deg,#2563eb,#06b6d4);border:1.5px solid #bae6fd;color:#fff;">
            ⠿ DRAG CHIP A
            <div id="drag-pos-a" style="font-family:'DejaVu Sans Mono',monospace;font-size:9.5px;font-weight:400;color:#e0f2fe;">x:14 y:14</div>
          </div>
          <div id="drag-chip-b" class="live-drag-node" draggable="true" style="left:148px;top:62px;background:linear-gradient(135deg,#7c3aed,#ec4899);border:1.5px solid #f5d0fe;color:#fff;">
            ⠿ DRAG CHIP B
            <div id="drag-pos-b" style="font-family:'DejaVu Sans Mono',monospace;font-size:9.5px;font-weight:400;color:#fae8ff;">x:148 y:62</div>
          </div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-html',
    dimension: 'html',
    badge: '<html>',
    title:
      'Document Root (<html>) — :root CSS Variables, rem Base Font-Size, dir="rtl" & Background Canvas',
    titleZh: '<html> 文档根节点标签 — :root 全局变量、rem 基准字号缩放、dir="rtl" 镜像与画布传播',
    subtitle:
      '5 blocks dedicated specifically to <html>: :root custom properties, rem unit root font-size scaling, dir="rtl" & lang attributes, root background propagation, and 4-font cascade.',
    subtitleZh:
      '5 组独立专页测试：专门检验 <html> (:root) 全局 CSS 变量作用域、rem 单位相对根字号动态缩放、dir="rtl" 双向排版传播与根背景画布合成！',
    section: 'html-document-custom',
    tags: ['html', 'body'],
    defaultDisplay: 'block',
    attributes: ['lang', 'dir="ltr|rtl"', ':root { --var }', 'html { font-size } -> rem'],
    specimens: [
      {
        id: 'html-root-css-variables',
        propDim: 'props',
        title: '01 · :root (<html>) Design Token Cascade & Scoped Theme Token Override',
        titleZh: '01 · :root (<html>) 全局设计变量定义与子树局部作用域变量覆盖',
        description:
          'Defines --brand, --radius, and --surface on :root (html) and verifies descendant inheritance.',
        descriptionZh:
          '在 html:root 上声明全局色彩与圆角变量，检验深层后代读取与局部子树重定义覆盖。',
        attrs: ['html:root { --accent }', 'var(--accent)'],
        height: 120,
        css: `:root { --rt-accent: #38bdf8; --rt-bg: #172554; }
              .tcard { padding:8px 10px; border-radius:8px; border:1.5px solid var(--rt-accent); background:var(--rt-bg); color:var(--rt-accent); font-weight:700; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="tcard">Inherited from html:root</div>
          <div class="tcard" style="--rt-accent:#4ade80;--rt-bg:#052e16;">Scoped Token Override</div>
        </div>`,
      },
      {
        id: 'html-rem-scaling-probe',
        propDim: 'size-box',
        title:
          '02 · Root Font-Size -> rem Unit Multiplication (1rem · 1.25rem · 1.5rem Padding & Text)',
        titleZh: '02 · <html> 根字号驱动全套 rem 尺寸与字号倍率计算 (1rem · 1.25rem · 1.5rem)',
        description:
          'Verifies that rem lengths resolve strictly against <html> root font-size rather than parent em.',
        descriptionZh:
          '嵌套在 font-size: 6px 的干扰父容器内部，检验 rem 依然严格锚定 <html> 根字号而不被父级缩小！',
        attrs: ['1rem vs 1em inside 6px parent'],
        height: 124,
        bodyHtml: `<div style="font-size:6px;" class="sp-grid-2">
          <div class="sp-card" style="font-size:1.15rem;"><strong>1.15rem</strong> ignores 6px parent &amp; anchors to &lt;html&gt;!</div>
          <div class="sp-card" style="font-size:2em;color:#fde047;"><strong>2em</strong> (6px × 2 = 12px) relative to parent</div>
        </div>`,
      },
      {
        id: 'html-dir-lang-propagation',
        propDim: 'states',
        title:
          '03 · Directionality & Language Selectors (:lang(en) · [dir="rtl"] Flex & Text Mirroring)',
        titleZh: '03 · 根节点语言伪类 :lang(en) 与 dir="rtl" 从右向左流式镜像',
        description:
          'Tests :lang() pseudo-class matching from <html lang="en"> alongside dir="rtl" flex reversal.',
        descriptionZh:
          '验证后代节点继承 <html lang="en"> 命中 :lang(en) 伪类，以及 RTL 主轴自动镜像反转。',
        attrs: ['<html lang="en">', ':lang(en)', 'dir="rtl"'],
        height: 120,
        css: `.lprobe:lang(en) { border-color:#22c55e; color:#86efac; }`,
        bodyHtml: `<div class="sp-grid-2">
          <div class="sp-card lprobe"><strong>Matched :lang(en)</strong><div class="sp-caption">Inherited from &lt;html lang="en"&gt;</div></div>
          <div class="sp-card" dir="rtl" style="display:flex;gap:6px;align-items:center;"><span class="sp-pill">1st</span><span class="sp-pill">2nd (RTL)</span></div>
        </div>`,
      },
      {
        id: 'html-canvas-surface-propagation',
        propDim: 'color-surface',
        title: '04 · html vs body Viewport Canvas Background & Border Framing',
        titleZh: '04 · <html> 根视口色板与内嵌 <body> 卡片盒的双层画布嵌套关系',
        description:
          'Demonstrates <html> acting as an outer frame around an inset rounded container.',
        descriptionZh: '检验根节点 <html> 与内部主画布的双层边框、背景与阴影合成。',
        attrs: ['html > body box hierarchy'],
        height: 118,
        bodyHtml: `<div style="padding:8px;border-radius:10px;background:linear-gradient(90deg,#0f172a,#1e1b4b);border:1px solid #6366f1;">
          <div style="padding:8px 10px;border-radius:6px;background:#090d16;border:1px solid #38bdf8;display:flex;justify-content:space-between;">
            <strong>Root Viewport Frame</strong><span class="sp-pill">100% × 100%</span>
          </div>
        </div>`,
      },
      {
        id: 'html-root-font-cascade',
        propDim: 'typography',
        title: '05 · Root Typography Inheritance & 4-Font Override Matrix',
        titleZh: '05 · <html> 根字体默认继承与四套真实字体族局部切换',
        description: 'Verifies root DejaVu Sans inheritance and clean per-subtree font overrides.',
        descriptionZh: '检验从 <html> 继承的默认字体与四个子树字体族覆盖优先级。',
        attrs: ['html font-family cascade'],
        height: 120,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sp-card">Inherited Sans</div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">Mono Subtree</div>
          <div class="sp-card" style="font-family:'Antonio',sans-serif;font-size:16px;color:#fde047;">ANTONIO</div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">OCR_ROOT</div>
        </div>`,
      },
    ],
  },
  makeMetadataHeadTagPage({
    tag: 'head',
    nameZh: '文档元数据头部容器',
    roleEn: 'Metadata Head Container',
    attrsList: ['display: none', 'metadata parent'],
    sampleAttrs: 'data-profile="blitz-2x"',
    accent: '#38bdf8',
  }),
  {
    id: 'tag-body',
    dimension: 'html',
    badge: '<body>',
    title: 'Document Body (<body>) — UA 8px Margin vs Reset, Flex/Grid App Shell, Themes & Fonts',
    titleZh: '<body> 文档主体标签 — 原生默认 8px 外边距与清零、满屏 Flex/Grid 壳层、主题色与四字体',
    subtitle:
      '5 blocks dedicated specifically to <body>: classic UA 8px margin simulation vs margin: 0 reset, full-height flex column shell, body color/line-height inheritance, dark/light themes, and 4 fonts.',
    subtitleZh:
      '5 组独立专页测试：涵盖 Web 开发者必知的 <body> 原生 8px 默认外边距与清零对比、粘性底栏 Flex 壳层、全局行高颜色继承、深浅双主题与四套字体！',
    section: 'html-document-custom',
    tags: ['body'],
    defaultDisplay: 'block',
    attributes: [
      'UA margin: 8px',
      'margin: 0',
      'min-height: 100%',
      'color / background inheritance',
    ],
    specimens: [
      {
        id: 'body-8px-margin-vs-reset',
        propDim: 'size-box',
        title: '01 · Classic UA body { margin: 8px } Offset vs Modern margin: 0 Full-Bleed Reset',
        titleZh: '01 · 经典浏览器 UA 默认 body { margin: 8px } 白边偏移 vs margin: 0 贴边铺满对比',
        description:
          'Visualizes why forgetting body { margin: 0 } leaves an 8px gutter around full-screen HUDs.',
        descriptionZh:
          '直观展示未重置 8px 默认外边距产生的四周留缝，与 margin: 0 满屏贴边 HUD 的盒模型区别。',
        attrs: ['margin: 8px (UA)', 'margin: 0 (reset)'],
        height: 128,
        bodyHtml: `<div class="sp-grid-2">
          <div style="background:#050811;border:1px dashed #475569;border-radius:7px;height:78px;overflow:hidden;">
            <div style="margin:8px;height:60px;background:#172554;border:1px solid #38bdf8;padding:6px;font-size:11px;">8px UA margin gap</div>
          </div>
          <div style="background:#050811;border:1px dashed #22c55e;border-radius:7px;height:78px;overflow:hidden;">
            <div style="margin:0;height:100%;background:#052e16;border:1px solid #22c55e;padding:6px;font-size:11px;">margin: 0 Full-bleed</div>
          </div>
        </div>`,
      },
      {
        id: 'body-sticky-footer-flex-shell',
        propDim: 'composition',
        title:
          '02 · Full-Height Flex Column App Shell (Header + flex: 1 Main + Pinned Bottom Footer)',
        titleZh: '02 · 满高纵向 Flex 应用壳层 (顶栏 + flex: 1 自动撑开主区 + 贴底状态栏)',
        description:
          'Standard body { display: flex; flex-direction: column } pinning footer to bottom edge.',
        descriptionZh:
          '检验纵向 Flex 容器中中间内容较短时，flex: 1 自动把底栏推至视口最底边的布局能力。',
        attrs: ['flex-direction: column', 'main { flex: 1 }'],
        height: 136,
        bodyHtml: `<div style="display:flex;flex-direction:column;height:102px;border:1px solid #38bdf8;border-radius:8px;overflow:hidden;background:#0f172a;">
          <div style="padding:4px 10px;background:#172554;font-weight:700;font-size:10.5px;">Top Bar (24px)</div>
          <div style="flex:1;padding:6px 10px;font-size:11px;color:#cbd5e1;">flex: 1 Body Workspace expands to push footer down</div>
          <div style="padding:4px 10px;background:#131b2e;border-top:1px solid #28354f;font-size:10px;color:#4ade80;">Pinned Bottom Status Bar</div>
        </div>`,
      },
      {
        id: 'body-theme-palettes',
        propDim: 'color-surface',
        title: '03 · Body Surface Palettes (Obsidian Dark · Daylight Paper · Cyberpunk Neon)',
        titleZh: '03 · 三套全局 Body 视觉主题色板 (曜石暗黑 · 极简浅白 · 赛博霓虹紫)',
        description:
          'Tests inherited foreground/background contrast across 3 complete surface palettes.',
        descriptionZh: '同屏验证暗色、浅色与赛博霓虹三套全局色板的文字对比度与卡片层次。',
        attrs: ['dark / light / cyber palettes'],
        height: 124,
        bodyHtml: `<div class="sp-grid-3">
          <div style="padding:10px;border-radius:8px;background:#0b101b;border:1px solid #28354f;color:#eef2ff;"><strong>Dark Body</strong><div class="sp-caption">#0b101b</div></div>
          <div style="padding:10px;border-radius:8px;background:#f8fafc;border:1px solid #cbd5e1;color:#0f172a;"><strong>Light Body</strong><div style="font-size:10px;color:#475569;">#f8fafc</div></div>
          <div style="padding:10px;border-radius:8px;background:#18072c;border:1px solid #d946ef;color:#fae8ff;"><strong>Cyber Body</strong><div style="font-size:10px;color:#f0abfc;">#18072c</div></div>
        </div>`,
      },
      {
        id: 'body-overflow-clipping',
        propDim: 'states',
        title:
          '04 · Viewport Overflow Control (overflow: hidden HUD Lock vs Clipped Decorative Glow)',
        titleZh: '04 · 视口边界溢出裁剪 (overflow: hidden 截断装饰性大光斑防滚动条抖动)',
        description:
          'Clips decorative corner glow orbs cleanly inside an overflow: hidden body viewport.',
        descriptionZh:
          '在面板角落放置半截超出边界的发光圆球，检验 overflow: hidden 干净裁切不漏边。',
        attrs: ['overflow: hidden'],
        height: 118,
        bodyHtml: `<div style="position:relative;height:82px;border-radius:9px;border:1px solid #38bdf8;background:#090d16;overflow:hidden;padding:10px 12px;">
          <strong>Clipped Viewport Backdrop</strong>
          <div class="sp-caption">Corner orb clipped cleanly at border box</div>
          <div style="position:absolute;right:-24px;bottom:-24px;width:78px;height:78px;border-radius:999px;background:radial-gradient(circle,#38bdf8,transparent 70%);"></div>
        </div>`,
      },
      {
        id: 'body-four-fonts',
        propDim: 'typography',
        title: '05 · Global Body Font Stack Switching Across All 4 Loaded TTF Families',
        titleZh: '05 · 全局四套真实字体切换与行高继承验证',
        description:
          'Compares body-level typography presets across Sans, Mono, Antonio, and OCR-A.',
        descriptionZh: '对比将界面主字体切换为四套不同真实 TTF 字体时的全局排版面貌。',
        attrs: ['4 font families'],
        height: 122,
        bodyHtml: `<div class="sp-grid-4">
          <div class="sp-card" style="font-family:'DejaVu Sans',sans-serif;"><strong>Sans UI</strong><div class="sp-caption">1.42 lh</div></div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;"><strong>Mono IDE</strong><div class="sp-caption">Fixed</div></div>
          <div class="sp-card" style="font-family:'Antonio',sans-serif;font-size:15px;color:#fde047;"><strong>ANTONIO HUD</strong><div class="sp-caption">Display</div></div>
          <div class="sp-card" style="font-family:'DejaVu Sans Mono',monospace;font-size:10.5px;color:#86efac;"><strong>OCR_TERM</strong><div class="sp-caption">Tactical</div></div>
        </div>`,
      },
    ],
  },
  {
    id: 'tag-style',
    dimension: 'html',
    badge: '<style>',
    title:
      'Embedded Stylesheet (<style>) — Cascade Order, Specificity, !important, @media & Live Reveal',
    titleZh: '<style> 内嵌样式表标签 — 多块级联覆盖顺序、选择器权重、!important 与 @media 规则',
    subtitle:
      '5 blocks dedicated specifically to <style>: multi-<style> source-order cascade, ID > class > tag specificity, !important override, @media query evaluation, and CSS-revealed live code block!',
    subtitleZh:
      '5 组独立专页测试：专门检验多段 <style> 按源码顺序后覆盖前、ID/Class/标签选择器权重计算、!important 提权、@media 查询匹配及极客自显形代码块！',
    section: 'html-document-custom',
    tags: ['style', 'div'],
    defaultDisplay: 'none',
    attributes: [
      'cascade order',
      'specificity (#id > .cls > tag)',
      '!important',
      '@media (min-width)',
    ],
    specimens: [
      {
        id: 'style-multi-tag-cascade-order',
        propDim: 'props',
        title:
          '01 · Multiple <style> Blocks Source-Order Cascade (Later <style> Wins Equal Specificity)',
        titleZh: '01 · 多段 <style> 标签源码级联顺序 (同权重下后出现的 <style> 覆盖前一段)',
        description:
          'Places two inline <style> tags with identical .cas-target selector; second block must win!',
        descriptionZh:
          '在 body 内连续声明两段同权重的 <style>，验证后一段翠绿样式严格覆盖前一段红色样式！',
        attrs: ['multiple <style> cascade'],
        height: 118,
        bodyHtml: `<div>
          <style>.cas-box { padding:9px 12px; border-radius:8px; background:#4c0519; border:2px solid #f43f5e; color:#fda4af; font-weight:700; }</style>
          <style>.cas-box { background:#052e16; border-color:#22c55e; color:#86efac; }</style>
          <div class="cas-box">2nd &lt;style&gt; Block Won Equal-Specificity Cascade (Emerald!)</div>
        </div>`,
      },
      {
        id: 'style-specificity-ladder',
        propDim: 'states',
        title:
          '02 · Selector Specificity Arena (#id [1,0,0] > .class [0,1,0] > element [0,0,1] & !important)',
        titleZh:
          '02 · 选择器权重阶梯对决 (#id 胜过 .class · .class 胜过标签 · !important 终极提权)',
        description:
          'Declares #id, .class, tag, and !important in reverse order inside <style> to prove specificity math.',
        descriptionZh:
          '故意将高权重选择器写在前面、低权重写在后面，严苛检验 Stylo 与 Chromium 的权重优先级计算！',
        attrs: ['#id (1,0,0)', '.cls (0,1,0)', '!important'],
        height: 124,
        bodyHtml: `<div>
          <style>
            #sp-id-win { border:2px solid #38bdf8; background:#172554; color:#bae6fd; }
            .sp-cls-lose { border:2px solid #f43f5e; background:#4c0519; }
            .sp-imp-base { border:2px solid #22c55e !important; background:#052e16 !important; color:#86efac !important; }
            #sp-imp-id { border:2px solid #f43f5e; background:#4c0519; }
          </style>
          <div class="sp-grid-2">
            <div id="sp-id-win" class="sp-cls-lose" style="padding:8px 10px;border-radius:7px;font-weight:700;">#id beats later .class</div>
            <div id="sp-imp-id" class="sp-imp-base" style="padding:8px 10px;border-radius:7px;font-weight:700;">!important beats #id</div>
          </div>
        </div>`,
      },
      {
        id: 'style-media-query-evaluation',
        propDim: 'size-box',
        title: '03 · @media (min-width: 300px) vs @media (max-width: 200px) Viewport Rule Matching',
        titleZh: '03 · <style> 内嵌 @media (min-width: 300px) 媒体查询视口宽度实时命中测试',
        description:
          'Inside our 470px benchmark viewport, @media (min-width: 300px) MUST match while max-width: 200px must not!',
        descriptionZh:
          '在 470px 宽测试视口内，验证 @media (min-width: 300px) 精准激活而窄屏规则不误触发！',
        attrs: ['@media (min-width: 300px)'],
        height: 118,
        bodyHtml: `<div>
          <style>
            .mq-card { padding:9px 12px; border-radius:8px; border:2px solid #475569; background:#131b2e; font-weight:700; }
            @media (min-width: 300px) { .mq-card { border-color:#38bdf8; background:#172554; color:#7dd3fc; } }
            @media (max-width: 200px) { .mq-card { border-color:#f43f5e; background:#4c0519; } }
          </style>
          <div class="mq-card">Matched @media (min-width: 300px) at 470px Viewport</div>
        </div>`,
      },
      {
        id: 'style-visible-self-rendering-code',
        propDim: 'color-surface',
        title:
          '04 · Live Self-Applying Visible <style style="display:block; white-space:pre"> Block!',
        titleZh:
          '04 · 自描述可见 <style> 极客技巧 — 让 <style> 标签既生效染色又把自己源码作为代码块显示出来！',
        description:
          'Classic HTML/CSS trick: setting display: block; white-space: pre on <style> renders its live CSS text!',
        descriptionZh:
          '前端经典演示神技：把 <style> 设为 display: block; white-space: pre，它既控制页面颜色又将自身 CSS 源码渲染在屏幕上！',
        attrs: ['style { display: block; white-space: pre }'],
        height: 128,
        bodyHtml: `<div class="sp-grid-2" style="align-items:center;">
          <style style="display:block;white-space:pre;padding:8px;border-radius:7px;background:#040810;border:1px solid #22c55e;color:#86efac;font-family:'DejaVu Sans Mono',monospace;font-size:10px;">.self-demo {\n  background: #3b0764;\n  border: 2px solid #e879f9;\n}</style>
          <div class="self-demo" style="padding:12px;border-radius:8px;font-weight:700;color:#fae8ff;">Styled by the visible &lt;style&gt; tag on the left!</div>
        </div>`,
      },
      {
        id: 'style-font-rules-injection',
        propDim: 'typography',
        title: '05 · Scoped Utility Classes Inside <style> Switching All 4 Loaded Font Families',
        titleZh: '05 · 通过内嵌 <style> 工具类统一调度四套真实 TTF 字体族',
        description:
          'Tests class-driven typography utilities declared inside an inline <style> stylesheet.',
        descriptionZh: '在 <style> 中定义四套字体工具类并批量应用到同行徽章。',
        attrs: ['.u-sans / .u-mono / .u-ant / .u-ocr'],
        height: 118,
        bodyHtml: `<div>
          <style>
            .uf { padding:7px 8px; border-radius:7px; background:#131b2e; border:1px solid #2b3b59; text-align:center; }
            .u-s { font-family:'DejaVu Sans',sans-serif; font-weight:700; }
            .u-m { font-family:'DejaVu Sans Mono',monospace; color:#7dd3fc; }
            .u-a { font-family:'Antonio',sans-serif; font-size:16px; color:#fde047; }
            .u-o { font-family:'DejaVu Sans Mono',monospace; font-size:10.5px; color:#86efac; }
          </style>
          <div class="sp-grid-4"><div class="uf u-s">Sans</div><div class="uf u-m">Mono</div><div class="uf u-a">ANTONIO</div><div class="uf u-o">OCR_A</div></div>
        </div>`,
      },
    ],
  },
  makeMetadataHeadTagPage({
    tag: 'title',
    nameZh: '文档标题元数据标签',
    roleEn: 'Title Metadata',
    attrsList: ['document.title', 'display: none'],
    sampleAttrs: 'id="doc-title-probe"',
    accent: '#a855f7',
  }),
  makeMetadataHeadTagPage({
    tag: 'meta',
    nameZh: '视口与字符集元信息标签',
    roleEn: 'Meta Tag',
    attrsList: ['name="viewport"', 'charset="utf-8"', 'content'],
    sampleAttrs: 'name="theme-color" content="#38bdf8"',
    accent: '#22c55e',
  }),
  makeMetadataHeadTagPage({
    tag: 'link',
    nameZh: '外部资源关联标签',
    roleEn: 'External Resource Link',
    attrsList: ['rel="icon|preload"', 'href', 'as="font"'],
    sampleAttrs: 'rel="preload" href="https://blitz-bench.local/item-gem.png" as="image"',
    accent: '#facc15',
  }),
  makeMetadataHeadTagPage({
    tag: 'noscript',
    nameZh: '无脚本环境回退容器标签',
    roleEn: 'No-Script Fallback',
    attrsList: ['scripting-enabled suppression', 'fallback markup'],
    sampleAttrs: 'data-fallback="static"',
    accent: '#fb7185',
  }),
  {
    id: 'tag-x-blitz-badge',
    dimension: 'html',
    badge: '<x-blitz-badge>',
    title:
      'Autonomous Custom Element (<x-blitz-badge>) — Unknown Tag Inline Default, Shadow DOM & Tokens',
    titleZh:
      '<x-blitz-badge> 自定义 Web Component 标签 — 默认 inline 流、属性驱动主题、open ShadowRoot 与插槽',
    subtitle:
      '5 blocks dedicated specifically to custom hyphenated elements (<x-blitz-badge>): HTML5 inline default for unknown tags, display: inline-flex promotion, data-tier attribute theming, attachShadow({mode:"open"}), and 4-font HUD badges.',
    subtitleZh:
      '5 组独立专页测试：检验带连字符自定义元素默认 inline 行为、升级为 inline-flex 组件、自定义属性选择器驱动稀有度配色、open Shadow DOM 样式隔离及四套字体徽章！',
    section: 'html-document-custom',
    tags: ['x-blitz-badge', 'span'],
    defaultDisplay: 'inline',
    attributes: [
      'custom-element',
      'tier="mythic|epic"',
      'attachShadow({ mode: "open" })',
      ':defined',
    ],
    specimens: [
      {
        id: 'custom-inline-default-vs-block',
        propDim: 'props',
        title: '01 · HTML5 Custom Element Default (display: inline) vs Styled Component Box',
        titleZh: '01 · 自定义标签原生默认 display: inline 流式行为 vs 升级为 inline-flex 胶囊组件',
        description:
          'Per HTML spec, all unknown/custom hyphenated elements default to display: inline until styled.',
        descriptionZh:
          '检验 HTML5 核心规则：任何自定义连字符标签在未设 display 时必须作为普通 inline 盒无缝排在句子中间！',
        attrs: ['UA display: inline', 'display: inline-flex'],
        height: 118,
        bodyHtml: `<div class="sp-card" style="font-size:12.5px;">
          Text before <x-blitz-badge style="color:#7dd3fc;font-weight:700;">[Inline &lt;x-blitz-badge&gt;]</x-blitz-badge> and
          <x-blitz-badge style="display:inline-flex;align-items:center;padding:3px 10px;border-radius:999px;background:#2563eb;color:#fff;font-weight:700;font-size:11px;">Pill Component</x-blitz-badge>
        </div>`,
      },
      {
        id: 'custom-attribute-variants',
        propDim: 'color-surface',
        title: '02 · Declarative Custom Attribute Variants (tier="common | rare | epic | mythic")',
        titleZh: '02 · 自定义属性选择器驱动组件多态配色 (x-blitz-badge[tier="rare|epic|mythic"])',
        description: 'Themes <x-blitz-badge> purely via custom tier="..." attribute selectors.',
        descriptionZh:
          '无需 JS，完全通过 x-blitz-badge[tier="..."] 属性选择器实现组件库的四种稀有度变体。',
        attrs: ['tier="common"', 'tier="rare"', 'tier="epic"', 'tier="mythic"'],
        height: 120,
        css: `x-blitz-badge { display:block; padding:8px; border-radius:8px; font-weight:700; text-align:center; border:1.5px solid #475569; background:#131b2e; }
              x-blitz-badge[tier="rare"] { border-color:#38bdf8; background:#172554; color:#7dd3fc; }
              x-blitz-badge[tier="epic"] { border-color:#c084fc; background:#2e1065; color:#f3e8ff; }
              x-blitz-badge[tier="mythic"] { border-color:#facc15; background:#422006; color:#fef08a; }`,
        bodyHtml: `<div class="sp-grid-4">
          <x-blitz-badge tier="common">Common</x-blitz-badge>
          <x-blitz-badge tier="rare">Rare +1</x-blitz-badge>
          <x-blitz-badge tier="epic">Epic +3</x-blitz-badge>
          <x-blitz-badge tier="mythic">Mythic ★</x-blitz-badge>
        </div>`,
      },
      {
        id: 'custom-open-shadow-dom-probe',
        propDim: 'states',
        title:
          '03 · Open ShadowRoot Encapsulation Probe (attachShadow({ mode: "open" }) Scoped CSS)',
        titleZh: '03 · Web Components Open ShadowRoot 封装样式隔离双引擎探针',
        description:
          'Attaches an open ShadowRoot with scoped <style> inside <x-blitz-badge> during setup(doc)!',
        descriptionZh:
          '高价值 Web Components 探针：运行时调用 attachShadow({mode:"open"}) 注入隔离样式，检验浏览器与 Blitz Shadow DOM 支持度！',
        attrs: ['attachShadow({ mode: "open" })', ':host'],
        height: 124,
        bodyHtml: `<div class="sp-grid-2" style="align-items:center;">
          <x-blitz-badge id="shadow-host-probe" style="display:block;"></x-blitz-badge>
          <div class="sp-card"><span class="inner-pill">Outer .inner-pill (Unstyled by Shadow CSS)</span></div>
        </div>`,
        setup(doc) {
          const host = doc.getElementById('shadow-host-probe');
          if (!host) return;
          if (typeof host.attachShadow === 'function' && !host.shadowRoot) {
            const sr = host.attachShadow({ mode: 'open' });
            sr.innerHTML = `<style>.inner-pill { display:block; padding:9px 12px; border-radius:8px; background:#052e16; border:1.5px solid #22c55e; color:#86efac; font-weight:700; }</style><span class="inner-pill">Open ShadowRoot Encapsulated!</span>`;
          } else {
            host.innerHTML = `<span style="display:block;padding:9px 12px;border-radius:8px;background:#422006;border:1.5px solid #f59e0b;color:#fde047;">Shadow DOM unavailable fallback</span>`;
          }
        },
      },
      {
        id: 'custom-sizing-layout-grid',
        propDim: 'size-box',
        title: '04 · Custom Element Acting Directly as CSS Grid & Flex Container',
        titleZh: '04 · 将 <x-blitz-badge> 直接设为 CSS Grid 与 Flex 复合容器的盒模型精度',
        description:
          'Proves Taffy treats custom elements identically to standard boxes under display: grid/flex.',
        descriptionZh:
          '验证布局引擎对自定义元素设置 display: grid 与 display: flex 时不存在任何二等公民限制。',
        attrs: ['x-blitz-badge { display: grid }'],
        height: 120,
        bodyHtml: `<x-blitz-badge style="display:grid;grid-template-columns:80px 1fr 70px;align-items:center;gap:10px;padding:9px 12px;border-radius:9px;background:#131b2e;border:1px solid #38bdf8;">
          <span class="sp-pill">GRID HOST</span>
          <strong>&lt;x-blitz-badge&gt; 3-Track Grid</strong>
          <span style="text-align:right;color:#4ade80;font-weight:700;">100%</span>
        </x-blitz-badge>`,
      },
      {
        id: 'custom-four-fonts',
        propDim: 'typography',
        title: '05 · 4 Loaded Font Families Rendered Inside <x-blitz-badge> HUD Widgets',
        titleZh: '05 · 自定义标签内四套真实字体切换对比 (Sans · Mono · Antonio · OCR-A)',
        description: 'Renders custom element badges across all 4 loaded TTF font families.',
        descriptionZh: '在 <x-blitz-badge> 内同屏对比四套真实 TTF 字体渲染。',
        attrs: ['4 font families in custom tag'],
        height: 120,
        css: `x-blitz-badge { display:block; padding:8px; border-radius:7px; background:#131b2e; border:1px solid #2b3b59; text-align:center; }`,
        bodyHtml: `<div class="sp-grid-4">
          <x-blitz-badge style="font-family:'DejaVu Sans',sans-serif;font-weight:700;">Sans</x-blitz-badge>
          <x-blitz-badge style="font-family:'DejaVu Sans Mono',monospace;color:#7dd3fc;">MONO</x-blitz-badge>
          <x-blitz-badge style="font-family:'Antonio',sans-serif;font-size:16px;font-weight:700;color:#fde047;">ANTONIO</x-blitz-badge>
          <x-blitz-badge style="font-family:'DejaVu Sans Mono',monospace;font-size:11px;color:#86efac;">OCR_X</x-blitz-badge>
        </div>`,
      },
    ],
  },
];
