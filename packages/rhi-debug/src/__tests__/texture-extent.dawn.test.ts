import { it } from 'vitest';
import { verifyTextureExtent, verifyVolumeSnapshot } from './texture-extent.fixture';

it.each([
  { size: [4] },
  { size: { width: 4 } },
])('round-trips omitted texture dimensions on Dawn: %j', ({ size }) => verifyTextureExtent(size));

it('round-trips a 3D texture with shrinking odd-depth mips on Dawn', verifyVolumeSnapshot);
