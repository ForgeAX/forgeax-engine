import type { BenchCase } from '../harness/types.ts';

export const C1_DOCUMENT_CANVAS: BenchCase = {
  id: 'C1-document-canvas',
  title: 'C1: Document Shell & Canvas 2D',
  summary:
    'Exercises all 9 documentElements (html, head, body, meta, link, title, style, canvas, noscript) with dynamic style injection and 2D canvas drawing.',
  category: 'catalog',
  group: 'C1',
  tags: ['html', 'head', 'body', 'meta', 'link', 'title', 'style', 'canvas', 'noscript'],
  attributes: ['charset', 'lang', 'rel', 'href', 'width', 'height', 'data-ui-part'],
  portableCheck: true,
  width: 640,
  height: 360,
  html: `<!doctype html>
<html lang="en" id="c1-html">
<head id="c1-head">
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>C1 Document Shell &amp; Canvas</title>
  <link rel="icon" href="data:image/png;base64,iVBORw0KGgo=">
  <style id="c1-base-style">
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: #0d1117;
      color: #e6edf3;
      font-family: "DejaVu Sans", sans-serif;
      font-size: 13px;
    }
    .shell { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 12px; }
    .canvas-row { display: flex; gap: 14px; align-items: center; }
    #c1-canvas { border: 2px solid #58a6ff; border-radius: 6px; background: #090d14; }
    .noscript-box { padding: 8px; background: #3b1f2b; border: 1px solid #f85149; border-radius: 6px; }
  </style>
</head>
<body id="c1-body">
  <div class="shell" data-ui-part="c1-shell">
    <div class="card" id="c1-meta-card" data-ui-part="meta-card">
      <strong>Document Metadata Shell</strong>
      <div id="c1-title-readout" data-ui-part="title-readout">Title: C1 Document Shell &amp; Canvas</div>
    </div>
    <div class="card canvas-row" id="c1-canvas-card" data-ui-part="canvas-card">
      <canvas id="c1-canvas" data-ui-part="hero-canvas" width="240" height="120"></canvas>
      <div id="c1-canvas-info" data-ui-part="canvas-info">
        <div>2D Vector Radar Canvas (240x120)</div>
        <div id="c1-theme-label" data-ui-part="theme-label">Theme: Dark</div>
      </div>
    </div>
    <noscript id="c1-noscript">
      <div class="noscript-box" id="c1-noscript-inner">Fallback noscript content</div>
    </noscript>
  </div>
</body>
</html>`,
  setup(doc) {
    drawRadarCanvas(doc, false);
  },
  toggles: [
    {
      id: 'c1-light-theme',
      label: 'Inject Light <style>',
      apply(doc, active) {
        const existing = doc.getElementById('c1-injected-style');
        if (active) {
          if (existing === null) {
            const style = doc.createElement('style');
            style.id = 'c1-injected-style';
            style.textContent =
              'body { background: #eef3f8; color: #1f2328; } .card { background: #ffffff; border-color: #c8d1dc; }';
            doc.head?.appendChild(style);
          }
        } else {
          existing?.remove();
        }
        const label = doc.getElementById('c1-theme-label');
        if (label !== null) label.textContent = active ? 'Theme: Light (Injected)' : 'Theme: Dark';
      },
    },
    {
      id: 'c1-alt-canvas',
      label: 'Alternate Canvas Frame',
      apply(doc, active) {
        drawRadarCanvas(doc, active);
      },
    },
  ],
  verify(ctx) {
    const canvas = ctx.document.getElementById('c1-canvas');
    const titleEl = ctx.document.querySelector('title');
    const styleEl = ctx.document.getElementById('c1-base-style');
    const canvasRect = canvas?.getBoundingClientRect();
    return [
      {
        id: 'c1-canvas-layout',
        label: 'Canvas maintains 240x120 box geometry',
        passed:
          canvasRect !== undefined &&
          Math.abs(canvasRect.width - 244) <= 6 &&
          Math.abs(canvasRect.height - 124) <= 6,
        severity: 'high',
        detail: `rect=${canvasRect?.width ?? 0}x${canvasRect?.height ?? 0}`,
      },
      {
        id: 'c1-document-nodes',
        label: 'Head metadata nodes (<title>, <style>) remain queryable',
        passed: titleEl !== null && styleEl !== null,
        severity: 'medium',
        detail: `title=${titleEl !== null}, style=${styleEl !== null}`,
      },
    ];
  },
};

function drawRadarCanvas(doc: Document, alternate: boolean): void {
  const canvas = doc.getElementById('c1-canvas') as HTMLCanvasElement | null;
  if (canvas === null) return;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;
  ctx.clearRect(0, 0, 240, 120);
  ctx.fillStyle = alternate ? '#10253f' : '#09131f';
  ctx.fillRect(0, 0, 240, 120);
  ctx.strokeStyle = alternate ? '#f2cc60' : '#3fb950';
  ctx.lineWidth = 2;
  ctx.strokeRect(10, 10, 220, 100);
  ctx.fillStyle = alternate ? '#ff7b72' : '#58a6ff';
  ctx.beginPath();
  ctx.arc(alternate ? 160 : 80, 60, 28, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#e6edf3';
  ctx.fillRect(24, 24, 48, 12);
}
