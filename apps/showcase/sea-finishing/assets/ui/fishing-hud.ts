import type { GameHost } from '@forgeax/engine/app';
import {
  fishSpeciesRows,
  fishingContractRows,
  fishingSpotRows,
  GameConfig,
  shopCatalogRows,
  type GameMode,
} from '../shared/game-config.ts';
import {
  type CatchSizeStanding,
  type CaughtFishEvent,
  type FishingSnapshot,
  type HarborPanelKind,
  type SeaMessage,
  type TackleSync,
} from '../shared/fishing-channel.ts';
import { rodAttributeChanges } from '../shared/rod-attributes.ts';
import { onLocaleChange, t } from '../shared/i18n.ts';
import { gradeRank, playerProfile } from '../shared/player-profile.ts';
import { tutorialStore } from '../shared/tutorial-store.ts';
import { onSkyPhaseChange } from '../shared/sky-look.ts';
import { onWeatherChange } from '../shared/weather.ts';
import { voyageConfig } from '../shared/harbor-departure.ts';
import { seaIcon } from './sea-icons.ts';

const REWARD_LOCK_MS = 3000;

export type HarborNavigateHandler = (
  panelKind: HarborPanelKind,
  subTab?: string,
) => void;

export type FishingHudHandle = {
  setMode: (next: GameMode) => void;
  sailToSpot: (spotId: string) => void;
  beginDeparture: (spotId: string) => void;
  setScenicHidden: (hidden: boolean) => void;
  syncTackle: () => void;
  buyOrEquipShopItem: (id: string) => ReturnType<typeof playerProfile.buyOrEquipShopItem>;
  syncGuide: () => void;
  openMuseum: () => void;
  mount: () => () => void;
};

export type NpcInteractShop = 'tackle' | 'fish_buyer';

export function createFishingHud(host: GameHost, onNavigateHarbor?: HarborNavigateHandler, onNpcInteract?: (shop: NpcInteractShop) => void): FishingHudHandle {
  const root = host.uiRoot!;
  const doc = root.ownerDocument;
  const port = host.presentationPort ?? host.port;
  if (!port) throw new Error('Fishing HUD requires host message port');

  // 底部中央：钓鱼实况 + 三色张力条（居中避开左下角 SEA/TOD 调试栏）
  const hud = doc.createElement('div');
  hud.dataset.fishingHud = '';
  hud.className = 'sea-paper sea-note';
  hud.style.cssText =
    'position:fixed;left:50%;bottom:11%;transform:translateX(-50%);width:min(510px,calc(100vw - 48px));padding:12px 18px;box-sizing:border-box;background:var(--sea-paper-surface);border-left:4px double var(--sea-paper-binding);border-bottom:1px solid var(--sea-border);color:var(--sea-text);font:16px/1.45 var(--sea-font);pointer-events:none;text-align:center;z-index:6';
  const coach = doc.createElement('div');
  coach.className = 'sea-fishing-coach';
  const coachKeys = doc.createElement('div');
  coachKeys.className = 'sea-coach-keycaps';
  const coachText = doc.createElement('span');
  coach.append(coachKeys, coachText);
  let coachSignature = '';
  const status = doc.createElement('div');
  status.style.cssText = 'font:700 22px/1.35 var(--sea-display);letter-spacing:.03em';
  const behaviorHint = doc.createElement('div');
  behaviorHint.style.cssText = 'font-size:15px;margin-top:6px;font-weight:650';
  const landLabel = doc.createElement('div');
  landLabel.style.cssText = 'font-size:15px;font-weight:650;margin-top:8px;color:var(--sea-seafoam)';
  const landWrap = doc.createElement('div');
  landWrap.style.cssText = 'position:relative;height:9px;margin:6px 0 4px;border-radius:999px;background:var(--sea-track);overflow:hidden';
  const landFill = doc.createElement('div');
  landFill.style.cssText = 'height:100%;width:0%;background:var(--sea-seafoam)';
  landWrap.append(landFill);
  const rhythmHud = doc.createElement('aside');
  rhythmHud.dataset.fishingRhythm = '';
  rhythmHud.className = 'sea-paper sea-note';
  rhythmHud.hidden = true;
  const rhythmHint = doc.createElement('div');
  rhythmHint.style.cssText = 'font-size:16px;font-weight:700;color:var(--sea-ink);margin:0';
  const rhythmTrack = doc.createElement('div');
  rhythmTrack.style.cssText = 'position:relative;height:48px;margin:6px 0 10px;border-radius:24px;background:var(--sea-panel-alt);border:1px solid var(--sea-border)';
  const rhythmZone = doc.createElement('div');
  rhythmZone.style.cssText = 'position:absolute;top:0;height:100%;transform:translateX(-50%);background:var(--sea-seafoam-soft);border-left:1px solid var(--sea-seafoam-line);border-right:1px solid var(--sea-seafoam-line);pointer-events:none';
  const rhythmTarget = doc.createElement('div');
  rhythmTarget.style.cssText = 'position:absolute;top:50%;transform:translate(-50%,-50%);width:36px;height:36px;display:grid;place-items:center;border:2px solid var(--sea-gold);border-radius:50%;font-weight:800;color:var(--sea-gold-bright);background:var(--sea-button);z-index:2';
  const rhythmOrb = doc.createElement('div');
  rhythmOrb.style.cssText = 'position:absolute;top:50%;width:42px;height:42px;box-sizing:border-box;transform:translate(-50%,-50%);border:3px solid var(--sea-gold-bright);border-radius:50%;background:transparent;box-shadow:0 0 8px 2px var(--sea-gold-line);pointer-events:none;z-index:3';
  rhythmTrack.append(rhythmZone, rhythmTarget, rhythmOrb);
  const rhythmTimer = doc.createElement('div');
  rhythmTimer.style.cssText = 'height:5px;margin:0;border-radius:4px;background:var(--sea-track);overflow:hidden';
  const rhythmTimeFill = doc.createElement('div');
  rhythmTimeFill.style.cssText = 'height:100%;background:var(--sea-gold)';
  rhythmTimer.append(rhythmTimeFill);
  const judgementFlash = doc.createElement('div');
  judgementFlash.className = 'sea-paper sea-fight-judgement';
  judgementFlash.style.cssText = 'position:fixed;left:50%;top:calc(var(--sea-fight-rhythm-y) - var(--sea-fight-judgement-offset));transform:translateX(-50%);font:700 26px/1.2 var(--sea-display);letter-spacing:.05em;pointer-events:none;opacity:0;padding:3px 9px;background:var(--sea-panel-solid);border-bottom:1px solid var(--sea-border);box-shadow:var(--sea-note-shadow);z-index:9;white-space:nowrap';
  judgementFlash.hidden = true;
  const judgementRing = doc.createElement('div');
  judgementRing.style.cssText = 'position:absolute;left:50%;top:-32px;width:46px;height:46px;box-sizing:border-box;border:3px solid currentColor;border-radius:50%;pointer-events:none;opacity:0';
  let lastJudgementId = 0;
  let flashAnimation: Animation | undefined;
  let ringAnimation: Animation | undefined;
  const tensionLabel = doc.createElement('div');
  tensionLabel.style.cssText = 'font-size:14px;font-weight:650;margin-top:8px;color:var(--sea-gold-bright)';
  const meterWrap = doc.createElement('div');
  meterWrap.style.cssText = 'position:relative;height:8px;margin:7px 0 6px;background:var(--sea-track);overflow:hidden';
  const meterFill = doc.createElement('div');
  meterFill.style.cssText = 'height:100%;width:0%;background:var(--sea-seafoam);transition:width .05s linear,background-color .1s';
  meterWrap.append(meterFill);
  const detail = doc.createElement('div');
  detail.style.cssText = 'font-size:12px;color:var(--sea-muted)';
  hud.append(coach, status, behaviorHint, landLabel, landWrap, tensionLabel, meterWrap, detail);
  rhythmHud.append(rhythmHint, rhythmTrack, rhythmTimer, judgementRing);

  // 右下装备手账：钓点快捷出海 + 鱼竿 / 挂饵切换
  const picker = doc.createElement('section');
  picker.dataset.gearPicker = '';
  picker.className = 'sea-paper sea-note';
  picker.style.cssText =
    'position:fixed;right:24px;bottom:47px;width:min(266px,42vw);max-height:min(53vh,420px);overflow:auto;padding:11px 14px;box-sizing:border-box;background:var(--sea-paper-surface);border:1px solid var(--sea-border);color:var(--sea-text);font:12px/1.45 var(--sea-font);pointer-events:auto;z-index:3';

  // 顶部中央提示横幅：抵达钓点 / 起鱼渔获卡 / 断线提示
  const toast = doc.createElement('div');
  toast.dataset.catchToast = '';
  toast.className = 'sea-paper sea-note';
  toast.style.cssText =
    'display:none;position:fixed;left:50%;top:64px;transform:translateX(-50%);min-width:280px;max-width:min(420px,calc(100vw - 32px));padding:12px 18px;background:var(--sea-paper-surface);border-left:3px solid var(--sea-paper-binding);color:var(--sea-text);font:13px/1.55 var(--sea-font);pointer-events:none;text-align:center;z-index:4';

  const rodNotice = doc.createElement('aside');
  rodNotice.className = 'sea-ui sea-paper sea-note sea-rod-notice';
  rodNotice.dataset.rodNotice = '';
  rodNotice.setAttribute('role', 'status');
  rodNotice.hidden = true;

  const boardPrompt = doc.createElement('button');
  boardPrompt.type = 'button';
  boardPrompt.dataset.boardPrompt = '';
  boardPrompt.className = 'sea-paper sea-note';
  boardPrompt.style.cssText = 'display:none;position:fixed;left:50%;bottom:24%;transform:translateX(-50%);z-index:12;padding:8px 15px;border-bottom:2px solid var(--sea-gold-line);background:var(--sea-paper-surface);color:var(--sea-gold-bright);font:600 14px/1.4 var(--sea-font);cursor:pointer';
  const interactPrompt = doc.createElement('div');
  interactPrompt.dataset.interactPrompt = '';
  interactPrompt.className = 'sea-paper sea-note';
  interactPrompt.style.cssText = 'display:none;position:fixed;left:50%;bottom:30%;transform:translateX(-50%);z-index:12;padding:7px 12px;border-left:2px solid var(--sea-paper-binding);background:var(--sea-panel-solid);color:var(--sea-text);font:600 14px/1.4 var(--sea-font);pointer-events:none;text-align:center';
  const boardPicker = doc.createElement('div');
  boardPicker.style.cssText = 'display:none;position:fixed;inset:0;z-index:66;background:var(--sea-backdrop);pointer-events:auto';
  const boardCard = doc.createElement('div');
  boardCard.className = 'sea-paper sea-note';
  boardCard.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);box-sizing:border-box;width:min(520px,92vw);padding:25px 28px 20px;background:var(--sea-paper-surface);border-left:9px double var(--sea-paper-binding);color:var(--sea-white);text-align:left';
  const boardTitle = doc.createElement('div');
  boardTitle.style.cssText = 'font:700 25px/1.3 var(--sea-display);letter-spacing:.04em;color:var(--sea-gold-bright)';
  const boardList = doc.createElement('div');
  boardList.style.cssText = 'display:flex;flex-direction:column;gap:10px;margin-top:16px';
  const boardCancel = doc.createElement('button');
  boardCancel.type = 'button';
  boardCancel.style.cssText = 'margin-top:14px;padding:8px 18px;border-radius:var(--sea-radius-panel);border:1px solid var(--sea-border);background:transparent;color:var(--sea-muted);font:700 16px/1.2 var(--sea-font);cursor:pointer';
  boardCard.append(boardTitle, boardList, boardCancel);
  boardPicker.append(boardCard);
  const voyageFade = doc.createElement('div');
  voyageFade.dataset.voyageFade = '';
  // Cover the engine status strip during the cut, but keep the startup and error screens above it.
  voyageFade.style.cssText = 'position:fixed;inset:0;background:#000;z-index:2147483645;pointer-events:none;opacity:0';
  const arrivalCaption = doc.createElement('div');
  arrivalCaption.className = 'sea-paper sea-note';
  arrivalCaption.style.cssText = 'display:none;position:fixed;left:50%;top:16%;transform:translateX(-50%);z-index:76;padding:14px 28px;background:var(--sea-paper-surface);border-left:4px solid var(--sea-paper-binding);color:var(--sea-white);font:700 27px/1.3 var(--sea-display);letter-spacing:.05em;text-align:center;pointer-events:none';

  const museum = doc.createElement('div');
  museum.style.cssText = 'display:none;position:fixed;inset:0;z-index:72;background:transparent;pointer-events:auto;overflow:auto';
  const museumVeil = doc.createElement('canvas');
  museumVeil.style.cssText = 'position:fixed;inset:0;z-index:0;width:100%;height:100%;pointer-events:none';
  const museumHead = doc.createElement('div');
  museumHead.className = 'sea-paper sea-note';
  museumHead.style.cssText = 'position:sticky;top:0;z-index:2;display:flex;justify-content:space-between;align-items:center;padding:17px 30px;background:var(--sea-paper-surface);border-left:var(--sea-spine-width) double var(--sea-paper-binding);color:var(--sea-ink);font:700 36px/1.25 var(--sea-display);letter-spacing:.055em';
  const museumTitle = doc.createElement('div');
  const museumClose = doc.createElement('button');
  museumClose.type = 'button';
  museumClose.style.cssText = 'padding:8px 14px;border-radius:var(--sea-radius-panel);border:1px solid var(--sea-gold-line);background:transparent;color:var(--sea-gold-bright);font:700 16px/1 var(--sea-font);cursor:pointer';
  museumHead.append(museumTitle, museumClose);
  const museumGrid = doc.createElement('div');
  museumGrid.style.cssText = 'position:relative;z-index:1;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:23px;padding:23px 30px 40px';
  const museumDetail = doc.createElement('div');
  museumDetail.style.cssText = 'display:none;position:fixed;inset:0;z-index:84;background:transparent;pointer-events:auto;cursor:grab;user-select:none;touch-action:none';
  const museumHole = doc.createElement('div');
  museumHole.style.cssText = 'position:absolute;left:50%;top:46%;transform:translate(-50%,-50%);width:min(860px,88vw);height:min(420px,48vh);border:4px solid var(--sea-paper-binding);border-radius:12px;background:linear-gradient(180deg,rgba(150,210,230,.14),rgba(6,30,58,.16));box-shadow:0 0 0 120vmax var(--sea-backdrop),inset 0 18px 0 rgba(210,235,245,.38),inset 0 -22px 0 rgba(30,70,55,.48);pointer-events:none';
  const museumDetailName = doc.createElement('div');
  museumDetailName.className = 'sea-paper sea-note';
  museumDetailName.style.cssText = 'position:absolute;left:50%;top:18px;transform:translateX(-50%);padding:6px 23px;text-align:center;background:var(--sea-paper-surface);border-bottom:1px solid var(--sea-paper-binding);font:700 30px/1.25 var(--sea-display);color:var(--sea-ink);letter-spacing:.06em;pointer-events:none';
  const museumDetailSpin = doc.createElement('div');
  museumDetailSpin.style.cssText = 'position:absolute;left:0;right:0;top:calc(46% + min(226px, 26vh));text-align:center;font:700 18px/1.3 var(--sea-font);letter-spacing:.12em;color:var(--sea-muted);text-shadow:0 2px 8px rgba(0,0,0,.65);pointer-events:none';
  const museumDetailMeta = doc.createElement('div');
  museumDetailMeta.className = 'sea-paper sea-note';
  museumDetailMeta.style.cssText = 'position:absolute;left:50%;bottom:24px;transform:translateX(-50%);padding:8px 15px;background:var(--sea-panel-solid);text-align:center;font:650 17px/1.4 var(--sea-font);color:var(--sea-text);pointer-events:none';
  const museumDetailBack = doc.createElement('button');
  museumDetailBack.type = 'button';
  museumDetailBack.className = 'sea-paper sea-note';
  museumDetailBack.style.cssText = 'position:absolute;right:24px;top:18px;z-index:2;padding:8px 16px;border-radius:var(--sea-radius-panel);border:1px solid var(--sea-gold-line);background:var(--sea-panel);color:var(--sea-gold-bright);font:700 16px/1 var(--sea-font);cursor:pointer';
  museumDetail.append(museumHole, museumDetailName, museumDetailSpin, museumDetailMeta, museumDetailBack);
  museum.append(museumVeil, museumHead, museumGrid);
  let museumVeilFrame = 0;
  const punchMuseumVeil = () => {
    const veilRect = museumVeil.getBoundingClientRect();
    const width = Math.max(1, veilRect.width || doc.documentElement.clientWidth);
    const height = Math.max(1, veilRect.height || doc.documentElement.clientHeight);
    const dpr = doc.defaultView?.devicePixelRatio || 1;
    const pxW = Math.max(1, Math.floor(width * dpr));
    const pxH = Math.max(1, Math.floor(height * dpr));
    if (museumVeil.width !== pxW || museumVeil.height !== pxH) {
      museumVeil.width = pxW;
      museumVeil.height = pxH;
    }
    const ctx = museumVeil.getContext('2d');
    const root = host.uiRoot?.getBoundingClientRect();
    const slots: { id: string; cx: number; cy: number; w: number; h: number }[] = [];
    if (ctx && root && root.width > 1 && root.height > 1) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = GameConfig.uiTheme.note.bookBacking;
      ctx.fillRect(0, 0, width, height);
      ctx.globalCompositeOperation = 'destination-out';
      museum.querySelectorAll('[data-museum-fish]').forEach((node) => {
        const el = node as HTMLElement;
        const rect = el.getBoundingClientRect();
        if (rect.width < 8 || rect.height < 8 || rect.bottom < 0 || rect.top > height) return;
        const vx = rect.left - veilRect.left;
        const vy = rect.top - veilRect.top;
        ctx.fillRect(vx, vy, rect.width, rect.height);
        const id = el.dataset.museumFish;
        if (!id) return;
        slots.push({
          id,
          cx: (rect.left + rect.width / 2 - root.left) / root.width,
          cy: (rect.top + rect.height / 2 - root.top) / root.height,
          w: rect.width / root.width,
          h: rect.height / root.height,
        });
      });
      ctx.globalCompositeOperation = 'source-over';
    }
    send({ type: 'sea/museum-slots', open: true, aspect: root && root.height > 1 ? root.width / root.height : 1.6, slots });
  };
  const tickMuseumVeil = () => {
    if (museum.style.display === 'none') return;
    punchMuseumVeil();
    museumVeilFrame = doc.defaultView?.requestAnimationFrame(tickMuseumVeil) ?? 0;
  };

  const reward = doc.createElement('div');
  reward.dataset.rewardScreen = '';
  reward.style.cssText = 'display:none;position:fixed;inset:0;z-index:80;background:transparent;pointer-events:auto';
  const rewardColumn = doc.createElement('div');
  rewardColumn.className = 'sea-catch-panel sea-paper sea-note';
  const rewardStyles = doc.createElement('style');
  rewardStyles.textContent = `@media (max-width: 700px) {
    .sea-catch-panel { top: auto !important; bottom: 14% !important; right: 4% !important;
      width: 92% !important; padding: 12px !important; gap: 6px !important; }
  }`;
  rewardColumn.style.cssText = 'position:absolute;z-index:2;right:4%;top:16%;width:min(345px,36vw);display:flex;flex-direction:column;align-items:flex-start;gap:12px;padding:25px;box-sizing:border-box;text-align:left;pointer-events:none;border-left:9px double var(--sea-paper-binding);background:var(--sea-paper-surface);box-shadow:var(--sea-book-shadow)';
  const rewardTitle = doc.createElement('div');
  rewardTitle.style.cssText = 'font:700 clamp(19px,2vw,28px)/1.3 var(--sea-display);letter-spacing:.04em;color:var(--sea-gold)';
  const rewardFish = doc.createElement('div');
  rewardFish.style.cssText = 'position:absolute;inset:0;background:radial-gradient(ellipse at 38% 46%,transparent 18%,#07142275 80%);pointer-events:none';
  const rewardSpin = doc.createElement('div');
  rewardSpin.style.cssText = 'position:absolute;left:0;right:0;top:calc(46% + min(188px, 19vh));z-index:2;text-align:center;font:800 20px/1.3 var(--sea-font);letter-spacing:.14em;color:var(--sea-gold-bright);text-shadow:0 2px 8px rgba(0,0,0,.65)';
  const rewardName = doc.createElement('div');
  rewardName.style.cssText = 'font:700 clamp(25px,3vw,38px)/1.2 var(--sea-display);color:var(--sea-white);letter-spacing:.08em';
  const rewardGrade = doc.createElement('div');
  rewardGrade.style.cssText = 'margin-top:4px;font:700 19px/1.3 var(--sea-numbers);color:var(--sea-seafoam);letter-spacing:.12em';
  const rewardHeroes = doc.createElement('div');
  rewardHeroes.style.cssText = 'display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px;width:100%';
  const heroCard = (label: HTMLElement, value: HTMLElement) => {
    const card = doc.createElement('div');
    card.style.cssText = 'min-width:0;padding:10px 0;border-top:1px solid var(--sea-border);border-bottom:1px solid var(--sea-line)';
    label.style.cssText = 'font:650 13px/1.3 var(--sea-font);color:var(--sea-muted)';
    value.style.cssText = 'margin-top:6px;font:650 clamp(20px,2.2vw,32px)/1.1 var(--sea-numbers);color:var(--sea-gold)';
    card.append(label, value);
    rewardHeroes.append(card);
  };
  const lengthLabel = doc.createElement('div');
  const lengthValue = doc.createElement('div');
  const priceLabel = doc.createElement('div');
  const priceValue = doc.createElement('div');
  heroCard(lengthLabel, lengthValue);
  heroCard(priceLabel, priceValue);
  const rewardBadges = doc.createElement('div');
  rewardBadges.style.cssText = 'display:flex;gap:10px;margin-top:16px;flex-wrap:wrap;justify-content:center';
  const rewardRankAll = doc.createElement('div');
  const rewardRankSpecies = doc.createElement('div');
  const rankStyle = 'margin-top:10px;font:800 clamp(24px,3vw,34px)/1.3 var(--sea-font);color:var(--sea-white)';
  rewardRankAll.style.cssText = rankStyle;
  rewardRankSpecies.style.cssText = rankStyle;
  const rewardCount = doc.createElement('div');
  rewardCount.style.cssText = 'position:fixed;left:0;right:0;bottom:72px;text-align:center;font:800 72px/1 var(--sea-font);color:var(--sea-white);text-shadow:0 0 24px rgba(255,196,70,.95);pointer-events:none';
  const rewardHint = doc.createElement('div');
  rewardHint.style.cssText = 'position:fixed;left:0;right:0;bottom:28px;text-align:center;font:800 26px/1.3 var(--sea-font);letter-spacing:.12em;color:var(--sea-gold-bright);pointer-events:none';
  const rewardBottom = doc.createElement('div');
  const rewardNext = doc.createElement('button');
  rewardNext.className = 'sea-paper sea-note';
  rewardNext.type = 'button';
  rewardNext.style.cssText = 'display:none;position:fixed;left:50%;bottom:24px;transform:translateX(-50%);padding:10px 20px;border-radius:var(--sea-radius-panel);border:1px solid var(--sea-gold-line);background:var(--sea-button);color:var(--sea-gold-bright);font:700 16px var(--sea-font);cursor:pointer;pointer-events:auto;z-index:3';
  rewardNext.addEventListener('click', () => {
    if (Date.now() < rewardCloseAt) return;
    const step = tutorialStore.currentStep;
    if (step?.kind !== 'harbor_action' && step?.kind !== 'deliver_contract') return;
    hideSettlement();
    port.postMessage({ type: 'sea/reward-close' } satisfies SeaMessage);
    onNavigateHarbor?.(step.kind === 'harbor_action' ? 'sell_fish' : 'contract_manual', step.kind === 'deliver_contract' ? 'contracts' : undefined);
  });
  rewardBottom.style.cssText = 'display:flex;flex-direction:column;align-items:flex-start;width:100%';
  rewardBottom.append(rewardName, rewardGrade, rewardHeroes, rewardBadges, rewardRankAll, rewardRankSpecies);
  rewardColumn.append(rewardTitle, rewardBottom);
  reward.append(rewardStyles, rewardFish, rewardColumn, rewardSpin, rewardCount, rewardHint, rewardNext);

  let rewardTimer: ReturnType<typeof setInterval> | undefined;
  let rewardCloseAt = 0;
  let rewardOpen = false;

  const hideSettlement = () => {
    if (rewardOpen && host.uiRoot?.dataset.uiModal === 'reward') {
      host.uiRoot.dataset.uiModal = '';
    }
    rewardOpen = false;
    reward.style.display = 'none';
    reward.getAnimations().forEach(animation => animation.cancel());
    rewardColumn.getAnimations().forEach(animation => animation.cancel());
    if (rewardTimer !== undefined) {
      clearInterval(rewardTimer);
      rewardTimer = undefined;
    }
  };

  const paintCountdown = () => {
    const left = Math.max(0, rewardCloseAt - Date.now());
    const step = tutorialStore.currentStep;
    const next = left === 0 && (step?.kind === 'harbor_action' || step?.kind === 'deliver_contract');
    rewardNext.style.display = next ? 'block' : 'none';
    rewardHint.style.bottom = next ? '76px' : '28px';
    if (next) rewardNext.textContent = t(step?.kind === 'harbor_action' ? 'harbor.link.go_h1' : 'harbor.link.go_h2_contracts');
    if (left > 0) {
      const sec = Math.ceil(left / 1000);
      rewardCount.textContent = String(sec);
      rewardHint.textContent = t('fish.reward.close_wait').replace('{sec}', String(sec));
    } else {
      rewardCount.textContent = '';
      rewardHint.textContent = t('fish.inspect');
    }
  };

  const showSettlement = (ev: CaughtFishEvent, standing: CatchSizeStanding) => {
    const species = GameConfig.fishSpecies[ev.fishId] ?? fishSpeciesRows[0]!;
    rewardTitle.textContent = t('fish.reward_title');
    rewardSpin.textContent = t('fish.reward.rotate');
    rewardName.textContent = t(species.name_key);
    rewardGrade.textContent = `${t('fish.caught.grade')} ${ev.grade}`;
    lengthLabel.textContent = t('fish.reward.length');
    priceLabel.textContent = t('fish.reward.price');
    lengthValue.textContent = `${Math.max(1, Math.round(standing.lengthM * 100))} ${t('fish.reward.length_unit')}`;
    priceValue.textContent = `${standing.valueCoins} ${t('shop.price.unit')}`;
    rewardBadges.textContent = '';
    const badges = [
      standing.firstSpecies ? t('fish.reward.first').replace('{bonus}', String(standing.firstCatchBonus)) : '',
      standing.speciesBest && standing.speciesCount > 1 ? t('fish.reward.species_best') : '',
      standing.overallBest && standing.allCount > 1 ? t('fish.reward.overall_best') : '',
    ].filter(Boolean);
    const step = tutorialStore.currentStep;
    if (step?.guide_mode === 'cast' && ev.castLandingXZ) {
      const [x, z] = ev.castLandingXZ;
      const guide = tutorialStore.getGuideSync();
      if (Math.hypot(x - guide.targetPos[0], z - guide.targetPos[2]) > guide.arriveRadiusM) {
        badges.push(t('tutorial.cast_miss'));
      }
    }
    const profile = playerProfile.snapshot;
    const matchingContract = fishingContractRows.find(c => !profile.completedContracts.includes(c.id)
      && c.fish_id === ev.fishId && gradeRank(ev.grade) >= gradeRank(c.min_grade)
      && (GameConfig.fishingSpots[c.spot_id]?.min_boat_tier ?? Infinity) <= profile.boatTier);
    if (matchingContract) {
      badges.push(`${t(matchingContract.title_key)} · ${Math.min(playerProfile.contractMatchingFish(matchingContract).length, matchingContract.count)} / ${matchingContract.count}`);
    }
    for (const text of badges) {
      const badge = doc.createElement('div');
      badge.textContent = text;
      badge.style.cssText = 'padding:5px 9px;border:1px solid var(--sea-gold-line);background:var(--sea-gold-soft);color:var(--sea-gold-bright);font:700 20px/1.2 var(--sea-display)';
      rewardBadges.append(badge);
    }
    rewardRankAll.textContent = t('fish.reward.rank_all').replace('{rank}', String(standing.allRank)).replace('{total}', String(standing.allCount));
    rewardRankSpecies.textContent = t('fish.reward.rank_species').replace('{rank}', String(standing.speciesRank)).replace('{total}', String(standing.speciesCount));
    rewardOpen = true;
    rewardCloseAt = Date.now() + REWARD_LOCK_MS;
    paintCountdown();
    reward.style.display = 'block';
    if (!doc.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      reward.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: 'ease-out' });
      rewardColumn.animate([
        { opacity: 0, transform: 'translateY(18px) scale(.97)' },
        { opacity: 1, transform: 'translateY(0) scale(1)' },
      ], { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
    if (rewardTimer !== undefined) clearInterval(rewardTimer);
    rewardTimer = setInterval(paintCountdown, 100);
  };

  const onRewardKey = (event: KeyboardEvent) => {
    const modal = host.uiRoot?.dataset.uiModal ?? '';
    if (modal === 'museum') {
      if (event.code === 'Escape' || (event.code === 'Space' && !event.repeat)) {
        event.preventDefault();
        event.stopPropagation();
        if (museumDetail.style.display === 'block') closeMuseumDetail();
        else closeMuseum();
      }
      return;
    }
    if (modal === 'board') {
      if (event.code === 'ArrowDown' || event.code === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        if (boardChoices.length === 0) return;
        const dir = event.code === 'ArrowDown' ? 1 : boardChoices.length - 1;
        boardIndex = (boardIndex + dir) % boardChoices.length;
        paintBoardSelection();
        return;
      }
      if (event.code === 'Space' && !event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        const spotId = boardChoices[boardIndex];
        if (spotId) beginDeparture(spotId);
        return;
      }
      if (event.code === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeBoardPicker();
      }
      return;
    }
    if (modal !== 'reward' || event.code !== 'Space' || event.repeat) return;
    if (Date.now() < rewardCloseAt) return;
    event.preventDefault();
    event.stopPropagation();
    if (host.uiRoot) host.uiRoot.dataset.suppressCast = '1';
    hideSettlement();
    port.postMessage({ type: 'sea/reward-close' } satisfies SeaMessage);
  };
  const onCastKeyUp = (event: KeyboardEvent) => {
    if (event.code !== 'Space') return;
    const root = host.uiRoot;
    if (!root || root.dataset.suppressCast !== '1') return;
    if (reward.style.display !== 'none') return;
    root.dataset.suppressCast = '';
  };

  let mode = GameConfig.session.default_game_mode as GameMode;
  let scenicHidden = false;
  let pickerCollapsed = !GameConfig.uiTheme.layout.gearExpanded;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  let last: FishingSnapshot = {
    phase: 'idle',
    blocked: false,
    charge: 0,
    previewCastDistanceM: 0,
    tension: 0,
    distance: 0,
    lineVisible: false,
    spotId: playerProfile.snapshot.currentSpotId,
    fishId: null,
    fishBehavior: 'cruise',
    redZone: false,
    snapped: false,
    forceKgf: 0,
    lineCapacityKgf: 7.09,
    linePe: 1.0,
    fishWeightKg: 0,
    fishGrade: null,
    overloadWarning: false,
    landProgress: 0,
  };

  const send = (message: SeaMessage) => port.postMessage(message);

  const showToast = (htmlNodeBuilder: (el: HTMLElement) => void, durationMs = 4200) => {
    toast.textContent = '';
    htmlNodeBuilder(toast);
    toast.style.display = 'block';
    if (toastTimer !== undefined) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.style.display = 'none';
    }, durationMs);
  };

  const showArrivalBanner = (spotId: string) => {
    const spot = GameConfig.fishingSpots[spotId];
    if (!spot) return;
    showToast((el) => {
      const head = doc.createElement('div');
      head.style.cssText = 'font-size:14px;font-weight:700;color:var(--sea-seafoam)';
      head.textContent = `${t('fish.hud.sail_banner')} · ${t(spot.name_key)}`;
      const sub = doc.createElement('div');
      sub.style.cssText = 'font-size:12px;opacity:.88;margin-top:4px';
      const fishNames = spot.target_fish_ids
        .map((id) => GameConfig.fishSpecies[id])
        .filter((f): f is NonNullable<typeof f> => Boolean(f))
        .slice(0, 4)
        .map((f) => t(f.name_key))
        .join(' / ');
      sub.textContent = `${t('fish.hud.depth')} ${spot.water_depth_m}m · ${t('fish.hud.target')}: ${fishNames}`;
      const clue = doc.createElement('div');
      clue.style.cssText = 'font-size:11px;opacity:.7;margin-top:4px';
      clue.textContent = t(spot.clue_key);
      el.append(head, sub, clue);
    }, 3800);
  };

  const syncTackle = () => {
    const tackle = playerProfile.getTackleSync();
    send({ type: 'sea/tackle', tackle });
  };

  type RodNotice = { kind: 'upgrade' | 'purchase' | 'switch'; before: TackleSync; after: TackleSync } | { kind: 'busy' };
  const rodChange = GameConfig.rodChange;
  let currentRodNotice: RodNotice | null = null;
  let rodNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  const closeRodNotice = () => {
    if (rodNoticeTimer !== undefined) clearTimeout(rodNoticeTimer);
    rodNoticeTimer = undefined;
    currentRodNotice = null;
    rodNotice.getAnimations().forEach(animation => animation.cancel());
    rodNotice.hidden = true;
  };
  const renderRodNotice = (animate = false) => {
    const notice = currentRodNotice;
    if (!notice) return;
    rodNotice.replaceChildren();
    rodNotice.dataset.kind = notice.kind;
    const header = doc.createElement('div');
    header.className = 'sea-rod-notice-head';
    const titleGroup = doc.createElement('div');
    titleGroup.className = 'sea-rod-notice-title';
    const stamp = doc.createElement('span');
    stamp.className = 'sea-rod-notice-stamp';
    stamp.textContent = notice.kind === 'busy' ? '!' : '✓';
    stamp.setAttribute('aria-hidden', 'true');
    const title = doc.createElement('h2');
    title.textContent = t(notice.kind === 'upgrade' ? 'rod.change.upgraded' : notice.kind === 'purchase'
      ? 'rod.change.purchased' : notice.kind === 'switch' ? 'rod.change.equipped' : 'rod.change.busy');
    titleGroup.append(stamp, title);
    const close = doc.createElement('button');
    close.type = 'button';
    close.className = 'sea-rod-notice-close';
    close.textContent = t('harbor.action.close_short');
    close.addEventListener('click', closeRodNotice);
    header.append(titleGroup, close);
    rodNotice.append(header);
    const statRows: HTMLElement[] = [];
    if (notice.kind !== 'busy') {
      const names = doc.createElement('div');
      names.className = 'sea-rod-notice-names';
      const namedRod = (id: string, label: string) => {
        const column = doc.createElement('div');
        const labelEl = doc.createElement('small');
        labelEl.textContent = t(label);
        const name = doc.createElement('strong');
        name.textContent = t(GameConfig.shop[id]!.name_key);
        column.append(labelEl, name);
        return column;
      };
      const arrow = doc.createElement('span');
      arrow.textContent = '→';
      names.append(namedRod(notice.before.rodId, 'rod.change.before'), arrow, namedRod(notice.after.rodId, 'rod.change.after'));
      const rows = doc.createElement('div');
      rows.className = 'sea-rod-notice-rows';
      for (const stat of rodAttributeChanges(notice.before, notice.after)) {
        const row = doc.createElement('div');
        row.className = 'sea-rod-notice-row';
        row.dataset.attribute = stat.key;
        const label = doc.createElement('span');
        label.textContent = t(stat.key);
        const format = (n: number) => stat.digits === 1 ? n.toFixed(1).replace(/\.0$/, '') : n.toFixed(stat.digits);
        const values = doc.createElement('div');
        values.className = 'sea-rod-notice-values';
        const previous = doc.createElement('small');
        previous.textContent = format(stat.before);
        const next = doc.createElement('span');
        next.textContent = ` → ${format(stat.after)}${stat.unit}`;
        values.append(previous, next);
        const delta = Number((stat.after - stat.before).toFixed(stat.digits));
        const difference = doc.createElement('span');
        difference.className = 'sea-rod-notice-delta';
        difference.dataset.direction = delta > 0 ? 'up' : delta < 0 ? 'down' : 'same';
        difference.textContent = delta === 0 ? '—' : `${delta > 0 ? '+' : ''}${format(delta)}${stat.unit}`;
        row.append(label, values, difference);
        rows.append(row);
        statRows.push(row);
      }
      const hint = doc.createElement('p');
      hint.className = 'sea-rod-notice-hint';
      hint.textContent = t('rod.change.drag_hint');
      rodNotice.append(names, rows, hint);
    }
    rodNotice.hidden = false;
    if (animate && !doc.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      rodNotice.animate([{ opacity: 0, marginTop: '12px' }, { opacity: 1, marginTop: '0px' }], { duration: rodChange.notice_enter_ms, easing: 'ease-out' });
      stamp.animate([{ transform: 'scale(.5) rotate(-20deg)', opacity: 0 }, { transform: 'scale(1.1) rotate(5deg)', opacity: 1, offset: .7 }, { transform: 'scale(1) rotate(0)', opacity: 1 }], { duration: rodChange.seal_ms });
      statRows.forEach((row, i) => row.animate([{ opacity: 0, transform: 'translateX(-8px)' }, { opacity: 1, transform: 'translateX(0)' }],
        { duration: rodChange.notice_enter_ms, delay: (i + 1) * rodChange.row_stagger_ms, fill: 'both', easing: 'ease-out' }));
    }
  };
  const showRodNotice = (notice: RodNotice) => {
    closeRodNotice();
    currentRodNotice = notice;
    renderRodNotice(true);
    const seconds = notice.kind === 'upgrade' || notice.kind === 'purchase' ? rodChange.upgrade_notice_seconds : rodChange.switch_notice_seconds;
    rodNoticeTimer = setTimeout(closeRodNotice, seconds * 1000);
  };
  const buyOrEquipShopItem: FishingHudHandle['buyOrEquipShopItem'] = id => {
    const before = playerProfile.getTackleSync();
    const item = GameConfig.shop[id];
    const changesRod = item?.sub_tab === 'rod' && item.id !== before.rodId || item?.sub_tab === 'bundle'
      && item.bundle_items.some(child => GameConfig.shop[child]?.sub_tab === 'rod' && child !== before.rodId);
    if (changesRod && (last.phase !== 'idle' || last.lineVisible)) {
      showRodNotice({ kind: 'busy' });
      return { ok: false, action: 'failed' };
    }
    const result = playerProfile.buyOrEquipShopItem(id);
    if (!result.ok) return result;
    const after = playerProfile.getTackleSync();
    syncTackle();
    if (after.rodId !== before.rodId) {
      const stats = rodAttributeChanges(before, after);
      const upgraded = stats.some(stat => stat.after > stat.before) && stats.every(stat => stat.after >= stat.before);
      showRodNotice({ kind: result.action === 'bought' ? upgraded ? 'upgrade' : 'purchase' : 'switch', before, after });
    }
    return result;
  };

  const syncGuide = () => {
    send({ type: 'sea/guide', guide: tutorialStore.getGuideSync() });
  };

  let arrivalTimer: ReturnType<typeof setTimeout> | undefined;
  let boardNear = false;
  let interactPromptKey: string | null = null;
  let interactAnchor: readonly [number, number] | undefined;
  const paintInteractPrompt = () => {
    if (!interactPromptKey) {
      interactPrompt.textContent = '';
      interactPrompt.style.display = 'none';
      return;
    }
    interactPrompt.textContent = t(interactPromptKey);
    if (interactAnchor) {
      interactPrompt.style.left = `${interactAnchor[0] * 100}%`;
      interactPrompt.style.top = `${interactAnchor[1] * 100}%`;
      interactPrompt.style.bottom = 'auto';
      interactPrompt.style.transform = 'translate(-50%, calc(-100% - 8px))';
      interactPrompt.style.fontSize = '13px';
    } else {
      interactPrompt.style.left = '50%';
      interactPrompt.style.top = 'auto';
      interactPrompt.style.bottom = '30%';
      interactPrompt.style.transform = 'translateX(-50%)';
      interactPrompt.style.fontSize = '14px';
    }
    interactPrompt.style.display = 'block';
  };
  let departing = false;
  let voyagePhase = '';

  const showDepartArrival = (spotId: string) => {
    const spot = GameConfig.fishingSpots[spotId];
    if (!spot) return;
    arrivalCaption.textContent = t('fish.depart.arrived').replace('{name}', t(spot.name_key));
    arrivalCaption.style.display = 'block';
    if (arrivalTimer !== undefined) clearTimeout(arrivalTimer);
    arrivalTimer = setTimeout(() => {
      arrivalCaption.style.display = 'none';
    }, voyageConfig.arrival_caption_seconds * 1000);
  };

  let boardChoices: string[] = [];
  let boardIndex = 0;

  const paintBoardSelection = () => {
    const buttons = boardList.querySelectorAll('button');
    buttons.forEach((node, index) => {
      const btn = node as HTMLElement;
      const on = index === boardIndex;
      btn.style.outline = on ? '3px solid var(--sea-gold)' : 'none';
      btn.style.background = on ? 'var(--sea-gold-soft)' : btn.dataset.locked === '1' ? 'var(--sea-panel-alt)' : 'var(--sea-button)';
    });
  };

  const openBoardPicker = () => {
    if (departing || rewardOpen) return;
    boardPrompt.style.display = 'none';
    boardTitle.textContent = t('fish.board.pick');
    boardCancel.textContent = t('fish.board.cancel');
    boardList.textContent = '';
    boardChoices.length = 0;
    boardIndex = 0;
    const tier = playerProfile.snapshot.boatTier;
    for (const spot of fishingSpotRows) {
      if (!spot.is_offshore) continue;
      const unlocked = tier >= spot.min_boat_tier;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.dataset.locked = unlocked ? '0' : '1';
      btn.textContent = unlocked ? t(spot.name_key) : `${t(spot.name_key)}  T${spot.min_boat_tier}`;
      btn.disabled = !unlocked;
      btn.style.cssText = `padding:12px 14px;border-radius:var(--sea-radius-panel);border:1px solid var(--sea-gold-line);background:${unlocked ? 'var(--sea-button)' : 'var(--sea-panel-alt)'};color:var(--sea-white);font:600 16px/1.4 var(--sea-font);cursor:${unlocked ? 'pointer' : 'default'};opacity:${unlocked ? '1' : '.55'}`;
      if (unlocked) {
        const index = boardChoices.length;
        boardChoices.push(spot.id);
        btn.addEventListener('click', () => beginDeparture(spot.id));
        btn.addEventListener('pointerenter', () => {
          boardIndex = index;
          paintBoardSelection();
        });
      }
      boardList.append(btn);
    }
    if (boardChoices.length === 0) boardIndex = 0;
    boardPicker.style.display = 'block';
    if (host.uiRoot) host.uiRoot.dataset.uiModal = 'board';
    paintBoardSelection();
  };

  const closeBoardPicker = () => {
    boardPicker.style.display = 'none';
    if (host.uiRoot && host.uiRoot.dataset.uiModal === 'board') host.uiRoot.dataset.uiModal = '';
    if (boardNear && !departing) boardPrompt.style.display = 'block';
  };

  const beginDeparture = (spotId: string) => {
    const spot = GameConfig.fishingSpots[spotId];
    if (!spot || departing) return;
    if (playerProfile.snapshot.boatTier < spot.min_boat_tier) return;
    departing = true;
    voyagePhase = '';
    arrivalCaption.style.display = 'none';
    pickerCollapsed = true;
    boardPicker.style.display = 'none';
    boardPrompt.style.display = 'none';
    if (host.uiRoot) host.uiRoot.dataset.uiModal = 'depart';
    scenicHidden = true;
    render();
    voyageFade.style.opacity = '0';
    send({ type: 'sea/depart', spotId });
  };

  boardPrompt.addEventListener('click', () => openBoardPicker());
  boardCancel.addEventListener('click', () => closeBoardPicker());

  let museumFishId: string | null = null;

  const closeMuseumDetail = () => {
    museumDetail.style.display = 'none';
    museum.style.visibility = 'visible';
    museumFishId = null;
    send({ type: 'sea/exhibit', family: null, size: 0 });
    doc.exitPointerLock?.();
    if (museum.style.display !== 'none') punchMuseumVeil();
  };

  const openMuseumDetail = (fishId: string) => {
    const species = GameConfig.fishSpecies[fishId];
    if (!species) return;
    museumFishId = fishId;
    const entry = playerProfile.snapshot.album[fishId];
    const cm = Math.round((entry?.bestLengthM ?? 0) * 100);
    museumDetailName.textContent = t(species.name_key);
    museumDetailSpin.textContent = t('fish.reward.rotate');
    museumDetailBack.textContent = t('harbor.action.close_short');
    museumDetailMeta.textContent = entry
      ? `${t('album.collected')} · ${t('album.my_length').replace('{cm}', String(cm))} · ${t('album.museum_back')}`
      : `${t('album.missing')} · ${t('album.museum_back')}`;
    museum.style.visibility = 'hidden';
    museumDetail.style.display = 'block';
    send({
      type: 'sea/exhibit',
      family: species.mesh_family,
      size: Math.min(1.55, Math.max(0.72, species.base_length_m * 1.35)),
    });
  };
  museumDetailBack.addEventListener('click', (ev) => {
    ev.stopPropagation();
    closeMuseumDetail();
  });

  // 绑定单鱼检视与起鱼结算页的鼠标拖拽 360° 观察 + 滚轮缩放（跨 Worker 实时驱动 3D 鱼转台）
  const bindExhibitDrag = (surface: HTMLElement) => {
    const inspection = GameConfig.fishing.inspection;
    surface.style.touchAction = 'none';
    let dragging = false;
    let pointerId = -1;
    let lastX = 0;
    let lastY = 0;
    surface.addEventListener('pointerdown', (ev: PointerEvent) => {
      if (doc.pointerLockElement || (ev.target as HTMLElement | null)?.closest('button')) return;
      dragging = true;
      pointerId = ev.pointerId;
      lastX = ev.clientX;
      lastY = ev.clientY;
      surface.style.cursor = 'grabbing';
      surface.setPointerCapture?.(ev.pointerId);
      ev.preventDefault();
    });
    surface.addEventListener('pointermove', (ev: PointerEvent) => {
      if (!dragging || ev.pointerId !== pointerId) return;
      const dx = ev.clientX - lastX;
      const dy = ev.clientY - lastY;
      lastX = ev.clientX;
      lastY = ev.clientY;
      if (dx === 0 && dy === 0) return;
      send({ type: 'sea/exhibit-rotate', dyaw: dx * inspection.drag_yaw_rad_per_px, dpitch: dy * inspection.drag_pitch_rad_per_px });
    });
    const endDrag = (ev: PointerEvent) => {
      if (!dragging || ev.pointerId !== pointerId) return;
      dragging = false;
      pointerId = -1;
      surface.style.cursor = 'grab';
      surface.releasePointerCapture?.(ev.pointerId);
    };
    surface.addEventListener('pointerup', endDrag);
    surface.addEventListener('pointercancel', endDrag);
    surface.addEventListener('wheel', (ev: WheelEvent) => {
      ev.preventDefault();
      const dzoom = ev.deltaY < 0 ? inspection.zoom_step : -inspection.zoom_step;
      send({ type: 'sea/exhibit-rotate', dyaw: 0, dpitch: 0, dzoom });
    }, { passive: false });
  };
  bindExhibitDrag(museumDetail);
  reward.style.cursor = 'grab';
  bindExhibitDrag(reward);

  const renderMuseum = () => {
    museumTitle.textContent = t('album.museum');
    museumClose.textContent = t('harbor.action.close_short');
    museumGrid.textContent = '';
    const album = playerProfile.snapshot.album;
    for (const species of fishSpeciesRows) {
      const entry = album[species.id];
      const cm = Math.round((entry?.bestLengthM ?? 0) * 100);
      const card = doc.createElement('button');
      card.type = 'button';
      card.style.cssText = 'display:flex;flex-direction:column;align-items:stretch;gap:0;padding:0;border:3px solid var(--sea-paper-binding);border-bottom:0;background:transparent;color:var(--sea-white);cursor:pointer;overflow:hidden;appearance:none';
      const tank = doc.createElement('div');
      tank.dataset.museumFish = species.id;
      tank.style.cssText = 'width:100%;height:188px;background:linear-gradient(180deg,rgba(120,210,240,.14) 0%,rgba(14,56,88,.08) 72%,rgba(18,68,62,.22) 100%);box-shadow:inset 0 8px 0 rgba(196,238,252,.28),inset 0 -8px 0 rgba(22,64,58,.42),inset 0 0 0 3px rgba(186,222,236,.55)';
      const name = doc.createElement('div');
      name.style.cssText = 'padding:10px 12px 0;font:650 17px/1.3 var(--sea-display);text-align:left';
      name.textContent = t(species.name_key);
      const state = doc.createElement('div');
      state.style.cssText = `padding:5px 12px 11px;text-align:left;font:500 12px/1.3 var(--sea-font);color:${entry ? 'var(--sea-seafoam)' : 'var(--sea-muted)'}`;
      state.textContent = entry ? `${t('album.collected')} · ${t('album.my_length').replace('{cm}', String(cm))}` : t('album.missing');
      const caption = doc.createElement('div');
      caption.className = 'sea-paper sea-note';
      caption.append(name, state);
      card.append(tank, caption);
      card.addEventListener('click', () => openMuseumDetail(species.id));
      museumGrid.append(card);
    }
  };

  const closeMuseum = () => {
    closeMuseumDetail();
    museum.style.display = 'none';
    museum.style.visibility = 'visible';
    if (museumVeilFrame) doc.defaultView?.cancelAnimationFrame(museumVeilFrame);
    museumVeilFrame = 0;
    send({ type: 'sea/museum-slots', open: false, aspect: 1.6, slots: [] });
    if (host.uiRoot?.dataset.uiModal === 'museum') {
      const inHarbor = host.uiRoot.dataset.seaMode === 'harbor';
      host.uiRoot.dataset.uiModal = inHarbor ? 'harbor' : tutorialStore.isCelebrating ? 'celebrate' : '';
    }
    render();
  };

  const openMuseum = () => {
    if (host.uiRoot) host.uiRoot.dataset.uiModal = 'museum';
    renderMuseum();
    museum.style.visibility = 'visible';
    museum.style.display = 'block';
    render();
    punchMuseumVeil();
    if (museumVeilFrame) doc.defaultView?.cancelAnimationFrame(museumVeilFrame);
    museumVeilFrame = doc.defaultView?.requestAnimationFrame(tickMuseumVeil) ?? 0;
    doc.exitPointerLock?.();
  };

  museumClose.addEventListener('click', () => closeMuseum());

  const sailToSpot = (spotId: string, arrival: 'toast' | 'none' = 'toast') => {
    if (!playerProfile.selectSpot(spotId)) return;
    send({ type: 'sea/spot', spotId });
    syncTackle();
    if (arrival === 'toast') showArrivalBanner(spotId);
    const spot = GameConfig.fishingSpots[spotId];
    if (spot?.is_offshore) tutorialStore.onEvent('sailed_offshore', { spotId });
    syncGuide();
    renderGearPicker();
    render();
  };

  const renderGearPicker = () => {
    picker.textContent = '';
    picker.dataset.expanded = String(!pickerCollapsed);
    const snap = playerProfile.snapshot;
    const headRow = doc.createElement('div');
    headRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding-bottom:7px;border-bottom:1px dashed var(--sea-border)';
    const title = doc.createElement('div');
    title.style.cssText = 'display:flex;align-items:center;gap:7px;font:700 19px/1.3 var(--sea-display);color:var(--sea-ink)';
    const titleLabel = doc.createElement('span');
    titleLabel.textContent = t('fish.hud.gear_spots');
    title.append(seaIcon(doc, 'rod'), titleLabel);
    const toggleBtn = doc.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.textContent = pickerCollapsed ? t('fish.hud.expand') : t('fish.hud.collapse');
    toggleBtn.setAttribute('aria-expanded', String(!pickerCollapsed));
    toggleBtn.style.cssText = 'padding:4px 0;border:0;border-bottom:1px solid var(--sea-gold-line);background:transparent;color:var(--sea-gold-bright);font:inherit;font-size:11px;cursor:pointer';
    toggleBtn.addEventListener('click', () => {
      pickerCollapsed = !pickerCollapsed;
      renderGearPicker();
    });
    headRow.append(title, toggleBtn);
    picker.append(headRow);
    if (pickerCollapsed) {
      const rod = GameConfig.shop[snap.equippedRodId];
      const bait = snap.equippedBaitId ? GameConfig.shop[snap.equippedBaitId] : null;
      const summary = doc.createElement('div');
      summary.className = 'sea-gear-summary';
      summary.style.cssText = 'padding-top:8px;display:flex;justify-content:space-between;align-items:center;gap:8px;color:var(--sea-muted);font-size:11px';
      const rodName = doc.createElement('span');
      rodName.textContent = rod ? t(rod.name_key) : t('fish.hud.rod_label');
      const baitName = doc.createElement('span');
      const baitCount = snap.equippedBaitId ? snap.baitStock[snap.equippedBaitId] ?? 0 : 0;
      baitName.textContent = bait ? `${t(bait.name_key).replace(/\s*×\d+/, '')} ×${baitCount}` : t('fish.hud.no_bait');
      summary.append(rodName, baitName);
      picker.append(summary);
      return;
    }

    // 1) 钓点快捷出海切换（未解锁点击直达 H4 船阶升级）
    const spotRow = doc.createElement('div');
    spotRow.style.cssText = 'display:grid;grid-template-columns:36px 1fr;gap:5px;align-items:start;margin-top:4px';
    const spotLbl = doc.createElement('span');
    spotLbl.textContent = t('fish.hud.spot_label');
    spotLbl.style.cssText = 'opacity:.72;padding-top:3px';
    const spotList = doc.createElement('div');
    spotList.style.cssText = 'display:flex;flex-direction:column;gap:0';
    for (const spot of fishingSpotRows) {
      const unlocked = snap.boatTier >= spot.min_boat_tier;
      const active = snap.currentSpotId === spot.id;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.textContent = `${t(spot.name_key)}${unlocked ? '' : ` · T${spot.min_boat_tier}`}`;
      btn.title = unlocked ? t(spot.name_key) : `${t(spot.name_key)} (${t('harbor.h4.locked_boat')} T${spot.min_boat_tier})`;
      btn.setAttribute('aria-pressed', String(active));
      btn.style.cssText = `padding:6px 8px;text-align:left;border:0;border-bottom:1px solid var(--sea-line);border-left:2px solid ${active ? 'var(--sea-gold)' : 'transparent'};background:${active ? 'var(--sea-gold-soft)' : 'transparent'};color:${active ? 'var(--sea-gold-bright)' : 'inherit'};font:inherit;opacity:${unlocked ? '1' : '.62'};cursor:pointer`;
      btn.addEventListener('click', () => {
        if (unlocked) {
          if (spot.id !== snap.currentSpotId) beginDeparture(spot.id);
        } else {
          onNavigateHarbor?.('boat_depart');
        }
      });
      spotList.append(btn);
    }
    spotRow.append(spotLbl, spotList);
    picker.append(spotRow);

    // 2) 已拥有的鱼竿快捷切换 + 直达商店鱼竿栏
    const ownedRods = shopCatalogRows.filter((item) => item.sub_tab === 'rod' && snap.ownedIds.includes(item.id));
    const rodRow = doc.createElement('div');
    rodRow.style.cssText = 'display:grid;grid-template-columns:36px 1fr;gap:5px;align-items:start;margin-top:6px';
    const rodLbl = doc.createElement('span');
    rodLbl.textContent = t('fish.hud.rod_label');
    rodLbl.style.cssText = 'opacity:.72;padding-top:3px';
    const rodList = doc.createElement('div');
    rodList.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap';
    for (const rod of ownedRods) {
      const active = snap.equippedRodId === rod.id;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.textContent = t(rod.name_key);
      btn.setAttribute('aria-pressed', String(active));
      btn.style.cssText = `padding:4px 6px;border:0;border-bottom:1px solid ${active ? 'var(--sea-gold)' : 'var(--sea-line)'};background:${active ? 'var(--sea-gold-soft)' : 'transparent'};color:inherit;font:inherit;cursor:pointer`;
      btn.addEventListener('click', () => {
        buyOrEquipShopItem(rod.id);
        renderGearPicker();
      });
      rodList.append(btn);
    }
    if (onNavigateHarbor) {
      const moreRod = doc.createElement('button');
      moreRod.type = 'button';
      moreRod.textContent = t('fish.hud.open_shop');
      moreRod.style.cssText = 'padding:4px 6px;border:0;border-bottom:1px solid var(--sea-seafoam-line);background:transparent;color:var(--sea-seafoam);font:inherit;cursor:pointer';
      moreRod.addEventListener('click', () => onNavigateHarbor('shop_tackle', 'rod'));
      rodList.append(moreRod);
    }
    rodRow.append(rodLbl, rodList);
    picker.append(rodRow);

    // 3) 鱼饵库存快捷切换 + 直达商店鱼饵栏
    const baits = shopCatalogRows.filter((item) => item.sub_tab === 'bait' && (snap.baitStock[item.id] ?? 0) > 0);
    const baitRow = doc.createElement('div');
    baitRow.style.cssText = 'display:grid;grid-template-columns:36px 1fr;gap:5px;align-items:start;margin-top:6px';
    const baitLbl = doc.createElement('span');
    baitLbl.textContent = t('fish.hud.bait_label');
    baitLbl.style.cssText = 'opacity:.72;padding-top:3px';
    const baitList = doc.createElement('div');
    baitList.style.cssText = 'display:flex;gap:4px;flex-wrap:wrap';
    if (baits.length === 0) {
      const empty = doc.createElement('span');
      empty.textContent = t('fish.hud.no_bait');
      empty.style.cssText = 'font-size:11px;opacity:.62;padding-top:2px';
      baitList.append(empty);
    } else {
      for (const bait of baits) {
        const count = snap.baitStock[bait.id] ?? 0;
        const active = snap.equippedBaitId === bait.id;
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.textContent = `${t(bait.name_key).replace(/\s*×\d+/, '')} ×${count}`;
        btn.setAttribute('aria-pressed', String(active));
        btn.style.cssText = `padding:4px 6px;border:0;border-bottom:1px solid ${active ? 'var(--sea-seafoam)' : 'var(--sea-line)'};background:${active ? 'var(--sea-seafoam-soft)' : 'transparent'};color:inherit;font:inherit;cursor:pointer`;
        btn.addEventListener('click', () => {
          playerProfile.selectBait(bait.id);
          syncTackle();
          renderGearPicker();
        });
        baitList.append(btn);
      }
    }
    if (onNavigateHarbor) {
      const moreBait = doc.createElement('button');
      moreBait.type = 'button';
      moreBait.textContent = t('fish.hud.open_shop');
      moreBait.style.cssText = 'padding:4px 6px;border:0;border-bottom:1px solid var(--sea-seafoam-line);background:transparent;color:var(--sea-seafoam);font:inherit;cursor:pointer';
      moreBait.addEventListener('click', () => onNavigateHarbor('shop_tackle', 'bait'));
      baitList.append(moreBait);
    }
    baitRow.append(baitLbl, baitList);
    picker.append(baitRow);
  };

  const render = () => {
    const visible = mode === 'fishing' && !scenicHidden && museum.style.display === 'none';
    const lesson = tutorialStore.currentStep;
    const castLesson = lesson?.guide_mode === 'cast';
    const returnToHarbor = castLesson && tutorialStore.guideStatus.returnToHarbor;
    const teaching = !!castLesson && (!returnToHarbor || last.lineVisible);
    let castReady = false;
    const showHud = visible && (!lesson || lesson.kind !== 'story' && (teaching || last.lineVisible || last.phase === 'charging'));
    const rhythm = last.phase === 'reeling' ? last.rhythm : undefined;
    hud.hidden = !showHud;
    rhythmHud.hidden = !showHud || !rhythm;
    judgementFlash.hidden = !showHud;
    picker.hidden = !visible;
    hud.dataset.phase = last.phase;
    hud.dataset.teaching = String(teaching);
    coach.hidden = !teaching || !!rhythm && !last.redZone && !last.overloadWarning;
    if (teaching) {
      let instruction = 'tutorial.coach.cast_hold';
      let keys = [t('tutorial.coach.space')];
      switch (last.phase) {
        case 'charging': {
          instruction = 'tutorial.coach.cast_release';
          const target = tutorialStore.guideStatus;
          if (target.stepId === lesson?.id && last.previewCastDistanceM > 0) {
            const range = last.previewCastDistanceM;
            const radius = tutorialStore.getGuideSync().arriveRadiusM;
            const angle = target.relAngleDeg * Math.PI / 180;
            const along = target.distanceM * Math.cos(angle);
            const across = target.distanceM * Math.sin(angle);
            castReady = Math.hypot(along - range, across) <= radius;
            if (castReady) {
              instruction = 'tutorial.coach.cast_now';
            } else if (along - range < 0) {
              instruction = 'tutorial.coach.cast_cancel';
              keys = ['X'];
            } else if (Math.abs(across) > radius) {
              instruction = 'tutorial.coach.aim';
              keys = [];
            }
          }
          break;
        }
        case 'casting':
          instruction = 'tutorial.coach.cast_flight';
          keys = [];
          break;
        case 'waiting':
          instruction = 'tutorial.coach.wait';
          keys = [];
          break;
        case 'bite':
          instruction = 'tutorial.coach.hook';
          break;
        case 'hooking':
          instruction = 'tutorial.coach.hooking';
          keys = [];
          break;
        case 'reeling':
          if (last.redZone || last.overloadWarning) {
            instruction = 'tutorial.coach.relax';
            keys = [t('tutorial.coach.right_mouse')];
          } else if (last.rhythm) {
            instruction = 'tutorial.coach.rhythm';
            keys = [last.rhythm.key];
          } else {
            instruction = 'tutorial.coach.reel';
            keys = ['R'];
          }
          break;
        case 'retrieving':
          instruction = 'tutorial.coach.retrieve';
          keys = [];
          break;
        case 'landing':
          instruction = 'tutorial.coach.landing';
          keys = [];
          break;
        case 'recovering':
          instruction = 'tutorial.coach.retry';
          keys = [];
          break;
        case 'escaped':
          instruction = 'tutorial.coach.retry';
          keys = [];
          break;
      }
      const label = t(instruction);
      const signature = [label, ...keys].join('|');
      if (signature !== coachSignature) {
        coachSignature = signature;
        coachText.textContent = label;
        coachKeys.replaceChildren();
        for (const key of keys) {
          const cap = doc.createElement('kbd');
          cap.className = 'sea-keycap';
          cap.textContent = key;
          coachKeys.append(cap);
        }
      }
    }
    hud.dataset.castReady = String(castReady);
    const judgement = last.judgement;
    if (visible && judgement && judgement.id !== lastJudgementId) {
      lastJudgementId = judgement.id;
      const color = judgement.grade === 'perfect' ? 'var(--sea-gold-bright)' : judgement.grade === 'great' ? 'var(--sea-seafoam)'
        : judgement.grade === 'cool' ? 'var(--sea-muted)' : judgement.grade === 'bad' ? 'var(--sea-gold)' : 'var(--sea-danger)';
      judgementFlash.textContent = t('fish.judge.' + judgement.grade);
      judgementFlash.style.color = color;
      judgementRing.style.color = color;
      flashAnimation?.cancel();
      ringAnimation?.cancel();
      const duration = judgement.seconds * 1000;
      flashAnimation = judgementFlash.animate([
        { opacity: 0, transform: 'translateX(-50%) translateY(12px) scale(.7)' },
        { opacity: 1, transform: 'translateX(-50%) translateY(0) scale(1.15)', offset: .22 },
        { opacity: 1, transform: 'translateX(-50%) translateY(0) scale(1)', offset: .65 },
        { opacity: 0, transform: 'translateX(-50%) translateY(-18px) scale(1)' },
      ], { duration, easing: 'ease-out' });
      if (rhythm && (judgement.grade === 'perfect' || judgement.grade === 'great' || judgement.grade === 'cool')) {
        judgementRing.style.left = (rhythmTrack.offsetLeft + rhythmTrack.offsetWidth * (0.08 + 0.84 * judgement.target)) + 'px';
        judgementRing.style.top = (rhythmTrack.offsetTop + rhythmTrack.offsetHeight / 2) + 'px';
        ringAnimation = judgementRing.animate([
          { opacity: 1, transform: 'translate(-50%,-50%) scale(.5)' },
          { opacity: 0, transform: 'translate(-50%,-50%) scale(4)' },
        ], { duration, easing: 'ease-out' });
      }
    }


    const activeSpecies = last.fishId ? GameConfig.fishSpecies[last.fishId] : undefined;
    const sizeText =
      last.fishGrade && last.fishWeightKg > 0
        ? ` [${t('fish.size_hint').replace('{grade}', last.fishGrade).replace('{weight}', last.fishWeightKg.toFixed(1))}]`
        : '';
    const statusText = last.blocked
      ? (last.previewCastDistanceM > 0 ? t('fish.cast_too_short') : t('fish.blocked'))
      : last.phase === 'charging' && last.previewCastDistanceM > 0
        ? t('fish.charge_preview')
            .replace('{pct}', String(Math.round(last.charge * 100)))
            .replace('{dist}', last.previewCastDistanceM.toFixed(1))
        : last.phase === 'escaped' && last.snapped
          ? t('fish.snapped')
          : last.phase === 'reeling' && activeSpecies
            ? `${t(rhythm ? 'fish.reeling_rhythm' : 'fish.reeling')} · ${t(activeSpecies.name_key)}${sizeText}`
            : t(`fish.${last.phase}`);
    if (teaching && last.phase === 'reeling') {
      status.textContent = activeSpecies ? t(activeSpecies.name_key) + sizeText : '';
    } else if (teaching && last.phase === 'charging' && last.previewCastDistanceM > 0 && tutorialStore.guideStatus.stepId === lesson?.id) {
      status.textContent = t('tutorial.coach.cast_preview')
        .replace('{dist}', last.previewCastDistanceM.toFixed(1))
        .replace('{target}', tutorialStore.guideStatus.distanceM.toFixed(1));
    } else {
      status.textContent = statusText;
    }
    status.hidden = !!teaching && !(last.blocked || last.phase === 'charging' || (last.phase === 'escaped' && last.snapped) || (last.phase === 'reeling' && activeSpecies));

    if (last.phase === 'reeling') {
      behaviorHint.hidden = false;
      if (last.redZone) {
        behaviorHint.textContent = t('fish.redzone');
        behaviorHint.style.color = 'var(--sea-danger)';
      } else if (last.overloadWarning && last.fishBehavior === 'sprint') {
        behaviorHint.textContent = t('fish.overload_warn');
        behaviorHint.style.color = 'var(--sea-danger)';
      } else if (last.fishBehavior === 'sprint') {
        behaviorHint.textContent = t('fish.behavior.sprint');
        behaviorHint.style.color = 'var(--sea-gold)';
      } else if (last.fishBehavior === 'tired') {
        behaviorHint.textContent = t('fish.behavior.tired');
        behaviorHint.style.color = 'var(--sea-seafoam)';
      } else if (last.overloadWarning) {
        behaviorHint.textContent = t('fish.overload_warn');
        behaviorHint.style.color = 'var(--sea-gold)';
      } else {
        behaviorHint.textContent = t('fish.behavior.cruise');
        behaviorHint.style.color = 'var(--sea-muted)';
      }
    } else {
      behaviorHint.hidden = true;
    }

    const showLand = last.phase === 'reeling';
    rhythmHint.hidden = !rhythm;
    rhythmTrack.hidden = !rhythm;
    rhythmTimer.hidden = !rhythm;
    if (rhythm) {
      rhythmHint.textContent = t('fish.rhythm_hint').replace('{key}', rhythm.key) + ' · ' + rhythm.remaining.toFixed(1) + ' s'
        + (last.rhythmCombo ? ' · ' + t('fish.judge.combo').replace('{count}', String(last.rhythmCombo)) : '');
      const targetPct = 8 + 84 * rhythm.target;
      rhythmTarget.textContent = rhythm.key;
      rhythmTarget.style.left = targetPct + '%';
      rhythmZone.style.left = targetPct + '%';
      rhythmZone.style.width = (168 * rhythm.window) + '%';
      rhythmOrb.style.left = (8 + 84 * rhythm.cursor) + '%';
      const aligned = Math.abs(rhythm.cursor - rhythm.target) <= rhythm.window;
      rhythmOrb.style.borderColor = aligned ? 'var(--sea-seafoam)' : 'var(--sea-gold-bright)';
      rhythmTimeFill.style.width = (100 * rhythm.remaining / rhythm.duration) + '%';
    }
    landLabel.hidden = !showLand;
    landWrap.hidden = !showLand;
    tensionLabel.hidden = !showLand;
    if (showLand) {
      const landPct = Math.round(last.landProgress * 100);
      const tensionPct = Math.round(Math.min(1, last.tension) * 100);
      landLabel.textContent = t(teaching ? 'tutorial.coach.land_progress' : 'fish.land_progress').replace('{pct}', String(landPct));
      landFill.style.width = `${landPct}%`;
      tensionLabel.textContent = t(teaching ? 'tutorial.coach.tension' : 'fish.tension_bar').replace('{pct}', String(tensionPct));
      tensionLabel.style.color = last.redZone ? 'var(--sea-danger)' : last.overloadWarning ? 'var(--sea-gold)' : 'var(--sea-seafoam)';
      meterWrap.setAttribute('role', 'meter');
      meterWrap.setAttribute('aria-label', t('fish.tension'));
      meterWrap.setAttribute('aria-valuemin', '0');
      meterWrap.setAttribute('aria-valuemax', '100');
      meterWrap.setAttribute('aria-valuenow', String(tensionPct));
    } else {
      meterWrap.removeAttribute('role');
      meterWrap.removeAttribute('aria-valuenow');
    }
    const showMeter = last.phase === 'charging' || (teaching ? showLand : last.lineVisible);
    meterWrap.hidden = !showMeter;
    const val = last.phase === 'charging' ? last.charge : Math.min(1, last.tension);
    meterFill.style.width = `${Math.round(val * 100)}%`;
    meterFill.style.background =
      last.phase === 'charging'
        ? (castReady ? 'var(--sea-seafoam)' : 'var(--sea-gold)')
        : val > 0.88
          ? 'var(--sea-danger)'
          : val > 0.65
            ? 'var(--sea-gold)'
            : 'var(--sea-seafoam)';

    detail.hidden = !!teaching && last.phase !== 'reeling';
    if (last.phase === 'reeling' && last.lineCapacityKgf > 0) {
      detail.textContent = `${t('fish.force_label')} ${last.forceKgf.toFixed(1)} / ${last.lineCapacityKgf.toFixed(1)} kgf (PE ${last.linePe.toFixed(1)}) · ${t('fish.distance')} ${last.distance.toFixed(1)} m`;
    } else {
      detail.textContent = last.lineVisible
        ? `${t('fish.distance')} ${last.distance.toFixed(1)} m · ${t('fish.tension')} ${Math.round(last.tension * 100)}% · ${t('fish.cancel')}`
        : t('fish.controls');
    }
  };

  const synchronize = () => {
    send({ type: 'sea/mode', mode });
    send({ type: 'sea/spot', spotId: playerProfile.snapshot.currentSpotId });
    syncTackle();
    syncGuide();
    if (museum.style.display !== 'none') punchMuseumVeil();
  };

  const receive = ({ data }: MessageEvent<SeaMessage>) => {
    if (data?.type === 'sea/voyage-frame' && departing) {
      voyageFade.style.opacity = String(data.fade);
      if (voyagePhase === data.phase) return;
      voyagePhase = data.phase;
      voyageFade.dataset.phase = data.phase;
      if (data.phase === 'blackout') sailToSpot(data.spotId, 'none');
      if (data.phase === 'settling') showDepartArrival(data.spotId);
      if (data.phase === 'done') {
        departing = false;
        scenicHidden = false;
        if (host.uiRoot?.dataset.uiModal === 'depart') host.uiRoot.dataset.uiModal = '';
        render();
        if (boardNear) boardPrompt.style.display = 'block';
      }
      return;
    }
    if (data?.type === 'sea/fishing-state') {
      if (data.state.phase === 'escaped' && last.phase !== 'escaped' && !data.state.snapped) {
        showToast(el => {
          el.textContent = `${t('fish.escaped')} · ${t('fish.bite')}`;
        }, 3200);
      }
      last = data.state;
      render();
    }
    if (data?.type === 'sea/guide-status') {
      tutorialStore.updateStatus(data.status);
    }
    if (data?.type === 'sea/catch') {
      const ev: CaughtFishEvent = data.catch;
      // Keep the catch inspection in front when this catch also completes the tutorial.
      if (host.uiRoot) host.uiRoot.dataset.uiModal = 'reward';
      const { standing } = playerProfile.recordCatch(ev);
      const step = tutorialStore.currentStep;
      const guide = tutorialStore.getGuideSync();
      const inTarget = step?.guide_mode !== 'cast' || (ev.castLandingXZ !== undefined &&
        !GameConfig.fishingSpots[ev.spotId]?.is_offshore &&
        Math.hypot(ev.castLandingXZ[0] - guide.targetPos[0], ev.castLandingXZ[1] - guide.targetPos[2]) <= guide.arriveRadiusM);
      if (inTarget) tutorialStore.onEvent('caught_fish', { spotId: ev.spotId });
      syncTackle();
      renderGearPicker();
      showSettlement(ev, standing);
    }
    if (data?.type === 'sea/interact-prompt') {
      interactPromptKey = data.promptKey;
      interactAnchor = data.anchor;
      paintInteractPrompt();
    }
    if (data?.type === 'sea/interact' && data.action === 'talk') {
      const shop: NpcInteractShop | null =
        data.panelKind === 'shop_tackle' ? 'tackle' : data.panelKind === 'sell_fish' ? 'fish_buyer' : null;
      if (shop && onNpcInteract) onNpcInteract(shop);
      else onNavigateHarbor?.(data.panelKind, data.subTab);
    }
    if (data?.type === 'sea/boat-near') {
      boardNear = data.near;
      boardPrompt.textContent = t('fish.board.prompt');
      boardPrompt.style.display = data.near && !departing && boardPicker.style.display !== 'block' ? 'block' : 'none';
    }
    if (data?.type === 'sea/boat-board') openBoardPicker();
    if (data?.type === 'sea/reward-close') hideSettlement();
    if (data?.type === 'sea/snap') {
      showToast((el) => {
        const h = doc.createElement('div');
        h.style.cssText = 'font-size:14px;font-weight:700;color:var(--sea-danger)';
        h.textContent = t('fish.snapped');
        const sub = doc.createElement('div');
        sub.style.cssText = 'font-size:12px;opacity:.9;margin-top:4px';
        sub.textContent = t('fish.snap_detail')
          .replace('{force}', data.peakForceKgf.toFixed(1))
          .replace('{pe}', data.currentPe.toFixed(1))
          .replace('{cap}', data.lineCapacityKgf.toFixed(1))
          .replace('{req}', data.requiredPe.toFixed(1));
        el.append(h, sub);
      }, 4200);
    }
    if (data?.type === 'sea/ready') synchronize();
  };

  return {
    setMode(next: GameMode) {
      mode = next;
      render();
      send({ type: 'sea/mode', mode });
    },
    sailToSpot,
    beginDeparture,
    openMuseum,
    setScenicHidden(hidden: boolean) {
      scenicHidden = hidden;
      render();
    },
    syncTackle,
    buyOrEquipShopItem,
    syncGuide,
    mount() {
      root.append(hud, rhythmHud, judgementFlash, picker, toast, rodNotice, reward, boardPrompt, boardPicker, interactPrompt, arrivalCaption, museum, museumDetail);
      doc.body.append(voyageFade);
      renderGearPicker();
      render();
      port.addEventListener('message', receive);
      doc.addEventListener('keydown', onRewardKey);
      doc.addEventListener('keyup', onCastKeyUp);
      port.start();
      synchronize();
      let lastGuideJson = JSON.stringify(tutorialStore.getGuideSync());
      const offTutorial = tutorialStore.subscribe(() => {
        const nextJson = JSON.stringify(tutorialStore.getGuideSync());
        if (nextJson !== lastGuideJson) {
          lastGuideJson = nextJson;
          syncGuide();
        }
        render();
      });
      const offProfile = playerProfile.subscribe(() => {
        renderGearPicker();
        render();
      });
      const offLocale = onLocaleChange(() => {
        renderGearPicker();
        render();
        paintInteractPrompt();
        renderRodNotice();
      });
      const offSky = onSkyPhaseChange((id) => send({ type: 'sea/sky', id }));
      const offWeather = onWeatherChange((id) => send({ type: 'sea/weather', id }));
      return () => {
        if (toastTimer !== undefined) clearTimeout(toastTimer);
        closeRodNotice();
        if (arrivalTimer !== undefined) clearTimeout(arrivalTimer);
        if (host.uiRoot?.dataset.uiModal === 'depart') host.uiRoot.dataset.uiModal = '';
        hideSettlement();
        doc.removeEventListener('keydown', onRewardKey);
        doc.removeEventListener('keyup', onCastKeyUp);
        offTutorial();
        offProfile();
        offLocale();
        offSky();
        offWeather();
        port.removeEventListener('message', receive);
        hud.remove();
        flashAnimation?.cancel();
        ringAnimation?.cancel();
        rhythmHud.remove();
        judgementFlash.remove();
        picker.remove();
        toast.remove();
        rodNotice.remove();
        interactPrompt.remove();
        voyageFade.remove();
      };
    },
  };
}
