import { describe, expect, it } from 'vitest';
import { GameConfig } from '../shared/game-config.ts';
import { RodSwap } from '../fp/rod-swap.ts';
import { rodAttributeChanges } from '../shared/rod-attributes.ts';
import { PlayerProfileStore } from '../shared/player-profile.ts';

describe('rod equipment feedback', () => {
  it('lowers the old rod before changing the displayed model and pauses in menus', () => {
    const config = GameConfig.rodChange;
    const swap = new RodSwap({ id: 'R_L0', rod: 'classic' });
    swap.request({ id: 'R_L1', rod: 'carbon' });
    swap.update(config.lower_seconds, false);
    expect(swap.phase).toBe('idle');
    expect(swap.displayed.id).toBe('R_L0');
    swap.update(config.lower_seconds / 2, true);
    expect(swap.lowered).toBeCloseTo(0.5);
    expect(swap.displayed.id).toBe('R_L0');
    swap.update(config.lower_seconds / 2, true);
    expect(swap.phase).toBe('raising');
    expect(swap.lowered).toBe(1);
    expect(swap.displayed.id).toBe('R_L1');
    swap.request({ id: 'R_L3', rod: 'carbon' });
    swap.update(config.raise_seconds, true);
    expect(swap.pending).toBe(true);
    swap.update(config.lower_seconds, true);
    expect(swap.displayed.id).toBe('R_L3');
    swap.update(config.raise_seconds, true);
    expect(swap.moving).toBe(false);
    expect(swap.pending).toBe(false);
    expect(swap.lowered).toBe(0);
  });

  it('reports the configured upgrade to rod class, full cast range and drag assist', () => {
    const store = new PlayerProfileStore();
    store.grantCoins(GameConfig.shop.R_L1!.coin_price);
    const before = store.getTackleSync();
    expect(store.buyOrEquipShopItem('R_L1').ok).toBe(true);
    const after = store.getTackleSync();
    expect(rodAttributeChanges(before, after).map(stat => [stat.before, stat.after])).toEqual([
      [GameConfig.shop.R_L0!.rod_class, GameConfig.shop.R_L1!.rod_class],
      [GameConfig.fishing.cast_distance_m[1]!, GameConfig.fishing.cast_distance_m[1]! + GameConfig.shop.R_L1!.cast_bonus_m],
      [GameConfig.shop.R_L0!.drag_assist, GameConfig.shop.R_L1!.drag_assist],
    ]);
  });
});
