export type Vec = readonly [number, number, number];
export function point(data: ArrayLike<number>, offset: number): Vec {
  return [Number(data[offset]), Number(data[offset + 1]), Number(data[offset + 2])];
}
export const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
