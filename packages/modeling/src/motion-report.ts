import { ok, type Result } from '@forgeax/engine-types';
import { invalidArgument, type ModelingError } from './errors';
import type { Issue } from './report';
import type {
  JointRecord,
  MotionCode,
  MotionReport,
  MotionReportOptions,
  PosePath,
  Rig,
} from './rig';

/** @internal Evaluate group movement intervals, concurrency, and holds along a PosePath. */
export function rigMotionReport(
  r: Rig,
  path: PosePath,
  options: MotionReportOptions,
): Result<MotionReport, ModelingError> {
  const fps = options.fps ?? 24;
  const still = options.still ?? 0.02;
  if (!(options.duration > 0) || !(fps > 0) || !(still > 0)) {
    return invalidArgument('a positive duration, fps and still speed', {
      duration: options.duration,
      fps,
      still,
    });
  }
  const frames = Math.max(1, Math.round(options.duration * fps));
  const groups = Object.entries(options.groups);
  const main = new Set(options.main ?? groups.map(([g]) => g));
  const coords = r.coordinatesOf(r._table.map((_, i) => i));
  const member = coords.map((c) => {
    const name = (r._table[c.joint] as JointRecord).name;
    return groups.flatMap(([, prefixes], k) =>
      prefixes.some((p) => name.startsWith(p)) ? [k] : [],
    );
  });
  const series: number[][] = [];
  for (let f = 0; f <= frames; f++) {
    const sampled = r.sample(path, f / frames);
    if (!sampled.ok) return sampled;
    const posed = r.pose(sampled.value);
    if (!posed.ok) return posed;
    const values = posed.value.joints.map((j) => j.value);
    series.push(coords.map((c) => r.coordinate(values, c)));
  }
  const moving = Array.from({ length: frames }, (_, f) => {
    const speed = groups.map(() => 0);
    for (const [k, gs] of member.entries()) {
      const v =
        Math.abs(
          ((series[f + 1] as number[])[k] as number) - ((series[f] as number[])[k] as number),
        ) * fps;
      for (const g of gs) speed[g] = Math.max(speed[g] as number, v);
    }
    return speed.map((v) => v > still);
  });
  const intervals = (on: (f: number) => boolean) => {
    const out: [number, number][] = [];
    let start = -1;
    for (let f = 0; f <= frames; f++) {
      const active = f < frames && on(f);
      if (active && start < 0) start = f;
      if (!active && start >= 0) {
        out.push([start / fps, f / fps]);
        start = -1;
      }
    }
    return out;
  };
  const quiet = (f: number) => !(moving[f] as boolean[]).some(Boolean);
  let calm = 0;
  for (const m of moving) if (groups.filter(([g], k) => main.has(g) && m[k]).length <= 1) calm++;
  const concurrency = frames === 0 ? 1 : calm / frames;
  const minHold = options.hold ?? 8;
  const readPoints = (options.readPoints ?? []).map((point) => {
    let held = 0;
    for (let k = Math.ceil(point.at * fps - 1e-9); k < frames && quiet(k); k++) held++;
    return { phase: point.phase, at: point.at, held };
  });
  const issues: Issue<MotionCode>[] = [];
  if (concurrency < 0.9) {
    issues.push({ code: 'concurrent', severity: 'warn', detail: { concurrency, threshold: 0.9 } });
  }
  const short = readPoints.filter((point) => point.held < minHold);
  if (short.length > 0) {
    issues.push({
      code: 'short-hold',
      severity: 'warn',
      detail: { readPoints: short, hold: minHold },
    });
  }
  return ok({
    fps,
    frames,
    groups: Object.fromEntries(
      groups.map(([g], k) => [g, intervals((f) => (moving[f] as boolean[])[k] === true)]),
    ),
    concurrency,
    holds: intervals(quiet),
    readPoints,
    issues,
  });
}
