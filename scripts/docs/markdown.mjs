export function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function slugify(text) {
  return (
    String(text)
      .toLowerCase()
      .replace(/`([^`]*)`/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'section'
  );
}

function sanitizeHref(href) {
  const decoded = href.replaceAll('&amp;', '&');
  if (/^\s*(?:javascript|vbscript|data):/i.test(decoded)) return '#';
  return escapeHtml(decoded);
}

function renderInline(raw) {
  const codeSpans = [];
  const withPlaceholders = String(raw).replace(/`([^`]+)`/g, (_match, code) => {
    const index = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `%%FORGEAXCODE${index}%%`;
  });

  let html = escapeHtml(withPlaceholders);

  html = html.replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g,
    (_m, label, href, title) => {
      const safeHref = sanitizeHref(href);
      const titleAttr = title ? ` title="${title}"` : '';
      return `<a href="${safeHref}"${titleAttr}>${label}</a>`;
    },
  );

  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  html = html.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  html = html.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  html = html.replace(/%%FORGEAXCODE(\d+)%%/g, (_m, index) => codeSpans[Number(index)] ?? '');
  return html;
}

function isTableSeparator(line) {
  return /^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i++;
      continue;
    }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isBlockStart(lines, i) {
  const line = lines[i];
  return (
    /^\s*$/.test(line) ||
    /^(`{3,}|~{3,})/.test(line) ||
    /^#{1,6}\s+/.test(line) ||
    /^\s*>\s?/.test(line) ||
    /^\s*(?:[-*+]|\d+\.)\s+/.test(line) ||
    /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line) ||
    (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
  );
}

function consumeFence(lines, start, fenceMatch) {
  const marker = fenceMatch[1];
  const lang = fenceMatch[2] ? ` class="language-${escapeHtml(fenceMatch[2])}"` : '';
  const codeLines = [];
  let i = start + 1;
  while (i < lines.length && !lines[i].startsWith(marker)) {
    codeLines.push(lines[i]);
    i++;
  }
  if (i < lines.length) i++;
  return {
    nextIndex: i,
    html: `<pre><code${lang}>${escapeHtml(codeLines.join('\n'))}</code></pre>`,
  };
}

function consumeBlockquote(lines, start) {
  const quoteLines = [];
  let i = start;
  while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
    quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
    i++;
  }
  const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(quoteLines[0] ?? '');
  if (alertMatch) {
    const kind = alertMatch[1].toLowerCase();
    const inner = renderMarkdown(quoteLines.slice(1).join('\n')).html;
    return {
      nextIndex: i,
      html: `<div class="callout callout-${kind}"><div class="callout-title">${escapeHtml(alertMatch[1].toUpperCase())}</div>${inner}</div>`,
    };
  }
  return {
    nextIndex: i,
    html: `<blockquote>${renderMarkdown(quoteLines.join('\n')).html}</blockquote>`,
  };
}

function consumeTable(lines, start) {
  const headerCells = splitTableRow(lines[start]);
  let i = start + 2;
  const rows = [];
  while (i < lines.length && lines[i].trim() !== '' && lines[i].includes('|')) {
    rows.push(splitTableRow(lines[i]));
    i++;
  }
  const thead = `<thead><tr>${headerCells.map((cell) => `<th>${renderInline(cell)}</th>`).join('')}</tr></thead>`;
  const tbody = `<tbody>${rows
    .map(
      (cells) =>
        `<tr>${headerCells.map((_h, idx) => `<td>${renderInline(cells[idx] ?? '')}</td>`).join('')}</tr>`,
    )
    .join('')}</tbody>`;
  return { nextIndex: i, html: `<div class="table-wrap"><table>${thead}${tbody}</table></div>` };
}

function consumeList(lines, start, ordered) {
  const tag = ordered ? 'ol' : 'ul';
  const itemRe = ordered ? /^\s*\d+\.\s+(.+)$/ : /^\s*[-*+]\s+(.+)$/;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const match = itemRe.exec(lines[i]);
    if (match) {
      items.push([match[1]]);
      i++;
      continue;
    }
    if (items.length > 0 && /^\s{2,}\S/.test(lines[i])) {
      items[items.length - 1].push(lines[i].trim());
      i++;
      continue;
    }
    break;
  }
  return {
    nextIndex: i,
    html: `<${tag}>${items.map((parts) => `<li>${renderInline(parts.join(' '))}</li>`).join('')}</${tag}>`,
  };
}

function consumeParagraph(lines, start) {
  const paraLines = [];
  let i = start;
  while (i < lines.length && !isBlockStart(lines, i)) {
    paraLines.push(lines[i].trim());
    i++;
  }
  return {
    nextIndex: i,
    html: paraLines.length > 0 ? `<p>${renderInline(paraLines.join(' '))}</p>` : null,
  };
}

/**
 * Deterministic Markdown-to-HTML converter for engine documentation.
 * Returns `{ html, headings }` so callers can build TOCs and anchors.
 */
export function renderMarkdown(source, options = {}) {
  const stripFirstH1 = options.stripFirstH1 === true;
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const headings = [];
  const usedIds = new Map();
  let skippedH1 = false;

  const uniqueId = (text) => {
    const base = slugify(text);
    const count = usedIds.get(base) ?? 0;
    usedIds.set(base, count + 1);
    return count === 0 ? base : `${base}-${count + 1}`;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }
    const fence = /^(`{3,}|~{3,})\s*([a-zA-Z0-9_+-]*)/.exec(line);
    if (fence) {
      const res = consumeFence(lines, i, fence);
      out.push(res.html);
      i = res.nextIndex;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2].trim();
      if (!(stripFirstH1 && level === 1 && !skippedH1)) {
        const id = uniqueId(text);
        headings.push({ level, id, text: text.replace(/`([^`]*)`/g, '$1') });
        out.push(`<h${level} id="${id}">${renderInline(text)}</h${level}>`);
      } else {
        skippedH1 = true;
      }
      i++;
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push('<hr>');
      i++;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const res = consumeBlockquote(lines, i);
      out.push(res.html);
      i = res.nextIndex;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const res = consumeTable(lines, i);
      out.push(res.html);
      i = res.nextIndex;
      continue;
    }
    const listMatch = /^(\s*)([-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (listMatch) {
      const res = consumeList(lines, i, /\d+\./.test(listMatch[2]));
      out.push(res.html);
      i = res.nextIndex;
      continue;
    }
    const para = consumeParagraph(lines, i);
    if (para.html) out.push(para.html);
    i = para.nextIndex;
  }

  return { html: out.join('\n'), headings };
}
