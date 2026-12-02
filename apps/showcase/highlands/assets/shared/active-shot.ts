// The one switch between the key shots. Everything else derives from it: `shot.ts` picks the
// held camera and `time-of-day.ts` the lighting row, so a shot always cooks with its own light.
//   'approach'  -> shot 1: SHOT1 camera, 'morning'
//   'threshold' -> shot 2: SHOT2 camera, 'dawn'
//   'play'      -> free third-person camera, 'morning'
export type ActiveShot = 'approach' | 'threshold' | 'play';

export const ACTIVE_SHOT: ActiveShot = 'approach';
