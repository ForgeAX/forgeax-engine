import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSnapshot, computeDiff, renderWhatsChangedMarkdown } from '../diff.mjs';
import { DEFAULT_EXCLUDED_PUBLIC_SKILLS } from '../extract.mjs';
import { renderMarkdown, slugify } from '../markdown.mjs';
import { assertPublicGate, scanPublicGate } from '../public-gate.mjs';
import { compareVersionsDesc, publishDocsTree } from '../publish-docs-tree.mjs';
import { renderVersionSite } from '../render.mjs';
import { classifyTag } from '../sync-from-tags.mjs';

test('renderMarkdown converts headings, tables, alerts, code fences, and sanitizes links', () => {
  const md = [
    '# Page Title',
    '',
    '## Overview & Usage',
    '',
    '> [!IMPORTANT]',
    '> Always check `Result.ok` before reading `.value`.',
    '',
    '| Name | Type |',
    '|---|---|',
    '| `pos` | `[number, number, number]` |',
    '',
    '```ts',
    'const ok = true;',
    '```',
    '',
    '[bad](javascript:alert(1)) and [good](https://example.com)',
  ].join('\n');

  const { html, headings } = renderMarkdown(md, { stripFirstH1: true });
  assert.equal(headings.length, 1);
  assert.equal(headings[0].id, 'overview-usage');
  assert.ok(!html.includes('<h1>Page Title</h1>'));
  assert.ok(html.includes('class="callout callout-important"'));
  assert.ok(html.includes('<table><thead><tr><th>Name</th><th>Type</th></tr></thead>'));
  assert.ok(html.includes('<code class="language-ts">const ok = true;</code>'));
  assert.ok(html.includes('href="#"'));
  assert.ok(html.includes('href="https://example.com"'));
  assert.equal(slugify('Hello, `World`!'), 'hello-world');
});

test('buildSnapshot and computeDiff classify added, changed, and removed items', () => {
  const baseModel = {
    product: 'ForgeAX Engine',
    version: '0.7.0',
    series: '0.7.0',
    channel: 'stable',
    audience: 'public',
    commit: '111111111111',
    date: '2026-12-01',
    guides: [
      {
        id: 'forgeax-engine-ecs',
        title: 'ECS',
        description: 'ECS guide',
        markdown: '# ECS\nv1',
        markdownHtml: '# ECS\nv1',
        internal: false,
      },
    ],
    domains: [],
    facades: [
      {
        subpath: 'ecs',
        slug: 'ecs',
        tier: 'game',
        description: 'Archetype ECS',
        symbols: [
          {
            name: 'World',
            kind: 'class',
            signature: 'class World { spawn() }',
            summary: 'ECS World',
            members: [],
          },
          {
            name: 'LegacyQuery',
            kind: 'function',
            signature: '() => void',
            summary: 'Old query',
            members: [],
          },
        ],
      },
    ],
    cli: [
      {
        id: 'project.build',
        cliPath: 'project build',
        group: 'project',
        title: 'Build',
        summary: 'Build project',
        flags: ['--root'],
      },
    ],
    capabilities: [{ name: 'Typed RenderGraph', form: 'built-in' }],
    schemas: [],
    errorCodes: [
      {
        code: 'entity-not-found',
        facade: 'ecs',
        facadeSlug: 'ecs',
        typeName: 'EcsErrorCode',
        summary: '',
      },
    ],
  };

  const nextModel = {
    ...baseModel,
    version: '0.8.0',
    series: '0.8.0',
    commit: '222222222222',
    date: '2026-12-15',
    facades: [
      {
        subpath: 'ecs',
        slug: 'ecs',
        tier: 'game',
        description: 'Archetype ECS',
        symbols: [
          {
            name: 'World',
            kind: 'class',
            signature: 'class World { spawn(), despawn() }',
            summary: 'ECS World',
            members: [],
          },
          {
            name: 'defineComponent',
            kind: 'function',
            signature: '() => Component',
            summary: 'Defines a component',
            members: [],
          },
        ],
      },
    ],
  };

  const s1 = buildSnapshot(baseModel);
  const s2 = buildSnapshot(nextModel);
  const diff = computeDiff(s1, s2);

  assert.ok(diff.added.some((item) => item.id === 'symbol:ecs#defineComponent'));
  assert.ok(diff.changed.some((item) => item.id === 'symbol:ecs#World'));
  assert.ok(diff.removed.some((item) => item.id === 'symbol:ecs#LegacyQuery'));

  const md = renderWhatsChangedMarkdown(diff, '0.8.0');
  assert.ok(md.includes('0.7.0 → 0.8.0'));
  assert.ok(md.includes('ecs.defineComponent'));
  assert.ok(md.includes('ecs.LegacyQuery'));
  const mdZh = renderWhatsChangedMarkdown(diff, '0.8.0', 'zh-CN');
  assert.ok(mdZh.includes('0.7.0 → 0.8.0'));
  assert.notEqual(mdZh, md);
});

test('renderVersionSite writes HTML + Markdown twins, llms.txt, for-ai, and passes public gate', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'forgeax-docs-render-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const model = {
    product: 'ForgeAX Engine',
    version: '0.7.0',
    series: '0.7.0',
    channel: 'stable',
    audience: 'public',
    commit: 'abcdef1234567890',
    date: '2026-12-17',
    guides: [
      {
        id: 'forgeax-engine-ecs',
        title: 'ForgeAX ECS',
        description: 'Archetype ECS guide',
        markdown: '# ForgeAX ECS\n\nUse `World` and `defineComponent`.',
        markdownHtml: '# ForgeAX ECS\n\nUse `World` and `defineComponent`.',
        internal: false,
      },
    ],
    domains: [
      {
        id: 'core',
        title: 'Core API',
        summary: 'Core ECS and math',
        markdown: '# Core API\n\n`World.spawn()`',
      },
    ],
    facades: [
      {
        subpath: 'ecs',
        slug: 'ecs',
        tier: 'game',
        description: 'ECS module',
        symbols: [
          {
            name: 'World',
            kind: 'class',
            signature: 'class World { spawn() }',
            summary: 'ECS world container.',
            members: [],
          },
        ],
      },
    ],
    cli: [
      {
        id: 'project.new',
        cliPath: 'project new',
        group: 'project',
        title: 'Create project',
        summary: 'Scaffold a new ForgeAX project.',
        flags: ['--template', '--root'],
      },
    ],
    capabilities: [{ name: 'Archetype ECS', form: 'built-in' }],
    schemas: [
      {
        id: 'forgeax-dist',
        file: 'forgeax-dist.schema.json',
        title: 'Dist Manifest',
        description: 'Built dist manifest schema.',
        properties: [
          { name: 'schemaVersion', type: 'string', required: true, description: 'Version' },
        ],
        defs: [],
      },
    ],
    errorCodes: [
      {
        code: 'entity-not-found',
        facade: 'ecs',
        facadeSlug: 'ecs',
        typeName: 'EcsErrorCode',
        summary: 'Missing entity handle.',
      },
    ],
  };

  const result = renderVersionSite({ model, outputDir: dir });
  assert.equal(result.version, '0.7.0');
  assert.deepEqual(result.locales, ['en', 'zh-CN']);
  for (const required of [
    'index.html',
    'index.md',
    'llms.txt',
    'nav.json',
    'search-index.json',
    'snapshot.json',
    'not-in-version.html',
    'guides/forgeax-engine-ecs.html',
    'guides/forgeax-engine-ecs.md',
    'api/facades/ecs.html',
    'api/facades/ecs.md',
    'api/cli/index.html',
    'api/cli/index.md',
    'codes/index.html',
    'codes/index.md',
    'for-ai/index.html',
    'for-ai/forgeax-0.7.0-for-ai.md',
    'for-ai/forgeax-0.7.0-for-ai.txt',
    'zh/index.html',
    'zh/index.md',
    'zh/llms.txt',
    'zh/nav.json',
    'zh/search-index.json',
    'zh/not-in-version.html',
    'zh/guides/forgeax-engine-ecs.html',
    'zh/guides/forgeax-engine-ecs.md',
    'zh/api/facades/ecs.html',
    'zh/api/facades/ecs.md',
    'zh/api/cli/index.html',
    'zh/api/cli/index.md',
    'zh/codes/index.html',
    'zh/codes/index.md',
    'zh/for-ai/index.html',
    'zh/for-ai/forgeax-0.7.0-for-ai.md',
    'zh/for-ai/forgeax-0.7.0-for-ai.txt',
  ]) {
    assert.ok(existsSync(join(dir, required)), `missing ${required}`);
  }
  const enHtml = readFileSync(join(dir, 'index.html'), 'utf8');
  const zhHtml = readFileSync(join(dir, 'zh/index.html'), 'utf8');
  assert.ok(enHtml.includes('<html lang="en">'));
  assert.ok(enHtml.includes('href="zh/index.html"'));
  assert.ok(zhHtml.includes('<html lang="zh-CN">'));
  assert.ok(zhHtml.includes('data-ver-root="../"'));
  assert.ok(zhHtml.includes('data-lang-prefix="zh/"'));
  assert.ok(zhHtml.includes('href="../index.html"'));
  const zhNav = JSON.parse(readFileSync(join(dir, 'zh/nav.json'), 'utf8'));
  assert.equal(zhNav.lang, 'zh-CN');
  assert.notEqual(zhNav.ui.overview, 'Overview');
  assert.equal((await scanPublicGate(dir)).length, 0);
  await assertPublicGate(dir);

  // Verify public gate catches credential leaks (constructed dynamically to keep fixture source clean)
  writeFileSync(join(dir, 'leak.txt'), `token: ${'ghp_'}${'a'.repeat(28)}\n`);
  assert.ok((await scanPublicGate(dir)).length > 0);
  await assert.rejects(() => assertPublicGate(dir), /public-docs-gate-failed/);
});

test('publishDocsTree manages multi-version root, tarball install, latest pointer, and dev pruning', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'forgeax-docs-publish-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const docsRoot = join(work, 'docs');
  const makeBundle = (ver, channel) => {
    const b = join(work, `src-${ver}`);
    mkdirSync(b, { recursive: true });
    writeFileSync(join(b, 'index.html'), `<h1>${ver}</h1>`);
    writeFileSync(join(b, 'llms.txt'), `# ${ver}`);
    writeFileSync(
      join(b, 'docs-manifest.json'),
      JSON.stringify({
        version: ver,
        series: ver,
        channel,
        date: '2026-12-17',
        forAiFile: `for-ai/forgeax-${ver}-for-ai.md`,
      }),
    );
    return b;
  };

  await publishDocsTree({
    rootDir: docsRoot,
    sourcePath: makeBundle('0.7.0', 'stable'),
    publicGate: true,
  });
  await publishDocsTree({ rootDir: docsRoot, sourcePath: makeBundle('0.8.0-dev.1', 'dev') });

  // Also test tarball input
  const dev2Dir = makeBundle('0.8.0-dev.2', 'dev');
  const tarPath = join(work, 'dev2.tar.gz');
  execFileSync('tar', ['-czf', tarPath, '-C', dev2Dir, '.']);
  await publishDocsTree({ rootDir: docsRoot, sourcePath: tarPath, pruneDev: 1 });

  const versions = JSON.parse(readFileSync(join(docsRoot, 'versions.json'), 'utf8'));
  assert.deepEqual(
    versions.map((v) => v.version),
    ['0.8.0-dev.2', '0.7.0'],
  );
  // auto latest prefers newest stable when a stable exists
  assert.equal(versions.find((v) => v.latest)?.version, '0.7.0');
  assert.ok(!existsSync(join(docsRoot, '0.8.0-dev.1')));
  assert.ok(existsSync(join(docsRoot, '0.8.0-dev.2/index.html')));
  assert.ok(readFileSync(join(docsRoot, 'index.html'), 'utf8').includes('0.7.0/index.html'));
  assert.ok(
    readFileSync(join(docsRoot, 'latest/zh/index.html'), 'utf8').includes(
      '../../0.7.0/zh/index.html',
    ),
  );
  assert.ok(
    readFileSync(join(docsRoot, 'zh/index.html'), 'utf8').includes('../0.7.0/zh/index.html'),
  );
  assert.ok(readFileSync(join(docsRoot, 'llms.txt'), 'utf8').includes('0.7.0/llms.txt'));
  assert.ok(readFileSync(join(docsRoot, 'llms.txt'), 'utf8').includes('0.7.0/zh/llms.txt'));

  // Semver sort sanity check
  const sorted = [
    { version: '0.7.0' },
    { version: '0.8.0-dev.11.5493ea0e1986' },
    { version: '0.8.0-dev.2.abc' },
    { version: '0.7.1-rc.4' },
  ].sort(compareVersionsDesc);
  assert.deepEqual(
    sorted.map((s) => s.version),
    ['0.8.0-dev.11.5493ea0e1986', '0.8.0-dev.2.abc', '0.7.1-rc.4', '0.7.0'],
  );
});

test('classifyTag parses stable, rc, and dev tags and rejects non-release tags', () => {
  assert.deepEqual(classifyTag('v0.7.0'), {
    tag: 'v0.7.0',
    version: '0.7.0',
    series: '0.7.0',
    channel: 'stable',
    major: 0,
    minor: 7,
    patch: 0,
  });
  assert.equal(classifyTag('v0.7.1-rc.4')?.channel, 'rc');
  assert.equal(classifyTag('v0.8.0-dev.11.5493ea0e1986')?.channel, 'dev');
  assert.equal(classifyTag('sdk-v0.6.0'), null);
});

test('public docs exclusion omits internal code-review skill and public gate rejects proprietary leaks', async (t) => {
  assert.equal(DEFAULT_EXCLUDED_PUBLIC_SKILLS.has('forgeax-engine-code-review'), true);
  assert.equal(DEFAULT_EXCLUDED_PUBLIC_SKILLS.has('forgeax-engine-authoring'), false);

  const dir = mkdtempSync(join(tmpdir(), 'forgeax-docs-public-compliance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Construct test payload dynamically so the test file itself never triggers public-source screening.
  writeFileSync(join(dir, 'sample.md'), ['Copyright ', 'Epic ', 'Games, Inc.\n'].join(''));
  const violations = await scanPublicGate(dir);
  assert.ok(violations.some((v) => v.rule === 'proprietary-epic-copyright'));
});
