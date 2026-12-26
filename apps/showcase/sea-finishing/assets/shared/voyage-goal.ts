import { boatTierRows, fishingContractRows, fishingSpotRows, GameConfig, shopCatalogRows, type FishSpeciesRow } from './game-config.ts';
import type { PlayerProfileData } from './player-profile.ts';

export function voyageGoal(profile: Readonly<PlayerProfileData>, targetSpotId?: string | null) {
  const nextBoat = boatTierRows.find(boat => boat.tier > profile.boatTier);
  const unvisited = fishingSpotRows.find(candidate => candidate.is_offshore && candidate.min_boat_tier === profile.boatTier
    && profile.boatTier > boatTierRows[0]!.tier && !profile.discoveredSpots.includes(candidate.id));
  const spot = targetSpotId
    ? GameConfig.fishingSpots[targetSpotId]
    : unvisited ?? fishingSpotRows.find(candidate => candidate.is_offshore && candidate.min_boat_tier === nextBoat?.tier);
  if (!spot) return null;
  const boat = boatTierRows.find(candidate => candidate.tier === spot.min_boat_tier);
  if (!boat) return null;
  const earlierSpecies = new Set(fishingSpotRows.filter(candidate => candidate.min_boat_tier < spot.min_boat_tier)
    .flatMap(candidate => candidate.target_fish_ids));
  const newSpecies = spot.target_fish_ids.filter(id => !earlierSpecies.has(id))
    .map(id => GameConfig.fishSpecies[id]).filter((fish): fish is FishSpeciesRow => !!fish);
  const unlocked = profile.boatTier >= boat.tier;
  const albumCount = Object.keys(profile.album).length;
  const highestAvailableSpot = fishingSpotRows.filter(candidate => candidate.is_offshore && candidate.min_boat_tier <= profile.boatTier)
    .sort((a, b) => b.min_boat_tier - a.min_boat_tier)[0] ?? fishingSpotRows.find(candidate => !candidate.is_offshore)!;
  const missingSpecies = (candidate: typeof spot) => candidate.target_fish_ids.filter(id => !profile.album[id]).length;
  const discoverySpot = fishingSpotRows.filter(candidate => candidate.min_boat_tier <= profile.boatTier && missingSpecies(candidate) > 0)
    .sort((a, b) => b.min_boat_tier - a.min_boat_tier || missingSpecies(b) - missingSpecies(a))[0] ?? highestAvailableSpot;
  const rodClass = Math.max(0, ...spot.target_fish_ids.map(id => GameConfig.fishSpecies[id]?.rod_min ?? 0));
  const recommendedRod = shopCatalogRows.filter(item => item.sub_tab === 'rod' && item.rod_class >= rodClass)
    .sort((a, b) => a.coin_price - b.coin_price)[0];
  return {
    spot, boat, unlocked, newSpecies, albumCount, highestAvailableSpot, discoverySpot, recommendedRod,
    coins: profile.coins,
    coinsReady: profile.coins >= boat.coin_price,
    speciesReady: albumCount >= boat.min_encyclopedia,
    canUpgrade: !unlocked && profile.boatTier + 1 === boat.tier && profile.coins >= boat.coin_price && albumCount >= boat.min_encyclopedia,
    highestNewFishValue: Math.max(0, ...newSpecies.map(fish => fish.base_price)),
    highestContractReward: Math.max(0, ...fishingContractRows.filter(contract => contract.spot_id === spot.id).map(contract => contract.reward_coins)),
    lineReady: (GameConfig.shop[profile.equippedLineId]?.line_pe ?? 0) >= spot.recommended_pe,
    rodReady: (GameConfig.shop[profile.equippedRodId]?.rod_class ?? 0) >= rodClass,
  };
}
