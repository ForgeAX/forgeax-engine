#!/usr/bin/env node
// Relative references in tracked Markdown name a tracked path and, in a Markdown
// target, an existing heading. This module is the one parser and resolver for
// repository Markdown links; `scripts/forgeax/check-engine-skills.mjs` runs it too.
//
// Reference forms read outside fenced code and code spans:
//   [label](target "title")      inline link or image; `<target>` may hold spaces,
//                                a bare target may hold one level of parentheses
//   [ref]: target "title"        reference definition; `[label][ref]` is checked
//                                through it, used or not
//   href="target" src="target"   HTML attribute
// A target with a URI scheme or a `//` host is external and is not read.
//
// The Git index is the authority for what exists: stage a new file before linking it.
// A document that is read somewhere else than where it is tracked (a template file
// in a generated project, a guide staged into the packed skills tree) may also link
// to what exists at that location; READ_AT and PRODUCED declare those locations.

import { existsSync, readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { API_REFERENCE_FILES } from './forgeax/engine-api-index.mjs';
import { listTrackedFiles } from './lib/tracked-files.mjs';

/** Vendored third-party trees keep their upstream documents unchanged. */
const VENDORED = ['third_party/', 'packages/ui-blitz/vendor/'];

/**
 * Where a tracked document is read, relative to a generated project root.
 * `project new` copies a template and `templates/AGENTS.md` to that root and installs
 * `skills/` beside them; `engine-view.mjs` stages the View start guide as a skill.
 */
const READ_AT = [
  [/^templates\/(AGENTS(?:\.zh-CN)?\.md)$/, '$1'],
  [/^templates\/[^/]+\/(.+)$/, '$1'],
  [
    /^scripts\/forgeax\/engine-view-guides\/VIEW-START((?:\.zh-CN)?\.md)$/,
    'skills/forgeax-view-start/SKILL$1',
  ],
];

/** Files a producer writes into the packed skills tree; they are never tracked. */
const PRODUCED = new Set([
  ...API_REFERENCE_FILES.map((file) => `skills/forgeax-engine-authoring/references/${file}`),
  // scripts/forgeax/pack-engine.mjs
  'skills/forgeax-engine-authoring/references/feature-catalog.md',
  // scripts/forgeax/engine-view.mjs stages these from the View checkout
  ...['cli', 'start'].flatMap((skill) =>
    ['SKILL.md', 'SKILL.zh-CN.md'].map((file) => `skills/forgeax-view-${skill}/${file}`),
  ),
]);

const FENCE = /^[ \t>]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t>]*\1[`~]*[ \t]*$|(?![\s\S]))/gm;
// A run of N backticks closes at the next run of exactly N in the same paragraph: a span
// may wrap onto a continuation line, not past a blank line or the start of a table row,
// list item, heading or quote.
const CODE_SPAN = /(?<!`)(`+)(?!`)(?:(?!\n[ \t]*(?:\n|[|#>*+-]|\d+[.)]))[\s\S])*?(?<!`)\1(?!`)/g;
const TARGET = String.raw`(?:<([^<>\n]*)>|((?:[^()<>\s]|\([^()\s]*\))+))`;
const REFERENCE_FORMS = [
  new RegExp(String.raw`\]\(\s*${TARGET}(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)`, 'g'),
  new RegExp(String.raw`^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]+${TARGET}`, 'gm'),
  /<[a-z][^<>]*?\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
];
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const HEADING = /^[ \t>]*#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/gm;
const HTML_ANCHOR = /<[a-z][^<>]*?\s(?:id|name)\s*=\s*["']([^"']+)["']/gi;

const withoutFences = (markdown) => markdown.replace(FENCE, '');

/**
 * Relative references of one Markdown source as `{ target, path, fragment, query }`.
 * `target` is the text as written. `path` and `fragment` are percent-decoded and are
 * `undefined` when the encoding is malformed; an empty `path` means the document itself.
 */
export function relativeLinks(markdown) {
  const prose = withoutFences(markdown).replace(CODE_SPAN, '');
  const links = [];
  for (const form of REFERENCE_FORMS)
    for (const match of prose.matchAll(form)) {
      const target = match[1] ?? match[2] ?? '';
      if (target === '' || EXTERNAL.test(target)) continue;
      const hash = target.indexOf('#');
      const [pathText, query = ''] = (hash === -1 ? target : target.slice(0, hash)).split('?', 2);
      let path;
      let fragment;
      try {
        path = decodeURIComponent(pathText);
        fragment = hash === -1 ? '' : decodeURIComponent(target.slice(hash + 1));
      } catch {
        path = undefined;
      }
      links.push({ target, path, fragment, query });
    }
  return links;
}

/** Anchors a rendered Markdown document exposes: heading slugs and HTML ids, lowercase. */
export function headingAnchors(markdown) {
  const body = withoutFences(markdown);
  const anchors = new Set();
  const counts = new Map();
  for (const [, heading] of body.matchAll(HEADING)) {
    const slug = heading
      .replace(/!?\[((?:[^[\]]|\[[^\]]*\])*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]*>/g, '')
      .replace(/[`*~]/g, '')
      .toLocaleLowerCase('en-US')
      .trim()
      .replace(/[^\p{Letter}\p{Number}\p{Mark}\s_-]/gu, '')
      .replace(/\s/g, '-');
    const count = counts.get(slug) ?? 0;
    counts.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${count}`);
  }
  for (const [, id] of body.matchAll(HTML_ANCHOR)) anchors.add(id.toLocaleLowerCase('en-US'));
  return anchors;
}

function join(directory, path) {
  return path.startsWith('/')
    ? posix.normalize(path.slice(1))
    : posix.normalize(posix.join(directory, path));
}

/**
 * Link defects of the given tracked files as `{ file, target, reason }`, where
 * `reason` is `invalid-encoding`, `unresolved` or `heading-missing`. `readFile`
 * returns a tracked file's text, or `undefined` when the working tree lacks it.
 * A path below a submodule gitlink belongs to that pinned commit and is not read.
 */
export function docLinkDefects(trackedFiles, readFile, gitlinks = []) {
  const tracked = new Set(trackedFiles);
  const directories = new Set(['.']);
  for (const file of trackedFiles)
    for (let at = file.lastIndexOf('/'); at > 0; at = file.lastIndexOf('/', at - 1))
      directories.add(file.slice(0, at));
  // A tracked file resolves to its path; anything else that exists resolves to ''.
  const inRepository = (path) => {
    if (tracked.has(path)) return path;
    const directory = path.replace(/\/$/, '');
    if (directories.has(directory) || PRODUCED.has(path)) return '';
    if (gitlinks.some((gitlink) => directory === gitlink || path.startsWith(`${gitlink}/`)))
      return '';
    return undefined;
  };
  const inProject = (path, file) => {
    if (/^AGENTS(?:\.zh-CN)?\.md$/.test(path)) return inRepository(`templates/${path}`);
    if (path.startsWith('skills/')) return inRepository(path);
    const template = /^templates\/[^/]+\//.exec(file)?.[0];
    return template === undefined ? undefined : inRepository(template + path);
  };
  const anchorsByFile = new Map();
  const anchorsOf = (file) => {
    if (!anchorsByFile.has(file)) {
      const text = readFile(file);
      anchorsByFile.set(file, text === undefined ? undefined : headingAnchors(text));
    }
    return anchorsByFile.get(file);
  };

  const defects = [];
  for (const file of trackedFiles) {
    if (!file.endsWith('.md') || VENDORED.some((prefix) => file.startsWith(prefix))) continue;
    const text = readFile(file);
    if (text === undefined) continue;
    let readAt;
    for (const [source, location] of READ_AT)
      if (source.test(file)) readAt = file.replace(source, location);
    for (const { target, path, fragment, query } of relativeLinks(text)) {
      if (path === undefined) {
        defects.push({ file, target, reason: 'invalid-encoding' });
        continue;
      }
      let found = path === '' ? file : inRepository(join(posix.dirname(file), path));
      if (found === undefined && readAt !== undefined)
        found = inProject(join(posix.dirname(readAt), path), file);
      if (found === undefined) {
        defects.push({ file, target, reason: 'unresolved' });
        continue;
      }
      // `?plain=1#L10` addresses source lines, not a rendered heading.
      if (fragment === '' || query !== '' || !found.endsWith('.md')) continue;
      if (anchorsOf(found)?.has(fragment.toLocaleLowerCase('en-US')) === false)
        defects.push({ file, target, reason: 'heading-missing' });
    }
  }
  return defects;
}

/** Link defects of the checkout at `root`, read from its Git index and working tree. */
export function checkDocLinks(root) {
  const files = [];
  const gitlinks = [];
  for (const entry of listTrackedFiles(root, ['--stage'])) {
    const path = entry.slice(entry.indexOf('\t') + 1);
    (entry.startsWith('160000 ') ? gitlinks : files).push(path);
  }
  return docLinkDefects(
    files,
    (file) => {
      const path = resolve(root, file);
      return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    },
    gitlinks,
  );
}

function main() {
  const defects = checkDocLinks(process.cwd());
  if (defects.length === 0) {
    console.log('[ok] doc-links: relative Markdown links name tracked paths and headings');
    return;
  }
  for (const { file, target, reason } of defects)
    console.error(`[reason] doc-link-${reason}: ${file} -> ${target}`);
  console.error(
    '[hint] link a staged or tracked path and a heading of the target document; use the Harness GitHub URL for a document kept outside this repository',
  );
  process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main();
