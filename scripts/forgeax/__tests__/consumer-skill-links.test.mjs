import assert from 'node:assert/strict';
import test from 'node:test';
import { consumerSkillLinks, packageSkillLinks } from '../engine-package-lib.mjs';

const members = {
  engine: { name: '@forgeax/engine', files: ['dist', 'examples', 'README.md'] },
  render: { name: '@forgeax/engine-render', files: ['dist', 'src', 'README.md'] },
};
const present = new Set(['README.md', 'src/plan.ts', 'examples/ecs-basics.ts']);
const member = (directory) =>
  members[directory] && { ...members[directory], has: (path) => present.has(path) };
const staged = (path) => path === 'skills/other/SKILL.md';
const link = (source) => consumerSkillLinks(source, 'skills/demo/SKILL.md', member, staged);
const base = '../../node_modules/@forgeax/engine/node_modules/@forgeax/engine-render';

test('retargets a shipped member file to its place in a consumer project', () => {
  assert.equal(
    link('[render](../../packages/render/README.md#passes)'),
    `[render](${base}/README.md#passes)`,
  );
  assert.equal(link('[plan](../../packages/render/src/plan.ts)'), `[plan](${base}/src/plan.ts)`);
});

test('keeps only the label when the release does not carry the target', () => {
  assert.equal(link('See [CI\noperations](../../scripts/ci/README.md).'), 'See CI\noperations.');
  assert.equal(link('[gone](../../packages/render/src/missing.ts)'), 'gone');
  assert.equal(link('[test](../../packages/render/src/__tests__/a.test.ts)'), 'test');
  assert.equal(link('[x](../../packages/unknown/README.md)'), 'x');
  assert.equal(link('[x](../missing/SKILL.md)'), 'x');
});

test('leaves staged skill links, anchors and absolute URLs alone', () => {
  for (const source of [
    '[other](../other/SKILL.md)',
    '[top](#top)',
    '[site](https://example.com/a)',
  ])
    assert.equal(link(source), source);
});

test('member links are stored one level deeper inside the Engine package', () => {
  assert.equal(
    packageSkillLinks(
      'See [ECS](../../node_modules/@forgeax/engine/node_modules/@forgeax/engine-ecs/README.md#world) and [CLI](../forgeax-engine-cli/SKILL.md).',
    ),
    'See [ECS](../../../node_modules/@forgeax/engine-ecs/README.md#world) and [CLI](../forgeax-engine-cli/SKILL.md).',
  );
});

test('retargets shipped @forgeax/engine examples for consumer and package layouts', () => {
  const consumer = link('[ECS example](../../packages/engine/examples/ecs-basics.ts)');
  assert.equal(
    consumer,
    '[ECS example](../../node_modules/@forgeax/engine/examples/ecs-basics.ts)',
  );
  assert.equal(packageSkillLinks(consumer), '[ECS example](../../../examples/ecs-basics.ts)');
});
