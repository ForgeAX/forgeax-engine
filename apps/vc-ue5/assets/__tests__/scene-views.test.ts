import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  sceneViews,
  SLW_LAKE_BOUNDS,
  viewDirection,
  TRANSLUCENT_TOWER_POS,
  SILHOUETTE_SPIRE_POS,
} from '../terrain.ts';
import { groundPose } from '../game.ts';
import { forwardFromYawPitch } from '@forgeax-assets/ue-volumetric-clouds/demo/camera';

it('keeps the lake cameras inside the basin, above and below the same water level', () => {
  const bounds = SLW_LAKE_BOUNDS;
  for (const { pose } of [sceneViews.lake, sceneViews.underwater]) {
    assert.ok(
      pose.x > bounds.minX && pose.x < bounds.maxX && pose.z > bounds.minZ && pose.z < bounds.maxZ,
    );
  }
  assert.ok(sceneViews.lake.pose.y > bounds.surfaceY);
  assert.ok(
    sceneViews.underwater.pose.y < bounds.surfaceY && sceneViews.underwater.pose.y > bounds.bedY,
  );
});
it('points at the glass tower and spire and preserves every authored optical axis', () => {
  for (const { pose } of Object.values(sceneViews)) {
    const dir = viewDirection(pose.yaw, pose.pitch);
    const shared = groundPose(pose);
    const actual = forwardFromYawPitch(shared.yawDeg, shared.pitchDeg);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(actual[i] - dir[i]) < 1e-6);
  }
  for (const [view, pos] of [
    [sceneViews.glass, TRANSLUCENT_TOWER_POS],
    [sceneViews.spire, SILHOUETTE_SPIRE_POS],
  ] as const) {
    const { x, z, yaw } = view.pose;
    assert.ok(Math.abs(Math.atan2(pos[0] - x, z - pos[2]) - yaw) < 0.02);
  }
});

it('meets the shoreline continuously and exposes actual bathymetry to WaterInfo', async () => {
  const { lakeElevation, lakeDepth, shoreline } = await import('../lake.ts');
  const b = SLW_LAKE_BOUNDS;
  assert.equal(lakeDepth, 18);
  assert.equal(lakeElevation(b.centerX, b.centerZ), b.bedY);
  for (const [x, z] of shoreline) {
    assert.ok(Math.abs(lakeElevation(x, z) - b.surfaceY) < 1e-6);
    const dx = x - b.centerX,
      dz = z - b.centerZ;
    assert.ok(lakeElevation(x - dx * 0.06, z - dz * 0.06) < b.surfaceY);
    assert.ok(lakeElevation(x + dx * 0.06, z + dz * 0.06) > b.surfaceY);
  }
  for (const { pose } of [
    sceneViews.panorama,
    sceneViews.reflection,
    sceneViews.lake,
    sceneViews.underwater,
  ]) {
    assert.ok(lakeElevation(pose.x, pose.z) < b.surfaceY);
    assert.ok(pose.y > lakeElevation(pose.x, pose.z));
  }
  for (let x = b.minX; x <= b.maxX; x += 2) {
    assert.equal(lakeElevation(x, b.minZ), -0.005);
    assert.equal(lakeElevation(x, b.maxZ), -0.005);
  }
});
