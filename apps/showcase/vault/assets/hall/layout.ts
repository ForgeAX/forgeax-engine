/**
 * One authority for the pump hall's structure: meshes, colliders and lights read it. Machine
 * and camera placement lives in `placement.ts`, outside the mesh builders' import closure.
 * Matches concept shot 3: machines on the left, a wide aisle, one line of pendant lamps.
 */
/** The hall Pack's id: the pump's plinth uses the hall's concrete. */
export const HALL_PACKAGE_ID = '019fb7ce-4400-7000-8000-000000000000';
export const PUMP_PACKAGE_ID = '019fb7ce-4600-7000-8000-000000000000';

export const HALL = Object.freeze({
  width: 24,
  height: 11,
  /** The hall runs from the entrance wall at z = +30 back to the control room at z = -66. */
  length: 96,
  centreZ: -18,
  wall: 0.6,
  bays: 8,
  columnSize: 2,
  /** X of the two column rows: the left row separates machines from the aisle. */
  columnLeft: -6.4,
  columnRight: 8.5,
  /** X of the machine row and of the lamp line. */
  machineX: -6.4,
  lampX: 2.2,
  /** Height of the lamp shade's rim above the floor. */
  lampY: 7.0,
});
export const BAY = HALL.length / HALL.bays;
/** Z of the far (control room) end wall's inner face and of the entrance wall's. */
export const FAR_Z = HALL.centreZ - HALL.length / 2;
export const NEAR_Z = HALL.centreZ + HALL.length / 2;
/** Z of the centre of bay i; bay 0 is at the far (control room) end. */
export const bayZ = (i: number) => FAR_Z + BAY * (i + 0.5);
/** Z of the column line between bays i-1 and i. */
export const columnZ = (i: number) => FAR_Z + BAY * i;
/** Pendant lamps hang every 7.5 m along the lamp line; the last one 4 m inside the entrance. */
export const LAMPS = 12;
export const lampZ = (j: number) => NEAR_Z - 4 - 7.5 * (LAMPS - 1 - j);
/**
 * Two rows of bay piers frame every machine, as in the concept. A wall pier stands just
 * wall-side of each set's discharge riser (the riser and its pipe run pass in front of it, the
 * overhead elbow turns into it); an aisle pier stands on the floor in the gap between two
 * plinths, nearer the aisle than the machines, so the row reads as machines between piers.
 */
export const PIER = Object.freeze({ wallSize: 2.0, aisleSize: 2.3, aisleX: -4.7 });
/** X of the ceiling's longitudinal beam over the wall piers. */
export const PIER_LINE_X = -8.5;
/**
 * Gallery windows: each bay of the window wall has a pair of tall openings with a narrow pier
 * between them. Over the hero the pair fills the frame's upper left, the dam's spillway framed
 * in both, as in the concept.
 */
export const WINDOWS = 7;
export const WINDOW = Object.freeze({ width: 4.8, mullion: 1.5, low: 6.9, high: 10.3 });
export const windowZ = (i: number) => columnZ(i + 1) - 1.75;
/** Centre Z of each opening of window pair i. */
export const windowOpenings = (i: number): readonly number[] => {
  const half = (WINDOW.width + WINDOW.mullion) / 2;
  return [windowZ(i) - half, windowZ(i) + half];
};
/** The strip of floor under the lamp line stays wettest: that is where the streak forms. */
export const WET_STRIP = Object.freeze({ min: -1.2, max: 4.2 });
/**
 * The plinth is two cast blocks with wet floor between them, as in the concept: the main block
 * under the casing, drive and the valve stand, and a smaller one under the riser, set back from
 * the aisle. Pump-local and unscaled (the modelled plinth is 5.2 x 5.6): [xMin, xMax, zMin, zMax].
 * The scene lays the board-formed shell over the main block.
 */
export const PLINTH_BLOCKS: readonly (readonly [number, number, number, number])[] = [
  [-2.6, 2.6, -1.2, 2.8],
  [-2.0, 1.1, -2.8, -1.8],
];