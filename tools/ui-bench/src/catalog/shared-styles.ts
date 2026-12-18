export const CATALOG_BASE_CSS = `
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
    line-height: 1.45;
  }
  button, input, select { font-family: "DejaVu Sans", sans-serif; }
  textarea { font-family: "DejaVu Sans Mono", monospace; }
  .bench-shell {
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 100%;
  }
  .bench-card {
    background: #161b22;
    border: 1px solid #30363d;
    border-radius: 8px;
    padding: 10px 12px;
  }
  .bench-row {
    display: flex;
    gap: 10px;
    align-items: center;
    flex-wrap: wrap;
  }
  .muted { color: #8b949e; }
  .accent { color: #58a6ff; }
`;

export function wrapBenchHtml(title: string, extraCss: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>${CATALOG_BASE_CSS}\n${extraCss}</style>
</head>
<body>
${bodyHtml}
</body>
</html>`;
}
