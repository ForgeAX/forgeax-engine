import { expect, it } from 'vitest';
import { projectSkillLinks } from '../skill-install.js';

it('retargets package member links to the Engine installed in a project', () => {
  expect(
    projectSkillLinks(
      'See [ECS](../../../node_modules/@forgeax/engine-ecs/README.md#world), [deep](../../../../node_modules/@forgeax/engine-pack/src/index.ts), [example](../../../examples/ecs-basics.ts) and [CLI](../forgeax-engine-cli/SKILL.md).',
    ),
  ).toBe(
    'See [ECS](../../node_modules/@forgeax/engine/node_modules/@forgeax/engine-ecs/README.md#world), [deep](../../../node_modules/@forgeax/engine/node_modules/@forgeax/engine-pack/src/index.ts), [example](../../node_modules/@forgeax/engine/examples/ecs-basics.ts) and [CLI](../forgeax-engine-cli/SKILL.md).',
  );
});
