import { it } from 'vitest';
import { verifyAnisotropyEnvironment, verifyDirectAnisotropy } from './anisotropy.fixture';
import { saveBrowserEvidence } from './browser-evidence.fixture';
import { browserRendererFixture } from './render.fixture';

const rendererFor = browserRendererFixture();

it(
  'widens and rotates the Standard specular lobe under real directional, point and spot lights',
  {
    timeout: 240000,
  },
  async () => verifyDirectAnisotropy(rendererFor(), saveBrowserEvidence),
);

it(
  'changes specular environment sampling and leaves a diffuse-only surface invariant',
  {
    timeout: 240000,
  },
  async () => verifyAnisotropyEnvironment(rendererFor(), saveBrowserEvidence),
);
