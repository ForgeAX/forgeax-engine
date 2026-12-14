import { describe, expect, it } from 'vitest';
import { docLinkDefects, headingAnchors, relativeLinks } from '../check-doc-links.mjs';

const targets = (markdown) => relativeLinks(markdown).map(({ target }) => target);

function defects(files, gitlinks = []) {
  return docLinkDefects(Object.keys(files), (file) => files[file], gitlinks).map(
    ({ file, target, reason }) => `${reason}: ${file} -> ${target}`,
  );
}

describe('relativeLinks', () => {
  it('reads inline links and images with titles, angle targets and parentheses', () => {
    expect(
      targets(
        [
          '[a](src/a.ts) ![b](img/b.png "title") [c](c.md \'title\') [d](d.md (title))',
          '[e](<docs/with space.md>) [f](api/call(x).md) [nested [label]](g.md) [empty]()',
        ].join('\n'),
      ),
    ).toEqual([
      'src/a.ts',
      'img/b.png',
      'c.md',
      'd.md',
      'docs/with space.md',
      'api/call(x).md',
      'g.md',
    ]);
  });

  it('reads reference definitions and leaves footnotes alone', () => {
    expect(
      targets(
        [
          'See [label][ref] and [ref].',
          '',
          '[ref]: ./missing.md "title"',
          '   [unused]: <other file.md>',
          '[web]: https://example.com',
          '[^1]: footnote.md is prose',
        ].join('\n'),
      ),
    ).toEqual(['./missing.md', 'other file.md']);
  });

  it('reads HTML href and src attributes', () => {
    expect(
      targets(
        '<img alt="x" src="logo.svg"> <a href=\'LICENSE\'>l</a> <a href="https://example.com">e</a>',
      ),
    ).toEqual(['logo.svg', 'LICENSE']);
  });

  it('splits path, query and fragment and decodes them', () => {
    expect(relativeLinks('[a](a%20b.md?plain=1#L3) [b](#Heading%20One) [c](c.md#x#y)')).toEqual([
      { target: 'a%20b.md?plain=1#L3', path: 'a b.md', fragment: 'L3', query: 'plain=1' },
      { target: '#Heading%20One', path: '', fragment: 'Heading One', query: '' },
      { target: 'c.md#x#y', path: 'c.md', fragment: 'x#y', query: '' },
    ]);
  });

  it('keeps a malformed percent encoding as an undecoded link', () => {
    expect(relativeLinks('[a](bad%zz.md) [b](b.md#bad%)')).toEqual([
      { target: 'bad%zz.md', path: undefined, fragment: undefined, query: '' },
      { target: 'b.md#bad%', path: undefined, fragment: undefined, query: '' },
    ]);
  });

  it('skips external targets', () => {
    expect(targets('[a](https://example.com/a.md) [b](mailto:a@b.c) [c](//host/c.md)')).toEqual([]);
  });

  it('skips fenced code at any indentation, including an unclosed fence', () => {
    expect(
      targets(
        [
          '[before](before.md)',
          '```md',
          '[fenced](fenced.md)',
          '```',
          '- item',
          '    ~~~~',
          '    [tilde](tilde.md)',
          '    ~~~',
          '    [still fenced](still.md)',
          '    ~~~~~',
          '> ```',
          '> [quoted](quoted.md)',
          '> ```',
          '[after](after.md)',
          '```',
          '[unclosed](unclosed.md)',
        ].join('\n'),
      ),
    ).toEqual(['before.md', 'after.md']);
  });

  it('skips code spans, which wrap lines and stay inside their block', () => {
    expect(
      targets(
        [
          '`[span](span.md)` ``[two ` ticks](two.md)`` [`label`](label.md) `wrapped',
          '[span](wrapped.md)` [prose](prose.md)',
          '',
          '| `` | [row one](one.md) |',
          '| `` | [row two](two-row.md) |',
          '- odd ` tick [item one](item-one.md)',
          '- odd ` tick [item two](item-two.md)',
        ].join('\n'),
      ),
    ).toEqual(['label.md', 'prose.md', 'one.md', 'two-row.md', 'item-one.md', 'item-two.md']);
  });
});

describe('headingAnchors', () => {
  it('slugs headings as rendered and numbers repeats', () => {
    expect([
      ...headingAnchors(
        [
          '# `@scope/pkg` Title!',
          '## A & B',
          '## [Linked](target.md) heading ##',
          '> ### Quoted',
          '## Repeat',
          '## Repeat',
          '<a id="Explicit"></a> <span name="named"></span>',
          '```sh',
          '# comment',
          '```',
        ].join('\n'),
      ),
    ]).toEqual([
      'scopepkg-title',
      'a--b',
      'linked-heading',
      'quoted',
      'repeat',
      'repeat-1',
      'explicit',
      'named',
    ]);
  });
});

describe('docLinkDefects', () => {
  it('accepts tracked files and directories and reports the rest', () => {
    expect(
      defects({
        'packages/a/README.md':
          '[ok](src/index.ts) [dir](src/) [root](/schemas/x.json) [top](../..) [gone](src/old.ts)\n\n[ref]: ./missing.md',
        'packages/a/src/index.ts': '',
        'schemas/x.json': '',
      }),
    ).toEqual([
      'unresolved: packages/a/README.md -> src/old.ts',
      'unresolved: packages/a/README.md -> ./missing.md',
    ]);
  });

  it('reports a malformed percent encoding with its file and target', () => {
    expect(defects({ 'README.md': '[a](bad%zz.md) [b](README.md#bad%)' })).toEqual([
      'invalid-encoding: README.md -> bad%zz.md',
      'invalid-encoding: README.md -> README.md#bad%',
    ]);
  });

  it('checks a fragment against the headings of a Markdown target', () => {
    expect(
      defects({
        'README.md': [
          '# Top',
          '[self](#top) [case](#Top) [gone](#missing) [other](docs/guide.md#usage)',
          '[other gone](docs/guide.md#removed) [lines](docs/guide.md?plain=1#L3)',
          '[source](src/a.ts#L10) [directory](docs#anything)',
        ].join('\n'),
        'docs/guide.md': '## Usage',
        'src/a.ts': '',
      }),
    ).toEqual([
      'heading-missing: README.md -> #missing',
      'heading-missing: README.md -> docs/guide.md#removed',
    ]);
  });

  it('skips vendored documents and leaves submodule paths to their pinned commit', () => {
    expect(
      defects(
        {
          'packages/ui-blitz/vendor/x/CHANGELOG.md': '[gone](../y/CHANGELOG.md)',
          'packages/ui/README.md':
            '[blitz](../../third_party/blitz/docs/a.md#any) [gone](../../third_party/other/a.rs)',
        },
        ['third_party/blitz'],
      ),
    ).toEqual(['unresolved: packages/ui/README.md -> ../../third_party/other/a.rs']);
  });

  it('resolves template documents where a generated project reads them', () => {
    expect(
      defects({
        'templates/AGENTS.md':
          '# Rules\n[skill](skills/forgeax-engine-cli/SKILL.md#run) [gone](skills/none/SKILL.md)',
        'templates/game-3d/README.md':
          '[rules](AGENTS.md#rules) [stale](AGENTS.md#removed) [guide](docs/guide.md) [gone](docs/none.md)',
        'templates/game-3d/docs/guide.md': '',
        'skills/forgeax-engine-cli/SKILL.md': '## Run',
      }),
    ).toEqual([
      'unresolved: templates/AGENTS.md -> skills/none/SKILL.md',
      'heading-missing: templates/game-3d/README.md -> AGENTS.md#removed',
      'unresolved: templates/game-3d/README.md -> docs/none.md',
    ]);
  });

  it('accepts the references each producer writes and the staged View start guide', () => {
    expect(
      defects({
        'skills/forgeax-engine-authoring/SKILL.md':
          '[index](references/api-index.md) [play](references/api/play.md#any) [catalog](references/feature-catalog.md) [gone](references/api/none.md)',
        'scripts/forgeax/engine-view-guides/VIEW-START.md':
          '[zh](SKILL.zh-CN.md) [cli](../forgeax-view-cli/SKILL.md) [gone](../forgeax-view-none/SKILL.md)',
      }),
    ).toEqual([
      'unresolved: skills/forgeax-engine-authoring/SKILL.md -> references/api/none.md',
      'unresolved: scripts/forgeax/engine-view-guides/VIEW-START.md -> ../forgeax-view-none/SKILL.md',
    ]);
  });

  it('skips a tracked document the working tree lacks', () => {
    expect(
      docLinkDefects(['README.md', 'docs/guide.md'], (file) =>
        file === 'README.md' ? '[guide](docs/guide.md#usage) [gone](none.md)' : undefined,
      ),
    ).toEqual([{ file: 'README.md', target: 'none.md', reason: 'unresolved' }]);
  });
});
