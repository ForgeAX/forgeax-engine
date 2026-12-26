import { buildCrewMeshes } from './reference-human.ts';
import { crewMaterials } from './crew-tailoring.ts';

export const fishBuyerBossMaterialKeys = crewMaterials('buyer');
export type FishBuyerBossMaterialKey = (typeof fishBuyerBossMaterialKeys)[number];

export function buildFishBuyerBossMeshes() {
  return buildCrewMeshes('buyer', 'mesh/fish_buyer_boss');
}
