import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { SEARCH_JS, SITE_JS, STYLE_CSS } from './assets.mjs';
import { buildSnapshot, computeDiff, renderWhatsChangedMarkdown } from './diff.mjs';
import {
  buildClientUiStrings,
  createTranslator,
  getLocaleConfig,
  SUPPORTED_LOCALES,
} from './i18n.mjs';
import { escapeHtml, renderMarkdown, slugify } from './markdown.mjs';

function depthPrefix(relPath) {
  const depth = relPath.split('/').length - 1;
  return depth === 0 ? '' : '../'.repeat(depth);
}

function mdSiblingFor(htmlPath) {
  return htmlPath.replace(/\.html$/, '.md');
}

function estimateTokens(text) {
  return Math.max(1, Math.round(Buffer.byteLength(text, 'utf8') / 4));
}

function guideForLocale(guide, localeId) {
  if (localeId === 'zh-CN' && guide.zh) {
    return { ...guide.zh, translated: true };
  }
  return {
    title: guide.title,
    description: guide.description,
    markdown: guide.markdown,
    markdownHtml: guide.markdownHtml,
    translated: localeId !== 'zh-CN',
  };
}

function facadeDescForLocale(facade, localeId) {
  return localeId === 'zh-CN' && facade.descriptionZh ? facade.descriptionZh : facade.description;
}

function appendForAiCli(lines, cli, t) {
  if (cli.length === 0) return;
  lines.push(`### ${t('commandLine')} (${cli.length})`, '');
  for (const cmd of cli) {
    const flagSummary =
      cmd.flags.length > 0
        ? ` [${cmd.flags.slice(0, 6).join(', ')}${cmd.flags.length > 6 ? ', …' : ''}]`
        : '';
    lines.push(`- \`forgeax ${cmd.cliPath}\`: ${cmd.summary || cmd.title}${flagSummary}`);
  }
  lines.push('');
}

function appendForAiFacades(lines, facades, t) {
  const coreFacades = facades.filter((f) => f.tier !== 'compat');
  const compatFacades = facades.filter((f) => f.tier === 'compat');
  lines.push(`## ${t('publicApiFacades')} (${facades.length})`, '');
  for (const facade of coreFacades) {
    const sample = facade.symbols
      .slice(0, 12)
      .map((s) => `\`${s.name}\``)
      .join(', ');
    const more = facade.symbols.length > 12 ? `, … (+${facade.symbols.length - 12})` : '';
    lines.push(
      `- \`@forgeax/engine/${facade.subpath}\` (${facade.symbols.length}; \`api/facades/${facade.slug}.md\`): ${sample}${more}`,
    );
  }
  if (compatFacades.length > 0) {
    const modList = compatFacades.map((f) => `\`@forgeax/engine/${f.subpath}\``).join(', ');
    lines.push(`- Three.js compat (${compatFacades.length}): ${modList} — \`api/facades/\``);
  }
  lines.push('');
}

function appendForAiCapabilities(lines, capabilities, t) {
  if (capabilities.length === 0) return;
  const byForm = new Map();
  for (const cap of capabilities) {
    if (!byForm.has(cap.form)) byForm.set(cap.form, []);
    byForm.get(cap.form).push(cap.name);
  }
  lines.push(`## ${t('engineCapabilities')} (${capabilities.length})`, '');
  for (const [form, names] of byForm.entries()) {
    lines.push(`- **${form}** (${names.length}): ${names.join('; ')}`);
  }
  lines.push('');
}

function appendForAiErrorCodes(lines, errorCodes, t) {
  if (errorCodes.length === 0) return;
  const byFacade = new Map();
  for (const item of errorCodes) {
    if (!byFacade.has(item.facade)) byFacade.set(item.facade, []);
    byFacade.get(item.facade).push(item.code);
  }
  lines.push(`## ${t('closedErrorCodes')} (${errorCodes.length})`, '');
  for (const [facade, codes] of byFacade.entries()) {
    lines.push(`- \`${facade}\`: ${codes.map((c) => `\`${c}\``).join(', ')}`);
  }
  lines.push('');
}

function renderForAiBundle(model, diff, localeId) {
  const t = createTranslator(localeId);
  const lines = [
    `# ForgeAX Engine ${model.version} — ${t('copyForAi')}`,
    '',
    t('docIntroMd', { product: model.product, version: model.version }),
    '',
    '## Quickstart & CLI',
    '',
    '```bash',
    'forgeax project new <dir> --template game-3d',
    'forgeax dev start --root <dir>',
    'forgeax project play <script.mjs> --root <dir> --json',
    'forgeax project build --root <dir>',
    '```',
    '',
    '- TypeScript ESM 3D game engine (`@forgeax/engine/<facade>`, never physical `@forgeax/engine-*` packages).',
    '- Archetype ECS (`World`, `defineComponent`, `defineSystem`, `defineResource`, `defineSchedule`), WebGPU + native wgpu rendering, Rapier 3D physics, spatial audio, GPU VFX, procedural modeling, portable HTML/CSS UI.',
    '- Expected runtime failures return structured `Result` (`r.ok ? r.value : r.error`) with closed error-code unions.',
    '- Right-handed Y-up coordinate system, metres for distance, radians for angles unless a field specifies `Deg`.',
    '',
  ];

  appendForAiCli(lines, model.cli, t);

  if (model.domains.length > 0) {
    lines.push(`## ${t('coreApiDomains')}`, '');
    for (const domain of model.domains) lines.push(domain.markdown, '');
  }

  appendForAiFacades(lines, model.facades, t);
  appendForAiCapabilities(lines, model.capabilities, t);
  appendForAiErrorCodes(lines, model.errorCodes, t);

  if (model.guides.length > 0) {
    lines.push(`## ${t('guides')} (${model.guides.length})`, '');
    for (const g of model.guides) {
      const loc = guideForLocale(g, localeId);
      lines.push(`- [${loc.title}](../guides/${g.id}.md): ${loc.description}`);
    }
    lines.push('');
  }

  if (diff) {
    lines.push(
      `## ${t('whatChanged')} (${diff.previousVersion} → ${diff.currentVersion})`,
      '',
      `${t('diffAdded')}: ${diff.added.length}, ${t('diffChanged')}: ${diff.changed.length}, ${t('diffRemoved')}: ${diff.removed.length} (\`whats-changed/index.md\`).`,
      '',
    );
  }

  return `${lines.join('\n').trim()}\n`;
}

function renderLlmsTxt(model, forAiFilename, forAiTokens, localeId) {
  const t = createTranslator(localeId);
  const commitPart = model.commit ? `, commit ${model.commit.slice(0, 12)}` : '';
  const otherLangHref = localeId === 'zh-CN' ? '../llms.txt' : 'zh/llms.txt';
  const lines = [
    `# ${t('docTitle', { product: model.product, version: model.version })}`,
    '',
    `> ${t('llmsLead')}`,
    '',
    t('llmsIntro', { version: model.version, channel: model.channel, commitPart }),
    '',
    `## ${t('copyForAi')}`,
    '',
    `- [${model.product} ${model.version} — ${t('copyForAi')}](for-ai/${forAiFilename}): ${t('llmsForAiItem', { tokens: forAiTokens })}`,
    `- [${t('whatChanged')}](whats-changed/index.md): ${t('llmsDiffItem')}`,
    `- [${t('llmsOtherLang')}](${otherLangHref})`,
    '',
  ];

  if (model.guides.length > 0) {
    lines.push(`## ${t('guides')}`, '');
    for (const g of model.guides) {
      const loc = guideForLocale(g, localeId);
      lines.push(`- [${loc.title}](guides/${g.id}.md): ${loc.description}`);
    }
    lines.push('');
  }

  if (model.domains.length > 0) {
    lines.push(`## ${t('coreApiDomains')}`, '');
    for (const d of model.domains) {
      lines.push(`- [${d.title}](api/domains/${d.id}.md): ${d.summary}`);
    }
    lines.push('');
  }

  if (model.cli.length > 0) {
    lines.push(`## ${t('commandLine')}`, '');
    lines.push(
      `- [${t('commandLine')} (${model.cli.length})](api/cli/index.md): ${t('llmsCliItem')}`,
    );
    lines.push('');
  }

  lines.push(`## ${t('capabilities')} / ${t('schemas')} / ${t('errorCodes')}`, '');
  lines.push(
    `- [${t('engineCapabilities')} (${model.capabilities.length})](api/capabilities/index.md): ${t('llmsCapItem')}`,
  );
  for (const s of model.schemas) {
    lines.push(`- [${s.title}](api/schemas/${s.id}.md): ${s.description || s.file}`);
  }
  lines.push(
    `- [${t('closedErrorCodes')} (${model.errorCodes.length})](codes/index.md): ${t('llmsCodesItem')}`,
  );
  lines.push('');

  if (model.facades.length > 0) {
    lines.push(`## ${t('publicApiFacades')} (${model.facades.length})`, '');
    for (const f of model.facades) {
      const desc = facadeDescForLocale(f, localeId);
      lines.push(
        `- [@forgeax/engine/${f.subpath}](api/facades/${f.slug}.md): ${f.symbols.length} (${f.tier})${desc ? ` — ${desc}` : ''}`,
      );
    }
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}

function renderHtmlPage({
  model,
  localeId,
  relPath,
  areaId,
  title,
  summary,
  breadcrumbs,
  bodyHtml,
  mdHref,
  extraActionsHtml = '',
  homeUrl = '/',
  siteTitle = 'ForgeAX Docs',
}) {
  const loc = getLocaleConfig(localeId);
  const t = createTranslator(localeId);
  const root = depthPrefix(relPath);
  const verRoot = loc.prefix ? `../${root}` : root;
  const switchHref = loc.prefix ? `${verRoot}${relPath}` : `${verRoot}zh/${relPath}`;

  const crumbsHtml = breadcrumbs
    .map(([label, href], idx) => {
      const part = href
        ? `<a href="${escapeHtml(root + href)}">${escapeHtml(label)}</a>`
        : `<span>${escapeHtml(label)}</span>`;
      return idx === 0 ? part : `<span class="sep">/</span>${part}`;
    })
    .join('');

  const pageActions = mdHref
    ? `<div class="page-actions">
  <span class="badge ${escapeHtml(model.channel)}">${escapeHtml(model.version)} · ${escapeHtml(model.channel)}</span>
  ${extraActionsHtml}
  <button type="button" class="pill-btn copy-md" data-md="${escapeHtml(posix.basename(mdHref))}">${escapeHtml(t('copyMarkdown'))}</button>
  <a class="pill-btn" href="${escapeHtml(posix.basename(mdHref))}">${escapeHtml(t('viewMd'))}</a>
</div>`
    : '';

  const footerMeta = model.commit
    ? t('generatedFromSourceCommit', {
        product: escapeHtml(model.product),
        version: escapeHtml(model.version),
        commit: escapeHtml(model.commit.slice(0, 12)),
        date: escapeHtml(model.date),
      })
    : escapeHtml(
        t('generatedFromSource', {
          product: model.product,
          version: model.version,
          date: model.date,
        }),
      );

  return `<!doctype html>
<html lang="${escapeHtml(loc.lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — ${escapeHtml(model.product)} ${escapeHtml(model.version)}</title>
<link rel="stylesheet" href="${verRoot}assets/style.css">
<link rel="stylesheet" href="/_docs-theme/theme.css">
<script src="/_docs-theme/theme.js" defer></script>
</head>
<body data-root="${root}" data-ver-root="${verRoot}" data-lang="${escapeHtml(loc.lang)}" data-lang-prefix="${escapeHtml(loc.prefix)}" data-series="${escapeHtml(model.series)}" data-version="${escapeHtml(model.version)}" data-channel="${escapeHtml(model.channel)}" data-area="${escapeHtml(areaId)}" data-path="${escapeHtml(relPath)}" data-product="${escapeHtml(model.product)}">
<a class="skip" href="#main">${escapeHtml(t('skipToContent'))}</a>
<header class="topbar">
  <a class="brand" href="${root}index.html">
    <span class="brand-mark" aria-hidden="true">F</span>
    <span>${escapeHtml(siteTitle)}</span>
    <span class="sub">${escapeHtml(model.version)}</span>
  </a>
  <label class="version-picker">
    <select id="version-picker" aria-label="${escapeHtml(t('versionAria'))}">
      <option value="${escapeHtml(model.series)}" selected>${escapeHtml(model.version)}</option>
    </select>
  </label>
  <form class="search" role="search" onsubmit="return false">
    <input id="search-input" type="search" placeholder="${escapeHtml(t('searchPlaceholder'))}" data-empty="${escapeHtml(t('searchEmpty'))}" autocomplete="off" aria-label="${escapeHtml(t('searchAria'))}">
    <div id="search-results" class="search-results" hidden></div>
  </form>
  <div class="top-links">
    <a class="pill-btn primary" href="${root}for-ai/index.html">${escapeHtml(t('copyForAi'))}</a>
    <a class="pill-btn" href="${root}llms.txt">llms.txt</a>
    <a class="pill-btn lang-switch" href="${escapeHtml(switchHref)}" aria-label="${escapeHtml(t('switchAria'))}">${escapeHtml(t('switchLabel'))}</a>
    <a class="pill-btn" href="${escapeHtml(homeUrl)}">${escapeHtml(t('home'))}</a>
    <button type="button" class="pill-btn" id="theme-toggle" aria-label="${escapeHtml(t('themeAria'))}">${escapeHtml(t('theme'))}</button>
  </div>
</header>
<div class="layout">
  <nav class="sidebar" aria-label="${escapeHtml(t('navAria'))}">
    <details class="sidebar-toggle" open>
      <summary>${escapeHtml(t('documentation'))}</summary>
      <ul class="area-list"><li class="area"><a href="${root}index.html">${escapeHtml(t('overview'))}</a></li></ul>
      <div id="tree" class="tree"></div>
    </details>
  </nav>
  <main id="main" class="content">
    <div id="version-banner" class="banner" hidden></div>
    <article class="page">
      <nav class="crumbs" aria-label="${escapeHtml(t('breadcrumbAria'))}">${crumbsHtml}</nav>
      <h1>${escapeHtml(title)}</h1>
      ${summary ? `<p class="summary">${escapeHtml(summary)}</p>` : ''}
      ${pageActions}
      <div class="body">
${bodyHtml}
      </div>
    </article>
  </main>
</div>
<footer class="site-footer">
  <span>${footerMeta}</span>
  <span><a href="${root}llms.txt">llms.txt</a> · <a href="${root}for-ai/index.html">${escapeHtml(t('copyForAi'))}</a> · <a href="${root}whats-changed/index.html">${escapeHtml(t('whatChanged'))}</a> · <a href="${escapeHtml(switchHref)}">${escapeHtml(t('switchLabel'))}</a></span>
</footer>
<script src="${verRoot}assets/search.js" defer></script>
<script src="${verRoot}assets/site.js" defer></script>
</body>
</html>
`;
}

function renderFacadeMarkdown(facade, model, localeId) {
  const t = createTranslator(localeId);
  const desc = facadeDescForLocale(facade, localeId);
  const lines = [
    `# @forgeax/engine/${facade.subpath}`,
    '',
    `> ${t('facadeMeta', { product: model.product, version: model.version, tier: facade.tier, count: facade.symbols.length })}`,
    '',
  ];
  if (desc) lines.push(desc, '');
  lines.push('```ts', `import { ... } from '@forgeax/engine/${facade.subpath}';`, '```', '');
  lines.push(`## ${t('exportsHeading')}`, '');
  if (facade.symbols.length === 0) {
    lines.push(`_${t('noNamedExports')}_`, '');
  } else {
    for (const sym of facade.symbols) {
      lines.push(`### ${sym.name}`, '');
      lines.push(`- **${t('kindLabel')}**: \`${sym.kind}\``);
      lines.push(`- **${t('signatureLabel')}**: \`${sym.signature}\``);
      if (sym.summary) lines.push(`- **${t('summaryLabel')}**: ${sym.summary}`);
      if (sym.members.length > 0) {
        lines.push(
          '',
          `| ${t('memberCol')} | ${t('requiredCol')} | ${t('typeCol')} |`,
          '|---|---|---|',
        );
        for (const m of sym.members) {
          lines.push(
            `| \`${m.name}\` | ${m.optional ? t('no') : t('yes')} | \`${m.type.replaceAll('|', '\\|')}\` |`,
          );
        }
      }
      lines.push('');
    }
  }
  return `${lines.join('\n').trim()}\n`;
}

function renderFacadeHtmlBody(facade, localeId) {
  const t = createTranslator(localeId);
  const desc = facadeDescForLocale(facade, localeId);
  const parts = [];
  if (desc) parts.push(`<p>${escapeHtml(desc)}</p>`);
  parts.push(
    `<pre><code class="language-ts">import { ... } from '@forgeax/engine/${escapeHtml(facade.subpath)}';</code></pre>`,
  );
  parts.push(`<h2 id="exports">${escapeHtml(t('exportsHeading'))} (${facade.symbols.length})</h2>`);

  if (facade.symbols.length === 0) {
    parts.push(`<p><em>${escapeHtml(t('noNamedExports'))}</em></p>`);
    return parts.join('\n');
  }

  for (const sym of facade.symbols) {
    const id = `s-${slugify(sym.name)}`;
    parts.push(`<section class="symbol-entry" id="${id}">`);
    parts.push(
      `<div class="symbol-head"><span class="symbol-name">${escapeHtml(sym.name)}</span><span class="badge">${escapeHtml(sym.kind)}</span></div>`,
    );
    parts.push(`<div class="symbol-sig">${escapeHtml(sym.signature)}</div>`);
    if (sym.summary) parts.push(`<p>${escapeHtml(sym.summary)}</p>`);
    if (sym.members.length > 0) {
      parts.push(
        `<div class="table-wrap"><table><thead><tr><th>${escapeHtml(t('memberCol'))}</th><th>${escapeHtml(t('requiredCol'))}</th><th>${escapeHtml(t('typeCol'))}</th></tr></thead><tbody>`,
      );
      for (const m of sym.members) {
        parts.push(
          `<tr><td><code>${escapeHtml(m.name)}</code></td><td>${escapeHtml(m.optional ? t('no') : t('yes'))}</td><td><code>${escapeHtml(m.type)}</code></td></tr>`,
        );
      }
      parts.push('</tbody></table></div>');
    }
    parts.push('</section>');
  }
  return parts.join('\n');
}

function renderCliMarkdown(cli, model, localeId) {
  const t = createTranslator(localeId);
  const lines = [
    `# ForgeAX ${t('commandLine')}`,
    '',
    `> ${t('cliMeta', { product: model.product, version: model.version, count: cli.length })}`,
    '',
    t('cliHint'),
    '',
  ];

  const byGroup = new Map();
  for (const cmd of cli) {
    if (!byGroup.has(cmd.group)) byGroup.set(cmd.group, []);
    byGroup.get(cmd.group).push(cmd);
  }

  for (const [group, list] of byGroup.entries()) {
    lines.push(
      `## ${group}`,
      '',
      `| ${t('commandCol')} | ${t('descriptionCol')} | ${t('flagsCol')} |`,
      '|---|---|---|',
    );
    for (const cmd of list) {
      const flags = cmd.flags.length > 0 ? cmd.flags.map((f) => `\`${f}\``).join(', ') : '—';
      lines.push(
        `| \`forgeax ${cmd.cliPath}\` | ${(cmd.summary || cmd.title).replaceAll('|', '\\|')} | ${flags} |`,
      );
    }
    lines.push('');
  }
  return `${lines.join('\n').trim()}\n`;
}

function renderCapabilitiesMarkdown(capabilities, model, localeId) {
  const t = createTranslator(localeId);
  const lines = [
    `# ${t('engineCapabilities')}`,
    '',
    `> ${t('capabilitiesMeta', { product: model.product, version: model.version, count: capabilities.length })}`,
    '',
  ];
  const byForm = new Map();
  for (const cap of capabilities) {
    if (!byForm.has(cap.form)) byForm.set(cap.form, []);
    byForm.get(cap.form).push(cap);
  }
  for (const [form, list] of byForm.entries()) {
    lines.push(`## ${form} (${list.length})`, '');
    for (const cap of list) lines.push(`- ${cap.name}`);
    lines.push('');
  }
  return `${lines.join('\n').trim()}\n`;
}

function renderSchemaMarkdown(schemaObj, model, localeId) {
  const t = createTranslator(localeId);
  const lines = [
    `# ${schemaObj.title}`,
    '',
    `> ${t('schemaSourceMeta', { product: model.product, version: model.version, file: schemaObj.file })}`,
    '',
  ];
  if (schemaObj.description) lines.push(schemaObj.description, '');
  if (schemaObj.properties.length > 0) {
    lines.push(
      `## ${t('topLevelProps')}`,
      '',
      `| ${t('propertyCol')} | ${t('typeCol')} | ${t('requiredCol')} | ${t('descriptionCol')} |`,
      '|---|---|---|---|',
    );
    for (const p of schemaObj.properties) {
      lines.push(
        `| \`${p.name}\` | \`${String(p.type).replaceAll('|', '\\|')}\` | ${p.required ? t('yes') : t('no')} | ${p.description.replaceAll('|', '\\|')} |`,
      );
    }
    lines.push('');
  }
  if (schemaObj.defs.length > 0) {
    lines.push(
      `## ${t('definitions')}`,
      '',
      schemaObj.defs.map((d) => `- \`${d}\``).join('\n'),
      '',
    );
  }
  return `${lines.join('\n').trim()}\n`;
}

function renderErrorCodesMarkdown(errorCodes, model, localeId) {
  const t = createTranslator(localeId);
  const lines = [
    `# ${t('closedErrorCodes')}`,
    '',
    `> ${t('codesMeta', { product: model.product, version: model.version, count: errorCodes.length })}`,
    '',
  ];
  const byFacade = new Map();
  for (const entry of errorCodes) {
    if (!byFacade.has(entry.facade)) byFacade.set(entry.facade, []);
    byFacade.get(entry.facade).push(entry);
  }
  for (const [facade, list] of byFacade.entries()) {
    lines.push(
      `## @forgeax/engine/${facade} (${list.length})`,
      '',
      `| ${t('codeCol')} | ${t('typeCol')} | ${t('summaryLabel')} |`,
      '|---|---|---|',
    );
    for (const item of list) {
      lines.push(
        `| \`${item.code}\` | \`${item.typeName}\` | ${(item.summary || '').replaceAll('|', '\\|')} |`,
      );
    }
    lines.push('');
  }
  return `${lines.join('\n').trim()}\n`;
}

function renderGuidesSection(ctx) {
  const { model, localeId, t, writePage, pushSearch, docsCrumb } = ctx;
  const guidePages = [];
  for (const guide of model.guides) {
    const loc = guideForLocale(guide, localeId);
    const relPath = `guides/${guide.id}.html`;
    const rendered = renderMarkdown(loc.markdownHtml, { stripFirstH1: true });
    const noticeHtml = loc.translated
      ? ''
      : `<div class="banner">${escapeHtml(t('fallbackEnNotice'))}</div>`;
    const extraBadge = guide.internal
      ? `<span class="badge dev">${escapeHtml(t('internalBadge'))}</span>`
      : '';
    writePage({
      relPath,
      areaId: 'guides',
      title: loc.title,
      summary: loc.description,
      breadcrumbs: [
        [docsCrumb, 'index.html'],
        [t('guides'), 'guides/index.html'],
        [loc.title, null],
      ],
      bodyHtml: noticeHtml + rendered.html,
      markdown: `# ${loc.title}\n\n> ${model.product} ${model.version} · \`${guide.id}\`\n\n${loc.markdown.replace(/^#\s+.+\n?/, '')}\n`,
      extraActionsHtml: extraBadge,
    });
    guidePages.push([loc.title, relPath]);
    pushSearch(loc.title, relPath, t('areaGuide'), loc.description, `${guide.id} ${guide.title}`);
  }

  const guidesIndexMd = [
    `# ${t('guides')}`,
    '',
    `> ${t('guidesCountMeta', { product: model.product, version: model.version, count: model.guides.length })}`,
    '',
    ...model.guides.map((g) => {
      const loc = guideForLocale(g, localeId);
      return `- [${loc.title}](./${g.id}.md): ${loc.description}`;
    }),
    '',
  ].join('\n');
  const guidesIndexHtml = `<div class="card-grid">${model.guides
    .map((g) => {
      const loc = guideForLocale(g, localeId);
      return `<a class="card" href="${g.id}.html"><div class="card-title"><span>${escapeHtml(loc.title)}</span>${g.internal ? `<span class="badge dev">${escapeHtml(t('internalBadge'))}</span>` : ''}</div><div class="card-desc">${escapeHtml(loc.description)}</div></a>`;
    })
    .join('')}</div>`;
  writePage({
    relPath: 'guides/index.html',
    areaId: 'guides',
    title: t('guides'),
    summary: t('guidesSummary', { product: model.product, version: model.version }),
    breadcrumbs: [
      [docsCrumb, 'index.html'],
      [t('guides'), null],
    ],
    bodyHtml: guidesIndexHtml,
    markdown: guidesIndexMd,
  });
  return guidePages;
}

function renderDomainsSection(ctx) {
  const { model, t, writePage, pushSearch, docsCrumb } = ctx;
  const domainPages = [];
  for (const domain of model.domains) {
    const relPath = `api/domains/${domain.id}.html`;
    const rendered = renderMarkdown(domain.markdown, { stripFirstH1: true });
    writePage({
      relPath,
      areaId: 'domains',
      title: domain.title,
      summary: domain.summary,
      breadcrumbs: [
        [docsCrumb, 'index.html'],
        [t('coreApi'), 'api/domains/index.html'],
        [domain.title, null],
      ],
      bodyHtml: rendered.html,
      markdown: `${domain.markdown}\n`,
    });
    domainPages.push([domain.title, relPath]);
    pushSearch(domain.title, relPath, t('areaCoreApi'), domain.summary, domain.id);
  }
  const domainsIndexMd = [
    `# ${t('coreApiDomains')}`,
    '',
    `> ${t('domainsMeta', { product: model.product, version: model.version })}`,
    '',
    ...model.domains.map((d) => `- [${d.title}](./${d.id}.md): ${d.summary}`),
    '',
  ].join('\n');
  const domainsIndexHtml = `<div class="card-grid">${model.domains
    .map(
      (d) =>
        `<a class="card" href="${d.id}.html"><div class="card-title"><span>${escapeHtml(d.title)}</span></div><div class="card-desc">${escapeHtml(d.summary)}</div></a>`,
    )
    .join('')}</div>`;
  writePage({
    relPath: 'api/domains/index.html',
    areaId: 'domains',
    title: t('coreApiDomains'),
    summary: t('domainsSummary'),
    breadcrumbs: [
      [docsCrumb, 'index.html'],
      [t('coreApi'), null],
    ],
    bodyHtml: domainsIndexHtml,
    markdown: domainsIndexMd,
  });
  return domainPages;
}

function renderFacadesSection(ctx) {
  const { model, localeId, t, writePage, pushSearch, docsCrumb } = ctx;
  const facadePages = [];
  for (const facade of model.facades) {
    const relPath = `api/facades/${facade.slug}.html`;
    const desc = facadeDescForLocale(facade, localeId);
    const md = renderFacadeMarkdown(facade, model, localeId);
    const bodyHtml = renderFacadeHtmlBody(facade, localeId);
    const baseSummary = t('facadeExportsSummary', {
      count: facade.symbols.length,
      tier: facade.tier,
    });
    writePage({
      relPath,
      areaId: 'facades',
      title: `@forgeax/engine/${facade.subpath}`,
      summary: desc ? `${baseSummary} — ${desc}` : baseSummary,
      breadcrumbs: [
        [docsCrumb, 'index.html'],
        [t('publicApi'), 'api/facades/index.html'],
        [facade.subpath, null],
      ],
      bodyHtml,
      markdown: md,
      extraActionsHtml: `<span class="badge">${escapeHtml(facade.tier)}</span>`,
    });
    facadePages.push([facade.subpath, relPath]);
    pushSearch(
      `@forgeax/engine/${facade.subpath}`,
      relPath,
      t('areaPublicApi'),
      baseSummary,
      facade.subpath,
    );
    if (facade.tier !== 'compat') {
      for (const sym of facade.symbols) {
        pushSearch(
          sym.name,
          `${relPath}#s-${slugify(sym.name)}`,
          `API · ${facade.subpath}`,
          sym.summary || sym.signature,
          `${facade.subpath} ${sym.kind}`,
        );
      }
    }
  }
  const facadesIndexMd = [
    `# ${t('publicApiFacades')}`,
    '',
    `> ${t('facadesMeta', { product: model.product, version: model.version, count: model.facades.length })}`,
    '',
    `| ${t('facadeCol')} | ${t('tierCol')} | ${t('exportsCol')} | ${t('descriptionCol')} |`,
    '|---|---|---|---|',
    ...model.facades.map((f) => {
      const desc = facadeDescForLocale(f, localeId);
      return `| [\`@forgeax/engine/${f.subpath}\`](./${f.slug}.md) | \`${f.tier}\` | ${f.symbols.length} | ${desc.replaceAll('|', '\\|')} |`;
    }),
    '',
  ].join('\n');
  const facadesIndexHtml = `<div class="table-wrap"><table><thead><tr><th>${escapeHtml(t('facadeCol'))}</th><th>${escapeHtml(t('tierCol'))}</th><th>${escapeHtml(t('exportsCol'))}</th><th>${escapeHtml(t('descriptionCol'))}</th></tr></thead><tbody>${model.facades
    .map((f) => {
      const desc = facadeDescForLocale(f, localeId);
      return `<tr><td><a href="${f.slug}.html"><code>@forgeax/engine/${escapeHtml(f.subpath)}</code></a></td><td><span class="badge">${escapeHtml(f.tier)}</span></td><td>${f.symbols.length}</td><td>${escapeHtml(desc)}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
  writePage({
    relPath: 'api/facades/index.html',
    areaId: 'facades',
    title: t('publicApiFacades'),
    summary: t('facadesSummary', { count: model.facades.length }),
    breadcrumbs: [
      [docsCrumb, 'index.html'],
      [t('publicApi'), null],
    ],
    bodyHtml: facadesIndexHtml,
    markdown: facadesIndexMd,
  });
  return facadePages;
}

function renderCliCapabilitiesSchemas(ctx) {
  const { model, localeId, t, writePage, pushSearch, docsCrumb } = ctx;
  const cliMd = renderCliMarkdown(model.cli, model, localeId);
  writePage({
    relPath: 'api/cli/index.html',
    areaId: 'cli',
    title: t('commandLine'),
    summary: t('cliSummary', { count: model.cli.length }),
    breadcrumbs: [
      [docsCrumb, 'index.html'],
      [t('commandLine'), null],
    ],
    bodyHtml: renderMarkdown(cliMd, { stripFirstH1: true }).html,
    markdown: cliMd,
  });
  for (const cmd of model.cli) {
    pushSearch(
      `forgeax ${cmd.cliPath}`,
      `api/cli/index.html#${slugify(cmd.group)}`,
      t('areaCli'),
      cmd.summary || cmd.title,
      cmd.id,
    );
  }

  const capMd = renderCapabilitiesMarkdown(model.capabilities, model, localeId);
  writePage({
    relPath: 'api/capabilities/index.html',
    areaId: 'capabilities',
    title: t('engineCapabilities'),
    summary: t('capabilitiesSummary', { count: model.capabilities.length }),
    breadcrumbs: [
      [docsCrumb, 'index.html'],
      [t('capabilities'), null],
    ],
    bodyHtml: renderMarkdown(capMd, { stripFirstH1: true }).html,
    markdown: capMd,
  });

  const schemaPages = [];
  for (const s of model.schemas) {
    const relPath = `api/schemas/${s.id}.html`;
    const md = renderSchemaMarkdown(s, model, localeId);
    writePage({
      relPath,
      areaId: 'schemas',
      title: s.title,
      summary: s.description || s.file,
      breadcrumbs: [
        [docsCrumb, 'index.html'],
        [t('schemas'), 'api/schemas/index.html'],
        [s.title, null],
      ],
      bodyHtml: renderMarkdown(md, { stripFirstH1: true }).html,
      markdown: md,
    });
    schemaPages.push([s.title, relPath]);
    pushSearch(s.title, relPath, t('areaSchema'), s.description, s.file);
  }
  const schemasIndexMd = [
    `# ${t('schemas')}`,
    '',
    ...model.schemas.map((s) => `- [${s.title}](./${s.id}.md): ${s.description || s.file}`),
    '',
  ].join('\n');
  writePage({
    relPath: 'api/schemas/index.html',
    areaId: 'schemas',
    title: t('schemas'),
    summary: t('schemasSummary'),
    breadcrumbs: [
      [docsCrumb, 'index.html'],
      [t('schemas'), null],
    ],
    bodyHtml: `<div class="card-grid">${model.schemas
      .map(
        (s) =>
          `<a class="card" href="${s.id}.html"><div class="card-title"><span>${escapeHtml(s.title)}</span></div><div class="card-desc">${escapeHtml(s.description || s.file)}</div></a>`,
      )
      .join('')}</div>`,
    markdown: schemasIndexMd,
  });
  return schemaPages;
}

function renderCodesAndDiff(ctx) {
  const { model, diff, localeId, t, writePage, pushSearch, docsCrumb } = ctx;
  const codesMd = renderErrorCodesMarkdown(model.errorCodes, model, localeId);
  writePage({
    relPath: 'codes/index.html',
    areaId: 'codes',
    title: t('closedErrorCodes'),
    summary: t('codesSummary', { count: model.errorCodes.length }),
    breadcrumbs: [
      [docsCrumb, 'index.html'],
      [t('errorCodes'), null],
    ],
    bodyHtml: renderMarkdown(codesMd, { stripFirstH1: true }).html,
    markdown: codesMd,
  });
  for (const c of model.errorCodes) {
    pushSearch(
      c.code,
      'codes/index.html',
      `${t('areaError')} · ${c.facade}`,
      c.typeName,
      `${c.facade} ${c.typeName}`,
    );
  }

  const whatsChangedMd = renderWhatsChangedMarkdown(diff, model.version, localeId);
  const diffSummary = diff
    ? t('diffSummaryWithPrev', {
        product: model.product,
        prev: diff.previousVersion,
        curr: diff.currentVersion,
        added: diff.added.length,
        changed: diff.changed.length,
        removed: diff.removed.length,
      })
    : t('diffSummaryNoPrev', { product: model.product, version: model.version });
  writePage({
    relPath: 'whats-changed/index.html',
    areaId: 'whats-changed',
    title: t('whatChanged'),
    summary: diffSummary,
    breadcrumbs: [
      [docsCrumb, 'index.html'],
      [t('whatChanged'), null],
    ],
    bodyHtml: renderMarkdown(whatsChangedMd, { stripFirstH1: true }).html,
    markdown: whatsChangedMd,
  });
}

function renderForAiAndHome(ctx) {
  const { model, diff, localeId, t, write, writePage, docsCrumb, homeUrl, siteTitle } = ctx;
  const safeVer = model.version.replace(/[^a-zA-Z0-9._-]/g, '-');
  const forAiMdName = `forgeax-${safeVer}-for-ai.md`;
  const forAiTxtName = `forgeax-${safeVer}-for-ai.txt`;
  const forAiText = renderForAiBundle(model, diff, localeId);
  const forAiTokens = estimateTokens(forAiText);
  const tokensFmt = forAiTokens.toLocaleString('en-US');
  write(`for-ai/${forAiMdName}`, forAiText);
  write(`for-ai/${forAiTxtName}`, forAiText);

  const forAiIndexMd = [
    `# ${t('copyForAi')}`,
    '',
    t('forAiSummary', { product: model.product, version: model.version, tokens: tokensFmt }),
    '',
    `- [\`${forAiMdName}\`](./${forAiMdName})`,
    `- [\`${forAiTxtName}\`](./${forAiTxtName})`,
    '- [`llms.txt`](../llms.txt)',
    '',
  ].join('\n');
  const forAiIndexHtml = `
<p>${t('forAiDescHtml')}</p>
<div class="page-actions" style="border:0;padding:0;margin:16px 0">
  <button type="button" class="pill-btn primary copy-md" data-md="${escapeHtml(forAiMdName)}">${escapeHtml(t('forAiCopyBtn', { tokens: tokensFmt }))}</button>
  <a class="pill-btn" href="${escapeHtml(forAiMdName)}">${escapeHtml(t('forAiDownloadMd'))}</a>
  <a class="pill-btn" href="${escapeHtml(forAiTxtName)}">${escapeHtml(t('forAiPlainTxt'))}</a>
</div>
<ul>
  <li><a href="${escapeHtml(forAiMdName)}"><code>${escapeHtml(forAiMdName)}</code></a> (${Buffer.byteLength(forAiText, 'utf8').toLocaleString('en-US')} bytes)</li>
  <li><a href="${escapeHtml(forAiTxtName)}"><code>${escapeHtml(forAiTxtName)}</code></a></li>
  <li><a href="../llms.txt"><code>llms.txt</code></a> — ${escapeHtml(t('forAiLlmsDesc'))}</li>
</ul>`;
  writePage({
    relPath: 'for-ai/index.html',
    areaId: 'for-ai',
    title: t('copyForAi'),
    summary: t('forAiSummary', {
      product: model.product,
      version: model.version,
      tokens: tokensFmt,
    }),
    breadcrumbs: [
      [docsCrumb, 'index.html'],
      [t('copyForAi'), null],
    ],
    bodyHtml: forAiIndexHtml,
    markdown: forAiIndexMd,
  });

  write('llms.txt', renderLlmsTxt(model, forAiMdName, forAiTokens, localeId));

  const totalSymbols = model.facades.reduce((s, f) => s + f.symbols.length, 0);
  const symbolsFmt = totalSymbols.toLocaleString('en-US');
  const homeMd = [
    `# ${t('docTitle', { product: model.product, version: model.version })}`,
    '',
    t('docIntroMd', { product: model.product, version: model.version }),
    '',
    `## ${t('reference')}`,
    '',
    `- [${t('guides')}](guides/index.md) (${model.guides.length})`,
    `- [${t('coreApiDomains')}](api/domains/index.md) (${model.domains.length})`,
    `- [${t('publicApiFacades')}](api/facades/index.md) (${model.facades.length} · ${totalSymbols})`,
    `- [${t('commandLine')}](api/cli/index.md) (${model.cli.length})`,
    `- [${t('engineCapabilities')}](api/capabilities/index.md) (${model.capabilities.length})`,
    `- [${t('schemas')}](api/schemas/index.md) (${model.schemas.length})`,
    `- [${t('closedErrorCodes')}](codes/index.md) (${model.errorCodes.length})`,
    '',
    `## ${t('thisVersionAndAi')}`,
    '',
    `- [${t('copyForAi')}](for-ai/index.md): ${t('forAiHomeItem', { tokens: tokensFmt })}`,
    `- [llms.txt](llms.txt): ${t('llmsHomeItem')}`,
    `- [${t('whatChanged')}](whats-changed/index.md)${diff ? `: ${diff.previousVersion} → ${diff.currentVersion}` : ''}`,
    '',
  ].join('\n');

  const diffNote = diff
    ? `: ${escapeHtml(diff.previousVersion)} → ${escapeHtml(diff.currentVersion)} (${t('diffAdded')} ${diff.added.length}, ${t('diffChanged')} ${diff.changed.length}, ${t('diffRemoved')} ${diff.removed.length})`
    : '';
  const homeHtml = `
<h2 id="reference">${escapeHtml(t('reference'))}</h2>
<div class="card-grid">
  <a class="card" href="guides/index.html"><div class="card-title"><span>${escapeHtml(t('guides'))}</span><span class="badge">${model.guides.length}</span></div><div class="card-desc">${escapeHtml(t('cardGuidesDesc'))}</div></a>
  <a class="card" href="api/domains/index.html"><div class="card-title"><span>${escapeHtml(t('coreApiDomains'))}</span><span class="badge">${model.domains.length}</span></div><div class="card-desc">${escapeHtml(t('cardDomainsDesc'))}</div></a>
  <a class="card" href="api/facades/index.html"><div class="card-title"><span>${escapeHtml(t('publicApiFacades'))}</span><span class="badge">${model.facades.length}</span></div><div class="card-desc">${escapeHtml(t('cardFacadesDesc', { symbols: symbolsFmt }))}</div></a>
  <a class="card" href="api/cli/index.html"><div class="card-title"><span>${escapeHtml(t('commandLine'))}</span><span class="badge">${model.cli.length}</span></div><div class="card-desc">${escapeHtml(t('cardCliDesc'))}</div></a>
  <a class="card" href="api/capabilities/index.html"><div class="card-title"><span>${escapeHtml(t('capabilities'))}</span><span class="badge">${model.capabilities.length}</span></div><div class="card-desc">${escapeHtml(t('cardCapabilitiesDesc'))}</div></a>
  <a class="card" href="api/schemas/index.html"><div class="card-title"><span>${escapeHtml(t('schemas'))}</span><span class="badge">${model.schemas.length}</span></div><div class="card-desc">${escapeHtml(t('cardSchemasDesc'))}</div></a>
  <a class="card" href="codes/index.html"><div class="card-title"><span>${escapeHtml(t('closedErrorCodes'))}</span><span class="badge">${model.errorCodes.length}</span></div><div class="card-desc">${escapeHtml(t('cardCodesDesc'))}</div></a>
</div>
<h2 id="this-version">${escapeHtml(t('thisVersionAndAi'))}</h2>
<ul>
  <li><a href="for-ai/index.html"><strong>${escapeHtml(t('copyForAi'))}</strong></a>: ${escapeHtml(t('forAiHomeItem', { tokens: tokensFmt }))}</li>
  <li><a href="llms.txt"><strong>llms.txt</strong></a>: ${escapeHtml(t('llmsHomeItem'))}</li>
  <li><a href="whats-changed/index.html"><strong>${escapeHtml(t('whatChanged'))}</strong></a>${diffNote}</li>
</ul>`;

  writePage({
    relPath: 'index.html',
    areaId: '',
    title: t('docTitle', { product: model.product, version: model.version }),
    summary: t('docSummary', { product: model.product, version: model.version }),
    breadcrumbs: [[docsCrumb, null]],
    bodyHtml: homeHtml,
    markdown: homeMd,
  });

  write(
    'not-in-version.html',
    renderHtmlPage({
      model,
      localeId,
      relPath: 'not-in-version.html',
      areaId: '',
      title: t('notInVersionTitle'),
      summary: t('notInVersionSummary', { product: model.product, version: model.version }),
      breadcrumbs: [
        [docsCrumb, 'index.html'],
        [t('notInVersionCrumb'), null],
      ],
      bodyHtml: `<p>${escapeHtml(t('notInVersionBody'))}</p><ul id="niv-links"></ul>`,
      mdHref: null,
      homeUrl,
      siteTitle,
    }),
  );

  return { forAiMdName, forAiTokens };
}

function renderLocaleTree({ model, diff, outDir, localeId, homeUrl, siteTitle }) {
  const loc = getLocaleConfig(localeId);
  const t = createTranslator(localeId);
  const localeRoot = loc.prefix ? resolve(outDir, loc.prefix) : outDir;
  const write = (relPath, content) => {
    const dest = resolve(localeRoot, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, 'utf8');
  };
  const searchIndex = [];
  const pushSearch = (title, href, area, summary = '', keywords = '') => {
    searchIndex.push({ t: title, h: href, a: area, s: summary.slice(0, 140), k: keywords });
  };
  const writePage = ({
    relPath,
    areaId,
    title,
    summary,
    breadcrumbs,
    bodyHtml,
    markdown,
    extraActionsHtml,
  }) => {
    const mdPath = mdSiblingFor(relPath);
    write(mdPath, markdown);
    write(
      relPath,
      renderHtmlPage({
        model,
        localeId,
        relPath,
        areaId,
        title,
        summary,
        breadcrumbs,
        bodyHtml,
        mdHref: mdPath,
        extraActionsHtml,
        homeUrl,
        siteTitle,
      }),
    );
  };

  const ctx = {
    model,
    diff,
    localeId,
    t,
    write,
    writePage,
    pushSearch,
    docsCrumb: t('docsPrefix', { version: model.version }),
    homeUrl,
    siteTitle,
  };

  const guidePages = renderGuidesSection(ctx);
  const domainPages = renderDomainsSection(ctx);
  const facadePages = renderFacadesSection(ctx);
  const schemaPages = renderCliCapabilitiesSchemas(ctx);
  renderCodesAndDiff(ctx);
  const { forAiMdName, forAiTokens } = renderForAiAndHome(ctx);

  const nav = {
    version: model.version,
    series: model.series,
    channel: model.channel,
    lang: loc.lang,
    ui: buildClientUiStrings(localeId),
    areas: [
      {
        id: 'guides',
        title: t('guides'),
        index: 'guides/index.html',
        count: model.guides.length,
        pages: guidePages,
      },
      {
        id: 'domains',
        title: t('coreApi'),
        index: 'api/domains/index.html',
        count: model.domains.length,
        pages: domainPages,
      },
      {
        id: 'facades',
        title: t('publicApi'),
        index: 'api/facades/index.html',
        count: model.facades.length,
        pages: facadePages,
      },
      {
        id: 'cli',
        title: t('commandLine'),
        index: 'api/cli/index.html',
        count: model.cli.length,
        pages: [],
      },
      {
        id: 'capabilities',
        title: t('capabilities'),
        index: 'api/capabilities/index.html',
        count: model.capabilities.length,
        pages: [],
      },
      {
        id: 'schemas',
        title: t('schemas'),
        index: 'api/schemas/index.html',
        count: model.schemas.length,
        pages: schemaPages,
      },
      {
        id: 'codes',
        title: t('errorCodes'),
        index: 'codes/index.html',
        count: model.errorCodes.length,
        pages: [],
      },
    ],
  };
  write('nav.json', `${JSON.stringify(nav, null, 2)}\n`);
  write('search-index.json', `${JSON.stringify(searchIndex)}\n`);

  return { forAiMdName, forAiTokens };
}

/**
 * Renders the complete self-contained bilingual (EN + ZH-CN) static documentation site for one Engine version.
 */
export function renderVersionSite({
  model,
  outputDir,
  previousSnapshot = null,
  homeUrl = '/',
  homeUrlZh = '',
  siteTitle = 'ForgeAX Docs',
}) {
  const out = resolve(outputDir);
  const writeAsset = (relPath, content) => {
    const dest = resolve(out, relPath);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content, 'utf8');
  };

  writeAsset('assets/style.css', STYLE_CSS);
  writeAsset('assets/site.js', SITE_JS);
  writeAsset('assets/search.js', SEARCH_JS);

  const snapshot = buildSnapshot(model);
  const diff = computeDiff(previousSnapshot, snapshot);
  writeAsset('snapshot.json', `${JSON.stringify(snapshot, null, 2)}\n`);

  const enResult = renderLocaleTree({
    model,
    diff,
    outDir: out,
    localeId: 'en',
    homeUrl,
    siteTitle,
  });
  renderLocaleTree({
    model,
    diff,
    outDir: out,
    localeId: 'zh-CN',
    homeUrl: homeUrlZh || homeUrl,
    siteTitle,
  });

  return {
    outputDir: out,
    version: model.version,
    series: model.series,
    channel: model.channel,
    locales: SUPPORTED_LOCALES.map((l) => l.lang),
    forAiFile: `for-ai/${enResult.forAiMdName}`,
    forAiTokens: enResult.forAiTokens,
    counts: snapshot.counts,
    diffSummary: diff
      ? {
          previousVersion: diff.previousVersion,
          added: diff.added.length,
          changed: diff.changed.length,
          removed: diff.removed.length,
        }
      : null,
  };
}
