import { describe, expect, it } from 'vitest';
import { buildDockedBoatMeshes } from '../geometry/boat-hull.ts';
import { GameConfig, HarborReference } from '../shared/game-config.ts';
import { departureRouteConfig, harborDepartureRoute, sampleHarborDeparture, sampleReturnRun, sampleVoyage, voyageConfig } from '../shared/harbor-departure.ts';

describe('harbor departure', () => {
  it.each([false, true])('holds a fully black screen until the new spot is ready (returning %s)', returning => {
    const c = voyageConfig;
    const liftEnd = c.camera_lead_seconds + c.raise_seconds;
    const runEnd = liftEnd + (returning ? c.return_turn_seconds : departureRouteConfig.unmoor_seconds) + c.travel_seconds;
    expect(sampleVoyage(0, returning, null).raised).toBe(0);
    expect(sampleVoyage(liftEnd / 2, returning, null).run).toBe(0);
    expect(sampleVoyage(liftEnd + 0.1, returning, null).raised).toBe(1);
    expect(sampleVoyage(runEnd + c.fade_seconds / 2, returning, null).fade).toBeCloseTo(0.5);
    expect(sampleVoyage(runEnd + c.fade_seconds + 10, returning, null)).toMatchObject({ phase: 'blackout', fade: 1 });
    const dropStart = c.black_seconds + c.fade_seconds + (returning ? departureRouteConfig.unmoor_seconds : 0);
    expect(sampleVoyage(runEnd, returning, 0).fade).toBe(1);
    expect(sampleVoyage(runEnd, returning, dropStart)).toMatchObject({ raised: 1, fade: 0, docking: 0 });
    const halfway = sampleVoyage(runEnd, returning, dropStart + c.lower_seconds / 2);
    expect(halfway.phase).toBe('lowering');
    expect(halfway.raised).toBeGreaterThan(0);
    expect(halfway.raised).toBeLessThan(1);
    expect(sampleVoyage(runEnd, returning, dropStart + c.lower_seconds + c.camera_return_seconds + 0.01))
      .toMatchObject({ phase: 'done', raised: 0, cinematic: 0 });
  });

  it('turns toward the harbor before moving and approaches the channel without overshooting', () => {
    const origin = GameConfig.fishingSpots.spot_l0_reef!.world_pos;
    const route = harborDepartureRoute();
    const turn = sampleReturnRun(voyageConfig.return_turn_seconds, origin, route);
    expect(turn.travelM).toBe(0);
    expect(Math.cos(turn.yaw)).toBeLessThan(0);
    const run = sampleReturnRun(voyageConfig.return_turn_seconds + voyageConfig.travel_seconds, origin, route);
    expect(run.z).toBeGreaterThan(origin[2]);
    expect(run.z).toBeLessThan(route.channelZ);
  });
  it('leaves the berth before opening the throttle and puts the wake on the actual channel', () => {
    const route = harborDepartureRoute();
    const start = sampleHarborDeparture(0, route);
    const end = sampleHarborDeparture(departureRouteConfig.unmoor_seconds, route);
    expect([start.x, start.z]).toEqual([route.pivot[0], route.pivot[2]]);
    expect(end.x).toBeCloseTo(route.channelX);
    expect(end.z).toBeCloseTo(route.channelZ);
    expect(end.throttle).toBe(0);
    expect(end.travelM).toBe(0);
    const cruise = sampleHarborDeparture(departureRouteConfig.unmoor_seconds + 3, route);
    expect(cruise.x).toBeCloseTo(route.channelX);
    expect(cruise.z).toBeCloseTo(route.channelZ - cruise.travelM);
    expect(cruise.throttle).toBe(1);
    expect(cruise.z).toBeLessThan(HarborReference.walk.rectangles[2]![2]! - 15);
  });

  it('keeps the complete moving boat, including fenders and outboards, outside the T-shaped pier', () => {
    const { island, pier, docked_boat: boat } = GameConfig.harborLayout;
    const route = harborDepartureRoute();
    const cx = island.center[0]!;
    const farZ = pier.root_z - pier.main_length_m;
    const obstacles = [
      [cx - pier.main_width_m / 2, cx + pier.main_width_m / 2, farZ, pier.root_z],
      [cx - pier.cross_length_m / 2, cx + pier.cross_length_m / 2, farZ, farZ + pier.cross_width_m],
    ];
    const yaw = boat.yaw_deg * Math.PI / 180;
    const scale = boat.scale;
    const meshes = Object.values(buildDockedBoatMeshes(1));
    // Sweep the bounds of each actual mesh part through the worst permitted wave tilt.
    for (let elapsed = 0; elapsed <= departureRouteConfig.unmoor_seconds + 3; elapsed += 0.04) {
      const sample = sampleHarborDeparture(elapsed, route);
      const pitchLimit = 0.2 + 0.02 * sample.throttle;
      const rollLimit = 0.24 - 0.04 * sample.throttle;
      for (const pitch of [-pitchLimit, pitchLimit + 0.088 * sample.throttle]) {
        for (const roll of [-rollLimit, rollLimit]) {
          for (const mesh of meshes) {
            const bounds = mesh.aabb!;
            const xs: number[] = [], zs: number[] = [];
            for (const x of [bounds[0]!, bounds[3]!]) for (const y of [bounds[1]!, bounds[4]!]) for (const z of [bounds[2]!, bounds[5]!]) {
              const rx = (x * Math.cos(yaw) + z * Math.sin(yaw)) * scale;
              const ry = y * scale - boat.draft_m;
              const rz = (-x * Math.sin(yaw) + z * Math.cos(yaw)) * scale;
              const rolledX = rx * Math.cos(roll) - ry * Math.sin(roll);
              const rolledY = rx * Math.sin(roll) + ry * Math.cos(roll);
              xs.push(sample.x + rolledX);
              zs.push(sample.z + rolledY * Math.sin(pitch) + rz * Math.cos(pitch));
            }
            for (const [minX, maxX, minZ, maxZ] of obstacles) {
              const overlaps = Math.min(...xs) <= maxX! && Math.max(...xs) >= minX!
                && Math.min(...zs) <= maxZ! && Math.max(...zs) >= minZ!;
              expect(overlaps, `boat at ${elapsed.toFixed(2)}s intersects the pier`).toBe(false);
            }
          }
        }
      }
    }
  });
});
