import { GameConfig, HarborReference as cfg } from './game-config.ts';
import { groundHeightGame } from './island-layout.ts';
import { tackleOwnersBuilding, TACKLE_FLOOR_SURFACE_OFFSET_M, TACKLE_PORCH_WIDTH_EXTENSION_M } from './tackle-door.ts';

export const inRect=(x:number,z:number,r:readonly number[],margin=0)=>x>=r[0]!+margin&&x<=r[1]!-margin&&z>=r[2]!+margin&&z<=r[3]!-margin;
export function terrainNoise(x:number,z:number):number {
  const hash=(a:number,b:number)=>{let n=Math.imul(a,374761393)^Math.imul(b,668265263)^cfg.seed;n=Math.imul(n^n>>>13,1274126177);return ((n^n>>>16)>>>0)/4294967295;};
  const ix=Math.floor(x),iz=Math.floor(z),fx=x-ix,fz=z-iz,u=fx*fx*(3-2*fx),v=fz*fz*(3-2*fz);
  return (hash(ix,iz)*(1-u)+hash(ix+1,iz)*u)*(1-v)+(hash(ix,iz+1)*(1-u)+hash(ix+1,iz+1)*u)*v;
}

/** 海岛地形高度（移植自 3d.html getTerrainHeight，游戏坐标已绕 Y 旋转 180°）。 */
export function groundHeight(x: number, z: number): number {
  return groundHeightGame(x, z);
}
export function onSeawall(x:number,z:number,margin=0):boolean {
  return cfg.seawall.segments.some(s=>{
    const dx=s[2]!-s[0]!,dz=s[3]!-s[1]!;
    const t=Math.max(0,Math.min(1,((x-s[0]!)*dx+(z-s[1]!)*dz)/(dx*dx+dz*dz)));
    return Math.hypot(x-s[0]!-t*dx,z-s[1]!-t*dz)<cfg.seawall.width_m/2+cfg.seawall.cap_overhang_m+margin;
  });
}
/** 运行时动态阻挡矩形（如关闭的店门），由第一人称运行时按开关门状态更新。 */
let doorBlockers: number[][] = [];
export function setDoorBlockers(rects: readonly (readonly number[])[]): void {
  doorBlockers = rects.map(r => [...r]);
}
export function walkable(x:number,z:number):boolean {
  const radius=cfg.walk.radius_m;
  // The main pier's walkable corridor crosses the low front coping. Its
  // configured edges already include the player's radius from the deck edge.
  // Rounded seawall endpoints must not narrow the entrance a second time.
  const mainPier=cfg.walk.rectangles[1]!;
  if(!inRect(x,z,mainPier)&&onSeawall(x,z,radius))return false;
  const terrainMin=cfg.walk.terrain_min_height_m;
  const onDeck=cfg.walk.rectangles.some(r=>inRect(x,z,r));
  // 海岛陆地（后山草甸/山坡/沙滩）：地形高度高于配置阈值即可步行；港池与海面低于阈值被挡。
  if (!onDeck && !(typeof terrainMin === 'number' && groundHeight(x,z) >= terrainMin)) return false;
  if(cfg.walk.obstacles.some(r=>inRect(x,z,r,-radius)))return false;
  if(doorBlockers.some(r=>inRect(x,z,r,-radius)))return false;
  if(cfg.palms.some(p=>Math.hypot(x-p[0]!,z-p[1]!)<cfg.furniture.planter_size_m/2+radius))return false;
  if(cfg.tables.some(p=>Math.hypot(x-Number(p[0]),z-Number(p[1]))<cfg.furniture.table_radius_m+radius))return false;
  return true;
}
/** 第一人称站立面高度：码头/广场平台取平台面高，岛上地形取实时地面高度。 */
export function standBaseY(x:number,z:number,deckY:number):number {
  return cfg.walk.rectangles.some(r=>inRect(x,z,r))?deckY:groundHeight(x,z);
}

const tackleShop = tackleOwnersBuilding();

/** Visible surface for ground decals, including the planks above the walking collision plane. */
export function harborNavigationSurfaceY(x: number, z: number): number {
  const { pier, island } = GameConfig.harborLayout;
  const pierEnd = pier.root_z - pier.main_length_m;
  const pierX = Math.abs(x - island.center[0]!);
  if (z >= pierEnd && z <= pier.root_z && (pierX <= pier.main_width_m / 2 ||
      (z <= pierEnd + pier.cross_width_m && pierX <= pier.cross_length_m / 2))) {
    return pier.deck_y + pier.deck_surface_offset_m;
  }

  const [width, depth] = tackleShop.body_size ?? [5.6, 6.4];
  const [cx, cz] = tackleShop.center as [number, number];
  const floorY = cfg.plaza.height_m + (tackleShop.base_height ?? 0.28);
  const porchDepth = tackleShop.porch_depth ?? 1.72;
  const front = cz - depth / 2;
  if (Math.abs(x - cx) <= width / 2 && Math.abs(z - cz) <= depth / 2) {
    return floorY + TACKLE_FLOOR_SURFACE_OFFSET_M;
  }
  if (Math.abs(x - cx) <= (width + TACKLE_PORCH_WIDTH_EXTENSION_M) / 2 && z >= front - porchDepth && z <= front) {
    return floorY;
  }
  return Math.max(standBaseY(x, z, cfg.plaza.height_m), groundHeight(x, z));
}
export function moveOnHarbor(x:number,z:number,dx:number,dz:number):[number,number] {
  const steps=Math.max(1,Math.ceil(Math.hypot(dx,dz)/cfg.walk.step_m));
  const stepX = dx / steps, stepZ = dz / steps;
  for (let i = 0; i < steps; i++) {
    if (stepX !== 0 && walkable(x + stepX, z)) x += stepX;
    if (stepZ !== 0 && walkable(x, z + stepZ)) z += stepZ;
  }
  return [x,z];
}
export const dryLand=(x:number,z:number)=>groundHeight(x,z)>=0||onSeawall(x,z)||cfg.walk.rectangles.some(r=>inRect(x,z,r));
export function castPathClear(x:number,z:number,dx:number,dz:number,distance:number):boolean {
  return !dryLand(x+dx*distance,z+dz*distance);
}
