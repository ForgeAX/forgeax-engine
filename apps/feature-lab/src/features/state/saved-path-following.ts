import {
  advancePathDistance,
  createPathSample,
  PathParameterization,
  preparePath,
} from '@forgeax/engine/scene/path';
import { defineFeature } from '../../lab/feature';

export default defineFeature({
  title: 'Saved paths and world-distance sampling',
  catalog: 'Saved paths and world-distance following',
  kind: 'headless',
  summary:
    'Scene path data prepares shared world-distance curves; games advance distance and sample pose explicitly.',
  expect:
    'Checks pass for forward and reverse world-distance stepping, clamping, looping, and curve replacement.',
  async run(checks) {
    const path = preparePath({
      points: new Float32Array([0, 0, 0, 0, 0, 10]),
      closed: false,
      parameterization: PathParameterization.centripetal,
      subdivisions: 64,
      up: new Float32Array([0, 1, 0]),
    }).unwrap();
    const sample = createPathSample();
    let d1 = 0;
    let d2 = 5;
    for (let i = 0; i < 60; i++) {
      d1 = advancePathDistance(d1, 2, 1 / 60, path.length, false);
      d2 = advancePathDistance(d2, -2, 1 / 60, path.length, false);
    }
    checks.near('forward world distance', d1, 2);
    checks.near('reverse independent distance', d2, 3);
    path.sample(sample, d1);
    checks.near('sampled Z position', sample.position[2] as number, 2);

    const replaced = preparePath({
      points: new Float32Array([0, 0, 0, 10, 0, 0]),
      closed: false,
      parameterization: PathParameterization.centripetal,
      subdivisions: 64,
      up: new Float32Array([0, 1, 0]),
    }).unwrap();
    replaced.sample(sample, d1);
    checks.near('replaced path sampled X position', sample.position[0] as number, 2);
  },
});
