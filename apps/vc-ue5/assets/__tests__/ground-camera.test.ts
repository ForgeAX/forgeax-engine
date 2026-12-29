import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  degrees,
  REFERENCE_EYE,
  REFERENCE_VERTICAL_FOV,
  referenceCamera,
  viewDirection,
} from '../terrain.ts';
import { evaluateFigure8OrbitPose } from '../camera-controller.ts';

function near(actual: number, expected: number, tolerance = 1e-6) {
  assert.ok(
    Math.abs(actual - expected) < tolerance,
    `${actual} != ${expected} within ${tolerance}`,
  );
}

describe('ground reference', () => {
  it('maps the UE frozen eye and optical axis into the ForgeaX camera', () => {
    assert.deepEqual(REFERENCE_EYE, [157.17355489, 0.35069365, 36.17745191]);
    const camera = referenceCamera();
    const [x, y, z] = viewDirection(camera.yaw, camera.pitch);
    near(x, 0.835, 0.005);
    near(y, 0.2, 0.0005);
    near(z, 0.513, 0.005);
  });

  it('uses the TSY wall framing and 22-second orbit path', () => {
    near(REFERENCE_VERTICAL_FOV / degrees, 73.73959, 0.001);
    const pose = evaluateFigure8OrbitPose(Math.PI);
    near(pose.x, -27.78363441);
    near(pose.z, 143.57975233);
    near(pose.y, 2.4);
    near(pose.yawDeg, 121.541);
    near(pose.pitchDeg, 13.075581);
  });
});
