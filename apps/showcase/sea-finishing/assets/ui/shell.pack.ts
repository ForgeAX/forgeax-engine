import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';

import { LOCALES, locale, onLocaleChange, setLocale, t } from '../shared/i18n.ts';
import {
  boatTierRows,
  fishSpeciesRows,
  openingShotRows,
  fishingContractRows,
  fishingSpotRows,
  GameConfig,
  harborHotspotRows,
  shopCatalogRows,
  type GameMode,
} from '../shared/game-config.ts';
import { playerProfile } from '../shared/player-profile.ts';
import type { SeaMessage } from '../shared/fishing-channel.ts';
import { tutorialStore } from '../shared/tutorial-store.ts';
import { canStartOpening } from '../shared/opening-cinematic.ts';
import { voyageGoal } from '../shared/voyage-goal.ts';
import { currentSkyPhaseId, setSkyPhase, skyPhaseIds, syncSkyPhase } from '../shared/sky-look.ts';
import { currentWeatherId, setWeather, syncWeather, weatherIds, weatherWaveScale } from '../shared/weather.ts';
import { formatClock, type EnvironmentSnapshot } from '../shared/environment-cycle.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { createFishingHud, type HarborNavigateHandler } from './fishing-hud.ts';
import { mountMovementCapture } from './movement-capture.ts';
import { mountEnvironmentDebug } from './environment-debug.ts';
import { SEA_THEME_STYLE } from './sea-theme.ts';
import { seaIcon, type SeaIcon } from './sea-icons.ts';
import { createSeaChart } from './sea-chart.ts';

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    seaGameMode: { readonly mode: GameMode; setMode: (mode: GameMode) => void };
    seaSkyPhase: { readonly current: string };
  }
}

type Hotspot = {
  readonly id: string;
  readonly npc_id: string;
  readonly name_key: string;
  readonly blurb_key: string;
  readonly panel_kind: string;
};

const SUB_TABS = ['rod', 'line', 'bait', 'bundle'] as const;
const H2_TABS = ['contracts', 'manual', 'album'] as const;

const STYLE = `
  .sea-ui { font: 14px/1.5 var(--sea-font); color: var(--sea-text); -webkit-font-smoothing: antialiased; }
  .sea-hud { position: fixed; inset: 0; pointer-events: none; z-index: 2; }
  .sea-hud .top-left { position: absolute; top: 24px; left: 24px; display: flex; align-items: flex-start; flex-direction: column;
    max-width: min(430px, 45vw); gap: 4px; padding: 12px 21px 12px 15px; box-sizing: border-box;
    border-left: 4px solid var(--sea-paper-binding); background: var(--sea-panel-solid);
    clip-path: polygon(0 0, 100% 0, 100% calc(100% - var(--sea-note-fold)), calc(100% - var(--sea-note-fold)) 100%, 0 100%); }
  .sea-hud .badge { color: var(--sea-ink); font: 700 clamp(23px, 2.05vw, 29px)/1.24 var(--sea-display); letter-spacing: .025em; }
  .sea-hud button { pointer-events: auto; cursor: pointer; }
  .sea-hud .stat { display: inline-flex; gap: 5px; align-items: center; padding: 2px 0; color: var(--sea-muted);
    font: 12px/1.4 var(--sea-font); background: transparent; border: 0; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .sea-hud .stat .sea-ui-icon { width: 15px; height: 15px; opacity: .83; }
  .sea-hud .stat:hover { color: var(--sea-gold-bright); }
  .sea-hud .stat b { color: var(--sea-ink); font: 700 19px/1 var(--sea-numbers); }
  .sea-hud .resource-ledger { position: fixed; bottom: 56px; left: 24px; display: flex; align-items: center; gap: 14px;
    padding: 10px 14px; border-bottom: 3px double var(--sea-paper-binding); }
  .sea-hud .resource-ledger .stat + .stat { padding-left: 12px; border-left: 1px solid var(--sea-line); }
  .sea-hud:has(.sea-env-bars[open]) .resource-ledger { bottom: 193px; }
  .sea-hud .nav { position: absolute; top: 24px; right: 24px; display: flex; align-items: center; justify-content: flex-end; gap: 3px;
    max-width: 53vw; padding: 7px 9px; background: var(--sea-panel-solid); border-bottom: 2px solid var(--sea-paper-binding); }
  .sea-hud .nav button { display: inline-flex; flex-direction: row; align-items: center; justify-content: center; gap: 4px;
    min-height: 38px; padding: 7px 9px; border: 0; font: 13px/1.25 var(--sea-font); color: var(--sea-ink);
    background: transparent; white-space: nowrap; }
  .sea-hud .nav .sea-ui-icon { width: 15px; height: 15px; }
  .sea-hud .nav button:hover { background: var(--sea-gold-soft); color: var(--sea-gold-bright); }
  .sea-hud .nav button.accent { padding: 7px 13px; margin-left: 5px; color: var(--sea-gold-ink); background: var(--sea-gold);
    font-weight: 700; transform: rotate(var(--sea-note-tilt)); }
  .sea-hud .nav button.accent:hover { background: var(--sea-gold-bright); }
  .sea-hud .nav button[hidden] { display: none; }
  .sea-hud .nav-tools { display: flex; align-items: center; gap: inherit; flex-wrap: wrap; }
  .sea-hud .nav-tools[hidden] { display: none; }
  .sea-hud .nav[data-offshore] { padding: 0; border: 0; background: transparent; box-shadow: none; gap: 8px; }
  .sea-hud .nav[data-offshore] .nav-tools { position: absolute; top: 100%; right: 0; margin-top: 8px;
    padding: 7px; background: var(--sea-panel-solid); box-shadow: var(--sea-note-shadow);
    flex-direction: column; align-items: stretch; pointer-events: auto; z-index: 5; }
  .sea-hud .nav[data-offshore] .nav-tools button { justify-content: flex-start; }
  .sea-hud .nav .nav-more { background: var(--sea-panel-solid); box-shadow: var(--sea-note-shadow); }
  .sea-hud .nav[data-offshore] .return-pier { min-height: var(--sea-return-height); padding: 8px 16px;
    font-size: var(--sea-return-font); gap: 9px; margin: 0; box-shadow: var(--sea-note-shadow); }
  .sea-hud .return-pier kbd { font: 600 .8em/1.2 var(--sea-numbers); padding: 2px 5px;
    border: 1px solid currentColor; border-radius: var(--sea-radius-small); }
  .sea-hud .nav .return-pier:disabled { color: var(--sea-ink); background: var(--sea-panel-solid); cursor: default; }
  [data-ui-modal="depart"] .sea-hud,
  [data-ui-modal="depart"] .sea-keys,
  [data-ui-modal="depart"] .sea-env-bars,
  [data-ui-modal="depart"] [data-catch-toast],
  [data-ui-modal="depart"] .sea-task-done { display: none !important; }

  .sea-harbor { display: none; position: fixed; inset: 0; pointer-events: auto; z-index: 10;
    flex-direction: column; align-items: center; justify-content: flex-start; padding: 25px 30px 41px; overflow-y: auto;
    background: var(--sea-book-backing); }
  .sea-harbor-sheet { width: min(1220px, 95vw); min-height: calc(100vh - 66px); flex: 0 0 auto; box-sizing: border-box; display: grid;
    grid-template-columns: minmax(175px, 218px) minmax(0, 1fr); align-items: start; gap: 18px;
    border-left: var(--sea-spine-width) double var(--sea-paper-binding); padding: 25px 24px 30px 22px; box-shadow: var(--sea-book-shadow); }
  .sea-harbor-top { display: flex; justify-content: flex-end; align-items: center; gap: 12px; flex-wrap: wrap;
    margin: 0 0 11px; padding: 0 0 8px; border-bottom: 1px solid var(--sea-line); }
  .sea-harbor-title-wrap { display: flex; flex-direction: column; gap: 8px; padding: 4px 12px 12px; }
  .sea-harbor h1 { margin: 0; color: var(--sea-ink); font: 700 clamp(27px, 3vw, 40px)/1.15 var(--sea-display); letter-spacing: .05em; }
  .sea-harbor .sub { color: var(--sea-muted); font-size: 12px; line-height: 1.65; }
  .sea-harbor-actions { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  .sea-close-btn { padding: 7px 9px; cursor: pointer; font: 600 12px/1.4 var(--sea-font); color: var(--sea-muted);
    border: 0; border-bottom: 1px solid var(--sea-border); background: transparent; }
  .sea-close-btn:hover { border-color: var(--sea-gold); color: var(--sea-gold-bright); }
  .sea-harbor-rail { position: sticky; top: 0; min-width: 0; }
  .sea-hotspots { display: flex; flex-direction: column; gap: 1px; padding: 15px 0 22px; }
  .sea-hotspots button { display: flex; align-items: center; gap: 13px; padding: 11px 15px 11px 12px; text-align: left; cursor: pointer;
    font: 700 20px/1.35 var(--sea-display); color: var(--sea-ink); border: 0; background: transparent; }
  .sea-hotspots button:hover { color: var(--sea-gold-bright); background: var(--sea-gold-soft); }
  .sea-hotspots button[aria-pressed="true"] { color: var(--sea-gold-bright); font-weight: 700; }
  .sea-hotspots .name { font: inherit; }
  .sea-hotspots button[aria-pressed="true"] .name { text-decoration: underline; text-underline-offset: 6px; text-decoration-color: var(--sea-gold-line); }
  .sea-hotspots button[aria-pressed="true"]::after { content: ''; width: 5px; height: 5px; margin-left: auto;
    border-right: 1px solid var(--sea-gold); border-top: 1px solid var(--sea-gold); transform: rotate(45deg); }
  .sea-harbor-content { min-width: 0; box-sizing: border-box; padding: 0 0 12px 23px; border-left: 1px solid var(--sea-paper-binding); }
  .sea-panel { padding: 0 0 9px; margin-bottom: 14px; border-bottom: 1px dashed var(--sea-border); }
  .sea-panel h2 { margin: 0 0 6px; font: 700 clamp(26px, 2.5vw, 34px)/1.2 var(--sea-display); color: var(--sea-ink); letter-spacing: .036em; }
  .sea-panel p { margin: 0; font-size: 13px; line-height: 1.6; color: var(--sea-muted); }
  .sea-panel .npc { margin-top: 4px; color: var(--sea-muted); font-size: 12px; }
  .sea-body { min-width: 0; font-size: 13px; }
  .sea-body > h3, .sea-section-title { display: flex; align-items: center; gap: 11px; margin: 0 0 12px;
    font: 700 22px/1.3 var(--sea-display); color: var(--sea-ink); }
  .sea-section-title::after { content: ''; height: 1px; flex: 1; background: var(--sea-line); }


  .sea-tabs { display: flex; gap: 18px; margin-bottom: 16px; border-bottom: 1px solid var(--sea-line); flex-wrap: wrap; }
  .sea-tabs button { padding: 9px 1px; cursor: pointer; font: 13px/1.4 var(--sea-font); color: var(--sea-muted);
    border: 0; border-bottom: 2px solid transparent; background: transparent; }
  .sea-tabs button[aria-pressed="true"] { border-bottom-color: var(--sea-gold); color: var(--sea-gold-bright); font-weight: 700; }
  .sea-tabs button:hover { color: var(--sea-text); }
  .sea-btn { padding: 7px 12px; cursor: pointer; font: 12px/1.4 var(--sea-font); color: var(--sea-text);
    border: 1px solid var(--sea-border); background: transparent; text-align: center; border-radius: var(--sea-radius-small); }
  .sea-btn:hover:not(:disabled) { border-color: var(--sea-gold); background: var(--sea-gold-soft); }
  .sea-btn.primary { border-color: var(--sea-gold); background: var(--sea-gold); color: var(--sea-gold-ink); font-weight: 650; }
  .sea-btn.primary:hover:not(:disabled) { background: var(--sea-gold-bright); color: var(--sea-gold-ink); }
  .sea-btn.link { border: 0; border-bottom: 1px solid var(--sea-border); color: var(--sea-muted); padding-inline: 1px; }
  .sea-btn:disabled { opacity: .46; }
  .sea-btn-row { display: flex; gap: 13px; flex-wrap: wrap; align-items: center; }
  .sea-footer-links { margin-top: 18px; padding-top: 12px; border-top: 1px solid var(--sea-border);
    display: flex; gap: 10px; flex-wrap: wrap; justify-content: space-between; align-items: center; }

  .sea-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .sea-table th, .sea-table td { padding: 12px 8px; text-align: left; border-bottom: 1px solid var(--sea-line); vertical-align: middle; }
  .sea-table th { color: var(--sea-muted); font-size: 11px; font-weight: 600; letter-spacing: .04em; }
  .sea-table tr:hover { background: var(--sea-gold-soft); }
  .sea-table td.price { color: var(--sea-gold-bright); font-family: var(--sea-numbers); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .sea-table td.desc { color: var(--sea-muted); font-size: 12px; }
  .sea-empty { padding: 20px 0; color: var(--sea-muted); font-size: 13px; }

  .sea-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(215px, 1fr)); gap: 14px 18px; }
  .sea-card { padding: 12px 0; border-top: 1px solid var(--sea-border); background: transparent;
    display: flex; flex-direction: column; gap: 8px; min-width: 0; }
  .sea-card.active { border-top-color: var(--sea-gold); }
  .sea-card.legendary { border-top-color: var(--sea-gold); }
  .sea-card h3 { margin: 0; color: var(--sea-ink); font: 700 16px/1.4 var(--sea-display); display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
  .sea-card .meta { font-size: 12px; color: var(--sea-muted); }
  .sea-card .foot { margin-top: auto; display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .sea-tag { display: inline-block; padding: 2px 0; color: var(--sea-seafoam); white-space: nowrap; font: 600 13px/1.2 var(--sea-numbers); font-variant-numeric: tabular-nums; }

  .sea-berth-destinations { display: grid; grid-template-columns: minmax(0, 1.53fr) minmax(200px, .75fr); gap: 22px; align-items: start; margin-bottom: 27px; }
  .sea-spot-list { display: flex; flex-direction: column; gap: 0; }
  .sea-spot-list .sea-card, .sea-spot-table-head { display: grid; grid-template-columns: minmax(0,1fr) 55px 74px 93px;
    gap: 7px; align-items: center; }
  .sea-spot-table-head { color: var(--sea-muted); font-size: 11px; border-bottom: 1px solid var(--sea-border); padding: 5px 0 7px; }
  .sea-spot-table-head span:last-child { text-align: right; }
  .sea-spot-list .sea-card { padding: 10px 0; border-top: 0; border-bottom: 1px solid var(--sea-line); }
  .sea-spot-name h3 { display: block; font: 700 20px/1.22 var(--sea-display); color: var(--sea-ink); margin: 0 0 3px; }
  .sea-spot-name .meta { font-size: 11px; line-height: 1.5; }
  .sea-spot-list .sea-card.active h3 { color: var(--sea-gold-bright); }
  .sea-spot-list .sea-tag, .sea-spot-distance { color: var(--sea-seafoam); font: 600 14px/1.3 var(--sea-numbers); font-variant-numeric: tabular-nums; }
  .sea-spot-list .sea-tag small, .sea-spot-distance small { display: block; font: 11px/1.5 var(--sea-font); color: var(--sea-muted); }
  .sea-spot-list .sea-card .sea-btn { justify-self: stretch; padding: 5px 3px; line-height: 1.2; background: transparent;
    border: 0; border-bottom: 1px solid var(--sea-border); font: 650 12px/1.35 var(--sea-font); }
  .sea-spot-list .sea-card .sea-btn.primary { color: var(--sea-gold-bright); border-bottom-color: var(--sea-gold-line); }
  .sea-spot-list .sea-card .sea-btn.primary:hover { background: var(--sea-gold-soft); color: var(--sea-gold-bright); }
  .sea-chart { margin: 0; padding: 9px; min-width: 0; background: var(--sea-panel-alt); border: 1px solid var(--sea-paper-binding);
    transform: rotate(var(--sea-chart-tilt)); box-shadow: var(--sea-note-shadow); }
  .sea-chart figcaption { display: flex; justify-content: space-between; align-items: baseline; gap: 5px; padding: 4px 3px 9px; }
  .sea-chart figcaption strong { color: var(--sea-ink); font: 700 23px/1.2 var(--sea-display); }
  .sea-chart figcaption span, .sea-chart-location { color: var(--sea-muted); font: 11px/1.5 var(--sea-font); }
  .sea-chart canvas { display: block; width: 100%; height: auto; border: 1px solid var(--sea-border); box-sizing: border-box; }
  .sea-chart-location { padding: 7px 2px 3px; }
  @media (max-width: 900px) { .sea-harbor { padding: 15px; } .sea-harbor-sheet { grid-template-columns: 1fr; padding: 16px; gap: 6px; }
    .sea-harbor-rail { position: static; } .sea-harbor-title-wrap { padding: 0; } .sea-hotspots { flex-direction: row; overflow: auto; padding: 6px 0; }
    .sea-hotspots button { white-space: nowrap; padding: 9px; font-size: 17px; } .sea-hotspots button[aria-pressed="true"]::after { display: none; }
    .sea-harbor-content { border-left: 0; border-top: 1px solid var(--sea-paper-binding); padding: 13px 0 0; } }
  @media (max-width: 630px) { .sea-berth-destinations { grid-template-columns: 1fr; } .sea-chart { max-width: 400px; }
    .sea-spot-list .sea-card, .sea-spot-table-head { grid-template-columns: minmax(0,1fr) 47px 58px 77px; gap: 4px; } }


  .sea-locale { display: flex; flex-wrap: wrap; gap: 12px; margin: 12px 17px 0 12px; padding: 13px 0; border-top: 1px solid var(--sea-line); }
  .sea-locale button { padding: 4px 0; cursor: pointer; font: 12px/1.4 var(--sea-font); color: var(--sea-muted);
    border: 0; border-bottom: 1px solid transparent; background: transparent; }
  .sea-locale button[aria-pressed="true"] { border-bottom-color: var(--sea-gold); color: var(--sea-gold-bright); }

  .sea-env-bars.sea-paper { position: fixed; left: 24px; bottom: 15px; max-width: min(365px, 46vw); z-index: 2;
    pointer-events: auto; color: var(--sea-ink); background: transparent; }
  .sea-env-bars summary { display: flex; align-items: center; gap: 7px; width: max-content; max-width: 100%;
    font: 12px/1.4 var(--sea-font); padding: 7px 13px; margin-top: 4px; cursor: pointer;
    background: var(--sea-panel-solid); border-left: 3px solid var(--sea-paper-binding); list-style: none; box-shadow: var(--sea-note-shadow); }
  .sea-env-bars summary::-webkit-details-marker { display: none; }
  .sea-env-bars summary::after { content: ''; width: 6px; height: 6px; border-top: 1px solid var(--sea-muted); border-right: 1px solid var(--sea-muted); transform: rotate(-45deg); margin-left: 10px; }
  .sea-env-bars[open] summary::after { transform: rotate(135deg); }
  .sea-env-bars[open] { display: flex; flex-direction: column-reverse; }
  .sea-env-body { padding: 11px 13px; background: var(--sea-paper-surface); border-left: 3px solid var(--sea-paper-binding); box-shadow: var(--sea-note-shadow); }
  .sea-env-bars:not([open]) .sea-env-body { display: none; }
  .sea-tod { display: flex; gap: 5px; align-items: center; flex-wrap: wrap; margin: 3px 0; }
  .sea-tod .label { font-size: 11px; color: var(--sea-muted); min-width: 26px; }
  .sea-tod button { padding: 5px 6px; cursor: pointer; font: 11px/1.4 var(--sea-font); color: var(--sea-muted); border: 0;
    border-bottom: 1px solid var(--sea-line); background: transparent; }
  .sea-tod button:hover { color: var(--sea-ink); }
  .sea-tod button[aria-pressed="true"] { border-bottom-color: var(--sea-gold); color: var(--sea-gold-bright); }
  .sea-keys { position: fixed; right: 24px; bottom: 15px; font: 11px/1.45 var(--sea-font); color: var(--sea-muted);
    background: var(--sea-panel-solid); padding: 5px 8px; max-width: 34vw; text-align: right; border-bottom: 1px solid var(--sea-paper-binding); }


  .sea-opening { display: none; position: fixed; inset: 0; z-index: 90; pointer-events: auto;
    color: var(--sea-text); overflow: hidden; }
  .sea-opening::before, .sea-opening::after { content: ''; position: absolute; left: 0; right: 0;
    height: 8%; background: #070b0e; pointer-events: none; }
  .sea-opening::before { top: 0; }
  .sea-opening::after { bottom: 0; }
  .sea-opening-fade { position: absolute; inset: 0; z-index: 4; background: #05090c; pointer-events: none; opacity: 1; }
  .sea-opening-skip { position: absolute; top: 2%; right: 3%; z-index: 5; cursor: pointer; font: 500 12px/1.5 var(--sea-font);
    padding: 6px 12px; border: 1px solid var(--sea-border); color: var(--sea-muted); background: var(--sea-panel-alt); border-radius: 4px; }
  .sea-opening-skip:hover { border-color: var(--sea-gold-line); color: var(--sea-gold-bright); background: var(--sea-gold-soft); }
  .sea-opening-title { position: absolute; left: 8%; top: 19%; max-width: 76vw; z-index: 2;
    color: var(--sea-gold-bright); font: 700 clamp(25px, 4vw, 48px)/1.3 var(--sea-display); letter-spacing: .08em;
    text-shadow: 0 3px 16px #061018a0; }
  .sea-opening-title:not(:empty)::after { content: ''; display: block; width: 64px; height: 2px; margin-top: 13px; background: var(--sea-gold); }
  .sea-opening-caption { box-sizing: border-box; position: absolute; left: 0; right: 0; bottom: 8%; z-index: 2;
    padding: 32px 14% 18px; background: linear-gradient(180deg, transparent, #050c14dc);
    text-align: center; line-height: 1.65; font-size: clamp(16px, 2vw, 24px); text-shadow: 0 2px 6px #000; }
  .sea-opening-caption strong { display: block; margin-bottom: 5px; color: var(--sea-gold);
    font-size: clamp(12px, 1.3vw, 15px); font-weight: 600; }
  [data-ui-modal="opening"] .sea-hud, [data-ui-modal="opening"] [data-gear-picker],
  [data-ui-modal="opening"] .sea-env-bars, [data-ui-modal="opening"] .sea-keys,
  [data-ui-modal="opening"] [data-catch-toast], [data-ui-modal="opening"] .sea-task-done { display: none !important; }

  .sea-story-overlay { display: none; position: fixed; inset: 0; z-index: 15; pointer-events: auto;
    flex-direction: column; justify-content: flex-end; align-items: center; box-sizing: border-box;
    padding: 16px 20px clamp(22px, 4.2vh, 48px); background: linear-gradient(transparent 60%, var(--sea-paper-veil)); }
  .sea-story-card { position: relative; display: block; width: min(1000px, 91vw); box-sizing: border-box;
    padding: 22px 30px 17px; border-left: 9px double var(--sea-paper-binding); border-bottom: 1px solid var(--sea-border);
    background: var(--sea-paper-surface); animation: sea-lesson-enter .3s ease-out; }
  .sea-story-head { display: flex; justify-content: space-between; gap: 14px; align-items: baseline; margin-bottom: 12px; }
  .sea-story-heading { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; min-width: 0; }
  .sea-story-speaker { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
  .sea-story-name { color: var(--sea-ink); font: 700 clamp(25px, 2.5vw, 32px)/1.15 var(--sea-display);
    letter-spacing: .06em; transform: rotate(var(--sea-note-tilt)); }
  .sea-story-role { color: var(--sea-muted); font: 15px/1.4 var(--sea-display); }
  .sea-story-title { margin: 0; padding-left: 12px; border-left: 1px solid var(--sea-border); font: 12px/1.5 var(--sea-font); color: var(--sea-muted); }
  .sea-story-meta { display: flex; justify-content: flex-end; align-items: center; gap: 14px; flex-shrink: 0; }
  .sea-story-dots { display: flex; gap: 7px; align-items: center; }
  .sea-story-dot { width: 6px; height: 6px; transform: rotate(45deg); border: 1px solid var(--sea-gold-line); }
  .sea-story-dot.active { background: var(--sea-gold); border-color: var(--sea-gold); }
  .sea-story-dot.done { background: var(--sea-seafoam); border-color: var(--sea-seafoam); }
  .sea-story-body { color: var(--sea-text); font: 400 clamp(17px, 1.65vw, 20px)/1.8 var(--sea-font); margin: 0 0 13px; }
  .sea-story-foot { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
    padding-top: 10px; border-top: 1px dashed var(--sea-border); }
  .sea-story-hint { font: 11px/1.4 var(--sea-font); color: var(--sea-muted); }
  .sea-story-btns { display: flex; gap: 18px; align-items: center; margin-left: auto; }
  .sea-story-btns .sea-btn-gold { max-width: min(500px, 68vw); display: flex; align-items: center; gap: 10px; text-align: left;
    padding: 7px 10px; border: 0; border-bottom: 2px solid var(--sea-gold-line); border-radius: 0; color: var(--sea-gold-bright); background: transparent; }
  .sea-story-btns .sea-btn-gold:hover { color: var(--sea-gold-bright); background: var(--sea-gold-soft); }
  .sea-story-speech { display: none; position: fixed; left: 50%; bottom: 25px; transform: translateX(-50%); z-index: 7;
    width: min(520px, 58vw); box-sizing: border-box; padding: 9px 20px; background: var(--sea-paper-surface); border-top: 1px dashed var(--sea-paper-binding);
    color: var(--sea-text); text-align: center; font: 13px/1.65 var(--sea-font); pointer-events: none; animation: sea-lesson-enter .25s ease-out; }
  .sea-story-speech strong { display: block; color: var(--sea-gold); font: 700 16px/1.35 var(--sea-display); margin-bottom: 3px; }
  .sea-theme:has([data-fishing-hud]:not([hidden])) .sea-story-speech { left: 24px; bottom: 114px; transform: none;
    width: min(292px, calc((100vw - 440px) / 2 - 36px)); padding: 11px 14px; text-align: left; }
  .sea-theme:has([data-fishing-hud]:not([hidden])):has(.sea-env-bars[open]) .sea-story-speech { bottom: 248px; }
  @media (max-width: 900px) {
    .sea-theme:has([data-fishing-hud]:not([hidden])) .sea-story-speech { left: 50%; top: 40vh; bottom: auto;
      transform: translateX(-50%); width: min(520px, 84vw); text-align: center; }
  }
  [data-ui-modal]:not([data-ui-modal=""]) .sea-story-speech,
  [data-scenic="true"] .sea-story-speech { display: none !important; }


  .sea-btn-gold { padding: 9px 19px; border-radius: var(--sea-radius-small); cursor: pointer; font: 650 14px/1.45 var(--sea-font);
    color: var(--sea-gold-ink); border: 1px solid var(--sea-gold-bright); background: var(--sea-gold); }
  .sea-btn-gold:hover { background: var(--sea-gold-bright); }

  .sea-guide-card { display: none; position: fixed; top: 117px; left: 24px; width: min(280px, 44vw); z-index: 4;
    pointer-events: auto; box-sizing: border-box; padding: 15px 17px 12px; border: 1px solid var(--sea-border);
    background: var(--sea-paper-surface); transform: rotate(var(--sea-note-tilt)); }
  .sea-guide-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 7px; }
  .sea-guide-kicker { font: 700 17px/1.3 var(--sea-display); color: var(--sea-gold-bright); letter-spacing: .035em; }
  .sea-guide-skip { padding: 3px 0; border: 0; border-bottom: 1px solid transparent; cursor: pointer;
    font: 11px/1.45 var(--sea-font); color: var(--sea-muted); background: transparent; }
  .sea-guide-skip:hover { color: var(--sea-gold-bright); border-bottom-color: var(--sea-gold-line); }
  .sea-guide-progress { display: flex; gap: 5px; margin-bottom: 10px; }
  .sea-guide-progress span { height: 2px; flex: 1; background: var(--sea-line); }
  .sea-guide-progress .done { background: var(--sea-seafoam); }
  .sea-guide-progress .active { background: var(--sea-gold); }
  .sea-guide-title { font: 700 26px/1.3 var(--sea-display); color: var(--sea-ink); margin: 4px 0 11px;
    text-decoration: underline; text-decoration-color: var(--sea-paper-binding); text-underline-offset: 5px; text-decoration-thickness: 1px; }
  .sea-guide-objective { font-size: 13px; line-height: 1.6; color: var(--sea-muted); }
  .sea-voyage-plan { padding: 13px 16px; margin: 0 0 18px; border: 1px solid var(--sea-paper-binding);
    border-left: 4px solid var(--sea-gold); background: var(--sea-paper-surface); color: var(--sea-ink); }
  .sea-voyage-plan.compact { margin: 10px 0 2px; padding: 10px 0 0; border: 0; border-top: 1px dashed var(--sea-paper-binding); }
  .sea-voyage-heading { font: 700 19px/1.35 var(--sea-display); margin-bottom: 4px; color: var(--sea-gold-bright); }
  .sea-voyage-name { font: 700 17px/1.4 var(--sea-display); margin-bottom: 5px; }
  .sea-voyage-requirement { font: 12px/1.5 var(--sea-font); color: var(--sea-muted); }
  .sea-voyage-tracks { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 7px 18px; margin: 8px 0; }
  .sea-voyage-track { display: grid; grid-template-columns: 1fr auto; gap: 4px; align-items: center; font: 12px/1.3 var(--sea-font); }
  .sea-voyage-track strong { font-family: var(--sea-numbers); color: var(--sea-gold-bright); font-variant-numeric: tabular-nums; }
  .sea-voyage-track[data-ready="true"] strong { color: var(--sea-seafoam); }
  .sea-voyage-track progress { grid-column: 1/-1; width: 100%; height: 4px; appearance: none; border: 0; accent-color: var(--sea-gold); }
  .sea-voyage-track progress::-webkit-progress-bar { background: var(--sea-line); }
  .sea-voyage-track progress::-webkit-progress-value { background: var(--sea-gold); }
  .sea-voyage-track[data-ready="true"] progress::-webkit-progress-value { background: var(--sea-seafoam); }
  .sea-voyage-benefits { display: grid; gap: 4px; font: 12px/1.5 var(--sea-font); color: var(--sea-muted); }
  .sea-voyage-benefits strong { color: var(--sea-ink); font-weight: 650; }
  .sea-voyage-actions { display: flex; flex-wrap: wrap; gap: 5px 9px; margin-top: 10px; }
  .sea-voyage-plan.compact .sea-voyage-heading { font-size: 15px; }
  .sea-voyage-plan.compact .sea-voyage-name { font-size: 15px; }
  .sea-voyage-plan.compact .sea-voyage-tracks { grid-template-columns: 1fr; }
  .sea-voyage-plan.compact .sea-voyage-actions .sea-btn { padding: 5px 7px; font-size: 12px; }
  .sea-guide-card:has(.sea-voyage-plan) { max-height: calc(100dvh - 225px); overflow-y: auto; }
  .sea-guide-keys { display: flex; gap: 6px; align-items: center; margin-top: 9px; }
  .sea-guide-keys:empty { display: none; }
  .sea-keycap { display: inline-flex; justify-content: center; align-items: center; white-space: nowrap; min-width: 15px;
    padding: 3px 6px; color: var(--sea-ink); background: var(--sea-button); border: 1px solid var(--sea-border);
    border-radius: var(--sea-radius-small); font: 650 12px/1.2 var(--sea-numbers); }


  [data-fishing-hud][data-teaching="true"] { width: min(420px, 85vw) !important; box-sizing: border-box;
    bottom: 11% !important; padding: 10px 18px !important; border-radius: 0 !important;
    background: var(--sea-paper-surface) !important; border: 1px solid var(--sea-paper-binding) !important;
    border-left: 3px double var(--sea-paper-binding) !important; font-size: 13px !important; box-shadow: var(--sea-note-shadow) !important; }
  .sea-fishing-coach { display: flex; align-items: center; justify-content: center; gap: 9px;
    font-size: 15px; font-weight: 650; line-height: 1.45; color: var(--sea-text); }
  .sea-fishing-coach[hidden], .sea-coach-keycaps:empty { display: none; }
  .sea-coach-keycaps { display: flex; gap: 4px; flex-shrink: 0; }
  [data-fishing-hud][data-teaching="true"] > div:not(.sea-fishing-coach) { font-size: 13px !important; }
  [data-fishing-hud][data-teaching="true"][data-cast-ready="true"] { border-color: var(--sea-seafoam) !important; }
  [data-fishing-hud][data-cast-ready="true"] .sea-keycap { background: var(--sea-seafoam); border-color: var(--sea-seafoam-line); color: var(--sea-gold-ink); }
  [data-fishing-hud][data-teaching="true"][data-phase="bite"] { border-color: var(--sea-gold-bright) !important; }
  [data-fishing-hud][data-teaching="true"][data-phase="bite"] .sea-keycap { background: var(--sea-gold); color: var(--sea-gold-ink); }
  [data-fishing-hud][data-phase="reeling"] {
    left: auto !important; right: 24px; top: 96px; bottom: auto !important;
    width: min(350px, 38vw) !important; transform: none !important; padding: 12px 15px !important;
  }
  [data-fishing-rhythm] {
    position: fixed; left: 50%; top: var(--sea-fight-rhythm-y); transform: translate(-50%, -50%);
    width: min(var(--sea-fight-rhythm-width), calc(100vw - 32px)); padding: 10px 14px 9px; box-sizing: border-box;
    color: var(--sea-text); background: var(--sea-paper-surface); border: 1px solid var(--sea-paper-binding);
    box-shadow: var(--sea-note-shadow); font: 650 16px/1.35 var(--sea-font); text-align: center;
    z-index: 8; pointer-events: none;
  }
  [data-fishing-rhythm][hidden], .sea-fight-judgement[hidden] { display: none !important; }
  @media (max-width: 800px) {
    [data-fishing-hud][data-phase="reeling"] { right: 12px; top: 84px; width: min(300px, 43vw) !important; padding: 9px 10px !important; }
  }
  [data-ui-modal]:not([data-ui-modal=""]) [data-interact-prompt],
  [data-ui-modal]:not([data-ui-modal=""]) [data-board-prompt],
  [data-scenic="true"] [data-interact-prompt],
  [data-scenic="true"] [data-board-prompt] { display: none !important; }
  .sea-guide-body { font-size: 12px; line-height: 1.55; color: var(--sea-text); }
  .sea-guide-hint { font-size: 11px; color: var(--sea-muted); margin-top: 4px; }
  .sea-guide-navrow { display: flex; align-items: center; justify-content: space-between; gap: 8px;
    margin-top: 8px; padding-top: 7px; border-top: 1px solid var(--sea-line); flex-wrap: wrap; }
  .sea-guide-act { margin-top: 8px; display: flex; justify-content: flex-end; }
  .sea-guide-details { color: var(--sea-muted); font-size: 11px; margin-top: 9px; }
  .sea-guide-details summary { cursor: pointer; color: var(--sea-faint); margin-bottom: 4px; }
  [data-ui-modal]:not([data-ui-modal=""]) .sea-guide-card,
  [data-ui-modal]:not([data-ui-modal=""]) .sea-guide-marker,
  [data-ui-modal]:not([data-ui-modal=""]) [data-fishing-hud],
  [data-ui-modal]:not([data-ui-modal=""]) [data-fishing-rhythm],
  [data-ui-modal]:not([data-ui-modal=""]) .sea-fight-judgement,
  [data-ui-modal="story"] [data-gear-picker],
  [data-ui-modal="story"] .sea-hud,
  [data-ui-modal="story"] .sea-env-bars,
  [data-ui-modal="story"] .sea-keys,
  [data-scenic="true"] .sea-guide-card,
  [data-scenic="true"] .sea-guide-marker,
  [data-scenic="true"] [data-fishing-rhythm],
  [data-scenic="true"] .sea-fight-judgement,
  [data-scenic="true"] .sea-task-done { display: none !important; }
  .sea-guide-marker { display: none; position: fixed; top: 17%; left: 50%; z-index: 3;
    transform: translateX(-50%); pointer-events: none; color: var(--sea-gold-bright); text-align: center;
    filter: drop-shadow(0 2px 4px #08131e); font-variant-numeric: tabular-nums; }
  .sea-guide-marker-icon { display: grid; place-items: center; width: 28px; height: 28px; margin: 0 auto 3px;
    border: 0; background: transparent; font-size: 27px; font-weight: 700; }
  .sea-guide-marker-distance { display: block; font-size: 12px; font-weight: 650; text-shadow: 0 1px 4px #05101a; }
  .sea-guide-marker[data-aligned="true"] .sea-guide-marker-icon { border-color: var(--sea-seafoam-line); color: var(--sea-seafoam); }
  .sea-task-done { display: none; position: fixed; left: 50%; top: 64px; transform: translateX(-50%); z-index: 17;
    max-width: min(390px, 72vw); padding: 10px 15px; pointer-events: none;
    background: var(--sea-paper-surface); border-left: 3px solid var(--sea-seafoam-line); color: var(--sea-text); font: 600 13px/1.4 var(--sea-font);
    box-shadow: var(--sea-note-shadow); animation: sea-lesson-enter .3s ease-out; }
  .sea-task-done small { display: block; margin-top: 2px; padding-left: 18px; font-size: 11px; color: var(--sea-gold); }
  .sea-rod-notice { position: fixed; left: 50%; top: 100px; transform: translateX(-50%); z-index: 79;
    width: min(440px, calc(100vw - 34px)); box-sizing: border-box; padding: 17px 21px 15px;
    border-left: 5px double var(--sea-paper-binding); color: var(--sea-text); pointer-events: auto; }
  .sea-rod-notice[data-kind="upgrade"], .sea-rod-notice[data-kind="purchase"], .sea-rod-notice[data-kind="busy"] {
    top: 50%; transform: translate(-50%, -50%); }
  .sea-rod-notice[hidden] { display: none !important; }
  .sea-rod-notice-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 10px;
    border-bottom: 1px dashed var(--sea-border); }
  .sea-rod-notice-title { display: flex; align-items: center; gap: 9px; min-width: 0; }
  .sea-rod-notice-title h2 { font: 700 24px/1.25 var(--sea-display); color: var(--sea-ink); margin: 0; }
  .sea-rod-notice-stamp { width: 29px; height: 29px; flex: 0 0 auto; border: 1px solid var(--sea-gold);
    border-radius: 50%; display: grid; place-items: center; color: var(--sea-gold); font: 700 19px/1 var(--sea-display); }
  .sea-rod-notice-close { background: transparent; border: 0; padding: 3px 0; cursor: pointer; font: 12px/1.4 var(--sea-font); color: var(--sea-muted); }
  .sea-rod-notice-names { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 11px; margin: 14px 0 12px; }
  .sea-rod-notice-names div { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .sea-rod-notice-names div:last-child { text-align: right; }
  .sea-rod-notice-names small { color: var(--sea-muted); font-size: 11px; }
  .sea-rod-notice-names strong { color: var(--sea-ink); font: 700 17px/1.4 var(--sea-display); }
  .sea-rod-notice-names > span { color: var(--sea-gold); font-size: 19px; }
  .sea-rod-notice-rows { border-top: 1px solid var(--sea-border); }
  .sea-rod-notice-row { display: grid; grid-template-columns: minmax(0,1fr) max-content max-content; align-items: center;
    gap: 10px; padding: 9px 0; border-bottom: 1px solid var(--sea-line); font: 13px/1.4 var(--sea-font); }
  .sea-rod-notice-values { white-space: nowrap; font: 600 16px/1.35 var(--sea-numbers); color: var(--sea-ink); }
  .sea-rod-notice-values small { font: inherit; color: var(--sea-muted); }
  .sea-rod-notice-delta { min-width: 48px; text-align: right; color: var(--sea-muted); font: 650 14px/1.4 var(--sea-numbers); }
  .sea-rod-notice-delta[data-direction="up"] { color: var(--sea-seafoam); }
  .sea-rod-notice-delta[data-direction="down"] { color: var(--sea-danger); }
  .sea-rod-notice-hint { color: var(--sea-muted); font: 12px/1.6 var(--sea-font); margin: 10px 0 0; }
  [data-scenic="true"] .sea-rod-notice, [data-ui-modal="opening"] .sea-rod-notice,
  [data-ui-modal="reward"] .sea-rod-notice, [data-ui-modal="museum"] .sea-rod-notice { display: none !important; }
  @keyframes sea-lesson-enter { from { opacity: 0; } to { opacity: 1; } }
  @media (max-width: 760px) {
    .sea-story-overlay { padding: 12px; } .sea-story-card { width: 95vw; padding: 14px 17px; }
    .sea-story-head { gap: 6px; } .sea-story-heading { gap: 6px; } .sea-story-title { display: none; }
    .sea-hud .top-left { left: 12px; top: 12px; max-width: 44vw; padding: 8px 10px; }
    .sea-hud .nav { right: 12px; top: 12px; max-width: 52vw; flex-wrap: wrap; gap: 1px; } .sea-hud .nav button { min-height: 28px; padding: 4px; font-size: 11px; }
    .sea-hud .nav .sea-ui-icon { display: none; } .sea-hud .nav button.accent { padding: 4px 7px; }
    .sea-hud .nav[data-offshore] .return-pier { padding: 6px 8px; font-size: 13px; gap: 5px; }
    .sea-guide-card { top: 122px; left: 12px; } .sea-hud .resource-ledger { left: 12px; } .sea-keys { right: 12px; max-width: 45vw; } .sea-env-bars.sea-paper { left: 12px; }
    [data-gear-picker] { right: 12px !important; }
  }
  @media (max-height: 520px) { .sea-story-overlay { padding-bottom: 14px; } .sea-story-card { padding: 14px 20px; }
    .sea-story-head { margin-bottom: 8px; } .sea-story-body { margin-bottom: 10px; } }

  .sea-celebrate-overlay { display: none; position: fixed; inset: 0; z-index: 16; pointer-events: auto;
    align-items: center; justify-content: center; background: var(--sea-backdrop); backdrop-filter: blur(4px); }
  .sea-celebrate-card { width: min(440px, 90vw); padding: 24px 28px; text-align: center;
    background: var(--sea-paper-surface);
    border-left: 9px double var(--sea-paper-binding); box-shadow: var(--sea-book-shadow); }
  .sea-celebrate-card h2 { margin: 0 0 8px; font: 650 26px/1.3 var(--sea-display); color: var(--sea-ink); }
  .sea-celebrate-card p { margin: 0 0 16px; font-size: 14px; line-height: 1.65; color: var(--sea-text); }
  [data-ui-modal="reward"] .sea-celebrate-overlay { display: none !important; }

  [data-ui-modal="museum"] .sea-harbor,
  [data-ui-modal="museum"] .sea-story-overlay,
  [data-ui-modal="museum"] .sea-celebrate-overlay,
  [data-ui-modal="museum"] .sea-hud,
  [data-ui-modal="museum"] .sea-guide-card,
  [data-ui-modal="museum"] .sea-env-bars,
  [data-ui-modal="museum"] .sea-keys {
    display: none !important;
  }

  .sea-npc-menu { display: none; position: fixed; inset: 0; z-index: 62; align-items: center; justify-content: center;
    background: var(--sea-backdrop); backdrop-filter: blur(4px); pointer-events: auto; }
  .sea-npc-card { width: min(640px, 92vw); max-height: 82vh; overflow: auto; padding: 24px 27px; border-left: 9px double var(--sea-paper-binding);
    background: var(--sea-paper-surface);
    box-shadow: var(--sea-book-shadow);
    color: var(--sea-text); font-family: var(--sea-font); }
  .sea-npc-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 6px; }
  .sea-npc-title { font: 700 23px/1.4 var(--sea-display); letter-spacing: .03em; color: var(--sea-gold-bright); }
  .sea-npc-sub { font-size: 14px; color: var(--sea-muted); line-height: 1.65; padding-bottom: 12px; margin-bottom: 14px; border-bottom: 1px solid var(--sea-line); }
  .sea-npc-list { display: flex; flex-direction: column; gap: 10px; }
  .sea-npc-choice { width: 100%; text-align: left; padding: 13px 16px; border-radius: var(--sea-radius-panel);
    border: 0; border-bottom: 1px solid var(--sea-border); background: transparent; color: var(--sea-text);
    font: 650 15px/1.4 var(--sea-font); cursor: pointer; }
  .sea-npc-choice:hover { background: var(--sea-button-hover); border-color: var(--sea-gold-line); }
  .sea-npc-actions { margin-top: 14px; }
  [data-ui-modal="npc-menu"] .sea-story-overlay,
  [data-ui-modal="npc-menu"] .sea-celebrate-overlay,
  [data-ui-modal="npc-menu"] .sea-hud,
  [data-ui-modal="npc-menu"] .sea-guide-card,
  [data-ui-modal="npc-menu"] .sea-env-bars,
  [data-ui-modal="npc-menu"] .sea-keys,
  [data-ui-modal="npc-menu"] [data-fishing-hud] {
    display: none !important;
  }
`;

export const uiShell: Plugin = {
  name: 'sea-finishing/ui',
  inject: ['gameHost'],
  apply(ctx) {
    const root = ctx.gameHost?.uiRoot;
    if (!root) throw new Error('sea-finishing/ui requires GameHost.uiRoot');

    const buyOrEquip = (id: string) => {
      const result = fishingHud.buyOrEquipShopItem(id);
      const item = GameConfig.shop[id];
      if (result.action === 'bought' && item && ['rod', 'line', 'bundle'].includes(item.sub_tab)) {
        tutorialStore.onEvent('equipment_upgraded');
      }
      return result;
    };

    const hotspots = harborHotspotRows;
    const shopItems = shopCatalogRows;
    let mode: GameMode = GameConfig.session.default_game_mode as GameMode;
    let activeSpot: Hotspot | null = hotspots.find((h) => h.id === 'H4') ?? hotspots[0] ?? null;
    let activeSubTab: string = SUB_TABS[0];
    let activeH2Tab: (typeof H2_TABS)[number] = 'contracts';
    let scenicTimer: ReturnType<typeof setTimeout> | undefined;

    const navigateHarbor: HarborNavigateHandler = (panelKind, subTab) => {
      activeSpot = hotspots.find((h) => h.panel_kind === panelKind) ?? hotspots[0] ?? null;
      if (panelKind === 'contract_manual' && subTab && (H2_TABS as readonly string[]).includes(subTab)) {
        activeH2Tab = subTab as (typeof H2_TABS)[number];
      }
      if (panelKind === 'shop_tackle' && subTab && (SUB_TABS as readonly string[]).includes(subTab)) {
        activeSubTab = subTab;
      }
      setMode('harbor');
    };

    const fishingHud = createFishingHud(ctx.gameHost!, navigateHarbor, (shop) => openNpcMenu(shop));
    ctx.effect(() => fishingHud.mount(), 'sea-fishing-hud');

    const style = document.createElement('style');
    style.textContent = SEA_THEME_STYLE + STYLE;

    // ── 海上第一人称 HUD ──
    const hud = document.createElement('div');
    hud.className = 'sea-ui sea-hud';
    const topLeft = document.createElement('div');
    topLeft.className = 'top-left sea-paper';
    const modeBadge = document.createElement('div');
    modeBadge.className = 'badge';
    const statCoins = document.createElement('button');
    statCoins.type = 'button';
    statCoins.className = 'stat';
    statCoins.addEventListener('click', () => navigateHarbor('shop_tackle', 'rod'));
    const statHold = document.createElement('button');
    statHold.type = 'button';
    statHold.className = 'stat';
    statHold.addEventListener('click', () => navigateHarbor('sell_fish'));
    const environmentBadge = document.createElement('button');
    environmentBadge.type = 'button';
    environmentBadge.className = 'stat';
    environmentBadge.addEventListener('click', () => navigateHarbor('weather_radio'));
    const environmentText = document.createElement('span');
    environmentBadge.append(seaIcon(document, 'weather'), environmentText);
    let environmentState: EnvironmentSnapshot = { day: 1, minutes: GameConfig.environment.initial_hour * 60, phaseId: currentSkyPhaseId(), fishPhaseId: currentSkyPhaseId(), weatherId: currentWeatherId(), waveScale: weatherWaveScale(), autoWeather: GameConfig.environment.auto_weather, transition: 1 };
    const environmentName = (id: string) => t(`environment.weather.${id}`);
    const paintEnvironment = () => {
      environmentText.textContent = `${t('environment.day', { day: environmentState.day })} · ${formatClock(environmentState.minutes)} · ${environmentName(environmentState.weatherId)}`;
    };
    paintEnvironment();

    const nav = document.createElement('div');
    nav.className = 'nav sea-paper sea-note';
    const navTools = document.createElement('div');
    navTools.className = 'nav-tools';
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'nav-more';
    const returnKey = GameConfig.uiTheme.layout.returnToPierKey;
    const returnHint = document.createElement('kbd');
    returnHint.textContent = returnKey;
    const btnContracts = document.createElement('button');
    btnContracts.type = 'button';
    const btnManual = document.createElement('button');
    btnManual.type = 'button';
    const btnScenic = document.createElement('button');
    btnScenic.type = 'button';
    const toHarbor = document.createElement('button');
    toHarbor.type = 'button';
    toHarbor.className = 'return-pier';
    const toSea = document.createElement('button');
    toSea.type = 'button';
    const btnMuseum = document.createElement('button');
    btnMuseum.type = 'button';
    const navLabels = new Map<HTMLButtonElement, HTMLElement>();
    for (const [button, icon] of [[btnMuseum, 'fish'], [btnContracts, 'contract'], [btnManual, 'book'], [btnScenic, 'eye'], [toHarbor, 'anchor'], [toSea, 'boat']] as const) {
      const label = document.createElement('span');
      button.append(seaIcon(document, icon, button === toSea), label);
      navLabels.set(button, label);
    }
    btnMuseum.addEventListener('click', () => fishingHud.openMuseum());
    toHarbor.append(returnHint);
    navTools.append(btnMuseum, btnContracts, btnManual, btnScenic, toSea);
    nav.append(navTools, more, toHarbor);
    const toggleTools = (open: boolean) => {
      navTools.hidden = !open;
      more.setAttribute('aria-expanded', String(open));
    };
    const closeTools = () => {
      if (nav.hasAttribute('data-offshore')) toggleTools(false);
    };
    more.addEventListener('click', () => toggleTools(navTools.hidden === true));
    navTools.addEventListener('click', closeTools);
    nav.addEventListener('focusout', event => {
      if (!nav.contains(event.relatedTarget as Node | null)) closeTools();
    });
    topLeft.append(modeBadge, environmentBadge);
    const resources = document.createElement('div');
    resources.className = 'resource-ledger sea-paper sea-note';
    resources.append(statCoins, statHold);

    const envBars = document.createElement('details');
    envBars.className = 'sea-env-bars sea-paper';
    envBars.open = GameConfig.uiTheme.layout.quickWeatherExpanded;
    const envSummary = document.createElement('summary');
    const envSummaryText = document.createElement('span');
    envSummary.append(seaIcon(document, 'weather'), envSummaryText);
    const envBody = document.createElement('div');
    envBody.className = 'sea-env-body';
    const weatherBar = document.createElement('div');
    weatherBar.className = 'sea-tod weather';
    const todBar = document.createElement('div');
    todBar.className = 'sea-tod';
    envBody.append(weatherBar, todBar);
    envBars.append(envSummary, envBody);

    const keysHint = document.createElement('div');
    keysHint.className = 'sea-keys sea-paper';

    hud.append(topLeft, nav, resources, envBars, keysHint);

    // ── 港湾全功能交互层（H1–H5，带常驻返回/关闭按钮与 Esc 关闭） ──
    const harborLayer = document.createElement('div');
    harborLayer.className = 'sea-ui sea-harbor';
    const harborSheet = document.createElement('div');
    harborSheet.className = 'sea-harbor-sheet sea-paper';

    const harborTop = document.createElement('div');
    harborTop.className = 'sea-harbor-top';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'sea-harbor-title-wrap';
    const title = document.createElement('h1');
    const subtitle = document.createElement('div');
    subtitle.className = 'sub';
    titleWrap.append(title, subtitle);

    const topActions = document.createElement('div');
    topActions.className = 'sea-harbor-actions';
    const btnReplayGuide = document.createElement('button');
    btnReplayGuide.type = 'button';
    btnReplayGuide.className = 'sea-btn';
    const btnReturnSea = document.createElement('button');
    btnReturnSea.type = 'button';
    btnReturnSea.className = 'sea-btn primary';
    const btnCloseHarbor = document.createElement('button');
    btnCloseHarbor.type = 'button';
    btnCloseHarbor.className = 'sea-close-btn';
    topActions.append(btnReplayGuide, btnReturnSea, btnCloseHarbor);
    harborTop.append(topActions);

    // The prologue is driven by the live camera timeline before the first lesson becomes interactive.
    const openingOverlay = document.createElement('section');
    openingOverlay.className = 'sea-ui sea-opening';
    const openingFade = document.createElement('div');
    openingFade.className = 'sea-opening-fade';
    const openingTitle = document.createElement('div');
    openingTitle.className = 'sea-opening-title';
    const openingCaption = document.createElement('div');
    openingCaption.className = 'sea-opening-caption';
    const openingSpeaker = document.createElement('strong');
    const openingLine = document.createElement('div');
    openingCaption.append(openingSpeaker, openingLine);
    const openingSkip = document.createElement('button');
    openingSkip.className = 'sea-opening-skip sea-paper';
    openingSkip.type = 'button';
    openingOverlay.append(openingTitle, openingCaption, openingFade, openingSkip);
    let openingActive = false;
    let openingFinishing = false;
    let openingWaiting = true;
    let openingShotId = '';
    let openingFinishTimer: ReturnType<typeof setTimeout> | undefined;
    let openingStartFrame: number | undefined;
    let openingFrameFloor = -1;
    const openingCanvas = (): HTMLCanvasElement | null => {
      const doc = root.ownerDocument;
      const liveCanvas = doc.querySelector<HTMLCanvasElement>('canvas#app');
      if (liveCanvas) return liveCanvas;
      const canvas = ctx.gameHost?.canvas;
      return canvas && 'ownerDocument' in canvas && canvas.isConnected
        ? canvas as HTMLCanvasElement : doc.querySelector('canvas');
    };
    const cancelOpeningStart = () => {
      if (openingStartFrame !== undefined) root.ownerDocument.defaultView?.cancelAnimationFrame(openingStartFrame);
      openingStartFrame = undefined;
    };
    const showOpeningShot = (shotId: string) => {
      const shot = openingShotRows.find(row => row.id === shotId);
      if (!shot) return;
      openingShotId = shotId;
      openingOverlay.dataset.shot = shotId;
      openingTitle.textContent = shot.title_key ? t(shot.title_key) : '';
      openingSpeaker.textContent = t(shot.speaker_key);
      openingLine.textContent = t(shot.caption_key);
      openingSkip.textContent = t('opening.skip');
    };
    const maybeStartOpening = () => {
      if (openingActive || !tutorialStore.needsOpening || mode !== 'fishing' ||
        playerProfile.currentSpot.is_offshore || (root.dataset.uiModal ?? '') !== '' || !openingShotRows.length) return;
      openingActive = true;
      openingFinishing = false;
      openingWaiting = true;
      openingCaption.style.display = 'none';
      openingFrameFloor = openingCanvas()?.forgeaxFrameProgress?.completed?.frameId ?? -1;
      root.dataset.uiModal = 'opening';
      root.ownerDocument.exitPointerLock?.();
      openingOverlay.style.display = 'block';
      openingOverlay.style.opacity = '1';
      openingOverlay.style.transition = '';
      openingFade.style.opacity = '1';
      openingSkip.disabled = false;
      showOpeningShot(openingShotRows[0]!.id);
      guidePort?.postMessage({ type: 'sea/opening', action: 'prepare' } satisfies SeaMessage);
      // Start polling directly as well as on the camera acknowledgement. A one-off
      // acknowledgement can be lost when DevKit recreates its render execution.
      scheduleOpeningStart();
    };
    const scheduleOpeningStart = () => {
      if (openingStartFrame !== undefined) return;
      const view = root.ownerDocument.defaultView;
      if (view) openingStartFrame = view.requestAnimationFrame(beginOpeningWhenReady);
      else beginOpeningWhenReady();
    };
    const beginOpeningWhenReady = () => {
      openingStartFrame = undefined;
      if (!openingActive || openingFinishing || !openingWaiting || openingSkip.disabled) return;
      const doc = root.ownerDocument;
      const canvas = openingCanvas();
      const completed = canvas?.forgeaxFrameProgress?.completed;
      const browserCanvas = typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement;
      if (!canStartOpening({
        visible: doc.visibilityState !== 'hidden', browserCanvas,
        inputState: doc.documentElement.dataset.forgeaxInput,
        completedFrame: completed, frameFloor: openingFrameFloor,
      })) {
        scheduleOpeningStart();
        return;
      }
      openingWaiting = false;
      openingCaption.style.display = 'block';
      openingFade.style.opacity = '1';
      guidePort?.postMessage({ type: 'sea/opening', action: 'start' } satisfies SeaMessage);
    };
    const skipOpening = () => {
      if (!openingActive || openingFinishing || openingSkip.disabled) return;
      openingSkip.disabled = true;
      cancelOpeningStart();
      openingFade.style.opacity = '1';
      guidePort?.postMessage({ type: 'sea/opening', action: 'skip' } satisfies SeaMessage);
    };
    openingSkip.addEventListener('click', skipOpening);
    const finishOpening = () => {
      if (!openingActive || openingFinishing) return;
      openingFinishing = true;
      cancelOpeningStart();
      openingFade.style.opacity = '1';
      openingSkip.disabled = true;
      openingOverlay.style.transition = 'opacity .45s ease-out';
      openingOverlay.style.opacity = '0';
      openingFinishTimer = setTimeout(() => {
        tutorialStore.completeOpening();
        openingActive = false;
        openingFinishing = false;
        openingOverlay.style.display = 'none';
        if (root.dataset.uiModal === 'opening') root.dataset.uiModal = '';
        renderTutorial();
      }, 450);
    };

    // ── 新手开场剧情引导浮层 ──
    const storyOverlay = document.createElement('div');
    storyOverlay.className = 'sea-ui sea-story-overlay';
    const storyCard = document.createElement('div');
    storyCard.className = 'sea-story-card sea-paper sea-note';
    storyOverlay.append(storyCard);
    let storyConversationOpen = false;
    const storySpeech = document.createElement('aside');
    storySpeech.className = 'sea-ui sea-story-speech sea-paper sea-note';
    storySpeech.setAttribute('role', 'status');
    const speechSpeaker = document.createElement('strong');
    const speechBody = document.createElement('div');
    storySpeech.append(speechSpeaker, speechBody);
    let speechStepShown: string | null = null;
    let activeSpeechStep: string | null = null;
    let speechTimer: ReturnType<typeof setTimeout> | undefined;
    const hideSpeech = () => {
      if (speechTimer !== undefined) clearTimeout(speechTimer);
      speechTimer = undefined;
      activeSpeechStep = null;
      storySpeech.style.display = 'none';
    };
    const refreshSpeech = (replay = false) => {
      const step = tutorialStore.currentStep;
      if (!step?.speech_key || !step.speech_seconds || mode !== 'fishing' ||
        (root.dataset.uiModal ?? '') !== '' || root.dataset.scenic === 'true') {
        if (!step?.speech_key || activeSpeechStep === step.id) speechStepShown = null;
        hideSpeech();
        return;
      }
      if (activeSpeechStep === step.id || replay || speechStepShown !== step.id) {
        speechSpeaker.textContent = t(step.speech_speaker_key || step.speaker_key);
        speechBody.textContent = t(step.speech_key);
      }
      if (!replay && speechStepShown === step.id) return;
      hideSpeech();
      activeSpeechStep = speechStepShown = step.id;
      storySpeech.style.display = 'block';
      speechTimer = setTimeout(hideSpeech, step.speech_seconds * 1000);
    };
    const openStoryConversation = (stepId: string, npcId: string) => {
      const step = tutorialStore.currentStep;
      if (mode !== 'fishing' || root.dataset.uiModal || step?.id !== stepId || step.dialogue_npc_id !== npcId) return;
      storyConversationOpen = true;
      root.ownerDocument.exitPointerLock?.();
      renderTutorial();
    };
    const requestStoryTalk = () => {
      const step = tutorialStore.currentStep;
      if (mode !== 'fishing' || root.dataset.uiModal || root.dataset.environmentDebug || !step?.dialogue_npc_id) return;
      guidePort?.postMessage({ type: 'sea/tutorial-talk-request', stepId: step.id, npcId: step.dialogue_npc_id } satisfies SeaMessage);
    };
    const closeStoryConversation = () => {
      storyConversationOpen = false;
      renderTutorial();
    };


    // ── 场景内左上角新手任务 3D 指引卡 ──
    const guideCard = document.createElement('div');
    guideCard.className = 'sea-ui sea-guide-card sea-paper sea-note';
    const guideMarker = document.createElement('div');
    guideMarker.className = 'sea-ui sea-guide-marker';
    const markerIcon = document.createElement('div');
    markerIcon.className = 'sea-guide-marker-icon';
    const markerDistance = document.createElement('span');
    markerDistance.className = 'sea-guide-marker-distance';
    guideMarker.append(markerIcon, markerDistance);
    let guideCardKey = '';

    // ── 新手毕业庆祝浮层 ──
    const celebrateOverlay = document.createElement('div');
    celebrateOverlay.className = 'sea-ui sea-celebrate-overlay';
    const celebrateCard = document.createElement('div');
    celebrateCard.className = 'sea-celebrate-card sea-paper';
    celebrateOverlay.append(celebrateCard);

    const spotGrid = document.createElement('div');
    spotGrid.className = 'sea-hotspots';
    const panel = document.createElement('div');
    panel.className = 'sea-panel';
    const bodyBox = document.createElement('div');
    bodyBox.className = 'sea-body';
    const localeBar = document.createElement('div');
    localeBar.className = 'sea-locale';

    const harborContent = document.createElement('main');
    harborContent.className = 'sea-harbor-content';
    harborContent.append(harborTop, panel, bodyBox);
    const harborRail = document.createElement('aside');
    harborRail.className = 'sea-harbor-rail';
    harborRail.append(titleWrap, spotGrid, localeBar);
    harborSheet.append(harborRail, harborContent);
    harborLayer.append(harborSheet);

    const setMode = (next: GameMode) => {
      mode = next;
      root.dataset.seaMode = mode;
      if (root.dataset.uiModal !== 'museum') {
        if (next === 'harbor') root.dataset.uiModal = 'harbor';
        else if (root.dataset.uiModal === 'harbor') root.dataset.uiModal = '';
      }
      fishingHud.setMode(mode);
      if (mode === 'harbor') root.ownerDocument.exitPointerLock?.();
      harborLayer.style.display = mode === 'harbor' ? 'flex' : 'none';
      renderAll();
    };

    const closeHarbor = () => {
      if (mode === 'harbor') setMode('fishing');
    };

    const departToSpot = (spotId: string) => {
      const spot = GameConfig.fishingSpots[spotId];
      if (!spot || playerProfile.snapshot.boatTier < spot.min_boat_tier) {
        navigateHarbor('boat_depart');
        return;
      }
      setMode('fishing');
      if (spot.id !== playerProfile.currentSpot.id && (spot.is_offshore || playerProfile.currentSpot.is_offshore)) {
        fishingHud.beginDeparture(spotId);
        return;
      }
      fishingHud.sailToSpot(spotId);
    };

    const triggerScenicMode = () => {
      if (mode !== 'fishing') return;
      hud.style.display = 'none';
      root.dataset.scenic = 'true';
      fishingHud.setScenicHidden(true);
      if (scenicTimer !== undefined) clearTimeout(scenicTimer);
      scenicTimer = setTimeout(() => {
        hud.style.display = '';
        delete root.dataset.scenic;
        fishingHud.setScenicHidden(false);
      }, 5000);
    };

    const makeLinkBtn = (label: string, onClick: () => void, primary = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = primary ? 'sea-btn primary' : 'sea-btn link';
      b.textContent = label;
      b.addEventListener('click', onClick);
      return b;
    };

    const upgradeBoatForVoyage = (tier: number) => {
      if (!playerProfile.upgradeBoat(tier)) return;
      tutorialStore.onEvent('boat_upgraded', { boatTier: tier });
      fishingHud.syncTackle();
      renderAll();
    };

    const renderVoyagePlan = (goal: NonNullable<ReturnType<typeof voyageGoal>>, compact = false, actions = true) => {
      const plan = document.createElement('section');
      plan.className = `sea-voyage-plan${compact ? ' compact' : ''}`;
      plan.dataset.spot = goal.spot.id;
      const title = document.createElement('div');
      title.className = 'sea-voyage-heading';
      title.textContent = t(playerProfile.currentSpot.id === goal.spot.id ? 'voyage.current' : 'voyage.next');
      const name = document.createElement('div');
      name.className = 'sea-voyage-name';
      name.textContent = t(goal.spot.name_key);
      const requirement = document.createElement('div');
      requirement.className = 'sea-voyage-requirement';
      requirement.textContent = goal.unlocked ? t('voyage.unlocked')
        : goal.canUpgrade ? t('voyage.ready') : t('voyage.unlock').replace('{tier}', String(goal.boat.tier));
      plan.append(title, name, requirement);

      if (!goal.unlocked) {
        const tracks = document.createElement('div');
        tracks.className = 'sea-voyage-tracks';
        for (const [key, current, required] of [
          ['voyage.coins', goal.coins, goal.boat.coin_price],
          ['voyage.species', goal.albumCount, goal.boat.min_encyclopedia],
        ] as const) {
          const track = document.createElement('div');
          track.className = 'sea-voyage-track';
          track.dataset.ready = String(current >= required);
          const label = document.createElement('span');
          label.textContent = t(key);
          const value = document.createElement('strong');
          value.textContent = `${current} / ${required}`;
          const bar = document.createElement('progress');
          bar.max = Math.max(1, required);
          bar.value = Math.min(current, required);
          bar.setAttribute('aria-label', t(key));
          track.append(label, value, bar);
          tracks.append(track);
        }
        plan.append(tracks);
      }

      const benefits = document.createElement('div');
      benefits.className = 'sea-voyage-benefits';
      if (goal.newSpecies.length) {
        const species = document.createElement('strong');
        species.setAttribute('aria-label', t('voyage.new_species'));
        species.textContent = t('voyage.new_species_names').replace('{count}', String(goal.newSpecies.length))
          .replace('{names}', goal.newSpecies.map(fish => t(fish.name_key)).join(' / '));
        benefits.append(species);
      }
      const unit = t('shop.price.unit');
      for (const [key, value] of [['voyage.fish_value', goal.highestNewFishValue], ['voyage.contract_value', goal.highestContractReward]] as const) {
        if (value <= 0) continue;
        const line = document.createElement('span');
        line.textContent = t(key).replace('{value}', String(value)).replace('{unit}', unit);
        benefits.append(line);
      }
      const gear = document.createElement('span');
      const bait = GameConfig.shop[goal.spot.recommended_bait];
      gear.textContent = t('voyage.recommended').replace('{pe}', String(goal.spot.recommended_pe))
        .replace('{bait}', bait ? t(bait.name_key) : '—').replace('{rod}', goal.recommendedRod ? t(goal.recommendedRod.name_key) : '—');
      if (!compact || goal.unlocked) benefits.append(gear);
      plan.append(benefits);
      if (!actions) return plan;

      const buttons = document.createElement('div');
      buttons.className = 'sea-voyage-actions';
      if (goal.unlocked) {
        if (playerProfile.currentSpot.id !== goal.spot.id) {
          buttons.append(makeLinkBtn(t('voyage.sail').replace('{spot}', t(goal.spot.name_key)), () => departToSpot(goal.spot.id), true));
        }
        if (!goal.lineReady || !goal.rodReady) buttons.append(makeLinkBtn(t('voyage.gear'), () => navigateHarbor('shop_tackle', goal.rodReady ? 'line' : 'rod')));
      } else if (goal.canUpgrade) {
        buttons.append(makeLinkBtn(t('voyage.upgrade'), () => compact ? navigateHarbor('boat_depart') : upgradeBoatForVoyage(goal.boat.tier), true));
      } else {
        const hasFishToSell = playerProfile.snapshot.fishHold.length > 0;
        const shouldSell = !goal.coinsReady && hasFishToSell;
        if (shouldSell && (!compact || goal.speciesReady)) {
          buttons.append(makeLinkBtn(t('voyage.sell'), () => navigateHarbor('sell_fish'), goal.speciesReady));
        }
        const fishingSpot = goal.speciesReady ? goal.highestAvailableSpot : goal.discoverySpot;
        if (!compact || !goal.speciesReady || !shouldSell) {
          buttons.append(makeLinkBtn(t('voyage.fish_now').replace('{spot}', t(fishingSpot.name_key)),
            () => departToSpot(fishingSpot.id), !goal.speciesReady || !hasFishToSell));
        }
        if (!compact && !goal.coinsReady) buttons.append(makeLinkBtn(t('harbor.link.go_h2_contracts'), () => navigateHarbor('contract_manual', 'contracts')));
      }
      if (compact && !goal.canUpgrade && playerProfile.currentSpot.id !== goal.spot.id) {
        buttons.append(makeLinkBtn(t('voyage.plan'), () => navigateHarbor('boat_depart')));
      }
      if (buttons.childElementCount) plan.append(buttons);
      return plan;
    };

    const renderHeader = () => {
      const snap = playerProfile.snapshot;
      const curSpot = playerProfile.currentSpot;
      modeBadge.textContent = mode === 'fishing' ? t(curSpot.name_key) : t('hud.mode.harbor');
      modeBadge.title = t('hud.mode.fishing');
      const statValue = (button: HTMLButtonElement, icon: SeaIcon, labelKey: string, value: number) => {
        const label = document.createElement('span');
        label.textContent = t(labelKey);
        const number = document.createElement('b');
        number.textContent = String(value);
        button.replaceChildren(seaIcon(document, icon), label, number);
      };
      statValue(statCoins, 'coin', 'fish.hud.coins', snap.coins);
      statCoins.title = t('harbor.link.go_h3_shop');
      statValue(statHold, 'hold', 'fish.hud.hold', snap.fishHold.length);
      statHold.title = t('harbor.link.go_h1');
      navLabels.get(btnContracts)!.textContent = t('fish.hud.contracts');
      navLabels.get(btnManual)!.textContent = t('fish.hud.manual');
      navLabels.get(btnScenic)!.textContent = t('fish.hud.scenic');
      const offshore = curSpot.is_offshore;
      if (nav.hasAttribute('data-offshore') !== offshore) {
        nav.toggleAttribute('data-offshore', offshore);
        toggleTools(!offshore);
        toHarbor.replaceChild(seaIcon(document, 'anchor', offshore), toHarbor.firstChild!);
        toSea.replaceChild(seaIcon(document, 'boat', !offshore), toSea.firstChild!);
      }
      more.hidden = !offshore;
      more.textContent = t('harbor.action.more');
      toHarbor.classList.toggle('accent', offshore);
      toSea.classList.toggle('accent', !offshore);
      navLabels.get(toSea)!.textContent = t(offshore ? 'fish.hud.spot_label' : 'harbor.action.depart');
      updateReturnButton();
      btnReplayGuide.textContent = t('tutorial.replay');
      btnReturnSea.textContent = t('harbor.action.close');
      btnCloseHarbor.textContent = t('harbor.action.close_short');
      navLabels.get(btnMuseum)!.textContent = t('album.museum');
      envSummaryText.textContent = `${t('environment.weather')} · ${t('environment.clock')}`;
      btnScenic.hidden = mode !== 'fishing';
      keysHint.hidden = mode !== 'fishing';
      keysHint.textContent = curSpot.is_offshore ? t('fish.hud.keys_boat') : t('fish.hud.keys_walk');
    };

    const renderPanelHeader = () => {
      if (!activeSpot) {
        panel.textContent = t('harbor.panel.hint');
        return;
      }
      panel.textContent = '';
      const head = document.createElement('h2');
      head.textContent = t(activeSpot.name_key);
      const description = document.createElement('p');
      description.textContent = t(`harbor.panel.${activeSpot.panel_kind}`);
      panel.append(head, description);
      const npcLine = `harbor.npc.${activeSpot.npc_id.replace(/^npc_/, '')}`;
      if (t(npcLine) !== npcLine) {
        const npc = document.createElement('div');
        npc.className = 'npc';
        npc.textContent = t(npcLine);
        panel.append(npc);
      }
    };

    // H1 收购点：鱼舱卖鱼 + 快捷链接
    const nextTackleUpgrade = () => {
      const profile = playerProfile.snapshot;
      return shopItems.filter(item => {
        if (item.tab !== 'tackle' || profile.ownedIds.includes(item.id)) return false;
        const equipped = item.sub_tab === 'rod' ? profile.equippedRodId : item.sub_tab === 'line' ? profile.equippedLineId : null;
        return equipped !== null && item.tier > (GameConfig.shop[equipped]?.tier ?? 0);
      }).sort((a, b) => a.coin_price - b.coin_price)[0];
    };
    const contractToReserve = () => {
      const profile = playerProfile.snapshot;
      return fishingContractRows.filter(c => !profile.completedContracts.includes(c.id)
        && (GameConfig.fishingSpots[c.spot_id]?.min_boat_tier ?? Infinity) <= profile.boatTier
        && playerProfile.contractMatchingFish(c).length > 0)
        .sort((a, b) => Number(playerProfile.contractMatchingFish(b).length >= b.count)
          - Number(playerProfile.contractMatchingFish(a).length >= a.count) || a.reward_coins - b.reward_coins)[0];
    };
    const renderH1FishBuyer = () => {
      const hold = playerProfile.snapshot.fishHold;
      const total = hold.reduce((sum, f) => sum + f.valueCoins, 0);
      const top = document.createElement('div');
      top.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:10px;flex-wrap:wrap';
      const summary = document.createElement('div');
      summary.textContent = `${t('harbor.h1.total')}: ${total} ${t('shop.price.unit')} (${hold.length})`;
      const sellAllBtn = document.createElement('button');
      sellAllBtn.type = 'button';
      sellAllBtn.className = 'sea-btn primary';
      sellAllBtn.disabled = hold.length === 0;
      sellAllBtn.textContent = `${t('harbor.h1.sell_all')} (+${total})`;
      sellAllBtn.addEventListener('click', () => {
        playerProfile.sellAllFish();
        tutorialStore.onEvent('harbor_action');
        renderAll();
      });
      top.append(summary, sellAllBtn);
      bodyBox.append(top);
      const reservedContract = contractToReserve();
      if (reservedContract && hold.length > Math.min(playerProfile.contractMatchingFish(reservedContract).length, reservedContract.count)) {
        const row = document.createElement('div');
        row.className = 'sea-guide-navrow';
        const label = document.createElement('span');
        label.textContent = `${t(reservedContract.title_key)} · ${Math.min(playerProfile.contractMatchingFish(reservedContract).length, reservedContract.count)} / ${reservedContract.count}`;
        row.append(label, makeLinkBtn(t('harbor.h1.sell_surplus'), () => {
          if (playerProfile.sellSurplusForContract(reservedContract.id) > 0) tutorialStore.onEvent('harbor_action');
          renderAll();
        }));
        bodyBox.append(row);
      }
      const upgrade = nextTackleUpgrade();
      if (upgrade) {
        const suggestion = document.createElement('div');
        suggestion.className = 'sea-guide-navrow';
        const label = document.createElement('span');
        label.textContent = `${t('tutorial.upgrade.title')} · ${t(upgrade.name_key)} · ${upgrade.coin_price} ${t('shop.price.unit')}`;
        suggestion.append(label, makeLinkBtn(t('harbor.link.go_h3_shop'), () => navigateHarbor('shop_tackle', upgrade.sub_tab)));
        bodyBox.append(suggestion);
      }

      if (hold.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'sea-empty';
        empty.textContent = t('harbor.h1.empty');
        bodyBox.append(empty);
      } else {
        const table = document.createElement('table');
        table.className = 'sea-table';
        const headRow = document.createElement('tr');
        for (const k of ['shop.col.name', 'fish.caught.grade', 'fish.caught.weight', 'fish.caught.value', 'shop.col.action']) {
          const th = document.createElement('th');
          th.textContent = t(k);
          headRow.append(th);
        }
        table.append(headRow);
        for (const item of hold) {
          const sp = GameConfig.fishSpecies[item.fishId];
          const tr = document.createElement('tr');
          const cName = document.createElement('td');
          cName.textContent = sp ? t(sp.name_key) : item.fishId;
          const cGrade = document.createElement('td');
          cGrade.textContent = item.grade;
          const cWeight = document.createElement('td');
          cWeight.textContent = `${item.weightKg.toFixed(2)} kg`;
          const cVal = document.createElement('td');
          cVal.className = 'price';
          cVal.textContent = `${item.valueCoins} ${t('shop.price.unit')}${item.premiumMultiplier > 1.01 ? ` (×${item.premiumMultiplier.toFixed(2)})` : ''}`;
          const cAct = document.createElement('td');
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'sea-btn';
          btn.textContent = t('harbor.h1.sell_one');
          btn.addEventListener('click', () => {
            playerProfile.sellFish(item.uid);
            tutorialStore.onEvent('harbor_action');
            renderAll();
          });
          cAct.append(btn);
          tr.append(cName, cGrade, cWeight, cVal, cAct);
          table.append(tr);
        }
        bodyBox.append(table);
      }

      const foot = document.createElement('div');
      foot.className = 'sea-footer-links';
      const leftLinks = document.createElement('div');
      leftLinks.className = 'sea-btn-row';
      leftLinks.append(
        makeLinkBtn(t('harbor.link.go_h2_contracts'), () => navigateHarbor('contract_manual', 'contracts')),
        makeLinkBtn(t('harbor.link.go_h3_shop'), () => navigateHarbor('shop_tackle', 'rod')),
        makeLinkBtn(t('harbor.link.go_h4_boat'), () => navigateHarbor('boat_depart')),
      );
      foot.append(leftLinks, makeLinkBtn(t('harbor.link.fish_now'), closeHarbor, true));
      bodyBox.append(foot);
    };

    // H2 任务终端：交付订单 / 钓点说明书 / 鱼类图鉴（全部可直达目标钓点或 H4 升船）
    const renderH2ContractsAndManual = () => {
      const tabs = document.createElement('div');
      tabs.className = 'sea-tabs';
      for (const tab of H2_TABS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = t(`harbor.h2.tab_${tab}`);
        btn.setAttribute('aria-pressed', String(tab === activeH2Tab));
        btn.addEventListener('click', () => {
          activeH2Tab = tab;
          renderBody();
        });
        tabs.append(btn);
      }
      bodyBox.append(tabs);

      const snap = playerProfile.snapshot;
      if (activeH2Tab === 'contracts') {
        const grid = document.createElement('div');
        grid.className = 'sea-cards';
        for (const c of fishingContractRows) {
          const done = snap.completedContracts.includes(c.id);
          const matchCount = playerProfile.contractMatchingFish(c).length;
          const canDeliver = !done && matchCount >= c.count;
          const spot = GameConfig.fishingSpots[c.spot_id];
          const spotUnlocked = spot ? snap.boatTier >= spot.min_boat_tier : true;
          const card = document.createElement('div');
          card.className = `sea-card${c.is_legendary ? ' legendary' : ''}`;
          const h3 = document.createElement('h3');
          h3.textContent = t(c.title_key);
          const meta = document.createElement('div');
          meta.className = 'meta';
          meta.textContent = `${spot ? t(spot.name_key) : c.spot_id} · ${t('fish.caught.grade')} ≥ ${c.min_grade}`;
          const prog = document.createElement('div');
          prog.className = 'meta';
          prog.textContent = `${t('harbor.h2.progress')}: ${Math.min(matchCount, c.count)} / ${c.count}`;
          const foot = document.createElement('div');
          foot.className = 'foot';
          const rew = document.createElement('span');
          rew.className = 'sea-tag';
          rew.textContent = `+${c.reward_coins} ${t('shop.price.unit')}`;

          const actRow = document.createElement('div');
          actRow.className = 'sea-btn-row';
          if (done) {
            const doneBtn = document.createElement('button');
            doneBtn.type = 'button';
            doneBtn.className = 'sea-btn';
            doneBtn.disabled = true;
            doneBtn.textContent = t('harbor.h2.completed');
            actRow.append(doneBtn);
          } else if (canDeliver) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sea-btn primary';
            btn.textContent = t('harbor.h2.deliver');
            btn.addEventListener('click', () => {
              const reward = playerProfile.deliverContract(c.id);
              if (reward > 0) tutorialStore.onEvent('contract_delivered');
              renderAll();
            });
            actRow.append(btn);
          } else if (spot && spotUnlocked) {
            actRow.append(makeLinkBtn(t('harbor.link.go_spot'), () => departToSpot(spot.id), true));
          } else if (spot) {
            actRow.append(
              makeLinkBtn(`${t('harbor.link.go_h4_boat')} (T${spot.min_boat_tier})`, () => navigateHarbor('boat_depart')),
            );
          }

          foot.append(rew, actRow);
          card.append(h3, meta, prog, foot);
          grid.append(card);
        }
        bodyBox.append(grid);
      } else if (activeH2Tab === 'manual') {
        const grid = document.createElement('div');
        grid.className = 'sea-cards';
        for (const spot of fishingSpotRows) {
          const unlocked = snap.boatTier >= spot.min_boat_tier;
          const visited = snap.discoveredSpots.includes(spot.id);
          const card = document.createElement('div');
          card.className = `sea-card${snap.currentSpotId === spot.id ? ' active' : ''}`;
          const h3 = document.createElement('h3');
          h3.textContent = t(spot.name_key);
          const tag = document.createElement('span');
          tag.className = 'sea-tag';
          tag.textContent = visited ? t('harbor.h2.discovered') : t('harbor.h2.undiscovered');
          h3.append(tag);
          const clue = document.createElement('div');
          clue.className = 'meta';
          clue.textContent = t(spot.clue_key);
          const targets = spot.target_fish_ids
            .map((id) => GameConfig.fishSpecies[id])
            .filter((f): f is NonNullable<typeof f> => Boolean(f))
            .map((f) => t(f.name_key))
            .join(' · ');
          const spec = document.createElement('div');
          spec.className = 'meta';
          spec.textContent = `${t('fish.hud.depth')} ${spot.water_depth_m}m · PE ${spot.recommended_pe}+ · ${targets}`;
          const foot = document.createElement('div');
          foot.className = 'foot';
          const req = document.createElement('span');
          req.className = 'meta';
          req.textContent = `${t('harbor.h2.need_boat')} T${spot.min_boat_tier}`;
          const btn = unlocked
            ? makeLinkBtn(spot.is_offshore ? t('harbor.h4.sail_now') : t('harbor.h4.fish_pier'), () => departToSpot(spot.id), true)
            : makeLinkBtn(`${t('harbor.link.go_h4_boat')} (T${spot.min_boat_tier})`, () => navigateHarbor('boat_depart'));
          foot.append(req, btn);
          card.append(h3, clue, spec, foot);
          grid.append(card);
        }
        bodyBox.append(grid);
      } else {
        const grid = document.createElement('div');
        grid.className = 'sea-cards';
        for (const sp of fishSpeciesRows) {
          const entry = snap.album[sp.id];
          const habitats = fishingSpotRows.filter((s) => s.target_fish_ids.includes(sp.id));
          const bestSpot = habitats.find((s) => snap.boatTier >= s.min_boat_tier) ?? habitats[0];
          const card = document.createElement('div');
          card.className = `sea-card${sp.is_legendary ? ' legendary' : ''}`;
          const h3 = document.createElement('h3');
          h3.textContent = t(sp.name_key);
          const tag = document.createElement('span');
          tag.className = 'sea-tag';
          tag.textContent = `${sp.layer} · PE ${sp.pe_min}+`;
          h3.append(tag);
          const spec = document.createElement('div');
          spec.className = 'meta';
          spec.textContent = `${t('album.typical_weight')}: ${sp.typical_weight_kg} kg · ${t('album.habitats')}: ${habitats.map((s) => t(s.name_key)).join(' / ')}`;
          const info = document.createElement('div');
          info.className = 'meta';
          const bestCm = Math.round((entry?.bestLengthM ?? 0) * 100);
          info.textContent = entry
            ? `${t('album.caught_count')}: ${entry.caughtCount} · ${t('album.best_weight')}: ${entry.bestWeightKg.toFixed(2)} kg${bestCm > 0 ? ` · ${t('album.best_length')}: ${bestCm} cm` : ''} [${entry.bestGrade}]`
            : t('album.undiscovered');
          const foot = document.createElement('div');
          foot.className = 'foot';
          const priceTag = document.createElement('span');
          priceTag.className = 'meta';
          priceTag.textContent = `${sp.base_price} ${t('shop.price.unit')}`;
          foot.append(priceTag);
          if (bestSpot) {
            const canSail = snap.boatTier >= bestSpot.min_boat_tier;
            foot.append(
              canSail
                ? makeLinkBtn(t('harbor.link.go_spot'), () => departToSpot(bestSpot.id), true)
                : makeLinkBtn(`${t('harbor.link.go_h4_boat')} (T${bestSpot.min_boat_tier})`, () => navigateHarbor('boat_depart')),
            );
          }
          card.append(h3, spec, info, foot);
          grid.append(card);
        }
        bodyBox.append(grid);
      }

      const foot = document.createElement('div');
      foot.className = 'sea-footer-links';
      const leftLinks = document.createElement('div');
      leftLinks.className = 'sea-btn-row';
      leftLinks.append(
        makeLinkBtn(t('album.museum'), () => fishingHud.openMuseum(), true),
        makeLinkBtn(t('harbor.link.go_h1'), () => navigateHarbor('sell_fish')),
        makeLinkBtn(t('harbor.link.go_h3_shop'), () => navigateHarbor('shop_tackle', 'rod')),
        makeLinkBtn(t('harbor.link.go_h4_boat'), () => navigateHarbor('boat_depart')),
      );
      foot.append(leftLinks, makeLinkBtn(t('harbor.link.fish_now'), closeHarbor, true));
      bodyBox.append(foot);
    };

    // H3 钓具店：竿 / 线 / 饵（支持挂饵+补货） / 套装 + 快捷链接
    const renderH3Shop = () => {
      const snap = playerProfile.snapshot;
      const tabs = document.createElement('div');
      tabs.className = 'sea-tabs';
      for (const sub of SUB_TABS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = t(`shop.sub.${sub}`);
        btn.setAttribute('aria-pressed', String(sub === activeSubTab));
        btn.addEventListener('click', () => {
          activeSubTab = sub;
          renderBody();
        });
        tabs.append(btn);
      }
      bodyBox.append(tabs);

      const rows = shopItems.filter((item) => item.tab === 'tackle' && item.sub_tab === activeSubTab);
      const table = document.createElement('table');
      table.className = 'sea-table';
      const head = document.createElement('tr');
      for (const col of ['shop.col.name', 'shop.col.price', 'shop.col.tier', 'shop.col.effect', 'shop.col.action']) {
        const th = document.createElement('th');
        th.textContent = t(col);
        head.append(th);
      }
      table.append(head);

      for (const item of rows) {
        const tr = document.createElement('tr');
        const name = document.createElement('td');
        const stock = item.sub_tab === 'bait' ? (snap.baitStock[item.id] ?? 0) : 0;
        name.textContent = item.sub_tab === 'bait' && stock > 0 ? `${t(item.name_key)} (${stock})` : t(item.name_key);
        const price = document.createElement('td');
        price.className = 'price';
        price.textContent = item.coin_price === 0 ? '—' : `${item.coin_price} ${t('shop.price.unit')}`;
        const tier = document.createElement('td');
        tier.textContent = t(`shop.tier.${item.tier}`);
        const desc = document.createElement('td');
        desc.className = 'desc';
        desc.textContent = t(`shop.desc.${item.id}`);
        const actTd = document.createElement('td');
        const actWrap = document.createElement('div');
        actWrap.className = 'sea-btn-row';

        const owned = snap.ownedIds.includes(item.id);
        const equipped = snap.equippedRodId === item.id || snap.equippedLineId === item.id;
        const canAfford = snap.coins >= item.coin_price;

        if (item.sub_tab === 'bait') {
          if (stock > 0) {
            const isActiveBait = snap.equippedBaitId === item.id;
            const useBtn = document.createElement('button');
            useBtn.type = 'button';
            useBtn.className = isActiveBait ? 'sea-btn' : 'sea-btn primary';
            useBtn.disabled = isActiveBait;
            useBtn.textContent = isActiveBait ? t('shop.action.active_bait') : t('shop.action.select_bait');
            useBtn.addEventListener('click', () => {
              playerProfile.selectBait(item.id);
              fishingHud.syncTackle();
              renderAll();
            });
            actWrap.append(useBtn);
          }
          const buyBtn = document.createElement('button');
          buyBtn.type = 'button';
          buyBtn.className = canAfford ? 'sea-btn primary' : 'sea-btn';
          buyBtn.disabled = !canAfford;
          buyBtn.textContent = canAfford ? t('shop.action.buy_pack') : t('shop.action.need_coins');
          buyBtn.addEventListener('click', () => {
            const res = buyOrEquip(item.id);
            if (res.ok) {
              renderAll();
            }
          });
          actWrap.append(buyBtn);
        } else {
          const btn = document.createElement('button');
          btn.type = 'button';
          if (item.sub_tab === 'bundle') {
            btn.className = canAfford ? 'sea-btn primary' : 'sea-btn';
            btn.disabled = !canAfford;
            btn.textContent = canAfford ? t('shop.action.buy') : t('shop.action.need_coins');
          } else if (equipped) {
            btn.className = 'sea-btn';
            btn.disabled = true;
            btn.textContent = t('shop.action.equipped');
          } else if (owned) {
            btn.className = 'sea-btn primary';
            btn.textContent = t('shop.action.equip');
          } else {
            btn.className = canAfford ? 'sea-btn primary' : 'sea-btn';
            btn.disabled = !canAfford;
            btn.textContent = canAfford ? t('shop.action.buy') : t('shop.action.need_coins');
          }
          btn.addEventListener('click', () => {
            const res = buyOrEquip(item.id);
            if (res.ok) {
              renderAll();
            }
          });
          actWrap.append(btn);
        }

        actTd.append(actWrap);
        tr.append(name, price, tier, desc, actTd);
        table.append(tr);
      }
      bodyBox.append(table);

      const foot = document.createElement('div');
      foot.className = 'sea-footer-links';
      const leftLinks = document.createElement('div');
      leftLinks.className = 'sea-btn-row';
      leftLinks.append(
        makeLinkBtn(t('harbor.link.go_h1'), () => navigateHarbor('sell_fish')),
        makeLinkBtn(t('harbor.link.go_h2_contracts'), () => navigateHarbor('contract_manual', 'contracts')),
        makeLinkBtn(t('harbor.link.go_h4_spots'), () => navigateHarbor('boat_depart')),
      );
      foot.append(leftLinks, makeLinkBtn(t('harbor.link.fish_now'), closeHarbor, true));
      bodyBox.append(foot);
    };

    // H4 泊船条：船阶升级 + 选钓点立即出海
    const renderH4Berth = () => {
      const snap = playerProfile.snapshot;
      const goal = voyageGoal(snap, tutorialStore.currentStep?.target_spot_id);
      if (goal) bodyBox.append(renderVoyagePlan(goal));
      const sec1 = document.createElement('h3');
      sec1.className = 'sea-section-title';
      sec1.textContent = t('harbor.h4.boat_section');

      const boatGrid = document.createElement('div');
      boatGrid.className = 'sea-cards';
      for (const boat of boatTierRows) {
        const owned = snap.boatTier >= boat.tier;
        const isNext = boat.tier === snap.boatTier + 1;
        const albumOk = playerProfile.albumSpeciesCount >= boat.min_encyclopedia;
        const coinOk = snap.coins >= boat.coin_price;
        const card = document.createElement('div');
        card.className = `sea-card${snap.boatTier === boat.tier ? ' active' : ''}`;
        const h3 = document.createElement('h3');
        h3.textContent = t(boat.name_key);
        const tag = document.createElement('span');
        tag.className = 'sea-tag';
        tag.textContent = boat.unlock_layer;
        h3.append(tag);
        const desc = document.createElement('div');
        desc.className = 'meta';
        desc.textContent = t(boat.desc_key);
        const foot = document.createElement('div');
        foot.className = 'foot';
        const req = document.createElement('span');
        req.className = 'meta';
        req.textContent = boat.coin_price === 0 ? '—' : `${boat.coin_price} ${t('shop.price.unit')} · ${t('harbor.h4.need_album')} ${boat.min_encyclopedia}`;
        if (isNext) req.textContent = `${t('voyage.coins')} ${snap.coins}/${boat.coin_price} · ${t('voyage.species')} ${playerProfile.albumSpeciesCount}/${boat.min_encyclopedia}`;
        const btn = document.createElement('button');
        btn.type = 'button';
        if (snap.boatTier === boat.tier) {
          btn.className = 'sea-btn';
          btn.disabled = true;
          btn.textContent = t('harbor.h4.current_boat');
        } else if (owned) {
          btn.className = 'sea-btn';
          btn.disabled = true;
          btn.textContent = t('shop.action.owned');
        } else {
          const canUpgrade = isNext && albumOk && coinOk;
          btn.className = canUpgrade ? 'sea-btn primary' : 'sea-btn';
          btn.disabled = !canUpgrade;
          btn.textContent = t('harbor.h4.upgrade');
          btn.addEventListener('click', () => upgradeBoatForVoyage(boat.tier));
        }
        foot.append(req, btn);
        card.append(h3, desc, foot);
        boatGrid.append(card);
      }
      const sec2 = document.createElement('h3');
      sec2.className = 'sea-section-title';
      sec2.textContent = t('harbor.h4.spot_section');
      bodyBox.append(sec2);

      const spotCards = document.createElement('div');
      spotCards.className = 'sea-spot-list';
      const tableHead = document.createElement('div');
      tableHead.className = 'sea-spot-table-head';
      for (const key of ['fish.hud.spot_label', 'ui.chart.depth', 'ui.chart.distance', 'shop.col.action']) {
        const label = document.createElement('span');
        label.textContent = t(key);
        tableHead.append(label);
      }
      spotCards.append(tableHead);
      const pier = fishingSpotRows.find(spot => !spot.is_offshore)!;
      for (const spot of fishingSpotRows) {
        const unlocked = snap.boatTier >= spot.min_boat_tier;
        const card = document.createElement('div');
        card.className = `sea-card${snap.currentSpotId === spot.id ? ' active' : ''}`;
        const h3 = document.createElement('h3');
        h3.textContent = t(spot.name_key);
        const tag = document.createElement('span');
        tag.className = 'sea-tag';
        tag.textContent = `${spot.water_depth_m} m`;
        const layer = document.createElement('small');
        layer.textContent = spot.layer;
        tag.append(layer);
        const clue = document.createElement('div');
        clue.className = 'meta';
        clue.textContent = t(spot.clue_key);
        const name = document.createElement('div');
        name.className = 'sea-spot-name';
        name.append(h3, clue);
        const req = document.createElement('span');
        req.className = 'sea-spot-distance';
        const distance = Math.round(Math.hypot(spot.world_pos[0]! - pier.world_pos[0]!, spot.world_pos[2]! - pier.world_pos[2]!));
        req.textContent = `${distance} m`;
        const pe = document.createElement('small');
        pe.textContent = `PE ${spot.recommended_pe}+`;
        req.append(pe);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = unlocked ? 'sea-btn primary' : 'sea-btn';
        btn.disabled = !unlocked;
        btn.textContent = unlocked
          ? spot.is_offshore
            ? t('harbor.h4.sail_now')
            : t('harbor.h4.fish_pier')
          : `${t('harbor.h4.locked_boat')} (T${spot.min_boat_tier})`;
        btn.addEventListener('click', () => departToSpot(spot.id));
        card.append(name, tag, req, btn);
        spotCards.append(card);
      }
      const destinations = document.createElement('div');
      destinations.className = 'sea-berth-destinations';
      destinations.append(spotCards, createSeaChart(document, snap.currentSpotId, snap.boatTier));
      bodyBox.append(destinations, sec1, boatGrid);

      const foot = document.createElement('div');
      foot.className = 'sea-footer-links';
      const leftLinks = document.createElement('div');
      leftLinks.className = 'sea-btn-row';
      leftLinks.append(
        makeLinkBtn(t('harbor.link.go_h1'), () => navigateHarbor('sell_fish')),
        makeLinkBtn(t('harbor.link.go_h2_contracts'), () => navigateHarbor('contract_manual', 'contracts')),
        makeLinkBtn(t('harbor.link.go_h2_album'), () => navigateHarbor('contract_manual', 'album')),
      );
      foot.append(leftLinks, makeLinkBtn(t('harbor.link.fish_now'), closeHarbor, true));
      bodyBox.append(foot);
    };

    // H5 海况站：气象电台播报 + 实时切换天气/时段 + 快捷出海
    const renderH5Weather = () => {
      const wid = currentWeatherId();
      const radioKey = `harbor.h5.radio.${wid}`;
      const titleEl = document.createElement('div');
      titleEl.style.cssText = 'font-weight:700;margin-bottom:6px';
      titleEl.textContent = `${t('harbor.h5.broadcast')} · ${environmentName(wid)} / ${formatClock(environmentState.minutes)}`;
      const radio = document.createElement('div');
      radio.style.cssText = 'padding:12px 14px;border-radius:8px;background:var(--sea-panel);border:1px solid var(--sea-border);margin-bottom:10px';
      radio.textContent = t(radioKey) !== radioKey ? t(radioKey) : wid;
      const stats = document.createElement('div');
      stats.className = 'meta';
      stats.style.marginBottom = '12px';
      const pullBonus = wid === 'Storm_Edge' || wid === 'Cloudy_Windy' ? '+12%' : '0%';
      stats.textContent = `${t('harbor.h5.wave_factor')}: ${weatherWaveScale().toFixed(2)}× · ${t('harbor.h5.fish_pull')}: ${pullBonus}`;

      const wLabel = document.createElement('div');
      wLabel.className = 'meta';
      wLabel.style.marginBottom = '6px';
      wLabel.textContent = t('harbor.h5.switch_weather');
      const wRow = document.createElement('div');
      wRow.className = 'sea-tabs';
      for (const id of weatherIds()) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = environmentName(id);
        b.setAttribute('aria-pressed', String(id === wid));
        b.addEventListener('click', () => {
          setWeather(id);
          renderAll();
        });
        wRow.append(b);
      }

      const tLabel = document.createElement('div');
      tLabel.className = 'meta';
      tLabel.style.marginBottom = '6px';
      tLabel.textContent = t('harbor.h5.switch_tod');
      const tRow = document.createElement('div');
      tRow.className = 'sea-tabs';
      for (const id of skyPhaseIds()) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = t(`environment.phase.${id}`);
        b.setAttribute('aria-pressed', String(id === environmentState.phaseId));
        b.addEventListener('click', () => {
          setSkyPhase(id);
          renderAll();
        });
        tRow.append(b);
      }

      const foot = document.createElement('div');
      foot.className = 'sea-footer-links';
      const leftLinks = document.createElement('div');
      leftLinks.className = 'sea-btn-row';
      leftLinks.append(
        makeLinkBtn(t('harbor.link.go_h4_spots'), () => navigateHarbor('boat_depart')),
        makeLinkBtn(t('harbor.link.go_h2_contracts'), () => navigateHarbor('contract_manual', 'contracts')),
      );
      foot.append(leftLinks, makeLinkBtn(t('harbor.link.fish_now'), closeHarbor, true));

      bodyBox.append(titleEl, radio, stats, wLabel, wRow, tLabel, tRow, foot);
    };

    const renderBody = () => {
      bodyBox.textContent = '';
      switch (activeSpot?.panel_kind) {
        case 'sell_fish':
          renderH1FishBuyer();
          break;
        case 'contract_manual':
          renderH2ContractsAndManual();
          break;
        case 'shop_tackle':
          renderH3Shop();
          break;
        case 'boat_depart':
          renderH4Berth();
          break;
        case 'weather_radio':
          renderH5Weather();
          break;
        default:
          renderH4Berth();
          break;
      }
    };

    const renderSpots = () => {
      spotGrid.textContent = '';
      for (const spot of hotspots) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('aria-pressed', String(spot.id === activeSpot?.id));
        const icons: Record<string, SeaIcon> = { sell_fish: 'fish', contract_manual: 'contract', shop_tackle: 'rod', boat_depart: 'anchor', weather_radio: 'weather' };
        const nameEl = document.createElement('span');
        nameEl.className = 'name';
        nameEl.textContent = t(spot.name_key);
        btn.append(seaIcon(document, icons[spot.panel_kind] ?? 'boat'), nameEl);
        btn.addEventListener('click', () => {
          activeSpot = spot;
          renderSpots();
          renderPanelHeader();
          renderBody();
        });
        spotGrid.append(btn);
      }
    };

    const renderLocale = () => {
      localeBar.textContent = '';
      for (const item of LOCALES) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = t(`language.${item.languageId}`);
        btn.setAttribute('aria-pressed', String(item.languageId === locale()));
        btn.addEventListener('click', () => setLocale(item.languageId));
        localeBar.append(btn);
      }
    };

    let timeSlider: HTMLInputElement | undefined;
    let timeLabel: HTMLElement | undefined;
    const renderTod = () => {
      todBar.textContent = '';
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = `${t('environment.clock')} ${formatClock(environmentState.minutes)}`;
      timeLabel = label;
      todBar.append(label);
      const slider = document.createElement('input');
      slider.type = 'range'; slider.min = '0'; slider.max = '1439'; slider.step = '1';
      slider.value = String(Math.floor(environmentState.minutes));
      slider.setAttribute('aria-label', t('environment.clock'));
      slider.style.cssText = 'width:100%;pointer-events:auto;accent-color:var(--sea-gold);cursor:pointer';
      slider.addEventListener('input', () => { label.textContent = `${t('environment.clock')} ${formatClock(Number(slider.value))}`; });
      slider.addEventListener('change', () => { guidePort?.postMessage({ type: 'sea/time', minutes: Number(slider.value) } satisfies SeaMessage); slider.blur(); });
      timeSlider = slider;
      todBar.append(slider);
      for (const id of skyPhaseIds()) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = t(`environment.phase.${id}`);
        btn.setAttribute('aria-pressed', String(id === environmentState.phaseId));
        btn.addEventListener('click', () => {
          setSkyPhase(id);
          renderTod();
          if (activeSpot?.panel_kind === 'weather_radio') renderBody();
        });
        todBar.append(btn);
      }
    };

    const renderWeather = () => {
      weatherBar.textContent = '';
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = t('environment.weather');
      weatherBar.append(label);
      const auto = document.createElement('button');
      auto.type = 'button';
      auto.textContent = t(environmentState.autoWeather ? 'environment.auto_weather' : 'environment.manual_weather');
      auto.setAttribute('aria-pressed', String(environmentState.autoWeather));
      auto.addEventListener('click', () => guidePort?.postMessage({ type: 'sea/weather-auto', enabled: !environmentState.autoWeather } satisfies SeaMessage));
      weatherBar.append(auto);
      for (const id of weatherIds()) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = environmentName(id);
        btn.setAttribute('aria-pressed', String(id === currentWeatherId()));
        btn.addEventListener('click', () => {
          setWeather(id);
          renderWeather();
          if (activeSpot?.panel_kind === 'weather_radio') renderBody();
        });
        weatherBar.append(btn);
      }
    };

    const taskDone = document.createElement('div');
    taskDone.className = 'sea-ui sea-task-done sea-paper sea-note';
    let taskDoneTimer: ReturnType<typeof setTimeout> | undefined;
    const showTaskDone = (title: string, reward: number) => {
      taskDone.replaceChildren();
      const label = document.createElement('span');
      label.textContent = '✓ ' + t('tutorial.task_done').replace('{name}', title);
      taskDone.append(label);
      if (reward > 0) {
        const coins = document.createElement('small');
        coins.textContent = '+' + reward + ' ' + t('shop.price.unit');
        taskDone.append(coins);
      }
      taskDone.style.display = 'block';
      if (taskDoneTimer !== undefined) clearTimeout(taskDoneTimer);
      taskDoneTimer = setTimeout(() => {
        taskDone.style.display = 'none';
      }, 2800);
    };

    let fishingLineOut = false;
    const updateReturnButton = () => {
      const offshore = playerProfile.currentSpot.is_offshore;
      const blocked = offshore && fishingLineOut;
      toHarbor.disabled = blocked;
      returnHint.hidden = blocked || !offshore;
      const label = blocked ? 'harbor.action.finish_cast' : offshore ? 'harbor.action.return_pier' : 'harbor.h4.name';
      navLabels.get(toHarbor)!.textContent = t(label);
    };
    const returnToPier = () => {
      if (mode !== 'fishing' || !playerProfile.currentSpot.is_offshore || fishingLineOut ||
        root.dataset.uiModal || root.dataset.scenic || root.dataset.environmentDebug) return;
      closeTools();
      departToSpot('spot_pier');
    };
    const guidePort = ctx.gameHost!.presentationPort ?? ctx.gameHost!.port;
    const onGuideFishingState = ({ data }: MessageEvent<SeaMessage>) => {
      if (data?.type === 'sea/opening-frame') {
        if (openingActive && !openingFinishing && !openingSkip.disabled) {
          if (openingShotId !== data.shotId) showOpeningShot(data.shotId);
          openingFade.style.opacity = String(data.fade);
          if (openingWaiting) scheduleOpeningStart();
        }
        return;
      }
      if (data?.type === 'sea/opening-ended') {
        finishOpening();
        return;
      }

      if (data?.type === 'sea/tutorial-talk') {
        openStoryConversation(data.stepId, data.npcId);
        return;
      }
      if (data?.type === 'sea/environment') {
        const changed = environmentState.phaseId !== data.state.phaseId || environmentState.weatherId !== data.state.weatherId || environmentState.autoWeather !== data.state.autoWeather;
        environmentState = data.state;
        syncSkyPhase(data.state.fishPhaseId);
        syncWeather(data.state.weatherId, data.state.waveScale);
        paintEnvironment();
        if (timeSlider && root.ownerDocument.activeElement !== timeSlider) {
          timeSlider.value = String(Math.floor(environmentState.minutes));
          if (timeLabel) timeLabel.textContent = `${t('environment.clock')} ${formatClock(environmentState.minutes)}`;
        }
        if (changed) {
          renderTod(); renderWeather();
          if (activeSpot?.panel_kind === 'weather_radio' && mode === 'harbor') renderBody();
        }
        return;
      }
      if (data?.type !== 'sea/fishing-state' || data.state.lineVisible === fishingLineOut) return;
      fishingLineOut = data.state.lineVisible;
      updateReturnButton();
      if (tutorialStore.currentStep?.guide_mode === 'cast') renderTutorial();
    };

    const renderTutorial = () => {
      maybeStartOpening();
      guideMarker.style.display = 'none';
      const done = tutorialStore.consumeCompleted();
      if (done) showTaskDone(t(done.title_key), done.reward_coins);
      const step = tutorialStore.currentStep;
      const storyStep = mode === 'fishing' && step?.kind === 'story';
      if (!storyStep) storyConversationOpen = false;
      const storyOn = storyStep && (!step.dialogue_npc_id || storyConversationOpen);
      const modal = root.dataset.uiModal ?? '';
      if (modal === '' || modal === 'story') {
        if (storyOn) root.dataset.uiModal = 'story';
        else if (modal === 'story') root.dataset.uiModal = '';
      }
      if (tutorialStore.isCelebrating && (modal === '' || modal === 'harbor' || modal === 'celebrate')) {
        if (modal !== 'celebrate') root.ownerDocument.exitPointerLock?.();
        root.dataset.uiModal = 'celebrate';
      } else if (!tutorialStore.isCelebrating && modal === 'celebrate') {
        root.dataset.uiModal = mode === 'harbor' ? 'harbor' : '';
      }

      // 1) 开场剧情引导弹窗（fishing 模式下展示）
      if (storyOn && step) {
        storyOverlay.style.display = 'flex';
        storyCard.textContent = '';

        const { index: storyIdx1, total: storyTotal } = tutorialStore.storyProgress;
        const head = document.createElement('div');
        head.className = 'sea-story-head';
        const speaker = document.createElement('div');
        speaker.className = 'sea-story-speaker';
        const speakerParts = (step.speaker_key ? t(step.speaker_key) : t('tutorial.badge')).split(' · ');
        const speakerName = document.createElement('span');
        speakerName.className = 'sea-story-name';
        speakerName.textContent = speakerParts.pop()!;
        speaker.append(speakerName);
        if (speakerParts.length) {
          const role = document.createElement('span');
          role.className = 'sea-story-role';
          role.textContent = speakerParts.join(' · ');
          speaker.append(role);
        }

        const meta = document.createElement('div');
        meta.className = 'sea-story-meta';
        const dots = document.createElement('div');
        dots.className = 'sea-story-dots';
        for (let i = 1; i <= storyTotal; i++) {
          const dot = document.createElement('span');
          dot.className = `sea-story-dot${i === storyIdx1 ? ' active' : i < storyIdx1 ? ' done' : ''}`;
          dots.append(dot);
        }
        const skipBtn = document.createElement('button');
        skipBtn.type = 'button';
        skipBtn.className = 'sea-guide-skip';
        skipBtn.textContent = t('tutorial.skip');
        skipBtn.addEventListener('click', () => tutorialStore.skip());
        meta.append(dots, skipBtn);
        const heading = document.createElement('div');
        heading.className = 'sea-story-heading';
        head.append(heading, meta);

        const h2 = document.createElement('h2');
        h2.className = 'sea-story-title';
        h2.textContent = t(step.title_key);
        heading.append(speaker, h2);

        const body = document.createElement('div');
        body.className = 'sea-story-body';
        body.textContent = t(step.desc_key);

        const foot = document.createElement('div');
        foot.className = 'sea-story-foot';
        const hint = document.createElement('div');
        hint.className = 'sea-story-hint';
        hint.textContent = step.hint_key ? t(step.hint_key) : '';

        const btns = document.createElement('div');
        btns.className = 'sea-story-btns';
        const isLastStory = storyIdx1 >= storyTotal;
        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'sea-btn-gold';
        nextBtn.textContent = step.dialogue_reply_key ? t(step.dialogue_reply_key) + ' →'
          : isLastStory ? t('tutorial.start') : t('tutorial.next');
        if (step.dialogue_npc_id) {
          const later = document.createElement('button');
          later.type = 'button';
          later.className = 'sea-guide-skip';
          later.textContent = t('tutorial.story.close');
          later.addEventListener('click', closeStoryConversation);
          btns.append(later);
        }
        nextBtn.addEventListener('click', () => tutorialStore.advance(false));
        btns.append(nextBtn);

        foot.append(hint, btns);
        storyCard.append(head, body, foot);
      } else {
        storyOverlay.style.display = 'none';
      }

      // The opening story begins with a physical character encounter.
      if (storyStep && step && !storyOn) {
        const status = tutorialStore.guideStatus.stepId === step.id ? tutorialStore.guideStatus : undefined;
        const near = !!status?.arrived;
        const offshore = playerProfile.currentSpot.is_offshore;
        const key = [step.id, locale(), near, offshore, 'story-encounter'].join('|');
        guideCard.style.display = 'block';
        if (guideCardKey !== key) {
          guideCardKey = key;
          guideCard.dataset.step = step.id;
          guideCard.replaceChildren();
          const top = document.createElement('div');
          top.className = 'sea-guide-top';
          const kicker = document.createElement('div');
          kicker.className = 'sea-guide-kicker';
          kicker.textContent = t('tutorial.journey.title');
          const skipBtn = document.createElement('button');
          skipBtn.type = 'button';
          skipBtn.className = 'sea-guide-skip';
          skipBtn.textContent = t('tutorial.skip');
          skipBtn.onclick = () => tutorialStore.skip();
          top.append(kicker, skipBtn);
          const title = document.createElement('div');
          title.className = 'sea-guide-title';
          title.textContent = t('tutorial.story.meet');
          const objective = document.createElement('div');
          objective.className = 'sea-guide-objective';
          objective.textContent = t(offshore ? 'tutorial.guide.return_harbor'
            : near ? 'tutorial.story.meet_ready' : 'tutorial.story.meet_objective');
          const keys = document.createElement('div');
          keys.className = 'sea-guide-keys';
          if (!offshore && near) {
            keys.append(makeLinkBtn(t('tutorial.story.talk_prompt'), requestStoryTalk, true));
          } else if (!offshore) {
            for (const label of ['W', 'A', 'S', 'D']) {
              const cap = document.createElement('kbd');
              cap.className = 'sea-keycap';
              cap.textContent = label;
              keys.append(cap);
            }
          }
          guideCard.append(top, title, objective, keys);
        }
        if (status?.navigationVisible && !near && !offshore) {
          const angle = status.relAngleDeg;
          guideMarker.style.display = 'block';
          guideMarker.style.left = `${50 + Math.max(-21, Math.min(21, angle / 90 * 21))}%`;
          guideMarker.dataset.aligned = String(status.aligned);
          markerIcon.textContent = status.aligned ? '◆' : Math.abs(angle) >= 125 ? '↶' : angle < 0 ? '‹' : '›';
          markerDistance.textContent = `${status.distanceM.toFixed(1)} m`;
        }
      // 固定任务内容只在任务、语言或指导阶段变化时重建；方向标记独立刷新。
      } else if (mode === 'fishing' && step && step.kind !== 'story') {
        const status = tutorialStore.guideStatus.stepId === step.id ? tutorialStore.guideStatus : undefined;
        const isCastStep = step.guide_mode === 'cast';
        const summaryKey = status?.returnToHarbor ? 'tutorial.guide.return_harbor'
          : status?.atApproach && step.approach_summary_key ? step.approach_summary_key
          : status?.arrived && step.arrived_summary_key ? step.arrived_summary_key
          : isCastStep ? 'tutorial.coach.aim' : step.summary_key;
        guideCard.style.display = 'block';
        const voyage = step.target_spot_id ? voyageGoal(playerProfile.snapshot, step.target_spot_id) : null;
        const voyageKey = voyage ? [voyage.spot.id, voyage.unlocked, voyage.coins, voyage.albumCount,
          voyage.lineReady, voyage.rodReady, playerProfile.snapshot.fishHold.length, playerProfile.currentSpot.id].join('|') : '';
        const key = [step.id, locale(), summaryKey, fishingLineOut && isCastStep, voyageKey].join('|');
        if (key !== guideCardKey) {
          const detailsWereOpen = guideCard.dataset.step === step.id && (guideCard.querySelector('details')?.open ?? false);
          guideCardKey = key;
          guideCard.dataset.step = step.id;
          guideCard.replaceChildren();

          const { index, total } = tutorialStore.taskProgress;
          const top = document.createElement('div');
          top.className = 'sea-guide-top';
          const kicker = document.createElement('div');
          kicker.className = 'sea-guide-kicker';
          kicker.textContent = t('tutorial.journey.title') + '  ' + index + '/' + total;
          const skipBtn = document.createElement('button');
          skipBtn.type = 'button';
          skipBtn.className = 'sea-guide-skip';
          skipBtn.textContent = t('tutorial.skip');
          skipBtn.addEventListener('click', () => tutorialStore.skip());
          top.append(kicker, skipBtn);

          const progress = document.createElement('div');
          progress.className = 'sea-guide-progress';
          progress.setAttribute('role', 'progressbar');
          progress.setAttribute('aria-label', t('tutorial.journey.title'));
          progress.setAttribute('aria-valuemin', '0');
          progress.setAttribute('aria-valuemax', String(total));
          progress.setAttribute('aria-valuenow', String(index - 1));
          for (let i = 1; i <= total; i++) {
            const segment = document.createElement('span');
            segment.className = i < index ? 'done' : i === index ? 'active' : '';
            progress.append(segment);
          }

          const title = document.createElement('div');
          title.className = 'sea-guide-title';
          title.textContent = t(step.title_key);
          const objective = document.createElement('div');
          objective.className = 'sea-guide-objective';
          objective.textContent = t(isCastStep && fishingLineOut ? 'tutorial.coach.catch_goal' : summaryKey);
          const keys = document.createElement('div');
          keys.className = 'sea-guide-keys';
          const needsReturn = status?.returnToHarbor;
          if (!isCastStep && !needsReturn && step.guide_mode !== 'none') {
            const labels = status?.arrived || status?.atApproach
              ? [step.kind === 'sail_offshore' ? 'F' : 'E']
              : ['W', 'A', 'S', 'D'];
            for (const label of labels) {
              const cap = document.createElement('kbd');
              cap.className = 'sea-keycap';
              cap.textContent = label;
              keys.append(cap);
            }
          }

          const details = document.createElement('details');
          details.className = 'sea-guide-details';
          details.open = detailsWereOpen;
          const detailsLabel = document.createElement('summary');
          detailsLabel.textContent = t('tutorial.details');
          const body = document.createElement('div');
          body.className = 'sea-guide-body';
          body.textContent = t(step.desc_key);
          details.append(detailsLabel, body);
          if (step.hint_key) {
            const hint = document.createElement('div');
            hint.className = 'sea-guide-hint';
            hint.textContent = t(step.hint_key);
            details.append(hint);
          }
          if (step.speech_key) {
            const again = document.createElement('button');
            again.type = 'button';
            again.className = 'sea-guide-skip';
            again.textContent = t('tutorial.dialogue.replay');
            again.onclick = () => refreshSpeech(true);
            details.append(again);
          }
          guideCard.append(top, progress, title, objective, keys, details);

          if (voyage) guideCard.append(renderVoyagePlan(voyage, true, step.kind !== 'deliver_contract'));

          if (step.quick_action && step.quick_action !== 'none') {
            const actions = document.createElement('div');
            actions.className = 'sea-guide-act';
            if (step.quick_action === 'open_h1') {
              actions.append(makeLinkBtn(t('tutorial.action.open_h1'), () => navigateHarbor('sell_fish'), true));
            } else if (step.quick_action === 'sail_l0') {
              actions.append(makeLinkBtn(t('tutorial.action.sail_l0'), () => departToSpot('spot_l0_reef'), true));
            } else if (step.quick_action === 'open_shop') {
              actions.append(makeLinkBtn(t('harbor.link.go_h3_shop'), () => navigateHarbor('shop_tackle', 'rod'), true));
            } else if (step.quick_action === 'open_contract') {
              actions.append(makeLinkBtn(t('harbor.link.go_h2_contracts'), () => navigateHarbor('contract_manual', 'contracts'), true));
            }
            if (actions.childElementCount) (step.guide_mode === 'none' ? guideCard : details).append(actions);
          }
        }

        if (status && status.navigationVisible !== false && !status.arrived && !status.returnToHarbor &&
          !(isCastStep && fishingLineOut) && (step.show_ground_beacon || step.show_compass_arrow)) {
          const angle = status.relAngleDeg;
          guideMarker.style.display = 'block';
          guideMarker.style.left = `${50 + Math.max(-21, Math.min(21, angle / 90 * 21))}%`;
          guideMarker.dataset.aligned = String(status.aligned);
          markerIcon.textContent = status.aligned ? '◆' : Math.abs(angle) >= 125 ? '↶' : angle < 0 ? '‹' : '›';
          markerDistance.textContent = `${status.distanceM.toFixed(1)} m`;
        }
      } else if (mode === 'fishing' && tutorialStore.showVoyageGoals) {
        const goal = voyageGoal(playerProfile.snapshot);
        if (goal) {
          const key = ['voyage', locale(), goal.spot.id, goal.coins, goal.albumCount, goal.lineReady, goal.rodReady,
            playerProfile.snapshot.fishHold.length, playerProfile.currentSpot.id].join('|');
          guideCard.style.display = 'block';
          if (guideCardKey !== key) {
            guideCardKey = key;
            guideCard.dataset.step = 'voyage';
            guideCard.replaceChildren(renderVoyagePlan(goal, true));
          }
        } else {
          guideCard.style.display = 'none';
          guideCardKey = '';
        }
      } else {
        guideCard.style.display = 'none';
        guideCardKey = '';
      }

      // 3) 新手毕业祝贺浮层
      if (tutorialStore.isCelebrating) {
        celebrateOverlay.style.display = 'flex';
        celebrateCard.textContent = '';
        const h2 = document.createElement('h2');
        h2.textContent = t('tutorial.complete_title');
        const p = document.createElement('p');
        p.textContent = t('tutorial.complete_desc');
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'sea-btn-gold';
        okBtn.textContent = t('harbor.action.close_short');
        okBtn.addEventListener('click', () => tutorialStore.dismissCelebration());
        celebrateCard.append(h2, p, okBtn);
      } else {
        celebrateOverlay.style.display = 'none';
      }
      refreshSpeech();
    };

    const renderAll = () => {
      title.textContent = t('ui.harbor.log');
      subtitle.textContent = `${t('harbor.title')} · ${t('fish.hud.coins')}: ${playerProfile.snapshot.coins} ${t('shop.price.unit')} · ${t('fish.hud.hold')}: ${playerProfile.snapshot.fishHold.length} · ${t('harbor.h2.tab_album')}: ${playerProfile.albumSpeciesCount}/${fishSpeciesRows.length}`;
      renderHeader();
      paintEnvironment();
      renderSpots();
      renderPanelHeader();
      renderBody();
      renderLocale();
      renderTod();
      renderWeather();
      renderTutorial();
    };

    btnReplayGuide.addEventListener('click', () => {
      tutorialStore.restart();
      departToSpot('spot_pier');
    });
    btnReturnSea.addEventListener('click', closeHarbor);
    btnCloseHarbor.addEventListener('click', closeHarbor);
    harborLayer.addEventListener('click', (ev) => {
      if (ev.target === harborLayer) closeHarbor();
    });
    celebrateOverlay.addEventListener('click', (ev) => {
      if (ev.target === celebrateOverlay) tutorialStore.dismissCelebration();
    });

    const onKeyDown = (ev: KeyboardEvent) => {
      const modal = root.dataset.uiModal ?? '';
      if (modal === '' && mode === 'fishing' && playerProfile.currentSpot.is_offshore &&
        !root.dataset.scenic && !root.dataset.environmentDebug && !ev.repeat && !ev.ctrlKey &&
        !ev.altKey && !ev.metaKey && ev.code === `Key${returnKey}`) {
        ev.preventDefault();
        returnToPier();
        return;
      }
      if (modal === 'opening') {
        if (ev.key === 'Escape' && !ev.repeat) {
          ev.preventDefault();
          skipOpening();
        }
        return;
      }
      if (modal === '' && ev.code === 'KeyE' && !ev.repeat && !root.ownerDocument.pointerLockElement &&
        tutorialStore.currentStep?.dialogue_npc_id && !root.dataset.environmentDebug) {
        requestStoryTalk();
        return;
      }
      if (modal === 'npc-menu') {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          closeNpcMenu();
        }
        return;
      }
    if (modal === 'reward' || modal === 'board' || modal === 'depart' || modal === 'museum') return;
      if (modal === 'celebrate') {
        // The Space press that dismisses the catch must finish before dismissing the voyage celebration.
        if (ev.defaultPrevented || (ev.code === 'Space' && root.dataset.suppressCast === '1')) return;
        if (ev.key === 'Escape' || ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          ev.stopPropagation();
          tutorialStore.dismissCelebration();
        }
        return;
      }
      if (modal === 'harbor') {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          closeHarbor();
        }
        return;
      }
      if (modal === 'story') {
        if (ev.key === 'Escape') {
          ev.preventDefault();
          closeStoryConversation();
        } else if ((ev.key === 'Enter' || ev.key === ' ') && !ev.repeat) {
          ev.preventDefault();
          ev.stopPropagation();
          tutorialStore.advance(false);
        }
      }
    };

    btnContracts.addEventListener('click', () => navigateHarbor('contract_manual', 'contracts'));
    btnManual.addEventListener('click', () => navigateHarbor('contract_manual', 'manual'));
    btnScenic.addEventListener('click', triggerScenicMode);
    toHarbor.addEventListener('click', () => {
      if (playerProfile.currentSpot.is_offshore) returnToPier();
      else navigateHarbor('boat_depart');
    });
    toSea.addEventListener('click', () => {
      const cur = playerProfile.currentSpot;
      const step = tutorialStore.currentStep;
      if (cur.is_offshore) {
        navigateHarbor('boat_depart');
      } else if (step?.kind === 'sail_offshore' && step.target_spot_id) {
        departToSpot(step.target_spot_id);
      } else if (fishingSpotRows.filter(spot => spot.is_offshore && spot.min_boat_tier <= playerProfile.snapshot.boatTier).length === 1) {
        departToSpot('spot_l0_reef');
      } else {
        navigateHarbor('boat_depart');
      }
    });

    // ── NPC 二级交互菜单（靠近鲜鱼回收店 / 渔具店老板按 E 弹出） ──
    const npcMenu = document.createElement('div');
    npcMenu.className = 'sea-ui sea-npc-menu';
    const npcMenuCard = document.createElement('div');
    npcMenuCard.className = 'sea-npc-card sea-paper';
    npcMenu.append(npcMenuCard);
    let npcMenuState: { shop: 'tackle' | 'fish_buyer'; level: string } | null = null;

    function closeNpcMenu(): void {
      npcMenuState = null;
      npcMenu.style.display = 'none';
      if (root!.dataset.uiModal === 'npc-menu') root!.dataset.uiModal = '';
    }

    function openNpcMenu(shop: 'tackle' | 'fish_buyer'): void {
      if (mode === 'harbor') return;
      const cur = root!.dataset.uiModal ?? '';
      if (cur !== '' && cur !== 'npc-menu') return;
      npcMenuState = { shop, level: 'root' };
      root!.dataset.uiModal = 'npc-menu';
      root!.ownerDocument.exitPointerLock?.();
      npcMenu.style.display = 'flex';
      renderNpcMenu();
    }

    const npcButton = (label: string, onClick: () => void, primary = false): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = primary ? 'sea-btn primary' : 'sea-btn';
      btn.textContent = label;
      btn.addEventListener('click', onClick);
      return btn;
    };

    function renderNpcMenu(): void {
      if (!npcMenuState) return;
      const { shop, level } = npcMenuState;
      npcMenuCard.textContent = '';
      const head = document.createElement('div');
      head.className = 'sea-npc-head';
      const title = document.createElement('div');
      title.className = 'sea-npc-title';
      title.textContent = t(shop === 'tackle' ? 'npc.menu.title.tackle' : 'npc.menu.title.fish_buyer');
      const closeBtn = npcButton(t('harbor.action.close_short'), closeNpcMenu);
      head.append(title, closeBtn);
      const quote = document.createElement('div');
      quote.className = 'sea-npc-sub';
      const lesson = tutorialStore.currentStep;
      const teaching = (shop === 'tackle' && lesson?.kind === 'equip_gear') ||
        (shop === 'fish_buyer' && lesson?.kind === 'harbor_action');
      quote.textContent = t(teaching && level === 'root'
        ? (shop === 'tackle' ? 'tutorial.dialogue.upgrade' : 'tutorial.dialogue.sell')
        : (shop === 'tackle' ? 'harbor.npc.liu' : 'harbor.npc.han'));
      const body = document.createElement('div');
      const actions = document.createElement('div');
      actions.className = 'sea-npc-actions';
      npcMenuCard.append(head, quote, body, actions);

      const withBack = (): void => {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end';
        wrap.append(
          npcButton(t('npc.menu.back'), () => { npcMenuState = { shop, level: 'root' }; renderNpcMenu(); }),
          npcButton(t('npc.menu.leave'), closeNpcMenu),
        );
        actions.append(wrap);
      };

      if (level === 'root') {
        const hint = document.createElement('div');
        hint.style.cssText = 'font-size:13px;opacity:.85;margin-bottom:10px';
        hint.textContent = shop === 'tackle' ? `${t('npc.menu.hint')} · ${t('npc.menu.tackle.desc')}` : t('npc.menu.hint');
        const list = document.createElement('div');
        list.className = 'sea-npc-list';
        if (shop === 'tackle') {
          for (const sub of SUB_TABS) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'sea-npc-choice';
            b.textContent = t(`shop.sub.${sub}`);
            b.addEventListener('click', () => { npcMenuState = { shop, level: sub }; renderNpcMenu(); });
            list.append(b);
          }
        } else {
          const b1 = document.createElement('button');
          b1.type = 'button'; b1.className = 'sea-npc-choice'; b1.textContent = t('npc.menu.fish.sell');
          b1.addEventListener('click', () => { npcMenuState = { shop, level: 'sell' }; renderNpcMenu(); });
          const b2 = document.createElement('button');
          b2.type = 'button'; b2.className = 'sea-npc-choice'; b2.textContent = t('npc.menu.prices');
          b2.addEventListener('click', () => { npcMenuState = { shop, level: 'prices' }; renderNpcMenu(); });
          list.append(b1, b2);
        }
        body.append(hint, list);
        const leaveWrap = document.createElement('div');
        leaveWrap.style.cssText = 'display:flex;justify-content:flex-end;gap:8px';
        leaveWrap.append(npcButton(t('npc.menu.leave'), closeNpcMenu));
        actions.append(leaveWrap);
        return;
      }

      if (shop === 'fish_buyer' && level === 'prices') {
        const table = document.createElement('div');
        table.style.cssText = 'display:flex;flex-direction:column;gap:8px;font-size:15px';
        (['1', '2', '3', '4'] as const).forEach((n, idx) => {
          const row = document.createElement('div');
          row.style.cssText = 'display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--sea-line)';
          const name = document.createElement('span');
          name.textContent = t(`harbor.fish_buyer.row${n}_name`);
          const price = document.createElement('span');
          price.textContent = t(`harbor.fish_buyer.row${n}_price`);
          price.style.color = idx === 3 ? 'var(--sea-gold)' : 'var(--sea-seafoam)';
          price.style.fontWeight = '700';
          row.append(name, price);
          table.append(row);
        });
        body.append(table);
        withBack();
        return;
      }

      if (shop === 'fish_buyer' && level === 'sell') {
        const hold = playerProfile.snapshot.fishHold;
        const total = hold.reduce((sum, f) => sum + f.valueCoins, 0);
        if (hold.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'sea-empty';
          empty.textContent = t('npc.menu.fish.empty');
          body.append(empty);
        } else {
          const top = document.createElement('div');
          top.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px';
          const summary = document.createElement('div');
          summary.textContent = `${t('harbor.h1.total')}: ${total} ${t('shop.price.unit')} (${hold.length})`;
          top.append(summary, npcButton(`${t('harbor.h1.sell_all')} (+${total})`, () => {
            playerProfile.sellAllFish();
            tutorialStore.onEvent('harbor_action');
            renderNpcMenu();
          }, true));
          const reservedContract = contractToReserve();
          if (reservedContract && hold.length > Math.min(playerProfile.contractMatchingFish(reservedContract).length, reservedContract.count)) {
            const reserveRow = document.createElement('div');
            reserveRow.className = 'sea-guide-navrow';
            const label = document.createElement('span');
            label.textContent = t(reservedContract.title_key);
            reserveRow.append(label, npcButton(t('harbor.h1.sell_surplus'), () => {
              if (playerProfile.sellSurplusForContract(reservedContract.id) > 0) tutorialStore.onEvent('harbor_action');
              renderNpcMenu();
            }, false));
            body.append(reserveRow);
          }
          const table = document.createElement('table');
          table.className = 'sea-table';
          const headRow = document.createElement('tr');
          for (const k of ['shop.col.name', 'fish.caught.grade', 'fish.caught.weight', 'fish.caught.value', 'shop.col.action']) {
            const th = document.createElement('th');
            th.textContent = t(k);
            headRow.append(th);
          }
          table.append(headRow);
          for (const item of hold) {
            const sp = GameConfig.fishSpecies[item.fishId];
            const tr = document.createElement('tr');
            const cName = document.createElement('td');
            cName.textContent = sp ? t(sp.name_key) : item.fishId;
            const cGrade = document.createElement('td');
            cGrade.textContent = item.grade;
            const cWeight = document.createElement('td');
            cWeight.textContent = `${item.weightKg.toFixed(2)} kg`;
            const cVal = document.createElement('td');
            cVal.className = 'price';
            cVal.textContent = `${item.valueCoins} ${t('shop.price.unit')}${item.premiumMultiplier > 1.01 ? ` (×${item.premiumMultiplier.toFixed(2)})` : ''}`;
            const cAct = document.createElement('td');
            cAct.append(npcButton(t('harbor.h1.sell_one'), () => {
              playerProfile.sellFish(item.uid);
              tutorialStore.onEvent('harbor_action');
              renderNpcMenu();
            }));
            tr.append(cName, cGrade, cWeight, cVal, cAct);
            table.append(tr);
          }
          body.append(top, table);
        }
        withBack();
        return;
      }

      if (shop === 'tackle') {
        const snap = playerProfile.snapshot;
        const rows = shopItems.filter((item) => item.tab === 'tackle' && item.sub_tab === level);
        const table = document.createElement('table');
        table.className = 'sea-table';
        const headRow = document.createElement('tr');
        for (const col of ['shop.col.name', 'shop.col.price', 'shop.col.effect', 'shop.col.action']) {
          const th = document.createElement('th');
          th.textContent = t(col);
          headRow.append(th);
        }
        table.append(headRow);
        for (const item of rows) {
          const tr = document.createElement('tr');
          const name = document.createElement('td');
          const stock = item.sub_tab === 'bait' ? (snap.baitStock[item.id] ?? 0) : 0;
          name.textContent = item.sub_tab === 'bait' && stock > 0 ? `${t(item.name_key)} (${stock})` : t(item.name_key);
          const price = document.createElement('td');
          price.className = 'price';
          price.textContent = item.coin_price === 0 ? '—' : `${item.coin_price} ${t('shop.price.unit')}`;
          const desc = document.createElement('td');
          desc.className = 'desc';
          desc.textContent = t(`shop.desc.${item.id}`);
          const actTd = document.createElement('td');
          const wrap = document.createElement('div');
          wrap.className = 'sea-btn-row';
          const owned = snap.ownedIds.includes(item.id);
          const equipped = snap.equippedRodId === item.id || snap.equippedLineId === item.id;
          const canAfford = snap.coins >= item.coin_price;
          if (item.sub_tab === 'bait') {
            if (stock > 0) {
              const isActiveBait = snap.equippedBaitId === item.id;
              const useBtn = npcButton(isActiveBait ? t('shop.action.active_bait') : t('shop.action.select_bait'), () => {
                playerProfile.selectBait(item.id);
                fishingHud.syncTackle();
                renderNpcMenu();
              }, !isActiveBait);
              useBtn.disabled = isActiveBait;
              wrap.append(useBtn);
            }
            const buyBtn = npcButton(canAfford ? t('shop.action.buy_pack') : t('shop.action.need_coins'), () => {
              const res = buyOrEquip(item.id);
              if (res.ok) renderNpcMenu();
            }, canAfford);
            buyBtn.disabled = !canAfford;
            wrap.append(buyBtn);
          } else if (equipped) {
            const eq = npcButton(t('shop.action.equipped'), () => {}, false);
            eq.disabled = true;
            wrap.append(eq);
          } else if (owned) {
            wrap.append(npcButton(t('shop.action.equip'), () => {
              const res = buyOrEquip(item.id);
              if (res.ok) renderNpcMenu();
            }, true));
          } else {
            const buyBtn = npcButton(canAfford ? t('shop.action.buy') : t('shop.action.need_coins'), () => {
              const res = buyOrEquip(item.id);
              if (res.ok) renderNpcMenu();
            }, canAfford);
            buyBtn.disabled = !canAfford;
            wrap.append(buyBtn);
          }
          actTd.append(wrap);
          tr.append(name, price, desc, actTd);
          table.append(tr);
        }
        body.append(table);
        withBack();
      }
    }

    const offLocale = onLocaleChange(() => {
      renderAll();
      if (openingActive && openingShotId) showOpeningShot(openingShotId);
      if (npcMenuState) renderNpcMenu();
    });
    const offProfile = playerProfile.subscribe(renderAll);
    const offTutorial = tutorialStore.subscribe(renderTutorial);

    ctx.provide('seaGameMode', { get mode() { return mode; }, setMode });
    ctx.effect(() => {
      const doc = root.ownerDocument;
      root.classList.add('sea-theme');
      root.append(style, hud, guideCard, guideMarker, taskDone, harborLayer, storyOverlay, storySpeech, celebrateOverlay, npcMenu, openingOverlay);
      doc.addEventListener('keydown', onKeyDown);
      doc.addEventListener('visibilitychange', scheduleOpeningStart);
      guidePort?.addEventListener('message', onGuideFishingState);
      guidePort?.start();
      const speechObserver = new MutationObserver(() => {
        if (tutorialStore.isCelebrating && (root.dataset.uiModal ?? '') === '') renderTutorial();
        refreshSpeech();
        maybeStartOpening();
      });
      speechObserver.observe(root, { attributes: true, attributeFilter: ['data-ui-modal', 'data-scenic'] });
      renderAll();
      setMode(mode);
      const unmountMovement = mountMovementCapture(root, guidePort, ctx.gameHost?.controlMode);
      const unmountEnvironmentDebug = mountEnvironmentDebug(root, ctx.gameHost!);
      return () => {
        unmountEnvironmentDebug();
        unmountMovement();
        if (scenicTimer !== undefined) clearTimeout(scenicTimer);
        doc.removeEventListener('keydown', onKeyDown);
        doc.removeEventListener('visibilitychange', scheduleOpeningStart);
        guidePort?.removeEventListener('message', onGuideFishingState);
        offLocale();
        offProfile();
        offTutorial();
        style.remove();
        root.classList.remove('sea-theme');
        hud.remove();
        guideCard.remove();
        guideMarker.remove();
        if (taskDoneTimer !== undefined) clearTimeout(taskDoneTimer);
        taskDone.remove();
        harborLayer.remove();
        speechObserver.disconnect();
        cancelOpeningStart();
        if (openingFinishTimer !== undefined) clearTimeout(openingFinishTimer);
        openingOverlay.remove();
        hideSpeech();
        storySpeech.remove();
        storyOverlay.remove();
        celebrateOverlay.remove();
        npcMenu.remove();
      };
    }, 'sea-ui');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.ui,
  build: () =>
    ok({
      'plugin/ui': {
        kind: 'plugin',
        module: { specifier: './shell.pack.ts', export: 'uiShell' },
      },
    }),
});
