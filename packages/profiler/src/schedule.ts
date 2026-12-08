import type { RecorderSession } from './recorder.js';
import type { ProfileSource } from './types.js';

export function scheduleSystemPhase(schedule: string, system: string): string {
  return `ecs/system/${JSON.stringify([schedule, system])}`;
}

export function scheduleSystemInvocationPhase(schedule: string, system: string): string {
  return `ecs/system-invocation/${JSON.stringify([schedule, system])}`;
}

function scheduleCommandDrainPhase(schedule: string): string {
  return `ecs/command-drain/${JSON.stringify([schedule])}`;
}

export function scheduleWorkPhase(work: string): string {
  return `ecs/work/${JSON.stringify([work])}`;
}

/** Catalog the same phase identities that the schedule observer publishes. */
export function schedulePhaseCatalog(
  workNames: Iterable<string>,
  schedules: Iterable<{
    readonly name: string;
    readonly systems: Iterable<{ readonly name: string }>;
  }>,
): readonly string[] {
  const phases = new Set<string>();
  for (const work of workNames) phases.add(scheduleWorkPhase(work));
  for (const schedule of schedules) {
    phases.add(scheduleCommandDrainPhase(schedule.name));
    for (const system of schedule.systems) {
      phases.add(scheduleSystemPhase(schedule.name, system.name));
      phases.add(scheduleSystemInvocationPhase(schedule.name, system.name));
    }
  }
  return [...phases].sort();
}

/** Only successfully opened phases close; a recorder failure cannot interrupt a scheduler. */
export function createScheduleRunObserver(source: ProfileSource, session: RecorderSession) {
  const open: boolean[] = [];
  const begin = (phase: string) => {
    try {
      open.push(session.beginPhase(source, phase).ok);
    } catch {
      open.push(false);
    }
  };
  const end = () => {
    const opened = open.pop();
    if (opened !== true) return;
    try {
      session.endPhase();
    } catch {
      // The observer stack has already unwound.
    }
  };
  return {
    onSystemStart(schedule: string, system: string) {
      begin(scheduleSystemPhase(schedule, system));
    },
    onSystemEnd(schedule: string, system: string, outcome: string) {
      end();
      if (outcome === 'invoked') return;
      try {
        session.recordSkip({
          source,
          phase: scheduleSystemPhase(schedule, system),
          reason: `system-${outcome}`,
        });
      } catch {
        // Recording a skip must not interrupt scheduled work.
      }
    },
    onSystemFunctionStart(schedule: string, system: string) {
      begin(scheduleSystemInvocationPhase(schedule, system));
    },
    onSystemFunctionEnd: end,
    onCommandDrainStart(schedule: string) {
      begin(scheduleCommandDrainPhase(schedule));
    },
    onCommandDrainEnd: end,
    onWorkStart(work: string) {
      begin(scheduleWorkPhase(work));
    },
    onWorkEnd: end,
  };
}
