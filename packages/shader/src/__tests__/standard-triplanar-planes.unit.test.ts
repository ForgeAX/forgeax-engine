import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

it('keeps the second texture axis vertical on both side planes of a triplanar projection', () => {
  // A directional texture (run-off streaks, form boards, brick courses) must not turn a
  // quarter on walls that face X against walls that face Z.
  const maps = read('../material/standard-surface-maps.wgsl');
  expect(maps).toContain('surfacePlaneSample(tex, smp, p.zy, dx.zy, dy.zy,');
  expect(maps).toContain('surfacePlaneSample(tex, smp, p.xy, dx.xy, dy.xy,');
  expect(maps).not.toContain('p.yz');
  // The X plane's tangent frame follows its projection axes (Golus 2017, whiteout blend).
  const surface = read('../default_standard_surface.wgsl');
  expect(surface).toContain('let tx = vec3<f32>(x.xy + n.zy, abs(x.z) * n.x);');
  expect(surface).toContain('return normalize(tx.zyx * w.x + ty.yzx * w.y + tz * w.z);');
});
