import { scheduleWorkNames, type World } from '@forgeax/engine-ecs';
import type { RecorderSession } from '@forgeax/engine-profiler';
import { createScheduleRunObserver, schedulePhaseCatalog } from '@forgeax/engine-profiler/schedule';

export {
  scheduleSystemInvocationPhase as renderSystemInvocationPhase,
  scheduleSystemPhase as renderSystemPhase,
  scheduleWorkPhase as renderWorkPhase,
} from '@forgeax/engine-profiler/schedule';

export function renderSchedulePhaseCatalog(world: World): readonly string[] {
  return schedulePhaseCatalog(scheduleWorkNames(world), world.scheduleData());
}

export function runProfiledRenderSchedule<T>(
  world: World,
  session: RecorderSession | undefined,
  run: () => T,
): T {
  if (session === undefined || session.detail !== 'nested') return run();
  const release = world.observeScheduleRuns(createScheduleRunObserver('render', session));
  try {
    return run();
  } finally {
    release();
  }
}
