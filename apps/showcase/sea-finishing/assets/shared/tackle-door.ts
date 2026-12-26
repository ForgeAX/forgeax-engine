import { HarborReference as cfg, GameConfig } from './game-config.ts';
import type { HarborPanelKind } from './fishing-channel.ts';

/**
 * 渔具店（BIG CATCH）可交互店门规格。
 *
 * 几何位置由 `harbor_rebuild.buildings[workshop]` 的尺寸字段推导，交互半径 / 开门角度 /
 * 提示文案键 / 面板类型全部读取同一行配表的 `interaction` 字段（Excel 为唯一配置源）。
 * 几何生成、场景实体与第一人称运行时共用本模块，保证门轴与碰撞完全一致。
 */

export type TackleDoorLeaf = 'a' | 'b';

type WorkshopBuilding = (typeof cfg.buildings)[number] & {
  body_size?: readonly [number, number];
  porch_depth?: number;
  base_height?: number;
  peak_height?: number;
  door_leaf_width_m?: number;
  door_leaf_height_m?: number;
  interaction?: Partial<TackleDoorInteraction>;
};

export type TackleDoorInteraction = {
  readonly radius_m: number;
  readonly talk_radius_m: number;
  readonly open_angle_deg: number;
  readonly swing_seconds: number;
  readonly prompt_door_open_key: string;
  readonly prompt_door_close_key: string;
  readonly prompt_talk_key: string;
  readonly panel_kind: HarborPanelKind;
  readonly panel_sub_tab: string;
};

export type TackleDoorSpec = {
  readonly leafWidthM: number;
  readonly leafHeightM: number;
  readonly baseHeightM: number;
  readonly wallZ: number;
  /** 门扇 a 铰链（位于门口左侧，门扇沿 +X 伸展）。 */
  readonly hingeA: readonly [number, number, number];
  /** 门扇 b 铰链（位于门口右侧，门扇沿 -X 伸展）。 */
  readonly hingeB: readonly [number, number, number];
  /** 门前交互点（门廊上）。 */
  readonly doorCenter: readonly [number, number];
  /** 关门时阻挡门洞的碰撞矩形 [x0, x1, z0, z1]。 */
  readonly blocker: readonly [number, number, number, number];
  /** 室内范围 [x0, x1, z0, z1]。 */
  readonly interior: readonly [number, number, number, number];
  /** 老板站位（用于室内对话交互）。 */
  readonly talkCenter: readonly [number, number];
  readonly interaction: TackleDoorInteraction;
};

/** 与 tackle-shop.ts 外墙厚度保持一致。 */
export const TACKLE_SHOP_WALL_M = 0.18;
export const TACKLE_FLOOR_THICKNESS_M = 0.05;
export const TACKLE_FLOOR_SURFACE_OFFSET_M = 0.035;
export const TACKLE_PORCH_WIDTH_EXTENSION_M = 0.36;

export const TACKLE_DOOR_LEAF_MATERIALS: Record<TackleDoorLeaf, readonly string[]> = {
  a: ['bc_dark', 'bc_glass', 'bc_brass', 'bc_sign_open'],
  b: ['bc_dark', 'bc_glass', 'bc_brass'],
};

export function tackleDoorEntityKey(leaf: TackleDoorLeaf, material: string): string {
  return `tackle_door_${leaf}_${material}`;
}

export function tackleDoorMeshKey(leaf: TackleDoorLeaf, material: string): string {
  return `mesh/tackle_door/${leaf}_${material}`;
}

const DEFAULT_INTERACTION: TackleDoorInteraction = {
  radius_m: 1.6,
  talk_radius_m: 2.6,
  open_angle_deg: 92,
  swing_seconds: 0.55,
  prompt_door_open_key: 'harbor.tackle.door.open',
  prompt_door_close_key: 'harbor.tackle.door.close',
  prompt_talk_key: 'harbor.tackle.talk',
  panel_kind: 'shop_tackle',
  panel_sub_tab: 'rod',
};

export function tackleOwnersBuilding(): WorkshopBuilding {
  const building = cfg.buildings.find((b) => b.merchandise === 'tackle') as WorkshopBuilding | undefined;
  if (!building) throw new Error('harbor_rebuild.buildings is missing the tackle shop entry');
  return building;
}

export function tackleDoorSpec(): TackleDoorSpec {
  const b = tackleOwnersBuilding();
  const [cx, cz] = b.center as [number, number];
  const [width, depth] = b.body_size ?? [5.6, 6.4];
  const baseHeightM = b.base_height ?? 0.28;
  const leafWidthM = b.door_leaf_width_m ?? 0.84;
  const leafHeightM = b.door_leaf_height_m ?? 2.16;
  const groundY = cfg.plaza.height_m;
  const wt = TACKLE_SHOP_WALL_M;
  const wallZ = cz - (depth / 2 + wt / 2);
  const hingeOffset = leafWidthM + 0.02;
  const boss = GameConfig.workers.find((w) => w.outfit === 'tackle_boss');
  const talkCenter: readonly [number, number] = boss
    ? [boss.position[0], boss.position[2]]
    : [cx, cz];
  const interaction: TackleDoorInteraction = { ...DEFAULT_INTERACTION, ...(b.interaction ?? {}) };  return {
    leafWidthM,
    leafHeightM,
    baseHeightM,
    wallZ,
    hingeA: [cx - hingeOffset, groundY, wallZ],
    hingeB: [cx + hingeOffset, groundY, wallZ],
    doorCenter: [cx, wallZ - 0.55],
    blocker: [cx - 0.92, cx + 0.92, wallZ - 0.14, wallZ + 0.14],
    interior: [cx - width / 2 + 0.05, cx + width / 2 - 0.05, wallZ + 0.12, cz + depth / 2 - wt],
    talkCenter,
    interaction,
  };
}
