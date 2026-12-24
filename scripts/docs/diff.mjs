import { createHash } from 'node:crypto';
import { createTranslator } from './i18n.mjs';
import { slugify } from './markdown.mjs';

const hash = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);

/**
 * Builds a deterministic, version-comparable snapshot of documented items.
 * Stored as `snapshot.json` inside every generated version directory so future
 * releases can automatically compute `whats-changed`.
 */
export function buildSnapshot(model) {
  const items = {};

  for (const guide of model.guides) {
    items[`guide:${guide.id}`] = {
      area: 'guides',
      areaTitle: 'Guides',
      label: guide.title,
      href: `guides/${guide.id}.html`,
      mdHref: `guides/${guide.id}.md`,
      hash: hash(`${guide.title}\n${guide.description}\n${guide.markdown}`),
    };
  }

  for (const domain of model.domains) {
    items[`domain:${domain.id}`] = {
      area: 'domains',
      areaTitle: 'Core API Domains',
      label: domain.title,
      href: `api/domains/${domain.id}.html`,
      mdHref: `api/domains/${domain.id}.md`,
      hash: hash(domain.markdown),
    };
  }

  for (const facade of model.facades) {
    const facadeId = `facade:${facade.subpath}`;
    items[facadeId] = {
      area: 'facades',
      areaTitle: 'Public API Facades',
      label: `@forgeax/engine/${facade.subpath}`,
      href: `api/facades/${facade.slug}.html`,
      mdHref: `api/facades/${facade.slug}.md`,
      hash: hash(`${facade.tier}:${facade.symbols.length}`),
    };
    for (const sym of facade.symbols) {
      items[`symbol:${facade.subpath}#${sym.name}`] = {
        area: 'symbols',
        areaTitle: 'Exported API Symbols',
        label: `${facade.subpath}.${sym.name}`,
        href: `api/facades/${facade.slug}.html#s-${slugify(sym.name)}`,
        mdHref: `api/facades/${facade.slug}.md`,
        hash: hash(`${sym.kind}|${sym.signature}|${sym.summary ?? ''}`),
      };
    }
  }

  for (const cmd of model.cli) {
    items[`cli:${cmd.id}`] = {
      area: 'cli',
      areaTitle: 'Command Line',
      label: `forgeax ${cmd.cliPath}`,
      href: `api/cli/index.html#cmd-${slugify(cmd.id)}`,
      mdHref: 'api/cli/index.md',
      hash: hash(`${cmd.cliPath}|${cmd.summary}|${JSON.stringify(cmd.flags ?? [])}`),
    };
  }

  for (const cap of model.capabilities) {
    items[`capability:${cap.name}`] = {
      area: 'capabilities',
      areaTitle: 'Capabilities',
      label: cap.name,
      href: `api/capabilities/index.html#cap-${slugify(cap.name)}`,
      mdHref: 'api/capabilities/index.md',
      hash: hash(`${cap.name}|${cap.form}`),
    };
  }

  for (const code of model.errorCodes) {
    items[`code:${code.facade}:${code.code}`] = {
      area: 'codes',
      areaTitle: 'Error Codes',
      label: `${code.code} (${code.facade})`,
      href: `codes/index.html#code-${slugify(code.code)}`,
      mdHref: 'codes/index.md',
      hash: hash(`${code.code}|${code.typeName}|${code.facade}`),
    };
  }

  return {
    schemaVersion: 'forgeax-docs-snapshot/1',
    version: model.version,
    series: model.series,
    channel: model.channel,
    commit: model.commit,
    date: model.date,
    counts: {
      guides: model.guides.length,
      domains: model.domains.length,
      facades: model.facades.length,
      symbols: model.facades.reduce((sum, f) => sum + f.symbols.length, 0),
      cli: model.cli.length,
      capabilities: model.capabilities.length,
      errorCodes: model.errorCodes.length,
    },
    items,
  };
}

/**
 * Compares `previous` and `current` snapshots, returning grouped lists of
 * added, changed, and removed items.
 */
export function computeDiff(previous, current) {
  if (!previous?.items) return null;

  const added = [];
  const changed = [];
  const removed = [];

  for (const [id, item] of Object.entries(current.items)) {
    const prev = previous.items[id];
    if (!prev) {
      added.push({ id, ...item });
    } else if (prev.hash !== item.hash) {
      changed.push({ id, ...item });
    }
  }

  for (const [id, item] of Object.entries(previous.items)) {
    if (!Object.hasOwn(current.items, id)) {
      removed.push({ id, ...item });
    }
  }

  const byAreaAndLabel = (a, b) => a.area.localeCompare(b.area) || a.label.localeCompare(b.label);
  added.sort(byAreaAndLabel);
  changed.sort(byAreaAndLabel);
  removed.sort(byAreaAndLabel);

  return {
    previousVersion: previous.version,
    previousSeries: previous.series ?? previous.version,
    currentVersion: current.version,
    currentSeries: current.series ?? current.version,
    added,
    changed,
    removed,
  };
}

const AREA_LOCALE_KEYS = {
  guides: 'guides',
  domains: 'coreApiDomains',
  facades: 'publicApiFacades',
  symbols: 'areaSymbols',
  cli: 'commandLine',
  capabilities: 'capabilities',
  codes: 'errorCodes',
};

function groupByArea(entries, t) {
  const groups = new Map();
  for (const entry of entries) {
    const localeKey = AREA_LOCALE_KEYS[entry.area];
    const key = localeKey ? t(localeKey) : (entry.areaTitle ?? entry.area);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return [...groups.entries()];
}

export function renderWhatsChangedMarkdown(diff, currentVersion, localeId = 'en') {
  const t = createTranslator(localeId);
  if (!diff) {
    return [
      `# ${t('whatChanged')}`,
      '',
      `> ForgeAX Engine ${currentVersion}`,
      '',
      t('diffNoPrevBody'),
      '',
    ].join('\n');
  }

  const lines = [
    `# ${t('whatChanged')}`,
    '',
    `> ForgeAX Engine ${diff.previousVersion} → ${diff.currentVersion}`,
    '',
    t('diffComputed', { prev: diff.previousVersion, curr: diff.currentVersion }),
    '',
    `- **${t('diffAdded')}**: ${diff.added.length}`,
    `- **${t('diffChanged')}**: ${diff.changed.length}`,
    `- **${t('diffRemoved')}**: ${diff.removed.length}`,
    '',
  ];

  const writeSection = (heading, entries, linkTarget) => {
    lines.push(`## ${heading} (${entries.length})`, '');
    if (entries.length === 0) {
      lines.push(`_${t('diffNone')}_`, '');
      return;
    }
    for (const [areaTitle, list] of groupByArea(entries, t)) {
      lines.push(`### ${areaTitle} (${list.length})`, '');
      for (const item of list) {
        if (linkTarget && item.href) {
          lines.push(`- [\`${item.label}\`](../${item.href})`);
        } else {
          lines.push(`- \`${item.label}\``);
        }
      }
      lines.push('');
    }
  };

  writeSection(t('diffAdded'), diff.added, true);
  writeSection(t('diffChanged'), diff.changed, true);
  writeSection(t('diffRemoved'), diff.removed, false);

  return lines.join('\n');
}
