import type { GameHost } from '@forgeax/engine/app';
import { environmentDebugRows, weatherSeaRows } from '../shared/game-config.ts';
import { formatClock, type EnvironmentSnapshot } from '../shared/environment-cycle.ts';
import type { SeaMessage } from '../shared/fishing-channel.ts';
import { onLocaleChange, t } from '../shared/i18n.ts';

const STYLE = `
  .sea-env-debug { position:fixed; inset:0; z-index:100; display:flex; justify-content:flex-end;
    align-items:flex-start; padding:16px; box-sizing:border-box; pointer-events:auto;
    font:13px/1.4 var(--sea-font); color:var(--sea-text); }
  .sea-env-debug[hidden] { display:none; }
  .sea-env-debug-panel { width:min(410px,100%); max-height:100%; overflow:auto; box-sizing:border-box;
    padding:20px; border-left:9px double var(--sea-paper-binding); border-bottom:1px solid var(--sea-border);
    background:var(--sea-paper-surface); outline:none; color-scheme:light; }
  .sea-env-debug-head { display:flex; justify-content:space-between; align-items:center; gap:10px; }
  .sea-env-debug h2 { margin:0; font:700 28px/1.3 var(--sea-display); color:var(--sea-ink); }
  .sea-env-debug h3 { margin:16px 0 7px; padding-bottom:5px; border-bottom:1px solid var(--sea-line);
    font-size:12px; color:var(--sea-gold); font-weight:700; }
  .sea-env-debug p { margin:8px 0 12px; font-size:12px; color:var(--sea-muted); }
  .sea-env-debug button, .sea-env-debug select, .sea-env-debug input[type=number] {
    border:1px solid var(--sea-border); border-radius:var(--sea-radius-small); background:var(--sea-button); color:inherit;
    padding:4px 6px; font:inherit; box-sizing:border-box; }
  .sea-env-debug button { cursor:pointer; }
  .sea-env-debug button:disabled { opacity:.36; cursor:default; }
  .sea-env-debug input[type=range] { min-width:0; width:100%; margin:0; accent-color:var(--sea-gold); cursor:pointer; }
  .sea-env-debug input[type=checkbox] { accent-color:var(--sea-gold); }
  .sea-env-debug-clock { display:grid; grid-template-columns:1fr auto; gap:6px 12px; align-items:center; }
  .sea-env-debug-clock input[type=range] { grid-column:1/-1; }
  .sea-env-debug-toprow { display:flex; justify-content:space-between; align-items:center; gap:10px; margin:8px 0; }
  .sea-env-debug-toprow label { display:flex; align-items:center; gap:4px; }
  .sea-env-debug-row { display:grid; grid-template-columns:minmax(0,1fr) 85px 26px;
    gap:2px 8px; align-items:center; margin:0 0 7px; }
  .sea-env-debug-row label { grid-column:1/-1; font-size:12px; }
  .sea-env-debug-row[data-control=toggle] label { grid-column:1; }
  .sea-env-debug-row[data-control=toggle] input { justify-self:end; }
  .sea-env-debug-row[data-overridden=true] label { color:var(--sea-seafoam); }
  .sea-env-debug-row input[type=number] { width:100%; font-family:var(--sea-numbers); font-variant-numeric:tabular-nums; text-align:right; }
  .sea-env-debug-row[data-overridden=true] input[type=number] { color:var(--sea-seafoam); border-color:var(--sea-seafoam-line); }
  .sea-env-debug-row button { padding:3px 0; }
  .sea-env-debug-clear { width:100%; margin-top:8px; }
`;

export function mountEnvironmentDebug(root: HTMLElement, host: GameHost): () => void {
  const port = host.presentationPort ?? host.port;
  if (!port) return () => {};
  const doc = root.ownerDocument;
  const send = (message: SeaMessage) => port.postMessage(message);
  const style = doc.createElement('style');
  style.textContent = STYLE;
  const overlay = doc.createElement('div');
  overlay.className = 'sea-env-debug';
  overlay.hidden = true;
  const panel = doc.createElement('section');
  panel.className = 'sea-env-debug-panel sea-paper sea-note';
  panel.tabIndex = -1;
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  overlay.append(panel);
  const localized: { element: HTMLElement; key: string }[] = [];
  const labelText = <T extends HTMLElement>(element: T, key: string): T => {
    localized.push({ element, key });
    return element;
  };
  const header = doc.createElement('header');
  header.className = 'sea-env-debug-head';
  const title = labelText(doc.createElement('h2'), 'environment.debug.title');
  const close = labelText(doc.createElement('button'), 'environment.debug.close');
  close.type = 'button';
  header.append(title, close);
  panel.append(header, labelText(doc.createElement('p'), 'environment.debug.hint'));
  const clockRow = doc.createElement('div');
  clockRow.className = 'sea-env-debug-clock';
  const clockLabel = labelText(doc.createElement('span'), 'environment.clock');
  const clock = doc.createElement('output');
  const clockSlider = doc.createElement('input');
  clockSlider.type = 'range';
  clockSlider.min = '0';
  clockSlider.max = '1439';
  clockSlider.step = '1';
  clockRow.append(clockLabel, clock, clockSlider);
  panel.append(clockRow);

  const topRow = doc.createElement('div');
  topRow.className = 'sea-env-debug-toprow';
  const checkbox = (key: string): { label: HTMLLabelElement; input: HTMLInputElement } => {
    const label = doc.createElement('label');
    const input = doc.createElement('input');
    input.type = 'checkbox';
    label.append(input, labelText(doc.createElement('span'), key));
    return { label, input };
  };
  const pause = checkbox('environment.debug.pause_clock');
  const auto = checkbox('environment.auto_weather');
  topRow.append(pause.label, auto.label);
  panel.append(topRow);
  const presetRow = doc.createElement('label');
  presetRow.className = 'sea-env-debug-toprow';
  const weather = doc.createElement('select');
  for (const row of weatherSeaRows) {
    const option = labelText(doc.createElement('option'), `environment.weather.${row.id}`);
    option.value = row.id;
    weather.append(option);
  }
  presetRow.append(labelText(doc.createElement('span'), 'environment.debug.weather_preset'), weather);
  panel.append(presetRow);

  const controls = environmentDebugRows.map((config, index) => {
    if (index === 0 || environmentDebugRows[index - 1]!.group_key !== config.group_key) {
      panel.append(labelText(doc.createElement('h3'), config.group_key));
    }
    const row = doc.createElement('div');
    row.className = 'sea-env-debug-row';
    row.dataset.control = config.control;
    const label = labelText(doc.createElement('label'), config.label_key);
    const range = doc.createElement('input');
    const toggle = config.control === 'toggle';
    range.type = toggle ? 'checkbox' : 'range';
    range.id = `sea-env-debug-${config.id}`;
    label.htmlFor = range.id;
    const reset = doc.createElement('button');
    reset.type = 'button';
    reset.textContent = '↺';
    reset.disabled = true;
    const update = (value: number) => {
      row.dataset.overridden = 'true';
      reset.disabled = false;
      send({ type: 'sea/environment-debug-value', id: config.id, value });
    };
    const number = toggle ? undefined : doc.createElement('input');
    row.append(label, range);
    if (number) {
      number.type = 'number';
      for (const input of [range, number]) {
        input.min = String(config.min);
        input.max = String(config.max);
      }
      range.step = String(config.step);
      number.step = 'any';
      range.addEventListener('input', () => {
        number.value = range.value;
        update(Number(range.value));
      });
      number.addEventListener('input', () => {
        const value = number.valueAsNumber;
        if (!Number.isFinite(value) || value < config.min || value > config.max) return;
        range.value = String(value);
        update(value);
      });
      number.addEventListener('change', () => {
        const value = number.valueAsNumber;
        if (!Number.isFinite(value)) return;
        const clamped = Math.max(config.min, Math.min(config.max, value));
        number.value = range.value = String(clamped);
        update(clamped);
      });
      row.append(number);
    } else {
      range.addEventListener('change', () => update(Number(range.checked)));
    }
    reset.addEventListener('click', () => send({ type: 'sea/environment-debug-value', id: config.id, value: null }));
    row.append(reset);
    panel.append(row);
    return { config, row, range, number, reset };
  });
  const clear = labelText(doc.createElement('button'), 'environment.debug.clear_overrides');
  clear.type = 'button';
  clear.className = 'sea-env-debug-clear';
  clear.addEventListener('click', () => send({ type: 'sea/environment-debug-clear' }));
  panel.append(clear);

  let state: EnvironmentSnapshot | undefined;
  let open = false;
  const refresh = (): void => {
    if (!state || !open) return;
    const debug = state.debug;
    if (doc.activeElement !== clockSlider) {
      clockSlider.value = String(Math.floor(state.minutes));
      clock.textContent = formatClock(state.minutes);
    }
    weather.value = state.weatherId;
    auto.input.checked = state.autoWeather;
    pause.input.checked = debug?.clockPaused ?? false;
    if (!debug) return;
    for (const { config, row, range, number, reset } of controls) {
      const overridden = debug.overrides[config.id] !== undefined;
      row.dataset.overridden = String(overridden);
      reset.disabled = !overridden;
      if (!number) {
        range.checked = debug.values[config.id] === 1;
      } else if (doc.activeElement !== range && doc.activeElement !== number) {
        const value = debug.values[config.id];
        range.value = String(value);
        number.value = String(Number(value.toFixed(6)));
      }
    }
  };
  const relocalize = () => {
    for (const { element, key } of localized) element.textContent = t(key);
    panel.setAttribute('aria-label', t('environment.debug.title'));
    clockSlider.setAttribute('aria-label', t('environment.clock'));
    for (const { config, number, reset } of controls) {
      number?.setAttribute('aria-label', t(config.label_key));
      reset.title = t('environment.debug.reset');
      reset.setAttribute('aria-label', `${t('environment.debug.reset')} · ${t(config.label_key)}`);
    }
  };
  const setOpen = (next: boolean) => {
    open = next;
    overlay.hidden = !next;
    if (next) {
      root.dataset.environmentDebug = '1';
      host.setPointerLockAllowed?.(false);
      doc.exitPointerLock?.();
      panel.focus();
      refresh();
    } else {
      delete root.dataset.environmentDebug;
      host.setPointerLockAllowed?.(true);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.code === 'F1' || event.key === 'F1') {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) setOpen(!open);
      return;
    }
    if (!open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
    } else if (!panel.contains(event.target as Node)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      panel.focus();
    }
  };
  panel.addEventListener('keydown', event => event.stopPropagation());
  close.addEventListener('click', () => setOpen(false));
  pause.input.addEventListener('change', () => send({ type: 'sea/environment-debug-clock', paused: pause.input.checked }));
  auto.input.addEventListener('change', () => send({ type: 'sea/weather-auto', enabled: auto.input.checked }));
  weather.addEventListener('change', () => send({ type: 'sea/environment-debug-weather', id: weather.value }));
  clockSlider.addEventListener('input', () => {
    const minutes = Number(clockSlider.value);
    clock.textContent = formatClock(minutes);
    if (!pause.input.checked) {
      pause.input.checked = true;
      send({ type: 'sea/environment-debug-clock', paused: true });
    }
    send({ type: 'sea/time', minutes });
  });
  clockSlider.addEventListener('blur', refresh);
  for (const { range, number } of controls) {
    range.addEventListener('blur', refresh);
    number?.addEventListener('blur', refresh);
  }
  const receive = ({ data }: MessageEvent<SeaMessage>) => {
    if (data?.type !== 'sea/environment') return;
    state = data.state;
    refresh();
  };
  root.append(style, overlay);
  relocalize();
  const offLocale = onLocaleChange(relocalize);
  doc.addEventListener('keydown', onKeyDown, true);
  port.addEventListener('message', receive);
  port.start();
  return () => {
    if (open) setOpen(false);
    doc.removeEventListener('keydown', onKeyDown, true);
    port.removeEventListener('message', receive);
    offLocale();
    overlay.remove();
    style.remove();
  };
}
