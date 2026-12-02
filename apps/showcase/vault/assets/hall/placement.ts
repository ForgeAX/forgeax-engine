/**
 * Where the scene places the machines, their piers and the key camera. Kept apart from
 * `layout.ts` on purpose: the pump and hall mesh builders fingerprint their import closure, so
 * moving a machine or the camera must not rebake their meshes.
 */
import { HALL, PIER } from './layout.ts';

/**
 * Machines stand 14 m apart (a plinth is 8.6 m along the hall once turned): every plinth is its
 * own block with 3 m of wet floor between it and the next, where an aisle pier stands.
 */
export const MACHINE_PITCH = 14;
/** Z of machine k (0 is the hero nearest the entrance; the row runs from k = 1 into the far haze). */
// Round 44: the row behind the hero stands 5 m further back, so the second set reads smaller and
// further off beside the hero's riser (concept x 1000 to 1130), with an aisle pier between them.
export const machineZ = (k: number) => 17.2 - MACHINE_PITCH * k - (k > 0 ? 5 : 0);
export const MACHINES = 6;
/**
 * The hero set nearest the entrance: a little smaller than the row (1.35x, the row is 1.5x) so
 * its volute crowns at the gallery deck and the spillway windows stay open above it, as in the
 * concept; from the shot camera it still fills the left third, its plinth meeting the floor at
 * the frame's foot.
 */
export const HERO = Object.freeze({ x: -6.0, z: 18.6, scale: 1.35 });
/** Where machine k stands and at what scale (the row's sets are 1.5x the modelled pump). */
// Round 41: the row was one stamp repeated; each set now differs a little in size and stands a
// little nearer or further from the wall, as machines of different duty would.
const ROW_SCALE = [1.35, 1.42, 1.4, 1.58, 1.44, 1.52];
// Round 44: the second set stands 1.5 m toward the aisle and 1 m further back, so its volute
// clears the aisle pier after the hero (it stood wholly behind it).
const ROW_SHIFT = [0, 1.5, 0.35, -0.3, 0.25, -0.2];
const ROW_BACK = [0, 1, 0, 0, 0, 0];
export const machineAt = (k: number) =>
  k === 0 ? HERO : { x: HALL.machineX + (ROW_SHIFT[k] ?? 0), z: machineZ(k) - (ROW_BACK[k] ?? 0), scale: ROW_SCALE[k] ?? 1.5 };
/** The wall pier just wall-side of machine k's discharge riser. */
export const wallPierAt = (k: number) => {
  const at = machineAt(k);
  return { x: at.x - 2.1 * (at.scale / 1.5), z: at.z - 3.5 * (at.scale / 1.5) };
};
/** Aisle pier k stands in the floor gap between machine k and machine k + 1. */
// Round 44: the pier after the hero stands just past its riser and valve (concept x 890 to 1000).
export const aislePierAt = (k: number) => ({ x: PIER.aisleX, z: k === 0 ? 11.3 : machineZ(k + 1) + 7.6 });

/**
 * Shot 3, the key view of the hall (concept `shot-3-pump-hall.png`), solved against the concept's
 * lamp line and control room: eye 2 m above the wet floor by the entrance, the lamp line
 * converging at frame x 1480 and the control room centred under it. The game opens on this
 * shot and the camera holds it until the player first moves or looks (photo mode), so the game
 * itself shows the shot and captures go through the real game camera.
 */
export const SHOT3 = Object.freeze({
  position: [2.96, 2.0, 28.6] as const,
  target: [-20.44, 7.51, -26.36] as const,
  /** Vertical field of view in radians. */
  fov: 0.814,
});
