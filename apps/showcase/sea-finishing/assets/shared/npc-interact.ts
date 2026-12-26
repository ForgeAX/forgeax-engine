import { GameConfig, HarborReference as cfg } from './game-config.ts';
import type { GuideSync } from './fishing-channel.ts';

/** Dialogue-only workers appear while the current tutorial actually needs their physical presence. */
export function harborWorkerVisible(
  worker: Pick<(typeof GameConfig.workers)[number], 'id' | 'tutorial_dialogue_only'>,
  guide?: GuideSync,
): boolean {
  return !worker.tutorial_dialogue_only || Boolean(guide?.active && guide.storyNpc?.id === worker.id);
}

export type NpcShopId = 'tackle' | 'fish_buyer';

export type NpcInteractSpot = {
  readonly shop: NpcShopId;
  readonly x: number;
  readonly z: number;
  readonly radiusM: number;
  readonly promptKey: string;
  readonly panelKind: 'shop_tackle' | 'sell_fish';
  readonly subTab?: string;
};

type InteractionCfg = {
  readonly talk_radius_m?: number;
  readonly prompt_talk_key?: string;
  readonly panel_kind?: string;
  readonly panel_sub_tab?: string;
};

/** 店家 NPC 交互点：位置取 harbor_workers 当前配置，半径/提示/面板类型取 harbor_rebuild.buildings[].interaction。 */
export function npcInteractionSpots(): NpcInteractSpot[] {
  const spots: NpcInteractSpot[] = [];
  const add = (
    shop: NpcShopId,
    outfit: string,
    merchandise: string,
    fallbackKey: string,
    fallbackRadius: number,
    fallbackPanel: 'shop_tackle' | 'sell_fish',
  ): void => {
    const worker = GameConfig.workers.find((w) => w.outfit === outfit);
    const building = cfg.buildings.find((b) => b.merchandise === merchandise) as
      | ((typeof cfg.buildings)[number] & { interaction?: InteractionCfg })
      | undefined;
    if (!worker || !building) return;
    const it = building.interaction ?? {};
    spots.push({
      shop,
      x: worker.position[0]!,
      z: worker.position[2]!,
      radiusM: it.talk_radius_m ?? fallbackRadius,
      promptKey: it.prompt_talk_key ?? fallbackKey,
      panelKind: it.panel_kind === 'sell_fish' || it.panel_kind === 'shop_tackle' ? it.panel_kind : fallbackPanel,
      subTab: it.panel_sub_tab,
    });
  };
  add('tackle', 'tackle_boss', 'tackle', 'harbor.tackle.talk', 3.4, 'shop_tackle');
  add('fish_buyer', 'fish_buyer_boss', 'fish', 'harbor.fish_buyer.talk', 3.6, 'sell_fish');
  return spots;
}
