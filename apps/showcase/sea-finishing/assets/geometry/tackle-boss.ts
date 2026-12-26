import { buildCrewMeshes } from './reference-human.ts';
import { crewMaterials } from './crew-tailoring.ts';

export const tackleBossMaterialKeys = crewMaterials('outfitter');

export function buildTackleBossMeshes() {
  return buildCrewMeshes('outfitter', 'mesh/tackle_boss');
}
