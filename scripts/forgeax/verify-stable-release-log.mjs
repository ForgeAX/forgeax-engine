#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const STABLE_SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CJK_RE = /[\u4e00-\u9fff]/;
const PLACEHOLDER_RE = /\b(?:TODO|TBD|FIXME|XXX|LOREM IPSUM)\b/i;

function unquote(value) {
  return String(value || '')
    .trim()
    .replace(/^['"]|['"]$/g, '');
}

function parseFrontmatter(markdown) {
  const match = String(markdown).match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { meta: null, body: String(markdown) };
  const meta = {};
  let currentGroup = null;
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const nested = /^\s+([a-zA-Z0-9_]+):\s*(.*)$/.exec(line);
    if (nested && currentGroup) {
      meta[currentGroup][nested[1]] = unquote(nested[2]);
      continue;
    }
    const top = /^([a-zA-Z0-9_]+):\s*(.*)$/.exec(line);
    if (!top) continue;
    const val = unquote(top[2]);
    if (val === '') {
      currentGroup = top[1];
      meta[currentGroup] = {};
    } else {
      currentGroup = null;
      meta[top[1]] = val;
    }
  }
  return { meta, body: String(markdown).slice(match[0].length) };
}

function pickLocalized(meta, key, lang) {
  const obj = meta[key];
  if (obj && typeof obj === 'object' && typeof obj[lang] === 'string') return obj[lang];
  if (lang === 'en' && typeof obj === 'string') return obj;
  const flat = meta[`${key}_${lang}`];
  return typeof flat === 'string' ? flat : '';
}

function splitLangSections(body) {
  const sections = {};
  let current = null;
  for (const line of String(body).split(/\r?\n/)) {
    const heading = /^##\s+(en|zh)\s*$/i.exec(line.trim());
    if (heading) {
      current = heading[1].toLowerCase();
      sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }
  return {
    en: sections.en ? sections.en.join('\n').trim() : '',
    zh: sections.zh ? sections.zh.join('\n').trim() : '',
  };
}

function validateLocalizedPair(label, enVal, zhVal, errors) {
  if (!enVal) errors.push(`frontmatter ${label}.en is required`);
  else if (PLACEHOLDER_RE.test(enVal))
    errors.push(`frontmatter ${label}.en contains placeholder text`);
  if (!zhVal) errors.push(`frontmatter ${label}.zh is required`);
  else if (PLACEHOLDER_RE.test(zhVal))
    errors.push(`frontmatter ${label}.zh contains placeholder text`);
  else if (!CJK_RE.test(zhVal)) errors.push(`frontmatter ${label}.zh must be localized in Chinese`);
  if (enVal && zhVal && enVal.trim() === zhVal.trim()) {
    errors.push(`frontmatter ${label}.zh must not duplicate ${label}.en`);
  }
}

function validateFrontmatterFields(meta, expectedVersion, errors) {
  if (meta.version !== expectedVersion) {
    errors.push(`frontmatter version (${meta.version || 'missing'}) must equal ${expectedVersion}`);
  }
  if (!ISO_DATE_RE.test(meta.date || '')) {
    errors.push(`frontmatter date (${meta.date || 'missing'}) must be YYYY-MM-DD`);
  }
  if (meta.status && !['published', 'ready'].includes(String(meta.status).toLowerCase())) {
    errors.push(`frontmatter status (${meta.status}) cannot be draft for stable promotion`);
  }
  validateLocalizedPair(
    'title',
    pickLocalized(meta, 'title', 'en'),
    pickLocalized(meta, 'title', 'zh'),
    errors,
  );
  const summaryEn =
    pickLocalized(meta, 'standfirst', 'en') ||
    pickLocalized(meta, 'summary', 'en') ||
    pickLocalized(meta, 'description', 'en');
  const summaryZh =
    pickLocalized(meta, 'standfirst', 'zh') ||
    pickLocalized(meta, 'summary', 'zh') ||
    pickLocalized(meta, 'description', 'zh');
  validateLocalizedPair('standfirst', summaryEn, summaryZh, errors);
}

function validateBodySections(body, errors) {
  const { en, zh } = splitLangSections(body);
  if (en.length < 40) errors.push('section "## en" is missing or too short (min 40 chars)');
  if (zh.length < 25) errors.push('section "## zh" is missing or too short (min 25 chars)');
  if (en && PLACEHOLDER_RE.test(en)) errors.push('section "## en" contains placeholder text');
  if (zh && PLACEHOLDER_RE.test(zh)) errors.push('section "## zh" contains placeholder text');
  if (zh && !CJK_RE.test(zh)) errors.push('section "## zh" must be localized in Chinese');
  if (en && zh && en === zh) errors.push('section "## zh" must not duplicate "## en"');
}

/**
 * Validates that a stable Release Log markdown file contains complete EN + ZH metadata and prose.
 */
export function validateStableReleaseLog(markdown, expectedVersion) {
  const errors = [];
  if (!STABLE_SEMVER_RE.test(String(expectedVersion || ''))) {
    errors.push(`expected version (${expectedVersion}) must be stable X.Y.Z semver`);
    return { ok: false, errors };
  }
  const { meta, body } = parseFrontmatter(markdown);
  if (!meta) {
    errors.push('missing YAML frontmatter block');
    return { ok: false, errors };
  }
  validateFrontmatterFields(meta, expectedVersion, errors);
  validateBodySections(body, errors);
  return {
    ok: errors.length === 0,
    version: meta.version || '',
    date: meta.date || '',
    title: pickLocalized(meta, 'title', 'en'),
    titleZh: pickLocalized(meta, 'title', 'zh'),
    errors,
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq >= 0) opts[arg.slice(2, eq)] = arg.slice(eq + 1);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
      opts[arg.slice(2)] = argv[++i];
    } else opts[arg.slice(2)] = true;
  }
  return opts;
}

function fetchReleaseLogFromGitHub(repo, ref, version) {
  const relPath = `data/releases/${version}.md`;
  try {
    const raw = execFileSync(
      'gh',
      [
        'api',
        `repos/${repo}/contents/${relPath}?ref=${encodeURIComponent(ref)}`,
        '--jq',
        '.content',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    return {
      found: true,
      content: Buffer.from(raw.replace(/\s+/g, ''), 'base64').toString('utf8'),
    };
  } catch (err) {
    const stderr = String(err?.stderr || err?.message || '');
    if (stderr.includes('404') || stderr.includes('Not Found')) {
      return { found: false, content: '' };
    }
    throw err;
  }
}

function printGuidance(repo, version, rcVersion, errors) {
  const relPath = `data/releases/${version}.md`;
  const loc = repo ? `${repo}:${relPath}` : relPath;
  process.stderr.write(
    `::error::Stable release ${version} requires a valid bilingual Release Log at ${loc}\n`,
  );
  for (const e of errors) process.stderr.write(`  - ${e}\n`);
  process.stderr.write('\nHow to resolve:\n');
  process.stderr.write(
    `  1. Add or fix ${relPath} in the website source repository (see data/releases/README.md for schema).\n`,
  );
  process.stderr.write(
    '  2. Include both English (title.en, standfirst.en, ## en) and Simplified Chinese (title.zh, standfirst.zh, ## zh).\n',
  );
  if (rcVersion) {
    process.stderr.write(
      `  3. You can use the generated API/guide diff for ${rcVersion} (whats-changed/) as factual input.\n`,
    );
  }
  process.stderr.write('  4. Merge to main and re-run Engine Stable Release.\n');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const version = String(args.version || '').replace(/^v/, '');
  const repo = String(args.repo || '');
  const ref = String(args.ref || 'main');
  const rcVersion = String(args['rc-version'] || '');

  if (!version || (!args.file && !repo)) {
    process.stderr.write(
      'Usage: node scripts/forgeax/verify-stable-release-log.mjs --version <X.Y.Z> (--file <path> | --repo <owner/repo> [--ref main]) [--rc-version <rc>]\n',
    );
    process.exit(1);
  }

  let content = '';
  if (args.file) {
    try {
      content = readFileSync(String(args.file), 'utf8');
    } catch {
      printGuidance(repo, version, rcVersion, [`file not found: ${args.file}`]);
      process.exit(1);
    }
  } else {
    const fetched = fetchReleaseLogFromGitHub(repo, ref, version);
    if (!fetched.found) {
      printGuidance(repo, version, rcVersion, [
        `missing file ${repo}@${ref}:data/releases/${version}.md`,
      ]);
      process.exit(1);
    }
    content = fetched.content;
  }

  const result = validateStableReleaseLog(content, version);
  if (!result.ok) {
    printGuidance(repo, version, rcVersion, result.errors);
    process.exit(1);
  }
  process.stdout.write(
    `Verified bilingual stable Release Log for ${result.version} (${result.date}): ${result.title}\n`,
  );
}
