import { it } from 'vitest';
import { verifyForwardLightRows } from './forward-light-rows.fixture.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

it('keeps primary, extra directional and local contributions independent across grid changes', async () => {
  const kernel = await createOwnedHeadlessKernel();
  try {
    await verifyForwardLightRows(kernel);
  } finally {
    kernel.dispose();
  }
}, 90_000);
