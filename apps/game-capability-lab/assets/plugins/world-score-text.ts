import type { AssetHandle } from '@forgeax/engine-types';
import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { defineSystem, Time, Update, type World } from '@forgeax/engine-ecs';
import { AssetGuid } from '@forgeax/engine-pack/guid';
import { MeshFilter } from '@forgeax/engine-render';
import { GlyphText } from '@forgeax/engine-render/authoring';
import { Transform } from '@forgeax/engine-scene';

/** The legacy baked font remains the default compatibility/reference source. */
export const GAME_DEFAULT_FONT_GUID = '0172daac-227f-5a3b-b6ae-313f9fd52081';
/** The same licensed TTF through the build-time font importer/plugin. */
export const GAME_DEFAULT_TTF_FONT_GUID = '57db8d79-bb62-4b2a-8400-67c9601870cd';
const WORLD_SCORE_FONT_SIZE = 0.024;
const WORLD_SCORE_TTF_FONT_SIZE = 0.030;
const WORLD_SCORE_LEGACY_COLOR = [1, 0.8, 0.2, 1] as const;
const WORLD_SCORE_TTF_COLOR = [0.42, 0.92, 1, 1] as const;
const WORLD_SCORE_LIFETIME = 0.9;
const WORLD_SCORE_RISE = 0.7;

export type WorldScoreFontSource = 'baked-pack' | 'ttf-plugin';

export interface WorldScoreTextSnapshot {
  readonly available: boolean;
  readonly baked: boolean;
  readonly active: boolean;
  readonly text: string;
  readonly age: number;
  readonly position: readonly [number, number, number];
  readonly fontSource: WorldScoreFontSource;
  readonly fontGuid: string | null;
  readonly fontSize: number;
  readonly color: readonly [number, number, number, number];
  readonly toggles: number;
}

export interface WorldScoreTextHandle {
  readonly show: (text: string, position: readonly [number, number, number]) => void;
  readonly toggleFontSource: () => WorldScoreFontSource;
  readonly reset: () => void;
  readonly snapshot: () => WorldScoreTextSnapshot;
  readonly dispose: () => void;
}

/** The authored score label makes the imported font legible in the same hit event. */
export function worldScoreFontPresentation(source: WorldScoreFontSource): {
  readonly fontSize: number;
  readonly color: readonly [number, number, number, number];
} {
  return source === 'ttf-plugin'
    ? { fontSize: WORLD_SCORE_TTF_FONT_SIZE, color: WORLD_SCORE_TTF_COLOR }
    : { fontSize: WORLD_SCORE_FONT_SIZE, color: WORLD_SCORE_LEGACY_COLOR };
}

/**
 * Build one reusable world-space score label from the public FontAsset ->
 * GlyphText path. The label is deliberately pooled: hit feedback updates one
 * authoring entity using direct World Time delta accumulation (D17).
 */
export async function createWorldScoreText(
  world: World,
  assets: AssetRegistry | undefined,
): Promise<WorldScoreTextHandle | undefined> {
  if (assets === undefined) return undefined;

  const fontEntries: readonly [WorldScoreFontSource, string][] = [
    ['baked-pack', GAME_DEFAULT_FONT_GUID],
    ['ttf-plugin', GAME_DEFAULT_TTF_FONT_GUID],
  ];
  const loadedFonts: Array<{
    readonly source: WorldScoreFontSource;
    readonly guid: string;
    readonly handle: AssetHandle<'font'>;
  }> = [];
  for (const [source, guidText] of fontEntries) {
    const fontGuid = AssetGuid.parse(guidText);
    if (!fontGuid.ok) continue;
    const loaded = await assets.load(fontGuid.value, 'font');
    if (!loaded.ok) {
      console.warn(`[game] ${source} world score font unavailable (${loaded.error.code}): ${loaded.error.hint}`);
      continue;
    }
    loadedFonts.push({ source, guid: guidText, handle: loaded.value });
  }
  if (loadedFonts.length === 0) return undefined;

  const defaultFont = loadedFonts.find((font) => font.source === 'baked-pack') ?? loadedFonts[0]!;
  let activeFont = defaultFont;
  let presentation = worldScoreFontPresentation(activeFont.source);
  let toggles = 0;
  const parked = [0, -100, 0] as const;
  const entity = world.spawn(
    { component: Transform, data: { pos: parked, quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
    // A non-empty seed gives the renderer a resident mesh before the first hit;
    // the label is parked off-world until `show` supplies the real score.
    { component: GlyphText, data: { fontHandle: activeFont.handle, text: '+0', fontSize: presentation.fontSize, color: presentation.color } },
  ).unwrap();

  let text = '';
  let elapsed = WORLD_SCORE_LIFETIME;
  let startX: number = parked[0];
  let startY: number = parked[1];
  let startZ: number = parked[2];
  let disposed = false;

  const isActive = (): boolean => text.length > 0 && elapsed < WORLD_SCORE_LIFETIME;

  const stepSystem = defineSystem({
    name: 'game-world-score-text-step',
    queries: [],
    fn: () => {
      if (disposed || !isActive()) return;
      const dt = world.getResource(Time).delta;
      elapsed = Math.min(WORLD_SCORE_LIFETIME, elapsed + dt);
      const t = WORLD_SCORE_LIFETIME > 0 ? elapsed / WORLD_SCORE_LIFETIME : 1;
      const easeOut = 1 - (1 - t) ** 3;
      const alpha = Math.max(0, 1 - t ** 3);
      world.set(entity, Transform, {
        pos: [startX, startY + WORLD_SCORE_LIFETIME * WORLD_SCORE_RISE * easeOut, startZ],
      });
      world.set(entity, GlyphText, {
        color: [presentation.color[0], presentation.color[1], presentation.color[2], alpha],
      });
    },
  });
  world.addSystem(Update, stepSystem).unwrap();

  const present = (): void => {
    const t = isActive() ? elapsed / WORLD_SCORE_LIFETIME : 0;
    const alpha = isActive() ? Math.max(0, 1 - t ** 3) : 1;
    world.set(entity, GlyphText, {
      fontHandle: activeFont.handle,
      fontSize: presentation.fontSize,
      color: [presentation.color[0], presentation.color[1], presentation.color[2], alpha],
    });
  };
  const clear = (): void => {
    text = '';
    elapsed = WORLD_SCORE_LIFETIME;
    startX = parked[0];
    startY = parked[1];
    startZ = parked[2];
    world.set(entity, GlyphText, { text: '+0', color: presentation.color });
    world.set(entity, Transform, { pos: parked });
  };
  const reset = (): void => {
    activeFont = defaultFont;
    toggles = 0;
    presentation = worldScoreFontPresentation(activeFont.source);
    present();
    clear();
  };

  return {
    show: (nextText, position) => {
      if (disposed || nextText.length === 0) return;
      text = nextText;
      elapsed = 0;
      startX = position[0] ?? 0;
      startY = position[1] ?? 0;
      startZ = position[2] ?? 0;
      world.set(entity, GlyphText, { text: nextText, color: presentation.color });
      world.set(entity, Transform, { pos: [startX, startY, startZ] });
    },
    toggleFontSource: () => {
      if (loadedFonts.length < 2 || disposed) return activeFont.source;
      const nextIndex = (loadedFonts.indexOf(activeFont) + 1) % loadedFonts.length;
      activeFont = loadedFonts[nextIndex]!;
      toggles += 1;
      presentation = worldScoreFontPresentation(activeFont.source);
      present();
      return activeFont.source;
    },
    reset,
    snapshot: () => {
      const transform = world.get(entity, Transform);
      const glyphText = world.get(entity, GlyphText);
      const shown = isActive();
      return {
        available: !disposed,
        baked: world.get(entity, MeshFilter).ok,
        active: shown,
        text: shown ? text : '',
        age: shown ? elapsed : 0,
        position: transform.ok
          ? [transform.value.pos[0] ?? 0, transform.value.pos[1] ?? 0, transform.value.pos[2] ?? 0]
          : [0, 0, 0],
        fontSource: activeFont.source,
        fontGuid: activeFont.guid,
        fontSize: glyphText.ok ? glyphText.value.fontSize : presentation.fontSize,
        // The authored colour; the live alpha is the fade.
        color: presentation.color,
        toggles,
      };
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      world.removeSystem(Update, stepSystem);
      world.despawn(entity);
      for (const font of loadedFonts) assets.release(font.handle);
    },
  };
}
