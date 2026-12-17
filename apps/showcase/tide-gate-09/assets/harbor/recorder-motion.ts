import type { EntityHandle, World } from '@forgeax/engine/ecs';
import type { Transform as TransformType } from '@forgeax/engine/scene';
import { chartWorld, lanternSites } from './market-route.ts';

export const chartRadius = 0.93;
export const chartBottom = 1.77;
export const chartTop = 3.38;
export const nibAngle = -0.22;
export const drumCenter: readonly [number, number, number] = [0.45, 0, 0.55];
export const floatAxis: readonly [number, number] = [-1.72, 1.18];
export const waterFloor = 1.34;
const paperPeriod = 216;
const tau = 2 * Math.PI;
const yaw = lanternSites[0]![2];
const scale = lanternSites[0]![3];

export const nibWorldTangent: readonly [number, number, number, number] = [
  Math.cos(yaw + nibAngle),
  0,
  -Math.sin(yaw + nibAngle),
  0,
];
export const wrack = (u: number): number =>
  0.52 +
  0.225 * Math.sin(tau * 4 * u - 0.73) +
  0.055 * Math.sin(tau * 8 * u + 0.42) +
  0.007 * Math.sin(tau * 68 * u);
export const traceHeight = (u: number): number => chartBottom + (chartTop - chartBottom) * wrack(u);
export const nibPoint: readonly [number, number, number] = [
  drumCenter[0] + (chartRadius + 0.003) * Math.sin(nibAngle),
  0,
  drumCenter[2] + (chartRadius + 0.003) * Math.cos(nibAngle),
];
export const recorderKeys = [
  'paper',
  'float',
  'water',
  'pen',
  'axle',
  'weight',
  'float-line',
  'pen-line',
  'weight-line',
] as const;

export type RecorderReading = {
  readonly paperAngle: number;
  readonly pen: number;
  readonly level: number;
  readonly wheel: number;
  readonly weight: number;
};

export function recorderReading(t: number): RecorderReading {
  const paperAngle = tau * ((t % paperPeriod) / paperPeriod);
  const u = 0.5 + (nibAngle - paperAngle) / tau;
  const pen = traceHeight(u);
  const level = 2.3 + (pen - 2.59) * (0.38 / 0.207);
  const wheel = -(level - 2.3) / 0.38;
  return { paperAngle, pen, level, wheel, weight: 2.15 - (level - 2.3) };
}

const anchors: readonly (readonly [number, number, number])[] = [
  drumCenter,
  [floatAxis[0], 0, floatAxis[1]],
  [floatAxis[0], waterFloor, floatAxis[1]],
  [0, 0, 0],
  [-1.34, 3.76, 1.18],
  [-0.96, 0, 1.18],
  [floatAxis[0], 0, floatAxis[1]],
  [-0.696, 0, 1.39],
  [-0.96, 0, 1.18],
];
export const recorderAnchors = anchors.map((p) => chartWorld(p));

export function mountRecorder(
  world: World,
  transform: typeof TransformType,
  resolve: (key: string) => EntityHandle,
): (t: number) => RecorderReading {
  const bodies = recorderKeys.map((key, i) => {
    const [x, y, z] = recorderAnchors[i]!;
    return {
      id: resolve(`recorder-${key}`),
      y,
      transform: {
        pos: [x, y, z] as [number, number, number],
        quat: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] as [number, number, number, number],
        scale: [scale, scale, scale] as [number, number, number],
      },
    };
  });
  const sy = Math.sin(yaw / 2);
  const cy = Math.cos(yaw / 2);
  return (t: number) => {
    const s = recorderReading(t);
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i]!;
      const p = b.transform;
      if (i === 0) {
        p.quat[1] = Math.sin((yaw + s.paperAngle) / 2);
        p.quat[3] = Math.cos((yaw + s.paperAngle) / 2);
      } else if (i === 4) {
        const sz = Math.sin(s.wheel / 2);
        const cz = Math.cos(s.wheel / 2);
        p.quat[0] = sy * sz;
        p.quat[1] = sy * cz;
        p.quat[2] = cy * sz;
        p.quat[3] = cy * cz;
      } else if (i === 2) {
        p.scale[1] = scale * (s.level - waterFloor);
      } else {
        const h =
          i === 1
            ? s.level
            : i === 3
              ? s.pen
              : i === 5
                ? s.weight
                : i === 6
                  ? s.level + 0.216
                  : i === 7
                    ? s.pen + 0.09
                    : s.weight + 0.12;
        p.pos[1] = b.y + h * scale;
        if (i >= 6) p.scale[1] = scale * (3.76 - h);
      }
      world.set(b.id, transform, p).unwrap();
    }
    return s;
  };
}
