import assert from 'node:assert/strict';
import { test } from 'node:test';
import { audit } from '../audit.mjs';

test('isolates direct bounds from post-sample math and ignores nested comments', () => {
  const source = `/* max(u_mat.x, 0.0)
  /* (mat_flags & 4u) */
  saturate(u_draw.y) */
  let fog = max(
    u_view.atmo_aerial[2].x, 0.0);
  let rough = clamp(u_mat.roughness * tex.g, 0.04, 1.0);
  // let bad = saturate(u_draw.w);
  let limit = saturate(__FX_TPL_1__.x);
  let m = (raw_mat_flags >> 16u) & 3u;
  let x = select(0.0, textureSample(tex, s, uv).r, (mat_flags & 32u) != 0u);`;
  assert.deepEqual(
    audit(source).map(({ kind, line }) => [kind, line]),
    [
      ['uniformBound', 4],
      ['uniformBound', 8],
      ['flagTest', 9],
      ['flagTest', 10],
      ['eagerSelect', 10],
    ],
  );
});
test('skips nonuniform guards and select with cheap operands', () => {
  assert.deepEqual(
    audit('let n = select(saturate(dot(a,b)), 0.0, valid); let r = max(rough,0.0);'),
    [],
  );
});

test('catches sampler injection before a WGSL enable directive', () => {
  const sampler = '@group(0) @binding(1) var s: sampler;';
  assert.deepEqual(audit(`/* var */ enable f16;\n${sampler}\n// enable f16;`), []);
  assert.deepEqual(audit(`${sampler}\n/* nested /* enable f16; */ */\nenable f16;`), [
    { kind: 'lateEnable', line: 3, expression: 'enable f16;' },
  ]);
});
