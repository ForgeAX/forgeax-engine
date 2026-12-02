export const sorterOrigin: readonly [number, number, number] = [30.83, 0, 8.16];
export const baggageLane = {
  origin: [29.45, 0, 13.46] as readonly [number, number, number],
  travel: [0.61, 0, 1.17] as readonly [number, number, number],
  heading: -0.32,
} as const;

export function baggagePosition(phase: number): [number, number, number] {
  const { origin, travel } = baggageLane;
  return [origin[0] + phase * travel[0], origin[1], origin[2] + phase * travel[2]];
}
