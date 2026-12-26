import { computeCastDistance } from '../fp/fishing-state.ts';
import type { TackleSync } from './fishing-channel.ts';

/** Compare the actual values used by the fishing simulation, not descriptions in the shop. */
export function rodAttributeChanges(before: TackleSync, after: TackleSync) {
  return [
    { key: 'rod.change.class', before: before.rodClass, after: after.rodClass, digits: 0, unit: '' },
    { key: 'rod.change.cast', before: computeCastDistance(1, before.castBonusM), after: computeCastDistance(1, after.castBonusM), digits: 1, unit: ' m' },
    { key: 'rod.change.drag', before: before.dragAssist, after: after.dragAssist, digits: 2, unit: '' },
  ];
}
