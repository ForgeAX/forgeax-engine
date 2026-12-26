import { GameConfig } from '../shared/game-config.ts';

const theme = GameConfig.uiTheme;
const kebab = (key: string) => key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
const paletteVariables = (palette: Record<string, string>) => Object.entries(palette)
  .map(([key, value]) => `--sea-${kebab(key)}: ${value};`).join(' ');
const note = theme.note;

/** Shared nautical palette, typography and surface tokens for every presentation panel. */
export const SEA_THEME_STYLE = `
  .sea-theme {
    ${paletteVariables(theme.palette)}
    --sea-font: ${theme.fonts.body};
    --sea-display: ${theme.fonts.display};
    --sea-numbers: ${theme.fonts.numbers};
    --sea-radius-small: ${theme.radii.small};
    --sea-radius-panel: ${theme.radii.panel};
    --sea-radius-large: ${theme.radii.large};
    --sea-panel-shadow: 0 3px 12px var(--sea-shadow);
    --sea-paper-rule: ${note.rule};
    --sea-paper-spacing: ${note.ruleSpacingPx}px;
    --sea-paper-rule-thickness: ${note.ruleThicknessPx}px;
    --sea-paper-binding: ${note.binding};
    --sea-book-backing: ${note.bookBacking};
    --sea-book-shadow: ${note.bookShadowX}px ${note.bookShadowY}px 0 ${note.bookShadow};
    --sea-paper-veil: ${note.veil};
    --sea-note-shadow: ${note.shadowX}px ${note.shadowY}px 0 var(--sea-shadow);
    --sea-spine-width: ${note.spineWidthPx}px;
    --sea-note-fold: ${note.foldSizePx}px;
    --sea-note-tilt: ${note.noteTiltDeg}deg;
    --sea-chart-tilt: ${note.chartTiltDeg}deg;
    --sea-fight-rhythm-y: ${theme.layout.fightRhythmCenterYPercent}%;
    --sea-fight-rhythm-width: ${theme.layout.fightRhythmMaxWidthPx}px;
    --sea-fight-judgement-offset: ${theme.layout.fightJudgementOffsetPx}px;
    --sea-return-height: ${theme.layout.returnButtonHeightPx}px;
    --sea-return-font: ${theme.layout.returnButtonFontPx}px;
    font-family: var(--sea-font);
    color: var(--sea-text);
    accent-color: var(--sea-gold);
  }
  .sea-theme .sea-paper {
    ${paletteVariables(theme.paperPalette)}
    --sea-paper-surface: repeating-linear-gradient(0deg, transparent 0 calc(var(--sea-paper-spacing) - var(--sea-paper-rule-thickness)), var(--sea-paper-rule) calc(var(--sea-paper-spacing) - var(--sea-paper-rule-thickness)) var(--sea-paper-spacing)), var(--sea-panel-solid);
    color: var(--sea-text);
    background: var(--sea-paper-surface);
    accent-color: var(--sea-gold);
    color-scheme: light;
  }
  .sea-theme .sea-note { box-shadow: var(--sea-note-shadow); }
  .sea-theme .sea-ui-icon { width: 19px; height: 19px; flex: 0 0 auto; display: block; }
  .sea-theme button:focus-visible, .sea-theme summary:focus-visible,
  .sea-theme select:focus-visible, .sea-theme input:focus-visible {
    outline: 2px solid var(--sea-gold); outline-offset: 2px;
  }
  .sea-theme button { transition: background .15s ease, border-color .15s ease, color .15s ease; }
  .sea-theme button:disabled { cursor: default; }
  .sea-theme ::selection { background: var(--sea-gold-soft); color: var(--sea-white); }
`;
