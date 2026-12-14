// Presentation: one generated tile atlas, the level as a Tilemap, each actor drawn by a
// one-tile Tilemap child entity, and an orthographic camera on the player.
// Nothing here decides a rule; delete or replace it freely.
import { defineSystem, type EntityHandle, Time, Update } from '@forgeax/engine/ecs';
import type { Plugin } from '@forgeax/engine/plugin';
import { Camera, CAMERA_PROJECTION_ORTHOGRAPHIC } from '@forgeax/engine/render';
import { Tilemap } from '@forgeax/engine/render/authoring';
import { ChildOf, Transform } from '@forgeax/engine/scene';
import { Actor, ActorKind, GameStateResource } from './rules.ts';

/** Each tile is drawn on a 16 x 16 grid; every grid cell is 4 x 4 texels so edges stay crisp. */
const GRID = 16;
const TEXELS_PER_CELL = 4;
const TILE_PIXELS = GRID * TEXELS_PER_CELL;
const ATLAS_COLUMNS = 4;
const ATLAS_ROWS = 3;
/** Tile ids in the atlas, in reading order. Zero is "no tile". */
export const Tile = Object.freeze({
  ground: 1,
  platform: 2,
  coin: 3,
  goal: 4,
  playerIdle: 5,
  playerRunA: 6,
  playerRunB: 7,
  playerJump: 8,
  dirt: 9,
} as const);

type Rgba = readonly [number, number, number, number];
const SKY: Rgba = [118, 184, 232, 255];

/** Paint the atlas in code so the starter ships no binary art; replace it with a real atlas. */
function paintAtlas(): Uint8Array {
  const width = ATLAS_COLUMNS * TILE_PIXELS;
  const data = new Uint8Array(width * ATLAS_ROWS * TILE_PIXELS * 4);
  const rect = (tile: number, x: number, y: number, w: number, h: number, color: Rgba) => {
    const originX = ((tile - 1) % ATLAS_COLUMNS) * TILE_PIXELS;
    const originY = Math.floor((tile - 1) / ATLAS_COLUMNS) * TILE_PIXELS;
    const k = TEXELS_PER_CELL;
    for (let row = y * k; row < (y + h) * k; row++)
      for (let column = x * k; column < (x + w) * k; column++)
        data.set(color, ((originY + row) * width + originX + column) * 4);
  };
  rect(Tile.ground, 0, 0, 16, 16, [121, 85, 58, 255]);
  rect(Tile.ground, 0, 0, 16, 4, [86, 168, 74, 255]);
  rect(Tile.ground, 3, 8, 3, 2, [98, 68, 46, 255]);
  rect(Tile.ground, 10, 11, 3, 2, [98, 68, 46, 255]);
  rect(Tile.dirt, 0, 0, 16, 16, [121, 85, 58, 255]);
  rect(Tile.dirt, 3, 4, 3, 2, [98, 68, 46, 255]);
  rect(Tile.dirt, 10, 11, 3, 2, [98, 68, 46, 255]);
  rect(Tile.platform, 0, 0, 16, 8, [176, 132, 80, 255]);
  rect(Tile.platform, 0, 0, 16, 2, [214, 172, 110, 255]);
  rect(Tile.coin, 5, 3, 6, 10, [247, 201, 62, 255]);
  rect(Tile.coin, 3, 5, 10, 6, [247, 201, 62, 255]);
  rect(Tile.coin, 6, 5, 2, 6, [255, 238, 160, 255]);
  rect(Tile.goal, 3, 1, 2, 15, [240, 240, 240, 255]);
  rect(Tile.goal, 5, 1, 9, 6, [226, 68, 68, 255]);
  const player = (tile: number, leftLeg: number, rightLeg: number, lift: number) => {
    rect(tile, 4, 1 - lift + 1, 8, 6, [250, 214, 170, 255]);
    rect(tile, 9, 3 - lift + 1, 2, 2, [40, 40, 60, 255]);
    rect(tile, 3, 7 - lift + 1, 10, 6, [58, 108, 214, 255]);
    rect(tile, 4, 13 - lift + 1, 3, leftLeg, [40, 40, 60, 255]);
    rect(tile, 9, 13 - lift + 1, 3, rightLeg, [40, 40, 60, 255]);
  };
  player(Tile.playerIdle, 2, 2, 0);
  player(Tile.playerRunA, 2, 1, 0);
  player(Tile.playerRunB, 1, 2, 0);
  player(Tile.playerJump, 1, 1, 1);
  return data;
}

const actorTile: Readonly<Record<number, number>> = {
  [ActorKind.coin]: Tile.coin,
  [ActorKind.goal]: Tile.goal,
  [ActorKind.player]: Tile.playerIdle,
};

export const viewPlugin: Plugin = {
  name: 'game-2d/view',
  inject: ['world', 'assets'],
  apply(ctx) {
    const world = ctx.world;
    const assets = ctx.assets;
    if (!assets) throw new Error('game-2d/view requires the asset service');
    ctx.effect(function* () {
      const state = world.getResource(GameStateResource);
      const level = state.level;
      const atlas = assets
        .create({
          kind: 'texture',
          shape: {
            viewDimension: '2d',
            extent: { width: ATLAS_COLUMNS * TILE_PIXELS, height: ATLAS_ROWS * TILE_PIXELS },
          },
          format: 'rgba8unorm-srgb',
          colorSpace: 'srgb',
          mips: { kind: 'none' },
          data: paintAtlas(),
        })
        .unwrap();
      yield () => assets.release(atlas).unwrap();
      const regions = Array.from({ length: ATLAS_COLUMNS * ATLAS_ROWS }, (_, index) => ({
        x: (index % ATLAS_COLUMNS) * TILE_PIXELS,
        y: Math.floor(index / ATLAS_COLUMNS) * TILE_PIXELS,
        width: TILE_PIXELS,
        height: TILE_PIXELS,
      }));
      const tileset = assets
        .create({
          kind: 'tileset',
          atlases: [atlas],
          tileWidth: TILE_PIXELS,
          tileHeight: TILE_PIXELS,
          columns: ATLAS_COLUMNS,
          rows: ATLAS_ROWS,
          regions,
          tiles: regions.map((_, regionIndex) => ({ regionIndex })),
        })
        .unwrap();
      yield () => assets.release(tileset).unwrap();

      const map = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0] } },
          {
            component: Tilemap,
            data: {
              cols: level.columns,
              rows: level.rows,
              tileSize: [1, 1],
              tileset,
              // A Tilemap's row 0 is its bottom row; the level text starts at the top.
              tiles: Uint32Array.from({ length: level.cells.length }, (_, index) => {
                const row = level.rows - 1 - Math.floor(index / level.columns);
                const at = row * level.columns + (index % level.columns);
                if (level.cells[at] === '=') return Tile.platform;
                if (level.cells[at] !== '#') return 0;
                // Grass grows only where nothing solid is above.
                return level.cells[at - level.columns] === '#' ? Tile.dirt : Tile.ground;
              }),
            },
          },
        )
        .unwrap();
      yield () => world.despawn(map).unwrap();

      const viewHeight = 9;
      const camera = world
        .spawn(
          { component: Transform, data: { pos: [level.start.x, viewHeight / 2, 10] } },
          {
            component: Camera,
            data: {
              projection: CAMERA_PROJECTION_ORTHOGRAPHIC,
              left: -8,
              right: 8,
              bottom: -viewHeight / 2,
              top: viewHeight / 2,
              near: 0.1,
              far: 100,
              clearColor: [SKY[0] / 255, SKY[1] / 255, SKY[2] / 255, 1],
            },
          },
        )
        .unwrap();
      yield () => world.despawn(camera).unwrap();

      // Actors come and go with each run. Each gets one child entity that draws it; the
      // child leaves with its actor, because despawning a parent despawns its children.
      const actors = world.query({ read: [Actor] }).unwrap();
      const visuals = new Map<EntityHandle, EntityHandle>();
      const undressed: EntityHandle[] = [];
      const frame = new Uint32Array(1);
      let run = state.run;
      const draw = defineSystem({
        name: 'game-2d/view',
        queries: [],
        fn: () => {
          if (run !== state.run) {
            run = state.run;
            visuals.clear();
          }
          undressed.length = 0;
          for (const row of actors) if (!visuals.has(row.entity)) undressed.push(row.entity);
          for (const actor of undressed) {
            const kind = world.get(actor, Actor).unwrap().kind;
            const visual = world
              .spawn(
                // A Tilemap grows right and up from its entity, so centre the tile on the actor.
                { component: Transform, data: { pos: [-0.5, -0.5, 0] } },
                { component: ChildOf, data: { parent: actor } },
                {
                  component: Tilemap,
                  data: {
                    cols: 1,
                    rows: 1,
                    tileSize: [1, 1],
                    tileset,
                    tiles: Uint32Array.of(actorTile[kind] ?? 0),
                    layerOrder: 1,
                  },
                },
              )
              .unwrap();
            visuals.set(actor, visual);
          }
          const player = visuals.get(state.player);
          if (player === undefined) return;
          // Two run frames alternate eight times a second.
          const running = Math.floor(world.getResource(Time).elapsed * 8) % 2 === 0;
          frame[0] = !state.grounded
            ? Tile.playerJump
            : state.speedX === 0
              ? Tile.playerIdle
              : running
                ? Tile.playerRunA
                : Tile.playerRunB;
          if ((world.get(player, Tilemap).unwrap().tiles as Uint32Array)[0] !== frame[0])
            world.set(player, Tilemap, { tiles: frame }).unwrap();
          // The camera follows the player sideways and stays inside the level.
          const playerX = world.get(state.player, Transform).unwrap().pos[0] ?? 0;
          const x = Math.min(Math.max(playerX, 8), level.columns - 8);
          world.set(camera, Transform, { pos: [x, viewHeight / 2, 10] }).unwrap();
        },
      });
      world.addSystem(Update, draw).unwrap();
      yield () => world.removeSystem(Update, draw);
    }, 'game-2d/view');
  },
};
