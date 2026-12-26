import { GameConfig } from './game-config.ts';
import { dockedBoatBoarding } from './harbor-boarding.ts';

export const departureRouteConfig = GameConfig.harborLife.departure_route;
export const voyageConfig = GameConfig.harborLife.boat_voyage;

const smooth = (progress: number) => {
  const u = Math.max(0, Math.min(1, progress));
  return u * u * (3 - 2 * u);
};

/** The destination clock starts only when the new spot is acknowledged behind the black screen. */
export function sampleVoyage(elapsed: number, returning: boolean, arrivalElapsed: number | null) {
  const c = voyageConfig;
  const liftEnd = c.camera_lead_seconds + c.raise_seconds;
  const runEnd = (returning ? c.return_turn_seconds : departureRouteConfig.unmoor_seconds) + c.travel_seconds;
  const run = Math.max(0, elapsed - liftEnd);
  if (arrivalElapsed === null) {
    const fade = smooth((run - runEnd) / c.fade_seconds);
    const phase = elapsed < liftEnd ? 'raising' : run < runEnd ? 'sailing' : fade < 1 ? 'closing' : 'blackout';
    return {
      phase, fade, run, docking: 0,
      raised: smooth((elapsed - c.camera_lead_seconds) / c.raise_seconds),
      chase: smooth(run / c.chase_blend_seconds),
      cinematic: smooth(elapsed / c.camera_lead_seconds),
    };
  }
  const revealTime = arrivalElapsed - c.black_seconds;
  const dockDuration = returning ? departureRouteConfig.unmoor_seconds : 0;
  const dropTime = arrivalElapsed - (c.black_seconds + c.fade_seconds + dockDuration);
  const settleTime = dropTime - c.lower_seconds;
  const phase = revealTime < 0 ? 'blackout' : revealTime < c.fade_seconds ? 'opening'
    : dropTime < 0 ? 'docking' : settleTime < 0 ? 'lowering'
      : settleTime < c.camera_return_seconds ? 'settling' : 'done';
  const drop = Math.max(0, Math.min(1, dropTime / c.lower_seconds));
  return {
    phase, fade: 1 - smooth(revealTime / c.fade_seconds), run: 0,
    docking: Math.min(dockDuration, Math.max(0, -dropTime)),
    // Let the anchor clear the roller visibly before the chain pays out into deeper water.
    raised: 1 - drop * drop,
    chase: returning ? smooth(-dropTime / c.chase_blend_seconds) : 0,
    cinematic: 1 - smooth(settleTime / c.camera_return_seconds),
  };
}

/** Turn the bow toward the entrance before applying thrust on the return leg. */
export function sampleReturnRun(elapsed: number, start: readonly number[], route = harborDepartureRoute()) {
  const dx = route.channelX - start[0]!, dz = route.channelZ - start[2]!;
  const distance = Math.hypot(dx, dz);
  const heading = Math.atan2(-dx, -dz);
  const turn = smooth(elapsed / voyageConfig.return_turn_seconds);
  const run = Math.max(0, elapsed - voyageConfig.return_turn_seconds);
  const accel = Math.min(run, departureRouteConfig.acceleration_seconds);
  const travelM = Math.min(distance, departureRouteConfig.acceleration_mps2 * accel * (run - accel / 2));
  const progress = distance ? travelM / distance : 1;
  const throttle = Math.min(1, run / departureRouteConfig.throttle_ramp_seconds);
  return {
    x: start[0]! + dx * progress, z: start[2]! + dz * progress,
    yaw: heading * turn, travelM, throttle, propwashThrottle: throttle,
  };
}

export function harborDepartureRoute(pivot = dockedBoatBoarding().pivot) {
  const { island, pier } = GameConfig.harborLayout;
  const config = departureRouteConfig;
  // The cross-arm extends beyond the main pier on the boat's side. Clear its
  // outer edge (including the hull, fenders and rocking clearance) before accelerating.
  const channelX = Math.max(pivot[0], island.center[0]! + pier.cross_length_m / 2 + config.channel_clearance_m);
  const channelZ = pivot[2] - config.unmoor_forward_m;
  return { pivot, channelX, channelZ };
}

export function sampleHarborDeparture(elapsed: number, route = harborDepartureRoute()) {
  const config = departureRouteConfig;
  // Twin outboards manoeuvre the boat away from the berth at low speed, then
  // the boat accelerates along the clear channel parallel to its moored heading.
  const u = Math.max(0, Math.min(1, elapsed / config.unmoor_seconds));
  const unmoorProgress = u * u * (3 - 2 * u);
  const runSeconds = Math.max(0, elapsed - config.unmoor_seconds);
  const accel = Math.min(runSeconds, config.acceleration_seconds);
  const cruiseSeconds = runSeconds - accel;
  const travelM = config.acceleration_mps2 * (0.5 * accel * accel + config.acceleration_seconds * cruiseSeconds);
  const throttle = Math.min(1, runSeconds / config.throttle_ramp_seconds);
  return {
    x: route.pivot[0] + (route.channelX - route.pivot[0]) * unmoorProgress,
    z: route.pivot[2] - config.unmoor_forward_m * unmoorProgress - travelM,
    yaw: 0,
    travelM,
    throttle,
    propwashThrottle: Math.max(throttle, Math.sin(Math.PI * u) * config.unmoor_propwash_throttle),
  };
}
